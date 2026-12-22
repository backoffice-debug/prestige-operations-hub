'use strict';
/*
 * Generic "raw Excel rows  <->  dashboard data" machinery.
 * Each tab (see lib/tabs/*.js) declares its sheets + columns and two functions:
 *   fromData(data) -> { SheetName: [rowObject, ...] }   (used for template download + merging)
 *   toData(rowsBySheet, ctx) -> dashboard data object   (used after every upload)
 */
const { readWorkbook, writeXlsx, serialToISO } = require('./xlsx');
const { detectRaw, applyRaw } = require('./banking_raw');
const { isInventoryReport, parseInventoryReport, applyInventoryRaw } = require('./inventory_raw');

const MS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

class UploadError extends Error {
  constructor(msg, details) { super(msg); this.details = details || []; this.status = 400; }
}

/* ---------------------------------------------------------------- value parsers */
// Dashboards insert some values as HTML, so drop anything that could open a tag ("<b", "</", "<!", "<?").
// A plain "<" before a digit, space or $ (e.g. "Minor (<$20)") is kept.
const clean = (v) => String(v).replace(/<(?=[a-zA-Z\/!?])/g, '').trim();

function parseNum(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  let s = String(v).trim();
  if (!s || s === '-' || s === '—') return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, '').replace(/%$/, '');
  if (!/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(s)) return undefined;
  const n = +s;
  return neg ? -n : n;
}

function parseDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 20000 && v < 80000 ? serialToISO(Math.floor(v)).slice(0, 10) : undefined;
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s); // US style M/D/YYYY
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; }
  const d = new Date(s);
  if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return undefined;
}

