// Operational HUB - API (Netlify Function). Sign-in follows the Operational Excellence project:
//   - The admin account is ADMIN_LOGIN + ADMIN_PASSWORD (Netlify environment variables).
//   - The admin creates back-office logins. Passwords are salted scrypt hashes, kept in Netlify Blobs.
//   - Sessions are signed tokens sent as "Authorization: Bearer ...". Each request re-checks the login.
//   - Anyone can view the dashboards (GET /view/<tab>). Only signed-in staff can upload or change data.
//
// Routes (JSON unless noted):
//   GET  /api/status                       dashboards, and who is signed in (if anyone)
//   POST /api/login                        { username, password } -> { token, user }
//   POST /api/logout
//   POST /api/password                     { current, next } change MY password (staff only)
//   POST /api/upload/<tab>?mode=&filename=&dryRun=1     raw Excel body; .json data files: admin only
//   GET  /api/history/<tab>                earlier versions (for Restore)
//   POST /api/restore/<tab>?name=          make an earlier version current again
//   GET  /api/export/<tab>                 current data as an Excel workbook (binary)
//   GET  /api/users                        admin: list logins
//   POST /api/users                        admin: { username, name, role, password }
//   POST /api/users/<u>/password           admin: { password } reset
//   POST /api/users/<u>/role               admin: { role }
//   POST /api/users/<u>/disabled           admin: { disabled }
//   DELETE /api/users/<u>                  admin: remove a login

import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { promisify } from "node:util";
import convert from "../../lib/convert.js";
import tabsLib from "../../lib/tabs.js";

const scrypt = promisify(crypto.scrypt);
const { processUpload, exportWorkbook, UploadError } = convert;
const { TABS, byId } = tabsLib;

export const config = { path: "/api/*" };

const ADMIN_ID = "#admin";                 // not a valid username, so no staff login can ever match it
const USER_RE = /^[a-z0-9][a-z0-9._@-]{2,39}$/;
const NAME_RE = /^[\p{L}][\p{L} .'\u2019-]{1,39}$/u;
const ROLES = ["admin", "backoffice"];
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_UPLOAD = 5 * 1024 * 1024;        // Netlify functions accept request bodies up to about 6 MB
const KEEP_HISTORY = 30;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };
const THROTTLE_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP_USER = 8;
const MAX_FAILS_PER_USER = 30;
const MAX_FAILS_PW_CHANGE = 8;
const DISPLAY_TZ = process.env.DISPLAY_TZ || "America/Los_Angeles";

const store = () => getStore({ name: "operational-hub", consistency: "strong" });
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const eqBuf = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const normUser = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const cleanName = (v) => (typeof v === "string" ? v.normalize("NFC").replace(/\s+/g, " ").trim() : "");
const nameKeyOf = (n) => n.toLowerCase().replace(/[^\p{L}]/gu, "");
const adminLogin = () => normUser(process.env.ADMIN_LOGIN || "");
const adminConfigured = () => !!(adminLogin() && process.env.ADMIN_PASSWORD);
const adminVersion = () => sha("admin|" + (process.env.ADMIN_PASSWORD || "")).slice(0, 16); // changing ADMIN_PASSWORD signs the admin out
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: DISPLAY_TZ }) : "");
const safeJSON = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

// ---------- passwords ----------
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return { algo: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64"), hash: key.toString("base64") };
}
async function verifyPassword(pw, cred) {
  if (!cred || cred.algo !== "scrypt") return false;
  const want = Buffer.from(cred.hash, "base64");
  const key = await scrypt(pw, Buffer.from(cred.salt, "base64"), want.length, { N: cred.N, r: cred.r, p: cred.p, maxmem: 64 * 1024 * 1024 });
  return eqBuf(key, want);
}
let DUMMY = null; // an unknown login takes as long to reject as a real one
const dummyCheck = async (pw) => { DUMMY = DUMMY || (await hashPassword("not-a-real-password")); await verifyPassword(pw, DUMMY); };
const passwordProblem = (pw) => {
  if (pw.length < MIN_PASSWORD) return `The password must be at least ${MIN_PASSWORD} characters.`;
  if (pw.length > MAX_PASSWORD) return "The password is too long.";
  return null;
};

