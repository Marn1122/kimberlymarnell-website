/* Artists for Commission: artist accounts.
   Cloudflare Pages "advanced mode" worker. Everything that is not handled here is
   served from the static site (env.ASSETS), so all existing pages keep working.

   Bindings (Cloudflare → Pages → artistsforcommission → Settings → Bindings):
     DB      D1 database "afc-db"          (required)
     MAILER  service binding to a Worker   (optional; sends notification emails)

   Data never trusted from the browser: prices are only display values chosen by the
   artist for their own page; no payments are taken here. */

const SITE = 'https://www.artistsforcommission.com';
const ADMINS = ['kimberlysartandphotography@gmail.com', 'kimberlymarnell@gmail.com', 'studio@kimberlymarnell.com'];
const NOTIFY_TO = 'kimberlysartandphotography@gmail.com';
const PBKDF2_ITER = 60000;
const SESSION_DAYS = 30;
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 1900000;
const FEE = 0.08;               // platform fee on artist payments (Stripe Connect application fee)
const PAY_IN_FULL_UNDER = 500;  // dollars: smaller orders are paid in full, larger ones take a 50% deposit
const DEPOSIT = 0.5;
const RUSH = 0.25;
const SQIN_SIZES = ['8x10', '11x14', '16x20', '18x24', '24x36'];
const FLAT_SIZES = { '8x10': 'p_small', '16x20': 'p_med', '24x36': 'p_large' };

