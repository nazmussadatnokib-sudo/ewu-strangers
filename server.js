const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');

/* ---------- Config (set these as environment variables) ---------- */
const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL = 12 * 60 * 60 * 1000; // login valid for 12 hours
const BAN_TIME = 24 * 60 * 60 * 1000;    // ban lasts 24 hours
const REPORTS_TO_BAN = 3;                // distinct reporters needed
const MAX_MSG_LEN = 500;

/* ---------- In-memory state (resets when the server restarts) ---------- */
const sessions = new Map();  // token -> { uid, exp }
const bans = new Map();      // uid -> until (timestamp)
const reports = new Map();   // uid -> Set(reporter uid)
const ipHits = new Map();    // ip -> [timestamps]
let queue = [];              // sockets waiting for a partner

const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e3 });

function tooManyRequests(ip, limit = 30, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter(t => now - t < windowMs);
  hits.push(now);
  ipHits.set(ip, hits);
  return hits.length > limit;
}

app.get('/health', (_req, res) => res.send('ok'));
app.get('/api/online', (_req, res) => res.json({ online: io.of('/').sockets.size }));

// No email check: the browser sends a random device id, we only keep a scrambled copy for bans.
app.post('/api/join', (req, res) => {
  if (tooManyRequests(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const device = String(req.body.device || '');
  if (!/^[a-f0-9]{32}$/.test(device)) return res.status(400).json({ error: 'Invalid request.' });

  const uid = hmac(device);
  if ((bans.get(uid) || 0) > Date.now()) return res.status(403).json({ error: 'This device is temporarily blocked.' });

  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { uid, exp: Date.now() + SESSION_TTL });
  res.json({ token });
});

/* ---------- Real-time chat ---------- */
io.use((socket, next) => {
  const s = sessions.get(socket.handshake.auth && socket.handshake.auth.token);
  if (!s || s.exp < Date.now()) return next(new Error('auth'));
  if ((bans.get(s.uid) || 0) > Date.now()) return next(new Error('banned'));
  socket.data.uid = s.uid;
  socket.data.partner = null;
  socket.data.lastPartnerUid = null;
  socket.data.stamps = [];
  next();
});

const broadcastOnline = () => io.emit('online', io.of('/').sockets.size);

function removeFromQueue(socket) {
  queue = queue.filter(s => s.id !== socket.id);
}

function detach(socket, notify = true) {
  removeFromQueue(socket);
  const pid = socket.data.partner;
  if (!pid) return;
  socket.data.partner = null;
  const other = io.of('/').sockets.get(pid);
  if (other) {
    other.data.partner = null;
    if (notify) other.emit('partner_left');
  }
}

function findPartner(socket) {
  detach(socket);
  const idx = queue.findIndex(s =>
    s.id !== socket.id &&
    s.data.uid !== socket.data.uid &&
    s.data.uid !== socket.data.lastPartnerUid &&
    s.data.lastPartnerUid !== socket.data.uid
  );
  if (idx === -1) {
    queue.push(socket);
    socket.emit('searching');
    return;
  }
  const other = queue.splice(idx, 1)[0];
  socket.data.partner = other.id;
  other.data.partner = socket.id;
  socket.data.lastPartnerUid = other.data.uid;
  other.data.lastPartnerUid = socket.data.uid;
  socket.emit('matched');
  other.emit('matched');
}

io.on('connection', socket => {
  // one tab per account
  for (const [id, s] of io.of('/').sockets) {
    if (id !== socket.id && s.data.uid === socket.data.uid) { s.emit('replaced'); s.disconnect(true); }
  }
  broadcastOnline();

  socket.on('find', () => findPartner(socket));
  socket.on('leave', () => detach(socket));

  socket.on('msg', text => {
    const pid = socket.data.partner;
    if (!pid || typeof text !== 'string') return;
    const now = Date.now();
    socket.data.stamps = socket.data.stamps.filter(t => now - t < 3000);
    if (socket.data.stamps.length >= 5) return; // max 5 messages / 3s
    socket.data.stamps.push(now);
    const clean = text.trim().slice(0, MAX_MSG_LEN);
    if (!clean) return;
    io.of('/').sockets.get(pid)?.emit('msg', clean);
  });

  socket.on('typing', on => {
    const pid = socket.data.partner;
    if (pid) io.of('/').sockets.get(pid)?.emit('typing', !!on);
  });

  socket.on('report', () => {
    const pid = socket.data.partner;
    const other = pid && io.of('/').sockets.get(pid);
    if (!other) return;
    const set = reports.get(other.data.uid) || new Set();
    set.add(socket.data.uid);
    reports.set(other.data.uid, set);
    detach(socket);
    socket.emit('reported');
    if (set.size >= REPORTS_TO_BAN) {
      bans.set(other.data.uid, Date.now() + BAN_TIME);
      reports.delete(other.data.uid);
      other.emit('banned');
      other.disconnect(true);
    }
  });

  socket.on('disconnect', () => {
    detach(socket);
    broadcastOnline();
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k);
  for (const [k, v] of bans) if (v < now) bans.delete(k);
  for (const [k, v] of ipHits) if (!v.some(t => now - t < 15 * 60 * 1000)) ipHits.delete(k);
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log(`EWU Strangers running on port ${PORT}`));