// ---------- sessions ----------
const sign = (payload) => crypto.createHmac("sha256", process.env.SESSION_SECRET).update(payload).digest();
async function makeToken(subject, version) {
  const p = b64u(JSON.stringify({ u: subject, v: version, exp: Date.now() + TOKEN_TTL_MS }));
  return p + "." + b64u(sign(p));
}
// Returns the signed-in person as { username, name, role, envAdmin }, or null.
async function authenticate(req, s) {
  const h = req.headers.get("authorization") || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : "";
  const [p, sig] = t.split(".");
  if (!p || !sig || !eqBuf(Buffer.from(sig, "base64url"), sign(p))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(p, "base64url").toString()); } catch { return null; }
  if (!data || typeof data.u !== "string" || !(data.exp > Date.now())) return null;
  if (data.u === ADMIN_ID) {
    if (!adminConfigured() || data.v !== adminVersion()) return null;
    return { username: adminLogin(), name: "Admin", role: "admin", envAdmin: true };
  }
  const rec = (await readUsers(s)).find((u) => u.username === data.u);
  if (!rec || rec.disabled || rec.ver !== data.v) return null;
  return { username: rec.username, name: rec.name, role: rec.role, envAdmin: false };
}
// The token payload for a token made from the public side. Keys are returned in the login response as "token".
const tokenFor = async (who) => (who.envAdmin ? makeToken(ADMIN_ID, adminVersion()) : makeToken(who.username, who.ver));

// ---------- accounts (one list in Blobs, updated without losing concurrent writes) ----------
const readUsers = async (s) => (await s.get("users", { type: "json" })) || [];
async function updateJSON(s, key, fn) {
  for (let i = 0; i < 6; i++) {
    const cur = await s.getWithMetadata(key, { type: "json" });
    const next = fn(cur ? cur.data : null);
    const r = cur ? await s.setJSON(key, next, { onlyIfMatch: cur.etag }) : await s.setJSON(key, next, { onlyIfNew: true });
    if (r.modified) return next;
  }
  throw new Error("write-conflict");
}
const publicUser = (u) => ({ username: u.username, name: u.name, role: u.role, disabled: !!u.disabled });

// ---------- brute-force protection (in Blobs, shared by every function instance) ----------
async function isBlocked(s, key, max) {
  const r = await s.get(key, { type: "json" });
  return !!r && Date.now() - r.t < THROTTLE_MS && r.n >= max;
}
async function recordFail(s, key) {
  const now = Date.now();
  let r = await s.get(key, { type: "json" });
  if (!r || now - r.t >= THROTTLE_MS) r = { n: 0, t: now };
  r.n++;
  await s.setJSON(key, r);
}
const clientIp = (req, context) => context?.ip || req.headers.get("x-nf-client-connection-ip") || "unknown";

async function readJson(req) {
  const text = await req.text();
  if (text.length > 64 * 1024) throw new Error("too-large");
  return JSON.parse(text || "{}");
}

// ---------- dashboards ----------
async function tabStatus(s, id, signedIn) {
  const m = (await s.get("meta/" + id, { type: "json" })) || { version: 1, updatedAt: null, updatedBy: null, file: "original dashboard" };
  return {
    id, label: byId[id].label, version: m.version, updatedAt: m.updatedAt, updatedText: fmtTime(m.updatedAt),
    updatedBy: signedIn ? m.updatedBy : null, file: signedIn ? m.file : null,
  };
}
const HIST_KEY = (id) => "histidx/" + id;

// Saves new data for a dashboard: the previous version is kept for Restore.
async function commitData(s, id, data, by, file, report) {
  const current = await s.get("data/" + id, { type: "json" });
  const meta = (await s.get("meta/" + id, { type: "json" })) || { version: 1, updatedAt: null, updatedBy: null, file: "original dashboard" };
  if (current) {
    const name = new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    await s.setJSON("hist/" + id + "/" + name, current);
    let removed = [];
    await updateJSON(s, HIST_KEY(id), (cur) => {
      const idx = Array.isArray(cur) ? cur : [];
      idx.unshift({ name, savedAt: new Date().toISOString(), wasVersion: meta.version, wasUpdatedAt: meta.updatedAt, wasUpdatedBy: meta.updatedBy, wasFile: meta.file });
      removed = idx.splice(KEEP_HISTORY);
      return idx;
    });
    for (const old of removed) await s.delete("hist/" + id + "/" + old.name).catch(() => {});
  }
  await s.setJSON("data/" + id, data);
  await s.setJSON("meta/" + id, { version: meta.version + 1, updatedAt: new Date().toISOString(), updatedBy: by, file, report: report || null });
}

