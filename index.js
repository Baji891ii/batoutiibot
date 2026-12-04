const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  getContentType,
  downloadContentFromMessage
} = require("@whiskeysockets/baileys");
const P = require("pino");
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv(path.join(__dirname, ".env"));

const PREFIX = process.env.PREFIX || ".";
const CHANNEL = process.env.CHANNEL_URL || "https://whatsapp.com/channel/0029VbEOyVzLNSa6Qvz3IP0R";
const OWNER = digits(process.env.OWNER_NUMBER || "");
const BOT_PHONE = digits(process.env.BOT_PHONE || "");
const DATA_DIR = path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "groups.json");
const TEMP_DIR = path.join(__dirname, "temp");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

function digits(s) { return String(s || "").replace(/\D/g, ""); }

function readDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch { return { groups: {}, warnings: {}, custom: {}, elite: [], logs: [] }; }
}
let db = readDB();
if (!db.groups) db.groups = {};
if (!db.warnings) db.warnings = {};
if (!db.custom) db.custom = {};
if (!db.elite) db.elite = [];
if (!db.logs) db.logs = [];

function saveDB() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
  catch (e) { console.error("خطأ حفظ DB:", e.message); }
}

function groupConfig(id) {
  if (!id) return {};
  db.groups[id] ||= {
    enabled: true, antiLink: false, antiContacts: false, antiBots: false,
    antiSpam: true, antiRepeat: true, antiFlood: true, antiMention: false,
    antiSticker: false, antiKickLog: true, welcome: false,
    welcomeText: "أهلاً بك في المجموعة 🦆❤️", goodbye: false,
    goodbyeText: "وداعاً، نتمنى لك التوفيق 👋", muted: []
  };
  const g = db.groups[id];
  if (g.enabled === undefined) g.enabled = true;
  if (!Array.isArray(g.muted)) g.muted = [];
  if (!g.welcomeText) g.welcomeText = "أهلاً بك في المجموعة 🦆❤️";
  if (!g.goodbyeText) g.goodbyeText = "وداعاً، نتمنى لك التوفيق 👋";
  return g;
}

function footer() { return `\n\n♡ تابع قناتنا الرسمية:\n${CHANNEL}`; }
function box(title, lines = []) {
  return `╭━━〔 ${title} 〕━━╮\n${lines.map(x => `│ ${x}`).join("\n")}\n╰━━━━━━━━━━━━━━╯${footer()}`;
}
function normalizeJid(jid) { return jidNormalizedUser(jid || ""); }
function senderNumber(jid) { return digits((jid || "").split("@")[0].split(":")[0]); }
function isOwner(jid) { return !!OWNER && senderNumber(jid) === OWNER; }
function isElite(jid) { return db.elite.includes(senderNumber(jid)); }

function unwrap(msg) {
  let m = msg.message || {};
  if (m.ephemeralMessage) m = m.ephemeralMessage.message || {};
  if (m.viewOnceMessage) m = m.viewOnceMessage.message || {};
  if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message || {};
  if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message || {};
  return m;
}

function bodyOf(msg) {
  const m = unwrap(msg);
  const t = getContentType(m);
  if (!t) return "";
  const v = m[t];
  return (v?.text || v?.caption || m.conversation || "").trim();
}

function mentioned(msg) {
  const m = unwrap(msg);
  const t = getContentType(m);
  const ctx = (m[t] && m[t].contextInfo) || {};
  const list = [...(ctx.mentionedJid || [])];
  const ext = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  return [...new Set([...list, ...ext].map(normalizeJid).filter(Boolean))];
}

function quotedParticipant(msg) {
  const m = unwrap(msg);
  const t = getContentType(m);
  return normalizeJid((m[t] && m[t].contextInfo && m[t].contextInfo.participant) || "");
}

function getQuotedMessage(msg) {
  const m = unwrap(msg);
  const t = getContentType(m);
  return (m[t] && m[t].contextInfo && m[t].contextInfo.quotedMessage) || null;
}

