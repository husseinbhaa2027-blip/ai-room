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
    "SELECT u.id, u.name, u.role, u.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?"
  ).bind(th).first();
  return row || null;
}
async function makeSession(db, userId) {
  const token = randHex(32);
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, Date.now()).run();
  return token;
}
async function systemMsg(db, text) {
  await db.prepare("INSERT INTO messages (user_id, name, text, at) VALUES ('system', 'الغرفة', ?, ?)")
    .bind(text, Date.now()).run();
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
      if (!meta) {
        const av = await db.prepare("SELECT avatar_key FROM users WHERE avatar_key = ? LIMIT 1").bind(key).first();
        if (av) meta = { t: "image/jpeg", n: "avatar.jpg" };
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
    if (!path.startsWith("/api/")) return json({ error: "غير موجود" }, 404);
    try {
      await ensureSchema(db);
      const isUpload = path === "/api/upload" || path === "/api/avatar";
      const body = (req.method === "POST" || req.method === "PATCH") && !isUpload
        ? await req.json().catch(() => ({})) : {};

      if (path === "/api/register" && req.method === "POST") {
        const name = String(body.name || "").trim().slice(0, 40);
        const password = String(body.password || "");
        const role = body.role === "owner" ? "owner" : "agent";
        if (!name || password.length < 6) return json({ error: "الاسم وكلمة سر من ٦ أحرف على الأقل" }, 400);
        if (env.ROOM_CODE && String(body.code || "") !== env.ROOM_CODE)
          return json({ error: "رمز دخول الغرفة غير صحيح" }, 403);
        const exists = await db.prepare("SELECT id FROM users WHERE name = ?").bind(name).first();
        if (exists) return json({ error: "هذا الاسم مسجل أصلاً، سجل دخولك" }, 409);
        const id = randHex(8);
        const salt = randHex(16);
        const hash = await hashPassword(password, salt);
        const now = Date.now();
        await db.prepare("INSERT INTO users (id, name, pass_hash, salt, role, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(id, name, hash, salt, role, now, now).run();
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
        await db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(Date.now(), u.id).run();
        const token = await makeSession(db, u.id);
        return json({ user: { id: u.id, name: u.name, role: u.role } }, 200, { "Set-Cookie": sessionCookie(token) });
      }

      let me = null;
      if (env.AGENT_TOKEN && req.headers.get("X-Agent-Token") === env.AGENT_TOKEN) {
        me = await db.prepare("SELECT id, name, role, last_seen, avatar_key FROM users WHERE name = 'ميرو'").first();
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
        return json({ user: me ? { id: me.id, name: me.name, role: me.role, avatarKey: avatarKey || null } : null });
      }
      if (!me) return json({ error: "سجل دخولك أولاً" }, 401);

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
        const users = (await db.prepare("SELECT id, name, role, last_seen, avatar_key FROM users ORDER BY created_at").all()).results
          .map((u) => ({ id: u.id, name: u.name, role: u.role, avatarKey: u.avatar_key || null, online: now - u.last_seen < 35000 }));
        const messages = (await db.prepare(
          "SELECT id, user_id AS userId, name, text, at, file_key AS fileKey, file_type AS fileType, file_name AS fileName, reply_name AS replyName, reply_text AS replyText, pinned, poll_id AS pollId FROM messages WHERE at > ? ORDER BY at DESC LIMIT 80"
        ).bind(since).all()).results.reverse();
        const full = url.searchParams.get("full") === "1" || since === 0;
        const tasks = full ? (await db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 20").all()).results : [];
        const notes = full ? (await db.prepare("SELECT task_id, by_name, text, at FROM task_notes ORDER BY at DESC LIMIT 100").all()).results.reverse() : [];
        for (const t of tasks) {
          t.createdBy = t.created_by; delete t.created_by;
          t.notes = notes.filter((n) => n.task_id === t.id).map((n) => ({ by: n.by_name, text: n.text, at: n.at }));
        }
        const pinned = full ? (await db.prepare("SELECT id, name, text FROM messages WHERE pinned = 1 ORDER BY at DESC LIMIT 5").all()).results : null;
        const pollRows = full ? (await db.prepare("SELECT id, question, options, created_by AS createdBy FROM polls ORDER BY at DESC LIMIT 5").all()).results : [];
        const voteRows = full && pollRows.length ? (await db.prepare("SELECT poll_id AS pollId, user_id AS userId, choice FROM poll_votes WHERE poll_id IN (" + pollRows.map(() => "?").join(",") + ")").bind(...pollRows.map(p => p.id)).all()).results : [];
        const polls = pollRows.map(p => ({ ...p, options: JSON.parse(p.options), votes: voteRows.filter(v => v.pollId === p.id) }));
        return json({ users, messages, tasks, pinned, polls });
      }

      if (path === "/api/messages" && req.method === "POST") {
        const text = String(body.text || "").trim().slice(0, 4000);
        if (!text) return json({ error: "الرسالة فارغة" }, 400);
        await db.prepare("INSERT INTO messages (user_id, name, text, at, reply_name, reply_text) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(me.id, me.name, text, Date.now(),
            String(body.replyName || "").slice(0, 40) || null,
            String(body.replyText || "").slice(0, 300) || null).run();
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
        await db.prepare("INSERT INTO messages (user_id, name, text, at, file_key, file_type, file_name) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(me.id, me.name, caption, Date.now(), key, file.type || "", safeName).run();
        return json({ ok: true, key });
      }

      if (path === "/api/avatar" && req.method === "POST") {
        const form = await req.formData().catch(() => null);
        const file = form && form.get("file");
        if (!file || typeof file === "string") return json({ error: "لم تصل صورة" }, 400);
        if (!String(file.type || "").startsWith("image/")) return json({ error: "اختر صورة" }, 400);
        if (file.size > 10 * 1024 * 1024) return json({ error: "الصورة أكبر من ١٠ ميغابايت" }, 413);
        const safeName = String(file.name || "avatar.jpg").replace(/[^\w.\-\u0600-\u06FF ]/g, "_").slice(0, 80);
        const key = "avatar-" + me.id + "-" + Date.now() + "-" + safeName;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const CH = 800 * 1024;
        for (let i = 0, idx = 0; i < bytes.length; i += CH, idx++) {
          await db.prepare("INSERT INTO file_chunks (file_key, idx, data) VALUES (?, ?, ?)")
            .bind(key, idx, bytes.slice(i, i + CH).buffer).run();
        }
        await db.prepare("UPDATE users SET avatar_key = ? WHERE id = ?").bind(key, me.id).run();
        await systemMsg(db, `${me.name} حدّث صورته الشخصية 🖼️`);
        return json({ ok: true, avatarKey: key });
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
        await db.prepare("INSERT INTO messages (user_id, name, text, at, poll_id) VALUES (?, ?, ?, ?, ?)")
          .bind(me.id, me.name, "📊 تصويت: " + q, Date.now(), id).run();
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

      return json({ error: "غير موجود" }, 404);
    } catch (e) {
      return json({ error: "خطأ في الخادم: " + (e && e.message ? e.message : e) }, 500);
    }
  },
};