async function upload(req, s, me, id, url) {
  const tab = byId[id];
  const mode = url.searchParams.get("mode") === "replace" ? "replace" : "merge";
  const dryRun = url.searchParams.get("dryRun") === "1";
  const filename = String(url.searchParams.get("filename") || "upload.xlsx").replace(/[^\w .()-]/g, "_").slice(0, 120);
  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length) return json({ error: "The file is empty." }, 400);
  if (buf.length > MAX_UPLOAD) return json({ error: "The file is larger than 5 MB. Remove unused sheets or split the file, then try again." }, 413);

  if (/\.json$/i.test(filename)) {
    // A saved data file (data/<tab>.json), used to load the current data into a new site. Admin only.
    if (me.role !== "admin") return json({ error: "Only admin accounts can load a data file." }, 403);
    let data;
    try { data = JSON.parse(buf.toString("utf8")); } catch { return json({ error: "This is not a valid data file." }, 400); }
    try { tab.fromData(data); } catch { return json({ error: `This data file does not match the ${tab.label} dashboard.` }, 400); }
    const report = { sheets: [{ sheet: "Data file", uploaded: 0, total: null, note: "loaded as saved" }], warnings: [], ignored: [] };
    if (dryRun) return json({ ok: true, dryRun: true, report });
    await commitData(s, id, data, me.name, filename + " (data file)", report);
    return json({ ok: true, report });
  }

  const current = await s.get("data/" + id, { type: "json" });
  const { data, report } = processUpload(tab, buf, filename, mode, current);
  if (dryRun) return json({ ok: true, dryRun: true, report });
  await commitData(s, id, data, me.name, filename, report);
  return json({ ok: true, report });
}

async function history(s, id) {
  const idx = (await s.get(HIST_KEY(id), { type: "json" })) || [];
  const meta = (await s.get("meta/" + id, { type: "json" })) || {};
  return json({
    history: idx.map((h) => ({ ...h, wasUpdatedText: h.wasUpdatedAt ? fmtTime(h.wasUpdatedAt) : "original", savedText: fmtTime(h.savedAt) })),
    current: await tabStatus(s, id, true), lastReport: meta.report || null,
  });
}

async function restore(s, me, id, name) {
  const idx = (await s.get(HIST_KEY(id), { type: "json" })) || [];
  const h = idx.find((x) => x.name === name);
  if (!h || !/^[\w-]+\.json$/.test(name)) return json({ error: "That version is no longer available." }, 404);
  const data = await s.get("hist/" + id + "/" + name, { type: "json" });
  if (!data) return json({ error: "That version could not be read." }, 404);
  await commitData(s, id, data, me.name, "restored version from " + (h.wasUpdatedAt ? fmtTime(h.wasUpdatedAt) : "the original"), null);
  return json({ ok: true, status: await tabStatus(s, id, true) });
}

// ---------- sign-in ----------
async function login(req, s, context) {
  let body;
  try { body = await readJson(req); } catch { return json({ error: "Bad request." }, 400); }
  const name = normUser(body.username);
  const pw = typeof body.password === "string" ? body.password : "";
  const bad = () => json({ error: "Wrong login ID or password." }, 401);
  if (!USER_RE.test(name) || !pw || pw.length > MAX_PASSWORD) { await dummyCheck(pw.slice(0, MAX_PASSWORD)); await sleep(700); return bad(); }
  const ipKey = "throttle/ipuser/" + sha(clientIp(req, context) + "|" + name).slice(0, 32);
  const acctKey = "throttle/user/" + name;
  if ((await isBlocked(s, ipKey, MAX_FAILS_PER_IP_USER)) || (await isBlocked(s, acctKey, MAX_FAILS_PER_USER))) {
    return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
  }
  const fail = async () => { await recordFail(s, ipKey); await recordFail(s, acctKey); await sleep(700); return bad(); };

  if (adminConfigured() && name === adminLogin()) {
    if (!eqBuf(Buffer.from(sha(pw), "hex"), Buffer.from(sha(process.env.ADMIN_PASSWORD), "hex"))) return fail();
    await s.delete(ipKey).catch(() => {});
    const who = { username: adminLogin(), name: "Admin", role: "admin", envAdmin: true };
    return json({ token: await tokenFor(who), user: who });
  }

  const rec = (await readUsers(s)).find((u) => u.username === name);
  if (!rec) { await dummyCheck(pw); return fail(); }
  if (!(await verifyPassword(pw, rec.cred))) return fail();
  if (rec.disabled) return json({ error: "This login is disabled. Ask the administrator." }, 403);
  await s.delete(ipKey).catch(() => {});
  const who = { username: rec.username, name: rec.name, role: rec.role, envAdmin: false, ver: rec.ver };
  return json({ token: await tokenFor(who), user: { username: rec.username, name: rec.name, role: rec.role, envAdmin: false } });
}

