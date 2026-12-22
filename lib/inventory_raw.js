'use strict';
// Reads the monthly "Inventory Count Status" workbook (one sheet per district manager)
// and turns it into the Inventory dashboard's data model.

const { readWorkbook } = require('./xlsx');

const MS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Sheet name -> district manager name (as it appears in the dashboard's data).
const SHEET_DM = { paola: 'Paola', 'sac district': 'Daniel Jimenez', kayden: 'Kayden' };

// Comment text -> dashboard outcome. Order matters: the first rule that matches wins.
// Outcomes that are not in the standard four are kept with their own label and counted,
// but are not shown in the outcome chart.
const OUTCOME_RULES = [
  [/sold/i, 'Sold'],
  [/stolen|missing|removed/i, 'Missing / Removed'],
  [/transferred/i, 'Transferred to another store'],
  [/ceva/i, 'Returned to Ceva'],
  [/\bsam\b|office/i, 'With Sam / Office'],
  [/in store|found|demo is in/i, 'Found in store'],
];

function outcomeFor(comment) {
  const c = String(comment || '');
  for (const [re, label] of OUTCOME_RULES) if (re.test(c)) return label;
  return 'Found in store';
}

function monthOf(v) {
  const s = String(v == null ? '' : v).trim();
  const i = MS.findIndex((m) => m.toLowerCase() === s.toLowerCase());
  return i >= 0 ? MS[i] : null;
}

function storeOf(v) {
  const m = String(v == null ? '' : v).match(/^\s*(\d{3})\b/);
  return m ? m[1] : null;
}

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

// Is this workbook an inventory count status report?
function isInventoryReport(buf, filename) {
  let wb;
  try { wb = readWorkbook(buf, filename); } catch { return false; }
  return wb.sheets.some((s) => s.rows.slice(0, 3).some((r) => String((r || [])[0] || '').toUpperCase().includes('INVENTORY COUNT STATUS')));
}

// Returns { dms: [{ name, stores: {s: storeName?}, V: [...] }], months: [...], warnings: [] }
function parseInventoryReport(buf, filename) {
  const wb = readWorkbook(buf, filename);
  const dms = new Map();
  const months = new Set();
  const warnings = [];
  for (const sh of wb.sheets) {
    const dmName = SHEET_DM[sh.name.trim().toLowerCase()];
    if (!dmName) { warnings.push(`Sheet "${sh.name}" was not recognised as a district sheet and was skipped.`); continue; }
    const hi = sh.rows.findIndex((r) => r && String(r[0]).trim().toLowerCase() === 'month' && String(r[1]).trim().toLowerCase() === 'location');
    if (hi < 0) { warnings.push(`Sheet "${sh.name}" has no "Month / Location" header row and was skipped.`); continue; }
    const dm = dms.get(dmName) || { name: dmName, stores: new Set(), V: [] };
    dms.set(dmName, dm);
    for (const r of sh.rows.slice(hi + 1)) {
      if (!r) continue;
      const mo = monthOf(r[0]); const s = storeOf(r[1]);
      if (!mo || !s) continue; // repeated header rows, blank rows
      months.add(mo);
      dm.stores.add(s);
      const product = String(r[2] == null ? '' : r[2]).trim();
      if (/^no variances found$/i.test(product)) continue; // clean store-month: nothing to list
      const comment = String(r[5] == null ? '' : r[5]).trim();
      const imei = String(r[3] == null ? '' : r[3]).trim();
      const status = String(r[6] == null ? '' : r[6]).trim();
      dm.V.push([mo, s, product, imei === '-' ? '' : imei, comment === '-' ? '' : comment, outcomeFor(comment), /^not/i.test(status) ? 'Not Accurate' : 'Accurate', num(r[7]), num(r[4])]);
    }
  }
  const ordered = MS.filter((m) => months.has(m));
  return {
    dms: [...dms.values()].map((d) => ({ name: d.name, stores: [...d.stores].sort(), V: d.V })),
    months: ordered,
    warnings,
  };
}

module.exports = { isInventoryReport, parseInventoryReport, outcomeFor, SHEET_DM, MS };

// Applies an inventory count report to the dashboard data. Every month in the file replaces
// that month's variances for the district managers in the file; other months are kept.
function applyInventoryRaw(current, parsed, filename) {
  const data = JSON.parse(JSON.stringify(current));
  const fileMonths = new Set(parsed.months);
  const report = { sheets: [], warnings: parsed.warnings.slice(), ignored: [], mode: 'raw' };
  for (const nd of parsed.dms) {
    let od = data.D.find((x) => x.name === nd.name);
    if (!od) {
      report.warnings.push(`District manager "${nd.name}" is not in the dashboard yet and was not added.`);
      continue;
    }
    const before = od.V.filter((v) => fileMonths.has(v[0])).length;
    od.V = od.V.filter((v) => !fileMonths.has(v[0])).concat(nd.V);
    report.sheets.push({ sheet: 'Variances', from: `${filename} (${nd.name})`, uploaded: nd.V.length, total: od.V.length, note: `replaced ${before} row(s) for ${parsed.months.join(', ')}` });
  }
  const cur = data.months || [];
  const allMonths = [...new Set([...cur, ...parsed.months])];
  data.months = MS.filter((m) => allMonths.includes(m));
  data.year = data.year || 2026;
  for (const d of data.D) d.V.sort((a, b) => MS.indexOf(a[0]) - MS.indexOf(b[0]) || String(a[1]).localeCompare(String(b[1])));
  return { data, report };
}

module.exports.applyInventoryRaw = applyInventoryRaw;
