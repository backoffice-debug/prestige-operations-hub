'use strict';
/*
 * Prestige Operations Hub – local server (no npm dependencies).
 *   node server.js            -> http://localhost:3000
 * Environment:
 *   PORT (3000)  HOST (127.0.0.1; use 0.0.0.0 to allow other computers on your network)
 *   COOKIE_SECURE=1 when served over HTTPS   TRUST_PROXY=1 behind a reverse proxy
 *   DATA_DIR (./data)   MAX_UPLOAD_MB (40)   SESSION_HOURS (8)   SESSION_IDLE_MINUTES (60)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const auth = require('./lib/auth');
const { TABS, byId } = require('./lib/tabs');
const { processUpload, exportWorkbook, UploadError } = require('./lib/convert');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const HIST_DIR = path.join(DATA_DIR, 'history');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
const MAX_UPLOAD = (+process.env.MAX_UPLOAD_MB || 40) * 1024 * 1024;
const KEEP_HISTORY = 30;
const TZ = process.env.DISPLAY_TZ || undefined;

/* ------------------------------------------------------------------ storage */
function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
let META = readJSON(META_FILE, {});
for (const t of TABS) if (!META[t.id]) META[t.id] = { version: 1, updatedAt: null, updatedBy: null, file: 'original dashboard' };
const saveMeta = () => writeAtomic(META_FILE, JSON.stringify(META, null, 2));
const dataFile = (id) => path.join(DATA_DIR, id + '.json');
const loadData = (id) => readJSON(dataFile(id), null);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: TZ }) : '');
function audit(entry) {
  fs.appendFile(AUDIT_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', () => {});
}

/* ------------------------------------------------------------------ rendering dashboards */
const viewCache = new Map(); // id -> {version, html, gz, etag}
const safeJSON = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
function renderView(id) {
  const m = META[id];
  const c = viewCache.get(id);
  if (c && c.version === m.version) return c;
  const tpl = fs.readFileSync(path.join(ROOT, 'views', id + '.html'), 'utf8');
  const data = loadData(id);
  if (!data) throw new Error(`No data file for ${id}`);
  const meta = { tab: id, version: m.version, updatedAt: m.updatedAt, updatedBy: m.updatedBy, updatedText: m.updatedAt ? fmtTime(m.updatedAt) : '' };
  const html = tpl.replace('/*@@META@@*/null', () => safeJSON(meta)).replace('/*@@DATA@@*/', () => safeJSON(data));
  const out = { version: m.version, html: Buffer.from(html), gz: zlib.gzipSync(html, { level: 6 }), etag: `"${id}-${m.version}"` };
  viewCache.set(id, out);
  return out;
}

/* ------------------------------------------------------------------ http helpers */
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SEC_HEADERS, ...headers });
  res.end(body);
}
const json = (res, status, obj, headers) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
const isHttps = (req) => process.env.COOKIE_SECURE === '1' || (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto'] === 'https');
const clientIp = (req) => (process.env.TRUST_PROXY === '1' && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
// Deliberately uses the raw socket address, not clientIp()/X-Forwarded-For (which a remote client can claim): this decides
// whether the TCP connection genuinely originates on this machine, for the one-time setup screen.
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

// Built-in admin login. Created automatically on startup if it does not exist yet.
const SEED_ADMIN = { username: 'admin', password: 'Bo@12345', name: 'Admin' };
function sessionCookie(req, token, maxAge) {
  return `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = +req.headers['content-length'] || 0;
    if (len > limit) { reject(Object.assign(new Error(`File is larger than ${limit / 1048576} MB.`), { status: 413 })); req.resume(); return; }
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error(`File is larger than ${limit / 1048576} MB.`), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true; // non-browser clients; still need the session cookie + CSRF token
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
function requireUser(req, res) {
  const s = auth.getSession(cookies(req).sid);
  if (!s) { json(res, 401, { error: 'Please sign in again.' }); return null; }
  if (req.method !== 'GET') {
    const tok = req.headers['x-csrf-token'] || '';
    if (!sameOrigin(req) || tok.length !== s.csrf.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(s.csrf))) {
      json(res, 403, { error: 'Security check failed. Refresh the page and try again.' }); return null;
    }
  }
  return s;
}
function requireAdmin(req, res) {
  const s = requireUser(req, res);
  if (!s) return null;
  if (s.role !== 'admin') { json(res, 403, { error: 'Only admin accounts can manage users.' }); return null; }
  return s;
}
async function readJsonBody(req, res, limit = 10 * 1024) {
  try { return JSON.parse((await readBody(req, limit)).toString('utf8') || '{}'); }
  catch { json(res, 400, { error: 'Bad request.' }); return undefined; }
}
function serveStatic(req, res, file, type) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    const gz = /gzip/.test(req.headers['accept-encoding'] || '');
    send(res, 200, gz ? zlib.gzipSync(buf) : buf, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  });
}
function tabStatus(id) {
  const m = META[id];
  return { id, label: byId[id].label, version: m.version, updatedAt: m.updatedAt, updatedBy: m.updatedBy, updatedText: fmtTime(m.updatedAt), file: m.file };
}

/* ------------------------------------------------------------------ history */
function histIndexFile(id) { return path.join(HIST_DIR, id, 'index.json'); }
function backup(id, reason) {
  const cur = dataFile(id);
  if (!fs.existsSync(cur)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}.json`;
  fs.mkdirSync(path.join(HIST_DIR, id), { recursive: true });
  fs.copyFileSync(cur, path.join(HIST_DIR, id, name));
  const idx = readJSON(histIndexFile(id), []);
  const m = META[id];
  idx.unshift({ name, savedAt: new Date().toISOString(), reason, wasVersion: m.version, wasUpdatedAt: m.updatedAt, wasUpdatedBy: m.updatedBy, wasFile: m.file });
  for (const old of idx.splice(KEEP_HISTORY)) fs.rm(path.join(HIST_DIR, id, old.name), () => {});
  writeAtomic(histIndexFile(id), JSON.stringify(idx, null, 2));
}
function commit(id, data, by, file, report) {
  backup(id, `before ${file === 'restore' ? 'restore' : 'upload'} by ${by}`);
  writeAtomic(dataFile(id), JSON.stringify(data));
  META[id] = { version: META[id].version + 1, updatedAt: new Date().toISOString(), updatedBy: by, file, report };
  saveMeta();
  viewCache.delete(id);
}

/* ------------------------------------------------------------------ routes */
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(req, res, path.join(ROOT, 'public', 'index.html'), 'text/html; charset=utf-8');

  let m;
  if (req.method === 'GET' && (m = /^\/view\/([a-z]+)$/.exec(p)) && byId[m[1]]) {
    const v = renderView(m[1]);
    if (req.headers['if-none-match'] === v.etag) return send(res, 304, '', { ETag: v.etag });
    const gz = /gzip/.test(req.headers['accept-encoding'] || '');
    return send(res, 200, gz ? v.gz : v.html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: v.etag, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  }

  if (req.method === 'GET' && p === '/api/status') {
    const s = auth.getSession(cookies(req).sid);
    const needsSetup = !Object.keys(auth.loadUsers()).length;
    return json(res, 200, { tabs: TABS.map((t) => tabStatus(t.id)), user: s ? { username: s.user, name: s.name, role: s.role } : null, csrf: s ? s.csrf : null, needsSetup });
  }

  if (req.method === 'POST' && p === '/api/setup') {
    // One-time: create the first (admin) account, directly from the login page, before anyone has signed in.
    if (Object.keys(auth.loadUsers()).length) return json(res, 409, { error: 'Setup has already been completed. Please sign in instead.' });
    if (!sameOrigin(req)) return json(res, 403, { error: 'Bad origin.' });
    if (!isLoopback(req) && process.env.ALLOW_REMOTE_SETUP !== '1') {
      return json(res, 403, { error: 'For security, the first admin account can only be created from this computer. Open the app at http://localhost on the machine running the server, or set ALLOW_REMOTE_SETUP=1 if you understand the risk of allowing this over your network.' });
    }
    const body = await readJsonBody(req, res); if (body === undefined) return;
    try {
      auth.addUser(body.username, body.password, 'admin', body.name || '');
    } catch (e) { return json(res, 400, { error: e.message }); }
    const username = String(body.username || '').toLowerCase().trim();
    const r = auth.login(username, body.password, clientIp(req));
    audit({ action: 'setup', user: username, ip: clientIp(req) });
    if (r.error) return json(res, 500, { error: 'Account created, but automatic sign-in failed. Please sign in from the button at top right.' });
    return json(res, 200, { user: { username: r.session.user, name: r.session.name, role: r.session.role }, csrf: r.session.csrf },
      { 'Set-Cookie': sessionCookie(req, r.token, auth.SESSION_HOURS * 3600) });
  }

  if (req.method === 'POST' && p === '/api/login') {
    if (!sameOrigin(req)) return json(res, 403, { error: 'Bad origin.' });
    let body;
    try { body = JSON.parse((await readBody(req, 10 * 1024)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'Bad request.' }); }
    const r = auth.login(body.username, body.password, clientIp(req));
    audit({ action: r.error ? 'login-failed' : 'login', user: String(body.username || '').slice(0, 60), ip: clientIp(req) });
    if (r.error) return json(res, r.status, { error: r.error });
    return json(res, 200, { user: { username: r.session.user, name: r.session.name, role: r.session.role }, csrf: r.session.csrf },
      { 'Set-Cookie': sessionCookie(req, r.token, auth.SESSION_HOURS * 3600) });
  }

  if (req.method === 'POST' && p === '/api/logout') {
    const sid = cookies(req).sid;
    const s = auth.getSession(sid);
    auth.logout(sid);
    if (s) audit({ action: 'logout', user: s.user, ip: clientIp(req) });
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (req.method === 'POST' && (m = /^\/api\/upload\/([a-z]+)$/.exec(p)) && byId[m[1]]) {
    const s = requireUser(req, res); if (!s) return;
    const id = m[1], tab = byId[id];
    const mode = url.searchParams.get('mode') === 'replace' ? 'replace' : 'merge';
    const filename = path.basename(String(url.searchParams.get('filename') || 'upload.xlsx')).replace(/[^\w .()-]/g, '_').slice(0, 120);
    const dryRun = url.searchParams.get('dryRun') === '1';
    let buf;
    try { buf = await readBody(req, MAX_UPLOAD); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    if (!buf.length) return json(res, 400, { error: 'The file is empty.' });
    try {
      const t0 = Date.now();
      const { data, report } = processUpload(tab, buf, filename, mode, loadData(id));
      report.ms = Date.now() - t0;
      if (dryRun) return json(res, 200, { ok: true, dryRun: true, report });
      commit(id, data, s.user, filename, report);
      audit({ action: 'upload', user: s.user, ip: clientIp(req), tab: id, file: filename, mode, bytes: buf.length, sheets: report.sheets, version: META[id].version });
      return json(res, 200, { ok: true, report, status: tabStatus(id) });
    } catch (e) {
      audit({ action: 'upload-rejected', user: s.user, ip: clientIp(req), tab: id, file: filename, error: e.message, details: (e.details || []).slice(0, 5) });
      if (e instanceof UploadError) return json(res, 400, { error: e.message, details: e.details });
      console.error(e);
      return json(res, 500, { error: 'Unexpected error while reading the file: ' + e.message });
    }
  }

  if (req.method === 'GET' && (m = /^\/api\/export\/([a-z]+)$/.exec(p)) && byId[m[1]]) {
    const s = requireUser(req, res); if (!s) return;
    const id = m[1];
    const buf = exportWorkbook(byId[id], loadData(id));
    const name = `${byId[id].label}_raw_data_${new Date().toISOString().slice(0, 10)}.xlsx`;
    audit({ action: 'export', user: s.user, ip: clientIp(req), tab: id });
    return send(res, 200, buf, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  }

  if (req.method === 'GET' && (m = /^\/api\/history\/([a-z]+)$/.exec(p)) && byId[m[1]]) {
    const s = requireUser(req, res); if (!s) return;
    const idx = readJSON(histIndexFile(m[1]), []).map((h) => ({ ...h, wasUpdatedText: h.wasUpdatedAt ? fmtTime(h.wasUpdatedAt) : 'original', savedText: fmtTime(h.savedAt) }));
    return json(res, 200, { history: idx, current: tabStatus(m[1]), lastReport: META[m[1]].report || null });
  }

  if (req.method === 'POST' && (m = /^\/api\/restore\/([a-z]+)$/.exec(p)) && byId[m[1]]) {
    const s = requireUser(req, res); if (!s) return;
    const id = m[1];
    const name = url.searchParams.get('name') || '';
    const idx = readJSON(histIndexFile(id), []);
    const h = idx.find((x) => x.name === name);
    if (!h || !/^[\w-]+\.json$/.test(name)) return json(res, 404, { error: 'That version is no longer available.' });
    const data = readJSON(path.join(HIST_DIR, id, name), null);
    if (!data) return json(res, 404, { error: 'That version could not be read.' });
    commit(id, data, s.user, `restored version from ${h.wasUpdatedAt ? fmtTime(h.wasUpdatedAt) : 'original'}`, null);
    audit({ action: 'restore', user: s.user, ip: clientIp(req), tab: id, name });
    return json(res, 200, { ok: true, status: tabStatus(id) });
  }

  if (req.method === 'GET' && p === '/api/users') {
    const s = requireAdmin(req, res); if (!s) return;
    return json(res, 200, { users: auth.listUsers() });
  }

  if (req.method === 'POST' && p === '/api/users') {
    const s = requireAdmin(req, res); if (!s) return;
    const body = await readJsonBody(req, res); if (body === undefined) return;
    try {
      auth.addUser(body.username, body.password, body.role, body.name || '');
      const username = String(body.username || '').toLowerCase().trim();
      audit({ action: 'user-add', user: s.user, ip: clientIp(req), target: username, role: body.role });
      return json(res, 200, { ok: true, users: auth.listUsers() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (req.method === 'POST' && (m = /^\/api\/users\/([a-z0-9._-]+)\/password$/.exec(p))) {
    const s = requireAdmin(req, res); if (!s) return;
    const body = await readJsonBody(req, res); if (body === undefined) return;
    try {
      auth.setPassword(m[1], body.password);
      audit({ action: 'user-password', user: s.user, ip: clientIp(req), target: m[1] });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (req.method === 'POST' && (m = /^\/api\/users\/([a-z0-9._-]+)\/role$/.exec(p))) {
    const s = requireAdmin(req, res); if (!s) return;
    const body = await readJsonBody(req, res); if (body === undefined) return;
    if (m[1] === s.user && body.role !== 'admin') return json(res, 400, { error: 'You cannot remove your own admin role.' });
    try {
      auth.setRole(m[1], body.role);
      audit({ action: 'user-role', user: s.user, ip: clientIp(req), target: m[1], role: body.role });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (req.method === 'POST' && (m = /^\/api\/users\/([a-z0-9._-]+)\/disabled$/.exec(p))) {
    const s = requireAdmin(req, res); if (!s) return;
    const body = await readJsonBody(req, res); if (body === undefined) return;
    if (m[1] === s.user && body.disabled) return json(res, 400, { error: 'You cannot disable your own account.' });
    try {
      auth.setDisabled(m[1], !!body.disabled);
      audit({ action: body.disabled ? 'user-disable' : 'user-enable', user: s.user, ip: clientIp(req), target: m[1] });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (req.method === 'DELETE' && (m = /^\/api\/users\/([a-z0-9._-]+)$/.exec(p))) {
    const s = requireAdmin(req, res); if (!s) return;
    if (m[1] === s.user) return json(res, 400, { error: 'You cannot remove your own account while signed in as it.' });
    try {
      auth.removeUser(m[1]);
      audit({ action: 'user-remove', user: s.user, ip: clientIp(req), target: m[1] });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (req.method === 'GET' && p === '/favicon.ico') return send(res, 204, '');
  send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
}

/* ------------------------------------------------------------------ start */
// While the app's own code (not your data) is still being updated from one copy to the next, each updated copy
// should offer a fresh "Set up admin account" screen rather than keep the previous login around. We fingerprint
// the app's own source files and compare to the fingerprint from the last run; a change means these files were
// replaced with an updated copy, so any existing login is cleared (uploaded dashboard data is never touched).
function appFingerprint() {
  const files = ['server.js', 'lib/auth.js', 'lib/convert.js', 'lib/tabs.js', 'lib/xlsx.js', 'public/index.html'];
  const h = crypto.createHash('sha256');
  for (const f of files) { try { h.update(fs.readFileSync(path.join(ROOT, f))); } catch { /* file missing: ignore */ } }
  return h.digest('hex');
}
function resetLoginsIfAppUpdated() {
  if (process.env.KEEP_LOGINS_ACROSS_UPDATES === '1') return;
  const verFile = path.join(DATA_DIR, 'app-version.txt');
  const fp = appFingerprint();
  let prev = null;
  try { prev = fs.readFileSync(verFile, 'utf8').trim(); } catch { /* first run */ }
  if (prev && prev !== fp && fs.existsSync(auth.USERS_FILE)) {
    fs.unlinkSync(auth.USERS_FILE);
    console.log('\n  This app\'s files were updated since the last run — the previous login has been reset.');
    console.log('  Open the app and use "Set up admin account" to create a new one. (Your uploaded dashboard data is untouched.)\n');
  }
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(verFile, fp); } catch { /* non-fatal */ }
}

if (require.main === module) {
  for (const t of TABS) if (!fs.existsSync(dataFile(t.id))) console.warn(`  Warning: data/${t.id}.json is missing – that tab will show an error until data is uploaded.`);
  resetLoginsIfAppUpdated();
  // Built-in admin login: created on startup if missing, so it is available after every update.
  if (auth.ensureSeedAdmin(SEED_ADMIN.username, SEED_ADMIN.password, SEED_ADMIN.name)) console.log(`\n  Built-in admin login created: ID "${SEED_ADMIN.username}"`);
  if (!Object.keys(auth.loadUsers()).length) console.log('\n  No accounts yet. Open the app and use "Set up admin account" on the sign-in page to create the first one.\n');
  saveMeta();
  http.createServer((req, res) => {
    handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Server error.' }); });
  }).listen(PORT, HOST, () => {
    console.log(`  Prestige Operations Hub running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    if (HOST === '0.0.0.0') console.log('  (listening on all network interfaces)');
  });
}

module.exports = { handle };
