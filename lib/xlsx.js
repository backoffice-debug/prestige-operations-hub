'use strict';
/*
 * Minimal, dependency-free .xlsx / .csv reader and .xlsx writer.
 * Reader returns: { sheets: [{ name, rows: [[cell,...],...] }] }
 * Cells are strings, numbers, booleans or null. Date-formatted cells are
 * returned as ISO strings: "YYYY-MM-DD", "HH:MM:SS" or "YYYY-MM-DD HH:MM:SS".
 */
const zlib = require('zlib');

const MAX_UNZIPPED = 300 * 1024 * 1024; // guard against zip bombs

/* ------------------------------------------------------------------ ZIP */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid .xlsx file (zip directory not found).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt .xlsx file (bad zip entry).');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    entries[name.replace(/^\/+/, '')] = { method, csize, usize, off };
    p += 46 + nlen + xlen + clen;
  }
  let total = 0;
  return {
    has: (n) => !!entries[n],
    names: () => Object.keys(entries),
    read(name) {
      const e = entries[name];
      if (!e) return null;
      const lh = e.off;
      if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('Corrupt .xlsx file (bad local header).');
      const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
      const raw = buf.subarray(start, start + e.csize);
      let out;
      if (e.method === 0) out = raw;
      else if (e.method === 8) out = zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED });
      else throw new Error('Unsupported compression in .xlsx file.');
      total += out.length;
      if (total > MAX_UNZIPPED) throw new Error('Workbook is too large once uncompressed.');
      return out.toString('utf8');
    },
  };
}

/* ------------------------------------------------------------------ XML helpers */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unesc(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()];
  }).replace(/_x([0-9A-F]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}
function attr(tag, name) {
  const m = new RegExp('\\s' + name + '="([^"]*)"').exec(tag);
  return m ? unesc(m[1]) : null;
}
function textOf(xml) { // concatenate <t> runs, ignore phonetic runs
  xml = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(xml))) out += m[1] ? unesc(m[1]) : '';
  return out;
}

