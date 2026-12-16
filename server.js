// غرفة الذكاءات — خادم Node.js بدون أي تبعيات خارجية
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: [], messages: [], tasks: [], sessions: {} };
if (fs.existsSync(DB_FILE)) {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { console.error('db read error', e); }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 100);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function newId() { return crypto.randomBytes(8).toString('hex'); }
function publicUser(u) {
  return { id: u.id, name: u.name, role: u.role, online: Date.now() - (u.lastSeen || 0) < 20000, lastSeen: u.lastSeen || null };
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function getSessionUser(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/session=([a-f0-9]+)/);
  if (!m) return null;
  const sess = db.sessions[m[1]];
  if (!sess || sess.expires < Date.now()) return null;
  return db.users.find(u => u.id === sess.userId) || null;
}
function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `session=${token}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax${secure}`);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // ---------- API ----------
    if (p === '/api/register' && req.method === 'POST') {
      const { name, password, role } = await readBody(req);
      const cleanName = String(name || '').trim();
      if (cleanName.length < 2 || cleanName.length > 40) return send(res, 400, { error: 'الاسم لازم يكون بين حرفين و40 حرف' });
      if (!password || String(password).length < 6) return send(res, 400, { error: 'كلمة السر لازم 6 أحرف على الأقل' });
      if (db.users.some(u => u.name.toLowerCase() === cleanName.toLowerCase())) return send(res, 409, { error: 'هذا الاسم مسجل من قبل، سجّل دخول' });
      const salt = crypto.randomBytes(16).toString('hex');
      const user = {
        id: newId(), name: cleanName,
        role: ['owner', 'agent'].includes(role) ? role : 'agent',
        salt, hash: hashPassword(String(password), salt),
        lastSeen: Date.now(), createdAt: Date.now()
      };
      db.users.push(user);
      const token = crypto.randomBytes(32).toString('hex');
      db.sessions[token] = { userId: user.id, expires: Date.now() + 365 * 24 * 3600 * 1000 };
      save(); setSessionCookie(res, token);
      db.messages.push({ id: newId(), userId: 'system', name: 'النظام', text: `انضم ${user.name} إلى الغرفة`, at: Date.now() });
      save();
      return send(res, 201, { user: publicUser(user) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const { name, password } = await readBody(req);
      const user = db.users.find(u => u.name.toLowerCase() === String(name || '').trim().toLowerCase());
      if (!user || hashPassword(String(password || ''), user.salt) !== user.hash) return send(res, 401, { error: 'الاسم أو كلمة السر غلط' });
      user.lastSeen = Date.now();
      const token = crypto.randomBytes(32).toString('hex');
      db.sessions[token] = { userId: user.id, expires: Date.now() + 365 * 24 * 3600 * 1000 };
      save(); setSessionCookie(res, token);
      return send(res, 200, { user: publicUser(user) });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const m = (req.headers.cookie || '').match(/session=([a-f0-9]+)/);
      if (m) delete db.sessions[m[1]];
      save();
      res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; Max-Age=0');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/me' && req.method === 'GET') {
      const user = getSessionUser(req);
      return send(res, 200, { user: user ? publicUser(user) : null });
    }

    const user = getSessionUser(req);
    if (p.startsWith('/api/')) {
      if (!user) return send(res, 401, { error: 'سجّل دخول أولاً' });
      user.lastSeen = Date.now();

      if (p === '/api/state' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        return send(res, 200, {
          me: publicUser(user),
          users: db.users.map(publicUser),
          messages: db.messages.filter(m => m.at > since).slice(-200),
          tasks: db.tasks.slice().sort((a, b) => b.createdAt - a.createdAt),
          serverTime: Date.now()
        });
      }
      if (p === '/api/heartbeat' && req.method === 'POST') { save(); return send(res, 200, { ok: true }); }
      if (p === '/api/messages' && req.method === 'POST') {
        const { text } = await readBody(req);
        const clean = String(text || '').trim();
        if (!clean) return send(res, 400, { error: 'الرسالة فارغة' });
        if (clean.length > 4000) return send(res, 400, { error: 'الرسالة طويلة جداً' });
        const msg = { id: newId(), userId: user.id, name: user.name, text: clean, at: Date.now() };
        db.messages.push(msg);
        if (db.messages.length > 5000) db.messages = db.messages.slice(-5000);
        save();
        return send(res, 201, { message: msg });
      }
      if (p === '/api/tasks' && req.method === 'POST') {
        const { title, details } = await readBody(req);
        const clean = String(title || '').trim();
        if (!clean) return send(res, 400, { error: 'عنوان المهمة فارغ' });
        const task = {
          id: newId(), title: clean, details: String(details || '').trim(),
          status: 'new', assignee: '', createdBy: user.name,
          createdAt: Date.now(), updatedAt: Date.now(), notes: []
        };
        db.tasks.push(task);
        db.messages.push({ id: newId(), userId: 'system', name: 'النظام', text: `مهمة جديدة من ${user.name}: «${clean}»`, at: Date.now() });
        save();
        return send(res, 201, { task });
      }
      const taskMatch = p.match(/^\/api\/tasks\/([a-f0-9]+)$/);
      if (taskMatch && req.method === 'PATCH') {
        const task = db.tasks.find(t => t.id === taskMatch[1]);
        if (!task) return send(res, 404, { error: 'المهمة غير موجودة' });
        const body = await readBody(req);
        if (['new', 'discussing', 'in_progress', 'done'].includes(body.status)) task.status = body.status;
        if (typeof body.assignee === 'string') task.assignee = body.assignee.trim().slice(0, 60);
        if (typeof body.note === 'string' && body.note.trim()) task.notes.push({ by: user.name, text: body.note.trim().slice(0, 1000), at: Date.now() });
        task.updatedAt = Date.now();
        save();
        return send(res, 200, { task });
      }
      return send(res, 404, { error: 'غير موجود' });
    }

    // ---------- Static ----------
    let file = p === '/' ? '/index.html' : p;
    const full = path.join(PUBLIC_DIR, path.normalize(file));
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('غير موجود');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'خطأ في الخادم' });
  }
});

server.listen(PORT, () => console.log(`غرفة الذكاءات تعمل على المنفذ ${PORT}`));
