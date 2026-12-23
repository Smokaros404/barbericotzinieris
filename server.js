'use strict';
// Balkan Cuts booking server. No dependencies: run with `node server.js`.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

// Optional .env file next to server.js (KEY=value per line). Real environment variables win.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) {}

const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TZ = process.env.SHOP_TZ || 'Europe/Athens';
const EMAIL = (process.env.BARBER_EMAIL || '').trim().toLowerCase();
const PASS = process.env.BARBER_PASSWORD || '';
const PROD = process.env.NODE_ENV === 'production';
const PROXY = process.env.TRUST_PROXY === '1';
// SMS reminders through the shop's own Android phone, with the SMSGate app (sms-gate.app).
const GATE_USER = process.env.SMSGATE_USER || '', GATE_PASS = process.env.SMSGATE_PASSWORD || '';
const GATE_URL = (process.env.SMSGATE_URL || 'https://api.sms-gate.app/3rdparty/v1').replace(/\/+$/, '');
const GATE_ON = !!(GATE_USER && GATE_PASS);
// Or through Twilio, a paid service (used only if the phone is not set up). Leave the TWILIO_* variables empty to switch reminders off.
const SID = process.env.TWILIO_ACCOUNT_SID || '', TOKEN = process.env.TWILIO_AUTH_TOKEN || '', FROM = process.env.TWILIO_FROM || '';
const DRY = process.env.SMS_DRY_RUN === '1';
const CC = (process.env.DEFAULT_COUNTRY_CODE || '30').replace(/\D/g, '');
const SHOP = process.env.SHOP_NAME || 'Balkan Cuts';
const SMS_ON = DRY || GATE_ON || !!(SID && TOKEN && FROM);
const SMS_VIA = DRY ? 'dry' : GATE_ON ? 'phone' : SMS_ON ? 'twilio' : 'off';
if (!EMAIL || PASS.length < 10) {
  console.error('Set BARBER_EMAIL and BARBER_PASSWORD (at least 10 characters) before starting.');
  process.exit(1);
}

