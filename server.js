// Spinroom server: accounts, sessions, many rooms. Node 18+.
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { promisify } = require('util');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const scrypt = promisify(crypto.scrypt);
const KEY = process.env.YOUTUBE_API_KEY;       // optional: enables in-app search
const MAX_SONG_MS = 10 * 60 * 1000;            // safety cap per song
const SESSION_MS = 30 * 24 * 3600 * 1000;

// ---- Database ----
const db = new Database(process.env.DB_PATH || 'spinroom.db');
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, salt TEXT, hash TEXT,
  points INTEGER DEFAULT 0, plays INTEGER DEFAULT 0, playlist TEXT DEFAULT '[]', created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS rooms(slug TEXT PRIMARY KEY, name TEXT, owner_id INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS room_flags(slug TEXT, user_id INTEGER, flag TEXT, PRIMARY KEY(slug, user_id, flag));
`);
db.prepare("INSERT OR IGNORE INTO rooms VALUES('main','Main room',0,?)").run(Date.now());
const cleanSessions = () => db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
cleanSessions(); setInterval(cleanSessions, 3600 * 1000).unref();

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE name = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  bySession: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?'),
  addPoints: db.prepare('UPDATE users SET points = points + ? WHERE id = ?'),
  addPlay: db.prepare('UPDATE users SET plays = plays + 1 WHERE id = ?'),
  getList: db.prepare('SELECT playlist FROM users WHERE id = ?'),
  setList: db.prepare('UPDATE users SET playlist = ? WHERE id = ?'),
};
const flag = {
  has: db.prepare('SELECT 1 FROM room_flags WHERE slug = ? AND user_id = ? AND flag = ?'),
  add: db.prepare('INSERT OR IGNORE INTO room_flags VALUES(?,?,?)'),
  del: db.prepare('DELETE FROM room_flags WHERE slug = ? AND user_id = ? AND flag = ?'),
};
const hasFlag = (slug, uid, f) => !!flag.has.get(slug, uid, f);
const getList = (uid) => { try { return JSON.parse(q.getList.get(uid).playlist); } catch (e) { return []; } };
const setList = (uid, l) => q.setList.run(JSON.stringify(l), uid);

// ---- HTTP ----
const app = express();
app.set('trust proxy', 1);
const srv = http.createServer(app);
const io = new Server(srv);

app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  if (req.method !== 'GET' && req.path.startsWith('/api/') && !req.is('json')) return res.status(415).json({ error: 'JSON only.' });
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(express.static('public'));

const parseCookies = (h) => Object.fromEntries((h || '').split(';').map(c => c.trim().split('=')).filter(a => a[0])
  .map(a => [a[0], decodeURIComponent(a.slice(1).join('='))]));
const userFromHeader = (h) => { const t = parseCookies(h).sid; return t ? q.bySession.get(t, Date.now()) : null; };
const auth = (req, res, next) => {
  const u = userFromHeader(req.headers.cookie);
  if (!u) return res.status(401).json({ error: 'Please log in.' });
  req.user = u; next();
};
const hits = new Map();
const limited = (req, res, next) => {            // 10 attempts / 10 min / IP / endpoint
  const key = req.ip + req.path, now = Date.now(), h = hits.get(key) || { n: 0, reset: now + 600000 };   // per endpoint
  if (now > h.reset) { h.n = 0; h.reset = now + 600000; }
  if (++h.n > 10) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  hits.set(key, h); next();
};
async function hashPw(pw, salt) { return (await scrypt(pw, salt, 64)).toString('hex'); }
function startSession(req, res, uid) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, uid, Date.now() + SESSION_MS);
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
}
const pub = (u) => ({ id: u.id, name: u.name, points: u.points, plays: u.plays });

app.post('/api/signup', limited, async (req, res) => {
  const name = String(req.body.name || ''), pw = String(req.body.password || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return res.status(400).json({ error: 'Names use 3 to 20 letters, numbers or underscores.' });
  if (pw.length < 8 || pw.length > 72) return res.status(400).json({ error: 'Passwords need 8 to 72 characters.' });
  if (q.userByName.get(name)) return res.status(409).json({ error: 'That name is taken.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare('INSERT INTO users(name,salt,hash,created) VALUES(?,?,?,?)').run(name, salt, await hashPw(pw, salt), Date.now());
  startSession(req, res, info.lastInsertRowid);
  res.json({ user: pub(q.userById.get(info.lastInsertRowid)) });
});
app.post('/api/login', limited, async (req, res) => {
  const u = q.userByName.get(String(req.body.name || '')), pw = String(req.body.password || '');
  const salt = u ? u.salt : 'x'.repeat(32);       // same work whether or not the name exists
  const h = Buffer.from(await hashPw(pw, salt), 'hex');
  if (!u || !crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'))) return res.status(401).json({ error: 'Wrong name or password.' });
  startSession(req, res, u.id);
  res.json({ user: pub(u) });
});
app.post('/api/logout', (req, res) => {
  const t = parseCookies(req.headers.cookie).sid;
  if (t) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
  res.set('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0').json({ ok: true });
});
app.post('/api/password', auth, limited, async (req, res) => {
  const np = String(req.body.new || '');
  if (np.length < 8 || np.length > 72) return res.status(400).json({ error: 'New passwords need 8 to 72 characters.' });
  const h = Buffer.from(await hashPw(String(req.body.old || ''), req.user.salt), 'hex');
  if (!crypto.timingSafeEqual(h, Buffer.from(req.user.hash, 'hex'))) return res.status(401).json({ error: 'Your current password is wrong.' });
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, await hashPw(np, salt), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(req.user.id, parseCookies(req.headers.cookie).sid);  // log out other devices
  res.json({ ok: true });
});
app.post('/api/account/delete', auth, limited, async (req, res) => {
  const h = Buffer.from(await hashPw(String(req.body.password || ''), req.user.salt), 'hex');
  if (!crypto.timingSafeEqual(h, Buffer.from(req.user.hash, 'hex'))) return res.status(401).json({ error: 'Wrong password.' });
  for (const r of db.prepare('SELECT slug FROM rooms WHERE owner_id = ?').all(req.user.id)) deleteRoom(r.slug);
  for (const sk of io.sockets.sockets.values()) if (sk.data.user && sk.data.user.id === req.user.id) sk.disconnect(true);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
  db.prepare('DELETE FROM room_flags WHERE user_id = ?').run(req.user.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(req.user.id);
  res.set('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0').json({ ok: true });
});
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.get('/api/me', (req, res) => { const u = userFromHeader(req.headers.cookie); res.json({ user: u ? pub(u) : null }); });

app.get('/api/playlist', auth, (req, res) => res.json({ songs: getList(req.user.id) }));
app.put('/api/playlist', auth, (req, res) => {
  const seen = new Set(), out = [];
  for (const s of Array.isArray(req.body) ? req.body.slice(0, 200) : []) {
    if (s && /^[\w-]{11}$/.test(String(s.id)) && !seen.has(s.id)) { seen.add(s.id); out.push({ id: s.id, title: String(s.title || 'Untitled').slice(0, 120) }); }
  }
  setList(req.user.id, out); res.json({ songs: out });
});

app.get('/api/info', auth, async (req, res) => {
  const id = String(req.query.id || '');
  if (!/^[\w-]{11}$/.test(id)) return res.status(400).json({ error: 'That is not a valid YouTube link.' });
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    if (!r.ok) throw new Error('not ok');
    res.json({ id, title: String((await r.json()).title).slice(0, 120) });
  } catch (e) { res.status(404).json({ error: 'Video not found or it cannot be embedded.' }); }
});
app.get('/api/search', auth, async (req, res) => {
  if (!KEY) return res.json({ results: [], note: 'Search is off. Paste a YouTube link, or set YOUTUBE_API_KEY on the server.' });
  const url = 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=8&q='
    + encodeURIComponent(String(req.query.q || '').slice(0, 100)) + '&key=' + KEY;
  try { const j = await (await fetch(url)).json(); res.json({ results: (j.items || []).map(i => ({ id: i.id.videoId, title: i.snippet.title })) }); }
  catch (e) { res.status(502).json({ results: [], note: 'Search failed. Try again.' }); }
});

// ---- Rooms ----
const rooms = new Map();
function getRoom(slug) {
  let r = rooms.get(slug); if (r) return r;
  const row = db.prepare('SELECT * FROM rooms WHERE slug = ?').get(slug); if (!row) return null;
  r = { slug, name: row.name, ownerId: row.owner_id, members: new Map(), queue: [], cur: null, busy: false, history: [] };
  rooms.set(slug, r); return r;
}
app.get('/api/rooms', auth, (req, res) => {
  res.json({ rooms: db.prepare('SELECT * FROM rooms ORDER BY created DESC LIMIT 100').all().map(row => {
    const r = rooms.get(row.slug), dj = r && r.cur && r.members.get(r.cur.dj);
    return { slug: row.slug, name: row.name, listeners: r ? r.members.size : 0, playing: r && r.cur ? r.cur.video.title : null, dj: dj ? dj.name : null, mine: row.owner_id === req.user.id };
  }) });
});
app.post('/api/rooms', auth, (req, res) => {
  const name = String(req.body.name || '').replace(/[<>"'&`]/g, '').trim().slice(0, 30);
  if (name.length < 3) return res.status(400).json({ error: 'Room names need at least 3 characters.' });
  if (db.prepare('SELECT COUNT(*) c FROM rooms WHERE owner_id = ?').get(req.user.id).c >= 5) return res.status(400).json({ error: 'You can own up to 5 rooms.' });
  let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'room';
  while (db.prepare('SELECT 1 FROM rooms WHERE slug = ?').get(slug)) slug += crypto.randomInt(10);
  db.prepare('INSERT INTO rooms VALUES(?,?,?,?)').run(slug, name, req.user.id, Date.now());
  res.json({ slug });
});