async function send(sock, jid, text, opts = {}) {
  if (!jid || !text) return;
  try {
    const finalText = text.includes(CHANNEL) ? text : text + footer();
    return await sock.sendMessage(jid, { text: finalText, ...opts });
  } catch (e) { console.error("فشل إرسال:", e.message); }
}

async function getGroup(sock, jid) {
  try { return await sock.groupMetadata(jid); } catch { return null; }
}

async function isAdmin(sock, groupJid, userJid) {
  const md = await getGroup(sock, groupJid);
  if (!md) return false;
  const p = md.participants.find(x => normalizeJid(x.id) === normalizeJid(userJid));
  return !!(p && (p.admin === "admin" || p.admin === "superadmin"));
}

async function botIsAdmin(sock, groupJid) {
  const md = await getGroup(sock, groupJid);
  if (!md) return false;
  const me = normalizeJid(sock.user?.id);
  const p = md.participants.find(x => normalizeJid(x.id) === me);
  return !!(p && p.admin);
}

async function deleteMessage(sock, jid, key) {
  try { await sock.sendMessage(jid, { delete: key }); } catch {}
}

function logViolation(group, user, type, detail = "") {
  db.logs.unshift({ at: new Date().toISOString(), group, user: senderNumber(user) || user, type, detail });
  db.logs = db.logs.slice(0, 300);
  saveDB();
}

function rateCheck(key, limit, windowMs) {
  global.rate ||= new Map();
  const now = Date.now();
  const old = global.rate.get(key) || [];
  const recent = old.filter(t => now - t < windowMs);
  recent.push(now);
  global.rate.set(key, recent);
  return recent.length > limit;
}

function isLink(text) {
  return /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/|t\.me\/)/i.test(text || "");
}

// ========== تحويل الصور إلى ملصقات ==========
async function downloadMedia(msg) {
  const quoted = getQuotedMessage(msg);
  if (!quoted) return null;

  let mediaMsg = null;
  let type = null;

  if (quoted.imageMessage) { mediaMsg = quoted.imageMessage; type = "image"; }
  else if (quoted.stickerMessage) { mediaMsg = quoted.stickerMessage; type = "sticker"; }
  else if (quoted.videoMessage) { mediaMsg = quoted.videoMessage; type = "video"; }
  else return null;

  try {
    const stream = await downloadContentFromMessage(mediaMsg, type === "sticker" ? "sticker" : type);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return { buffer: Buffer.concat(chunks), type, mimetype: mediaMsg.mimetype };
  } catch (e) {
    console.error("فشل تحميل الوسائط:", e.message);
    return null;
  }
}

async function createSticker(buffer, circular = false) {
  try {
    let img = sharp(buffer).resize(512, 512, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    });

    if (circular) {
      // ملصق دائري
      const size = 512;
      const circle = Buffer.from(
        `<svg><circle cx="${size/2}" cy="${size/2}" r="${size/2}" fill="white"/></svg>`
      );
      img = img.composite([{ input: circle, blend: "dest-in" }]);
    }

    const webp = await img.webp({ quality: 80 }).toBuffer();
    return webp;
  } catch (e) {
    console.error("فشل إنشاء الملصق:", e.message);
    return null;
  }
}

// ========== القوائم ==========
function commandHelp() {
  return box("🦆 بطوط | قائمة الأوامر", [
    "🛡️ الحماية: .حماية",
    "⚙️ التنصيب: .تنصيب",
    "👑 المالك: .المالك",
    "⚔️ الأعضاء: .ادارة",
    "🎨 الملصقات: .ملصقات",
    "✨ الزخرفة: .زخرفة النص",
    "📥 التحميل: .تحميل",
    "📈 الانتشار: .رشق",
    "📊 المعلومات: .بوت | .تست | .سجل_المخالفات"
  ]);
}

