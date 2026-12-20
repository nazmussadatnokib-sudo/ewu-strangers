const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');
const store = require('./store');
const { moderate } = require('./moderation');

/* ---------- Config ---------- */
const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // login valid for 7 days
const GRACE_MS = 45 * 1000;                  // keep a chat alive this long after a connection drop
const DAY = 24 * 60 * 60 * 1000;
const REPORTS_TO_BAN = 3;
const MAX_MSG_LEN = 500;
const MAX_FRIENDS = 50;
const INVITE_MS = 30 * 1000;
const INTERESTS = ['random', 'adda', 'study', 'friends', 'deep', 'mingle'];
const FALLBACK_MS = 6000;   // wait this long for the same topic before matching a different topic

/* ---------- In-memory state ---------- */
const pending = new Map();   // uid -> chat waiting for its owner to reconnect
const reports = new Map();   // uid -> Set(reporter uid)
const offenses = new Map();  // uid -> time of last rule break
const ipHits = new Map();    // ip -> [timestamps]
let queue = [];              // sockets waiting for a random partner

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

/* Friendly anonymous names ("Crimson Owl 42") and public friend ids */
const ADJ = ['Crimson', 'Amber', 'Silent', 'Brave', 'Misty', 'Golden', 'Swift', 'Calm', 'Lucky', 'Bright', 'Quiet', 'Wild', 'Gentle', 'Clever', 'Sunny', 'Midnight'];
const ANI = ['Owl', 'Fox', 'Tiger', 'Panda', 'Falcon', 'Otter', 'Wolf', 'Eagle', 'Koala', 'Lynx', 'Heron', 'Raven', 'Dolphin', 'Bison', 'Gecko', 'Mynah'];
function aliasOf(uid) {
  const n = parseInt(hmac('a.' + uid).slice(0, 8), 16) >>> 0;
  return `${ADJ[n % 16]} ${ANI[(n >>> 4) % 16]} ${10 + ((n >>> 8) % 90)}`;
}
const pidOf = uid => hmac('p.' + uid).slice(0, 16);

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.use(express.urlencoded({ extended: false, limit: '1kb' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e3, pingInterval: 20000, pingTimeout: 30000 });
const sockets = () => io.of('/').sockets;

function tooManyRequests(ip, limit = 30, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter(t => now - t < windowMs);
  hits.push(now);
  ipHits.set(ip, hits);
  return hits.length > limit;
}

app.get('/health', (_req, res) => res.send('ok'));
app.get('/api/online', (_req, res) => res.json({ online: sockets().size }));

// No email check: the browser sends a random device id, we only keep a scrambled copy.
app.post('/api/join', (req, res) => {
  if (tooManyRequests(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const device = String(req.body.device || '');
  if (!/^[a-f0-9]{32}$/.test(device)) return res.status(400).json({ error: 'Invalid request.' });

  const uid = hmac(device);
  const ban = store.getBan(uid);
  if (ban) return res.status(403).json({ error: 'blocked', until: ban.until, reason: ban.reason });

  store.touchUser(uid);
  res.json({ token: makeToken(uid) });
});

/* ---------- Admin: how many people used the site today (needs ADMIN_KEY) ---------- */
const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function adminOk(req) {
  const want = process.env.ADMIN_KEY;
  const got = String((req.query && req.query.key) || (req.body && req.body.key) || '');
  if (!want || !got) return false;
  return crypto.timingSafeEqual(Buffer.from(hmac('adm.' + got)), Buffer.from(hmac('adm.' + want)));
}
function adminPage(key, note) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EWU Strangers admin</title><style>
body{font-family:system-ui,sans-serif;background:#140c0b;color:#f4ebe6;margin:0;padding:28px;max-width:520px;margin:auto}
.n{font-size:72px;font-weight:800;color:#f2c46d;line-height:1}.m{color:#b9a29b}
.c{border:1px solid #3b2623;border-radius:16px;padding:22px;margin:18px 0;background:#1f1311}
button{background:#c8372a;color:#fff;border:0;border-radius:12px;padding:14px 20px;font-size:17px;font-weight:600;width:100%}
.ok{color:#5fd08f}</style></head><body>
<h1>EWU Strangers</h1>${note ? `<p class="ok">${esc(note)}</p>` : ''}
<div class="c"><div class="n">${store.dailyCount()}</div><p class="m">different devices used the site in the last 24 hours</p></div>
<div class="c"><b>${sockets().size}</b> online right now<p class="m">${store.persistent() ? 'Saved in the database.' : 'Kept in memory only (resets if the server restarts).'} Only a scrambled device id is stored, and each one deletes itself after 24 hours.</p></div>
<form method="POST" action="/admin/delete"><input type="hidden" name="key" value="${esc(key)}"><button type="submit">Delete this data now</button></form>
</body></html>`;
}
app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!process.env.ADMIN_KEY || tooManyRequests(req.ip, 20)) return res.status(404).send('Not found');
  if (!adminOk(req)) return res.status(403).send('Forbidden');
  res.type('html').send(adminPage(req.query.key, ''));
});
app.post('/admin/delete', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!process.env.ADMIN_KEY || tooManyRequests(req.ip, 20)) return res.status(404).send('Not found');
  if (!adminOk(req)) return res.status(403).send('Forbidden');
  store.clearDaily();
  res.type('html').send(adminPage(req.body.key, 'Deleted. The count starts again from zero.'));
});

/* ---------- Real-time chat ---------- */
io.use((socket, next) => {
  const uid = readToken(socket.handshake.auth && socket.handshake.auth.token);
  if (!uid) return next(new Error('auth'));
  const ban = store.getBan(uid);
  if (ban) { const e = new Error('banned'); e.data = { until: ban.until, reason: ban.reason }; return next(e); }
  socket.data.uid = uid;
  socket.data.partner = null;
  socket.data.lastPartnerUid = null;
  socket.data.stamps = [];
  socket.data.evs = [];
  next();
});

const broadcastOnline = () => io.emit('online', sockets().size);
const removeFromQueue = socket => { queue = queue.filter(s => s.id !== socket.id); };
const inQueue = socket => queue.some(s => s.id === socket.id);
const partnerOf = socket => (socket.data.partner ? sockets().get(socket.data.partner) : null);
function socketOf(uid) {
  for (const s of sockets().values()) if (s.data.uid === uid) return s;
  return null;
}

function detach(socket, notify = true, removed = false) {
  removeFromQueue(socket);
  socket.data.friendReqTo = null;
  const pid = socket.data.partner;
  if (!pid) return;
  socket.data.partner = null;
  const other = sockets().get(pid);
  if (other) {
    other.data.partner = null;
    other.data.friendReqTo = null;
    if (notify) other.emit('partner_left', { removed });
  }
}

function pair(a, b, friend = false) {
  removeFromQueue(a); removeFromQueue(b);
  a.data.partner = b.id; b.data.partner = a.id;
  a.data.lastPartnerUid = b.data.uid; b.data.lastPartnerUid = a.data.uid;
  a.data.friendReqTo = null; b.data.friendReqTo = null;
  a.emit('matched', { friend, alias: friend ? aliasOf(b.data.uid) : null });
  b.emit('matched', { friend, alias: friend ? aliasOf(a.data.uid) : null });
}

// 2 = match now, 1 = match after waiting, 0 = never
function compatible(a, b, now) {
  if (a.id === b.id || a.data.uid === b.data.uid) return 0;
  if (a.data.uid === b.data.lastPartnerUid || b.data.uid === a.data.lastPartnerUid) return 0;
  const x = a.data.interest, y = b.data.interest;
  if (x === 'mingle' || y === 'mingle') return x === y ? 2 : 0;   // Single & Mingle only meets Single & Mingle
  if (x === y || x === 'random' || y === 'random') return 2;      // same topic ("random" matches anyone)
  const waited = Math.min(now - a.data.queuedAt, now - b.data.queuedAt);
  return waited >= FALLBACK_MS ? 1 : 0;                           // different topics only after a short wait
}
function tryMatch() {
  const now = Date.now();
  for (const a of [...queue]) {
    if (!inQueue(a)) continue;
    let best = null, bestScore = 0;
    for (const b of queue) {
      const sc = compatible(a, b, now);
      if (sc > bestScore) { best = b; bestScore = sc; if (sc === 2) break; }
    }
    if (best) pair(a, best);
  }
}
function findPartner(socket) {
  detach(socket);
  socket.data.queuedAt = Date.now();
  queue.push(socket);
  socket.emit('searching');
  tryMatch();
}

/* ----- friends ----- */
function friendList(uid) {
  return [...store.friendsOf(uid)].map(f => {
    const s = socketOf(f);
    return { pid: pidOf(f), alias: aliasOf(f), online: !!s, busy: !!s && !!(s.data.partner || inQueue(s)) };
  }).sort((x, y) => (y.online - x.online) || x.alias.localeCompare(y.alias));
}
const sendFriends = socket => socket.emit('friends', { me: aliasOf(socket.data.uid), list: friendList(socket.data.uid) });

function makeFriends(a, b) {
  a.data.friendReqTo = null; b.data.friendReqTo = null;
  if (store.friendsOf(a.data.uid).size >= MAX_FRIENDS || store.friendsOf(b.data.uid).size >= MAX_FRIENDS) {
    a.emit('friend_status', { state: 'full' }); b.emit('friend_status', { state: 'full' });
    return;
  }
  store.addFriends(a.data.uid, b.data.uid);
  a.emit('friend_status', { state: 'friends', alias: aliasOf(b.data.uid) });
  b.emit('friend_status', { state: 'friends', alias: aliasOf(a.data.uid) });
  sendFriends(a); sendFriends(b);
}

/* ----- chat invites to friends ----- */
function cancelInvite(inviter, reason) {
  const t = sockets().get(inviter.data.inviteTo);
  inviter.data.inviteTo = null;
  if (t && t.data.inviteFrom === inviter.id) {
    clearTimeout(t.data.inviteTimer);
    t.data.inviteFrom = null;
    t.emit('invite_cancel');
  }
  if (reason) inviter.emit('invite_result', { ok: false, reason });
}
function dropInvites(socket) {
  if (socket.data.inviteTo) cancelInvite(socket, null);
  if (socket.data.inviteFrom) {
    const inv = sockets().get(socket.data.inviteFrom);
    clearTimeout(socket.data.inviteTimer);
    socket.data.inviteFrom = null;
    if (inv && inv.data.inviteTo === socket.id) { inv.data.inviteTo = null; inv.emit('invite_result', { ok: false, reason: 'offline' }); }
  }
}

/* ----- rule breakers get blocked automatically ----- */
function punish(socket, verdict) {
  const uid = socket.data.uid;
  let hours = verdict.hours;
  const last = offenses.get(uid);
  if (last && Date.now() - last < DAY) hours = 24;      // second offence within a day: 1 day
  offenses.set(uid, Date.now());
  const until = Date.now() + hours * 3600 * 1000;
  store.setBan(uid, until, verdict.reason);
  socket.data.removed = true;
  socket.emit('banned', { until, reason: verdict.reason, hours });
  socket.disconnect(true);
}

const ID_RE = /^[a-z0-9]{6,24}$/;
const EMOJIS = ['\u{1F44D}', '\u2764\uFE0F', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F525}'];

io.on('connection', socket => {
  const uid = socket.data.uid;
  let resume = null;

  // Same account connecting again (phone reconnecting, or a second tab): hand the chat over
  for (const [id, other] of sockets()) {
    if (id !== socket.id && other.data.uid === uid) {
      if (other.data.partner) resume = { oldId: id, partnerId: other.data.partner };
      other.data.handedOver = true;
      other.emit('replaced');
      other.disconnect(true);
    }
  }
  const p = pending.get(uid);
  if (p) { clearTimeout(p.timer); pending.delete(uid); resume = resume || { oldId: p.oldId, partnerId: p.partnerId }; }

  const partner = resume && sockets().get(resume.partnerId);
  if (partner && partner.data.partner === resume.oldId) {
    socket.data.partner = partner.id;
    partner.data.partner = socket.id;
    socket.data.lastPartnerUid = partner.data.uid;
    socket.emit('resumed');
    partner.emit('partner_back');
  } else {
    socket.emit('no_chat');
  }
  store.touchUser(uid);
  sendFriends(socket);
  broadcastOnline();

  socket.on('find', data => {
    const wanted = data && INTERESTS.includes(data.interest) ? data.interest : 'random';
    socket.data.adult = !!(data && data.adult === true);
    socket.data.interest = wanted === 'mingle' && !socket.data.adult ? 'random' : wanted;
    dropInvites(socket);
    findPartner(socket);
  });
  socket.on('leave', () => { dropInvites(socket); detach(socket); });

  // Message: moderated, relayed to the partner, then the sender gets an ack (the "Sent" tick)
  socket.on('msg', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const other = partnerOf(socket);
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

    const verdict = moderate(text + ' ' + (out.replyTo ? out.replyTo.text : ''));
    if (verdict) { reply({ ok: false, blocked: true }); return punish(socket, verdict); }

    other.emit('msg', out);
    reply({ ok: true });
  });

  // "Seen": the partner's screen tells us it displayed message `id`
  socket.on('seen', id => {
    if (!burst(socket)) return;
    if (partnerOf(socket) && ID_RE.test(String(id))) partnerOf(socket).emit('seen', id);
  });

  // Reaction (emoji = null removes it)
  socket.on('react', data => {
    if (!burst(socket)) return;
    const other = partnerOf(socket);
    if (!other || !data || !ID_RE.test(String(data.id))) return;
    if (data.emoji !== null && !EMOJIS.includes(data.emoji)) return;
    other.emit('react', { id: data.id, emoji: data.emoji });
  });

  socket.on('typing', on => { partnerOf(socket)?.emit('typing', !!on); });

  /* ----- friends ----- */
  socket.on('friends_get', () => { if (burst(socket, 10)) sendFriends(socket); });

  socket.on('friend_request', () => {
    if (!burst(socket, 6)) return;
    const other = partnerOf(socket);
    if (!other) return;
    if (store.areFriends(uid, other.data.uid)) return socket.emit('friend_status', { state: 'friends', alias: aliasOf(other.data.uid) });
    if (socket.data.reqBlockedFor === other.id) return socket.emit('friend_status', { state: 'declined' });
    if (other.data.friendReqTo === socket.id) return makeFriends(socket, other);   // they asked first
    if (store.friendsOf(uid).size >= MAX_FRIENDS) return socket.emit('friend_status', { state: 'full' });
    socket.data.friendReqTo = other.id;
    other.emit('friend_request', { alias: aliasOf(uid) });
    socket.emit('friend_status', { state: 'pending' });
  });

  socket.on('friend_respond', accept => {
    const other = partnerOf(socket);
    if (!other || other.data.friendReqTo !== socket.id) return;
    other.data.friendReqTo = null;
    if (accept === true) return makeFriends(socket, other);
    other.data.reqBlockedFor = socket.id;
    other.emit('friend_status', { state: 'declined' });
  });

  socket.on('friend_remove', pid => {
    if (!burst(socket, 6) || typeof pid !== 'string') return;
    const fuid = [...store.friendsOf(uid)].find(f => pidOf(f) === pid);
    if (!fuid) return;
    store.removeFriends(uid, fuid);
    sendFriends(socket);
    const s = socketOf(fuid);
    if (s) sendFriends(s);
  });

  socket.on('friend_chat', pid => {
    if (!burst(socket, 6) || typeof pid !== 'string') return;
    if (socket.data.partner || inQueue(socket)) return;
    const fuid = [...store.friendsOf(uid)].find(f => pidOf(f) === pid);
    if (!fuid) return;
    const target = socketOf(fuid);
    if (!target) return socket.emit('invite_result', { ok: false, reason: 'offline' });
    if (target.data.partner || inQueue(target) || target.data.inviteFrom || target.data.inviteTo) {
      return socket.emit('invite_result', { ok: false, reason: 'busy' });
    }
    if (socket.data.inviteTo) cancelInvite(socket, null);
    socket.data.inviteTo = target.id;
    target.data.inviteFrom = socket.id;
    target.data.inviteTimer = setTimeout(() => {
      if (target.data.inviteFrom === socket.id) cancelInvite(socket, 'expired');
    }, INVITE_MS);
    target.emit('invite', { alias: aliasOf(uid) });
    socket.emit('invite_result', { ok: true, reason: 'sent' });
  });

  socket.on('invite_respond', accept => {
    const inv = sockets().get(socket.data.inviteFrom);
    clearTimeout(socket.data.inviteTimer);
    socket.data.inviteFrom = null;
    if (!inv || inv.data.inviteTo !== socket.id) return socket.emit('invite_cancel');
    inv.data.inviteTo = null;
    if (accept !== true) return inv.emit('invite_result', { ok: false, reason: 'declined' });
    if (socket.data.partner || inv.data.partner || inQueue(socket) || inQueue(inv)) {
      return inv.emit('invite_result', { ok: false, reason: 'busy' });
    }
    pair(inv, socket, true);
  });

  /* ----- report (kept on the server; blocks after several different reporters) ----- */
  socket.on('report', () => {
    const other = partnerOf(socket);
    if (!other) return;
    const set = reports.get(other.data.uid) || new Set();
    set.add(uid);
    reports.set(other.data.uid, set);
    detach(socket);
    socket.emit('reported');
    if (set.size >= REPORTS_TO_BAN) {
      reports.delete(other.data.uid);
      punish(other, { hours: 24, reason: 'Reported by several people' });
    }
  });

  socket.on('disconnect', reason => {
    removeFromQueue(socket);
    dropInvites(socket);
    if (!socket.data.handedOver) {
      const pid = socket.data.partner;
      const other = pid && sockets().get(pid);
      const dropped = ['transport close', 'ping timeout', 'transport error'].includes(reason);
      if (other && dropped) {
        // connection dropped (screen lock, network change): give them time to come back
        other.emit('partner_away');
        const timer = setTimeout(() => {
          pending.delete(uid);
          if (other.data.partner === socket.id) { other.data.partner = null; other.emit('partner_left', { removed: false }); }
        }, GRACE_MS);
        pending.set(uid, { oldId: socket.id, partnerId: pid, timer });
      } else {
        detach(socket, true, !!socket.data.removed);
      }
    }
    broadcastOnline();
  });
});

setInterval(tryMatch, 2000);
setInterval(() => store.purgeDaily(), 60 * 60 * 1000);

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ipHits) if (!v.some(t => now - t < 15 * 60 * 1000)) ipHits.delete(k);
  for (const [k, v] of offenses) if (now - v > DAY) offenses.delete(k);
}, 10 * 60 * 1000);

store.init().then(() => {
  server.listen(PORT, () => console.log(`EWU Strangers running on port ${PORT}`));
});