/* ------------------------------------------------------------------ dates */
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
function isDateFormat(code) {
  if (!code) return false;
  const c = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  return /[dmyhs]/i.test(c) && !/^[#0.,%\s]*$/.test(c);
}
function serialToISO(v, date1904) {
  if (date1904) v += 1462;
  const whole = Math.floor(v);
  let secs = Math.round((v - whole) * 86400);
  let days = whole;
  if (secs >= 86400) { secs -= 86400; days += 1; }
  const hh = String(Math.floor(secs / 3600)).padStart(2, '0');
  const mi = String(Math.floor(secs / 60) % 60).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  const time = `${hh}:${mi}:${ss}`;
  if (days === 0) return time;
  const ms = Date.UTC(1899, 11, 30) + days * 86400000;
  const date = new Date(ms).toISOString().slice(0, 10);
  return secs ? `${date} ${time}` : date;
}

function colIndex(ref) {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

/* ------------------------------------------------------------------ XLSX reader */
function readXlsx(buf) {
  const z = readZip(buf);
  const wb = z.read('xl/workbook.xml');
  if (!wb) throw new Error('This does not look like an Excel workbook (.xlsx).');
  const date1904 = /date1904="(1|true)"/.test(wb);
  const rels = {};
  (z.read('xl/_rels/workbook.xml.rels') || '').replace(/<Relationship\b[^>]*>/g, (t) => {
    rels[attr(t, 'Id')] = attr(t, 'Target');
  });
  const shared = [];
  const sst = z.read('xl/sharedStrings.xml');
  if (sst) sst.replace(/<si>([\s\S]*?)<\/si>|<si\/>/g, (m, inner) => { shared.push(inner ? textOf(inner) : ''); });
  const dateStyle = [];
  const styles = z.read('xl/styles.xml');
  if (styles) {
    const fmts = {};
    styles.replace(/<numFmt\b[^>]*>/g, (t) => { fmts[+attr(t, 'numFmtId')] = attr(t, 'formatCode'); });
    const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles);
    if (xfs) xfs[1].replace(/<xf\b[^>]*>/g, (t) => {
      const id = +(attr(t, 'numFmtId') || 0);
      dateStyle.push(BUILTIN_DATE.has(id) || (id >= 164 && isDateFormat(fmts[id])));
    });
  }
  const sheets = [];
  wb.replace(/<sheet\b[^>]*>/g, (t) => {
    const name = attr(t, 'name');
    const rid = attr(t, 'r:id') || attr(t, 'id');
    let target = rels[rid];
    if (!target) return;
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const xml = z.read(target);
    if (xml == null) return;
    sheets.push({ name, rows: parseSheet(xml, shared, dateStyle, date1904) });
  });
  return { sheets };
}

function parseSheet(xml, shared, dateStyle, date1904) {
  const rows = [];
  const data = /<sheetData\b[^>]*>([\s\S]*)<\/sheetData>/.exec(xml);
  if (!data) return rows;
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g;
  let rm, autoRow = 0;
  while ((rm = rowRe.exec(data[1]))) {
    const rAttr = attr(rm[1] || rm[3] || '', 'r');
    const ri = rAttr ? +rAttr - 1 : autoRow;
    autoRow = ri + 1;
    const row = [];
    const body = rm[2] || '';
    const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm, autoCol = 0;
    while ((cm = cRe.exec(body))) {
      const a = cm[1], inner = cm[2] || '';
      const ref = attr(a, 'r');
      const ci = ref ? colIndex(ref) : autoCol;
      autoCol = ci + 1;
      const t = attr(a, 't') || 'n';
      const s = +(attr(a, 's') || 0);
      const vm = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
      const v = vm ? unesc(vm[1]) : null;
      let val = null;
      if (t === 's') val = v == null ? null : shared[+v];
      else if (t === 'inlineStr') val = textOf(inner);
      else if (t === 'str') val = v;
      else if (t === 'b') val = v === '1';
      else if (t === 'e') val = null;
      else if (t === 'd') val = v;
      else if (v != null && v !== '') {
        const num = +v;
        val = dateStyle[s] && isFinite(num) ? serialToISO(num, date1904) : num;
      }
      if (typeof val === 'string' && val === '') val = null;
      row[ci] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = null;
    rows[ri] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

/* ------------------------------------------------------------------ CSV reader */
function readCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.map((r) => r.map((c) => {
    const t = c.trim();
    if (t === '') return null;
    if (/^-?\$?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(t) && !/^-?0\d/.test(t)) return +t.replace(/[$,]/g, '');
    return t;
  }));
}

function readWorkbook(buf, filename) {
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip) return readXlsx(buf);
  if (buf.length > 8 && buf.readUInt32LE(0) === 0xe011cfd0) {
    throw new Error('This is an old .xls file. Open it in Excel and use File › Save As › Excel Workbook (.xlsx), then upload again.');
  }
  if (/\.csv$/i.test(filename || '') || /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]*$/.test(buf.subarray(0, 2000).toString('utf8'))) {
    return { sheets: [{ name: (filename || 'Sheet1').replace(/\.[^.]+$/, ''), rows: readCsv(buf.toString('utf8')) }], csv: true };
  }
  throw new Error('Unsupported file type. Please upload an .xlsx (or .csv) file.');
}

/* ------------------------------------------------------------------ XLSX writer */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

function zip(files) {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nb = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp);
    centrals.push(ch, nb);
    off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const xesc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
function colName(i) { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }

/** sheets: [{ name, header: [..], rows: [[..]], widths?: [..], notes?: [[..]] }] */
function writeXlsx(sheets) {
  const files = [];
  const sheetXml = sheets.map((sh) => {
    const all = [sh.header, ...sh.rows];
    const widths = sh.header.map((h, i) => Math.min(60, Math.max(10, String(h).length + 2,
      ...sh.rows.slice(0, 300).map((r) => (r[i] == null ? 0 : String(r[i]).length + 1)))));
    const rowsXml = all.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      if (v == null || v === '') return '';
      const ref = colName(ci) + (ri + 1);
      const st = ri === 0 ? ' s="1"' : '';
      if (typeof v === 'number' && isFinite(v)) return `<c r="${ref}"${st}><v>${v}</v></c>`;
      if (typeof v === 'boolean') return `<c r="${ref}" t="b"${st}><v>${v ? 1 : 0}</v></c>`;
      return `<c r="${ref}" t="inlineStr"${st}><is><t xml:space="preserve">${xesc(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
    const lastCol = colName(Math.max(0, sh.header.length - 1));
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${rowsXml}</sheetData>${sh.rows.length && sh.header.length ? `<autoFilter ref="A1:${lastCol}${all.length}"/>` : ''}</worksheet>`;
  });
  files.push(['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`]);
  files.push(['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
  files.push(['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xesc(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`]);
  files.push(['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`]);
  files.push(['xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B1F4D"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`]);
  sheetXml.forEach((x, i) => files.push([`xl/worksheets/sheet${i + 1}.xml`, x]));
  return zip(files);
}

module.exports = { readWorkbook, readXlsx, readCsv, writeXlsx, serialToISO };
