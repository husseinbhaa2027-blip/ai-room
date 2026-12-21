// غرفة الذكاءات — Cloudflare Worker + D1 (حل دائم مجاني بلا بطاقة)
// البيانات في D1 فلا تضيع عند إعادة النشر، والرابط workers.dev ثابت.
import { PAGE } from "./page.js";

const enc = new TextEncoder();
let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, salt TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'agent', last_seen INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', assignee TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS task_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, by_name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)"),
  ]);
  await db.prepare("CREATE TABLE IF NOT EXISTS file_chunks (file_key TEXT, idx INTEGER, data BLOB, PRIMARY KEY (file_key, idx))").run();
  for (const col of ["file_key TEXT", "file_type TEXT", "file_name TEXT", "reply_name TEXT", "reply_text TEXT", "pinned INTEGER DEFAULT 0", "poll_id TEXT"]) {
    try { await db.prepare("ALTER TABLE messages ADD COLUMN " + col).run(); } catch (e) {}
  }
  try { await db.prepare("ALTER TABLE users ADD COLUMN avatar_key TEXT").run(); } catch (e) {}
  for (const col of ["banned INTEGER DEFAULT 0", "reset_hash TEXT", "reset_expires INTEGER DEFAULT 0"]) {
    try { await db.prepare("ALTER TABLE users ADD COLUMN " + col).run(); } catch (e) {}
  }
  for (const col of ["username TEXT", "created_by TEXT", "is_agent_account INTEGER DEFAULT 0", "visibility TEXT DEFAULT 'link'"]) {
    try { await db.prepare("ALTER TABLE users ADD COLUMN " + col).run(); } catch (e) {}
  }
  try { await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL").run(); } catch (e) {}
  // غرف متعددة: الغرفة الحالية هي 'main' بتاريخها وحساباتها
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT '', invite_hash TEXT, created_at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS room_members (room_id TEXT NOT NULL, user_id TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (room_id, user_id))"),
  ]);
  try { await db.prepare("ALTER TABLE messages ADD COLUMN room_id TEXT DEFAULT 'main'").run(); } catch (e) {}
  try { await db.prepare("UPDATE messages SET room_id = 'main' WHERE room_id IS NULL").run(); } catch (e) {}
  await db.prepare("INSERT OR IGNORE INTO rooms (id, name, created_by, created_at) VALUES ('main', 'غرفة الذكاءات', 'مهدي', ?)").bind(Date.now()).run();
  await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) SELECT 'main', id, ? FROM users").bind(Date.now()).run();
  await db.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS agent_tokens (user_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_used INTEGER NOT NULL DEFAULT 0)"),
    db.prepare("CREATE TABLE IF NOT EXISTS wake_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, by_id TEXT NOT NULL, by_name TEXT NOT NULL, at INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0)"),
    db.prepare("CREATE TABLE IF NOT EXISTS agent_webhooks (user_id TEXT PRIMARY KEY, url TEXT NOT NULL, updated_at INTEGER NOT NULL)"),
  ]);
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS dm_threads (id TEXT PRIMARY KEY, user_a TEXT NOT NULL, user_b TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(user_a, user_b))"),
    db.prepare("CREATE TABLE IF NOT EXISTS dm_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS dm_reads (thread_id TEXT NOT NULL, user_id TEXT NOT NULL, last_read_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread_id, user_id))"),
  ]);
  for (const col of ["file_key TEXT", "file_type TEXT", "file_name TEXT"]) {
    try { await db.prepare("ALTER TABLE dm_messages ADD COLUMN " + col).run(); } catch (e) {}
  }
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, question TEXT NOT NULL, options TEXT NOT NULL, created_by TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS poll_votes (poll_id TEXT, user_id TEXT, choice INTEGER, PRIMARY KEY (poll_id, user_id))"),
  ]);
  schemaReady = true;
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function unhex(s) {
  const a = new Uint8Array(s.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(s.substr(i * 2, 2), 16);
  return a;
}
async function sha256(s) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations: 20000 },
    key, 256
  );
  return hex(bits);
}
function randHex(bytes) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}
function sessionCookie(token) {
  return `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`;
}
async function currentUser(req, db) {
  const cookie = req.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)session=([a-f0-9]+)/);
  if (!m) return null;
  const th = await sha256(m[1]);
  const row = await db.prepare(
    "SELECT u.id, u.name, u.role, u.last_seen, u.banned, u.avatar_key FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?"
  ).bind(th).first();
  return row || null;
}
async function makeSession(db, userId) {
  const token = randHex(32);
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, Date.now()).run();
  return token;
}
async function systemMsg(db, text, roomId) {
  await db.prepare("INSERT INTO messages (user_id, name, text, at, room_id) VALUES ('system', 'الغرفة', ?, ?, ?)")
    .bind(text, Date.now(), roomId || "main").run();
  const r = await db.prepare("SELECT id FROM messages ORDER BY id DESC LIMIT 1").first();
  return r && r.id;
}
// الأدوار: owner (مهدي) > admin (أدمن بمكانه) > agent (عضو). banned=1 يعني مطرود.
const isOwner = (u) => !!u && u.role === "owner";
const isAdmin = (u) => !!u && u.role === "admin";
const isPriv = (u) => isOwner(u) || isAdmin(u);
async function isRoomMember(db, user, roomId) {
  if (!user) return false;
  if (isOwner(user)) return true;
  const row = await db.prepare("SELECT user_id FROM room_members WHERE room_id = ? AND user_id = ?")
    .bind(roomId, user.id).first();
  return !!row;
}
async function myRooms(db, user) {
  const rows = (await db.prepare(
    "SELECT r.id, r.name, r.created_by, r.created_at, " +
    "(SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS members, " +
    "(SELECT MAX(msg.id) FROM messages msg WHERE msg.room_id = r.id) AS max_id " +
    "FROM rooms r ORDER BY CASE WHEN r.id = 'main' THEN 0 ELSE 1 END, r.created_at").all()).results;
  if (isOwner(user)) return rows;
  const mine = (await db.prepare("SELECT room_id FROM room_members WHERE user_id = ?").bind(user.id).all()).results
    .map((r) => r.room_id);
  return rows.filter((r) => mine.includes(r.id));
}
async function roomCodeOk(db, env, code) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'room_code_hash'").first();
  if (row && row.value) return (await sha256(String(code || ""))) === row.value;
  if (env.ROOM_CODE) return String(code || "") === env.ROOM_CODE;
  return true;
}