async function changeOwnPassword(req, s, me) {
  if (me.envAdmin) return json({ error: "The admin password is set in Netlify (ADMIN_PASSWORD)." }, 400);
  let b;
  try { b = await readJson(req); } catch { return json({ error: "Bad request." }, 400); }
  const cur = typeof b.current === "string" ? b.current : "";
  const next = typeof b.next === "string" ? b.next : "";
  if (!cur) return json({ error: "Enter your current password." }, 400);
  if (!next) return json({ error: "Enter a new password." }, 400);
  const problem = passwordProblem(next);
  if (problem) return json({ error: problem }, 400);
  if (next === cur) return json({ error: "The new password must be different from the current one." }, 400);
  if (cur.length > MAX_PASSWORD) return json({ error: "Current password is incorrect." }, 403);
  const tKey = "throttle/pw/" + me.username;
  if (await isBlocked(s, tKey, MAX_FAILS_PW_CHANGE)) return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
  const rec = (await readUsers(s)).find((u) => u.username === me.username);
  if (!rec) return json({ error: "Account not found." }, 404);
  if (!(await verifyPassword(cur, rec.cred))) { await recordFail(s, tKey); await sleep(700); return json({ error: "Current password is incorrect." }, 403); }
  const cred = await hashPassword(next);
  let updated = null;
  await updateJSON(s, "users", (list) => (Array.isArray(list) ? list : []).map((u) => {
    if (u.username !== me.username) return u;
    updated = { ...u, cred, ver: (u.ver || 1) + 1 };
    return updated;
  }));
  await s.delete(tKey).catch(() => {});
  return json({ ok: true, token: await tokenFor({ username: updated.username, ver: updated.ver }), user: { username: updated.username, name: updated.name, role: updated.role, envAdmin: false } });
}

