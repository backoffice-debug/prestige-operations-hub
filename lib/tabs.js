'use strict';
/*
 * Raw-data layouts for each dashboard tab.
 * Column headers are matched case/space-insensitively and also by the listed aliases,
 * so small differences in your Excel exports ("Store No", "Store #", "store") are fine.
 */
const { MS, UploadError } = require('./convert');

const r2 = (n) => Math.round(n * 100) / 100;
const num0 = (v) => (v == null ? 0 : v);
const ym = (d) => (d || '').slice(0, 7);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayName = (iso) => DAYS[new Date(iso + 'T12:00:00Z').getUTCDay()];
const STORE = (extra) => ({ k: 's', h: 'Store #', t: 'code', req: true, aliases: ['Store', 'Store No', 'Store Number', 'Store Code', 'Location #', 'Loc #'], ...extra });
const yearOf = (...lists) => {
  for (const l of lists) for (const x of l || []) { const d = x && (x.d || x.date); if (d && /^\d{4}/.test(d)) return +d.slice(0, 4); }
  return null;
};
function requireStores(rows, stores, sheet, field = 's') {
  const bad = [...new Set(rows.map((r) => r[field]).filter((s) => !stores[s]))];
  if (bad.length) throw new UploadError('Some rows refer to stores that are not in the Stores sheet. Nothing was changed.',
    [`${sheet}: unknown store number(s) ${bad.slice(0, 15).join(', ')}. Add them to the "Stores" sheet (Store #, Store Name, DM) and upload again.`]);
}
function periodBounds(months, prevFirst, prevLast) {
  const ms = months.filter(Boolean);
  if (!ms.length && !prevLast) return [1, 1];
  const first = Math.min(...ms, prevFirst || 12);
  const last = Math.max(...ms, prevLast || 1);
  return [first, last];
}