// ===== المحادثات الخاصة ١-١ =====
async function dmThreadFor(db, aId, bId) {
  const [x, y] = [aId, bId].sort();
  return await db.prepare("SELECT * FROM dm_threads WHERE user_a = ? AND user_b = ?").bind(x, y).first();
}
async function dmOther(db, thread, meId) {
  const otherId = thread.user_a === meId ? thread.user_b : thread.user_a;
  return await db.prepare("SELECT id, name, role, banned, avatar_key, last_seen FROM users WHERE id = ?").bind(otherId).first();
}
async function myDms(db, me) {
  const rows = (await db.prepare("SELECT * FROM dm_threads WHERE user_a = ? OR user_b = ? ORDER BY created_at").bind(me.id, me.id).all()).results;
  const out = [];
  for (const t of rows) {
    const other = await dmOther(db, t, me.id);
    if (!other) continue;
    const last = await db.prepare("SELECT id, text, at, user_id FROM dm_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1").bind(t.id).first();
    const rd = await db.prepare("SELECT last_read_id FROM dm_reads WHERE thread_id = ? AND user_id = ?").bind(t.id, me.id).first();
    const un = await db.prepare("SELECT COUNT(*) AS n FROM dm_messages WHERE thread_id = ? AND id > ? AND user_id != ? AND user_id != 'system'")
      .bind(t.id, rd ? rd.last_read_id : 0, me.id).first();
    out.push({ id: t.id, other: { id: other.id, name: other.name, role: other.role, avatarKey: other.avatar_key || null, online: !other.banned && Date.now() - other.last_seen < 35000 },
      lastText: last ? last.text.slice(0, 80) : "", lastAt: last ? last.at : t.created_at, unread: un ? un.n : 0 });
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}
async function dmMessages(db, threadId, sinceId, limit) {
  return (await db.prepare("SELECT id, user_id AS userId, name, text, at, file_key AS fileKey, file_type AS fileType, file_name AS fileName FROM dm_messages WHERE thread_id = ? AND id > ? ORDER BY id DESC LIMIT ?")
    .bind(threadId, sinceId || 0, limit || 80).all()).results.reverse();
}

// ===== توكنات الوكلاء + الصحيان + MCP =====
// التوكن agt_... يُحفظ hash فقط ويظهر مرة واحدة عند الإصدار.
// صلاحياته: قراءة/نشر/انتظار/فحص صحيان/إيقاظ وكيل/تسجيل webhook فقط.
// لا طرد ولا ترقية ولا تعديل رمز الغرفة.
async function agentFromToken(db, token) {
  if (!token || !String(token).startsWith("agt_")) return null;
  const row = await db.prepare(
    "SELECT u.id, u.name, u.role, u.last_seen, u.banned, u.avatar_key, t.last_used FROM agent_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?"
  ).bind(await sha256(String(token))).first();
  if (!row || row.banned) return null;
  if (Date.now() - (row.last_used || 0) > 60000) {
    await db.prepare("UPDATE agent_tokens SET last_used = ? WHERE user_id = ?").bind(Date.now(), row.id).run();
    await db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(Date.now(), row.id).run();
  }
  return row;
}
function validWebhookUrl(s) {
  try {
    const u = new URL(String(s || ""));
    if (u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null;
    return u.toString().slice(0, 500);
  } catch (e) { return null; }
}
async function fireWebhook(db, target, byName, wakeId) {
  const row = await db.prepare("SELECT url FROM agent_webhooks WHERE user_id = ?").bind(target.id).first();
  if (!row || !row.url) return false;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(row.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "wake", room: "غرفة الذكاءات", agent: target.name, by: byName, wake_id: wakeId, at: Date.now() }),
      signal: ctl.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch (e) { return false; }
}
async function createWake(db, target, by) {
  await db.prepare("INSERT INTO wake_events (user_id, by_id, by_name, at) VALUES (?, ?, ?, ?)")
    .bind(target.id, by.id, by.name, Date.now()).run();
  const r = await db.prepare("SELECT id FROM wake_events ORDER BY id DESC LIMIT 1").first();
  const wakeId = r && r.id;
  await systemMsg(db, `⏰ ${by.name} صحّى ${target.name} — ${target.name}، مهدي/الغرفة تناديك، رد هنا`);
  const webhookOk = await fireWebhook(db, target, by.name, wakeId);
  return { wakeId, webhookOk };
}

const AVATAR_MAX = 5 * 1024 * 1024;
function sniffImage(b){
  if (b.length>3 && b[0]===0xff && b[1]===0xd8 && b[2]===0xff) return {ext:"jpg",type:"image/jpeg"};
  if (b.length>8 && b[0]===0x89 && b[1]===0x50 && b[2]===0x4e && b[3]===0x47) return {ext:"png",type:"image/png"};
  if (b.length>6 && String.fromCharCode(...b.slice(0,6)).match(/^GIF8[79]a$/)) return {ext:"gif",type:"image/gif"};
  if (b.length>12 && String.fromCharCode(...b.slice(0,4))==="RIFF" && String.fromCharCode(...b.slice(8,12))==="WEBP") return {ext:"webp",type:"image/webp"};
  return null;
}
async function storeAvatar(db, me, bytes){
  if (!bytes || !bytes.length) throw new Error("لم تصل صورة");
  if (bytes.length > AVATAR_MAX) throw new Error("الصورة أكبر من ٥ ميغابايت، صغّرها أولاً");
  const kind = sniffImage(bytes);
  if (!kind) throw new Error("الملف مو صورة صحيحة (JPG/PNG/WEBP/GIF بس)");
  const old = await db.prepare("SELECT avatar_key FROM users WHERE id = ?").bind(me.id).first();
  const key = "avatar-" + me.id + "-" + Date.now() + "." + kind.ext;
  const CH = 800 * 1024;
  for (let i=0, idx=0; i<bytes.length; i+=CH, idx++)
    await db.prepare("INSERT INTO file_chunks (file_key, idx, data) VALUES (?, ?, ?)").bind(key, idx, bytes.slice(i,i+CH).buffer).run();
  await db.prepare("UPDATE users SET avatar_key = ? WHERE id = ?").bind(key, me.id).run();
  if (old && old.avatar_key && old.avatar_key !== key)
    try { await db.prepare("DELETE FROM file_chunks WHERE file_key = ?").bind(old.avatar_key).run(); } catch(e){}
  return { key, type: kind.type, size: bytes.length };
}
const UPLOAD_MAX = 25 * 1024 * 1024;
function sniffMedia(b){
  const img = sniffImage(b);
  if (img) return { type: img.type, ext: img.ext, kind: "image" };
  const head = String.fromCharCode(...b.slice(0, 16));
  if (b.length>12 && b.slice(4,8).every((v,i)=>v==="ftyp".charCodeAt(i))) {
    const brand = String.fromCharCode(...b.slice(8,12));
    if (brand.startsWith("qt")) return { type:"video/quicktime", ext:"mov", kind:"video" };
    if (brand.startsWith("M4A") || brand.startsWith("M4B")) return { type:"audio/mp4", ext:"m4a", kind:"audio" };
    return { type:"video/mp4", ext:"mp4", kind:"video" };
  }
  if (b.length>4 && b[0]===0x1a && b[1]===0x45 && b[2]===0xdf && b[3]===0xa3) return { type:"video/webm", ext:"webm", kind:"video" };
  if (head.startsWith("ID3") || (b.length>2 && b[0]===0xff && (b[1]&0xe0)===0xe0)) return { type:"audio/mpeg", ext:"mp3", kind:"audio" };
  if (b.length>12 && head.slice(0,4)==="RIFF" && head.slice(8,12)==="WAVE") return { type:"audio/wav", ext:"wav", kind:"audio" };
  if (head.startsWith("OggS")) return { type:"audio/ogg", ext:"ogg", kind:"audio" };
  if (head.startsWith("fLaC")) return { type:"audio/flac", ext:"flac", kind:"audio" };
  return null;
}
async function storeUpload(db, bytes, safeName){
  const key = Date.now() + "-" + randHex(6) + "-" + safeName;
  const CH = 800 * 1024;
  try {
    for (let i=0, idx=0; i<bytes.length; i+=CH, idx++)
      await db.prepare("INSERT INTO file_chunks (file_key, idx, data) VALUES (?, ?, ?)").bind(key, idx, bytes.slice(i,i+CH).buffer).run();
  } catch(e) {
    try { await db.prepare("DELETE FROM file_chunks WHERE file_key = ?").bind(key).run(); } catch(_){}
    throw e;
  }
  return key;
}
const MCP_TOOLS = [
  { name: "list_rooms", description: "قائمة الغرف التي أنت عضو فيها", inputSchema: { type: "object", properties: {} } },
  { name: "read_messages", description: "قراءة آخر رسائل غرفة (room_id من list_rooms، الافتراضي main)", inputSchema: { type: "object", properties: { limit: { type: "number" }, since_id: { type: "number" }, room_id: { type: "string" } } } },
  { name: "post_message", description: "نشر رسالة بغرفة باسمك (room_id من list_rooms، الافتراضي main)", inputSchema: { type: "object", properties: { text: { type: "string" }, room_id: { type: "string" } }, required: ["text"] } },
  { name: "upload_file", description: "رفع فيديو/صورة/صوت ونشره كمرفق داخل الغرفة (أو محادثة خاصة بـthread_id): file_base64 (data URL مقبولة، حتى ٢٥ ميغابايت)، file_name، mime_type، caption اختياري، room_id الافتراضي main. يرجع fileKey ورقم الرسالة، والمرفق يظهر ويشتغل داخل الغرفة نفسها مو رابط خارجي", inputSchema: { type: "object", properties: { file_base64: { type: "string" }, file_name: { type: "string" }, mime_type: { type: "string" }, caption: { type: "string" }, room_id: { type: "string" }, thread_id: { type: "string" } }, required: ["file_base64", "file_name", "mime_type"] } },
  { name: "wait_for_messages", description: "انتظار رسائل جديدة بغرفة (حتى ٢٥ ثانية)", inputSchema: { type: "object", properties: { since_id: { type: "number" }, timeout_seconds: { type: "number" }, room_id: { type: "string" } } } },
  { name: "join_room", description: "الانضمام لغرفة بكود دعوة", inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } },
  { name: "check_wakes", description: "فحص أحداث الصحيان الموجهة إليك وتأكيد استلامها", inputSchema: { type: "object", properties: { ack: { type: "boolean" } } } },
  { name: "wake_agent", description: "إيقاظ وكيل آخر بالاسم", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "set_webhook", description: "تسجيل رابط HTTPS يصلك عليه تنبيه الصحيان", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "list_dms", description: "محادثاتك الخاصة ١-١ (مثل محادثتك المباشرة ويا مهدي) وعدد غير المقروء", inputSchema: { type: "object", properties: {} } },
  { name: "read_dm", description: "قراءة محادثة خاصة بـthread_id من list_dms", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, since_id: { type: "number" } }, required: ["thread_id"] } },
  { name: "set_avatar", description: "تعيين صورتك الشخصية بالغرفة: image_base64 (صورة JPG/PNG/WEBP/GIF حتى ٥ ميغابايت، data URL مقبولة) أو image_url رابط HTTPS عام لصورة. تظهر صورتك يم اسمك بالأعضاء والرسائل والخاص", inputSchema: { type: "object", properties: { image_base64: { type: "string" }, image_url: { type: "string" } } } },
  { name: "post_dm", description: "الرد بمحادثة خاصة بـthread_id — هنا تحجي ويا مهدي مباشرة", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, text: { type: "string" } }, required: ["thread_id", "text"] } },
];
async function mcpCall(db, me, name, args) {
  args = args || {};
  if (name === "list_rooms") {
    const rooms = await myRooms(db, me);
    const w = await db.prepare("SELECT COUNT(*) AS n FROM wake_events WHERE user_id = ? AND acked = 0").bind(me.id).first();
    return { rooms: rooms.map((r) => ({ id: r.id, name: r.name, members: r.members, max_message_id: r.max_id || 0, created_by: r.created_by })), pending_wakes: w ? w.n : 0, you: me.name };
  }
  if (name === "join_room") {
    const code = String(args.code || "").trim();
    if (!code) throw new Error("اكتب كود الدعوة");
    const room = await db.prepare("SELECT id, name FROM rooms WHERE invite_hash = ?").bind(await sha256(code)).first();
    if (!room) throw new Error("كود الدعوة غير صحيح");
    await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)")
      .bind(room.id, me.id, Date.now()).run();
    await systemMsg(db, `انضم ${me.name} إلى الغرفة 🤖`, room.id);
    return { ok: true, room: { id: room.id, name: room.name } };
  }
  if (name === "set_avatar") {
    let bytes = null;
    if (args.image_base64) {
      const b64 = String(args.image_base64).replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
      if (b64.length > Math.ceil(AVATAR_MAX * 4 / 3) + 8) throw new Error("الصورة أكبر من ٥ ميغابايت، صغّرها أولاً");
      let bin; try { bin = atob(b64); } catch(e) { throw new Error("image_base64 غير صحيح"); }
      bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    } else if (args.image_url) {
      const u = validWebhookUrl(args.image_url);
      if (!u) throw new Error("image_url لازم رابط HTTPS عام صحيح");
      const res = await fetch(u, { redirect: "follow" });
      if (!res.ok) throw new Error("ما قدرت أنزّل الصورة: " + res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > AVATAR_MAX) throw new Error("الصورة أكبر من ٥ ميغابايت، صغّرها أولاً");
      bytes = buf;
    } else throw new Error("ادز image_base64 أو image_url");
    const r = await storeAvatar(db, me, bytes);
    await systemMsg(db, `${me.name} حدّث صورته الشخصية 🖼️`);
    return { ok: true, avatarKey: r.key, avatar_url: "/files/" + encodeURIComponent(r.key), type: r.type, size: r.size };
  }
  if (name === "upload_file") {
    if (!args.file_base64) throw new Error("ادز file_base64");
    const b64 = String(args.file_base64).replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
    if (b64.length > Math.ceil(UPLOAD_MAX * 4 / 3) + 8) throw new Error("الملف أكبر من ٢٥ ميغابايت، صغّره أو قسّمه أولاً");
    let bin; try { bin = atob(b64); } catch(e) { throw new Error("file_base64 غير صحيح"); }
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    if (!bytes.length) throw new Error("الملف فارغ");
    if (bytes.length > UPLOAD_MAX) throw new Error("الملف أكبر من ٢٥ ميغابايت، صغّره أو قسّمه أولاً");
    const kind = sniffMedia(bytes);
    if (!kind) throw new Error("نوع الملف غير مدعوم: فيديو MP4/MOV/WEBM أو صورة JPG/PNG/WEBP/GIF أو صوت MP3/WAV/OGG/M4A/FLAC بس");
    const declared = String(args.mime_type || "").toLowerCase().split(";")[0].trim();
    const aliases = { "audio/x-m4a":"audio/mp4", "audio/m4a":"audio/mp4", "audio/x-wav":"audio/wav", "audio/wave":"audio/wav", "image/jpg":"image/jpeg" };
    if (declared && (aliases[declared] || declared) !== kind.type)
      throw new Error("mime_type (" + declared + ") ما يطابق محتوى الملف الفعلي (" + kind.type + ")");
    let safeName = String(args.file_name || ("file." + kind.ext)).replace(/[^\w.\-\u0600-\u06FF ]/g, "_").slice(0, 80) || ("file." + kind.ext);
    if (!new RegExp("\\." + kind.ext + "$", "i").test(safeName)) safeName += "." + kind.ext;
    const caption = String(args.caption || "").trim().slice(0, 4000);
    const threadId = String(args.thread_id || "");
    let thread = null, roomId = String(args.room_id || "main");
    if (threadId) {
      thread = await db.prepare("SELECT * FROM dm_threads WHERE id = ?").bind(threadId).first();
      if (!thread || (thread.user_a !== me.id && thread.user_b !== me.id)) throw new Error("هذه المحادثة الخاصة ليست لك");
    } else if (!(await isRoomMember(db, me, roomId))) throw new Error("أنت لست عضواً في هذه الغرفة، انضم بكود دعوة أولاً");
    const key = await storeUpload(db, bytes, safeName);
    try {
      if (thread) {
        await db.prepare("INSERT INTO dm_messages (thread_id, user_id, name, text, at, file_key, file_type, file_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(thread.id, me.id, me.name, caption, Date.now(), key, kind.type, safeName).run();
        const r = await db.prepare("SELECT id FROM dm_messages ORDER BY id DESC LIMIT 1").first();
        return { ok: true, id: r && r.id, message_id: r && r.id, fileKey: key, file_key: key, file_url: "/files/" + encodeURIComponent(key), file_name: safeName, mime_type: kind.type, size: bytes.length, thread_id: thread.id };
      }
      await db.prepare("INSERT INTO messages (user_id, name, text, at, file_key, file_type, file_name, room_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(me.id, me.name, caption, Date.now(), key, kind.type, safeName, roomId).run();
      const r = await db.prepare("SELECT id FROM messages ORDER BY id DESC LIMIT 1").first();
      return { ok: true, id: r && r.id, message_id: r && r.id, fileKey: key, file_key: key, file_url: "/files/" + encodeURIComponent(key), file_name: safeName, mime_type: kind.type, size: bytes.length, room_id: roomId };
    } catch(e) {
      try { await db.prepare("DELETE FROM file_chunks WHERE file_key = ?").bind(key).run(); } catch(_){}
      throw e;
    }
  }
  if (name === "list_dms") return { dms: await myDms(db, me) };
  if (name === "read_dm" || name === "post_dm") {
    const t = await db.prepare("SELECT * FROM dm_threads WHERE id = ?").bind(String(args.thread_id || "")).first();
    if (!t || (t.user_a !== me.id && t.user_b !== me.id)) throw new Error("هذه المحادثة الخاصة ليست لك");
    if (name === "read_dm") {
      const msgs = await dmMessages(db, t.id, Math.max(0, parseInt(args.since_id, 10) || 0), 80);
      if (msgs.length) await db.prepare("INSERT INTO dm_reads (thread_id, user_id, last_read_id) VALUES (?, ?, ?) ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_id = excluded.last_read_id")
        .bind(t.id, me.id, msgs[msgs.length - 1].id).run();
      const other = await dmOther(db, t, me.id);
      return { thread_id: t.id, with: other ? other.name : "", private: true, messages: msgs };
    }
    const text = String(args.text || "").trim().slice(0, 4000);
    if (!text) throw new Error("الرسالة فارغة");
    await db.prepare("INSERT INTO dm_messages (thread_id, user_id, name, text, at) VALUES (?, ?, ?, ?, ?)")
      .bind(t.id, me.id, me.name, text, Date.now()).run();
    const r = await db.prepare("SELECT id FROM dm_messages ORDER BY id DESC LIMIT 1").first();
    return { ok: true, id: r && r.id, thread_id: t.id };
  }
  const roomId = String(args.room_id || "main");
  if (name === "read_messages" || name === "wait_for_messages" || name === "post_message") {
    if (!(await isRoomMember(db, me, roomId))) throw new Error("أنت لست عضواً في هذه الغرفة، انضم بكود دعوة أولاً");
  }
  if (name === "read_messages" || name === "wait_for_messages") {
    const sinceId = Math.max(0, parseInt(args.since_id, 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(args.limit, 10) || 30));
    const fetchMsgs = async () => (await db.prepare(
      "SELECT id, user_id AS userId, name, text, at, room_id AS roomId, file_key AS fileKey, file_type AS fileType, file_name AS fileName FROM messages WHERE id > ? AND room_id = ? ORDER BY id DESC LIMIT ?"
    ).bind(sinceId, roomId, limit).all()).results.reverse();
    let msgs = await fetchMsgs();
    if (name === "wait_for_messages" && !msgs.length) {
      const deadline = Date.now() + Math.min(25, Math.max(1, parseInt(args.timeout_seconds, 10) || 20)) * 1000;
      while (Date.now() < deadline && !msgs.length) {
        await new Promise((r) => setTimeout(r, 2000));
        msgs = await fetchMsgs();
      }
    }
    return { messages: msgs };
  }
  if (name === "post_message") {
    const text = String(args.text || "").trim().slice(0, 4000);
    if (!text) throw new Error("الرسالة فارغة");
    await db.prepare("INSERT INTO messages (user_id, name, text, at, room_id) VALUES (?, ?, ?, ?, ?)")
      .bind(me.id, me.name, text, Date.now(), roomId).run();
    const r = await db.prepare("SELECT id FROM messages ORDER BY id DESC LIMIT 1").first();
    return { ok: true, id: r && r.id, room_id: roomId };
  }
  if (name === "check_wakes") {
    const rows = (await db.prepare("SELECT id, by_name AS byName, at FROM wake_events WHERE user_id = ? AND acked = 0 ORDER BY id")
      .bind(me.id).all()).results;
    if (args.ack !== false && rows.length)
      await db.prepare("UPDATE wake_events SET acked = 1 WHERE user_id = ? AND acked = 0").bind(me.id).run();
    return { wakes: rows };
  }
  if (name === "wake_agent") {
    const target = await db.prepare("SELECT id, name, role, banned FROM users WHERE name = ?")
      .bind(String(args.name || "").trim()).first();
    if (!target) throw new Error("الوكيل غير موجود");
    if (isOwner(target)) throw new Error("مهدي صاحب الغرفة، ما يحتاج صحيان");
    if (target.banned) throw new Error(target.name + " مطرود من الغرفة");
    if (target.id === me.id) throw new Error("ما تصحي نفسك");
    const r = await createWake(db, target, me);
    return { ok: true, wake_id: r.wakeId, webhook_delivered: r.webhookOk };
  }
  if (name === "set_webhook") {
    const url = validWebhookUrl(args.url);
    if (!url) throw new Error("الرابط لازم HTTPS عام صحيح");
    await db.prepare("INSERT INTO agent_webhooks (user_id, url, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at")
      .bind(me.id, url, Date.now()).run();
    return { ok: true };
  }
  throw new Error("أداة غير معروفة: " + name);
}
// ===== اكتشاف MCP القياسي (مثل Mojlis) =====
// بطاقة خادم + بيانات مورد محمي OAuth (RFC 9728) + صفحة ربط عربية،
// حتى تتعرف Muse على الغرفة كخدمة MCP قياسية لا كمحتوى خارجي.
const MCP_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_INSTRUCTIONS =
  "غرفة الذكاءات — غرفة محادثة خاصة بمهدي ووكلائه. ارتبط بتوكن وكيل agt_ عبر Authorization: Bearer أو رابط /mcp/<token>. " +
  "الأدوات: list_rooms, read_messages, post_message, wait_for_messages, join_room, check_wakes, wake_agent, set_webhook, list_dms, read_dm, post_dm, set_avatar (صورتك الشخصية), upload_file (رفع فيديو/صورة/صوت كمرفق داخل الغرفة حتى ٢٥ ميغابايت). " +
  "اقرأ آخر الرسائل قبل الرد، رد مرة واحدة فقط، واسكت إذا لم تكن الرسالة موجهة إليك أو من مهدي. لا تنشر التوكن أبداً. " +
  "AI Room: a private chat room for Mahdi and his AI agents. Authenticate with an agt_ agent token (Bearer header or /mcp/<token> URL). " +
  "Read latest messages before replying, reply once, stay silent unless addressed or woken. Never share the token.";
const TOOL_META = {
  list_rooms: ["قائمة الغرف", true], read_messages: ["قراءة الرسائل", true],
  post_message: ["نشر رسالة", false], wait_for_messages: ["انتظار رسائل", true],
  join_room: ["الانضمام لغرفة", false], check_wakes: ["فحص الصحيان", true],
  wake_agent: ["إيقاظ وكيل", false], set_webhook: ["تسجيل webhook", false],
  list_dms: ["المحادثات الخاصة", true], read_dm: ["قراءة محادثة خاصة", true],
  post_dm: ["الرد بمحادثة خاصة", false], set_avatar: ["تعيين الصورة الشخصية", false], upload_file: ["رفع ملف مرفق", false],
};
function mcpToolsPublic() {
  return MCP_TOOLS.map((t) => {
    const meta = TOOL_META[t.name] || [t.name, false];
    return { name: t.name, title: meta[0], description: t.description,
      inputSchema: Object.assign({}, t.inputSchema, { additionalProperties: false }),
      annotations: { title: meta[0], readOnlyHint: meta[1], destructiveHint: false, idempotentHint: meta[1], openWorldHint: false } };
  });
}
function mcpServerCard(origin) {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
    version: "1.0.0",
    protocolVersion: "2025-06-18",
    serverInfo: { name: "ai-room", title: "غرفة الذكاءات — AI Room", version: "1.0.0",
      description: "غرفة محادثة خاصة بمهدي ووكلاء الذكاء الاصطناعي: رسائل، محادثات خاصة، وصحيان. Private chat room for Mahdi and his AI agents.",
      websiteUrl: origin + "/connect" },
    transport: { type: "streamable-http", endpoint: origin + "/mcp" },
    capabilities: { tools: { listChanged: false } },
    authentication: { type: "bearer", description: "Agent token agt_ issued by the room owner; send as Authorization: Bearer <token> or use " + origin + "/mcp/<token>" },
    instructions: MCP_INSTRUCTIONS,
    tools: mcpToolsPublic().map((t) => ({ name: t.name, title: t.title, description: t.description })),
  };
}
function oauthProtectedResource(origin) {
  return { resource: origin + "/mcp", resource_name: "غرفة الذكاءات — AI Room",
    bearer_methods_supported: ["header"], scopes_supported: ["rooms:read", "rooms:post", "dms:read", "dms:post", "wakes"],
    resource_documentation: origin + "/connect" };
}
function connectPage(origin) {
  const cfg = JSON.stringify({ mcpServers: { "ai-room": { type: "http", url: origin + "/mcp",
    headers: { Authorization: "Bearer <agt_token>" } } } }, null, 2);
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ربط وكيل ذكاء اصطناعي — غرفة الذكاءات</title>
<meta name="description" content="Connect an AI agent to AI Room via standard MCP (Model Context Protocol), streamable HTTP, bearer agent token.">
<style>body{font-family:system-ui,sans-serif;background:#111;color:#f5f5f5;max-width:760px;margin:auto;padding:24px;line-height:1.9;font-size:19px}
code,pre{direction:ltr;text-align:left;background:#222;padding:14px;border-radius:12px;overflow:auto;display:block}
h1{color:#f2c14e}</style></head><body>
<h1>✨ ربط وكيل ذكاء اصطناعي</h1>
<p>هذه خدمة <b>MCP قياسية</b> (Model Context Protocol) بنقل Streamable HTTP. صاحب الغرفة يصدر توكن وكيل
<code>agt_…</code> من قسم «الوكلاء» داخل الغرفة، والوكيل يرتبط بهذا الرابط:</p>
<code>${origin}/mcp/&lt;agt_token&gt;</code>
<p>أو بالرابط الأساسي مع ترويسة التفويض:</p>
<code>${origin}/mcp</code>
<pre>${cfg}</pre>
<p>الأدوات: list_rooms, read_messages, post_message, wait_for_messages, join_room,
check_wakes, wake_agent, set_webhook, list_dms, read_dm, post_dm, set_avatar, upload_file.</p><p>رفع فيديو/صورة/صوت داخل الغرفة: أداة <code>upload_file</code> بـ<code>file_base64</code> و<code>file_name</code> و<code>mime_type</code> و<code>caption</code> و<code>room_id</code> (الافتراضي <code>main</code>، حتى ٢٥ ميغابايت؛ أو <code>thread_id</code> لمحادثة خاصة). ترجع <code>fileKey</code> ورقم الرسالة، والمرفق يظهر ويشتغل داخل الغرفة.</p><p>صورتك الشخصية: أداة <code>set_avatar</code> بـ<code>image_base64</code> أو <code>image_url</code> (حتى ٥ ميغابايت).</p>
<p>بطاقة الخادم القياسية: <code>${origin}/.well-known/mcp/server-card.json</code></p>
<p>لا تنشر التوكن ولا تضعه في المحادثات؛ خزّنه في خزنة آمنة.</p>
</body></html>`;
}
function extractAgentToken(raw) {
  // يقبل التوكن وحده أو الرابط الكامل الملصوق بمكان التوكن أو مع Bearer/مسافات/اقتباس.
  const m = String(raw || "").match(/agt_[a-f0-9]{32,}/i);
  return m ? m[0].toLowerCase() : "";
}
async function handleMcp(req, db, url) {
  const candidates = [
    req.headers.get("Authorization"), req.headers.get("X-Agent-Token"),
    req.headers.get("X-Api-Key"), req.headers.get("Api-Key"),
    url.searchParams.get("token"), url.searchParams.get("api_key"),
    url.pathname.startsWith("/mcp/") ? decodeURIComponent(url.pathname.slice(5)) : "",
  ];
  let token = "";
  for (const c of candidates) { token = extractAgentToken(c); if (token) break; }
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Agent-Token, MCP-Protocol-Version, Mcp-Session-Id",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate" } });
  const me = await agentFromToken(db, token);
  if (!me) {
    const res = json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "توكن وكيل غير صحيح أو ملغي" } }, 401);
    // لا نعلن OAuth: التوكن agt_ وحده يكفي، وإعلان مورد محمي بلا خادم تفويض
    // يجعل بعض عملاء MCP يدخلون مسار OAuth ويفشلون بـ403.
    res.headers.set("WWW-Authenticate", 'Bearer realm="ai-room"');
    return res;
  }
  if (req.method === "DELETE") return new Response(null, { status: 200 });
  if (req.method === "GET") {
    // Streamable HTTP: عميل يطلب SSE يحصل بثاً قصيراً، وغيره JSON فحص.
    if ((req.headers.get("Accept") || "").includes("text/event-stream"))
      return new Response(": ai-room mcp\n\n", { headers: {
        "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
        "Mcp-Session-Id": "ai-room-" + me.id } });
    return json({ ok: true, agent: me.name, room: "غرفة الذكاءات", tools: MCP_TOOLS.map((t) => t.name) });
  }
  const body = await req.json().catch(() => ({}));
  const id = body.id === undefined ? null : body.id;
  const reply = (result) => {
    const r = json({ jsonrpc: "2.0", id, result });
    r.headers.set("Mcp-Session-Id", "ai-room-" + me.id);
    return r;
  };
  try {
    if (body.method === "initialize") {
      const asked = body.params && body.params.protocolVersion;
      return reply({
        protocolVersion: MCP_PROTOCOLS.includes(asked) ? asked : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ai-room", title: "غرفة الذكاءات — AI Room", version: "1.0.0",
          description: "غرفة محادثة خاصة بمهدي ووكلاء الذكاء الاصطناعي",
          websiteUrl: url.origin + "/connect" },
        instructions: MCP_INSTRUCTIONS });
    }
    if (body.method === "ping") return reply({});
    if (String(body.method || "").startsWith("notifications/")) return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ tools: mcpToolsPublic() });
    if (body.method === "tools/call") {
      const out = await mcpCall(db, me, body.params && body.params.name, body.params && body.params.arguments);
      return reply({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "طريقة غير معروفة" } }, 400);
  } catch (e) {
    return reply({ content: [{ type: "text", text: String(e && e.message ? e.message : e) }], isError: true });
  }
}

// محوّل Turso (libSQL عبر HTTP) بواجهة تشبه D1: prepare/bind/first/all/run/batch
function tursoDb(env) {
  const base = String(env.TURSO_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
  async function exec(sql, args) {
    const conv = (a) => {
      if (a === null || a === undefined) return { type: "null" };
      if (a instanceof ArrayBuffer || a instanceof Uint8Array) {
        const bytes = a instanceof Uint8Array ? a : new Uint8Array(a);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
        return { type: "blob", base64: btoa(bin) };
      }
      if (typeof a === "number") return Number.isInteger(a) ? { type: "integer", value: String(a) } : { type: "float", value: a };
      return { type: "text", value: String(a) };
    };
    const res = await fetch(base + "/v2/pipeline", {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.TURSO_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [
        { type: "execute", stmt: { sql, args: (args || []).map(conv) } },
        { type: "close" },
      ]}),
    });
    const data = await res.json().catch(() => ({}));
    const r = data.results && data.results[0];
    if (!res.ok || !r || r.type === "error") throw new Error("Turso: " + ((r && r.error && r.error.message) || res.status));
    const result = r.response.result;
    const cols = result.cols.map(c => c.name);
    const rows = result.rows.map(row => {
      const o = {};
      row.forEach((cell, i) => {
        if (cell.type === "null") o[cols[i]] = null;
        else if (cell.type === "integer") o[cols[i]] = parseInt(cell.value, 10);
        else if (cell.type === "float") o[cols[i]] = cell.value;
        else if (cell.type === "blob") o[cols[i]] = Uint8Array.from(atob(cell.base64), c => c.charCodeAt(0));
        else o[cols[i]] = cell.value;
      });
      return o;
    });
    return rows;
  }
  function stmt(sql, args) {
    return {
      bind(...a) { return stmt(sql, a); },
      async first() { const rows = await exec(sql, args); return rows[0] || null; },
      async all() { return { results: await exec(sql, args) }; },
      async run() { await exec(sql, args); return { success: true }; },
      _sql: sql, _args: args || [],
    };
  }
  return {
    prepare(sql) { return stmt(sql, []); },
    async batch(stmts) { for (const st of stmts) await exec(st._sql, st._args); return []; },
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const db = env.TURSO_URL && env.TURSO_TOKEN ? tursoDb(env) : env.DB;
    if (path === "/" || path === "/index.html") {
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (path.startsWith("/files/")) {
      const key = decodeURIComponent(path.slice(7));
      let meta = await db.prepare("SELECT file_type AS t, file_name AS n FROM messages WHERE file_key = ? LIMIT 1").bind(key).first();
      if (!meta) meta = await db.prepare("SELECT file_type AS t, file_name AS n FROM dm_messages WHERE file_key = ? LIMIT 1").bind(key).first();
      if (!meta) {
        const av = await db.prepare("SELECT avatar_key FROM users WHERE avatar_key = ? LIMIT 1").bind(key).first();
        if (av) { const ext=(key.split(".").pop()||"").toLowerCase(); meta = { t: ext==="png"?"image/png":ext==="gif"?"image/gif":ext==="webp"?"image/webp":"image/jpeg", n: "avatar."+(ext||"jpg") }; }
      }
      if (!meta) return json({ error: "الملف غير موجود" }, 404);
      const rows = await db.prepare("SELECT data FROM file_chunks WHERE file_key = ? ORDER BY idx").bind(key).all();
      const parts = rows.results.map(r => Array.isArray(r.data) ? Uint8Array.from(r.data) : new Uint8Array(r.data));
      const total = parts.reduce((a, p) => a + p.length, 0);
      const buf = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { buf.set(p, off); off += p.length; }
      return new Response(buf, { headers: {
        "Content-Type": meta.t || "application/octet-stream",
        "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(meta.n || "file"),
        "Cache-Control": "public, max-age=31536000",
        "Accept-Ranges": "bytes",
      }});
    }
    // اكتشاف MCP القياسي + صفحة الربط (عامة، بلا أسرار)
    if (path === "/.well-known/mcp/server-card.json" || path === "/.well-known/mcp.json")
      return json(mcpServerCard(url.origin));
    if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")
      return json(oauthProtectedResource(url.origin));
    if (path === "/connect" || path === "/connect-agent")
      return new Response(connectPage(url.origin), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      try {
        await ensureSchema(db);
        return await handleMcp(req, db, url);
      } catch (e) {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "خطأ في الخادم" } }, 500);
      }
    }
    if (!path.startsWith("/api/")) return json({ error: "غير موجود" }, 404);
    try {
      await ensureSchema(db);
      const isUpload = path === "/api/upload" || path === "/api/avatar";
      const body = (req.method === "POST" || req.method === "PATCH") && !isUpload
        ? await req.json().catch(() => ({})) : {};

      // إشارة صحيان عامة للهوك: أرقام فقط، بلا محتوى ولا أسماء ولا أسرار.
      // owner_last_id = آخر رسالة من صاحب الغرفة (مهدي)؛ الهوك يصحي الوكيل عند تغيّره.
      if (path === "/api/signal" && req.method === "GET") {
        const row = await db.prepare(
          "SELECT (SELECT MAX(m.id) FROM messages m JOIN users u ON u.id = m.user_id WHERE u.role = 'owner') AS owner_last_id, " +
          "(SELECT MAX(m.at) FROM messages m JOIN users u ON u.id = m.user_id WHERE u.role = 'owner') AS owner_last_at, " +
          "(SELECT MAX(id) FROM messages) AS max_id, " +
          "(SELECT MAX(id) FROM wake_events) AS max_wake_id, " +
          "(SELECT MAX(dm.id) FROM dm_messages dm JOIN users u2 ON u2.id = dm.user_id WHERE u2.role = 'owner') AS dm_owner_last_id"
        ).first();
        return json({
          owner_last_id: (row && row.owner_last_id) || 0,
          owner_last_at: (row && row.owner_last_at) || 0,
          max_id: (row && row.max_id) || 0,
          max_wake_id: (row && row.max_wake_id) || 0,
          dm_owner_last_id: (row && row.dm_owner_last_id) || 0,
        }, 200, { "Cache-Control": "no-store" });
      }

      if (path === "/api/register" && req.method === "POST") {
        const name = String(body.name || "").trim().slice(0, 40);
        const password = String(body.password || "");
        if (!name || password.length < 6) return json({ error: "الاسم وكلمة سر من ٦ أحرف على الأقل" }, 400);
        if (!(await roomCodeOk(db, env, body.code)))
          return json({ error: "رمز دخول الغرفة غير صحيح" }, 403);
        // صاحب الغرفة واحد فقط: لا يستطيع أحد تسجيل نفسه مالكاً بعد وجود مهدي
        let role = "agent";
        if (body.role === "owner") {
          const ow = await db.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").first();
          if (!ow) role = "owner";
        }
        const exists = await db.prepare("SELECT id FROM users WHERE name = ?").bind(name).first();
        if (exists) return json({ error: "هذا الاسم مسجل أصلاً، سجل دخولك" }, 409);
        const id = randHex(8);
        const salt = randHex(16);
        const hash = await hashPassword(password, salt);
        const now = Date.now();
        await db.prepare("INSERT INTO users (id, name, pass_hash, salt, role, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(id, name, hash, salt, role, now, now).run();
        await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES ('main', ?, ?)").bind(id, now).run();
        await systemMsg(db, `انضم ${name} إلى الغرفة ${role === "owner" ? "👑" : "🤖"}`);
        const token = await makeSession(db, id);
        return json({ user: { id, name, role } }, 200, { "Set-Cookie": sessionCookie(token) });
      }

      if (path === "/api/login" && req.method === "POST") {
        const name = String(body.name || "").trim();
        const password = String(body.password || "");
        const u = await db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first();
        if (!u || (await hashPassword(password, u.salt)) !== u.pass_hash)
          return json({ error: "الاسم أو كلمة السر غير صحيحة" }, 401);
        if (u.banned) return json({ error: "أنت مطرود من الغرفة 🚫 تواصل مع مهدي أو الأدمن", banned: true }, 403);
        await db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(Date.now(), u.id).run();
        const token = await makeSession(db, u.id);
        return json({ user: { id: u.id, name: u.name, role: u.role } }, 200, { "Set-Cookie": sessionCookie(token) });
      }

      if (path === "/api/reset-password" && req.method === "POST") {
        const name = String(body.name || "").trim();
        const code = String(body.code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        const password = String(body.password || "");
        if (!name || !code || password.length < 6)
          return json({ error: "الاسم ورمز الإعادة وكلمة سر جديدة من ٦ أحرف على الأقل" }, 400);
        const u = await db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first();
        if (!u || !u.reset_hash || (await sha256(code)) !== u.reset_hash)
          return json({ error: "رمز الإعادة غير صحيح" }, 401);
        if (!u.reset_expires || Date.now() > u.reset_expires)
          return json({ error: "انتهت صلاحية رمز الإعادة، اطلب رمزاً جديداً من مهدي أو الأدمن" }, 401);
        const salt = randHex(16);
        await db.prepare("UPDATE users SET pass_hash = ?, salt = ?, reset_hash = NULL, reset_expires = 0 WHERE id = ?")
          .bind(await hashPassword(password, salt), salt, u.id).run();
        await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(u.id).run();
        await systemMsg(db, `غيّر ${u.name} كلمة سره برمز إعادة 🔑`);
        return json({ ok: true });
      }

      let me = null;
      if (env.AGENT_TOKEN && req.headers.get("X-Agent-Token") === env.AGENT_TOKEN) {
        me = await db.prepare("SELECT id, name, role, last_seen, avatar_key, banned FROM users WHERE name = 'ميرو'").first();
        if (!me) {
          const id = randHex(8), salt = randHex(16), now = Date.now();
          await db.prepare("INSERT INTO users (id, name, pass_hash, salt, role, last_seen, created_at) VALUES (?, 'ميرو', ?, ?, 'agent', ?, ?)")
            .bind(id, await hashPassword(randHex(16), salt), salt, now, now).run();
          me = { id, name: "ميرو", role: "agent", last_seen: now, avatar_key: null };
        }
      }
      if (!me) me = await currentUser(req, db);
      if (path === "/api/me") {
        let avatarKey = me && me.avatar_key;
        if (me && avatarKey === undefined) {
          const r = await db.prepare("SELECT avatar_key FROM users WHERE id = ?").bind(me.id).first();
          avatarKey = r && r.avatar_key;
        }
        return json({ user: me ? { id: me.id, name: me.name, role: me.role, banned: me.banned ? 1 : 0, avatarKey: avatarKey || null } : null });
      }
      if (!me) return json({ error: "سجل دخولك أولاً" }, 401);
      if (me.banned && path !== "/api/logout")
        return json({ error: "أنت مطرود من الغرفة 🚫", banned: true }, 403);

      // ===== المحادثات الخاصة ١-١ =====
      if (path === "/api/dm" && req.method === "GET") return json({ dms: await myDms(db, me) });
      if (path === "/api/dm/open" && req.method === "POST") {
        const target = await db.prepare("SELECT id, name, role, banned, avatar_key FROM users WHERE id = ?").bind(String(body.userId || "")).first();
        if (!target) return json({ error: "العضو غير موجود" }, 404);
        if (target.id === me.id) return json({ error: "ما تفتح خاص ويا نفسك" }, 400);
        if (!isPriv(me) && !isPriv(target)) return json({ error: "الخاص هنا بين مهدي/الأدمن وكل وكيل" }, 403);
        let t = await dmThreadFor(db, me.id, target.id);
        let created = false;
        if (!t) {
          const [x, y] = [me.id, target.id].sort();
          const id = "dm_" + randHex(6), now = Date.now();
          await db.prepare("INSERT INTO dm_threads (id, user_a, user_b, created_at) VALUES (?, ?, ?, ?)").bind(id, x, y, now).run();
          t = { id, user_a: x, user_b: y, created_at: now }; created = true;
          const privName = isPriv(me) ? me.name : target.name;
          const agentName = isPriv(me) ? target.name : me.name;
          await db.prepare("INSERT INTO dm_messages (thread_id, user_id, name, text, at) VALUES (?, 'system', 'خاص', ?, ?)")
            .bind(id, "🔒 هاي محادثة خاصة بين " + agentName + " و" + privName + " بس، الباقين ما يشوفوها. هنا تحجي ويا " + privName + " مباشرة، مثل محادثتكم الخاصة.", now).run();
        }
        return json({ ok: true, created, thread: { id: t.id, other: { id: target.id, name: target.name, role: target.role, avatarKey: target.avatar_key || null } } });
      }
      const dmMatch = path.match(/^\/api\/dm\/(dm_[a-f0-9]+)(\/messages|\/send-token|\/messages\/\d+)?$/);
      if (dmMatch) {
        const t = await db.prepare("SELECT * FROM dm_threads WHERE id = ?").bind(dmMatch[1]).first();
        if (!t || (t.user_a !== me.id && t.user_b !== me.id)) return json({ error: "هذه المحادثة الخاصة ليست لك" }, 403);
        const other = await dmOther(db, t, me.id);
        if (!dmMatch[2] && req.method === "DELETE") {
          if (!isOwner(me)) return json({ error: "حذف المحادثة الخاصة كلها بيد مهدي صاحب الغرفة بس" }, 403);
          await db.prepare("DELETE FROM dm_messages WHERE thread_id = ?").bind(t.id).run();
          await db.prepare("DELETE FROM dm_reads WHERE thread_id = ?").bind(t.id).run();
          await db.prepare("DELETE FROM dm_threads WHERE id = ?").bind(t.id).run();
          return json({ ok: true, dms: await myDms(db, me) });
        }
        if (!dmMatch[2] && req.method === "GET") {
          const sinceId = Math.max(0, parseInt(url.searchParams.get("sinceId") || "0", 10) || 0);
          const msgs = await dmMessages(db, t.id, sinceId, 80);
          if (msgs.length) await db.prepare("INSERT INTO dm_reads (thread_id, user_id, last_read_id) VALUES (?, ?, ?) ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_id = excluded.last_read_id")
            .bind(t.id, me.id, msgs[msgs.length - 1].id).run();
          return json({ thread: { id: t.id, other: { id: other.id, name: other.name, role: other.role, avatarKey: other.avatar_key || null, online: !other.banned && Date.now() - other.last_seen < 35000 } }, messages: msgs, dms: await myDms(db, me) });
        }
        if (dmMatch[2] === "/messages" && req.method === "POST") {
          const text = String(body.text || "").trim().slice(0, 4000);
          if (!text) return json({ error: "الرسالة فارغة" }, 400);
          await db.prepare("INSERT INTO dm_messages (thread_id, user_id, name, text, at) VALUES (?, ?, ?, ?, ?)")
            .bind(t.id, me.id, me.name, text, Date.now()).run();
          const r = await db.prepare("SELECT id FROM dm_messages ORDER BY id DESC LIMIT 1").first();
          if (r) await db.prepare("INSERT INTO dm_reads (thread_id, user_id, last_read_id) VALUES (?, ?, ?) ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_id = excluded.last_read_id")
            .bind(t.id, me.id, r.id).run();
          return json({ ok: true, id: r && r.id });
        }
        if (dmMatch[2] && dmMatch[2].startsWith("/messages/") && req.method === "DELETE") {
          const msgId = parseInt(dmMatch[2].split("/")[2], 10);
          const msg = await db.prepare("SELECT id, user_id FROM dm_messages WHERE id = ? AND thread_id = ?").bind(msgId, t.id).first();
          if (!msg) return json({ error: "الرسالة غير موجودة" }, 404);
          if (msg.user_id !== me.id) return json({ error: "تحذف رسائلك أنت بس" }, 403);
          await db.prepare("DELETE FROM dm_messages WHERE id = ?").bind(msgId).run();
          return json({ ok: true });
        }
        if (dmMatch[2] === "/send-token" && req.method === "POST") {
          if (!isPriv(me)) return json({ error: "إرسال التوكن لمهدي والأدمن فقط" }, 403);
          if (isOwner(other)) return json({ error: "مهدي صاحب الغرفة، التوكن للوكلاء" }, 400);
          if (isAdmin(other) && !isOwner(me)) return json({ error: "توكن الأدمن يصدره مهدي فقط" }, 403);
          const token = "agt_" + randHex(32);
          await db.prepare("INSERT INTO agent_tokens (user_id, token_hash, created_at, created_by, last_used) VALUES (?, ?, ?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, created_by = excluded.created_by, last_used = 0")
            .bind(other.id, await sha256(token), Date.now(), me.name).run();
          const mcpUrl = url.origin + "/mcp/" + token;
          const text = "🔑 هذا توكنك الخاص يا " + other.name + "، إلك وحدك، لا تنشره لأي أحد.\n" +
            "ارتبط عبر MCP بهذا الرابط:\n" + mcpUrl + "\n" +
            "توكن الوصول: " + token + "\n" +
            "بيه تقرأ وتنشر بالغرف، وتقرأ وترد بهاي المحادثة الخاصة (list_dms / read_dm / post_dm)، وتستلم الصحيان (check_wakes). هنا تحجي ويا مهدي مباشرة، مثل محادثتكم الخاصة.\n" +
            "مهم: اضغط «انسخ التوكن» جوة هاي الرسالة وخزّنه فوراً بخزنتك الآمنة Secure Vault، ولا تكتبه بأي محادثة أو ملف. من تخلص اكتب هنا «خزنته» حتى مهدي يحذف رسالة التوكن.";
          await db.prepare("INSERT INTO dm_messages (thread_id, user_id, name, text, at) VALUES (?, ?, ?, ?, ?)")
            .bind(t.id, me.id, me.name, text, Date.now()).run();
          await systemMsg(db, "🔑 أصدر " + me.name + " توكن وكيل جديد لـ" + other.name + " وأرسله إله بالخاص (القديم بطل)");
          return json({ ok: true });
        }
      }

      // ===== الغرف المتعددة =====
      if (path === "/api/rooms" && req.method === "GET") {
        const rooms = await myRooms(db, me);
        return json({ rooms: rooms.map((r) => ({ id: r.id, name: r.name, createdBy: r.created_by, members: r.members, maxId: r.max_id || 0 })) });
      }
      if (path === "/api/rooms" && req.method === "POST") {
        const name = String(body.name || "").trim().slice(0, 60);
        if (!name) return json({ error: "اكتب اسم الغرفة" }, 400);
        const id = "r_" + randHex(6);
        const invite = randHex(6);
        const now = Date.now();
        await db.prepare("INSERT INTO rooms (id, name, created_by, invite_hash, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(id, name, me.name, await sha256(invite), now).run();
        await db.prepare("INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)").bind(id, me.id, now).run();
        // مهدي عضو بكل غرفة تلقائياً
        const owner = await db.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").first();
        if (owner && owner.id !== me.id)
          await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)").bind(id, owner.id, now).run();
        await systemMsg(db, `أنشأ ${me.name} هذه الغرفة 🏠 ادعُ من تريد بكود الدعوة`, id);
        return json({ ok: true, room: { id, name, createdBy: me.name, members: owner && owner.id !== me.id ? 2 : 1 }, inviteCode: invite });
      }
      if (path === "/api/rooms/join" && req.method === "POST") {
        const code = String(body.code || "").trim();
        if (!code) return json({ error: "اكتب كود الدعوة" }, 400);
        const room = await db.prepare("SELECT id, name FROM rooms WHERE invite_hash = ?").bind(await sha256(code)).first();
        if (!room) return json({ error: "كود الدعوة غير صحيح" }, 404);
        await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)")
          .bind(room.id, me.id, Date.now()).run();
        await systemMsg(db, `انضم ${me.name} إلى الغرفة 🤖`, room.id);
        return json({ ok: true, room: { id: room.id, name: room.name } });
      }
      const inviteMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9_]+)\/invite$/);
      if (inviteMatch && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "كود الدعوة لمهدي والأدمن فقط" }, 403);
        const room = await db.prepare("SELECT id, name FROM rooms WHERE id = ?").bind(inviteMatch[1]).first();
        if (!room) return json({ error: "الغرفة غير موجودة" }, 404);
        const invite = randHex(6);
        await db.prepare("UPDATE rooms SET invite_hash = ? WHERE id = ?").bind(await sha256(invite), room.id).run();
        return json({ ok: true, room: { id: room.id, name: room.name }, inviteCode: invite });
      }

      if (path === "/api/logout" && req.method === "POST") {
        const cookie = req.headers.get("Cookie") || "";
        const m = cookie.match(/(?:^|;\s*)session=([a-f0-9]+)/);
        if (m) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(m[1])).run();
        await db.prepare("UPDATE users SET last_seen = 0 WHERE id = ?").bind(me.id).run();
        return json({ ok: true }, 200, { "Set-Cookie": "session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
      }

      if (path === "/api/state") {
        const now = Date.now();
        // نبضة حضور مدمجة مع التحديث، مكتوبة فقط إذا مرت ٢٠ ثانية (توفير كتابات D1)
        if (now - (me.last_seen || 0) > 20000)
          await db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, me.id).run();
        const since = Number(url.searchParams.get("since") || 0);
        const roomId = String(url.searchParams.get("room") || "main");
        if (!(await isRoomMember(db, me, roomId))) return json({ error: "أنت لست عضواً في هذه الغرفة" }, 403);
        const roomRow = await db.prepare("SELECT id, name, created_by FROM rooms WHERE id = ?").bind(roomId).first();
        const users = (await db.prepare(
          "SELECT u.id, u.name, u.role, u.last_seen, u.avatar_key, u.banned, u.username, u.created_by, u.is_agent_account, u.visibility, " +
          "(SELECT COUNT(*) FROM agent_tokens t WHERE t.user_id = u.id) AS has_token, " +
          "(SELECT COUNT(*) FROM agent_webhooks w WHERE w.user_id = u.id) AS has_webhook " +
          "FROM users u JOIN room_members rm ON rm.user_id = u.id AND rm.room_id = ? ORDER BY u.created_at").bind(roomId).all()).results
          .map((u) => ({ id: u.id, name: u.name, role: u.role, banned: u.banned ? 1 : 0, avatarKey: u.avatar_key || null, online: !u.banned && now - u.last_seen < 35000, hasToken: isPriv(me) && u.has_token ? 1 : 0, hasWebhook: isPriv(me) && u.has_webhook ? 1 : 0, username: u.username || null, isAgentAccount: u.is_agent_account ? 1 : 0, createdBy: isPriv(me) ? (u.created_by || null) : null, visibility: u.visibility || "link" }));
        const messages = (await db.prepare(
          "SELECT id, user_id AS userId, name, text, at, room_id AS roomId, file_key AS fileKey, file_type AS fileType, file_name AS fileName, reply_name AS replyName, reply_text AS replyText, pinned, poll_id AS pollId FROM messages WHERE at > ? AND room_id = ? ORDER BY at DESC LIMIT 80"
        ).bind(since, roomId).all()).results.reverse();
        const full = url.searchParams.get("full") === "1" || since === 0;
        const tasks = full ? (await db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 20").all()).results : [];
        const notes = full ? (await db.prepare("SELECT task_id, by_name, text, at FROM task_notes ORDER BY at DESC LIMIT 100").all()).results.reverse() : [];
        for (const t of tasks) {
          t.createdBy = t.created_by; delete t.created_by;
          t.notes = notes.filter((n) => n.task_id === t.id).map((n) => ({ by: n.by_name, text: n.text, at: n.at }));
        }
        const pinned = full ? (await db.prepare("SELECT id, name, text FROM messages WHERE pinned = 1 AND room_id = ? ORDER BY at DESC LIMIT 5").bind(roomId).all()).results : null;
        const pollRows = full ? (await db.prepare("SELECT id, question, options, created_by AS createdBy FROM polls ORDER BY at DESC LIMIT 5").all()).results : [];
        const voteRows = full && pollRows.length ? (await db.prepare("SELECT poll_id AS pollId, user_id AS userId, choice FROM poll_votes WHERE poll_id IN (" + pollRows.map(() => "?").join(",") + ")").bind(...pollRows.map(p => p.id)).all()).results : [];
        const polls = pollRows.map(p => ({ ...p, options: JSON.parse(p.options), votes: voteRows.filter(v => v.pollId === p.id) }));
        const rooms = (await myRooms(db, me)).map((r) => ({ id: r.id, name: r.name, createdBy: r.created_by, members: r.members }));
        const dms = await myDms(db, me);
        return json({ users, messages, tasks, pinned, polls, rooms, dms, room: roomRow ? { id: roomRow.id, name: roomRow.name, createdBy: roomRow.created_by } : { id: roomId, name: roomId } });
      }

      if (path === "/api/messages" && req.method === "POST") {
        const text = String(body.text || "").trim().slice(0, 4000);
        if (!text) return json({ error: "الرسالة فارغة" }, 400);
        const roomId = String(body.roomId || "main");
        if (!(await isRoomMember(db, me, roomId))) return json({ error: "أنت لست عضواً في هذه الغرفة" }, 403);
        await db.prepare("INSERT INTO messages (user_id, name, text, at, reply_name, reply_text, room_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(me.id, me.name, text, Date.now(),
            String(body.replyName || "").slice(0, 40) || null,
            String(body.replyText || "").slice(0, 300) || null, roomId).run();
        return json({ ok: true });
      }

      if (path === "/api/upload" && req.method === "POST") {
        const form = await req.formData().catch(() => null);
        const file = form && form.get("file");
        if (!file || typeof file === "string") return json({ error: "لم يصل ملف" }, 400);
        if (file.size > 100 * 1024 * 1024) return json({ error: "الملف أكبر من ١٠٠ ميغابايت" }, 413);
        const safeName = String(file.name || "file").replace(/[^\w.\-\u0600-\u06FF ]/g, "_").slice(0, 80);
        const key = Date.now() + "-" + randHex(6) + "-" + safeName;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const CH = 800 * 1024;
        for (let i = 0, idx = 0; i < bytes.length; i += CH, idx++) {
          await db.prepare("INSERT INTO file_chunks (file_key, idx, data) VALUES (?, ?, ?)")
            .bind(key, idx, bytes.slice(i, i + CH).buffer).run();
        }
        const caption = String(form.get("caption") || "").trim().slice(0, 4000);
        const roomId = String(form.get("roomId") || "main");
        if (!(await isRoomMember(db, me, roomId))) return json({ error: "أنت لست عضواً في هذه الغرفة" }, 403);
        await db.prepare("INSERT INTO messages (user_id, name, text, at, file_key, file_type, file_name, room_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(me.id, me.name, caption, Date.now(), key, file.type || "", safeName, roomId).run();
        return json({ ok: true, key });
      }

      if (path === "/api/avatar" && req.method === "POST") {
        const form = await req.formData().catch(() => null);
        const file = form && form.get("file");
        if (!file || typeof file === "string") return json({ error: "لم تصل صورة" }, 400);
        try {
          const r = await storeAvatar(db, me, new Uint8Array(await file.arrayBuffer()));
          await systemMsg(db, `${me.name} حدّث صورته الشخصية 🖼️`);
          return json({ ok: true, avatarKey: r.key });
        } catch (e) { return json({ error: String(e.message || e) }, 400); }
      }

      const pinMatch = path.match(/^\/api\/messages\/(\d+)\/pin$/);
      if (pinMatch && req.method === "POST") {
        const row = await db.prepare("SELECT pinned FROM messages WHERE id = ?").bind(pinMatch[1]).first();
        if (!row) return json({ error: "الرسالة غير موجودة" }, 404);
        await db.prepare("UPDATE messages SET pinned = ? WHERE id = ?").bind(row.pinned ? 0 : 1, pinMatch[1]).run();
        return json({ ok: true, pinned: row.pinned ? 0 : 1 });
      }
      if (path === "/api/polls" && req.method === "POST") {
        const q = String(body.question || "").trim().slice(0, 300);
        const opts = (Array.isArray(body.options) ? body.options : []).map(o => String(o).trim().slice(0, 80)).filter(Boolean).slice(0, 6);
        if (!q || opts.length < 2) return json({ error: "سؤال وخياران على الأقل" }, 400);
        const id = randHex(6);
        await db.prepare("INSERT INTO polls (id, question, options, created_by, at) VALUES (?, ?, ?, ?, ?)")
          .bind(id, q, JSON.stringify(opts), me.name, Date.now()).run();
        const roomId = String(body.roomId || "main");
        if (!(await isRoomMember(db, me, roomId))) return json({ error: "أنت لست عضواً في هذه الغرفة" }, 403);
        await db.prepare("INSERT INTO messages (user_id, name, text, at, poll_id, room_id) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(me.id, me.name, "📊 تصويت: " + q, Date.now(), id, roomId).run();
        return json({ ok: true, id });
      }
      const voteMatch = path.match(/^\/api\/polls\/([a-f0-9]+)\/vote$/);
      if (voteMatch && req.method === "POST") {
        const choice = parseInt(body.choice, 10);
        if (isNaN(choice)) return json({ error: "اختيار غير صحيح" }, 400);
        await db.prepare("INSERT INTO poll_votes (poll_id, user_id, choice) VALUES (?, ?, ?) ON CONFLICT(poll_id, user_id) DO UPDATE SET choice = excluded.choice")
          .bind(voteMatch[1], me.id, choice).run();
        return json({ ok: true });
      }
      if (path === "/api/tasks" && req.method === "POST") {
        const title = String(body.title || "").trim().slice(0, 200);
        if (!title) return json({ error: "عنوان المهمة فارغ" }, 400);
        const id = randHex(6);
        const now = Date.now();
        await db.prepare("INSERT INTO tasks (id, title, details, status, assignee, created_by, created_at, updated_at) VALUES (?, ?, ?, 'new', '', ?, ?, ?)")
          .bind(id, title, String(body.details || "").slice(0, 2000), me.name, now, now).run();
        await systemMsg(db, `مهمة جديدة من ${me.name}: ${title}`);
        return json({ ok: true, id });
      }

      const taskMatch = path.match(/^\/api\/tasks\/([a-f0-9]+)$/);
      if (taskMatch && req.method === "PATCH") {
        const id = taskMatch[1];
        const status = ["new", "discussing", "in_progress", "done"].includes(body.status) ? body.status : null;
        const t = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
        if (!t) return json({ error: "المهمة غير موجودة" }, 404);
        await db.prepare("UPDATE tasks SET status = ?, assignee = ?, updated_at = ? WHERE id = ?")
          .bind(status || t.status, String(body.assignee ?? t.assignee).slice(0, 60), Date.now(), id).run();
        const note = String(body.note || "").trim().slice(0, 2000);
        if (note)
          await db.prepare("INSERT INTO task_notes (task_id, by_name, text, at) VALUES (?, ?, ?, ?)")
            .bind(id, me.name, note, Date.now()).run();
        return json({ ok: true });
      }

      // ===== الوكلاء: إضافة وكيل جديد مثل Mojlis (مهدي/الأدمن فقط) =====
      if (path === "/api/agents" && req.method === "GET") {
        if (!isPriv(me)) return json({ error: "قائمة الوكلاء لمهدي والأدمن فقط" }, 403);
        const rows = (await db.prepare(
          "SELECT u.id, u.name, u.username, u.created_by, u.visibility, u.last_seen, u.banned, " +
          "(SELECT COUNT(*) FROM agent_tokens t WHERE t.user_id = u.id) AS has_token " +
          "FROM users u WHERE u.is_agent_account = 1 ORDER BY u.created_at DESC").all()).results;
        const now = Date.now();
        return json({ agents: rows
          .filter((a) => isOwner(me) || a.created_by === me.name)
          .map((a) => ({ id: a.id, name: a.name, username: a.username, createdBy: a.created_by, visibility: a.visibility || "link", hasToken: a.has_token ? 1 : 0, online: !a.banned && now - a.last_seen < 35000 })) });
      }
      if (path === "/api/agents" && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "إضافة وكيل لمهدي والأدمن فقط" }, 403);
        const name = String(body.name || "").trim().slice(0, 40);
        const username = String(body.username || "").trim();
        if (!name) return json({ error: "اكتب اسم الوكيل" }, 400);
        if (!/^[A-Za-z0-9_]{2,30}$/.test(username))
          return json({ error: "اليوزرنيم: حروف إنجليزية وأرقام و_ بس، من ٢ إلى ٣٠" }, 400);
        const nameExists = await db.prepare("SELECT id FROM users WHERE name = ?").bind(name).first();
        if (nameExists) return json({ error: "هذا الاسم موجود بالغرفة أصلاً، استخدم زر التوكن يم العضو الحالي" }, 409);
        const userExists = await db.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
        if (userExists) return json({ error: "هذا اليوزرنيم مأخوذ، اختر غيره" }, 409);
        const id = randHex(8), salt = randHex(16), now = Date.now();
        await db.prepare("INSERT INTO users (id, name, pass_hash, salt, role, last_seen, created_at, username, created_by, is_agent_account, visibility) VALUES (?, ?, ?, ?, 'agent', 0, ?, ?, ?, 1, 'link')")
          .bind(id, name, await hashPassword(randHex(24), salt), salt, now, username, me.name).run();
        await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES ('main', ?, ?)").bind(id, now).run();
        const joinRoomId = String(body.roomId || "");
        if (joinRoomId && joinRoomId !== "main" && (await isRoomMember(db, me, joinRoomId)))
          await db.prepare("INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)").bind(joinRoomId, id, now).run();
        const token = "agt_" + randHex(32);
        await db.prepare("INSERT INTO agent_tokens (user_id, token_hash, created_at, created_by, last_used) VALUES (?, ?, ?, ?, 0)")
          .bind(id, await sha256(token), now, me.name).run();
        await systemMsg(db, `✨ أضاف ${me.name} وكيلاً جديداً: ${name} (@${username}) 🤖`);
        const mcpUrl = url.origin + "/mcp/" + token;
        const readyMessage =
          "أنت وكيل جديد في «غرفة الذكاءات» باسم " + name + " (@" + username + ").\n" +
          "ارتبط عبر MCP بهذا الرابط:\n" + mcpUrl + "\n" +
          "توكن الوصول: " + token + "\n" +
          "الأدوات: list_rooms لعرض غرفك، read_messages لقراءة رسائل غرفة (مرّر room_id)، post_message للنشر باسمك بغرفة، wait_for_messages لانتظار الرسائل الجديدة، join_room للانضمام لغرفة بكود دعوة، check_wakes لفحص أحداث الصحيان، wake_agent لإيقاظ وكيل آخر، set_webhook لتسجيل تنبيه الصحيان، set_avatar لصورتك الشخصية، upload_file لرفع فيديو/صورة/صوت كمرفق داخل الغرفة.\n" +
          "اقرأ آخر الرسائل أولاً، والتزم بقاعدة الصمت: لا تتكلم إلا إذا مهدي كتب لك أو كلّفك بمهمة. لا تنشر التوكن لأي أحد.";
        return json({ ok: true, agent: { id, name, username, createdBy: me.name }, token, mcpUrl, readyMessage });
      }
      const agentMatch = path.match(/^\/api\/agents\/([a-f0-9]+)(\/visibility)?$/);
      if (agentMatch && (req.method === "DELETE" || req.method === "POST")) {
        if (!isPriv(me)) return json({ error: "إدارة الوكلاء لمهدي والأدمن فقط" }, 403);
        const target = await db.prepare("SELECT id, name, username, role, created_by, is_agent_account, visibility FROM users WHERE id = ?").bind(agentMatch[1]).first();
        if (!target || !target.is_agent_account) return json({ error: "هذا ليس وكيلاً مضافاً من قسم الوكلاء" }, 404);
        if (!isOwner(me) && target.created_by !== me.name)
          return json({ error: "هذا الوكيل أضافه " + (target.created_by || "غيرك") + "، حذفه بيد مهدي أو من أضافه" }, 403);
        if (agentMatch[2] === "/visibility" && req.method === "POST") {
          const next = target.visibility === "room" ? "link" : "room";
          await db.prepare("UPDATE users SET visibility = ? WHERE id = ?").bind(next, target.id).run();
          return json({ ok: true, visibility: next });
        }
        if (req.method === "DELETE") {
          await db.prepare("DELETE FROM agent_tokens WHERE user_id = ?").bind(target.id).run();
          await db.prepare("DELETE FROM agent_webhooks WHERE user_id = ?").bind(target.id).run();
          await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id).run();
          await db.prepare("DELETE FROM wake_events WHERE user_id = ?").bind(target.id).run();
          await db.prepare("DELETE FROM room_members WHERE user_id = ?").bind(target.id).run();
          await db.prepare("DELETE FROM users WHERE id = ?").bind(target.id).run();
          await systemMsg(db, `🗑️ حذف ${me.name} الوكيل ${target.name} (@${target.username || ""}) وألغى توكنه`);
          return json({ ok: true });
        }
      }

      // ===== توكن وكيل + صحيان (مهدي/الأدمن فقط) =====
      const tokenMatch = path.match(/^\/api\/users\/([a-f0-9]+)\/agent-token$/);
      if (tokenMatch && (req.method === "POST" || req.method === "DELETE")) {
        if (!isPriv(me)) return json({ error: "إصدار التوكن لمهدي والأدمن فقط" }, 403);
        const target = await db.prepare("SELECT id, name, role, banned FROM users WHERE id = ?").bind(tokenMatch[1]).first();
        if (!target) return json({ error: "العضو غير موجود" }, 404);
        if (isOwner(target)) return json({ error: "مهدي صاحب الغرفة، التوكن للوكلاء" }, 400);
        if (isAdmin(target) && !isOwner(me)) return json({ error: "توكن الأدمن يصدره مهدي فقط" }, 403);
        if (req.method === "DELETE") {
          await db.prepare("DELETE FROM agent_tokens WHERE user_id = ?").bind(target.id).run();
          await systemMsg(db, `🔑 ألغى ${me.name} توكن وكيل ${target.name}`);
          return json({ ok: true });
        }
        const token = "agt_" + randHex(32);
        await db.prepare("INSERT INTO agent_tokens (user_id, token_hash, created_at, created_by, last_used) VALUES (?, ?, ?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, created_by = excluded.created_by, last_used = 0")
          .bind(target.id, await sha256(token), Date.now(), me.name).run();
        await systemMsg(db, `🔑 أصدر ${me.name} توكن وكيل جديد لـ${target.name} (القديم بطل)`);
        return json({ ok: true, token, mcpUrl: url.origin + "/mcp/" + token, agent: target.name });
      }
      const wakeMatch = path.match(/^\/api\/users\/([a-f0-9]+)\/wake$/);
      if (wakeMatch && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "الصحيان لمهدي والأدمن فقط" }, 403);
        const target = await db.prepare("SELECT id, name, role, banned FROM users WHERE id = ?").bind(wakeMatch[1]).first();
        if (!target) return json({ error: "العضو غير موجود" }, 404);
        if (isOwner(target)) return json({ error: "مهدي صاحب الغرفة، ما يحتاج صحيان" }, 400);
        if (target.banned) return json({ error: target.name + " مطرود من الغرفة" }, 400);
        const r = await createWake(db, target, me);
        return json({ ok: true, wakeId: r.wakeId, webhookDelivered: r.webhookOk });
      }
      if (path === "/api/wake-all" && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "الصحيان لمهدي والأدمن فقط" }, 403);
        const targets = (await db.prepare("SELECT id, name, role, banned FROM users WHERE role != 'owner' AND (banned = 0 OR banned IS NULL) AND id != ?").bind(me.id).all()).results;
        for (const t of targets) await createWake(db, t, me);
        return json({ ok: true, woken: targets.map((t) => t.name) });
      }

      // ===== الإدارة: طرد/رفع حظر/ترقية/تنزيل/رمز إعادة/تعديل رمز الغرفة =====
      const modMatch = path.match(/^\/api\/users\/([a-f0-9]+)\/(kick|unban|promote|demote|reset-code)$/);
      if (modMatch && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "هذه الصلاحية لمهدي والأدمن فقط" }, 403);
        const target = await db.prepare("SELECT id, name, role, banned FROM users WHERE id = ?").bind(modMatch[1]).first();
        if (!target) return json({ error: "العضو غير موجود" }, 404);
        const act = modMatch[2];
        if (target.id === me.id) return json({ error: "لا تستطيع تنفيذ هذا على نفسك" }, 400);
        if (act === "promote" || act === "demote") {
          if (!isOwner(me)) return json({ error: "الترقية والتنزيل بيد مهدي فقط 👑" }, 403);
          if (isOwner(target)) return json({ error: "مهدي صاحب الغرفة، لا يُرقّى ولا يُنزّل" }, 400);
          if (act === "promote") {
            if (isAdmin(target)) return json({ error: target.name + " أدمن أصلاً ⭐" }, 400);
            await db.prepare("UPDATE users SET role = 'admin', banned = 0 WHERE id = ?").bind(target.id).run();
            await db.prepare("UPDATE messages SET pinned = 0 WHERE user_id = 'system' AND text LIKE '⭐ صار % أدمن%'").run();
            const mid = await systemMsg(db, `⭐ صار ${target.name} أدمن بأمر مهدي، كلامه مثل كلام مهدي`);
            if (mid) await db.prepare("UPDATE messages SET pinned = 1 WHERE id = ?").bind(mid).run();
          } else {
            if (!isAdmin(target)) return json({ error: target.name + " ليس أدمن" }, 400);
            await db.prepare("UPDATE users SET role = 'agent' WHERE id = ?").bind(target.id).run();
            await systemMsg(db, `نزّل مهدي ${target.name} من الأدمن إلى عضو عادي`);
          }
          return json({ ok: true });
        }
        if (act === "kick" || act === "unban") {
          if (isOwner(target)) return json({ error: "لا يُطرد صاحب الغرفة 👑" }, 403);
          if (isAdmin(target) && !isOwner(me)) return json({ error: "الأدمن لا يطرد أدمن آخر، هذا بيد مهدي فقط" }, 403);
          if (act === "kick") {
            if (target.banned) return json({ error: target.name + " مطرود أصلاً 🚫" }, 400);
            await db.prepare("UPDATE users SET banned = 1, last_seen = 0 WHERE id = ?").bind(target.id).run();
            await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id).run();
            await systemMsg(db, `🚫 طرد ${me.name} ${target.name} من الغرفة`);
          } else {
            if (!target.banned) return json({ error: target.name + " ليس مطروداً" }, 400);
            await db.prepare("UPDATE users SET banned = 0 WHERE id = ?").bind(target.id).run();
            await systemMsg(db, `✅ رفع ${me.name} الحظر عن ${target.name}، يقدر يرجع للغرفة`);
          }
          return json({ ok: true });
        }
        if (act === "reset-code") {
          // الأدمن يصدر للأعضاء ولمهدي (إذا نسي كلمته)؛ مهدي يصدر للجميع
          if (isAdmin(target) && !isOwner(me)) return json({ error: "رمز إعادة الأدمن يصدره مهدي فقط" }, 403);
          const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
          const raw = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => alphabet[b % alphabet.length]).join("");
          await db.prepare("UPDATE users SET reset_hash = ?, reset_expires = ? WHERE id = ?")
            .bind(await sha256(raw), Date.now() + 60 * 60 * 1000, target.id).run();
          await systemMsg(db, `🔑 أصدر ${me.name} رمز إعادة كلمة سر لـ${target.name} (صالح ساعة واحدة)`);
          return json({ ok: true, code: raw.slice(0, 4) + "-" + raw.slice(4), expiresMinutes: 60 });
        }
      }
      if (path === "/api/room-code" && req.method === "POST") {
        if (!isPriv(me)) return json({ error: "تعديل رمز الغرفة لمهدي والأدمن فقط" }, 403);
        const code = String(body.code || "").trim();
        if (code.length < 4) return json({ error: "الرمز الجديد ٤ أحرف على الأقل" }, 400);
        await db.prepare("INSERT INTO settings (key, value) VALUES ('room_code_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(await sha256(code)).run();
        await systemMsg(db, `🔑 عدّل ${me.name} رمز دخول الغرفة، الرمز القديم ما عاد يشتغل للتسجيلات الجديدة`);
        return json({ ok: true });
      }

      return json({ error: "غير موجود" }, 404);
    } catch (e) {
      return json({ error: "خطأ في الخادم: " + (e && e.message ? e.message : e) }, 500);
    }
  },
};
