'use strict';
// Parses the monthly raw reconciliation workbooks (Cash & Card, Progressive, BreadPay)
// into the Banking dashboard's data model. Layouts differ between months, so columns are
// located by header name, not by position.

const { readWorkbook } = require('./xlsx');

const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = String(v == null ? '' : v).replace(/[$,\s]/g, '');
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : 0;
};
const has = (v) => v !== null && v !== undefined && String(v).trim() !== '';
const norm = (v) => String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');

// "371: Spacetel LLC - Marysville" / "371 Marysville" / "371" -> "371"
function storeOf(v) {
  const m = String(v == null ? '' : v).match(/^\s*(\d{3})\b/);
  return m ? m[1] : null;
}

// "2026-01-05" or "01/05/2026" -> { y, m, d, iso } or null
function dateOf(v) {
  if (v instanceof Date) return { y: v.getFullYear(), m: v.getMonth() + 1, d: v.getDate(), iso: v.toISOString().slice(0, 10) };
  const s = String(v == null ? '' : v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3], iso: `${m[1]}-${m[2]}-${m[3]}` };
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    return { y: +m[3], m: +m[1], d: +m[2], iso };
  }
  return null;
}

// Returns the column index of the first header matching one of the names (exact, normalised).
function col(hdr, ...names) {
  for (const n of names) {
    const k = hdr.findIndex((h) => h === n);
    if (k >= 0) return k;
  }
  return -1;
}
// Returns all column indices whose header starts with the given prefix, in order.
function colsStarting(hdr, prefix) {
  return hdr.map((h, i) => (h.startsWith(prefix) ? i : -1)).filter((i) => i >= 0);
}

function findSheet(wb, re) {
  return wb.sheets.find((s) => re.test(s.name)) || null;
}

/* ---------------- Cash & Card (one month per file) ---------------- */
function parseCashCard(buf, filename) {
  const wb = readWorkbook(buf, filename);
  const sh = wb.sheets[0];
  let hi = -1;
  for (let i = 0; i < Math.min(12, sh.rows.length); i++) {
    if ((sh.rows[i] || []).some((c) => norm(c) === 'date')) { hi = i; break; }
  }
  if (hi < 0) throw new Error(`Cash & Card file "${filename}": no header row with a "Date" column.`);
  const H = sh.rows[hi].map(norm);
  const bankIdx = colsStarting(H, 'bank');
  const cols = {
    abo: col(H, 'abo cash'),
    exp: col(H, 'exp', 'expenses'),
    act: col(H, 'actual cash', 'expected cash'),
    cashBank: bankIdx[0] ?? -1,
    cardTot: col(H, 'total card amount', 'abo card'),
    debit: col(H, 'debit card', 'debit'),
    credit: col(H, 'credit card', 'credit'),
    cardBank: bankIdx.length > 1 ? bankIdx[1] : col(H, 'bank card'),
  };
  if (cols.abo < 0 || cols.act < 0 || cols.cashBank < 0 || cols.cardTot < 0 || cols.cardBank < 0) {
    throw new Error(`Cash & Card file "${filename}": missing a required column (found: ${H.filter(Boolean).join(' | ')}).`);
  }
  const cash = new Map(), card = new Map();
  let months = new Set();
  for (let i = hi + 1; i < sh.rows.length; i++) {
    const r = sh.rows[i] || [];
    const s = storeOf(r[0]);
    const dt = dateOf(r[1]);
    if (!s || !dt) continue;
    months.add(dt.m);
    const k = `${s}|${dt.m}`;
    const c = cash.get(k) || { s, m: dt.m, abo: 0, exp: 0, act: 0, bank: 0 };
    c.abo += num(r[cols.abo]); c.exp += cols.exp >= 0 ? num(r[cols.exp]) : 0;
    c.act += num(r[cols.act]); c.bank += num(r[cols.cashBank]);
    cash.set(k, c);
    const d = card.get(k) || { s, m: dt.m, deb: 0, cre: 0, hasSplit: false, tot: 0, bank: 0 };
    if (cols.debit >= 0 && cols.credit >= 0 && (has(r[cols.debit]) || has(r[cols.credit]))) {
      d.hasSplit = true; d.deb += num(r[cols.debit]); d.cre += num(r[cols.credit]);
    }
    d.tot += num(r[cols.cardTot]); d.bank += num(r[cols.cardBank]);
    card.set(k, d);
  }
  return {
    filename, months: [...months].sort((a, b) => a - b),
    cash: [...cash.values()].map((c) => ({ s: c.s, m: c.m, exp_cash: r2(c.abo), exp: r2(c.exp), act: r2(c.act), bank: r2(c.bank), net: r2(c.bank - c.act) })),
    card: [...card.values()].map((d) => ({ s: d.s, m: d.m, deb: d.hasSplit ? r2(d.deb) : null, cre: d.hasSplit ? r2(d.cre) : null, tot: r2(d.tot), bank: r2(d.bank), diff: r2(d.bank - d.tot), sp: d.hasSplit })),
  };
}

