'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const dbFile = process.env.DB_FILE || './data.db';
try { require('node:fs').mkdirSync(require('node:path').dirname(dbFile), { recursive: true }); } catch {}
const db = new DatabaseSync(dbFile);
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS restaurants(
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, area TEXT DEFAULT '',
  reward TEXT NOT NULL, review_url TEXT DEFAULT '', channel TEXT DEFAULT 'whatsapp',
  owner_key_hash TEXT NOT NULL, menu_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS guests(
  id INTEGER PRIMARY KEY, restaurant_id INTEGER NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
  email TEXT DEFAULT '', bmonth INTEGER NOT NULL, bday INTEGER NOT NULL, consent_at TEXT NOT NULL,
  opted_out INTEGER DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(restaurant_id, phone));
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, guest_id INTEGER NOT NULL, kind TEXT NOT NULL, dedupe TEXT UNIQUE NOT NULL,
  scheduled_for TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', body TEXT NOT NULL,
  sent_at TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS reviews(
  id INTEGER PRIMARY KEY, restaurant_id INTEGER NOT NULL, guest_id INTEGER, stars INTEGER NOT NULL,
  google INTEGER DEFAULT 0, note TEXT DEFAULT '', created_at TEXT NOT NULL);
`);

const DEFAULT_MENU = [
  { cat: 'Starters', name: 'Peppered Gizzard', desc: 'Slow-cooked gizzard in pepper sauce', price: 3500, tags: 'spicy' },
  { cat: 'Starters', name: 'Beef Suya Skewers', desc: 'Grilled with yaji spice, onions and tomato', price: 4500, tags: 'spicy, groundnut' },
  { cat: 'Starters', name: 'Moi Moi', desc: 'Steamed bean pudding with egg and fish', price: 2000, tags: 'egg, fish' },
  { cat: 'Mains', name: 'Party Jollof Rice & Chicken', desc: 'Smoky jollof, grilled chicken, dodo', price: 6500, tags: 'spicy' },
  { cat: 'Mains', name: 'Egusi Soup & Pounded Yam', desc: 'Melon seed soup with assorted meat and stockfish', price: 7500, tags: 'fish' },
  { cat: 'Mains', name: 'Efo Riro & Fish', desc: 'Spinach stew with smoked fish, served with eba', price: 7000, tags: 'fish, spicy' },
  { cat: 'Mains', name: 'Ofada Rice & Ayamase', desc: 'Local rice with green pepper stew', price: 7800, tags: 'spicy' },
  { cat: 'Mains', name: 'Vegetable Fried Rice', desc: 'Fried rice with peppers, carrots and green beans', price: 5500, tags: 'veg' },
  { cat: 'Sides', name: 'Fried Plantain (Dodo)', desc: 'Ripe plantain, fried golden', price: 1500, tags: 'veg' },
  { cat: 'Drinks', name: 'Zobo', desc: 'Chilled hibiscus drink with ginger', price: 1800, tags: 'veg' },
  { cat: 'Drinks', name: 'Chapman', desc: 'Fruity non-alcoholic cocktail', price: 3000, tags: 'veg' }
];

/* ---------- dates (Lagos is UTC+1, no daylight saving) ---------- */
function lagosNow() { return new Date(Date.now() + 3600000); }
function todayISO(now) { return (now || lagosNow()).toISOString().slice(0, 10); }
function addDaysISO(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000); }
function validMD(m, d) { if (!(m >= 1 && m <= 12 && d >= 1)) return false; return d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; }
function nextBirthday(m, d, from) {
  const t = from || todayISO(); let y = +t.slice(0, 4);
  const mk = (yy) => { let dd = d; if (m === 2 && d === 29 && !(yy % 4 === 0 && (yy % 100 !== 0 || yy % 400 === 0))) dd = 28; return `${yy}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; };
  let b = mk(y); if (b < t) b = mk(y + 1); return b;
}
function fmtShort(iso) { return new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); }

/* ---------- phone ---------- */
function normPhone(raw) {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (/^0[789][01]\d{8}$/.test(p)) p = '+234' + p.slice(1);
  else if (/^234[789][01]\d{8}$/.test(p)) p = '+' + p;
  return /^\+234[789][01]\d{8}$/.test(p) ? p : null;
}

