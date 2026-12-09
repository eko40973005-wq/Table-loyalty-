'use strict';
const os = require('node:os'), path = require('node:path'), fs = require('node:fs'), assert = require('node:assert');
const dbf = path.join(os.tmpdir(), 'loyalty-test-' + Date.now() + '.db');
process.env.DB_FILE = dbf; process.env.ADMIN_KEY = 'adm'; process.env.MESSAGING = 'dry'; process.env.SEND_AFTER_HOUR = '';
delete process.env.ANTHROPIC_API_KEY;
const S = require('./store'), P = require('./providers'), { server } = require('./server');

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = 'http://localhost:' + server.address().port;
  const j = async (p, o = {}) => { const r = await fetch(base + p, { ...o, headers: { 'content-type': 'application/json', ...(o.headers || {}) }, body: o.body ? JSON.stringify(o.body) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
  let n = 0; const ok = (name, cond) => { assert(cond, name); n++; console.log('  pass  ' + name); };
  const md = (off) => { const d = new Date(S.addDaysISO(S.todayISO(), off) + 'T00:00:00Z'); return { month: d.getUTCMonth() + 1, day: d.getUTCDate() }; };

  let r = await j('/api/admin/restaurants', { method: 'POST', body: { name: "Mama Tayo's Kitchen" } });
  ok('admin key required', r.s === 401);
  r = await j('/api/admin/restaurants', { method: 'POST', headers: { 'x-admin-key': 'adm' }, body: { name: "Mama Tayo's Kitchen", area: 'Lekki, Lagos', reviewUrl: 'https://g.page/r/demo/review' } });
  ok('restaurant created with owner key', r.s === 200 && r.d.ownerKey && r.d.slug === 'mama-tayo-s-kitchen');
  const { slug, ownerKey } = r.d;

  r = await j('/api/r/' + slug); ok('public info has menu and no owner key', r.d.menu.length === 11 && !JSON.stringify(r.d).includes('owner'));
  r = await j(`/api/r/${slug}/signup`, { method: 'POST', body: { name: 'A', phone: '0803', month: 1, day: 1, consent: true } }); ok('rejects bad name/phone', r.s === 400);
  r = await j(`/api/r/${slug}/signup`, { method: 'POST', body: { name: 'Chidinma Okafor', phone: '0803 555 0142', email: 'c@x.com', ...md(7), consent: false } }); ok('rejects missing consent', r.s === 400 && /Tick/.test(r.d.error));
  r = await j(`/api/r/${slug}/signup`, { method: 'POST', body: { name: 'Chidinma Okafor', phone: '0803 555 0142', email: 'c@x.com', ...md(7), consent: true } });
  ok('signup works, reward window = birthday -7/+7', r.s === 200 && r.d.validTo === S.addDaysISO(S.todayISO(), 14));
  const g1 = r.d.guestId;
  r = await j(`/api/r/${slug}/signup`, { method: 'POST', body: { name: 'Tunde Bakare', phone: '+234 813 555 0199', ...md(40), consent: true } }); ok('second guest with +234 format', r.s === 200);
  r = await j(`/api/r/${slug}/signup`, { method: 'POST', body: { name: 'Chidinma O', phone: '08035550142', ...md(7), consent: true } }); ok('same phone updates, no duplicate', r.d.returning === true);

  await new Promise((x) => setTimeout(x, 300));              // signup triggers scheduler
  const sent = P.sentLog.map((m) => m.to + ' ' + m.text);
  ok('welcome sent to both guests', sent.filter((s) => /welcome/.test(s)).length === 2);
  ok('gift notice (7 days before) sent immediately for birthday in 7 days', sent.some((s) => s.startsWith('+2348035550142') && /gift waiting/.test(s)));
  ok('no gift notice yet for birthday in 40 days', !sent.some((s) => s.startsWith('+2348135550199') && /gift waiting/.test(s)));
  ok('numbers normalised to +234', P.sentLog.every((m) => /^\+234[789][01]\d{8}$/.test(m.to)));

  r = await j(`/api/r/${slug}/ask`, { method: 'POST', body: { question: 'Does the suya have groundnut?' } });
  ok('AI endpoint falls back without API key and warns about allergies', r.d.via === 'fallback' && /Suya/.test(r.d.answer) && /allergy/.test(r.d.answer));
  r = await j(`/api/r/${slug}/ask`, { method: 'POST', body: { question: 'anything not spicy under 6000' } }); ok('fallback filters by price and spice', /Moi Moi/.test(r.d.answer) && !/Jollof/.test(r.d.answer));

  r = await j(`/api/r/${slug}/review`, { method: 'POST', body: { stars: 5, guestId: g1 } }); ok('5 stars routed to Google', r.d.google && r.d.url.startsWith('https://'));
  r = await j(`/api/r/${slug}/review`, { method: 'POST', body: { stars: 2, note: 'Waited 40 minutes' } }); ok('2 stars stay private', !r.d.google && !r.d.url);

  r = await j(`/api/owner/${slug}/summary`); ok('owner summary needs key', r.s === 401);
  r = await j(`/api/owner/${slug}/summary`, { headers: { authorization: 'Bearer wrong' } }); ok('wrong key rejected', r.s === 401);
  r = await j(`/api/owner/${slug}/summary`, { headers: { authorization: 'Bearer ' + ownerKey } });
  ok('summary stats correct', r.d.stats.guests === 2 && r.d.stats.birthdaysIn14 === 1 && r.d.stats.reviews === 2 && r.d.stats.toGoogle === 1 && r.d.stats.avgRating === 3.5 && r.d.stats.messagesSent >= 3);
  ok('private feedback visible to owner', r.d.feedback[0].note === 'Waited 40 minutes');

  r = await j('/api/optout', { method: 'POST', body: { phone: '0803 555 0142' } }); ok('STOP opts guest out', r.d.updated === 1);
  const before = P.sentLog.length; S.db.prepare("UPDATE messages SET status='pending' WHERE kind='pre3'").run();
  S.db.prepare("UPDATE messages SET scheduled_for=? WHERE kind='pre3'").run(S.todayISO());
  const { runScheduler } = require('./server'); const out = await runScheduler();
  ok('opted-out guest gets nothing more', !P.sentLog.slice(before).some((m) => m.to === '+2348035550142'));

  r = await j(`/api/owner/${slug}/menu`, { method: 'POST', headers: { authorization: 'Bearer ' + ownerKey }, body: { menu: [{ cat: 'Mains', name: 'Pepper Soup', price: 4000, tags: 'spicy, fish' }] } });
  r = await j('/api/r/' + slug); ok('menu update applies', r.d.menu.length === 1 && r.d.menu[0].name === 'Pepper Soup');
  for (const p of ['/r/' + slug, '/owner/' + slug]) { const x = await fetch(base + p); ok('page served ' + p, x.status === 200 && (await x.text()).includes('<!DOCTYPE html>')); }
  ok('leap-day birthday handled', S.nextBirthday(2, 29, '2026-12-09') === '2027-02-28');

  console.log(`\n${n} checks passed`); server.close(); for (const e of ['', '-wal', '-shm']) fs.rmSync(dbf + e, { force: true }); process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