function deleteRoom(slug) {
  const r = rooms.get(slug);
  if (r) {
    if (r.cur) clearTimeout(r.cur.timer);
    r.cur = null; r.queue = [];
    io.to(slug).emit('kicked', 'This room was closed by its owner.');
    io.in(slug).disconnectSockets(true);
    rooms.delete(slug);
  }
  db.prepare('DELETE FROM room_flags WHERE slug = ?').run(slug);
  db.prepare('DELETE FROM rooms WHERE slug = ?').run(slug);
}
app.delete('/api/rooms/:slug', auth, (req, res) => {
  const row = db.prepare('SELECT owner_id FROM rooms WHERE slug = ?').get(req.params.slug);
  if (!row) return res.status(404).json({ error: 'No such room.' });
  if (row.owner_id !== req.user.id) return res.status(403).json({ error: 'Only the owner can delete a room.' });
  deleteRoom(req.params.slug); res.json({ ok: true });
});

const view = (r) => ({
  users: [...r.members.values()].map(m => ({ id: m.id, name: m.name, points: m.points, plays: m.plays })),
  queue: r.cur ? [r.cur.dj, ...r.queue] : r.queue,
  dj: r.cur ? r.cur.dj : null, video: r.cur ? r.cur.video : null,
  start: r.cur ? r.cur.start : null, duration: r.cur ? r.cur.duration : null,
  w: r.cur ? r.cur.w.size : 0, m: r.cur ? r.cur.m.size : 0, now: Date.now(),
});
const push = (r) => io.to(r.slug).emit('state', view(r));