/* ---------- restaurants ---------- */
const hash = (k) => crypto.createHash('sha256').update(k).digest('hex');
function slugify(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'restaurant'; }
function createRestaurant(o) {
  let slug = slugify(o.slug || o.name), n = 1;
  while (db.prepare('SELECT 1 FROM restaurants WHERE slug=?').get(slug)) slug = slugify(o.slug || o.name) + '-' + (++n);
  const key = crypto.randomBytes(18).toString('hex');
  db.prepare(`INSERT INTO restaurants(slug,name,area,reward,review_url,channel,owner_key_hash,menu_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(slug, String(o.name).slice(0, 80), String(o.area || '').slice(0, 80), String(o.reward || 'Free small chops platter').slice(0, 80),
      String(o.reviewUrl || ''), o.channel === 'sms' ? 'sms' : 'whatsapp', hash(key), JSON.stringify(o.menu && o.menu.length ? o.menu : DEFAULT_MENU), new Date().toISOString());
  return { slug, ownerKey: key };
}
function getRestaurant(slug) { return db.prepare('SELECT * FROM restaurants WHERE slug=?').get(slug); }
function checkOwner(r, key) {
  if (!r || !key) return false;
  const a = Buffer.from(hash(key)), b = Buffer.from(r.owner_key_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function publicInfo(r) {
  return { slug: r.slug, name: r.name, area: r.area, reward: r.reward, reviewUrl: /^https:\/\//.test(r.review_url) ? r.review_url : '', menu: JSON.parse(r.menu_json) };
}
function cleanMenu(menu) {
  if (!Array.isArray(menu) || menu.length > 150) return null;
  return menu.map((m) => ({ cat: String(m.cat || 'Mains').slice(0, 30), name: String(m.name || '').slice(0, 80), desc: String(m.desc || '').slice(0, 160), price: Math.max(0, Math.round(Number(m.price) || 0)), tags: String(m.tags || '').slice(0, 80) })).filter((m) => m.name);
}

/* ---------- messages ---------- */
function first(n) { return String(n).split(' ')[0]; }
function bodyFor(kind, g, r, b) {
  const f = first(g.name), exp = fmtShort(addDaysISO(b, 7)), rw = r.reward.toLowerCase();
  if (kind === 'welcome') return `Hi ${f}, welcome to ${r.name}! Your birthday gift (${rw}) is saved. We will remind you a week before. Reply STOP to opt out.`;
  if (kind === 'pre7') return `Hi ${f}, your birthday is coming up! ${r.name} has a gift waiting for you: ${rw}. Show this message to your server any time until ${exp}. Reply STOP to opt out.`;
  if (kind === 'pre3') return `${f}, we still owe you that ${rw}. Your reward is available until ${exp}. Reply STOP to opt out.`;
  return `Hi ${f}, your reward is still active until ${exp}. Bring a friend and you both get 10% off your bill at ${r.name}. Reply STOP to opt out.`;
}
function planGuest(g, r) {
  const t = todayISO(), b = nextBirthday(g.bmonth, g.bday, t), yr = b.slice(0, 4);
  const ins = db.prepare('INSERT OR IGNORE INTO messages(guest_id,kind,dedupe,scheduled_for,body) VALUES(?,?,?,?,?)');
  let sent = 0;
  const add = (kind, when) => { const x = ins.run(g.id, kind, `${g.id}:${kind}:${yr}`, when, bodyFor(kind, g, r, b)); sent += Number(x.changes); };
  const welcomeKey = `${g.id}:welcome:once`;
  if (!db.prepare('SELECT 1 FROM messages WHERE dedupe=?').get(welcomeKey) && g.created_at.slice(0, 10) === t) {
    ins.run(g.id, 'welcome', welcomeKey, t, bodyFor('welcome', g, r, b));
  }
  let d7 = addDaysISO(b, -7); if (d7 < t) d7 = t;      // late sign-up: send the gift notice now
  if (daysBetween(t, b) > 3 || d7 === addDaysISO(b, -7)) add('pre7', d7);
  const d3 = addDaysISO(b, -3); if (d3 >= t) add('pre3', d3);
  add('post3', addDaysISO(b, 3));
  return sent;
}
function planAll() {
  let n = 0;
  for (const g of db.prepare('SELECT * FROM guests WHERE opted_out=0').all()) {
    const r = db.prepare('SELECT * FROM restaurants WHERE id=?').get(g.restaurant_id);
    if (r) n += planGuest(g, r);
  }
  return n;
}

/* ---------- guests, reviews ---------- */
function addGuest(r, o) {
  const phone = normPhone(o.phone);
  if (String(o.name || '').trim().length < 2) throw httpErr(400, 'Enter your name.');
  if (!phone) throw httpErr(400, 'Enter a Nigerian number, for example 0803 123 4567.');
  if (o.email && !/^\S+@\S+\.\S+$/.test(o.email)) throw httpErr(400, 'Enter a valid email.');
  const m = +o.month, d = +o.day;
  if (!validMD(m, d)) throw httpErr(400, 'Enter a valid birthday.');
  if (!o.consent) throw httpErr(400, 'Tick the box so we can send your reward.');
  const now = new Date().toISOString();
  const ex = db.prepare('SELECT * FROM guests WHERE restaurant_id=? AND phone=?').get(r.id, phone);
  let g;
  if (ex) {
    db.prepare('UPDATE guests SET name=?,email=?,bmonth=?,bday=?,opted_out=0 WHERE id=?').run(String(o.name).trim().slice(0, 80), String(o.email || '').slice(0, 120), m, d, ex.id);
    g = db.prepare('SELECT * FROM guests WHERE id=?').get(ex.id);
  } else {
    const res = db.prepare('INSERT INTO guests(restaurant_id,name,phone,email,bmonth,bday,consent_at,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(r.id, String(o.name).trim().slice(0, 80), phone, String(o.email || '').slice(0, 120), m, d, now, now);
    g = db.prepare('SELECT * FROM guests WHERE id=?').get(res.lastInsertRowid);
  }
  planGuest(g, r);
  const b = nextBirthday(m, d);
  return { guestId: g.id, reward: r.reward, validFrom: addDaysISO(b, -7), validTo: addDaysISO(b, 7), returning: !!ex };
}
function addReview(r, o) {
  const stars = Math.round(+o.stars);
  if (!(stars >= 1 && stars <= 5)) throw httpErr(400, 'Pick 1 to 5 stars.');
  const google = stars >= 4 && /^https:\/\//.test(r.review_url) ? 1 : 0;
  db.prepare('INSERT INTO reviews(restaurant_id,guest_id,stars,google,note,created_at) VALUES(?,?,?,?,?,?)')
    .run(r.id, o.guestId ? +o.guestId : null, stars, google, String(o.note || '').slice(0, 500), new Date().toISOString());
  return { google: !!google, url: google ? r.review_url : '' };
}
function optOut(phoneRaw) {
  const p = normPhone(phoneRaw); if (!p) return 0;
  const x = db.prepare('UPDATE guests SET opted_out=1 WHERE phone=?').run(p);
  db.prepare("UPDATE messages SET status='skipped', error='opted out' WHERE status='pending' AND guest_id IN (SELECT id FROM guests WHERE phone=?)").run(p);
  return Number(x.changes);
}
function summary(r) {
  const t = todayISO();
  const guests = db.prepare('SELECT * FROM guests WHERE restaurant_id=? ORDER BY id DESC').all(r.id).map((g) => {
    const b = nextBirthday(g.bmonth, g.bday, t);
    const nx = db.prepare("SELECT kind,scheduled_for FROM messages WHERE guest_id=? AND status='pending' ORDER BY scheduled_for LIMIT 1").get(g.id);
    return { id: g.id, name: g.name, phone: g.phone, birthday: b, daysToGo: daysBetween(t, b), optedOut: !!g.opted_out, next: nx || null, joined: g.created_at };
  });
  const rv = db.prepare('SELECT stars,google FROM reviews WHERE restaurant_id=?').all(r.id);
  const feedback = db.prepare("SELECT stars,note,created_at FROM reviews WHERE restaurant_id=? AND google=0 AND note<>'' ORDER BY id DESC LIMIT 10").all(r.id);
  const messages = db.prepare(`SELECT m.id,m.kind,m.scheduled_for,m.status,m.sent_at,m.error,m.body,g.name FROM messages m JOIN guests g ON g.id=m.guest_id WHERE g.restaurant_id=? ORDER BY m.id DESC LIMIT 60`).all(r.id);
  return {
    restaurant: publicInfo(r),
    stats: { guests: guests.length, birthdaysIn14: guests.filter((g) => g.daysToGo <= 14).length, reviews: rv.length, toGoogle: rv.filter((x) => x.google).length, avgRating: rv.length ? +(rv.reduce((a, x) => a + x.stars, 0) / rv.length).toFixed(1) : null, messagesSent: messages.filter((m) => m.status === 'sent').length },
    guests, messages, feedback
  };
}
function updateSettings(r, o) {
  const name = String(o.name || r.name).slice(0, 80), area = String(o.area ?? r.area).slice(0, 80), reward = String(o.reward || r.reward).slice(0, 80);
  const url = String(o.reviewUrl ?? r.review_url), channel = o.channel === 'sms' ? 'sms' : 'whatsapp';
  db.prepare('UPDATE restaurants SET name=?,area=?,reward=?,review_url=?,channel=? WHERE id=?').run(name, area, reward, url, channel, r.id);
}
function updateMenu(r, menu) { const m = cleanMenu(menu); if (!m || !m.length) throw httpErr(400, 'Menu must have at least one item.'); db.prepare('UPDATE restaurants SET menu_json=? WHERE id=?').run(JSON.stringify(m), r.id); }
function httpErr(code, msg) { const e = new Error(msg); e.status = code; return e; }

module.exports = { db, DEFAULT_MENU, todayISO, addDaysISO, daysBetween, nextBirthday, fmtShort, normPhone, createRestaurant, getRestaurant, checkOwner, publicInfo, planAll, planGuest, addGuest, addReview, optOut, summary, updateSettings, updateMenu, httpErr, lagosNow };