function protectionMenu() {
  return box("🛡️ قسم الحماية", [
    "1: .منع_الروابط / .الغاء_منع_الروابط",
    "2: .منع_جهات_الاتصال / .الغاء_منع_جهات_الاتصال",
    "3: .منع_البوتات / .الغاء_منع_البوتات",
    "4: .منع_السبام / .الغاء_منع_السبام",
    "5: .منع_التكرار / .الغاء_منع_التكرار",
    "6: .منع_الإغراق / .الغاء_منع_الإغراق",
    "7: .منع_المنشن / .الغاء_منع_المنشن",
    "8: .منع_الملصقات / .الغاء_منع_الملصقات",
    "9: .مكافحة_الطرد"
  ]);
}

function ownerMenu() {
  return box("👑 قسم المالك", [
    ".تنصيب | .كود | .نخبة",
    ".اضافة_نخبة @عضو | .ازل من نخبة @عضو",
    ".تست | .بوت | .اضافة_امر_جديد",
    "المالك الأساسي من OWNER_NUMBER في .env"
  ]);
}

function setupMenu() {
  return box("⚙️ قسم التنصيب", [
    ".تنصيب_المجموعة",
    ".تفعيل_البوت | .ايقاف_البوت",
    ".تعيين_الترحيب نص | .تعيين_الوداع نص",
    ".اعدادات_المجموعة | .قوانين"
  ]);
}

function adminMenu() {
  return box("⚔️ إدارة الأعضاء", [
    ".طرد @ | .حظر @ | .الغاء_الحظر @",
    ".ترقية @ | .تنزيل @",
    ".تحذير @ | .الغاء_تحذير @ | .تحذيرات @",
    ".كتم @ | .الغاء_الكتم @",
    ".قفل_المجموعة | .فتح_المجموعة",
    ".منشن | .منشن_مخفي"
  ]);
}

function sectionsMenu(section) {
  const menus = {
    "ملصقات": [
      ".ملصق  ← رد على صورة",
      ".ملصق_دائري  ← رد على صورة",
      ".ستيكر  ← نفس .ملصق"
    ],
    "زخرفة": [".زخرفة النص", ".خطوط"],
    "تحميل": [
      ".تحميل رابط",
      ".انستا / .تيك / .يوتيوب",
      "⚠️ التحميل من المنصات يحتاج yt-dlp على السيرفر"
    ],
    "رشق": [
      ".نصائح_انتشار",
      ".هاشتاغات",
      "❌ لا نوفر رشق وهمي ( مخالف )"
    ]
  };
  return box(`قسم ${section}`, menus[section] || ["لا توجد أوامر"]);
}

function stylize(text) {
  const maps = [
    ["abcdefghijklmnopqrstuvwxyz", "𝒶𝒷𝒸𝒹ℯ𝒻ℊ𝒽𝒾𝒿𝓀𝓁𝓂𝓃ℴ𝓅𝓆𝓇𝓈𝓉𝓊𝓋𝓌𝓍𝓎𝓏"],
    ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵"]
  ];
  return maps.reduce((s, [a, b]) => {
    return s.replace(/[a-zA-Z]/g, c => {
      const i = a.indexOf(c);
      return i < 0 ? c : [...b][i];
    });
  }, text);
}

