import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const E = process.env, here = path.dirname(fileURLToPath(import.meta.url));
const BASE = (E.CSS_BASE || 'https://www.cssdeals.com').replace(/\/$/, '');
const PORT = +E.PORT || 3000, DATA = E.DATA_DIR || path.join(here, 'data');
const CUR = E.CURRENCY_SYMBOL ?? '¥', MAX_PAGES = +E.MAX_PAGES || 30, BASELINE_PAGES = +E.BASELINE_PAGES || 25;
// Only Discord webhook URLs are accepted (prevents SSRF). WEBHOOK_ALLOW_ANY is for automated tests only.
const HOOK_RE = E.WEBHOOK_ALLOW_ANY ? /^https?:\/\/\S+$/ : /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
fs.mkdirSync(DATA, { recursive: true });
const secret = (n, gen) => { const f = path.join(DATA, n); if (!fs.existsSync(f)) fs.writeFileSync(f, gen(), { mode: 0o600 }); return fs.readFileSync(f, 'utf8').trim(); };
const ADMIN = E.ADMIN_TOKEN || secret('admin_token', () => crypto.randomBytes(18).toString('hex'));
const KEY = crypto.createHash('sha256').update(secret('secret.key', () => crypto.randomBytes(32).toString('hex'))).digest();
const enc = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const b = Buffer.concat([c.update(s, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); };
const dec = s => { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };

const db = new DatabaseSync(path.join(DATA, 'monitor.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS products(id TEXT PRIMARY KEY,title TEXT,image TEXT,price REAL,cat INTEGER,platform TEXT,url TEXT,first_seen INTEGER,baseline INTEGER,is_new INTEGER);
CREATE INDEX IF NOT EXISTS pf ON products(first_seen);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY,name TEXT,parent_id INTEGER,enabled INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
CREATE TABLE IF NOT EXISTS scans(id INTEGER PRIMARY KEY,started INTEGER,finished INTEGER,kind TEXT,status TEXT,pages INTEGER DEFAULT 0,found INTEGER DEFAULT 0,fresh INTEGER DEFAULT 0,error TEXT);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,ts INTEGER,level TEXT,msg TEXT);
CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY,product_id TEXT UNIQUE,status TEXT,attempts INTEGER DEFAULT 0,next_try INTEGER DEFAULT 0,last_error TEXT,created INTEGER,sent_at INTEGER);`);
const all = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const get = (k, d = '') => one('SELECT v FROM settings WHERE k=?', k)?.v ?? d;
const set = (k, v) => run('INSERT OR REPLACE INTO settings VALUES(?,?)', k, String(v));
const clean = m => String(m).replace(/https?:\/\/\S*webhooks\/\S+/g, '[webhook]');
const log = (level, msg) => { msg = clean(msg); run('INSERT INTO logs(ts,level,msg) VALUES(?,?,?)', Date.now(), level, msg); console.log(`[${level}] ${msg}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
run("UPDATE scans SET status='interrupted',finished=? WHERE status='running'", Date.now());

// ---------- CSSDeals API ----------
async function getJson(p, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(BASE + p, { headers: { 'User-Agent': 'CSSDealsMonitor/1.0 (personal use)', Accept: 'application/json', Referer: BASE + '/' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.code !== 0) throw new Error(`API code ${j.code} ${j.msg || ''}`);
      return j.data;
    } catch (e) { if (i >= tries) throw e; await sleep(2000 * 2 ** i); }
  }
}
const ent = { amp: '&', quot: '"', lt: '<', gt: '>', nbsp: ' ', ccedil: 'ç', atilde: 'ã', aacute: 'á', eacute: 'é', ecirc: 'ê', iacute: 'í', oacute: 'ó', otilde: 'õ', uacute: 'ú', agrave: 'à', acirc: 'â', ocirc: 'ô' };
const unesc = s => String(s || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, g) => g[0] === '#' ? String.fromCodePoint(g[1].toLowerCase() === 'x' ? parseInt(g.slice(2), 16) : +g.slice(1)) : ent[g] ?? m);
const flat = (n, o = []) => { for (const c of n || []) { o.push(c); flat(c.children, o); } return o; };
const http_ = u => /^https?:\/\//.test(u || '');
function parse(r) {
  const sku = (r.skus || [])[0] || {}, price = parseFloat(sku.price); // "62.50JS:62.5" -> 62.5
  const link = String(r.sourceLink || '').split('&sku=')[0].replace(/^http:\/\/cssdeals\.com/, BASE);
  return { id: String(r.id), title: unesc(r.title).trim(), image: http_(sku.image) ? sku.image : '', price: isNaN(price) ? null : price, cat: +r.categoryId || 0,
    platform: r.salePlatform == 1 ? '1688' : r.salePlatform == 2 ? 'Taobao' : 'Other', url: http_(link) ? link : `${BASE}/product-detail.html?itemid=${r.id}` };
}