async function startNext(r) {
  if (r.busy || r.cur) return;
  r.busy = true;
  try {
    while (r.queue.length && !r.cur) {
      const id = r.queue.shift(), m = r.members.get(id);
      if (!m) continue;
      const list = getList(m.uid);
      if (!list.length) { m.socket.emit('toast', 'Your playlist is empty, so you left the queue.'); continue; }
      const song = list[0]; list.push(list.shift()); setList(m.uid, list);
      m.socket.emit('playlist', list);
      m.plays++; q.addPlay.run(m.uid);
      r.cur = { dj: id, video: { id: song.id, title: song.title }, start: Date.now(), duration: null, w: new Set(), m: new Set() };
      r.cur.timer = setTimeout(() => endSong(r), MAX_SONG_MS);
    }
  } finally { r.busy = false; }
  push(r);
}
function endSong(r) {
  if (!r.cur) return;
  const prev = r.cur;
  clearTimeout(prev.timer); r.cur = null;
  if (!prev.leaving && r.members.has(prev.dj)) r.queue.push(prev.dj);   // back of the line
  push(r); startNext(r);
}
function removeMember(r, sid) {
  r.members.delete(sid); r.queue = r.queue.filter(i => i !== sid);
  if (r.cur && r.cur.dj === sid) endSong(r); else push(r);
}

io.use((socket, next) => {
  const u = userFromHeader(socket.handshake.headers.cookie);
  if (!u) return next(new Error('auth'));
  socket.data.user = { id: u.id, name: u.name }; next();
});

