#!/usr/bin/env node
/*
 * Builds a static, password-protected copy of the hub for hosting (Netlify or any static host).
 *
 *   SITE_PASSWORD='at least 12 characters' node scripts/build-static.js [outputFolder]
 *
 * Output (default ./dist): index.html (tab landing page), one encrypted page per dashboard,
 * _headers and robots.txt. Each dashboard page is encrypted with AES-256-GCM using a key derived
 * from the password (PBKDF2-SHA256, 600,000 iterations), so the payroll and banking data are not
 * readable in the published files. The browser decrypts a page only after the right password is typed.
 *
 * Reads data/*.json (DATA_DIR overrides the folder) and views/*.html, the same files the local server uses.
 * Optional: DISPLAY_TZ=America/Los_Angeles sets the "Last updated" time zone.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TABS } = require('../lib/tabs');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.cwd(), process.argv[2] || 'dist');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const TZ = process.env.DISPLAY_TZ || undefined;
const PASSWORD = process.env.SITE_PASSWORD || '';
const ITERATIONS = 600000;

if (PASSWORD.length < 12) {
  console.error('Set SITE_PASSWORD to at least 12 characters, then run the build again.');
  process.exit(1);
}

const read = (p) => fs.readFileSync(p, 'utf8');
const safeJSON = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const fmtTime = (d) => d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: TZ });

// The shared theme block is taken from the reporting view so there is one copy to maintain.
const themeSrc = read(path.join(ROOT, 'views', 'reporting.html'));
const THEME = themeSrc.slice(themeSrc.indexOf('<!-- hub-theme:start'), themeSrc.indexOf('<!-- hub-theme:end -->') + '<!-- hub-theme:end -->'.length);
if (!THEME.includes('hubChart')) throw new Error('Theme block not found in views/reporting.html');

function encrypt(plain) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(PASSWORD, salt, ITERATIONS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { s: salt.toString('base64'), i: iv.toString('base64'), c: body.toString('base64'), n: ITERATIONS };
}

function decrypt(payload) { // self-check only: proves the password opens what was written
  const buf = Buffer.from(payload.c, 'base64');
  const key = crypto.pbkdf2Sync(PASSWORD, Buffer.from(payload.s, 'base64'), payload.n, 32, 'sha256');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.i, 'base64'));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8');
}

function renderView(tab) {
  const tpl = read(path.join(ROOT, 'views', tab.id + '.html'));
  const file = path.join(DATA_DIR, tab.id + '.json');
  const data = JSON.parse(read(file));
  const stat = fs.statSync(file);
  const version = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
  const meta = { tab: tab.id, version, updatedAt: stat.mtime.toISOString(), updatedBy: null, updatedText: fmtTime(stat.mtime) };
  return tpl.replace('/*@@META@@*/null', () => safeJSON(meta)).replace('/*@@DATA@@*/', () => safeJSON(data));
}

const LOCK = read(path.join(ROOT, 'static-site', 'lock.html'));
const LANDING = read(path.join(ROOT, 'static-site', 'landing.html'));

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const report = [];
for (const tab of TABS) {
  const html = renderView(tab);
  const payload = encrypt(html);
  if (decrypt(payload) !== html) throw new Error(`Self-check failed for ${tab.id}`);
  const page = LOCK.replace('{{THEME}}', () => THEME).replace('{{PAYLOAD}}', () => safeJSON(payload));
  if (/EmployeeName|rawData|const DATA/.test(page)) throw new Error(`Plain data would be published for ${tab.id}`);
  fs.writeFileSync(path.join(OUT, tab.id + '.html'), page);
  report.push(`${tab.id}.html (${(page.length / 1024).toFixed(0)} KB, encrypted)`);
}

const landing = LANDING.replace('{{THEME}}', () => THEME).replace('/*@@TABS@@*/[]', () => safeJSON(TABS.map((t) => ({ id: t.id, label: t.label }))));
fs.writeFileSync(path.join(OUT, 'index.html'), landing);
fs.writeFileSync(path.join(OUT, '_headers'), [
  '/*',
  '  X-Robots-Tag: noindex, nofollow',
  '  X-Frame-Options: SAMEORIGIN',
  '  X-Content-Type-Options: nosniff',
  '  Referrer-Policy: same-origin',
  '  Cache-Control: no-cache',
  '',
].join('\n'));
fs.writeFileSync(path.join(OUT, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
// Back-office sign-in and upload page: contains no data, the data is only reachable through the API after login.
fs.copyFileSync(path.join(ROOT, 'static-site', 'backoffice.html'), path.join(OUT, 'backoffice.html'));

console.log(`Built ${OUT}`);
console.log('  index.html (landing, no data)');
report.forEach((r) => console.log('  ' + r));