fs.mkdirSync(DIR, { recursive: true });
const FILE = path.join(DIR, 'bookings.json');
let DB = [];
try { DB = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
// Blocked time set by the barber: { date, all: true } or { date, times: [...] }
const BFILE = path.join(DIR, 'blocks.json');
let BLK = [];
try { BLK = JSON.parse(fs.readFileSync(BFILE, 'utf8')); } catch (e) {}
// What a client can book. The barber sets the prices (euros) in the dashboard; null = no price shown.
const SERVICES = ['cut', 'beard', 'both'];
const PFILE = path.join(DIR, 'prices.json');
let PRICES = { cut: null, beard: null, both: null };
try { PRICES = { ...PRICES, ...JSON.parse(fs.readFileSync(PFILE, 'utf8')) }; } catch (e) {}
// Optional cloud storage: Upstash Redis (free tier, no card). Use it on hosts without a
// persistent disk (Render free plan), so bookings survive restarts and redeploys.
const KV_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const KV_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KV_ON = !!(KV_URL && KV_TOKEN);
const KV_PREFIX = process.env.KV_PREFIX || 'bc:';
async function kv(cmd) {
  const r = await fetch(KV_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(10000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error('Upstash ' + r.status + ' ' + (j.error || ''));
  return j.result;
}
// Writes go out one at a time per key; if several saves happen during a write, only the latest is sent.
const pending = {}, busyKey = {};
async function push(name, getValue) {
  if (!KV_ON) return;
  if (busyKey[name]) { pending[name] = true; return; }
  busyKey[name] = true;
  try {
    do {
      pending[name] = false;
      for (let i = 0; ; i++) {
        try { await kv(['SET', KV_PREFIX + name, JSON.stringify(getValue())]); break; }
        catch (e) { console.error('Saving ' + name + ' to Upstash failed:', e.message); if (i >= 4) break; await new Promise(r => setTimeout(r, 1000 * 2 ** i)); }
      }
    } while (pending[name]);
  } finally { busyKey[name] = false; }
}
const writeFile = (f, v) => { try { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); } catch (e) { if (!KV_ON) throw e; } };
const saveBlk = () => { writeFile(BFILE, BLK); push('blocks', () => BLK); };
const savePrices = () => { writeFile(PFILE, PRICES); push('prices', () => PRICES); };
const save = () => { writeFile(FILE, DB); push('bookings', () => DB); };
async function loadCloud() {
  if (!KV_ON) return;
  // If this fails we stop instead of starting empty, so we never overwrite saved bookings.
  const [b, k, p] = await Promise.all(['bookings', 'blocks', 'prices'].map(n => kv(['GET', KV_PREFIX + n])));
  if (b) DB = JSON.parse(b); else if (DB.length) save();
  if (k) BLK = JSON.parse(k); else if (BLK.length) saveBlk();
  if (p) PRICES = { ...PRICES, ...JSON.parse(p) }; else if (SERVICES.some(s => PRICES[s] !== null)) savePrices();
}
// Personal data is kept only as long as needed: drop bookings more than 60 days old.
function prune() {
  const cut = new Date(Date.parse(today() + 'T00:00:00Z') - 60 * 864e5).toISOString().slice(0, 10);
  const n = DB.length; DB = DB.filter(b => b.date >= cut);
  if (DB.length !== n) save();
}

const OPEN = [];
for (let h = 9; h <= 19; h++) { OPEN.push(h + ':00'); if (h < 19) OPEN.push(h + ':30'); }

const sha = s => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const nowMin = () => { const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).split(':'); return +h * 60 + +m; };
// Times that cannot be booked on a date: existing bookings plus anything the barber blocked.
const takenOn = d => {
  const t = DB.filter(b => b.date === d).map(b => b.time), k = BLK.find(x => x.date === d);
  return k ? [...new Set([...t, ...(k.all ? OPEN : k.times)])] : t;
};
// A client is identified by mobile number (last 10 digits, so +30 and local formats match).
const key10 = s => String(s).replace(/\D/g, '').slice(-10);
const upcoming = b => { const [h, m] = b.time.split(':').map(Number); return b.date > today() || (b.date === today() && h * 60 + m > nowMin()); };

// Sessions and rate limits live in memory.
const SESS = new Map(), HITS = new Map();
const tooMany = (k, max, ms) => {
  const t = Date.now(); let h = HITS.get(k);
  if (!h || h.r < t) { h = { n: 0, r: t + ms }; HITS.set(k, h); }
  return ++h.n > max;
};
setInterval(() => {
  const t = Date.now();
  for (const [k, h] of HITS) if (h.r < t) HITS.delete(k);
  for (const [k, e] of SESS) if (e < t) SESS.delete(k);
}, 60000).unref();

const ip = req => (PROXY && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
const cookie = (req, n) => ((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).find(p => p[0] === n) || [])[1];
const authed = req => (SESS.get(cookie(req, 'sid')) || 0) > Date.now();
const send = (res, code, obj, h = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h });
  res.end(JSON.stringify(obj));
};
const readBody = req => new Promise((ok, no) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 10000) { no(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { no(e); } });
});

// Real calendar date in YYYY-MM-DD form (rejects things like 2026-02-31).
const realDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T12:00:00Z')) && new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) === d;

function validDate(d) {
  if (!realDate(d)) return 'Invalid date.';
  if (d < today()) return 'That date has passed.';
  if (new Date(d + 'T12:00:00Z').getUTCDay() === 0) return 'We are closed on Sundays.';
  if (Date.parse(d + 'T00:00:00Z') - Date.parse(today() + 'T00:00:00Z') > 200 * 864e5) return 'That date is too far ahead.';
  return '';
}