/* =================================================================== INVENTORY */
const OUTCOMES = ['Found in store', 'Sold', 'With Sam / Office', 'Missing / Removed'];
const inventory = {
  id: 'inventory',
  label: 'Inventory',
  sheets: [
    { name: 'Stores', help: 'One row per store and the district manager who reviews it.', key: (r) => r.s, keyLabel: 'Store #',
      cols: [STORE(), { k: 'name', h: 'Store Name', req: true, aliases: ['Name', 'Location', 'Store Location'] },
        { k: 'dm', h: 'District Manager', req: true, aliases: ['DM', 'DM Name', 'Manager'] }] },
    { name: 'Variances', help: 'One row per inventory variance found during a monthly count.', period: (r) => r.m,
      cols: [
        { k: 'm', h: 'Month', t: 'month', req: true, aliases: ['Count Month', 'Period'] },
        STORE(),
        { k: 'product', h: 'Product', req: true, aliases: ['Item', 'Description', 'Product Description', 'Device'] },
        { k: 'imei', h: 'IMEI / Serial', t: 'text', aliases: ['IMEI', 'Serial', 'Serial Number', 'ICCID', 'IMEI/Serial'] },
        { k: 'comment', h: 'Comment', t: 'text', aliases: ['Comments', 'Notes', 'Note', 'Store Comment'] },
        { k: 'outcome', h: 'Outcome', req: true, aliases: ['Resolution', 'Category', 'Result'] },
        { k: 'status', h: 'Status', req: true, aliases: ['Accuracy', 'Accurate?'] },
        { k: 'loss', h: 'Loss $', t: 'num', def: 0, aliases: ['Loss', 'Loss Amount'] },
        { k: 'value', h: 'Value $', t: 'num', def: 0, aliases: ['Value', 'Cost', 'Item Value'] },
      ] },
    { name: 'Period', help: 'Months covered by the review (a clean month = a store-month with no variance). Optional: it grows automatically when you upload a later month.',
      cols: [{ k: 'first', h: 'First Month', t: 'month', req: true }, { k: 'last', h: 'Last Month', t: 'month', req: true }, { k: 'year', h: 'Year', t: 'year' }] },
  ],
  fromData(data) {
    const stores = [], vars = [];
    for (const d of data.D) {
      for (const [s, name] of Object.entries(d.stores)) stores.push({ s, name, dm: d.name });
      for (const v of d.V) vars.push({ m: MS.indexOf(v[0]) + 1, s: v[1], product: v[2], imei: v[3], comment: v[4], outcome: v[5], status: v[6], loss: v[7], value: v[8] });
    }
    const fi = MS.indexOf(data.months[0]) + 1, la = MS.indexOf(data.months[data.months.length - 1]) + 1;
    return { Stores: stores, Variances: vars, Period: [{ first: fi, last: la, year: data.year }] };
  },
  toData(rows, ctx) {
    const storeMap = {};
    rows.Stores.forEach((r) => { storeMap[r.s] = r; });
    if (!rows.Stores.length) throw new UploadError('The Stores sheet is empty.', []);
    requireStores(rows.Variances, storeMap, 'Variances');
    const dms = [];
    const byDm = {};
    const usedIds = new Set();
    for (const st of rows.Stores) {
      if (!byDm[st.dm]) {
        let id = st.dm.toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9]/g, '') || 'dm';
        while (usedIds.has(id)) id += '2';
        usedIds.add(id);
        byDm[st.dm] = { id, name: st.dm, stores: {}, V: [] };
        dms.push(byDm[st.dm]);
      }
      byDm[st.dm].stores[st.s] = st.name;
    }
    const unknownOutcome = new Set();
    for (const v of rows.Variances) {
      const oc = OUTCOMES.find((o) => o.toLowerCase() === String(v.outcome).toLowerCase()) || v.outcome;
      if (!OUTCOMES.includes(oc)) unknownOutcome.add(oc);
      const stl = String(v.status).toLowerCase().replace(/[^a-z]/g, '');
      const status = stl === 'accurate' || stl === 'yes' ? 'Accurate' : stl === 'notaccurate' || stl === 'inaccurate' || stl === 'no' ? 'Not Accurate' : v.status;
      byDm[storeMap[v.s].dm].V.push([MS[v.m - 1], v.s, v.product, v.imei || '', v.comment || '', oc, status, num0(v.loss), num0(v.value)]);
    }
    if (unknownOutcome.size) ctx.warnings.push(`Outcome value(s) not in the standard list (${OUTCOMES.join(', ')}): ${[...unknownOutcome].join(', ')}. They are counted but not shown in the outcome donut.`);
    const p = rows.Period[rows.Period.length - 1] || {};
    const [first, last] = periodBounds(rows.Variances.map((v) => v.m), p.first, p.last);
    const year = p.year || (ctx.previous && ctx.previous.year) || new Date().getFullYear();
    return { D: dms, months: MS.slice(first - 1, last), year };
  },
};

