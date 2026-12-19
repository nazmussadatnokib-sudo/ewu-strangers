const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');

/* ---------- Config (set these as environment variables) ---------- */
const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // login valid for 7 days
const GRACE_MS = 45 * 1000;                  // keep a chat alive this long after a connection drop
const BAN_TIME = 24 * 60 * 60 * 1000;    // ban lasts 24 hours
const REPORTS_TO_BAN = 3;                // distinct reporters needed
const MAX_MSG_LEN = 500;

/* ---------- In-memory state (resets when the server restarts) ---------- */
const pending = new Map();   // uid -> chat waiting for its owner to reconnect
const bans = new Map();      // uid -> until (timestamp)
const reports = new Map();   // uid -> Set(reporter uid)
const ipHits = new Map();    // ip -> [timestamps]
let queue = [];              // sockets waiting for a partner

function burst(socket, limit = 20) {
  const now = Date.now();
  socket.data.evs = socket.data.evs.filter(t => now - t < 3000);
  if (socket.data.evs.length >= limit) return false;
  socket.data.evs.push(now);
  return true;
}

const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');

function makeToken(uid) {
  const body = Buffer.from(JSON.stringify({ u: uid, e: Date.now() + SESSION_TTL })).toString('base64url');
  return body + '.' + hmac('t.' + body);
}
function readToken(t) {
  if (typeof t !== 'string') return null;
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  const good = hmac('t.' + body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const d = JSON.parse(Buffer.from(body, 'base64url').toString());
    return d.e > Date.now() ? d.u : null;
  } catch { return null; }
}

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e3, pingInterval: 20000, pingTimeout: 30000 });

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

  res.json({ token: makeToken(uid) });
});

/* ---------- Real-time chat ---------- */
io.use((socket, next) => {
  const uid = readToken(socket.handshake.auth && socket.handshake.auth.token);
  if (!uid) return next(new Error('auth'));
  if ((bans.get(uid) || 0) > Date.now()) return next(new Error('banned'));
  socket.data.uid = uid;
  socket.data.partner = null;
  socket.data.lastPartnerUid = null;
  socket.data.stamps = [];
  socket.data.evs = [];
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
  const uid = socket.data.uid;
  let resume = null;

  // Same account connecting again (phone reconnecting, or a second tab): hand the chat over
  for (const [id, other] of io.of('/').sockets) {
    if (id !== socket.id && other.data.uid === uid) {
      if (other.data.partner) resume = { oldId: id, partnerId: other.data.partner };
      other.data.handedOver = true;
      other.emit('replaced');
      other.disconnect(true);
    }
  }
  const p = pending.get(uid);
  if (p) { clearTimeout(p.timer); pending.delete(uid); resume = resume || { oldId: p.oldId, partnerId: p.partnerId }; }

  const partner = resume && io.of('/').sockets.get(resume.partnerId);
  if (partner && partner.data.partner === resume.oldId) {
    socket.data.partner = partner.id;
    partner.data.partner = socket.id;
    socket.data.lastPartnerUid = partner.data.uid;
    socket.emit('resumed');
    partner.emit('partner_back');
  } else {
    socket.emit('no_chat');
  }
  broadcastOnline();

  socket.on('find', () => findPartner(socket));
  socket.on('leave', () => detach(socket));

  const ID_RE = /^[a-z0-9]{6,24}$/;
  const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

  // Message: relayed to the partner, then the sender gets an ack (this is the "Sent" tick)
  socket.on('msg', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const pid = socket.data.partner;
    const other = pid && io.of('/').sockets.get(pid);
    if (!other) return reply({ ok: false });
    if (!data || typeof data.text !== 'string' || !ID_RE.test(String(data.id))) return reply({ ok: false });
    const now = Date.now();
    socket.data.stamps = socket.data.stamps.filter(t => now - t < 3000);
    if (socket.data.stamps.length >= 5) return reply({ ok: false }); // max 5 messages / 3s
    socket.data.stamps.push(now);
    const text = data.text.trim().slice(0, MAX_MSG_LEN);
    if (!text) return reply({ ok: false });
    const out = { id: data.id, text };
    const r = data.replyTo;
    if (r && typeof r.text === 'string' && ID_RE.test(String(r.id))) {
      out.replyTo = { id: r.id, text: r.text.slice(0, 120) };
    }
    other.emit('msg', out);
    reply({ ok: true });
  });

  // "Seen": the partner's screen tells us it displayed message `id`
  socket.on('seen', id => {
    if (!burst(socket)) return;
    const pid = socket.data.partner;
    if (pid && ID_RE.test(String(id))) io.of('/').sockets.get(pid)?.emit('seen', id);
  });

  // Reaction (emoji = null removes it)
  socket.on('react', data => {
    if (!burst(socket)) return;
    const pid = socket.data.partner;
    if (!pid || !data || !ID_RE.test(String(data.id))) return;
    if (data.emoji !== null && !EMOJIS.includes(data.emoji)) return;
    io.of('/').sockets.get(pid)?.emit('react', { id: data.id, emoji: data.emoji });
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

  socket.on('disconnect', reason => {
    removeFromQueue(socket);
    if (!socket.data.handedOver) {
      const pid = socket.data.partner;
      const partner = pid && io.of('/').sockets.get(pid);
      const dropped = ['transport close', 'ping timeout', 'transport error'].includes(reason);
      if (partner && dropped) {
        // connection dropped (screen lock, network change): give them time to come back
        partner.emit('partner_away');
        const timer = setTimeout(() => {
          pending.delete(uid);
          if (partner.data.partner === socket.id) { partner.data.partner = null; partner.emit('partner_left'); }
        }, GRACE_MS);
        pending.set(uid, { oldId: socket.id, partnerId: pid, timer });
      } else {
        detach(socket);
      }
    }
    broadcastOnline();
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of bans) if (v < now) bans.delete(k);
  for (const [k, v] of ipHits) if (!v.some(t => now - t < 15 * 60 * 1000)) ipHits.delete(k);
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log(`EWU Strangers running on port ${PORT}`));
