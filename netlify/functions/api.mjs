// Netlify Function: back-office sign-in, user management and Excel uploads.
// Accounts are kept in Netlify Blobs (passwords are scrypt-hashed). Uploaded data is saved as
// data/<tab>.json in the GitHub repo; Netlify then rebuilds the encrypted dashboards.
import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';
import convert from '../../lib/convert.js';
import tabsLib from '../../lib/tabs.js';

export const config = { path: '/api/*' };

const { processUpload, UploadError } = convert;
const { TABS, byId } = tabsLib;

const MAX_UPLOAD = 5 * 1024 * 1024;          // Netlify functions accept request bodies up to about 6 MB
const SESSION_HOURS = 12;
const ROLES = ['admin', 'backoffice'];
const LOGIN_RE = /^[\w.@-]{3,40}$/;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

const env = (k) => String(process.env[k] || '').trim();
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const store = () => getStore({ name: 'hub', consistency: 'strong' });
const adminLogin = () => env('ADMIN_LOGIN').toLowerCase();

/* ---------- passwords ---------- */
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function checkPw(pw, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}

/* ---------- session tokens (HMAC-signed, expire after SESSION_HOURS) ---------- */
const sign = (payload) => crypto.createHmac('sha256', env('SESSION_SECRET')).update(payload).digest('base64url');
function makeToken(user) {
  const p = Buffer.from(JSON.stringify({ login: user.login, name: user.name, role: user.role, exp: Date.now() + SESSION_HOURS * 36e5 })).toString('base64url');
  return p + '.' + sign(p);
}
function readToken(t) {
  const [p, sig] = String(t || '').split('.');
  if (!p || !sig || !same(sign(p), sig)) return null;
  try {
    const s = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}

/* ---------- accounts ---------- */
const usersOf = async () => (await store().get('users', { type: 'json' })) || [];
const publicUser = (u) => ({ id: u.id, name: u.name, login: u.login, role: u.role });

/* ---------- GitHub storage ---------- */
const REPO = () => env('GITHUB_REPO');                     // "owner/repo"
const BRANCH = () => env('GITHUB_BRANCH') || 'main';
const filePath = (id) => `data/${id}.json`;
async function gh(path, { method = 'GET', body, raw = false } = {}) {
  const headers = {
    Authorization: 'Bearer ' + env('GITHUB_TOKEN'),
    Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'prestige-operations-hub',
  };
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(`https://api.github.com/repos/${REPO()}/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}
async function readCurrent(id) {
  const meta = await gh(`contents/${filePath(id)}?ref=${BRANCH()}`);
  if (meta.status === 404) return { sha: null, data: null };
  if (!meta.ok) throw new Error(`GitHub read failed (${meta.status}). Check GITHUB_TOKEN and GITHUB_REPO.`);
  const { sha } = await meta.json();
  const raw = await gh(`contents/${filePath(id)}?ref=${BRANCH()}`, { raw: true });   // raw works for files over 1 MB too
  if (!raw.ok) throw new Error(`GitHub read failed (${raw.status}).`);
  return { sha, data: JSON.parse(await raw.text()) };
}
async function writeFile(id, data, sha, message) {
  const body = { message, branch: BRANCH(), content: Buffer.from(JSON.stringify(data)).toString('base64') };
  if (sha) body.sha = sha;
  const r = await gh(`contents/${filePath(id)}`, { method: 'PUT', body });
  if (r.status === 409 || r.status === 422) throw Object.assign(new Error('This tab was saved by someone else at the same moment. Wait a minute and upload again.'), { status: 409 });
  if (!r.ok) throw new Error(`GitHub save failed (${r.status}).`);
  return r.json();
}
async function tabStatus(id) {
  const r = await gh(`commits?path=${encodeURIComponent(filePath(id))}&sha=${BRANCH()}&per_page=1`);
  if (!r.ok) return { lastSaved: null, lastBy: null };
  const [c] = await r.json();
  if (!c) return { lastSaved: null, lastBy: null };
  return { lastSaved: c.commit.author.date, lastBy: c.commit.message.split('\n')[0] };
}

/* ---------- actions ---------- */
async function login(req, st) {
  const b = await req.json().catch(() => ({}));
  const name = String(b.login || '').trim().toLowerCase();
  const pass = String(b.password || '');
  const bad = () => json({ error: 'Login ID or password is incorrect.' }, 401);
  if (!LOGIN_RE.test(name)) return bad();
  // Five wrong passwords in a row lock that Login ID for 15 minutes.
  const key = 'throttle/' + name;
  const th = (await st.get(key, { type: 'json' })) || { n: 0, until: 0 };
  if (th.until > Date.now()) return json({ error: 'Too many failed attempts. Try again in 15 minutes.' }, 429);

  let user = null;
  if (adminLogin() && env('ADMIN_PASSWORD') && name === adminLogin() && same(pass, env('ADMIN_PASSWORD'))) {
    user = { login: name, name: 'Admin', role: 'admin' };
  }
  if (!user) {
    const u = (await usersOf()).find((x) => x.login.toLowerCase() === name && checkPw(pass, x.pw));
    if (u) user = { login: u.login, name: u.name, role: u.role };
  }
  if (!user) {
    const n = th.n + 1;
    await st.setJSON(key, { n, until: n >= 5 ? Date.now() + 15 * 60e3 : 0 });
    return bad();
  }
  if (th.n) await st.delete(key);
  return json({ token: makeToken(user), user });
}

async function saveUser(req, st) {
  const b = await req.json().catch(() => ({}));
  const name = String(b.name || '').trim().slice(0, 60);
  const login = String(b.login || '').trim();
  const role = ROLES.includes(b.role) ? b.role : 'backoffice';
  const pw = String(b.password || '');
  const list = await usersOf();
  const old = b.id ? list.find((u) => u.id === b.id) : null;
  if (b.id && !old) return json({ error: 'That user no longer exists.' }, 404);
  if (!name) return json({ error: 'Enter a name.' }, 400);
  if (!LOGIN_RE.test(login)) return json({ error: 'Login ID: 3 to 40 letters, digits or . _ - @' }, 400);
  if (adminLogin() && login.toLowerCase() === adminLogin()) return json({ error: 'That Login ID is reserved.' }, 400);
  if (list.some((u) => u.login.toLowerCase() === login.toLowerCase() && u.id !== b.id)) return json({ error: 'That Login ID is already used.' }, 400);
  if (!old && pw.length < 8) return json({ error: 'Password must be at least 8 characters.' }, 400);
  if (old && pw && pw.length < 8) return json({ error: 'Password must be at least 8 characters.' }, 400);
  const rec = { id: old ? old.id : crypto.randomUUID(), name, login, role, pw: pw ? hashPw(pw) : old.pw };
  await st.setJSON('users', old ? list.map((u) => (u.id === old.id ? rec : u)) : [...list, rec]);
  return json({ user: publicUser(rec) });
}

async function deleteUser(id, st) {
  const list = await usersOf();
  if (!list.some((u) => u.id === id)) return json({ error: 'That user no longer exists.' }, 404);
  await st.setJSON('users', list.filter((u) => u.id !== id));
  return json({ ok: true });   // their current session stays valid until it expires (up to 12 hours)
}

async function upload(req, me, id, url) {
  const tab = byId[id];
  const mode = url.searchParams.get('mode') === 'replace' ? 'replace' : 'merge';
  const dryRun = url.searchParams.get('dryRun') === '1';
  const filename = String(url.searchParams.get('filename') || 'upload.xlsx').replace(/[^\w .()-]/g, '_').slice(0, 120);
  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length) return json({ error: 'The file is empty.' }, 400);
  if (buf.length > MAX_UPLOAD) return json({ error: 'The file is larger than 5 MB. Remove unused sheets or split the file, then try again.' }, 413);
  const cur = await readCurrent(id);
  const { data, report } = processUpload(tab, buf, filename, mode, cur.data);
  if (dryRun) return json({ ok: true, dryRun: true, report });
  await writeFile(id, data, cur.sha, `Upload ${tab.label} (${filename}, ${mode}) by ${me.name}`);
  return json({ ok: true, report });
}

/* ---------- router ---------- */
export default async (req) => {
  if (!env('SESSION_SECRET')) return json({ error: 'Set SESSION_SECRET in Netlify, then redeploy.' }, 500);
  if (!env('GITHUB_TOKEN') || !REPO()) return json({ error: 'Set GITHUB_TOKEN and GITHUB_REPO in Netlify, then redeploy.' }, 500);
  const url = new URL(req.url);
  const [a, b] = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const st = store();
  try {
    if (req.method === 'POST' && a === 'login') return await login(req, st);
    const me = readToken((req.headers.get('authorization') || '').replace(/^Bearer /, ''));
    if (!me) return json({ error: 'Please sign in.' }, 401);
    if (req.method === 'GET' && a === 'me') return json({ user: me });
    if (req.method === 'GET' && a === 'status') {
      const entries = await Promise.all(TABS.map(async (t) => [t.id, await tabStatus(t.id)]));
      return json({ tabs: Object.fromEntries(entries) });
    }
    if (req.method === 'POST' && a === 'upload') {
      if (!byId[b]) return json({ error: 'Unknown dashboard.' }, 404);
      return await upload(req, me, b, url);
    }
    if (me.role !== 'admin') return json({ error: 'Only admins can manage users.' }, 403);
    if (a === 'users' && req.method === 'GET') return json({ users: (await usersOf()).map(publicUser) });
    if (a === 'users' && req.method === 'POST') return await saveUser(req, st);
    if (a === 'users' && req.method === 'DELETE' && b) return await deleteUser(b, st);
    return json({ error: 'Not found.' }, 404);
  } catch (e) {
    if (e instanceof UploadError) return json({ error: e.message, details: e.details }, 400);
    if (e.status === 409) return json({ error: e.message }, 409);
    console.error(e);
    return json({ error: e.message || 'Unexpected error.' }, 500);
  }
};
