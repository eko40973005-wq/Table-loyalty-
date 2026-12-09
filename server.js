'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const S = require('./store');
const P = require('./providers');

const PORT = +(process.env.PORT || 3000);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const PUB = path.join(__dirname, 'public');

/* ---------- helpers ---------- */
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 40000) { no(S.httpErr(413, 'Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { no(S.httpErr(400, 'Bad JSON')); } });
  });
}
const hits = new Map();
function limited(req, bucket, max, windowMs = 60000) {
  const k = bucket + ':' + (req.headers['x-forwarded-for'] || req.socket.remoteAddress);
  const now = Date.now(); const a = (hits.get(k) || []).filter((t) => now - t < windowMs);
  a.push(now); hits.set(k, a); return a.length > max;
}
setInterval(() => hits.clear(), 600000).unref();
function bearer(req) { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : ''; }
function ownerOf(req, slug) {
  const r = S.getRestaurant(slug);
  if (!r || !S.checkOwner(r, bearer(req))) throw S.httpErr(401, 'Wrong owner key.');
  return r;
}

/* ---------- scheduler ---------- */
let running = false;
async function runScheduler() {
  if (running) return { planned: 0, sent: 0, failed: 0, skipped: 0 };
  running = true;
  const out = { planned: 0, sent: 0, failed: 0, skipped: 0 };
  try {
    out.planned = S.planAll();
    const t = S.todayISO();
    const hourGate = process.env.SEND_AFTER_HOUR === '' ? null : +(process.env.SEND_AFTER_HOUR ?? 9);
    const due = S.db.prepare("SELECT m.*, g.phone, g.name AS gname, g.opted_out, g.restaurant_id, g.bmonth, g.bday FROM messages m JOIN guests g ON g.id=m.guest_id WHERE m.status='pending' AND m.scheduled_for<=?").all(t);
    for (const m of due) {
      const upd = (st, err) => S.db.prepare('UPDATE messages SET status=?,sent_at=?,error=? WHERE id=?').run(st, st === 'sent' ? new Date().toISOString() : null, err || null, m.id);
      if (m.opted_out) { upd('skipped', 'opted out'); out.skipped++; continue; }
      if (m.kind !== 'welcome' && S.daysBetween(m.scheduled_for, t) > 2) { upd('skipped', 'missed window'); out.skipped++; continue; }
      if (hourGate !== null && m.scheduled_for === t && S.lagosNow().getUTCHours() < hourGate && m.kind !== 'welcome') continue;
      const r = S.db.prepare('SELECT * FROM restaurants WHERE id=?').get(m.restaurant_id);
      const b = S.nextBirthday(m.bmonth, m.bday, t);
      try {
        await P.sendMessage({ to: m.phone, text: m.body, channel: r.channel, params: [m.gname.split(' ')[0], r.reward, S.fmtShort(S.addDaysISO(b, 7))] });
        upd('sent'); out.sent++;
      } catch (e) { upd('pending', String(e.message).slice(0, 200)); out.failed++; }
    }
  } finally { running = false; }
  return out;
}

