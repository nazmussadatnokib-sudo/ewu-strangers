/*
 * Keeps blocks and friendships.
 * Without DATABASE_URL everything lives in memory (lost when the server restarts).
 * With DATABASE_URL (a free Neon/Postgres database) it is saved permanently.
 */
const bans = new Map();     // uid -> { until, reason }
const friends = new Map();  // uid -> Set(uid)
const daily = new Map();   // scrambled device id -> time first seen (kept for 24 hours only)
const DAY = 24 * 60 * 60 * 1000;
let pool = null;

function link(a, b) {
  if (!friends.has(a)) friends.set(a, new Set());
  if (!friends.has(b)) friends.set(b, new Set());
  friends.get(a).add(b);
  friends.get(b).add(a);
}

async function run(sql, params, retry = true) {
  if (!pool) return;
  try { await pool.query(sql, params); }
  catch (e) {
    console.error('DB error:', e.message);
    if (retry) setTimeout(() => run(sql, params, false), 1500); // database may have been asleep
  }
}

async function init() {
  if (!process.env.DATABASE_URL) {
    console.log('No DATABASE_URL: friends and blocks are kept in memory only.');
    return;
  }
  try {
    const { Pool } = require('pg');
    const p = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
    p.on('error', e => console.error('DB pool error:', e.message));
    await p.query('CREATE TABLE IF NOT EXISTS bans (uid text PRIMARY KEY, until bigint NOT NULL, reason text)');
    await p.query('CREATE TABLE IF NOT EXISTS friends (a text NOT NULL, b text NOT NULL, PRIMARY KEY (a, b))');
    await p.query('CREATE TABLE IF NOT EXISTS daily_users (uid text PRIMARY KEY, seen bigint NOT NULL)');
    const b = await p.query('SELECT uid, until, reason FROM bans WHERE until > $1', [Date.now()]);
    b.rows.forEach(r => bans.set(r.uid, { until: Number(r.until), reason: r.reason }));
    const f = await p.query('SELECT a, b FROM friends');
    f.rows.forEach(r => link(r.a, r.b));
    const d = await p.query('SELECT uid, seen FROM daily_users WHERE seen > $1', [Date.now() - DAY]);
    d.rows.forEach(r => daily.set(r.uid, Number(r.seen)));
    pool = p;
    console.log(`Database connected: ${b.rowCount} active blocks, ${f.rowCount} friend links.`);
  } catch (e) {
    console.error('Database connection failed, using memory only:', e.message);
  }
}

const persistent = () => !!pool;

function getBan(uid) {
  const b = bans.get(uid);
  if (!b) return null;
  if (b.until <= Date.now()) { bans.delete(uid); return null; }
  return b;
}
function setBan(uid, until, reason) {
  bans.set(uid, { until, reason });
  run('INSERT INTO bans (uid, until, reason) VALUES ($1, $2, $3) ON CONFLICT (uid) DO UPDATE SET until = EXCLUDED.until, reason = EXCLUDED.reason', [uid, until, reason]);
}

const friendsOf = uid => friends.get(uid) || new Set();
const areFriends = (a, b) => friendsOf(a).has(b);
function addFriends(a, b) {
  link(a, b);
  run('INSERT INTO friends (a, b) VALUES ($1, $2), ($2, $1) ON CONFLICT DO NOTHING', [a, b]);
}
function removeFriends(a, b) {
  friends.get(a)?.delete(b);
  friends.get(b)?.delete(a);
  run('DELETE FROM friends WHERE (a = $1 AND b = $2) OR (a = $2 AND b = $1)', [a, b]);
}

/* ----- daily users: one scrambled id per device, deleted automatically after 24 hours ----- */
function touchUser(uid) {
  const now = Date.now(), t = daily.get(uid);
  if (t && now - t < DAY) return;
  daily.set(uid, now);
  run('INSERT INTO daily_users (uid, seen) VALUES ($1, $2) ON CONFLICT (uid) DO UPDATE SET seen = EXCLUDED.seen', [uid, now]);
}
function purgeDaily() {
  const cutoff = Date.now() - DAY;
  for (const [k, v] of daily) if (v < cutoff) daily.delete(k);
  run('DELETE FROM daily_users WHERE seen < $1', [cutoff]);
}
function dailyCount() { purgeDaily(); return daily.size; }
function clearDaily() { daily.clear(); run('DELETE FROM daily_users', []); }

module.exports = { touchUser, dailyCount, clearDaily, purgeDaily, init, persistent, getBan, setBan, friendsOf, areFriends, addFriends, removeFriends };