/* ---------------- Progressive (one month per file) ---------------- */
function parseProgressive(buf, filename) {
  const wb = readWorkbook(buf, filename);
  const main = wb.sheets.find((s) => /^(jan|feb|mar|apr|may|june?|jul|aug|sep|oct|nov|dec)/i.test(s.name) && !/summary|access|direct/i.test(s.name));
  if (!main) throw new Error(`Progressive file "${filename}": no monthly sales sheet.`);
  const h = main.rows[0].map(norm);
  const iSt = col(h, 'invoiced at'), iDt = col(h, 'sold on'), iTot = col(h, 'total sales'), iRf = col(h, '(refund)', 'refund'), iBk = col(h, 'bank');
  if (iSt < 0 || iDt < 0 || iTot < 0) throw new Error(`Progressive file "${filename}": missing Invoiced At / Sold On / Total Sales.`);
  const stores = new Map();
  const monthBank = new Map(); // m -> { n, sales, bank }
  let monthNo = null;
  for (const r of main.rows.slice(1)) {
    const s = storeOf(r[iSt]); const dt = dateOf(r[iDt]);
    if (!s || !dt) continue;
    monthNo = dt.m;
    const k = `${s}|${dt.m}`;
    const o = stores.get(k) || { s, m: dt.m, n: 0, sales: 0, rn: 0, ref: 0, dn: 0, ds: 0 };
    const t = num(r[iTot]);
    o.n++; o.sales += t;
    if (iRf >= 0 && norm(r[iRf]).startsWith('y')) { o.rn++; o.ref += t; }
    stores.set(k, o);
    const mb = monthBank.get(dt.m) || { m: dt.m, n: 0, sales: 0, bank: 0 };
    mb.n++; mb.sales += t; if (iBk >= 0) mb.bank += num(r[iBk]);
    monthBank.set(dt.m, mb);
  }
  const df = findSheet(wb, /direct/i);
  if (df) {
    const dh = df.rows[0].map(norm);
    const dSt = col(dh, 'invoiced at', 'invoiced by'), dDt = col(dh, 'sold on'), dTot = col(dh, 'total sales');
    for (const r of df.rows.slice(1)) {
      const s = storeOf(r[dSt]); const dt = dateOf(r[dDt]);
      if (!s || !dt) continue;
      const k = `${s}|${dt.m}`;
      const o = stores.get(k) || { s, m: dt.m, n: 0, sales: 0, rn: 0, ref: 0, dn: 0, ds: 0 };
      o.dn++; o.ds += num(r[dTot]);
      stores.set(k, o);
    }
  }
  return {
    filename, month: monthNo,
    prog: [...stores.values()].map((o) => ({ s: o.s, m: o.m, n: o.n, sales: r2(o.sales), rn: o.rn, ref: r2(o.ref), dn: o.dn, ds: r2(o.ds) })),
    progMonth: [...monthBank.values()].map((o) => ({ m: o.m, n: o.n, sales: r2(o.sales), bank: r2(o.bank || o.sales) })),
  };
}