/* ---------- routes ---------- */
async function route(req, res) {
  const url = new URL(req.url, 'http://x'); const p = url.pathname; const m = req.method;
  let a;
  if (m === 'GET' && p === '/') return send(res, 200, 'Table Loyalty backend is running.', 'text/plain');
  if (m === 'GET' && p === '/health') return send(res, 200, { ok: true });
  if (m === 'GET' && (a = p.match(/^\/r\/([a-z0-9-]+)$/))) return send(res, 200, fs.readFileSync(path.join(PUB, 'guest.html'), 'utf8'), 'text/html');
  if (m === 'GET' && (a = p.match(/^\/owner\/([a-z0-9-]+)$/))) return send(res, 200, fs.readFileSync(path.join(PUB, 'owner.html'), 'utf8'), 'text/html');

  if (m === 'GET' && (a = p.match(/^\/api\/r\/([a-z0-9-]+)$/))) {
    const r = S.getRestaurant(a[1]); if (!r) throw S.httpErr(404, 'Restaurant not found');
    return send(res, 200, S.publicInfo(r));
  }
  if (m === 'POST' && (a = p.match(/^\/api\/r\/([a-z0-9-]+)\/signup$/))) {
    if (limited(req, 'signup', 10)) throw S.httpErr(429, 'Too many tries. Wait a minute.');
    const r = S.getRestaurant(a[1]); if (!r) throw S.httpErr(404, 'Restaurant not found');
    const out = S.addGuest(r, await readBody(req));
    runScheduler().catch((e) => console.error(e));           // welcome message goes out right away
    return send(res, 200, out);
  }
  if (m === 'POST' && (a = p.match(/^\/api\/r\/([a-z0-9-]+)\/ask$/))) {
    if (limited(req, 'ask', 20)) throw S.httpErr(429, 'Slow down a little.');
    const r = S.getRestaurant(a[1]); if (!r) throw S.httpErr(404, 'Restaurant not found');
    const q = String((await readBody(req)).question || '').trim().slice(0, 300);
    if (!q) throw S.httpErr(400, 'Ask a question.');
    return send(res, 200, await P.askMenu(r, JSON.parse(r.menu_json), q));
  }
  if (m === 'POST' && (a = p.match(/^\/api\/r\/([a-z0-9-]+)\/review$/))) {
    if (limited(req, 'review', 10)) throw S.httpErr(429, 'Too many tries.');
    const r = S.getRestaurant(a[1]); if (!r) throw S.httpErr(404, 'Restaurant not found');
    return send(res, 200, S.addReview(r, await readBody(req)));
  }
  if (m === 'POST' && p === '/api/optout') { if (limited(req, 'optout', 10)) throw S.httpErr(429, 'Too many tries.'); return send(res, 200, { updated: S.optOut((await readBody(req)).phone) }); }

  if (m === 'GET' && (a = p.match(/^\/api\/owner\/([a-z0-9-]+)\/summary$/))) return send(res, 200, S.summary(ownerOf(req, a[1])));
  if (m === 'POST' && (a = p.match(/^\/api\/owner\/([a-z0-9-]+)\/menu$/))) { const r = ownerOf(req, a[1]); S.updateMenu(r, (await readBody(req)).menu); return send(res, 200, { ok: true }); }
  if (m === 'POST' && (a = p.match(/^\/api\/owner\/([a-z0-9-]+)\/settings$/))) { const r = ownerOf(req, a[1]); S.updateSettings(r, await readBody(req)); return send(res, 200, { ok: true }); }
  if (m === 'POST' && (a = p.match(/^\/api\/owner\/([a-z0-9-]+)\/run$/))) { ownerOf(req, a[1]); return send(res, 200, await runScheduler()); }

  if (m === 'POST' && p === '/api/admin/restaurants') {
    if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) throw S.httpErr(401, 'Wrong admin key.');
    const o = await readBody(req); if (!o.name) throw S.httpErr(400, 'name is required');
    const c = S.createRestaurant(o); const base = process.env.BASE_URL || `http://localhost:${PORT}`;
    return send(res, 200, { ...c, guestUrl: `${base}/r/${c.slug}`, ownerUrl: `${base}/owner/${c.slug}` });
  }
  throw S.httpErr(404, 'Not found');
}
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => { if (!e.status) console.error(e); send(res, e.status || 500, { error: e.status ? e.message : 'Server error' }); });
});
if (require.main === module) {
  // One-time setup: if BOOTSTRAP_RESTAURANT="Name|Area" is set and no restaurant exists yet, create it and print its links and owner key.
  if (process.env.BOOTSTRAP_RESTAURANT && !S.db.prepare('SELECT 1 FROM restaurants LIMIT 1').get()) {
    const [bn, ba] = process.env.BOOTSTRAP_RESTAURANT.split('|');
    const c = S.createRestaurant({ name: bn, area: ba || '' });
    const base = process.env.BASE_URL || `http://localhost:${PORT}`;
    console.log(`FIRST RESTAURANT CREATED\n  guest: ${base}/r/${c.slug}\n  owner: ${base}/owner/${c.slug}\n  ownerKey: ${c.ownerKey}`);
  }
  server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}  (messaging: ${process.env.MESSAGING || 'dry'}, AI: ${process.env.ANTHROPIC_API_KEY ? 'on' : 'fallback'})`));
  setTimeout(() => runScheduler().catch(console.error), 3000).unref();
  setInterval(() => runScheduler().catch(console.error), 15 * 60 * 1000).unref();
}
module.exports = { server, runScheduler };