async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  if (req.method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json'))
    return send(res, 415, { error: 'Unsupported request.' });

  // Called every few minutes by a free scheduler (e.g. cron-job.org): keeps a free host awake
  // and sends any reminders that are due. Safe to call often: each reminder is sent only once.
  if (route === 'GET /api/tick') {
    remind().catch(e => console.error('Reminder run failed:', e.message));
    return send(res, 200, { ok: true, sms: SMS_ON, storage: KV_ON ? 'upstash' : 'file' });
  }

  if (route === 'GET /api/slots') {
    const d = url.searchParams.get('date') || '';
    const bad = validDate(d);
    return bad ? send(res, 400, { error: bad }) : send(res, 200, { taken: takenOn(d) });
  }

  if (route === 'GET /api/mine') {
    if (tooMany('mine' + ip(req), 120, 3600e3)) return send(res, 429, { error: 'Too many requests.' });
    const t = url.searchParams.get('token') || '';
    const b = t.length === 32 ? DB.find(x => x.token === t && upcoming(x)) : null;
    return send(res, 200, b ? { active: true, booking: { fn: b.fn, ln: b.ln, date: b.date, time: b.time, service: b.service, price: b.price } } : { active: false });
  }

  if (route === 'POST /api/bookings') {
    if (tooMany('book' + ip(req), 20, 3600e3)) return send(res, 429, { error: 'Too many bookings. Try again later.' });
    const b = await readBody(req);
    const fn = String(b.fn || '').trim(), ln = String(b.ln || '').trim(), ph = String(b.ph || '').trim();
    const date = String(b.date || ''), time = String(b.time || '');
    if (!fn || fn.length > 60 || !ln || ln.length > 60) return send(res, 400, { error: 'Enter your name and surname.' });
    if (!/^[+\d][\d\s()-]{7,24}$/.test(ph) || ph.replace(/\D/g, '').length < 8) return send(res, 400, { error: 'Enter a valid mobile number.' });
    const bad = validDate(date);
    if (bad) return send(res, 400, { error: bad });
    const service = String(b.service || '');
    if (!SERVICES.includes(service)) return send(res, 400, { error: 'Choose what you would like to book.' });
    if (!OPEN.includes(time)) return send(res, 400, { error: 'Invalid time.' });
    const [h, m] = time.split(':').map(Number);
    if (date === today() && h * 60 + m <= nowMin()) return send(res, 400, { error: 'That time has passed.' });
    if (DB.some(x => upcoming(x) && key10(x.ph) === key10(ph)))
      return send(res, 403, { error: 'This number already has an upcoming booking. You can book again once it is done, or if the barbershop cancels it.', code: 'already_booked' });
    if (takenOn(date).includes(time)) return send(res, 409, { error: 'That time was just taken.', taken: takenOn(date) });
    const token = crypto.randomBytes(16).toString('hex');
    // The price is kept with the booking, so later price changes do not affect it.
    const price = PRICES[service];
    const bk = { id: crypto.randomUUID(), token, fn, ln, ph, date, time, service, price, at: Date.now() };
    if (minsUntil(bk) <= 60) bk.reminded = 'skipped'; // booked less than an hour ahead: no reminder
    DB.push(bk);
    save();
    return send(res, 201, { ok: true, token, price });
  }

  if (route === 'GET /api/prices') return send(res, 200, { prices: PRICES });

  if (route === 'PUT /api/prices') {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    const b = await readBody(req), next = {};
    for (const s of SERVICES) {
      const v = b.prices && b.prices[s];
      if (v === null) { next[s] = null; continue; }
      if (typeof v !== 'number' || !(v >= 0 && v <= 999)) return send(res, 400, { error: 'Enter prices from 0 to 999, or leave them empty.' });
      next[s] = Math.round(v * 100) / 100;
    }
    PRICES = next; savePrices();
    return send(res, 200, { prices: PRICES });
  }

  if (route === 'GET /api/closed') {
    const t = today();
    return send(res, 200, { dates: BLK.filter(b => b.all && b.date >= t).map(b => b.date) });
  }

  if (route === 'GET /api/blocks') {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    const t = today();
    return send(res, 200, { blocks: BLK.filter(b => b.date >= t).sort((a, b) => a.date.localeCompare(b.date)) });
  }

  if (route === 'PUT /api/blocks') {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    const b = await readBody(req);
    const date = String(b.date || '');
    if (!realDate(date)) return send(res, 400, { error: 'Invalid date.' });
    if (date < today()) return send(res, 400, { error: 'That date has passed.' });
    const times = Array.isArray(b.times) ? [...new Set(b.times.map(String).filter(t => OPEN.includes(t)))] : [];
    const all = b.all === true || times.length === OPEN.length;
    BLK = BLK.filter(x => x.date !== date && x.date >= today());
    if (all || times.length) BLK.push(all ? { date, all: true } : { date, times: OPEN.filter(t => times.includes(t)) });
    saveBlk();
    const closed = all ? OPEN : times;
    return send(res, 200, { ok: true, conflicts: DB.filter(x => x.date === date && closed.includes(x.time)).length });
  }

  if (route === 'POST /api/login') {
    if (tooMany('login' + ip(req), 10, 15 * 60e3)) return send(res, 429, { error: 'Too many attempts.' });
    const b = await readBody(req);
    const okMail = same(String(b.email || '').trim().toLowerCase(), EMAIL);
    const okPass = same(String(b.password || ''), PASS);
    if (!(okMail && okPass)) return send(res, 401, { error: 'Wrong email or password.' });
    const sid = crypto.randomBytes(32).toString('hex');
    SESS.set(sid, Date.now() + 12 * 3600e3);
    return send(res, 200, { ok: true }, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${PROD ? '; Secure' : ''}` });
  }

  if (route === 'POST /api/logout') {
    SESS.delete(cookie(req, 'sid'));
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  if (route === 'GET /api/bookings') {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    const t = today();
    const list = DB.filter(b => b.date >= t).sort((a, b) => (a.date + a.time.padStart(5, '0')).localeCompare(b.date + b.time.padStart(5, '0')));
    return send(res, 200, { bookings: list.map(({ token, ...b }) => b) });
  }

  // Lets the barber check that texts really arrive.
  if (route === 'GET /api/sms') return authed(req) ? send(res, 200, { via: SMS_VIA }) : send(res, 401, { error: 'Sign in required.' });
  if (route === 'POST /api/sms-test') {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    if (!SMS_ON) return send(res, 400, { error: 'Texts are not set up yet.' });
    if (tooMany('smstest', 10, 3600e3)) return send(res, 429, { error: 'Too many attempts. Try again later.' });
    const ph = String((await readBody(req)).ph || '').trim();
    if (!/^[+\d][\d\s()-]{7,24}$/.test(ph) || ph.replace(/\D/g, '').length < 8) return send(res, 400, { error: 'Enter a valid mobile number.' });
    try { await sendSms(e164(ph), SHOP + ': test text. Reminders are working.', crypto.randomUUID(), 600); }
    catch (e) {
      console.error('Test SMS failed:', e.message);
      return send(res, 502, { error: / 40[13] /.test(e.message) ? 'The text service refused the username or password. Check them in Render.' : 'The text could not be sent. The reason is in the Render logs.' });
    }
    return send(res, 200, { ok: true });
  }

  const del = url.pathname.match(/^\/api\/bookings\/([\w-]+)$/);
  if (req.method === 'DELETE' && del) {
    if (!authed(req)) return send(res, 401, { error: 'Sign in required.' });
    DB = DB.filter(b => b.id !== del[1]);
    save();
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'Not found.' });
}

// ---- SMS reminders: sent once, about 1 hour before the appointment ----
function e164(raw) {
  const d = String(raw).replace(/\D/g, '');
  if (/^\s*\+/.test(raw)) return '+' + d;
  if (d.startsWith('00')) return '+' + d.slice(2);
  return '+' + CC + d.replace(/^0+/, '');
}
// id: the same id is never sent twice by the phone. ttl: seconds after which a text not yet sent is dropped.
async function sendSms(to, text, id, ttl) {
  if (DRY) { console.log('[SMS dry run] to', to, ':', text); return; }
  if (GATE_ON) {
    const r = await fetch(GATE_URL + '/messages', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(GATE_USER + ':' + GATE_PASS).toString('base64'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, textMessage: { text }, phoneNumbers: [to], ttl }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 409) return; // an earlier try already got through
    if (!r.ok) throw new Error('SMSGate ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return;
  }
  const p = new URLSearchParams({ To: to, Body: text });
  p.set(/^MG/.test(FROM) ? 'MessagingServiceSid' : 'From', FROM);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(SID + ':' + TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: p,
  });
  if (!r.ok) throw new Error('Twilio ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
function minsUntil(b) {
  const [h, m] = b.time.split(':').map(Number);
  const days = Math.round((Date.parse(b.date + 'T00:00:00Z') - Date.parse(today() + 'T00:00:00Z')) / 864e5);
  return days * 1440 + h * 60 + m - nowMin();
}
let reminding = false;
async function remind() {
  if (reminding || !SMS_ON) return;
  reminding = true;
  try {
    for (const b of DB) {
      if (b.reminded) continue;
      const u = minsUntil(b);
      if (u <= 0) { b.reminded = 'skipped'; save(); continue; }   // appointment already started
      if (u > 60) continue;
      if ((b.tries || 0) >= 3) { b.reminded = 'failed'; save(); continue; }
      try {
        await sendSms(e164(b.ph), `${SHOP}: reminder, your cut is today at ${b.time.padStart(5, '0')}. See you soon!`, b.id, u * 60);
        b.reminded = 'sent';
      } catch (e) { b.tries = (b.tries || 0) + 1; console.error('SMS failed:', e.message); }
      save();
    }
  } finally { reminding = false; }
}

const SEC = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};
if (PROD) SEC['Strict-Transport-Security'] = 'max-age=31536000';

// Logo, icons and photos: everything in public/assets.
const TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json' };
// Public address of the site, used for link previews. Render sets RENDER_EXTERNAL_URL by itself.
const ORIGIN = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + PORT).replace(/\/+$/, '');

const server = http.createServer(async (req, res) => {
  for (const k in SEC) res.setHeader(k, SEC[k]);
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replaceAll('__ORIGIN__', ORIGIN);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(html);
    }
    const asset = req.method === 'GET' && url.pathname.match(/^\/assets\/([\w-]+(\.[a-z]+))$/);
    if (asset && TYPES[asset[2]]) {
      const file = path.join(__dirname, 'public', 'assets', asset[1]);
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': TYPES[asset[2]], 'Cache-Control': 'public, max-age=86400' });
        return res.end(fs.readFileSync(file));
      }
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: 'Bad request.' }); else res.end();
  }
});

(async () => {
  try { await loadCloud(); }
  catch (e) { console.error('Could not load bookings from Upstash, not starting:', e.message); process.exit(1); }
  prune();
  setInterval(prune, 6 * 3600e3).unref();
  server.listen(PORT, () => {
    console.log(SHOP + ' running on port ' + PORT);
    console.log('Storage: ' + (KV_ON ? 'Upstash (cloud)' : 'file in ' + DIR + (PROD ? ' (lost on restart unless this is a persistent disk)' : '')));
    console.log(SMS_ON ? 'SMS reminders are ON' + (DRY ? ' (dry run: texts are only printed)' : GATE_ON ? ', sent by the shop phone (SMSGate)' : ', sent by Twilio') : 'SMS reminders are OFF (set SMSGATE_USER and SMSGATE_PASSWORD to turn them on)');
    if (SMS_ON) { setInterval(remind, 60000); setTimeout(remind, 5000); }
  });
})();