const SUBJECTS = ['Person', 'Pet', 'House', 'Something else'];
const SURFACES = ['Glass', 'Mugs & glassware', 'Needlepoint canvas'];
const MEDIUMS = ['Oil', 'Acrylic', 'Watercolor', 'Gouache', 'Pastel', 'Charcoal & pencil', 'Digital'];
const TURNS = ['1–2 weeks', '2–4 weeks', '4–6 weeks', '6–8 weeks', '8+ weeks'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS artists (id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE NOT NULL, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, city TEXT DEFAULT '', bio TEXT DEFAULT '',
     link TEXT DEFAULT '', instagram TEXT DEFAULT '', facebook TEXT DEFAULT '', tiktok TEXT DEFAULT '', website TEXT DEFAULT '',
     subjects TEXT DEFAULT '[]', surfaces TEXT DEFAULT '[]', mediums TEXT DEFAULT '[]',
     price_mode TEXT DEFAULT 'sqin', rate REAL DEFAULT 0, extra REAL DEFAULT 0.25, p_small REAL DEFAULT 0, p_med REAL DEFAULT 0, p_large REAL DEFAULT 0,
     turn TEXT DEFAULT '2–4 weeks', rush INTEGER DEFAULT 1, hidden INTEGER DEFAULT 0, seen INTEGER DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS images (id INTEGER PRIMARY KEY, artist_id INTEGER NOT NULL, pos INTEGER DEFAULT 0, mime TEXT NOT NULL, w INTEGER DEFAULT 0, h INTEGER DEFAULT 0, data BLOB NOT NULL, created INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS images_artist ON images(artist_id, pos)`,
  `CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, artist_id INTEGER NOT NULL, name TEXT, email TEXT, subject TEXT, size TEXT, message TEXT, created INTEGER NOT NULL, read INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS resets (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS attempts (k TEXT NOT NULL, t INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS attempts_k ON attempts(k, t)`,
  `CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, token TEXT UNIQUE NOT NULL, artist_id INTEGER NOT NULL, buyer_name TEXT, buyer_email TEXT, label TEXT,
     subject TEXT, size TEXT, count INTEGER, rush INTEGER, notes TEXT, total INTEGER NOT NULL, paid INTEGER DEFAULT 0, fee_paid INTEGER DEFAULT 0, status TEXT DEFAULT 'pending',
     session1 TEXT DEFAULT '', session2 TEXT DEFAULT '', created INTEGER NOT NULL, updated INTEGER NOT NULL)`
];
const ALTERS = [`ALTER TABLE artists ADD COLUMN stripe_account TEXT DEFAULT ''`, `ALTER TABLE artists ADD COLUMN stripe_ready INTEGER DEFAULT 0`,
  `ALTER TABLE orders ADD COLUMN customer TEXT DEFAULT ''`, `ALTER TABLE orders ADD COLUMN pm TEXT DEFAULT ''`];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  for (const a of ALTERS) { try { await env.DB.prepare(a).run(); } catch (e) { /* column already exists */ } }
  schemaReady = true;
}

/* ---------- helpers ---------- */
const enc = new TextEncoder();
const now = () => Date.now();
function b64(buf) { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
function rand(n = 32) { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64(a).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' })[c]); }
async function sha256(s) { return b64(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function pbkdf2(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, key, 256));
}
function same(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function json(data, status = 200, headers = {}) { return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } }); }
const bad = (msg, status = 400) => json({ error: msg }, status);
const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const list = (v, allowed) => Array.isArray(v) ? [...new Set(v.filter(x => allowed.includes(x)))] : [];
const num = (v, lo, hi) => { const n = parseFloat(v); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
const validEmail = e => /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/.test(e);
function slugify(s) { return String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'artist'; }
function money(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
function handle(v) { return str(v, 80).replace(/^https?:\/\/(www\.)?(instagram|tiktok|facebook)\.com\//i, '').replace(/^@/, '').replace(/[^A-Za-z0-9._-]/g, ''); }
function safeUrl(v) { v = str(v, 200); if (!v) return ''; if (!/^https?:\/\//i.test(v)) v = 'https://' + v; try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch (e) { return ''; } }

function cookie(req, name) { const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)')); return m ? m[1] : ''; }
function setSession(token) { return `afc_s=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`; }
const clearSession = 'afc_s=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';

async function currentUser(req, env) {
  const t = cookie(req, 'afc_s'); if (!t) return null;
  const row = await env.DB.prepare('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').bind(await sha256(t), now()).first();
  return row ? { id: row.id, email: row.email, admin: ADMINS.includes(row.email) } : null;
}
async function newSession(env, userId) {
  const t = rand(32);
  await env.DB.prepare('INSERT INTO sessions (token_hash,user_id,expires) VALUES (?,?,?)').bind(await sha256(t), userId, now() + SESSION_DAYS * 86400000).run();
  return t;
}
async function limited(env, key, max, minutes) {
  const since = now() - minutes * 60000;
  const r = await env.DB.prepare('SELECT COUNT(*) n FROM attempts WHERE k=? AND t>?').bind(key, since).first();
  await env.DB.prepare('INSERT INTO attempts (k,t) VALUES (?,?)').bind(key, now()).run();
  if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM attempts WHERE t<?').bind(now() - 86400000).run();
  return (r && r.n) >= max;
}
async function notify(env, ctx, subject, text, to = NOTIFY_TO) {
  if (!env.MAILER) return;
  const p = env.MAILER.fetch('https://mailer/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, subject, text }) }).catch(() => {});
  ctx.waitUntil(p);
}

function parse(row) {
  if (!row) return null;
  const a = { ...row };
  for (const k of ['subjects', 'surfaces', 'mediums']) { try { a[k] = JSON.parse(a[k] || '[]'); } catch (e) { a[k] = []; } }
  a.rush = !!a.rush; a.hidden = !!a.hidden; a.seen = !!a.seen; a.stripe_ready = !!a.stripe_ready;
  a.from = a.price_mode === 'flat' ? (a.p_small || 0) : (a.rate || 0) * 80;
  a.url = SITE + '/a/' + a.slug;
  return a;
}
async function artistFor(env, userId) { return parse(await env.DB.prepare('SELECT * FROM artists WHERE user_id=?').bind(userId).first()); }
async function imagesFor(env, artistId) {
  const r = await env.DB.prepare('SELECT id,w,h,created FROM images WHERE artist_id=? ORDER BY pos, id').bind(artistId).all();
  return (r.results || []).map(i => ({ id: i.id, w: i.w, h: i.h, src: '/i/' + i.id + '-' + i.created }));
}
async function uniqueSlug(env, name, selfId) {
  const base = slugify(name); let s = base, n = 1;
  if (base === 'kimberly-marnell') s = base + '-2';
  while (await env.DB.prepare('SELECT id FROM artists WHERE slug=? AND id!=?').bind(s, selfId || 0).first()) s = base + '-' + (++n);
  return s;
}

function cleanProfile(b) {
  const mode = b.price_mode === 'flat' ? 'flat' : 'sqin';
  return {
    name: str(b.name, 80), city: str(b.city, 80), bio: str(b.bio, 400),
    instagram: handle(b.instagram), facebook: handle(b.facebook), tiktok: handle(b.tiktok), website: safeUrl(b.website),
    subjects: list(b.subjects, SUBJECTS), surfaces: list(b.surfaces, SURFACES), mediums: list(b.mediums, MEDIUMS),
    price_mode: mode, rate: num(b.rate, 0, 100), extra: [0, 0.15, 0.25, 0.5].includes(+b.extra) ? +b.extra : 0.25,
    p_small: num(b.p_small, 0, 100000), p_med: num(b.p_med, 0, 100000), p_large: num(b.p_large, 0, 100000),
    turn: TURNS.includes(b.turn) ? b.turn : '2–4 weeks', rush: b.rush ? 1 : 0
  };
}
async function saveProfile(env, artistId, p) {
  await env.DB.prepare(`UPDATE artists SET name=?,city=?,bio=?,instagram=?,facebook=?,tiktok=?,website=?,subjects=?,surfaces=?,mediums=?,price_mode=?,rate=?,extra=?,p_small=?,p_med=?,p_large=?,turn=?,rush=?,updated=? WHERE id=?`)
    .bind(p.name, p.city, p.bio, p.instagram, p.facebook, p.tiktok, p.website, JSON.stringify(p.subjects), JSON.stringify(p.surfaces), JSON.stringify(p.mediums),
      p.price_mode, p.rate, p.extra, p.p_small, p.p_med, p.p_large, p.turn, p.rush, now(), artistId).run();
}

/* ---------- payments (Stripe Connect, destination charges) ---------- */
function flat(obj, pre = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = pre ? `${pre}[${k}]` : k;
    if (typeof v === 'object') flat(v, key, out); else out.append(key, String(v));
  }
  return out;
}
async function stripe(env, method, path, params, idem) {
  const h = { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'content-type': 'application/x-www-form-urlencoded', 'stripe-version': '2024-06-20' };
  if (idem) h['idempotency-key'] = idem;
  const r = await fetch('https://api.stripe.com/v1' + path, {
    method, headers: h,
    body: params ? flat(params).toString() : undefined
  });
  const j = await r.json();
  if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Stripe error'); e.stripe = true; e.code = j.error && (j.error.decline_code || j.error.code); e.pi = j.error && j.error.payment_intent; throw e; }
  return j;
}
const STRIPE_V2 = '2026-11-18.endive';
async function stripe2(env, method, path, body) {
  const r = await fetch('https://api.stripe.com/v2' + path, {
    method, headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'content-type': 'application/json', 'stripe-version': STRIPE_V2 },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json();
  if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Stripe error'); e.stripe = true; throw e; }
  return j;
}
const payOn = env => !!(env.STRIPE_SECRET_KEY && /^(sk|rk)_(live|test)_/.test(env.STRIPE_SECRET_KEY));
/* Kimberly's own commissions (commission.html): paid straight to the platform account, no transfer, no platform fee.
   Prices mirror commission.html exactly; the server recomputes them so the amount can't be changed in the browser. */
const KM = { id: 0, direct: true, name: 'Kimberly Marnell', slug: '', stripe_account: '' };
const KM_SIZES = ['8x10', '11x14', '12x16', '16x20', '18x24', '20x24', '24x30', '24x36', '30x40', '36x48'];
const KM_SUBJECTS = ['Person portrait', 'Pet portrait', 'House', 'Something else'];
function kmQuote(o) {
  const subject = String(o.subject || ''), size = String(o.size || ''), count = parseInt(o.count, 10);
  if (!KM_SUBJECTS.includes(subject)) throw new Error('Please choose what to paint.');
  if (!KM_SIZES.includes(size)) throw new Error('Please choose a size.');
  if (!(count >= 0 && count <= 8)) throw new Error('Please check the number of people or pets.');
  const [w, h] = size.split('x').map(Number), sq = w * h;
  const base = sq * (subject === 'Person portrait' ? 3.0 : 2.5);
  const extra = Math.max(0, count - 1) * 0.25 * base, sub = base + extra;
  const rush = o.speed === 'Rush' ? sub * RUSH : 0;
  const large = sq >= 1200, rolled = large && o.pack === 'Rolled', big = large && !rolled ? 175 : 0;
  const g = o.gold || {}, gold = ['name', 'halo', 'tag'].filter(k => g[k]).length * 50 + (g.bg ? sq * 0.75 : 0);
  const dollars = Math.round(sub + rush + big + gold);
  const full = dollars < PAY_IN_FULL_UNDER || o.plan === 'full';
  const dep = full ? dollars : Math.ceil(dollars / 2);
  return { total: dollars * 100, due: dep * 100, full, rush: rush ? 1 : 0, count,
    label: `${w} × ${h} in · ${subject.replace(' portrait', '')}${count > 1 ? ' · ' + count + ' subjects' : ''}${rush ? ' · rush' : ''}${gold ? ' · gold leaf' : ''}` };
}
const artistOf = async (env, id) => id === 0 ? KM : parse(await env.DB.prepare('SELECT * FROM artists WHERE id=?').bind(id).first());
const longText = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
function sizesFor(a) { return a.price_mode === 'flat' ? Object.keys(FLAT_SIZES).filter(k => a[FLAT_SIZES[k]] > 0) : (a.rate > 0 ? SQIN_SIZES : []); }
function canSell(env, a) { return payOn(env) && a.stripe_ready && a.stripe_account && !a.hidden && sizesFor(a).length > 0; }
/* Price in cents, computed only from the artist's saved prices. Throws on anything not offered. */
function quote(a, o) {
  const size = String(o.size || ''), count = parseInt(o.count, 10) || 1, subject = String(o.subject || '');
  const offered = a.subjects.concat(a.surfaces.map(x => 'On ' + x.toLowerCase()));
  if (!offered.includes(subject)) throw new Error('Please choose what to paint.');
  if (!sizesFor(a).includes(size)) throw new Error('Please choose a size.');
  if (count < 1 || count > 8) throw new Error('Please check the number of people or pets.');
  const [w, h] = size.split('x').map(Number);
  const base = a.price_mode === 'flat' ? Math.round(a[FLAT_SIZES[size]] * 100) : Math.round(w * h * a.rate * 100);
  const extra = a.price_mode === 'sqin' ? Math.round(base * a.extra * (count - 1)) : 0;
  const rush = o.rush && a.rush ? Math.round((base + extra) * RUSH) : 0;
  const total = base + extra + rush;
  const full = total < PAY_IN_FULL_UNDER * 100 || o.plan === 'full';
  const due = full ? total : Math.round(total * DEPOSIT);
  return { base, extra, rush, total, due, full, label: `${w} × ${h} in · ${subject}${count > 1 ? ' · ' + count + ' subjects' : ''}${rush ? ' · rush' : ''}` };
}
const cents = c => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
async function checkout(env, a, order, amount, kind, origin = SITE) {
  const deposit = kind.startsWith('Deposit');
  return stripe(env, 'POST', '/checkout/sessions', {
    mode: 'payment', customer_email: order.buyer_email, client_reference_id: order.token,
    customer_creation: deposit ? 'always' : undefined,
    custom_text: deposit ? { submit: { message: `Your card will be saved securely by Stripe. The balance of ${cents(order.total - amount)} is charged to it only when ${a.name} marks your finished painting as approved. Your painting ships only after the balance is paid in full.` } } : undefined,
    line_items: { 0: { quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name: `${kind} · ${order.label}`, description: `Hand-painted commission by ${a.name}${a.direct ? '' : ' · Artists for Commission'}` } } } },
    payment_intent_data: { setup_future_usage: deposit ? 'off_session' : undefined, application_fee_amount: a.direct ? undefined : Math.round(amount * FEE), transfer_data: a.direct ? undefined : { destination: a.stripe_account }, metadata: { order: order.token, kind }, description: `${a.direct ? 'KM commission' : 'AFC order'} ${order.token.slice(0, 8)} · ${a.name}` },
    metadata: { order: order.token, kind },
    success_url: `${origin}/order-status.html?o=${order.token}&s={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/order-status.html?o=${order.token}&cancelled=1`
  });
}
async function settle(env, ctx, order, sessionId) {
  if (!sessionId || ![order.session1, order.session2].includes(sessionId)) return order;
  const ses = await stripe(env, 'GET', '/checkout/sessions/' + encodeURIComponent(sessionId) + '?expand[]=payment_intent');
  if (ses.payment_status !== 'paid' || (ses.metadata || {}).order !== order.token) return order;
  const already = sessionId === order.session1 ? order.status !== 'pending' : order.status === 'paid';
  if (already) return order;
  const paid = order.paid + ses.amount_total;
  const status = paid >= order.total ? 'paid' : 'deposit_paid';
  const pi = ses.payment_intent || {};
  const r = await env.DB.prepare('UPDATE orders SET paid=?, fee_paid=fee_paid+?, status=?, customer=COALESCE(NULLIF(?,\'\'),customer), pm=COALESCE(NULLIF(?,\'\'),pm), updated=? WHERE id=? AND paid=?')
    .bind(paid, order.artist_id === 0 ? 0 : Math.round(ses.amount_total * FEE), status, ses.customer || pi.customer || '', (typeof pi.payment_method === 'string' ? pi.payment_method : '') , now(), order.id, order.paid).run();
  if (!(r.meta && r.meta.changes)) return { ...(await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(order.id).first()) }; // another request already recorded it
  if (order.artist_id === 0) {
    notify(env, ctx, `Payment received: ${cents(ses.amount_total)} for your commission`,
      `${order.buyer_name} <${order.buyer_email}> paid ${cents(ses.amount_total)} by card for ${order.label}.\n\nOrder total ${cents(order.total)} · paid so far ${cents(paid)} · ${status === 'paid' ? 'paid in full' : 'balance due ' + cents(order.total - paid) + ' (card saved: charge it from ' + SITE + '/admin.html when the painting is approved)'}\nNo platform fee: this is your own commission.\n\n${order.notes || ''}`);
    return { ...order, paid, status };
  }
  const a = await env.DB.prepare('SELECT name, slug FROM artists WHERE id=?').bind(order.artist_id).first();
  notify(env, ctx, `Payment received: ${cents(ses.amount_total)} for ${a ? a.name : 'an artist'}`,
    `${order.buyer_name} <${order.buyer_email}> paid ${cents(ses.amount_total)} for ${order.label}.\n\nOrder total ${cents(order.total)} · paid so far ${cents(paid)} · ${status === 'paid' ? 'paid in full' : 'balance due ' + cents(order.total - paid)}\nArtist: ${a ? a.name + ' (' + SITE + '/a/' + a.slug + ')' : '-'}\nNotes: ${order.notes || '-'}\n\nYour ${Math.round(FEE * 100)}% fee: ${cents(Math.round(ses.amount_total * FEE))}`);
  return { ...order, paid, status };
}
function orderView(o, a) {
  if (o.artist_id === 0) return { token: o.token, direct: true, artist: { name: KM.name, slug: '' }, label: o.label, total: o.total, paid: o.paid, balance: Math.max(0, o.total - o.paid), status: o.status, created: o.created, summary: o.notes || '' };
  return { token: o.token, artist: a ? { name: a.name, slug: a.slug } : null, label: o.label, total: o.total, paid: o.paid, balance: Math.max(0, o.total - o.paid), status: o.status, created: o.created };
}

/* Charge the balance to the card saved at the deposit. The artist (or Kimberly, for her own orders) triggers it. */
async function chargeBalance(env, ctx, o, a, link) {
  const bal = o.total - o.paid, fee = a.direct ? 0 : Math.round(bal * FEE);
  if (!o.customer || !o.pm) return json({ ok: false, fallback: true, link, error: 'No saved card for this order. Send your client the payment link instead.' });
  try {
    const pi = await stripe(env, 'POST', '/payment_intents', {
      amount: bal, currency: 'usd', customer: o.customer, payment_method: o.pm, off_session: true, confirm: true,
      application_fee_amount: a.direct ? undefined : fee, transfer_data: a.direct ? undefined : { destination: a.stripe_account },
      description: `${a.direct ? 'KM commission' : 'AFC order'} ${o.token.slice(0, 8)} · balance · ${a.name}`, metadata: { order: o.token, kind: 'Balance' }
    }, 'afc-balance-' + o.token + '-' + o.paid);
    if (pi.status !== 'succeeded') throw Object.assign(new Error('not completed'), { stripe: true, code: pi.status });
    const paid = o.paid + pi.amount;
    await env.DB.prepare('UPDATE orders SET paid=?, fee_paid=fee_paid+?, status=?, updated=? WHERE id=? AND paid=?').bind(paid, fee, paid >= o.total ? 'paid' : 'deposit_paid', now(), o.id, o.paid).run();
    notify(env, ctx, `Balance charged: ${cents(pi.amount)} for ${a.direct ? 'your commission' : a.name}`, `${a.direct ? 'You' : a.name} marked the painting for ${o.buyer_name} <${o.buyer_email}> as finished, and the balance of ${cents(pi.amount)} was charged to the saved card.\n\nOrder: ${o.label} · total ${cents(o.total)} · paid in full` + (a.direct ? '' : `\nYour ${Math.round(FEE * 100)}% fee: ${cents(fee)}`));
    return json({ ok: true, charged: pi.amount });
  } catch (e) {
    notify(env, ctx, `Balance charge failed for ${a.direct ? 'your commission' : a.name}`, `The saved card for ${o.buyer_name} <${o.buyer_email}> could not be charged ${cents(bal)} (${e.code || e.message}).\nPayment link to send instead: ${link}`);
    return json({ ok: false, fallback: true, link, error: 'The saved card could not be charged' + (e.code ? ' (' + String(e.code).replace(/_/g, ' ') + ')' : '') + '. Nothing was charged. Send your client this payment link so they can pay with another card.' });
  }
}

/* ---------- API ---------- */
async function api(req, env, ctx, url) {
  const path = url.pathname, method = req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    // CSRF guard: only our own pages send this header; browsers can't add it cross-site without CORS.
    if (req.headers.get('x-afc') !== '1') return bad('Bad request', 403);
  }
  const body = async () => { try { return await req.json(); } catch (e) { return {}; } };
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const origin = /\.pages\.dev$/.test(url.hostname) ? url.origin : SITE; // preview deployments send Stripe back to themselves

  if (path === '/api/auth/signup' && method === 'POST') {
    const b = await body(); const email = str(b.email, 254).toLowerCase(), pw = String(b.password || '');
    if (!validEmail(email)) return bad('Please enter a valid email address.');
    if (pw.length < 8) return bad('Please choose a password with at least 8 characters.');
    const name = str(b.name, 80); if (name.length < 2) return bad('Please add your name or studio name.');
    if (await limited(env, 'signup:' + ip, 8, 60)) return bad('Too many sign-ups from this connection. Please try again later.', 429);
    if (await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first()) return bad('There is already an account with that email. Please log in instead.', 409);
    const salt = rand(16), hash = await pbkdf2(pw, salt), t = now();
    const u = await env.DB.prepare('INSERT INTO users (email,pw_hash,pw_salt,created) VALUES (?,?,?,?) RETURNING id').bind(email, hash, salt, t).first();
    const p = cleanProfile({ ...b, name });
    const slug = await uniqueSlug(env, name);
    // Kimberly's admin login gets a hidden page; her public page is artist-kimberly-marnell.html.
    const a = await env.DB.prepare('INSERT INTO artists (user_id,slug,name,hidden,seen,created,updated) VALUES (?,?,?,?,?,?,?) RETURNING id').bind(u.id, slug, name, ADMINS.includes(email) ? 1 : 0, ADMINS.includes(email) ? 1 : 0, t, t).first();
    await saveProfile(env, a.id, p);
    const token = await newSession(env, u.id);
    if (!ADMINS.includes(email)) notify(env, ctx, 'New artist on Artists for Commission: ' + name,
      `${name} just signed up and their page is live.\n\nView their page: ${SITE}/a/${slug}\nReview all artists: ${SITE}/admin.html\n\nEmail: ${email}\nCity: ${p.city || '-'}\nPaints: ${p.subjects.join(', ') || '-'}`);
    return json({ ok: true, slug, url: SITE + '/a/' + slug }, 200, { 'set-cookie': setSession(token) });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const b = await body(); const email = str(b.email, 254).toLowerCase(), pw = String(b.password || '');
    if (await limited(env, 'login:' + email, 10, 15) || await limited(env, 'loginip:' + ip, 30, 15)) return bad('Too many tries. Please wait 15 minutes and try again.', 429);
    const u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
    if (!u || !same(await pbkdf2(pw, u.pw_salt), u.pw_hash)) return bad('That email and password don\u2019t match.', 401);
    const token = await newSession(env, u.id);
    return json({ ok: true }, 200, { 'set-cookie': setSession(token) });
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const t = cookie(req, 'afc_s'); if (t) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(t)).run();
    return json({ ok: true }, 200, { 'set-cookie': clearSession });
  }

  if (path === '/api/auth/reset' && method === 'POST') {
    const b = await body(); const pw = String(b.password || '');
    if (pw.length < 8) return bad('Please choose a password with at least 8 characters.');
    const r = await env.DB.prepare('SELECT * FROM resets WHERE token_hash=? AND expires>?').bind(await sha256(String(b.token || '')), now()).first();
    if (!r) return bad('This reset link has expired. Please ask for a new one.', 410);
    const salt = rand(16);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET pw_hash=?, pw_salt=? WHERE id=?').bind(await pbkdf2(pw, salt), salt, r.user_id),
      env.DB.prepare('DELETE FROM resets WHERE user_id=?').bind(r.user_id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(r.user_id)
    ]);
    const token = await newSession(env, r.user_id);
    return json({ ok: true }, 200, { 'set-cookie': setSession(token) });
  }

  if (path === '/api/inquiry' && method === 'POST') {
    const b = await body();
    const a = parse(await env.DB.prepare('SELECT * FROM artists WHERE slug=? AND hidden=0').bind(str(b.slug, 60)).first());
    if (!a) return bad('Artist not found.', 404);
    const email = str(b.email, 254), name = str(b.name, 80), message = str(b.message, 2000);
    if (!validEmail(email)) return bad('Please enter a valid email address.');
    if (!name || message.length < 5) return bad('Please add your name and a short message.');
    if (await limited(env, 'inq:' + ip, 10, 60)) return bad('Too many messages. Please try again later.', 429);
    await env.DB.prepare('INSERT INTO inquiries (artist_id,name,email,subject,size,message,created) VALUES (?,?,?,?,?,?,?)')
      .bind(a.id, name, email, str(b.subject, 40), str(b.size, 20), message, now()).run();
    const owner = await env.DB.prepare('SELECT email FROM users WHERE id=?').bind(a.user_id).first();
    const text = `New commission request for ${a.name}\n\nFrom: ${name} <${email}>\nWhat: ${str(b.subject, 40) || '-'}  Size: ${str(b.size, 20) || '-'}\n\n${message}\n\nReply to ${email}, or see all requests: ${SITE}/account.html`;
    if (owner) notify(env, ctx, 'Commission request from ' + name, text, owner.email);
    notify(env, ctx, `[AFC] Request for ${a.name} from ${name}`, text);
    return json({ ok: true });
  }

  if (path === '/api/payments-check' && method === 'GET') {
    // Confirms the Stripe key works (reads nothing private; returns only ok + mode).
    if (!payOn(env)) return json({ ok: false, configured: false });
    const mode = /_live_/.test(env.STRIPE_SECRET_KEY) ? 'live' : 'test';
    try { await stripe(env, 'GET', '/balance'); return json({ ok: true, configured: true, mode }); }
    catch (e) { return json({ ok: false, configured: true, mode, error: 'Stripe rejected the key' }); }
  }

  if (path === '/api/quote' && method === 'POST') {
    const b = await body();
    const a = parse(await env.DB.prepare('SELECT * FROM artists WHERE slug=?').bind(str(b.slug, 60)).first());
    if (!a) return bad('Artist not found.', 404);
    try { const q = quote(a, b); return json({ ...q, fee: Math.round(q.due * FEE) }); } catch (e) { return bad(e.message); }
  }

  if (path === '/api/order' && method === 'POST') {
    const b = await body();
    const a = parse(await env.DB.prepare('SELECT * FROM artists WHERE slug=?').bind(str(b.slug, 60)).first());
    if (!a || !canSell(env, a)) return bad('This artist is not taking online payments yet. Please send a request instead.', 409);
    const email = str(b.email, 254), name = str(b.name, 80);
    if (!validEmail(email)) return bad('Please enter a valid email address.');
    if (!name) return bad('Please add your name.');
    if (!b.agree) return bad('Please tick the box to confirm how deposits and the balance work.');
    if (await limited(env, 'order:' + ip, 15, 60)) return bad('Too many tries. Please try again later.', 429);
    let q; try { q = quote(a, b); } catch (e) { return bad(e.message); }
    const t = now(), token = rand(18);
    const order = { token, artist_id: a.id, buyer_name: name, buyer_email: email, label: q.label, subject: str(b.subject, 40), size: str(b.size, 10), count: parseInt(b.count, 10) || 1, rush: q.rush ? 1 : 0, notes: str(b.notes, 1500), total: q.total };
    await env.DB.prepare('INSERT INTO orders (token,artist_id,buyer_name,buyer_email,label,subject,size,count,rush,notes,total,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(token, a.id, name, email, q.label, order.subject, order.size, order.count, order.rush, order.notes, q.total, t, t).run();
    try {
      const ses = await checkout(env, a, order, q.due, q.full ? 'Paid in full' : 'Deposit (50%)', origin);
      await env.DB.prepare('UPDATE orders SET session1=? WHERE token=?').bind(ses.id, token).run();
      return json({ ok: true, url: ses.url });
    } catch (e) { return bad(e.stripe ? 'Payment could not be started. Nothing was charged. Please try again.' : 'Something went wrong.', 502); }
  }

  if (path === '/api/km-order' && method === 'POST') {
    if (!payOn(env)) return bad('Card payments are not available right now. Please use the Bluevine button instead.', 503);
    const b = await body();
    const email = str(b.email, 254), name = str(b.name, 80);
    if (!validEmail(email)) return bad('Please enter a valid email address.');
    if (!name) return bad('Please add your name.');
    if (!b.agree) return bad('Please confirm the payment terms.');
    if (await limited(env, 'order:' + ip, 15, 60)) return bad('Too many tries. Please try again later.', 429);
    let q; try { q = kmQuote(b); } catch (e) { return bad(e.message); }
    const t = now(), token = rand(18);
    const order = { token, artist_id: 0, buyer_name: name, buyer_email: email, label: q.label, total: q.total };
    await env.DB.prepare('INSERT INTO orders (token,artist_id,buyer_name,buyer_email,label,subject,size,count,rush,notes,total,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(token, 0, name, email, q.label, str(b.subject, 40), str(b.size, 10), q.count, q.rush, longText(b.summary, 4000), q.total, t, t).run();
    try {
      const ses = await checkout(env, KM, order, q.due, q.full ? 'Paid in full' : 'Deposit (50%)', origin);
      await env.DB.prepare('UPDATE orders SET session1=? WHERE token=?').bind(ses.id, token).run();
      return json({ ok: true, url: ses.url, total: q.total, due: q.due });
    } catch (e) { return bad('Card payment could not be started. Nothing was charged. Please try again, or use the Bluevine button.', 502); }
  }

  let om = path.match(/^\/api\/order\/([A-Za-z0-9_-]{10,40})(\/balance)?$/);
  if (om) {
    let o = await env.DB.prepare('SELECT * FROM orders WHERE token=?').bind(om[1]).first();
    if (!o) return bad('We could not find that order.', 404);
    const a = await artistOf(env, o.artist_id);
    if (!om[2] && method === 'GET') {
      if (payOn(env)) { try { o = await settle(env, ctx, o, url.searchParams.get('s') || ''); } catch (e) {} }
      return json(orderView(o, a));
    }
    if (om[2] && method === 'POST') {
      if (!a || !payOn(env) || !(a.direct || a.stripe_account)) return bad('Online payment is not available for this order. Please contact the artist.', 409);
      const bal = o.total - o.paid;
      if (o.status === 'pending') return bad('The deposit for this order has not been paid yet.', 409);
      if (bal <= 0) return bad('This order is already paid in full. Thank you!', 409);
      try {
        const ses = await checkout(env, a, o, bal, 'Balance', origin);
        await env.DB.prepare('UPDATE orders SET session2=?, updated=? WHERE id=?').bind(ses.id, now(), o.id).run();
        return json({ ok: true, url: ses.url });
      } catch (e) { return bad('Payment could not be started. Nothing was charged. Please try again.', 502); }
    }
  }

  if (path === '/api/artists' && method === 'GET') {
    const r = await env.DB.prepare('SELECT * FROM artists WHERE hidden=0 ORDER BY created DESC LIMIT 200').all();
    const out = [];
    for (const row of r.results || []) {
      const a = parse(row);
      const im = await env.DB.prepare('SELECT id, created FROM images WHERE artist_id=? ORDER BY pos, id LIMIT 3').bind(a.id).all();
      if (!(im.results || []).length) continue;
      out.push({ slug: a.slug, name: a.name, city: a.city, bio: a.bio, subjects: a.subjects, surfaces: a.surfaces, mediums: a.mediums, from: a.from, page: '/a/' + a.slug, images: im.results.map(i => '/i/' + i.id + '-' + i.created) });
    }
    return json({ artists: out }, 200, { 'cache-control': 'public, max-age=60' });
  }

  // ---- everything below needs a signed-in user ----
  const user = await currentUser(req, env);
  if (!user) return bad('Please log in.', 401);

  if (path === '/api/me' && method === 'GET') {
    const a = await artistFor(env, user.id);
    const images = a ? await imagesFor(env, a.id) : [];
    const inq = a ? (await env.DB.prepare('SELECT id,name,email,subject,size,message,created,read FROM inquiries WHERE artist_id=? ORDER BY created DESC LIMIT 100').bind(a.id).all()).results : [];
    const ord = a ? (await env.DB.prepare('SELECT * FROM orders WHERE artist_id=? AND status!=? ORDER BY created DESC LIMIT 100').bind(a.id, 'pending').all()).results : [];
    return json({ email: user.email, admin: user.admin, artist: a, images, inquiries: inq || [], payments: payOn(env), fee: FEE,
      orders: (ord || []).map(o => ({ ...orderView(o, a), saved_card: !!(o.customer && o.pm), buyer_name: o.buyer_name, buyer_email: o.buyer_email, notes: o.notes, artist_gets: Math.round(o.paid * (1 - FEE)), link: SITE + '/order-status.html?o=' + o.token })) });
  }

  if (path === '/api/profile' && method === 'PUT') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    const p = cleanProfile(await body());
    if (p.name.length < 2) return bad('Please add your name or studio name.');
    await saveProfile(env, a.id, p);
    if (p.name !== a.name && !(await env.DB.prepare('SELECT COUNT(*) n FROM images WHERE artist_id=?').bind(a.id).first()).n) {
      await env.DB.prepare('UPDATE artists SET slug=? WHERE id=?').bind(await uniqueSlug(env, p.name, a.id), a.id).run();
    }
    return json({ ok: true, artist: await artistFor(env, user.id) });
  }

  if (path === '/api/images' && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    const n = (await env.DB.prepare('SELECT COUNT(*) n FROM images WHERE artist_id=?').bind(a.id).first()).n;
    if (n >= MAX_IMAGES) return bad(`You can show up to ${MAX_IMAGES} images. Remove one first.`);
    const buf = new Uint8Array(await req.arrayBuffer());
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return bad('That image is too large. Please try a smaller one.');
    const jpg = buf[0] === 0xff && buf[1] === 0xd8, png = buf[0] === 0x89 && buf[1] === 0x50, webp = buf[8] === 0x57 && buf[9] === 0x45;
    if (!jpg && !png && !webp) return bad('Please upload a JPG, PNG or WebP image.');
    const w = parseInt(url.searchParams.get('w'), 10) || 0, h = parseInt(url.searchParams.get('h'), 10) || 0;
    const t = now();
    const r = await env.DB.prepare('INSERT INTO images (artist_id,pos,mime,w,h,data,created) VALUES (?,?,?,?,?,?,?) RETURNING id')
      .bind(a.id, n, jpg ? 'image/jpeg' : png ? 'image/png' : 'image/webp', w, h, buf, t).first();
    await env.DB.prepare('UPDATE artists SET updated=? WHERE id=?').bind(now(), a.id).run();
    return json({ ok: true, id: r.id, src: '/i/' + r.id + '-' + t });
  }

  let m = path.match(/^\/api\/images\/(\d+)$/);
  if (m && method === 'DELETE') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    await env.DB.prepare('DELETE FROM images WHERE id=? AND artist_id=?').bind(+m[1], a.id).run();
    return json({ ok: true });
  }

  if (path === '/api/images/order' && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    const ids = ((await body()).ids || []).map(Number).filter(Boolean).slice(0, MAX_IMAGES);
    await env.DB.batch(ids.map((id, i) => env.DB.prepare('UPDATE images SET pos=? WHERE id=? AND artist_id=?').bind(i, id, a.id)));
    return json({ ok: true });
  }

  let cm = path.match(/^\/api\/orders\/([A-Za-z0-9_-]{10,40})\/charge$/);
  if (cm && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    const o = await env.DB.prepare('SELECT * FROM orders WHERE token=? AND artist_id=?').bind(cm[1], a.id).first();
    if (!o) return bad('Order not found.', 404);
    const bal = o.total - o.paid, link = origin + '/order-status.html?o=' + o.token;
    if (o.status === 'pending') return bad('The deposit for this order was never paid.', 409);
    if (bal <= 0) return bad('This order is already paid in full.', 409);
    if (!payOn(env) || !a.stripe_account) return bad('Payouts are not set up.', 409);
    return chargeBalance(env, ctx, o, a, link);
  }

  if (path === '/api/payouts/start' && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    if (!payOn(env)) return bad('Payments are still being set up by Artists for Commission. Please check back soon.', 503);
    try {
      let acct = a.stripe_account;
      if (!acct) {
        // Accounts v2, marketplace "recipient" accounts: the platform takes the payment and transfers the artist's share.
        const r = await stripe2(env, 'POST', '/core/accounts', {
          contact_email: user.email, display_name: a.name.slice(0, 80), dashboard: 'express',
          identity: { country: 'us' },
          defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
          configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
          metadata: { afc_artist_id: String(a.id), afc_slug: a.slug },
          include: ['configuration.recipient', 'requirements'] });
        acct = r.id;
        await env.DB.prepare('UPDATE artists SET stripe_account=? WHERE id=?').bind(acct, a.id).run();
      }
      const link = await stripe2(env, 'POST', '/core/account_links', { account: acct, use_case: { type: 'account_onboarding',
        account_onboarding: { refresh_url: origin + '/account.html?payouts=retry', return_url: origin + '/account.html?payouts=done' } } });
      return json({ ok: true, url: link.url });
    } catch (e) { return bad(e.stripe ? 'Stripe: ' + e.message : 'Could not start payout setup.', 502); }
  }

  if (path === '/api/payouts/status' && method === 'GET') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    if (!payOn(env) || !a.stripe_account) return json({ connected: false, ready: false, payments: payOn(env) });
    try {
      const r = await stripe2(env, 'GET', '/core/accounts/' + a.stripe_account + '?include=configuration.recipient&include=requirements');
      const cap = (((((r.configuration || {}).recipient || {}).capabilities || {}).stripe_balance || {}).stripe_transfers || {});
      const ready = cap.status === 'active';
      if (ready !== a.stripe_ready) await env.DB.prepare('UPDATE artists SET stripe_ready=? WHERE id=?').bind(ready ? 1 : 0, a.id).run();
      return json({ connected: true, ready, status: cap.status || 'unknown', payments: true });
    } catch (e) { return bad('Could not check payout status.', 502); }
  }

  if (path === '/api/payouts/dashboard' && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a || !a.stripe_account) return bad('Payouts are not set up yet.', 404);
    try { const r = await stripe(env, 'POST', '/accounts/' + a.stripe_account + '/login_links'); return json({ ok: true, url: r.url }); }
    catch (e) { return bad('Could not open your Stripe dashboard.', 502); }
  }

  if (path === '/api/account/delete' && method === 'POST') {
    const b = await body();
    const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();
    if (!u || !same(await pbkdf2(String(b.password || ''), u.pw_salt), u.pw_hash)) return bad('That password is not right.', 401);
    const a = await artistFor(env, user.id);
    const q = [env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(user.id), env.DB.prepare('DELETE FROM resets WHERE user_id=?').bind(user.id), env.DB.prepare('DELETE FROM users WHERE id=?').bind(user.id)];
    if (a) q.unshift(env.DB.prepare('DELETE FROM images WHERE artist_id=?').bind(a.id), env.DB.prepare('DELETE FROM inquiries WHERE artist_id=?').bind(a.id), env.DB.prepare('DELETE FROM artists WHERE id=?').bind(a.id));
    await env.DB.batch(q);
    return json({ ok: true }, 200, { 'set-cookie': clearSession });
  }

  if (path === '/api/inquiries/read' && method === 'POST') {
    const a = await artistFor(env, user.id); if (!a) return bad('No artist page found.', 404);
    await env.DB.prepare('UPDATE inquiries SET read=1 WHERE artist_id=?').bind(a.id).run();
    return json({ ok: true });
  }

  // ---- admin (Kimberly) ----
  if (path.startsWith('/api/admin/')) {
    if (!user.admin) return bad('Not allowed.', 403);
    if (path === '/api/admin/artists' && method === 'GET') {
      const r = await env.DB.prepare(`SELECT a.*, u.email, (SELECT COUNT(*) FROM images i WHERE i.artist_id=a.id) nimg,
        (SELECT COUNT(*) FROM inquiries q WHERE q.artist_id=a.id) ninq, (SELECT COUNT(*) FROM orders o WHERE o.artist_id=a.id AND o.status!='pending') nord, (SELECT COALESCE(SUM(fee_paid),0) FROM orders o WHERE o.artist_id=a.id) fees, (SELECT id || '-' || created FROM images i WHERE i.artist_id=a.id ORDER BY pos,id LIMIT 1) cover
        FROM artists a JOIN users u ON u.id=a.user_id ORDER BY a.created DESC`).all();
      return json({ artists: (r.results || []).map(x => ({ ...parse(x), email: x.email, nimg: x.nimg, ninq: x.ninq, nord: x.nord, fees: x.fees, cover: x.cover ? '/i/' + x.cover : '' })) });
    }
    if (path === '/api/admin/orders' && method === 'GET') {
      const r = await env.DB.prepare("SELECT * FROM orders WHERE artist_id=0 AND status!='pending' ORDER BY created DESC LIMIT 200").all();
      return json({ payments: payOn(env), orders: (r.results || []).map(o => ({ ...orderView(o, KM), buyer_name: o.buyer_name, buyer_email: o.buyer_email, saved_card: !!(o.customer && o.pm), link: SITE + '/order-status.html?o=' + o.token })) });
    }
    const b = await body(); const id = parseInt(b.id, 10);
    if (path === '/api/admin/charge' && method === 'POST') {
      const o = await env.DB.prepare('SELECT * FROM orders WHERE token=? AND artist_id=0').bind(str(b.token, 40)).first();
      if (!o) return bad('Order not found.', 404);
      if (o.status === 'pending') return bad('The deposit for this order was never paid.', 409);
      if (o.total - o.paid <= 0) return bad('This order is already paid in full.', 409);
      if (!payOn(env)) return bad('Card payments are not set up.', 409);
      return chargeBalance(env, ctx, o, KM, origin + '/order-status.html?o=' + o.token);
    }
    if (path === '/api/admin/seen' && method === 'POST') { await env.DB.prepare(id ? 'UPDATE artists SET seen=1 WHERE id=?' : 'UPDATE artists SET seen=1').bind(...(id ? [id] : [])).run(); return json({ ok: true }); }
    if (path === '/api/admin/hide' && method === 'POST') { await env.DB.prepare('UPDATE artists SET hidden=?, seen=1 WHERE id=?').bind(b.hidden ? 1 : 0, id).run(); return json({ ok: true }); }
    if (path === '/api/admin/delete' && method === 'POST') {
      const a = await env.DB.prepare('SELECT id, user_id FROM artists WHERE id=?').bind(id).first(); if (!a) return bad('Not found', 404);
      if (a.user_id === user.id) return bad('You can\u2019t delete your own account here.');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM images WHERE artist_id=?').bind(a.id), env.DB.prepare('DELETE FROM inquiries WHERE artist_id=?').bind(a.id),
        env.DB.prepare('DELETE FROM artists WHERE id=?').bind(a.id), env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(a.user_id),
        env.DB.prepare('DELETE FROM resets WHERE user_id=?').bind(a.user_id), env.DB.prepare('DELETE FROM users WHERE id=?').bind(a.user_id)
      ]);
      return json({ ok: true });
    }
    if (path === '/api/admin/reset' && method === 'POST') {
      const a = await env.DB.prepare('SELECT user_id FROM artists WHERE id=?').bind(id).first(); if (!a) return bad('Not found', 404);
      const t = rand(32);
      await env.DB.prepare('INSERT INTO resets (token_hash,user_id,expires) VALUES (?,?,?)').bind(await sha256(t), a.user_id, now() + 3 * 86400000).run();
      return json({ ok: true, link: SITE + '/reset.html#' + t });
    }
  }
  return bad('Not found', 404);
}

/* ---------- public artist page /a/<slug> ---------- */
async function artistPage(req, env, slug) {
  const a = parse(await env.DB.prepare('SELECT * FROM artists WHERE slug=?').bind(slug).first());
  const viewer = await currentUser(req, env);
  const own = viewer && a && viewer.id === a.user_id;
  if (!a || (a.hidden && !own && !(viewer && viewer.admin))) return null;
  const imgs = await imagesFor(env, a.id);
  const cover = imgs[0] ? SITE + imgs[0].src : SITE + '/img/golden-hour.jpg';
  const title = `${a.name} · Commission a painting · Artists for Commission`;
  const desc = (a.bio || `Commission a hand-painted portrait from ${a.name}${a.city ? ' in ' + a.city : ''}.`).slice(0, 200);
  const url = SITE + '/a/' + a.slug;
  const what = a.subjects.concat(a.surfaces.map(s => 'On ' + s.toLowerCase()));
  const prices = a.price_mode === 'flat'
    ? [['8 × 10 in', a.p_small], ['16 × 20 in', a.p_med], ['24 × 36 in', a.p_large]].filter(p => p[1] > 0)
    : (a.rate > 0 ? [['8 × 10 in', a.rate * 80], ['16 × 20 in', a.rate * 320], ['24 × 36 in', a.rate * 864]] : []);
  const socials = [
    a.instagram && ['Instagram', 'https://www.instagram.com/' + a.instagram],
    a.tiktok && ['TikTok', 'https://www.tiktok.com/@' + a.tiktok],
    a.facebook && ['Facebook', 'https://www.facebook.com/' + a.facebook],
    a.website && ['Website', a.website]
  ].filter(Boolean);
  const u = encodeURIComponent(url), t = encodeURIComponent(`Commission a painting from ${a.name}`), im = encodeURIComponent(cover);
  const sell = canSell(env, a);
  const sizes = sizesFor(a);
  const sizePrice = z => { const [w, h] = z.split('x').map(Number); return a.price_mode === 'flat' ? a[FLAT_SIZES[z]] : w * h * a.rate; };
  const orderForm = !sell ? '' : `<section class="alt" id="order"><div class="wrap narrow">
  <h2 class="headline">Order your painting</h2>
  <p class="muted" style="margin-top:8px">Pay securely by card through Stripe. ${PAY_IN_FULL_UNDER ? `Orders under $${PAY_IN_FULL_UNDER} are paid in full; larger orders start with a 50% deposit and the balance is due when your painting is finished. Your painting ships once it's paid in full.` : ''}</p>
  <form class="req" id="ord" novalidate data-slug="${esc(a.slug)}">
    <div class="two"><label>What to paint<select class="in" name="subject">${what.map(w => `<option>${esc(w)}</option>`).join('')}</select></label>
    <label>Size<select class="in" name="size">${sizes.map(z => `<option value="${z}">${z.replace('x', ' × ')} in · ${money(sizePrice(z))}</option>`).join('')}</select></label></div>
    <div class="two">${a.price_mode === 'sqin' ? `<label>People or pets in the painting<select class="in" name="count">${[1, 2, 3, 4, 5, 6].map(n => `<option>${n}</option>`).join('')}</select></label>` : '<input type="hidden" name="count" value="1">'}
    ${a.rush ? `<label style="align-self:end;display:flex;gap:10px;align-items:center;font-weight:400"><input type="checkbox" name="rush" style="width:20px;height:20px"> Rush order (+25%)</label>` : ''}</div>
    <div class="two"><label>Your name<input class="in" name="name" autocomplete="name"></label><label>Your email<input class="in" name="email" type="email" autocomplete="email"></label></div>
    <label>Notes for ${esc(a.name.split(' ')[0])} <textarea class="in" name="notes" rows="3" placeholder="Names, colors, deadline. You'll send your photos by email after you order."></textarea></label>
    <div class="quote" id="ord-q" aria-live="polite"></div>
    <label style="display:flex;gap:10px;align-items:flex-start;font-weight:400"><input type="checkbox" name="agree" style="width:20px;height:20px;margin-top:2px"> I understand my payment reserves my spot with ${esc(a.name)}, who will confirm the details with me by email before painting. For orders with a deposit, my card is saved and the balance is charged when ${esc(a.name.split(' ')[0])} marks the finished painting as approved. <b>Nothing ships until the order is paid in full.</b></label>
    <p class="err" id="ord-err" hidden></p>
    <button class="btn" type="submit" id="ord-btn">Continue to secure payment</button>
    <p class="muted" style="font-size:13px">Payments are processed by Stripe. ${esc(a.name)} receives ${Math.round((1 - FEE) * 100)}% of every payment.</p>
  </form>
</div></section>`;
  const ld = { '@context': 'https://schema.org', '@type': 'Person', name: a.name, url, image: cover, jobTitle: 'Artist', description: desc, address: a.city || undefined, sameAs: socials.map(s => s[1]) };
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="profile"><meta property="og:title" content="${esc(a.name)} · Artists for Commission"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url)}"><meta property="og:image" content="${esc(cover)}"><meta name="twitter:card" content="summary_large_image">
${a.hidden ? '<meta name="robots" content="noindex">' : ''}
<link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600&family=Instrument+Serif:ital@0;1&display=swap">
<link rel="stylesheet" href="/site.css"><link rel="stylesheet" href="/account.css">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script></head><body>
<header class="gnav" id="top"><div class="gin"><a class="brand" href="/" style="opacity:1">Artists <span>for</span> Commission</a>
<nav class="links" aria-label="Main"><a href="/">Home</a><a href="/artists.html" aria-current="page">Find an artist</a><a href="/for-artists.html">For artists</a><a class="pill" href="/join.html">Join as an artist</a></nav>
<button class="menu" type="button" aria-expanded="false" aria-label="Open menu">Menu</button></div></header>
${own ? `<div class="ownbar"><div class="wrap"><span>${a.hidden ? 'Your page is hidden from the public.' : 'This is your live page, exactly as visitors see it.'}</span><a class="btn small" href="/account.html">Edit my page</a></div></div>` : ''}
<main>
<section class="hero" style="padding-bottom:clamp(40px,6vw,70px)"><div class="wrap">
  <h1 class="display" style="margin-top:6px">${esc(a.name)}</h1>
  <p class="lead">${esc(a.bio)}</p>
  <p class="muted" style="margin-top:10px">${esc([a.city, a.mediums.join(', ')].filter(Boolean).join(' · '))}</p>
  <div class="tags" style="margin-top:16px">${what.map(w => `<span class="tag">${esc(w)}</span>`).join('')}</div>
  <div class="actions"><a class="btn" href="${sell ? '#order' : '#request'}">${sell ? 'Order a painting' : 'Request a commission'}</a><button class="btn line" type="button" data-share>Share this page</button></div>
  ${socials.length ? `<p class="socials">${socials.map(s => `<a href="${esc(s[1])}" rel="noopener me" target="_blank">${esc(s[0])} ↗</a>`).join('')}</p>` : ''}
</div></section>
<section class="alt"><div class="wrap">
  <div class="gal">${imgs.map((i, n) => `<figure><img src="${i.src}" alt="Painting ${n + 1} by ${esc(a.name)}" loading="${n < 2 ? 'eager' : 'lazy'}"${i.w ? ` width="${i.w}" height="${i.h}"` : ''}></figure>`).join('') || '<p class="muted">Paintings coming soon.</p>'}</div>
</div></section>
${orderForm}
<section><div class="wrap two-col">
  <div>
    <h2 class="headline">Prices</h2>
    ${prices.length ? `<div class="plist">${prices.map(p => `<div><span>${p[0]}</span><b>${money(p[1])}</b></div>`).join('')}</div>
    <p class="muted" style="margin-top:12px">${a.price_mode === 'sqin' && a.extra ? `Each extra person or pet adds ${Math.round(a.extra * 100)}%. ` : ''}Usually finished in ${esc(a.turn)}.${a.rush ? ' Rush orders available.' : ''}</p>` : '<p class="muted">Ask for a quote.</p>'}
  </div>
  <div id="request">
    <h2 class="headline">${sell ? 'Questions first?' : 'Request a commission'}</h2>
    <form class="req" id="req" novalidate>
      <input type="hidden" name="slug" value="${esc(a.slug)}">
      <div class="two"><label>Your name<input class="in" name="name" autocomplete="name" required></label><label>Your email<input class="in" name="email" type="email" autocomplete="email" required></label></div>
      <div class="two"><label>What to paint<select class="in" name="subject">${(what.length ? what : ['Something else']).map(w => `<option>${esc(w)}</option>`).join('')}</select></label>
      <label>Size<select class="in" name="size"><option>Not sure yet</option><option>8 × 10 in</option><option>11 × 14 in</option><option>16 × 20 in</option><option>18 × 24 in</option><option>24 × 36 in</option></select></label></div>
      <label>Tell ${esc(a.name.split(' ')[0])} about your idea<textarea class="in" name="message" rows="5" required placeholder="Who or what, the occasion, and when you need it."></textarea></label>
      <p class="err" id="req-err" hidden></p>
      <button class="btn" type="submit">Send request</button>
      <p class="muted" style="font-size:14px">${esc(a.name)} replies by email. Nothing is charged until you agree on the details.</p>
    </form>
    <p class="ok" id="req-ok" hidden>Thank you! Your request was sent to ${esc(a.name)}. They'll reply to your email.</p>
  </div>
</div></section>
<section class="alt"><div class="wrap center">
  <h2 class="headline">Share ${esc(a.name)}'s work</h2>
  <div class="share" data-url="${esc(url)}" data-title="${esc('Commission a painting from ' + a.name)}">
    <button type="button" class="btn line small" data-share>Share…</button>
    <a class="btn line small" target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=${u}">Facebook</a>
    <a class="btn line small" target="_blank" rel="noopener" href="https://x.com/intent/post?url=${u}&text=${t}">X</a>
    <a class="btn line small" target="_blank" rel="noopener" href="https://pinterest.com/pin/create/button/?url=${u}&media=${im}&description=${t}">Pinterest</a>
    <a class="btn line small" target="_blank" rel="noopener" href="https://www.linkedin.com/sharing/share-offsite/?url=${u}">LinkedIn</a>
    <a class="btn line small" target="_blank" rel="noopener" href="https://wa.me/?text=${t}%20${u}">WhatsApp</a>
    <a class="btn line small" href="mailto:?subject=${t}&body=${u}">Email</a>
    <button type="button" class="btn line small" data-copy>Copy link</button>
  </div>
  <p class="muted" style="font-size:14px;margin-top:10px">For Instagram and TikTok, copy the link and add it to your bio or story.</p>
</div></section>
</main>
<footer class="foot"><div class="wrap"><div class="partner"><span>© 2026 Artists for Commission · A Haven Art House studio</span><span><a href="/artists.html">Find more artists</a> · <a href="/join.html">Join as an artist</a></span></div></div></footer>
<script src="/share.js"></script>${sell ? '<script src="/order.js"></script>' : ''}<script src="/site.js"></script>
</body></html>`;
}

async function image(env, id, created) {
  const r = await env.DB.prepare('SELECT mime, data FROM images WHERE id=? AND created=?').bind(id, created).first();
  if (!r) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(r.data), { headers: { 'content-type': r.mime, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    const dynamic = p.startsWith('/api/') || p.startsWith('/a/') || p.startsWith('/i/');
    if (!dynamic) return env.ASSETS.fetch(req);
    if (!env.DB) return json({ error: 'Accounts are not set up yet.' }, 503);
    try {
      await ensureSchema(env);
      if (p.startsWith('/api/')) return await api(req, env, ctx, url);
      let m = p.match(/^\/i\/(\d+)-(\d+)$/);
      if (m) return await image(env, +m[1], +m[2]);
      m = p.match(/^\/a\/([a-z0-9-]{1,60})\/?$/);
      if (m) {
        const html = await artistPage(req, env, m[1]);
        if (html) return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    } catch (e) {
      console.error(e && e.stack || e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  }
};