// ---------- admin: logins ----------
async function manageUsers(req, s, me, parts, method) {
  if (parts.length === 1 && method === "GET") return json({ users: (await readUsers(s)).map(publicUser) });

  if (parts.length === 1 && method === "POST") {
    let b;
    try { b = await readJson(req); } catch { return json({ error: "Bad request." }, 400); }
    const username = normUser(b.username);
    const name = cleanName(b.name);
    const role = ROLES.includes(b.role) ? b.role : "backoffice";
    const pw = typeof b.password === "string" ? b.password : "";
    if (!USER_RE.test(username)) return json({ error: "Login ID: 3 to 40 letters, digits or . _ - @, starting with a letter or digit." }, 400);
    if (adminConfigured() && username === adminLogin()) return json({ error: "That Login ID is reserved." }, 400);
    if (!NAME_RE.test(name) || (name.match(/\p{L}/gu) || []).length < 2) return json({ error: "Enter a name (2 to 40 characters: letters, spaces, dots, hyphens or apostrophes; no numbers)." }, 400);
    const problem = passwordProblem(pw);
    if (problem) return json({ error: problem }, 400);
    const cred = await hashPassword(pw);
    let clash = null;
    await updateJSON(s, "users", (cur) => {
      const list = Array.isArray(cur) ? cur : [];
      if (list.some((u) => u.username === username)) { clash = "That Login ID is already used."; return list; }
      if (list.some((u) => nameKeyOf(u.name) === nameKeyOf(name))) { clash = "That name is already used by another login. Add a surname or an initial."; return list; }
      return [...list, { username, name, role, cred, ver: 1, disabled: false, createdAt: new Date().toISOString() }];
    });
    if (clash) return json({ error: clash }, 409);
    return json({ ok: true });
  }

  const username = normUser(decodeURIComponent(parts[1] || ""));
  if (parts.length === 2 && method === "DELETE") {
    if (username === me.username) return json({ error: "You cannot remove your own login while signed in as it." }, 400);
    let found = false;
    await updateJSON(s, "users", (cur) => { const list = Array.isArray(cur) ? cur : []; found = list.some((u) => u.username === username); return list.filter((u) => u.username !== username); });
    return found ? json({ ok: true }) : json({ error: "That login no longer exists." }, 404);
  }

  if (parts.length === 3 && method === "POST" && ["password", "role", "disabled"].includes(parts[2])) {
    let b;
    try { b = await readJson(req); } catch { return json({ error: "Bad request." }, 400); }
    if (parts[2] === "role" && username === me.username && b.role !== "admin") return json({ error: "You cannot remove your own admin role." }, 400);
    if (parts[2] === "disabled" && username === me.username && b.disabled) return json({ error: "You cannot disable your own login." }, 400);
    let cred = null;
    if (parts[2] === "password") {
      const problem = passwordProblem(typeof b.password === "string" ? b.password : "");
      if (problem) return json({ error: problem }, 400);
      cred = await hashPassword(b.password);
    }
    if (parts[2] === "role" && !ROLES.includes(b.role)) return json({ error: "Unknown role." }, 400);
    let found = false;
    await updateJSON(s, "users", (cur) => (Array.isArray(cur) ? cur : []).map((u) => {
      if (u.username !== username) return u;
      found = true;
      if (parts[2] === "password") return { ...u, cred, ver: (u.ver || 1) + 1 };     // signs that person out everywhere
      if (parts[2] === "role") return { ...u, role: b.role };
      return { ...u, disabled: !!b.disabled, ver: (u.ver || 1) + 1 };                 // disabling signs them out
    }));
    return found ? json({ ok: true }) : json({ error: "That login no longer exists." }, 404);
  }
  return json({ error: "Not found." }, 404);
}

// ---------- router ----------
export default async (req, context) => {
  if (!process.env.SESSION_SECRET) return json({ error: "Set SESSION_SECRET in Netlify, then redeploy." }, 500);
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const parts = route.split("/");
  const method = req.method;
  try {
    const s = store();
    if (route === "status" && method === "GET") {
      const me = await authenticate(req, s);
      const tabs = [];
      for (const t of TABS) tabs.push(await tabStatus(s, t.id, !!me));
      return json({ tabs, user: me ? { username: me.username, name: me.name, role: me.role, envAdmin: me.envAdmin } : null, needsSetup: false });
    }
    if (route === "login" && method === "POST") return await login(req, s, context);
    if (route === "logout" && method === "POST") return json({ ok: true });

    const me = await authenticate(req, s);
    if (!me) return json({ error: "Please sign in again." }, 401);

    if (route === "password" && method === "POST") return await changeOwnPassword(req, s, me);
    if (parts[0] === "upload" && method === "POST" && parts.length === 2) {
      if (!byId[parts[1]]) return json({ error: "Unknown dashboard." }, 404);
      return await upload(req, s, me, parts[1], url);
    }
    if (parts[0] === "history" && method === "GET" && parts.length === 2 && byId[parts[1]]) return await history(s, parts[1]);
    if (parts[0] === "restore" && method === "POST" && parts.length === 2 && byId[parts[1]]) return await restore(s, me, parts[1], url.searchParams.get("name") || "");
    if (parts[0] === "export" && method === "GET" && parts.length === 2 && byId[parts[1]]) {
      const data = await s.get("data/" + parts[1], { type: "json" });
      const buf = exportWorkbook(byId[parts[1]], data);
      const name = `${byId[parts[1]].label}_raw_data_${new Date().toISOString().slice(0, 10)}.xlsx`;
      return new Response(buf, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" } });
    }
    if (parts[0] === "users") {
      if (me.role !== "admin") return json({ error: "Only admin accounts can manage logins." }, 403);
      return await manageUsers(req, s, me, parts, method);
    }
    return json({ error: "Not found." }, 404);
  } catch (err) {
    if (err instanceof UploadError) return json({ error: err.message, details: err.details }, 400);
    if (err && err.message === "too-large") return json({ error: "Request is too large." }, 413);
    console.error("api error:", err && err.message);
    return json({ error: "Unexpected error: " + (err && err.message ? err.message : "unknown") }, 500);
  }
};