function parseTime(v, withSeconds) {
  if (v == null || v === '') return '';
  let secs;
  if (typeof v === 'number') {
    if (v < 0) return undefined;
    secs = Math.round((v % 1) * 86400);
  } else {
    const s = String(v).trim();
    const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*$/i.exec(s);
    if (!m) return undefined;
    let h = +m[1];
    if (m[4]) { const pm = /p/i.test(m[4]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    secs = h * 3600 + +m[2] * 60 + (m[3] ? +m[3] : 0);
  }
  const p = (n) => String(n).padStart(2, '0');
  const t = `${p(Math.floor(secs / 3600) % 24)}:${p(Math.floor(secs / 60) % 60)}`;
  return withSeconds ? `${t}:${p(secs % 60)}` : t;
}

/** month -> 1..12 */
function parseMonth(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') {
    if (v >= 1 && v <= 12 && Number.isInteger(v)) return v;
    if (v > 20000) return +parseDate(v).slice(5, 7);
    return undefined;
  }
  const s = String(v).trim();
  if (/^\d{1,2}$/.test(s) && +s >= 1 && +s <= 12) return +s;
  let m = /^(\d{4})-(\d{1,2})/.exec(s);
  if (m) return +m[2];
  const w = s.toLowerCase().match(/[a-z]+/);
  if (w) { const i = FULL.findIndex((f) => f.startsWith(w[0].slice(0, 3)) && w[0].length >= 3 && f.startsWith(w[0])); if (i >= 0) return i + 1; }
  const d = parseDate(s);
  if (d) return +d.slice(5, 7);
  return undefined;
}
function parseYear(v) {
  if (v == null || v === '') return null;
  const m = /(19|20)\d{2}/.exec(String(v));
  return m ? +m[0] : undefined;
}
function parseCode(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return String(Math.round(v));
  const s = clean(v);
  const m = /^\D{0,12}?(\d{2,})\b/.exec(s);
  return m ? m[1] : s;
}

const TYPES = {
  str: (v) => (v == null || v === '' ? null : clean(typeof v === 'number' ? +v.toFixed(10) : v)),
  text: (v) => (v == null || v === '' ? '' : clean(typeof v === 'number' ? +v.toFixed(10) : v)),
  num: parseNum,
  int: (v) => { const n = parseNum(v); return n == null || n === undefined ? n : Math.round(n); },
  code: parseCode,
  month: parseMonth,
  year: parseYear,
  date: parseDate,
  hm: (v) => parseTime(v, false),
  hms: (v) => parseTime(v, true),
};
const TYPE_HELP = {
  num: 'a number', int: 'a whole number', month: 'a month (e.g. Jan, January, 1 or a date)', year: 'a year',
  date: 'a date (e.g. 2026-10-31 or 10/31/2026)', hm: 'a time (e.g. 09:00 or 9:00 AM)', hms: 'a time (e.g. 09:05:30)', code: 'a store number',
};

/* ---------------------------------------------------------------- reading a workbook into row objects */
function findHeader(rows, sheetDef) {
  let best = { idx: -1, score: 0, map: null };
  const lim = Math.min(rows.length, 15);
  for (let r = 0; r < lim; r++) {
    const cells = (rows[r] || []).map(norm);
    const map = {};
    let score = 0;
    for (const col of sheetDef.cols) {
      const names = [col.h, ...(col.aliases || [])].map(norm);
      const ci = cells.findIndex((c) => c && names.includes(c));
      if (ci >= 0) { map[col.k] = ci; score += col.req ? 2 : 1; }
    }
    if (score > best.score) best = { idx: r, score, map };
  }
  return best;
}

function parseSheetRows(sheetName, rows, def, errors, warnings) {
  const hdr = findHeader(rows, def);
  const missing = def.cols.filter((c) => c.req && hdr.map && hdr.map[c.k] === undefined).map((c) => c.h);
  if (!hdr.map || missing.length) {
    const found = hdr.idx >= 0 ? (rows[hdr.idx] || []).filter((x) => x != null).join(', ') : '(none)';
    errors.push(`Sheet "${sheetName}": missing required column(s): ${missing.join(', ') || def.cols.filter((c) => c.req).map((c) => c.h).join(', ')}. Headers found: ${found}`);
    return null;
  }
  const out = [];
  let skipped = 0;
  for (let r = hdr.idx + 1; r < rows.length; r++) {
    const raw = rows[r] || [];
    if (!raw.some((c) => c != null && String(c).trim() !== '')) continue;
    const obj = {};
    let bad = false, reqBlank = false;
    for (const col of def.cols) {
      const ci = hdr.map[col.k];
      const v = ci === undefined ? null : raw[ci];
      const parsed = TYPES[col.t || 'str'](v);
      if (parsed === undefined) {
        bad = true;
        if (errors.length < 25) errors.push(`Sheet "${sheetName}" row ${r + 1}: "${col.h}" should be ${TYPE_HELP[col.t] || 'valid'} but is "${v}".`);
        continue;
      }
      if (col.req && (parsed == null || parsed === '')) reqBlank = true;
      obj[col.k] = parsed == null ? (col.def !== undefined ? col.def : null) : parsed;
    }
    if (bad) continue;
    if (reqBlank) { skipped++; continue; } // totals / note rows
    out.push(obj);
  }
  if (skipped) warnings.push(`Sheet "${sheetName}": ${skipped} row(s) skipped because a required column was blank (e.g. total or note rows).`);
  return out;
}

function matchSheets(wb, tab, errors) {
  const found = {};
  const used = new Set();
  // 1) by sheet name / alias
  for (const sh of wb.sheets) {
    const n = norm(sh.name);
    const def = tab.sheets.find((d) => !found[d.name] && [d.name, ...(d.aliases || [])].map(norm).includes(n));
    if (def) { found[def.name] = sh; used.add(sh); }
  }
  // 2) by headers (sheet renamed, or a CSV)
  for (const sh of wb.sheets) {
    if (used.has(sh)) continue;
    let best = null;
    for (const def of tab.sheets) {
      if (found[def.name]) continue;
      const h = findHeader(sh.rows, def);
      const reqOk = h.map && def.cols.filter((c) => c.req).every((c) => h.map[c.k] !== undefined);
      if (reqOk && (!best || h.score > best.score)) best = { def, score: h.score };
    }
    if (best) { found[best.def.name] = sh; used.add(sh); }
  }
  const ignored = wb.sheets.filter((s) => !used.has(s) && s.rows.some((r) => r && r.length)).map((s) => s.name);
  if (!Object.keys(found).length) {
    errors.push(`No recognised sheet in this file. Expected sheet(s): ${tab.sheets.map((s) => s.name).join(', ')}. ` +
      `Tip: download the current data as Excel from the upload panel and use it as your template.`);
  }
  return { found, ignored };
}

/* ---------------------------------------------------------------- merging */
function mergeRows(def, oldRows, newRows, mode) {
  if (mode === 'replace' || (!def.period && !def.key)) return { rows: newRows, note: 'replaced' };
  if (def.period) {
    const periods = new Set(newRows.map(def.period));
    const kept = oldRows.filter((r) => !periods.has(def.period(r)));
    const label = (k) => (typeof k === 'number' && k >= 1 && k <= 12 ? MS[k - 1] : /^\d{4}-\d{2}$/.test(k) ? MS[+k.slice(5) - 1] + ' ' + k.slice(0, 4) : k);
    const list = [...periods].sort((a, b) => (typeof a === 'number' ? a - b : String(a).localeCompare(String(b)))).map(label);
    return { rows: [...kept, ...newRows], note: `updated ${list.length === 1 ? 'month' : list.length + ' months'}: ${list.join(', ')}`, periods };
  }
  const idx = new Map(oldRows.map((r, i) => [def.key(r), i]));
  const rows = oldRows.slice();
  let added = 0, updated = 0;
  for (const r of newRows) {
    const k = def.key(r);
    if (idx.has(k)) { rows[idx.get(k)] = r; updated++; } else { idx.set(k, rows.length); rows.push(r); added++; }
  }
  return { rows, note: `${added} added, ${updated} updated` };
}

/**
 * Process an uploaded file for a tab.
 * Returns { data, report } or throws UploadError.
 */
function processUpload(tab, buf, filename, mode, currentData) {
  const errors = [], warnings = [];
  let wb;
  try { wb = readWorkbook(buf, filename); } catch (e) { throw new UploadError(e.message); }
  // Monthly inventory count status workbook (one sheet per district manager).
  if (tab.id === 'inventory' && currentData && isInventoryReport(buf, filename)) {
    try {
      const parsed = parseInventoryReport(buf, filename);
      const r = applyInventoryRaw(currentData, parsed, filename);
      return { data: r.data, report: r.report };
    } catch (e) { throw new UploadError('The file could not be imported. Nothing was changed.', [e.message]); }
  }
  // Raw monthly reconciliation reports (Cash & Card, Progressive, BreadPay) for Banking.
  if (tab.id === 'banking' && currentData) {
    const raw = detectRaw(buf, filename);
    if (raw) {
      try {
        const r = applyRaw(currentData, raw.kind, raw.parsed);
        return { data: r.data, report: { ...r.report, mode: 'raw' } };
      } catch (e) { throw new UploadError('The file could not be imported. Nothing was changed.', [e.message]); }
    }
  }
  const { found, ignored } = matchSheets(wb, tab, errors);
  const parsed = {};
  for (const [name, sh] of Object.entries(found)) {
    const def = tab.sheets.find((d) => d.name === name);
    const rows = parseSheetRows(sh.name, sh.rows, def, errors, warnings);
    if (rows) parsed[name] = { rows, from: sh.name };
  }
  if (errors.length) throw new UploadError('The file could not be imported. Nothing was changed.', errors);

  const current = currentData ? tab.fromData(currentData) : {};
  const merged = {};
  const report = { sheets: [], warnings, ignored, mode };
  const touchedPeriods = {};
  for (const def of tab.sheets) {
    const old = current[def.name] || [];
    if (parsed[def.name]) {
      const res = mergeRows(def, old, parsed[def.name].rows, mode);
      merged[def.name] = res.rows;
      if (res.periods) touchedPeriods[def.name] = res.periods;
      report.sheets.push({ sheet: def.name, from: parsed[def.name].from, uploaded: parsed[def.name].rows.length, total: res.rows.length, note: res.note });
    } else {
      merged[def.name] = old;
    }
  }
  // sheets that are derived from another sheet (e.g. payroll coverage from punches)
  for (const def of tab.sheets) {
    if (!def.derivedFrom || parsed[def.name] || !parsed[def.derivedFrom]) continue;
    const parent = tab.sheets.find((d) => d.name === def.derivedFrom);
    if (mode === 'replace') merged[def.name] = [];
    else if (touchedPeriods[parent.name]) merged[def.name] = merged[def.name].filter((r) => !touchedPeriods[parent.name].has(def.period(r)));
    report.sheets.push({ sheet: def.name, uploaded: 0, total: null, note: `recalculated from ${parent.name}` });
  }
  let data;
  try {
    data = tab.toData(merged, { filename, warnings, previous: currentData });
  } catch (e) {
    if (e instanceof UploadError) throw e;
    throw new UploadError('The file could not be imported. Nothing was changed.', [e.message]);
  }
  for (const s of report.sheets) if (s.total === null) s.total = tab.count ? tab.count(data, s.sheet) : null;
  return { data, report };
}

/** Build the "current data" workbook (also serves as the upload template). */
function exportWorkbook(tab, data) {
  const rowsBy = data ? tab.fromData(data) : {};
  return writeXlsx(tab.sheets.map((def) => ({
    name: def.name,
    header: def.cols.map((c) => c.h),
    rows: (rowsBy[def.name] || []).map((r) => def.cols.map((c) => {
      const v = r[c.k];
      if (c.t === 'month' && typeof v === 'number') return MS[v - 1];
      return v == null ? '' : v;
    })),
  })).concat([{ name: 'How to use', header: ['Sheet', 'What it holds', 'Required columns', 'Update mode'], rows: tab.sheets.map((def) => [
    def.name, def.help || '', def.cols.filter((c) => c.req).map((c) => c.h).join(', '),
    def.period ? 'Add/update months: replaces the months present in your file' : def.key ? 'Add/update: matched on ' + (def.keyLabel || 'key') : 'Always replaced',
  ])}]));
}

module.exports = { processUpload, exportWorkbook, UploadError, MS, norm, TYPES };