/* =================================================================== BANKING */
const CAT_LABEL = {
  cleared: 'Cleared – offset', minor: 'Minor (<$20) – within monthly net', doc: 'Documented – note on file',
  loss: 'Documented – store loss', transfer: 'Inter-store deposit', open: 'No explanation documented',
};
const CAT_ALIASES = {
  cleared: ['cleared', 'clearedoffset', 'offset', 'cleared/offset'], minor: ['minor', 'minor<20', 'minorunder20'],
  doc: ['doc', 'documented'], loss: ['loss', 'storeloss'], transfer: ['transfer', 'interstoredeposit', 'interstore'],
  open: ['open', 'noexplanation', 'noexplanationdocumented', 'unexplained'],
};
function parseCat(v, label) {
  const n = String(v || '').toLowerCase().replace(/[^a-z0-9<]/g, '');
  for (const [k, al] of Object.entries(CAT_ALIASES)) if (al.map((a) => a.replace(/[^a-z0-9<]/g, '')).includes(n)) return k;
  const l = String(label || '').toLowerCase();
  if (l.startsWith('cleared') || l.startsWith('settles')) return 'cleared';
  if (l.startsWith('minor')) return 'minor';
  if (l.includes('store loss')) return 'loss';
  if (l.startsWith('documented')) return 'doc';
  if (l.startsWith('inter-store')) return 'transfer';
  if (l.startsWith('no explanation')) return 'open';
  return null;
}
const MONTH = { k: 'm', h: 'Month', t: 'month', req: true, aliases: ['Period', 'Month Name'] };
const money = (k, h, aliases, extra) => ({ k, h, t: 'num', aliases: aliases || [], ...extra });
const banking = {
  id: 'banking',
  label: 'Banking',
  sheets: [
    { name: 'Stores', help: 'Store list with name and district manager.', key: (r) => r.s, keyLabel: 'Store #',
      cols: [STORE(), { k: 'name', h: 'Store Name', req: true, aliases: ['Name', 'Location'] }, { k: 'dm', h: 'District Manager', req: true, aliases: ['DM'] }] },
    { name: 'Cash', help: 'Cash reconciliation, one row per store per month.', period: (r) => r.m,
      cols: [MONTH, STORE(), money('exp_cash', 'Expected Cash', ['Expected Cash (ABO)', 'Expected'], { req: true }), money('exp', 'Expenses', ['Paid Outs', 'Expense']),
        money('act', 'Actual Cash', ['Actual', 'Cash To Deposit']), money('bank', 'Bank Deposit', ['Bank', 'Deposited'], { req: true }),
        money('net', 'Net Variance', ['Net', 'Variance']), { k: 'cm', h: 'Comment', t: 'text', aliases: ['Comments', 'Store Note', 'Notes'] }] },
    { name: 'Card', help: 'Card sales vs bank, one row per store per month. Total and Difference are calculated if left blank.', period: (r) => r.m,
      cols: [MONTH, STORE(), money('deb', 'Debit', []), money('cre', 'Credit', []), money('tot', 'Total Card', ['Total', 'Card Total', 'ABO Card', 'ABO card']),
        money('bank', 'Bank', ['Bank Deposit'], { req: true }), money('diff', 'Difference', ['Diff', 'Variance'])] },
    { name: 'Cash Variances', help: 'Every daily cash shortage (negative) or overage (positive). Category: cleared, minor, doc, loss, transfer or open. Use the same Group # on entries that offset each other.',
      period: (r) => +r.d.slice(5, 7),
      cols: [{ k: 'd', h: 'Date', t: 'date', req: true }, STORE(), money('a', 'Amount', ['Variance', 'Variance Amount'], { req: true }),
        { k: 'cm', h: 'Comment', t: 'text', aliases: ['Comments', 'Store Note', 'Notes'] }, { k: 'cat', h: 'Category', t: 'text', aliases: ['Type', 'Cat'] },
        { k: 'lb', h: 'Resolution', t: 'text', aliases: ['Label', 'Explanation', 'Status'] }, { k: 'g', h: 'Group #', t: 'int', aliases: ['Group', 'Offset Group', 'Group No'] }] },
    { name: 'Offset Groups', help: 'Optional. Totals for each Group # (calculated from Cash Variances when not provided).', key: (r) => r.g, keyLabel: 'Group #',
      cols: [{ k: 'g', h: 'Group #', t: 'int', req: true, aliases: ['Group', 'Group No'] }, STORE(), { k: 'start', h: 'Start Date', t: 'date' }, { k: 'end', h: 'End Date', t: 'date' },
        money('net', 'Net'), money('gross', 'Gross')] },
    { name: 'BreadPay', help: 'BreadPay funded sales vs bank, one row per store per month.', period: (r) => r.m,
      cols: [MONTH, STORE(), { k: 'n', h: 'Invoices', t: 'int', def: 0 }, money('sales', 'Funded Sales', ['Sales', 'Funded'], { req: true }), money('bank', 'Bank', ['Bank Deposit'], { req: true }),
        money('diff', 'Difference', ['Diff']), money('ce', 'Ceva Expected', ['Ceva Credits', 'Ceva Credits Expected']), money('cr', 'Ceva Received', ['Ceva Credits Received'])] },
    { name: 'BreadPay Exceptions', help: 'BreadPay days where funding did not match the bank.', period: (r) => +r.d.slice(5, 7),
      cols: [{ k: 'd', h: 'Date', t: 'date', req: true }, STORE(), money('tot', 'Total', ['Sales'], { req: true }), money('bank', 'Bank', [], { req: true }), money('diff', 'Difference', ['Diff'], { req: true })] },
    { name: 'BreadPay Returns', help: 'BreadPay return sales.', period: (r) => +r.d.slice(5, 7),
      cols: [{ k: 'd', h: 'Date', t: 'date', req: true }, STORE(), money('tot', 'Total', ['Amount'], { req: true })] },
    { name: 'Card Credits', help: 'Card credits and adjustments noted against a store (e.g. credited under another store).', period: (r) => +r.d.slice(5, 7),
      cols: [{ k: 'd', h: 'Date', t: 'date', req: true }, STORE(), money('amt', 'Amount', ['Credit', 'Adjustment'], { req: true }), { k: 'cm', h: 'Comment', t: 'text', aliases: ['Comments', 'Notes'] }] },
    { name: 'Progressive', help: 'Progressive lease sales, one row per store per month.', period: (r) => r.m,
      cols: [MONTH, STORE(), { k: 'n', h: 'Invoices', t: 'int', def: 0 }, money('sales', 'Lease Sales', ['Sales'], { req: true }), { k: 'rn', h: 'Returns', t: 'int', def: 0 },
        money('ref', 'Refunds $', ['Refunds', 'Refund Amount'], { def: 0 }), { k: 'dn', h: 'Direct Fulfilment Orders', t: 'int', def: 0, aliases: ['Direct Orders', 'DF Orders'] },
        money('ds', 'Direct Fulfilment $', ['Direct Sales', 'DF Sales'], { def: 0 })] },
    { name: 'Progressive Deposits', help: 'Progressive sales vs bank deposits for the whole company, one row per month.', period: (r) => r.m,
      cols: [MONTH, { k: 'n', h: 'Invoices', t: 'int', def: 0 }, money('sales', 'Lease Sales', ['Sales'], { req: true }), money('bank', 'Bank Deposits', ['Bank'], { req: true })] },
    { name: 'Progressive Items', help: 'Individual short/over Progressive deposits and returns.', period: (r) => +r.d.slice(5, 7),
      cols: [{ k: 'd', h: 'Date', t: 'date', req: true }, STORE({ req: false }), money('a', 'Amount', [], { req: true }), { k: 'cm', h: 'Comment', t: 'text', aliases: ['Note', 'Comments'] }] },
  ],
  fromData(D) {
    const ev = D.events, gr = D.groups;
    return {
      Stores: Object.entries(D.stores).map(([s, v]) => ({ s, name: v.name, dm: v.dm })),
      Cash: D.cashSM.map((r) => ({ m: r.m, s: r.s, exp_cash: r.exp_cash, exp: r.exp, act: r.act, bank: r.bank, net: r.net, cm: r.cm })),
      Card: D.card.map((r) => ({ ...r })),
      'Cash Variances': ev.map((e) => ({ d: e.d, s: e.s, a: e.a, cm: e.cm, cat: e.cat, lb: e.lb, g: e.g })),
      'Offset Groups': gr.map((g) => ({ g: g.id, s: g.s, start: g.start, end: g.end, net: g.net, gross: g.gross })),
      BreadPay: D.bp.map((r) => ({ ...r })),
      'BreadPay Exceptions': D.bpEv.map((r) => ({ d: r.d, s: r.s, tot: r.tot, bank: r.bank, diff: r.diff })),
      'BreadPay Returns': D.bpRet.map((r) => ({ d: r.d, s: r.s, tot: r.tot })),
      'Card Credits': (D.cardEv || []).map((r) => ({ d: r.d, s: r.s, amt: r.amt, cm: r.cm })),
      Progressive: D.prog.map((r) => ({ ...r })),
      'Progressive Deposits': D.progMonth.map((r) => ({ ...r })),
      'Progressive Items': D.progItems.map((r) => ({ d: r.d, s: r.s, a: r.a, cm: r.cm })),
    };
  },
  toData(R, ctx) {
    const stores = {};
    R.Stores.forEach((r) => { stores[r.s] = { name: r.name, dm: r.dm }; });
    if (!R.Stores.length) throw new UploadError('The Stores sheet is empty.', []);
    for (const sh of ['Cash', 'Card', 'Cash Variances', 'BreadPay', 'BreadPay Exceptions', 'BreadPay Returns', 'Progressive']) requireStores(R[sh], stores, sh);
    const cashSM = R.Cash.map((r) => {
      const act = r.act != null ? r.act : r2(r.exp_cash - num0(r.exp));
      return { s: r.s, m: r.m, exp_cash: r.exp_cash, exp: num0(r.exp), act, bank: r.bank, net: r.net != null ? r.net : r2(r.bank - act), cm: r.cm || '' };
    });
    const card = R.Card.map((r) => {
      const tot = r.tot != null ? r.tot : r2((r.deb || 0) + (r.cre || 0));
      return { s: r.s, m: r.m, deb: r.deb, cre: r.cre, tot, bank: r.bank, diff: r.diff != null ? r.diff : r2(r.bank - tot), sp: r.deb != null && r.cre != null };
    });
    let badCat = 0;
    const events = R['Cash Variances'].slice().map((e, id) => {
      let cat = parseCat(e.cat, e.lb);
      if (!cat) { if (e.cat) badCat++; cat = e.g ? 'cleared' : Math.abs(e.a) < 20 ? 'minor' : e.cm ? 'doc' : 'open'; }
      return { id, s: e.s, d: e.d, m: +e.d.slice(5, 7), a: e.a, cm: e.cm || '', cat, lb: e.lb || CAT_LABEL[cat], g: e.g || null };
    });
    if (badCat) ctx.warnings.push(`${badCat} cash variance(s) had an unrecognised Category and were classified automatically.`);
    const given = new Map(R['Offset Groups'].map((g) => [g.g, g]));
    const members = new Map();
    events.forEach((e) => { if (e.g) { if (!members.has(e.g)) members.set(e.g, []); members.get(e.g).push(e); } });
    const groups = [...members.entries()].sort((a, b) => a[0] - b[0]).map(([id, es]) => {
      const g = given.get(id) || {};
      const ds = es.map((e) => e.d).sort();
      return { id, s: g.s || es[0].s, start: g.start || ds[0], end: g.end || ds[ds.length - 1],
        net: g.net != null ? g.net : r2(es.reduce((t, e) => t + e.a, 0)), gross: g.gross != null ? g.gross : r2(es.reduce((t, e) => t + Math.abs(e.a), 0)), ids: es.map((e) => e.id) };
    });
    const bp = R.BreadPay.map((r) => ({ s: r.s, m: r.m, n: num0(r.n), sales: r.sales, bank: r.bank, diff: r.diff != null ? r.diff : r2(r.bank - r.sales), ce: num0(r.ce), cr: num0(r.cr) }));
    const withM = (r) => ({ ...r, m: +r.d.slice(5, 7) });
    const cardEv = (R['Card Credits'] || []).map((r) => withM({ s: r.s, d: r.d, amt: r.amt, cm: r.cm || '' }));
    const bpEv = R['BreadPay Exceptions'].map((r) => withM({ s: r.s, d: r.d, tot: r.tot, bank: r.bank, diff: r.diff }));
    const bpRet = R['BreadPay Returns'].map((r) => withM({ s: r.s, d: r.d, tot: r.tot }));
    const prog = R.Progressive.map((r) => ({ s: r.s, m: r.m, n: num0(r.n), sales: r.sales, rn: num0(r.rn), ref: num0(r.ref), dn: num0(r.dn), ds: num0(r.ds) }));
    const progMonth = R['Progressive Deposits'].map((r) => ({ m: r.m, n: num0(r.n), sales: r.sales, bank: r.bank })).sort((a, b) => a.m - b.m);
    const progItems = R['Progressive Items'].map((r) => ({ m: +r.d.slice(5, 7), d: r.d, s: r.s || '', a: r.a, cm: r.cm || '' }));
    const allM = [...cashSM, ...card, ...bp, ...prog, ...progMonth, ...events].map((r) => r.m);
    const [first, last] = periodBounds(allM);
    const year = yearOf(events, progItems, bpEv, bpRet) || (ctx.previous && ctx.previous.year) || new Date().getFullYear();
    return { stores, months: MS.slice(0, last), firstMonth: first, year, cashSM, card, cardEv, events, groups, bp, bpEv, bpRet, prog, progMonth, progItems };
  },
  count(data, sheet) { return sheet === 'Offset Groups' ? data.groups.length : null; },
};