/* ---------------- BreadPay (invoice level) ---------------- */
function parseBreadPay(buf, filename) {
  const wb = readWorkbook(buf, filename);
  const sales = findSheet(wb, /breadpay sales/i);
  if (!sales) throw new Error(`BreadPay file "${filename}": no "BreadPay Sales" sheet.`);
  const h = sales.rows[0].map(norm);
  const iInv = col(h, 'invoice #', 'invoice'), iSt = col(h, 'invoiced at'), iDt = col(h, 'date');
  const iTot = col(h, 'total amount'), iBank = col(h, 'bank'), iDiff = col(h, 'difference');
  const iExp = col(h, 'expected ceva credits'), iRec = col(h, 'ceva credits');
  if (iSt < 0 || iDt < 0 || iTot < 0 || iBank < 0) throw new Error(`BreadPay file "${filename}": missing Invoiced At / Date / Total Amount / Bank.`);
  const invoices = [];
  for (const r of sales.rows.slice(1)) {
    const s = storeOf(r[iSt]); const dt = dateOf(r[iDt]);
    if (!s || !dt) continue;
    invoices.push({
      inv: String(r[iInv] || '').trim(), s, m: dt.m, d: dt.iso,
      tot: num(r[iTot]), bank: num(r[iBank]), diff: iDiff >= 0 ? num(r[iDiff]) : null,
      exp: iExp >= 0 ? num(r[iExp]) : 0, rec: iRec >= 0 ? num(r[iRec]) : 0,
    });
  }
  return { filename, invoices };
}

// Merge BreadPay invoices from several files. An invoice that appears in more than one file
// is counted once (the first occurrence in the order the files are given).
function mergeBreadPay(parsed) {
  const seen = new Set();
  const all = [];
  let dupes = 0;
  for (const p of parsed) {
    for (const i of p.invoices) {
      const key = i.inv || `${i.s}|${i.d}|${i.tot}`;
      if (seen.has(key)) { dupes++; continue; }
      seen.add(key); all.push(i);
    }
  }
  const byKey = new Map();
  for (const i of all) {
    const k = `${i.s}|${i.m}`;
    const o = byKey.get(k) || { s: i.s, m: i.m, n: 0, sales: 0, bank: 0, ce: 0, cr: 0 };
    o.n++; o.sales += i.tot; o.bank += i.bank; o.ce += i.exp; o.cr += i.rec;
    byKey.set(k, o);
  }
  const bp = [...byKey.values()].map((o) => ({ s: o.s, m: o.m, n: o.n, sales: r2(o.sales), bank: r2(o.bank), diff: r2(o.bank - o.sales), ce: r2(o.ce), cr: r2(o.cr) }));
  return { bp, invoices: all, duplicates: dupes };
}

module.exports = { parseCashCard, parseProgressive, parseBreadPay, mergeBreadPay, storeOf, dateOf, r2, MONTH_NAMES };

/* ---------------- Upload: apply a raw monthly report to the dashboard data ---------------- */

// Works out which raw report a workbook is. Returns { kind, parsed } or null.
function detectRaw(buf, filename) {
  let wb;
  try { wb = readWorkbook(buf, filename); } catch { return null; }
  if (findSheet(wb, /breadpay sales/i)) {
    return { kind: 'breadpay', parsed: parseBreadPay(buf, filename) };
  }
  if (wb.sheets.some((s) => /^(jan|feb|mar|apr|may|june?|jul|aug|sep|oct|nov|dec)/i.test(s.name) && !/summary|access|direct/i.test(s.name)
      && s.rows[0] && s.rows[0].map(norm).includes('invoiced at'))) {
    return { kind: 'progressive', parsed: parseProgressive(buf, filename) };
  }
  try {
    const p = parseCashCard(buf, filename);
    if (p.cash.length) return { kind: 'cashcard', parsed: p };
  } catch { /* not a cash & card report */ }
  return null;
}