// ---------- Scanner ----------
let scanning = false;
async function scan(kind = 'scheduled') {
  if (scanning) return { skipped: true };
  scanning = true;
  const sid = Number(run('INSERT INTO scans(started,kind,status) VALUES(?,?,?)', Date.now(), kind, 'running').lastInsertRowid);
  let pages = 0, found = 0, fresh = 0;
  try {
    log('info', `Scan started (${kind})`);
    const tree = flat(await getJson('/api/category/tree'));
    if (!tree.length) throw new Error('Category tree is empty - site structure may have changed');
    for (const c of tree) run('INSERT INTO categories(id,name,parent_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,parent_id=excluded.parent_id', +c.id, c.name, +c.parentId || 0);
    const baseline = !get('baseline_done');
    for (let p = 1; p <= (baseline ? BASELINE_PAGES : MAX_PAGES); p++) {
      const recs = (await getJson(`/api/product?fields=1&page=${p}&pageSize=20`))?.records;
      if (!Array.isArray(recs) || (p === 1 && !recs.length)) throw new Error('Unexpected product response - site structure may have changed');
      pages++; let known = 0;
      for (const r of recs) {
        if (!r || !/^\d+$/.test(String(r.id)) || !r.title) throw new Error('Product record without id/title - site structure may have changed');
        const x = parse(r); found++;
        if (one('SELECT 1 x FROM products WHERE id=?', x.id)) { known++; continue; }
        const on = (one('SELECT enabled FROM categories WHERE id=?', x.cat) ?? { enabled: 1 }).enabled;
        const isNew = baseline ? 0 : 1;
        run('INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?)', x.id, x.title, x.image, x.price, x.cat, x.platform, x.url, Date.now(), baseline ? 1 : 0, isNew && on ? 1 : 0);
        if (!baseline) { fresh++; log('info', `New product: ${x.title.slice(0, 80)} (${x.id})`); if (on) enqueue(x.id); }
      }
      if (!baseline && known === recs.length) break; // reached products we already have
      if (recs.length < 20) break;
      await sleep(1000);
    }
    if (baseline) { set('baseline_done', '1'); log('info', `Baseline created (${found} products, no notifications sent)`); }
    run("UPDATE scans SET status='ok',finished=?,pages=?,found=?,fresh=? WHERE id=?", Date.now(), pages, found, fresh, sid);
    set('last_success', Date.now()); set('last_error', '');
    log('info', `Scan completed: ${pages} pages, ${fresh} new`);
  } catch (e) {
    run("UPDATE scans SET status='error',finished=?,pages=?,found=?,fresh=?,error=? WHERE id=?", Date.now(), pages, found, fresh, clean(e.message), sid);
    set('last_error', clean(e.message)); log('error', 'Scan failed: ' + e.message);
  } finally { scanning = false; }
  pump(); return { ok: true };
}

// ---------- Discord queue ----------
const hook = () => { try { return get('webhook') ? dec(get('webhook')) : null; } catch { return null; } };
const cname = id => one('SELECT name FROM categories WHERE id=?', id)?.name || '—';
function enqueue(id, force = false) {
  if (!hook() || (!force && get('notify', '1') !== '1')) return false;
  run(`INSERT INTO queue(product_id,status,created) VALUES(?,'pending',?) ON CONFLICT(product_id) DO UPDATE SET status='pending',attempts=0,next_try=0,last_error=NULL WHERE ?`, id, Date.now(), force ? 1 : 0);
  return true;
}
const embed = p => ({ username: 'CSSDeals Monitor', embeds: [{ title: '🆕 NEW PRODUCT DETECTED!', description: `**${p.title.slice(0, 300)}**`, url: p.url, color: 0x5865f2,
  ...(p.image ? { image: { url: p.image } } : {}), timestamp: new Date(p.first_seen).toISOString(), footer: { text: 'CSSDeals Monitor' },
  fields: [{ name: 'Category', value: cname(p.cat), inline: true }, { name: 'Price', value: p.price == null ? 'N/A' : CUR + p.price.toFixed(2), inline: true }, { name: 'Marketplace', value: p.platform, inline: true },
    { name: 'Discovered', value: `<t:${Math.floor(p.first_seen / 1000)}:F>` }, { name: 'Link', value: `[🔗 VIEW PRODUCT](${p.url})` }] }] });