/* =================================================================== PAYROLL */
const PCOLS = [
  { k: 'store', h: 'Store', req: true, aliases: ['Store Name', 'Location'] },
  { k: 'emp', h: 'Employee', req: true, aliases: ['Employee Name', 'Name'] },
  { k: 'title', h: 'Job Title', t: 'text', aliases: ['Title', 'Position', 'Role'] },
  { k: 'date', h: 'Date', t: 'date', req: true, aliases: ['Work Date', 'Punch Date'] },
  { k: 'day', h: 'Day', t: 'text', aliases: ['Weekday', 'Day of Week'] },
  { k: 'sIn', h: 'Scheduled In', t: 'hm', aliases: ['Schedule In', 'Sched In', 'Scheduled Start'] },
  { k: 'sOut', h: 'Scheduled Out', t: 'hm', aliases: ['Schedule Out', 'Sched Out', 'Scheduled End'] },
  { k: 'open', h: 'Store Open', t: 'hm', req: true, aliases: ['Open', 'Opening Time', 'Store Opens'] },
  { k: 'close', h: 'Store Close', t: 'hm', req: true, aliases: ['Close', 'Closing Time', 'Store Closes'] },
  { k: 'aIn', h: 'Actual In', t: 'hms', aliases: ['Clock In', 'Clock-In', 'Punch In', 'Actual Clock In'] },
  { k: 'aOut', h: 'Actual Out', t: 'hms', aliases: ['Clock Out', 'Clock-Out', 'Punch Out', 'Actual Clock Out'] },
  { k: 'hs', h: 'Hours Scheduled', t: 'num', def: 0, aliases: ['Scheduled Hours', 'Sched Hours'] },
  { k: 'hw', h: 'Hours Worked', t: 'num', def: 0, aliases: ['Worked Hours', 'Total Hours', 'Hours'] },
  { k: 'ot', h: 'Overtime Hours', t: 'num', def: 0, aliases: ['OT', 'OT Hours', 'Overtime'] },
  { k: 'brk', h: 'Break Minutes', t: 'num', def: 0, aliases: ['Break', 'Break (min)', 'Break Mins'] },
  { k: 'sched', h: 'Schedule Status', t: 'text', aliases: ['Scheduled?'] },
  { k: 'inv', h: 'Clock-in Review', t: 'text', aliases: ['Clock In Review', 'In Review', 'Clock-in Variance'] },
  { k: 'outv', h: 'Clock-out Review', t: 'text', aliases: ['Clock Out Review', 'Out Review', 'Clock-out Variance'] },
  { k: 'rev', h: 'Punch Review', t: 'text', aliases: ['Punch Review Status', 'Review'] },
  { k: 'note', h: 'Schedule Variance', t: 'text', aliases: ['Note', 'Notes', 'Late/Early'] },
];
const CCOLS = [
  { k: 'store', h: 'Store', req: true, aliases: ['Store Name', 'Location'] },
  { k: 'date', h: 'Date', t: 'date', req: true },
  { k: 'day', h: 'Day', t: 'text' },
  { k: 'open', h: 'Store Open', t: 'hm', req: true, aliases: ['Open', 'Store Opens'] },
  { k: 'close', h: 'Store Close', t: 'hm', req: true, aliases: ['Close', 'Store Closes'] },
  { k: 'first', h: 'First Punch', t: 'hms', aliases: ['First Clock In', 'First Recorded Clock-in', 'First Recorded Clock In'] },
  { k: 'last', h: 'Last Punch', t: 'hms', aliases: ['Last Clock Out', 'Last Recorded Clock-out', 'Last Recorded Clock Out'] },
  { k: 'og', h: 'Opening Gap (min)', t: 'num', def: 0, aliases: ['Opening Gap'] },
  { k: 'cg', h: 'Closing Gap (min)', t: 'num', def: 0, aliases: ['Closing Gap'] },
  { k: 'orv', h: 'Opening Review', t: 'text', aliases: ['Opening Coverage Review'] },
  { k: 'crv', h: 'Closing Review', t: 'text', aliases: ['Closing Coverage Review'] },
  { k: 'mi', h: 'Missing Clock-ins', t: 'int', def: 0 },
  { k: 'mo', h: 'Missing Clock-outs', t: 'int', def: 0 },
  { k: 'dq', h: 'Data Quality', t: 'text' },
  { k: 'recs', h: 'Records', t: 'int', def: 0, aliases: ['Employee Records'] },
];
const HDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const secs = (t) => { if (!t) return null; const a = t.split(':'); return +a[0] * 3600 + +a[1] * 60 + (+a[2] || 0); };
const roundHalfEven = (x) => { const f = Math.floor(x), d = x - f; if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1; return Math.round(x); };
function deriveCoverage(punches) {
  const by = new Map();
  for (const r of punches) { const k = r.store + '\u0001' + r.date; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const out = [];
  for (const rs of by.values()) {
    const r0 = rs[0];
    const ins = rs.map((r) => secs(r.aIn)).filter((x) => x != null), outs = rs.map((r) => secs(r.aOut)).filter((x) => x != null);
    const first = ins.length ? Math.min(...ins) : null, last = outs.length ? Math.max(...outs) : null;
    const fmt = (s) => (s == null ? '' : [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':'));
    const og = first == null ? 0 : roundHalfEven(Math.max(0, first - secs(r0.open)) / 60);
    const cg = last == null ? 0 : roundHalfEven(Math.max(0, secs(r0.close) - last) / 60);
    const mi = rs.filter((r) => !r.aIn).length, mo = rs.filter((r) => !r.aOut).length;
    out.push([r0.store, r0.date, dayName(r0.date), r0.open, r0.close, fmt(first), fmt(last), og, cg,
      first == null ? 'No recorded clock-in' : og > 0 ? 'Potential opening gap' : 'First punch at/before opening',
      last == null ? 'No recorded clock-out' : cg > 0 ? 'Potential closing gap' : 'Last punch at/after closing',
      mi, mo, mi || mo ? 'Review missing punch(es)' : 'All punches recorded', rs.length]);
  }
  return out;
}
const payroll = {
  id: 'payroll',
  label: 'Payroll',
  sheets: [
    { name: 'Employee Punches', aliases: ['Punches', 'Detail', 'Detailed Report', 'Employee Detail', 'Timecards'], help: 'One row per employee per day worked (time-clock export).', period: (r) => ym(r.date), cols: PCOLS },
    { name: 'Store Coverage', aliases: ['Coverage', 'Store-Day Coverage', 'Store Day Coverage'], help: 'Optional. One row per store per day. Calculated automatically from Employee Punches when not provided.',
      period: (r) => ym(r.date), derivedFrom: 'Employee Punches', cols: CCOLS },
    { name: 'Store Hours', aliases: ['Hours', 'Operating Hours'], help: 'Opening hours per store and weekday (e.g. 10:00 AM - 7:00 PM).', key: (r) => r.store, keyLabel: 'Store',
      cols: [{ k: 'store', h: 'Store Name', req: true, aliases: ['Store'] }, ...HDAYS.map((d) => ({ k: d, h: d, t: 'text', aliases: [d.slice(0, 3)] }))] },
  ],
  fromData(P) {
    return {
      'Employee Punches': P.detail.map((a) => Object.fromEntries(PCOLS.map((c, i) => [c.k, a[i]]))),
      'Store Coverage': P.cov.map((a) => Object.fromEntries(CCOLS.map((c, i) => [c.k, a[i]]))),
      'Store Hours': P.hours.map((a) => ({ store: a[0], ...Object.fromEntries(HDAYS.map((d, i) => [d, a[i + 1]])) })),
    };
  },
  toData(R, ctx) {
    const detail = R['Employee Punches'].map((r) => {
      const sched = r.sched || (r.sIn && r.sOut ? 'Scheduled' : 'No schedule');
      const inv = r.inv || (!r.aIn ? 'Missing clock-in' : '');
      const outv = r.outv || (!r.aOut ? 'Missing clock-out' : '');
      let rev = r.rev;
      if (!rev) {
        const a = secs(r.aIn), b = secs(r.aOut), o = secs(r.open), c = secs(r.close);
        if (a == null && b == null) rev = 'Missing clock-in & clock-out';
        else { const late = a != null && a > o, early = b != null && b < c; rev = late && early ? 'After opening & before closing' : late ? 'Clock-in after opening' : early ? 'Clock-out before closing' : 'Within store hours'; }
      }
      return [r.store, r.emp, r.title || '', r.date, r.day || dayName(r.date), r.sIn || '', r.sOut || '', r.open, r.close, r.aIn || '', r.aOut || '',
        num0(r.hs), num0(r.hw), num0(r.ot), num0(r.brk), sched, inv, outv, rev, r.note || (sched === 'No schedule' ? 'No Schedule' : '')];
    });
    const have = new Set(R['Store Coverage'].map((c) => c.store + '\u0001' + c.date));
    let cov = R['Store Coverage'].map((c) => {
      const og = num0(c.og), cg = num0(c.cg);
      return [c.store, c.date, c.day || dayName(c.date), c.open, c.close, c.first || '', c.last || '', og, cg,
        c.orv || (!c.first ? 'No recorded clock-in' : og > 0 ? 'Potential opening gap' : 'First punch at/before opening'),
        c.crv || (!c.last ? 'No recorded clock-out' : cg > 0 ? 'Potential closing gap' : 'Last punch at/after closing'),
        num0(c.mi), num0(c.mo), c.dq || (c.mi || c.mo ? 'Review missing punch(es)' : 'All punches recorded'), num0(c.recs)];
    });
    const missing = R['Employee Punches'].filter((r) => !have.has(r.store + '\u0001' + r.date));
    if (missing.length) cov = cov.concat(deriveCoverage(missing));
    cov.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    const hours = R['Store Hours'].map((r) => [r.store, ...HDAYS.map((d) => r[d] || '')]);
    return { detail, cov, hoursHead: ['Store Name', ...HDAYS], hours, skipped: 0, source: ctx.filename || (ctx.previous && ctx.previous.source) || 'upload' };
  },
  count(data, sheet) { return sheet === 'Store Coverage' ? data.cov.length : null; },
};

/* =================================================================== REPORTING */
const reporting = {
  id: 'reporting',
  label: 'Reporting',
  sheets: [
    { name: 'Sales', aliases: ['Data', 'Raw Data', 'Performance', 'Sheet1'], help: 'One row per employee per month.', period: (r) => r.Month,
      cols: [
        { k: 'Location', h: 'Location', req: true, aliases: ['Store', 'Store Name'] },
        { k: 'EmployeeID', h: 'Employee ID', t: 'text', aliases: ['EmployeeID', 'Emp ID', 'User ID', 'ATTUID'] },
        { k: 'EmployeeName', h: 'Employee Name', req: true, aliases: ['EmployeeName', 'Employee', 'Name', 'Rep'] },
        { k: 'Month', h: 'Month', t: 'month', req: true },
        { k: 'GrossAdds', h: 'Gross Adds', t: 'num', def: 0, aliases: ['GrossAdds', 'Gross', 'GA'] },
        { k: 'Upgrades', h: 'Upgrades', t: 'num', def: 0, aliases: ['Upg', 'Upgrade'] },
        { k: 'Accessories', h: 'Accessories', t: 'num', def: 0, aliases: ['Accessories $', 'Acc', 'Accessory Revenue'] },
        { k: 'DistrictManager', h: 'District Manager', req: true, aliases: ['DistrictManager', 'DM'] },
        { k: 'Year', h: 'Year', t: 'year' },
      ] },
  ],
  fromData(X) {
    return { Sales: X.rows.map((r) => ({ ...r, Month: MS.indexOf(r.Month) + 1, Year: X.year })) };
  },
  toData(R, ctx) {
    const years = R.Sales.map((r) => r.Year).filter(Boolean);
    const year = years.length ? Math.max(...years) : (ctx.previous && ctx.previous.year) || new Date().getFullYear();
    return {
      year,
      rows: R.Sales.map((r) => ({ Location: r.Location, EmployeeID: r.EmployeeID || '', EmployeeName: r.EmployeeName, Month: MS[r.Month - 1],
        GrossAdds: num0(r.GrossAdds), Upgrades: num0(r.Upgrades), Accessories: num0(r.Accessories), DistrictManager: r.DistrictManager })),
    };
  },
};

const TABS = [inventory, banking, payroll, reporting];
module.exports = { TABS, byId: Object.fromEntries(TABS.map((t) => [t.id, t])) };