// Applies one raw report to the dashboard data. Only the months in the file are replaced;
// variance notes, offset groups, card credits, BreadPay exceptions/returns and store names are kept.
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Keeps data.months in step with the months that now have figures (e.g. Jan–Nov after a November upload).
function finalizeMonths(d) {
  const ms = [...d.cashSM, ...d.card, ...d.prog, ...d.progMonth, ...d.bp].map((r) => r.m).filter(Boolean);
  if (ms.length) d.months = MONTH_LABELS.slice(0, Math.max(...ms));
  return d;
}

function applyRaw(current, kind, parsed) {
  const data = JSON.parse(JSON.stringify(current));
  const report = { sheets: [], warnings: [], ignored: [], mode: 'raw' };
  const replaceMonths = (rows, months, label, sheet) => {
    const set = new Set(months);
    const before = rows.filter((r) => set.has(r.m)).length;
    const kept = rows.filter((r) => !set.has(r.m));
    report.sheets.push({ sheet, from: label, uploaded: null, total: kept.length, note: `replaced ${before} row(s) for ${[...set].sort((a, b) => a - b).join(', ')}` });
    return kept;
  };
  const sortRows = (rows) => rows.sort((a, b) => a.m - b.m || a.s - b.s);
  if (kind === 'cashcard') {
    const months = parsed.months;
    const oldCm = new Map(data.cashSM.map((c) => [`${c.s}|${c.m}`, c.cm || '']));
    data.cashSM = sortRows(replaceMonths(data.cashSM, months, parsed.filename, 'Cash').concat(
      parsed.cash.map((c) => ({ ...c, cm: oldCm.get(`${c.s}|${c.m}`) || '' }))));
    data.card = sortRows(replaceMonths(data.card, months, parsed.filename, 'Card').concat(parsed.card));
    report.sheets[report.sheets.length - 2].uploaded = parsed.cash.length;
    report.sheets[report.sheets.length - 1].uploaded = parsed.card.length;
    report.sheets.forEach((s) => { s.total = s.sheet === 'Cash' ? data.cashSM.length : data.card.length; });
    report.ignored.push('Card debit/credit split is kept only where the report has it (Oct and Nov reports show totals only).');
    return { data: finalizeMonths(data), report, months };
  }
  if (kind === 'progressive') {
    const months = parsed.prog.map((p) => p.m).concat(parsed.progMonth.map((p) => p.m));
    const uniq = [...new Set(months)];
    data.prog = sortRows(replaceMonths(data.prog, uniq, parsed.filename, 'Progressive').concat(parsed.prog));
    data.progMonth = replaceMonths(data.progMonth, uniq, parsed.filename, 'Progressive Deposits').concat(parsed.progMonth).sort((a, b) => a.m - b.m);
    report.sheets.forEach((s) => { s.total = s.sheet === 'Progressive' ? data.prog.length : data.progMonth.length; });
    report.sheets[report.sheets.length - 2].uploaded = parsed.prog.length;
    report.sheets[report.sheets.length - 1].uploaded = parsed.progMonth.length;
    return { data: finalizeMonths(data), report, months: uniq };
  }
  if (kind === 'breadpay') {
    const { bp, invoices } = mergeBreadPay([parsed]);
    const months = [...new Set(bp.map((b) => b.m))];
    data.bp = sortRows(replaceMonths(data.bp, months, parsed.filename, 'BreadPay').concat(bp));
    report.sheets.push({ sheet: 'BreadPay', from: parsed.filename, uploaded: bp.length, total: data.bp.length, note: 'replaced months in this file' });
    report.ignored.push(`${invoices.length} invoice(s) counted; invoices repeated across reports are counted once.`);
    return { data: finalizeMonths(data), report, months };
  }
  throw new Error('Unknown raw report type.');
}

module.exports.detectRaw = detectRaw;
module.exports.applyRaw = applyRaw;