async function post(url, body) {
  try {
    const r = await fetch(url + '?wait=true', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (r.ok) return { ok: true };
    const retry = r.status === 429 ? (await r.json().catch(() => ({}))).retry_after : 0;
    return { ok: false, status: r.status, retry, error: 'Discord HTTP ' + r.status };
  } catch (e) { return { ok: false, error: 'Network error: ' + e.name }; }
}
let sending = false;
async function pump() {
  if (sending) return; sending = true;
  try {
    const url = hook(); if (!url) return;
    for (;;) {
      const j = one(`SELECT q.id qid,q.attempts,p.* FROM queue q JOIN products p ON p.id=q.product_id WHERE q.status='pending' AND q.next_try<=? ORDER BY q.id LIMIT 1`, Date.now());
      if (!j) break;
      const r = await post(url, embed(j)), a = j.attempts + 1;
      if (r.ok) { run("UPDATE queue SET status='sent',attempts=?,sent_at=?,last_error=NULL WHERE id=?", a, Date.now(), j.qid); log('info', `Discord notification sent: ${j.title.slice(0, 60)}`); }
      else {
        const dead = a >= 8 && r.status !== 429, wait = r.status === 429 ? Math.ceil((r.retry || 5) * 1000) : Math.min(3600e3, 30e3 * 2 ** a);
        run('UPDATE queue SET status=?,attempts=?,next_try=?,last_error=? WHERE id=?', dead ? 'failed' : 'pending', a, Date.now() + wait, r.error, j.qid);
        log('error', `Notification failed (${r.error}), attempt ${a}${dead ? ', giving up' : ', retry in ' + Math.round(wait / 1000) + 's'}`);
      }
      await sleep(1200);
    }
  } finally { sending = false; }
}
setInterval(pump, 5000);

// ---------- Scheduler ----------
let timer;
function schedule() {
  clearTimeout(timer);
  if (get('monitoring', '1') !== '1') return set('next_scan', '');
  const due = Math.max(Date.now() + 1000, +get('last_start', 0) + +get('interval', 5) * 60000);
  set('next_scan', due);
  timer = setTimeout(async () => { set('last_start', Date.now()); await scan(); schedule(); }, due - Date.now());
}

// ---------- HTTP API ----------
const send = (res, c, o) => { res.writeHead(c, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const fails = new Map();
function auth(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress, f = fails.get(ip) || { n: 0, t: 0 };
  if (Date.now() - f.t > 15 * 60e3) f.n = 0;
  if (f.n >= 10) return false;
  const a = Buffer.from(String(req.headers['x-admin-token'] || '')), b = Buffer.from(ADMIN);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  fails.set(ip, { n: f.n + 1, t: Date.now() }); return false;
}
const body = req => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > 10000) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(new Error('bad json')); } }); });
const n = (s, ...a) => one(s, ...a).n;
function products(u) {
  const w = ['1=1'], a = [], g = k => u.searchParams.get(k);
  if (g('new') === '1') w.push('p.baseline=0');
  if (g('q')) { w.push('p.title LIKE ?'); a.push('%' + g('q') + '%'); }
  if (+g('category')) { w.push('p.cat=?'); a.push(+g('category')); }
  const ord = { old: 'p.first_seen ASC,p.id ASC', pa: 'p.price ASC', pd: 'p.price DESC' }[g('sort')] || 'p.first_seen DESC,p.id DESC';
  const lim = Math.min(100, +g('limit') || 40), off = Math.max(0, +g('offset') || 0);
  return { total: n(`SELECT COUNT(*) n FROM products p WHERE ${w.join(' AND ')}`, ...a),
    items: all(`SELECT p.*,c.name category,q.status notif FROM products p LEFT JOIN categories c ON c.id=p.cat LEFT JOIN queue q ON q.product_id=p.id WHERE ${w.join(' AND ')} ORDER BY ${ord} LIMIT ? OFFSET ?`, ...a, lim, off) };
}
const settings = () => ({ interval: +get('interval', 5), monitoring: get('monitoring', '1') === '1', notify: get('notify', '1') === '1', webhookConfigured: !!get('webhook'), webhookMasked: get('webhook') ? 'https://discord.com/api/webhooks/••••••••' : '' });
async function api(req, res, u) {
  const m = req.method, p = u.pathname, b = m === 'POST' ? await body(req) : {}, id = p.split('/')[3];
  if (p === '/api/overview') {
    const d = new Date(); d.setHours(0, 0, 0, 0); const last = one('SELECT status FROM scans ORDER BY id DESC LIMIT 1')?.status;
    return send(res, 200, { cur: CUR, baseline: !!get('baseline_done'), total: n('SELECT COUNT(*) n FROM products'), today: n('SELECT COUNT(*) n FROM products WHERE baseline=0 AND first_seen>=?', +d),
      week: n('SELECT COUNT(*) n FROM products WHERE baseline=0 AND first_seen>=?', Date.now() - 7 * 864e5), categories: n('SELECT COUNT(*) n FROM categories WHERE enabled=1'),
      scansOk: n("SELECT COUNT(*) n FROM scans WHERE status='ok'"), sent: n("SELECT COUNT(*) n FROM queue WHERE status='sent'"),
      status: get('monitoring', '1') !== '1' ? 'Paused' : last === 'error' ? 'Error' : 'Running', lastSuccess: +get('last_success', 0), nextScan: +get('next_scan', 0) || 0, lastError: get('last_error'), scanning,
      recent: all('SELECT p.*,c.name category FROM products p LEFT JOIN categories c ON c.id=p.cat WHERE p.baseline=0 ORDER BY p.first_seen DESC,p.id DESC LIMIT 8'), logs: all('SELECT * FROM logs ORDER BY id DESC LIMIT 8') });
  }
  if (p === '/api/products' && m === 'GET') return send(res, 200, products(u));
  if (p === '/api/products/seen' && m === 'POST') { run('UPDATE products SET is_new=0'); return send(res, 200, { ok: true }); }
  if (/^\/api\/products\/\d+\/notify$/.test(p) && m === 'POST') {
    if (!one('SELECT 1 x FROM products WHERE id=?', id)) return send(res, 404, { error: 'not found' });
    if (!enqueue(id, true)) return send(res, 400, { error: 'Configure a Discord webhook first' });
    pump(); return send(res, 200, { ok: true });
  }
  if (p === '/api/categories' && m === 'GET') return send(res, 200, all('SELECT c.*,(SELECT COUNT(*) FROM products WHERE cat=c.id) products FROM categories c ORDER BY parent_id,name'));
  if (/^\/api\/categories\/\d+$/.test(p) && m === 'POST') { run('UPDATE categories SET enabled=? WHERE id=?', b.enabled ? 1 : 0, +id); return send(res, 200, { ok: true }); }
  if (p === '/api/settings' && m === 'GET') return send(res, 200, settings());
  if (p === '/api/settings' && m === 'POST') {
    if (b.interval !== undefined) { if (!Number.isInteger(b.interval) || b.interval < 1 || b.interval > 1440) return send(res, 400, { error: 'Interval must be 1-1440 minutes' }); set('interval', b.interval); }
    if (typeof b.monitoring === 'boolean') set('monitoring', b.monitoring ? 1 : 0);
    if (typeof b.notify === 'boolean') set('notify', b.notify ? 1 : 0);
    if (b.clearWebhook) set('webhook', '');
    if (typeof b.webhook === 'string' && b.webhook) { if (!HOOK_RE.test(b.webhook.trim())) return send(res, 400, { error: 'Not a valid Discord webhook URL' }); set('webhook', enc(b.webhook.trim())); log('info', 'Discord webhook updated'); }
    schedule(); pump(); return send(res, 200, settings());
  }
  if (p === '/api/webhook/test' && m === 'POST') {
    const url = hook(); if (!url) return send(res, 400, { error: 'No webhook saved' });
    const r = await post(url, { username: 'CSSDeals Monitor', embeds: [{ title: '✅ Webhook test', description: 'Your CSSDeals Monitor is connected.', color: 0x22c55e }] });
    return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: r.error });
  }
  if (p === '/api/scan' && m === 'POST') { if (scanning) return send(res, 409, { error: 'A scan is already running' }); set('last_start', Date.now()); scan('manual').then(schedule); return send(res, 202, { ok: true }); }
  if (p === '/api/scans') return send(res, 200, all('SELECT * FROM scans ORDER BY id DESC LIMIT 50'));
  if (p === '/api/logs') return send(res, 200, all('SELECT * FROM logs ORDER BY id DESC LIMIT 200'));
  if (p === '/api/notifications') return send(res, 200, all('SELECT q.*,p.title,p.image FROM queue q JOIN products p ON p.id=q.product_id ORDER BY q.id DESC LIMIT 100'));
  return send(res, 404, { error: 'not found' });
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (!u.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      return res.end(fs.readFileSync(path.join(here, 'public/index.html')));
    }
    if (!auth(req)) return send(res, 401, { error: 'unauthorized' });
    await api(req, res, u);
  } catch (e) { log('error', 'API error: ' + e.message); send(res, 500, { error: 'Server error' }); }
}).listen(PORT, () => { console.log(`Dashboard: http://localhost:${PORT}\nAdmin token: ${ADMIN}`); log('info', 'Monitoring service started'); schedule(); pump(); });
process.on('unhandledRejection', e => log('error', 'Unhandled: ' + (e?.message || e)));