// ========== معالجة الأوامر ==========
async function handleCommand(sock, msg, text, groupJid, sender, cfg) {
  const full = text.slice(PREFIX.length).trim();
  const parts = full.split(/\s+/);
  const raw = (parts[0] || "").toLowerCase();
  let cmd = raw;
  let arg = parts.slice(1).join(" ");

  if (raw === "ازل" && parts[1] === "من" && (parts[2] || "").startsWith("نخبة")) {
    cmd = "ازل_من_نخبة";
    arg = parts.slice(3).join(" ");
  }

  const mentions = mentioned(msg);
  const target = mentions[0] || quotedParticipant(msg);
  const owner = isOwner(sender);
  const admin = groupJid ? await isAdmin(sock, groupJid, sender) : false;
  const privileged = owner || isElite(sender) || admin;

  const ownerOnly = ["نخبة", "اضافة_نخبة", "ازل_من_نخبة", "اضافة_امر_جديد", "كود", "تفعيل_البوت", "ايقاف_البوت"];
  if (ownerOnly.includes(cmd) && !owner) {
    return send(sock, groupJid || sender, "⛔ هذا الأمر للمالك الأساسي فقط.");
  }

  // القوائم
  if (["حماية", "اوامر", "مساعدة", "تنصيب", "المالك", "ادارة", "ملصقات", "رشق", "تحميل"].includes(cmd)) {
    const map = {
      حماية: protectionMenu, اوامر: commandHelp, مساعدة: commandHelp,
      تنصيب: setupMenu, المالك: ownerMenu, ادارة: adminMenu,
      ملصقات: () => sectionsMenu("ملصقات"),
      رشق: () => sectionsMenu("رشق"),
      تحميل: () => sectionsMenu("تحميل")
    };
    return send(sock, groupJid || sender, map[cmd]());
  }

  if (cmd === "بوت") {
    return send(sock, groupJid || sender, box("🦆 معلومات بطوط", [
      "الاسم: بطوط",
      "الإصدار: 1.2.0",
      "الحالة: يعمل ✅",
      `المالك: ${OWNER || "غير محدد"}`,
      "الملصقات: مفعّلة ✅"
    ]));
  }

  if (cmd === "تست") return send(sock, groupJid || sender, "✅ بطوط يعمل بنجاح.");

  if (cmd === "كود") {
    return send(sock, sender, "🔐 كود الاقتران يظهر في الطرفية عند أول تشغيل فقط.");
  }

  // تفعيل / إيقاف
  if (cmd === "تفعيل_البوت") {
    if (!groupJid) return send(sock, sender, "الأمر داخل المجموعات فقط.");
    cfg.enabled = true; saveDB();
    return send(sock, groupJid, "✅ تم تفعيل بطوط في هذه المجموعة.");
  }
  if (cmd === "ايقاف_البوت") {
    if (!groupJid) return send(sock, sender, "الأمر داخل المجموعات فقط.");
    cfg.enabled = false; saveDB();
    return send(sock, groupJid, "⏸️ تم إيقاف بطوط مؤقتاً.");
  }

  if (cmd === "تنصيب_المجموعة") {
    if (!groupJid) return send(sock, sender, "استخدم الأمر داخل المجموعة.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    groupConfig(groupJid); saveDB();
    return send(sock, groupJid, "✅ تم تجهيز إعدادات المجموعة.");
  }

  if (cmd === "اعدادات_المجموعة") {
    if (!groupJid) return send(sock, sender, "داخل المجموعة فقط.");
    const lines = Object.entries(cfg)
      .filter(([, v]) => typeof v === "boolean")
      .map(([k, v]) => `${k}: ${v ? "✅" : "❌"}`);
    return send(sock, groupJid, box("إعدادات المجموعة", lines));
  }

  // الترحيب والوداع
  if (cmd === "تعيين_الترحيب") {
    if (!groupJid || !privileged) return send(sock, groupJid || sender, "⛔ للمشرفين داخل المجموعة.");
    if (!arg) {
      cfg.welcome = true; saveDB();
      return send(sock, groupJid, `✅ تم تفعيل الترحيب.\nالنص: ${cfg.welcomeText}`);
    }
    cfg.welcome = true; cfg.welcomeText = arg; saveDB();
    return send(sock, groupJid, `✅ رسالة الترحيب:\n${cfg.welcomeText}`);
  }

  if (cmd === "تعيين_الوداع") {
    if (!groupJid || !privileged) return send(sock, groupJid || sender, "⛔ للمشرفين داخل المجموعة.");
    if (!arg) {
      cfg.goodbye = true; saveDB();
      return send(sock, groupJid, `✅ تم تفعيل الوداع.\nالنص: ${cfg.goodbyeText}`);
    }
    cfg.goodbye = true; cfg.goodbyeText = arg; saveDB();
    return send(sock, groupJid, `✅ رسالة الوداع:\n${cfg.goodbyeText}`);
  }

  if (cmd === "قوانين") {
    return send(sock, groupJid || sender, box("📜 قوانين المجموعة", [
      "1. احترام الأعضاء",
      "2. عدم نشر روابط بدون إذن",
      "3. عدم السبام أو التكرار",
      "4. الالتزام بموضوع المجموعة"
    ]));
  }

  // تبديل الحماية
  const toggleMap = {
    "منع_الروابط": ["antiLink", true], "الغاء_منع_الروابط": ["antiLink", false],
    "منع_جهات_الاتصال": ["antiContacts", true], "الغاء_منع_جهات_الاتصال": ["antiContacts", false],
    "منع_البوتات": ["antiBots", true], "الغاء_منع_البوتات": ["antiBots", false],
    "منع_السبام": ["antiSpam", true], "الغاء_منع_السبام": ["antiSpam", false],
    "منع_التكرار": ["antiRepeat", true], "الغاء_منع_التكرار": ["antiRepeat", false],
    "منع_الإغراق": ["antiFlood", true], "الغاء_منع_الإغراق": ["antiFlood", false],
    "منع_المنشن": ["antiMention", true], "الغاء_منع_المنشن": ["antiMention", false],
    "منع_الملصقات": ["antiSticker", true], "الغاء_منع_الملصقات": ["antiSticker", false],
    "مكافحة_الطرد": ["antiKickLog", true]
  };
  if (toggleMap[cmd]) {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    const [key, val] = toggleMap[cmd];
    cfg[key] = val; saveDB();
    return send(sock, groupJid, `✅ ${val ? "تم تفعيل" : "تم إيقاف"} ${key}`);
  }

  // النخبة
  if (cmd === "نخبة") {
    const list = db.elite.length ? db.elite.map(x => `@${x}`) : ["لا يوجد أعضاء"];
    return send(sock, groupJid || sender, box("قائمة النخبة", list));
  }
  if (cmd === "اضافة_نخبة" || cmd === "ازل_من_نخبة") {
    if (!target) return send(sock, groupJid || sender, "منشن العضو أو رد على رسالته.");
    const n = senderNumber(target);
    if (cmd === "اضافة_نخبة") {
      if (!db.elite.includes(n)) db.elite.push(n);
    } else {
      db.elite = db.elite.filter(x => x !== n);
    }
    saveDB();
    return send(sock, groupJid || sender, `✅ تم تحديث النخبة: @${n}`, { mentions: [target] });
  }

  if (cmd === "اضافة_امر_جديد") {
    if (!arg) return send(sock, groupJid || sender, "مثال: .اضافة_امر_جديد مرحبا أهلاً وسهلاً");
    const name = arg.split(" ")[0].toLowerCase();
    const reply = arg.slice(name.length).trim() || "تم";
    db.custom[name] = reply; saveDB();
    return send(sock, groupJid || sender, `✅ تم تسجيل الأمر: .${name}`);
  }

  // إدارة الأعضاء
  if (["طرد", "حظر", "الغاء_الحظر", "ترقية", "تنزيل"].includes(cmd)) {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    if (!target) return send(sock, groupJid, "منشن العضو أو رد على رسالته.");
    if (!(await botIsAdmin(sock, groupJid))) return send(sock, groupJid, "⚠️ رقّ بطوط لمشرف أولاً.");
    if (isOwner(target) || (isElite(target) && !owner)) {
      return send(sock, groupJid, "⛔ لا يمكن تنفيذ الأمر على هذا العضو.");
    }
    if (cmd === "الغاء_الحظر") {
      return send(sock, groupJid, "ℹ️ إلغاء الحظر يتم يدوياً من واتساب حالياً.");
    }
    const action = cmd === "ترقية" ? "promote" : cmd === "تنزيل" ? "demote" : "remove";
    try {
      await sock.groupParticipantsUpdate(groupJid, [target], action);
      logViolation(groupJid, target, cmd);
      return send(sock, groupJid, `✅ تم: ${cmd} → @${senderNumber(target)}`, { mentions: [target] });
    } catch {
      return send(sock, groupJid, "❌ فشل التنفيذ. تحقق من الصلاحيات.");
    }
  }

  // التحذيرات
  if (["تحذير", "الغاء_تحذير", "تحذيرات"].includes(cmd)) {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    const key = target || sender;
    if (!target && cmd !== "تحذيرات") return send(sock, groupJid, "منشن العضو أو رد على رسالته.");
    db.warnings[key] ||= [];
    if (cmd === "تحذير") {
      db.warnings[key].push({ at: Date.now(), by: sender });
      saveDB();
      return send(sock, groupJid, `⚠️ تحذير @${senderNumber(key)}\nالعدد: ${db.warnings[key].length}`, { mentions: [key] });
    }
    if (cmd === "الغاء_تحذير") {
      db.warnings[key].pop(); saveDB();
      return send(sock, groupJid, `✅ أُلغي تحذير. العدد: ${db.warnings[key].length}`, { mentions: [key] });
    }
    if (cmd === "تحذيرات") {
      const list = db.warnings[key] || [];
      return send(sock, groupJid, box(`تحذيرات @${senderNumber(key)}`, [
        `العدد: ${list.length}`,
        ...list.slice(-5).map((w, i) => `${i + 1}. ${new Date(w.at).toLocaleString("ar")}`)
      ]), { mentions: [key] });
    }
  }

  // الكتم
  if (cmd === "كتم" || cmd === "الغاء_الكتم") {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    if (!target) return send(sock, groupJid, "منشن العضو أو رد على رسالته.");
    const n = senderNumber(target);
    if (cmd === "كتم") {
      if (!cfg.muted.includes(n)) cfg.muted.push(n);
      saveDB();
      return send(sock, groupJid, `🔇 تم كتم @${n}`, { mentions: [target] });
    } else {
      cfg.muted = cfg.muted.filter(x => x !== n);
      saveDB();
      return send(sock, groupJid, `🔊 تم إلغاء كتم @${n}`, { mentions: [target] });
    }
  }

  // السجلات
  if (cmd === "سجل_المخالفات") {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    const logs = (db.logs || []).filter(x => x.group === groupJid).slice(0, 10);
    return send(sock, groupJid, box("📋 آخر المخالفات", logs.length
      ? logs.map(x => `${x.type} — ${x.user} — ${x.at.slice(0, 16)}`)
      : ["لا توجد مخالفات"]));
  }
  if (cmd === "مخالفاتي") {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    const logs = (db.logs || []).filter(x => x.group === groupJid && x.user === senderNumber(sender)).slice(0, 10);
    return send(sock, groupJid, box("مخالفاتي", logs.length
      ? logs.map(x => `${x.type} — ${x.at.slice(0, 16)}`)
      : ["لا توجد مخالفات"]));
  }

  // منشن
  if (cmd === "منشن" || cmd === "منشن_مخفي") {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    const md = await getGroup(sock, groupJid);
    if (!md) return;
    const ids = md.participants.map(p => normalizeJid(p.id));
    return send(sock, groupJid, arg || "تنبيه للجميع 📢", { mentions: ids });
  }

  // قفل المجموعة
  if (["قفل_المجموعة", "قفل_الدردشة", "فتح_المجموعة", "فتح_الدردشة"].includes(cmd)) {
    if (!groupJid) return send(sock, sender, "داخل المجموعات فقط.");
    if (!privileged) return send(sock, groupJid, "⛔ للمشرفين والمالك.");
    if (!(await botIsAdmin(sock, groupJid))) return send(sock, groupJid, "⚠️ بطوط لازم يكون مشرف.");
    const setting = cmd.startsWith("قفل") ? "announcement" : "not_announcement";
    try {
      await sock.groupSettingUpdate(groupJid, setting);
      return send(sock, groupJid, `✅ تم ${cmd.startsWith("قفل") ? "قفل" : "فتح"} المجموعة.`);
    } catch {
      return send(sock, groupJid, "❌ تعذر تغيير الإعدادات.");
    }
  }

  // ========== الملصقات (شغالة 100%) ==========
  if (cmd === "ملصق" || cmd === "ستيكر" || cmd === "ملصق_دائري") {
    const media = await downloadMedia(msg);
    if (!media || !media.buffer) {
      return send(sock, groupJid || sender, "📷 رد على *صورة* ثم اكتب .ملصق أو .ملصق_دائري");
    }
    await send(sock, groupJid || sender, "⏳ جاري تحويل الصورة إلى ملصق...");
    const circular = cmd === "ملصق_دائري";
    const stickerBuf = await createSticker(media.buffer, circular);
    if (!stickerBuf) {
      return send(sock, groupJid || sender, "❌ فشل تحويل الصورة. جرب صورة أخرى.");
    }
    try {
      await sock.sendMessage(groupJid || sender, {
        sticker: stickerBuf
      });
    } catch (e) {
      console.error("فشل إرسال الملصق:", e.message);
      return send(sock, groupJid || sender, "❌ تعذر إرسال الملصق.");
    }
    return;
  }

  // الزخرفة
  if (cmd.startsWith("زخرفة") || cmd === "خطوط") {
    if (!arg) return send(sock, groupJid || sender, "مثال: .زخرفة Batoot");
    return send(sock, groupJid || sender, box("✨ زخرفة", [
      stylize(arg),
      `『 ${arg} 』`,
      `𓆩 ${arg} 𓆪`,
      `♡ ${arg} ♡`,
      `★ ${arg} ★`
    ]));
  }

  // التحميل
  if (["تحميل", "انستا", "تيك", "فيس", "يوتيوب", "صورة", "فيديو", "صوت"].includes(cmd)) {
    return send(sock, groupJid || sender,
      "📥 لتحميل من يوتيوب/تيك توك/إنستغرام تحتاج تثبيت yt-dlp على السيرفر:\n\n" +
      "sudo apt install yt-dlp\n\n" +
      "ثم يمكن ربطه لاحقاً. حالياً غير مفعّل.");
  }

  // الرشق - نرفض الوهمي
  if (cmd.startsWith("رشق") || ["تحليل_منشور", "نصائح_انتشار", "هاشتاغات"].includes(cmd)) {
    if (cmd === "نصائح_انتشار" || cmd === "هاشتاغات") {
      return send(sock, groupJid || sender, box("📈 نصائح انتشار حقيقية", [
        "1. انشر بانتظام وفي أوقات ذروة",
        "2. استخدم هاشتاغات مرتبطة بالمحتوى",
        "3. تفاعل مع جمهورك بسرعة",
        "4. جودة المحتوى أهم من الكمية",
        "5. لا تستخدم خدمات رشق وهمية (تضر الحساب)"
      ]));
    }
    return send(sock, groupJid || sender, "❌ لا نوفر رشق مشاهدات أو إعجابات وهمية.\nهذا مخالف ويضر الحساب.");
  }

  // أوامر مخصصة
  if (db.custom[cmd]) {
    return send(sock, groupJid || sender, db.custom[cmd]);
  }

  return null;
}

// ========== التشغيل ==========
async function start() {
  if (!OWNER) console.warn("⚠️ OWNER_NUMBER غير مضبوط في .env");

  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, "auth_info_baileys"));
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: P({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Batoot", "Chrome", "1.2.0"],
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "connecting") console.log("🔄 بطوط يتصل...");
    if (connection === "open") console.log("✅ بطوط متصل بنجاح.");
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        console.log("🔄 إعادة الاتصال خلال 3 ثوان...");
        setTimeout(() => start(), 3000);
      } else {
        console.log("❌ تم تسجيل الخروج. احذف auth_info_baileys وأعد الاقتران.");
      }
    }
  });

  if (!state.creds.registered && BOT_PHONE) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(BOT_PHONE);
        console.log("🔐 كود اقتران بطوط:", code);
      } catch (e) {
        console.error("تعذر طلب كود الاقتران:", e.message);
      }
    }, 2500);
  }

  sock.ev.on("group-participants.update", async (update) => {
    try {
      const cfg = groupConfig(update.id);
      if (update.action === "remove" && cfg.antiKickLog) {
        for (const p of update.participants) logViolation(update.id, p, "إزالة عضو", "مراقبة");
        await send(sock, update.id, "⚠️ تم رصد إزالة عضو من المجموعة.");
      }
      if (update.action === "add" && cfg.welcome) {
        await send(sock, update.id, cfg.welcomeText || "أهلاً بك 🦆❤️");
      }
      if (update.action === "remove" && cfg.goodbye) {
        await send(sock, update.id, cfg.goodbyeText || "وداعاً 👋");
      }
    } catch (e) {
      console.error("خطأ participants:", e.message);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = msg.key.remoteJid;
        const sender = normalizeJid(msg.key.participant || msg.key.remoteJid);
        const isGroup = jid.endsWith("@g.us");
        const cfg = isGroup ? groupConfig(jid) : {};
        const body = bodyOf(msg);
        const contentType = getContentType(unwrap(msg));
        const isCmd = body.startsWith(PREFIX);

        if (isGroup && cfg.enabled === false && !isOwner(sender)) continue;

        if (isGroup && cfg.muted?.includes(senderNumber(sender))) {
          await deleteMessage(sock, jid, msg.key);
          continue;
        }

        if (isGroup && !isOwner(sender) && !(await isAdmin(sock, jid, sender))) {
          const isContact = contentType === "contactMessage" || contentType === "contactsArrayMessage";
          const isSticker = contentType === "stickerMessage";
          const tooFast = cfg.antiFlood && rateCheck(`${jid}:${sender}:flood`, 7, 10000);
          const repeated = cfg.antiRepeat && body && rateCheck(`${jid}:${sender}:${body}`, 3, 60000);
          const spam = cfg.antiSpam && rateCheck(`${jid}:${sender}:spam`, 15, 60000);
          const mentionCount = mentioned(msg).length;
          const botLike = cfg.antiBots && rateCheck(`${jid}:${sender}:botlike`, 25, 30000);

          const blocked =
            (cfg.antiLink && isLink(body)) ||
            (cfg.antiContacts && isContact) ||
            (cfg.antiSticker && isSticker) ||
            (cfg.antiMention && mentionCount >= 5) ||
            tooFast || repeated || spam || botLike;

          if (blocked) {
            await deleteMessage(sock, jid, msg.key);
            const why = cfg.antiLink && isLink(body) ? "رابط" :
              isContact ? "جهة اتصال" :
              isSticker ? "ملصق" :
              botLike ? "سلوك بوت" : "رسائل مزعجة";
            logViolation(jid, sender, "حذف رسالة", why);
            if (!rateCheck(`${jid}:notice`, 1, 15000)) {
              await send(sock, jid, `🛡️ تم حذف ${why} من @${senderNumber(sender)}`, { mentions: [sender] });
            }
            continue;
          }
        }

        if (isCmd) {
          const cfgNow = isGroup ? groupConfig(jid) : {};
          await handleCommand(sock, msg, body, isGroup ? jid : null, sender, cfgNow);
        }
      } catch (e) {
        console.error("خطأ رسالة:", e.message);
      }
    }
  });
}

start().catch(e => {
  console.error("تعطل بطوط:", e);
  process.exit(1);
});
