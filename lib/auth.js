'use strict';
/*
 * Local user accounts (data/users.json) with scrypt-hashed passwords,
 * random session tokens kept in memory, and login throttling.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSION_HOURS = +process.env.SESSION_HOURS || 8;
const IDLE_MINUTES = +process.env.SESSION_IDLE_MINUTES || 60;
const MAX_FAILS_USER = 5, MAX_FAILS_IP = 20, LOCK_MINUTES = 15; // an office shares one IP, so the IP limit is higher
const ROLES = ['backoffice', 'admin'];

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [alg, N, r, p, salt, hash] = stored.split('$');
    if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}
// Spend the same time on unknown usernames so they cannot be told apart from wrong passwords.
const DUMMY = hashPassword(crypto.randomBytes(12).toString('hex'));

function passwordProblem(pw, username) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters.';
  if (pw.length > 200) return 'Password is too long.';
  if (username && pw.toLowerCase().includes(username.toLowerCase())) return 'Password must not contain the username.';
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  if (kinds < 3) return 'Use at least three of: lowercase, uppercase, digits, symbols.';
  return null;
}

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return {}; }
}
function saveUsers(users) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
}
const validName = (u) => typeof u === 'string' && /^[a-z0-9._-]{3,40}$/.test(u);

function addUser(username, password, role = 'backoffice', displayName = '') {
  username = String(username || '').toLowerCase().trim();
  if (!validName(username)) throw new Error('Username must be 3–40 characters: lowercase letters, digits, dot, dash or underscore.');
  if (!ROLES.includes(role)) throw new Error('Role must be one of: ' + ROLES.join(', '));
  const prob = passwordProblem(password, username);
  if (prob) throw new Error(prob);
  const users = loadUsers();
  if (users[username]) throw new Error(`User "${username}" already exists.`);
  users[username] = { name: displayName || username, role, hash: hashPassword(password), created: new Date().toISOString(), disabled: false };
  saveUsers(users);
}
// Creates a fixed built-in admin login only if no account with that name exists yet.
// Existing accounts (and any password changed later in Manage users) are never overwritten.
// Bypasses passwordProblem() on purpose so the short seed password can be used.
function ensureSeedAdmin(username, password, displayName) {
  const users = loadUsers();
  if (users[username]) return false;
  users[username] = { name: displayName || username, role: 'admin', hash: hashPassword(password), created: new Date().toISOString(), disabled: false };
  saveUsers(users);
  return true;
}
function setPassword(username, password) {
  const users = loadUsers();
  if (!users[username]) throw new Error(`No user "${username}".`);
  const prob = passwordProblem(password, username);
  if (prob) throw new Error(prob);
  users[username].hash = hashPassword(password);
  users[username].changed = new Date().toISOString();
  saveUsers(users);
  revokeUser(username);
}
function setDisabled(username, disabled) {
  const users = loadUsers();
  if (!users[username]) throw new Error(`No user "${username}".`);
  users[username].disabled = !!disabled;
  saveUsers(users);
  if (disabled) revokeUser(username);
}
function removeUser(username) {
  const users = loadUsers();
  if (!users[username]) throw new Error(`No user "${username}".`);
  delete users[username];
  saveUsers(users);
  revokeUser(username);
}
function setRole(username, role) {
  if (!ROLES.includes(role)) throw new Error('Role must be one of: ' + ROLES.join(', '));
  const users = loadUsers();
  if (!users[username]) throw new Error(`No user "${username}".`);
  users[username].role = role;
  saveUsers(users);
  revokeUser(username); // so the change takes effect immediately, not just at next login
}
function listUsers() {
  const users = loadUsers();
  return Object.entries(users)
    .map(([username, u]) => ({ username, name: u.name, role: u.role, disabled: !!u.disabled, created: u.created, changed: u.changed || null }))
    .sort((a, b) => a.username.localeCompare(b.username));
}

/* ------------------------------------------------------------------ throttling */
const fails = new Map(); // key -> {n, until}
function throttled(key) {
  const f = fails.get(key);
  if (!f) return 0;
  if (f.until && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 60000);
  if (f.until && f.until <= Date.now()) fails.delete(key);
  return 0;
}
function noteFail(key, max) {
  const f = fails.get(key) || { n: 0, until: 0 };
  f.n++;
  if (f.n >= max) { f.until = Date.now() + LOCK_MINUTES * 60000; f.n = 0; }
  fails.set(key, f);
}

/* ------------------------------------------------------------------ sessions */
const sessions = new Map(); // token -> {user, role, name, created, seen, csrf}
function login(username, password, ip) {
  username = String(username || '').toLowerCase().trim();
  const keyU = 'u:' + username, keyI = 'i:' + ip;
  const wait = Math.max(throttled(keyU), throttled(keyI));
  if (wait) return { error: `Too many failed attempts. Try again in ${wait} minute(s).`, status: 429 };
  const users = loadUsers();
  const u = users[username];
  const ok = verifyPassword(String(password || ''), u ? u.hash : DUMMY) && u && !u.disabled;
  if (!ok) { noteFail(keyU, MAX_FAILS_USER); noteFail(keyI, MAX_FAILS_IP); return { error: 'Incorrect username or password.', status: 401 }; }
  fails.delete(keyU);
  const token = crypto.randomBytes(32).toString('base64url');
  const s = { user: username, role: u.role, name: u.name, created: Date.now(), seen: Date.now(), csrf: crypto.randomBytes(24).toString('base64url') };
  sessions.set(token, s);
  return { token, session: s };
}
function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  const now = Date.now();
  if (now - s.created > SESSION_HOURS * 3600000 || now - s.seen > IDLE_MINUTES * 60000) { sessions.delete(token); return null; }
  const users = loadUsers();
  const u = users[s.user];
  if (!u || u.disabled || (u.changed && Date.parse(u.changed) > s.created)) { sessions.delete(token); return null; }
  s.seen = now;
  return s;
}
function logout(token) { sessions.delete(token); }
function revokeUser(username) { for (const [t, s] of sessions) if (s.user === username) sessions.delete(t); }
setInterval(() => { for (const [t] of sessions) getSession(t); }, 10 * 60000).unref();

module.exports = { addUser, ensureSeedAdmin, setPassword, setDisabled, removeUser, setRole, loadUsers, listUsers, login, logout, getSession, passwordProblem, ROLES, SESSION_HOURS, USERS_FILE };