io.on('connection', (socket) => {
  const U = socket.data.user;
  const R = () => socket.data.room;
  const M = () => R() && R().members.get(socket.id);
  const isOwner = (r) => r.ownerId === U.id;

  socket.on('join', (slug, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const r = getRoom(String(slug || ''));
    if (!r) return ack({ error: 'That room does not exist.' });
    if (hasFlag(r.slug, U.id, 'ban')) return ack({ error: 'You are banned from this room.' });
    if (R()) { socket.leave(R().slug); removeMember(R(), socket.id); }
    for (const o of [...r.members.values()]) if (o.uid === U.id) { o.socket.emit('kicked', 'You joined this room from another tab.'); o.socket.disconnect(true); }
    const row = q.userById.get(U.id);
    socket.join(r.slug); socket.data.room = r;
    r.members.set(socket.id, { id: socket.id, uid: U.id, name: U.name, points: row.points, plays: row.plays, socket, last: 0 });
    ack({ id: socket.id, name: U.name, room: r.name, owner: isOwner(r) });
    socket.emit('history', r.history); socket.emit('playlist', getList(U.id)); push(r);
  });

  function command(r, text) {
    const help = 'Commands: /skip, /mute, /unmute, /ban, /unban, /remove, /kick (then a name)';
    if (!isOwner(r)) return socket.emit('toast', 'Only the room owner can use commands.');
    const [cmd, ...rest] = text.slice(1).split(/\s+/), name = rest.join(' ');
    if (cmd === 'skip') return endSong(r);
    const row = q.userByName.get(name);
    if (!row) return socket.emit('toast', name ? 'No account named ' + name + '.' : help);
    if (row.id === U.id) return socket.emit('toast', 'You cannot do that to yourself.');
    const on = [...r.members.values()].find(m => m.uid === row.id);
    const say = (t) => io.to(r.slug).emit('toast', t);
    if (cmd === 'mute') { flag.add.run(r.slug, row.id, 'mute'); say(row.name + ' was muted.'); }
    else if (cmd === 'unmute') { flag.del.run(r.slug, row.id, 'mute'); say(row.name + ' was unmuted.'); }
    else if (cmd === 'ban') { flag.add.run(r.slug, row.id, 'ban'); say(row.name + ' was banned.'); if (on) { on.socket.emit('kicked', 'You were banned from this room.'); on.socket.disconnect(true); } }
    else if (cmd === 'unban') { flag.del.run(r.slug, row.id, 'ban'); socket.emit('toast', row.name + ' can join again.'); }
    else if (cmd === 'remove' && on) { r.queue = r.queue.filter(i => i !== on.id); if (r.cur && r.cur.dj === on.id) { r.cur.leaving = true; endSong(r); } else push(r); }
    else if (cmd === 'kick' && on) { on.socket.emit('kicked', 'You were removed from the room.'); on.socket.disconnect(true); }
    else socket.emit('toast', help);
  }
  socket.on('chat', (text) => {
    const r = R(), m = M(); if (!m) return;
    const t = String(text || '').trim().slice(0, 140);
    if (!t || Date.now() - m.last < 700) return;
    m.last = Date.now();
    if (t[0] === '/') return command(r, t);
    if (hasFlag(r.slug, m.uid, 'mute')) return socket.emit('toast', 'You are muted in this room.');
    const msg = { name: m.name, text: t };
    r.history.push(msg); if (r.history.length > 40) r.history.shift();
    io.to(r.slug).emit('chat', msg);
  });
  socket.on('vote', (v) => {
    const r = R(), m = M(); if (!m || !r.cur || r.cur.dj === socket.id) return;
    const c = r.cur, dj = r.members.get(c.dj), had = c.w.has(socket.id);
    c.w.delete(socket.id); c.m.delete(socket.id);
    if (v === 'w') c.w.add(socket.id); if (v === 'm') c.m.add(socket.id);
    const d = (c.w.has(socket.id) ? 1 : 0) - (had ? 1 : 0);
    if (d && dj) { dj.points += d; q.addPoints.run(d, dj.uid); }
    push(r);
  });
  socket.on('queue', (on) => {
    const r = R(); if (!M()) return;
    const i = r.queue.indexOf(socket.id), playing = r.cur && r.cur.dj === socket.id;
    if (on && i < 0 && !playing) r.queue.push(socket.id);
    if (!on) {
      if (i >= 0) r.queue.splice(i, 1);
      if (playing) { r.cur.leaving = true; return endSong(r); }
    }
    push(r); startNext(r);
  });
  socket.on('meta', (d) => {
    const r = R(), c = r && r.cur; if (!c || c.dj !== socket.id || c.duration) return;
    c.duration = Math.min(Math.max(Number(d) || 0, 5), MAX_SONG_MS / 1000) * 1000;
    clearTimeout(c.timer); c.timer = setTimeout(() => endSong(r), Math.max(2000, c.start + c.duration + 2500 - Date.now()));
    push(r);
  });
  socket.on('ended', () => { const r = R(); if (r && r.cur && r.cur.dj === socket.id) endSong(r); });
  socket.on('skip', () => { const r = R(); if (r && r.cur && (r.cur.dj === socket.id || isOwner(r))) endSong(r); });
  socket.on('disconnect', () => { if (R()) removeMember(R(), socket.id); });
});

const PORT = process.env.PORT || 3000;
srv.listen(PORT, () => console.log('Spinroom running on http://localhost:' + PORT));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  io.close(() => { try { db.close(); } catch (e) {} process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
});
