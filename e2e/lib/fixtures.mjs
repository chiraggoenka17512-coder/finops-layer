import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(LIB_DIR, "../fixtures");

export const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const VALID_GSTIN_STATES = new Set([
  ...Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, "0")),
  "97",
]);

export function makeRunTag(prefix = "E2E") {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}${ts}${rnd}`;
}

export async function loadStaticFixture(filename) {
  const fullPath = path.join(FIXTURES_DIR, filename);
  return fs.readFile(fullPath);
}

// ============================================================================
// A.1 Indian GSTIN Mod-36 Generator & Helpers
// ============================================================================

export function computeGstinCheckDigit(prefix14) {
  const s = String(prefix14 || "").toUpperCase();
  if (s.length !== 14) {
    throw new Error(`Expected 14-char GSTIN prefix, got length ${s.length}: "${s}"`);
  }
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const val = GSTIN_CHARS.indexOf(s[i]);
    if (val < 0) {
      throw new Error(`Invalid GSTIN character '${s[i]}' at index ${i}`);
    }
    const factor = i % 2 === 0 ? 1 : 2;
    const prod = val * factor;
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  const rem = sum % 36;
  const checkVal = (36 - rem) % 36;
  return GSTIN_CHARS[checkVal];
}

export function makeValidGstin({
  stateCode = "27",
  pan = "AAACT2727Q",
  entity = "1",
  zChar = "Z",
} = {}) {
  const sc = String(stateCode).padStart(2, "0");
  const prefix14 = `${sc}${pan}${entity}${zChar}`.toUpperCase();
  return `${prefix14}${computeGstinCheckDigit(prefix14)}`;
}

export const GSTIN_MAHARASHTRA_1 = "27AAACT2727Q1ZW";
export const GSTIN_MAHARASHTRA_2 = "27AAACR5055K1Z7";
export const GSTIN_MAHARASHTRA_3 = makeValidGstin({ stateCode: "27", pan: "AABCU9603R" });
export const GSTIN_KARNATAKA_1 = makeValidGstin({ stateCode: "29", pan: "AAACI4781P" });
export const GSTIN_KARNATAKA_2 = makeValidGstin({ stateCode: "29", pan: "AABCM1234D" });

export function makeInvalidChecksumGstin(validGstin = GSTIN_MAHARASHTRA_1) {
  const s = String(validGstin).toUpperCase();
  assert.equal(s.length, 15, "validGstin must be 15 chars");
  const last = s[14];
  const idx = GSTIN_CHARS.indexOf(last);
  const badChar = GSTIN_CHARS[(idx + 1) % GSTIN_CHARS.length];
  return s.slice(0, 14) + badChar;
}

export function makeInvalidStateGstin(pan = "AAACT2727Q") {
  const prefix14 = `99${pan}1Z`.toUpperCase();
  return `${prefix14}${computeGstinCheckDigit(prefix14)}`;
}

export function makeMalformedGstin() {
  return "27AAACT2727Q1Z";
}

// ============================================================================
// A.2 Pure-Node ZIP & OOXML .xlsx Builder / Central-Directory Reader
// ============================================================================

export function escapeXml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(str) {
  return String(str ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

export function colName(index) {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function colIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

export function buildZip(entries, { useDataDescriptor = false, method = 8 } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data), "utf8");
    const crc = zlib.crc32(rawBuf) >>> 0;
    const compBuf = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const flags = useDataDescriptor ? 0x0008 : 0x0000;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(useDataDescriptor ? 0 : crc, 14);
    lfh.writeUInt32LE(useDataDescriptor ? 0 : compBuf.length, 18);
    lfh.writeUInt32LE(useDataDescriptor ? 0 : rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (useDataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compBuf.length, 8);
      dd.writeUInt32LE(rawBuf.length, 12);
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compBuf, dd);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function parseZipCentralDirectory(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  assert.ok(b.length >= 22, `ZIP buffer too small: ${b.length} bytes`);

  let eocdOff = -1;
  const minOff = Math.max(0, b.length - 65557);
  for (let i = b.length - 22; i >= minOff; i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  assert.ok(eocdOff >= 0, "ZIP EOCD signature 0x06054b50 not found");

  const entryCount = b.readUInt16LE(eocdOff + 10);
  const cdOffset = b.readUInt32LE(eocdOff + 16);
  let pos = cdOffset;
  const files = new Map();

  for (let i = 0; i < entryCount; i++) {
    assert.equal(b.readUInt32LE(pos), 0x02014b50, `Invalid CD entry signature at ${pos}`);
    const method = b.readUInt16LE(pos + 10);
    const compSize = b.readUInt32LE(pos + 20);
    const uncompSize = b.readUInt32LE(pos + 24);
    const nameLen = b.readUInt16LE(pos + 28);
    const extraLen = b.readUInt16LE(pos + 30);
    const commentLen = b.readUInt16LE(pos + 32);
    const lhOff = b.readUInt32LE(pos + 42);
    const name = b.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    assert.equal(b.readUInt32LE(lhOff), 0x04034b50, `Invalid Local File Header at ${lhOff}`);
    const lhNameLen = b.readUInt16LE(lhOff + 26);
    const lhExtraLen = b.readUInt16LE(lhOff + 28);
    const dataStart = lhOff + 30 + lhNameLen + lhExtraLen;
    const compSlice = b.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    assert.equal(
      data.length,
      uncompSize,
      `Uncompressed size mismatch for ${name}: expected ${uncompSize}, got ${data.length}`
    );

    files.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

export function buildXlsxBuffer(sheets, { useDataDescriptor = false } = {}) {
  const list = Array.isArray(sheets) && sheets.length > 0 ? sheets : [];
  assert.ok(list.length > 0, "buildXlsxBuffer requires at least one sheet");

  const sharedStrings = [];
  const sharedMap = new Map();
  const internString = (val) => {
    const s = String(val ?? "");
    if (sharedMap.has(s)) return sharedMap.get(s);
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    sharedMap.set(s, idx);
    return idx;
  };

  const worksheetEntries = [];
  const sheetMeta = [];

  for (let sIdx = 0; sIdx < list.length; sIdx++) {
    const sheet = list[sIdx];
    const sheetNum = sIdx + 1;
    const sheetName = sheet.name || `Sheet${sheetNum}`;
    const allRows = [];
    if (Array.isArray(sheet.headers) && sheet.headers.length > 0) {
      allRows.push(sheet.headers);
    }
    if (Array.isArray(sheet.rows)) {
      allRows.push(...sheet.rows);
    }

    const rowXmlParts = [];
    for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
      const row = allRows[rIdx] || [];
      const rNum = rIdx + 1;
      const cellParts = [];
      for (let cIdx = 0; cIdx < row.length; cIdx++) {
        const val = row[cIdx];
        if (val === undefined || val === null || val === "") continue;
        const ref = `${colName(cIdx)}${rNum}`;
        if (typeof val === "number" && Number.isFinite(val)) {
          cellParts.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else {
          const idx = internString(val);
          cellParts.push(`<c r="${ref}" t="s"><v>${idx}</v></c>`);
        }
      }
      rowXmlParts.push(`<row r="${rNum}">${cellParts.join("")}</row>`);
    }

    const sheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<sheetData>${rowXmlParts.join("")}</sheetData>` +
      `</worksheet>`;

    worksheetEntries.push({
      name: `xl/worksheets/sheet${sheetNum}.xml`,
      data: sheetXml,
    });
    sheetMeta.push({ sheetNum, sheetName });
  }

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    sheetMeta
      .map(
        (m) =>
          `<Override PartName="/xl/worksheets/sheet${m.sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join("") +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    sheetMeta
      .map(
        (m) =>
          `<sheet name="${escapeXml(m.sheetName)}" sheetId="${m.sheetNum}" r:id="rId${m.sheetNum}"/>`
      )
      .join("") +
    `</sheets></workbook>`;

  const wbRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheetMeta
      .map(
        (m) =>
          `<Relationship Id="rId${m.sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${m.sheetNum}.xml"/>`
      )
      .join("") +
    `<Relationship Id="rId${sheetMeta.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sheetMeta.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
    `</styleSheet>`;

  const sstXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t>${escapeXml(s)}</t></si>`).join("") +
    `</sst>`;

  return buildZip(
    [
      { name: "[Content_Types].xml", data: contentTypesXml },
      { name: "_rels/.rels", data: rootRelsXml },
      { name: "xl/workbook.xml", data: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", data: wbRelsXml },
      { name: "xl/styles.xml", data: stylesXml },
      { name: "xl/sharedStrings.xml", data: sstXml },
      ...worksheetEntries,
    ],
    { useDataDescriptor }
  );
}

function parseSharedStrings(xmlText) {
  const strings = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRegex.exec(xmlText)) !== null) {
    const inner = m[1];
    const tParts = [];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRegex.exec(inner)) !== null) {
      tParts.push(unescapeXml(tm[1]));
    }
    strings.push(tParts.join(""));
  }
  return strings;
}

function parseWorksheetRows(sheetXml, sharedStrings) {
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRegex.exec(sheetXml)) !== null) {
    const rowBody = rm[1];
    const rowCells = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm;
    let fallbackCol = 0;
    while ((cm = cellRegex.exec(rowBody)) !== null) {
      const attrs = cm[1];
      const cellBody = cm[2];
      const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refMatch ? colIndex(refMatch[1]) : fallbackCol;
      fallbackCol = colIdx + 1;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : "";

      let value = "";
      if (cellType === "inlineStr") {
        const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(cellBody);
        value = tm ? unescapeXml(tm[1]) : "";
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellBody);
        const rawV = vm ? unescapeXml(vm[1]) : "";
        if (cellType === "s") {
          const sIdx = Number(rawV);
          value = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length
            ? sharedStrings[sIdx]
            : rawV;
        } else if (cellType === "str" || cellType === "e") {
          value = rawV;
        } else if (cellType === "b") {
          value = rawV === "1" ? "true" : "false";
        } else if (rawV !== "" && !Number.isNaN(Number(rawV))) {
          value = Number(rawV);
        } else {
          value = rawV;
        }
      }

      while (rowCells.length <= colIdx) rowCells.push("");
      rowCells[colIdx] = value;
    }
    if (rowCells.length > 0) rows.push(rowCells);
  }
  return rows;
}

export function parseXlsxBuffer(buf) {
  const files = parseZipCentralDirectory(buf);
  assert.ok(files.has("[Content_Types].xml"), "Missing [Content_Types].xml in .xlsx");
  assert.ok(files.has("xl/workbook.xml"), "Missing xl/workbook.xml in .xlsx");

  const sharedStrings = files.has("xl/sharedStrings.xml")
    ? parseSharedStrings(files.get("xl/sharedStrings.xml").toString("utf8"))
    : [];

  const workbookXml = files.get("xl/workbook.xml").toString("utf8");
  const relsXml = files.has("xl/_rels/workbook.xml.rels")
    ? files.get("xl/_rels/workbook.xml.rels").toString("utf8")
    : "";

  const relMap = new Map();
  const relRegex = /<Relationship\b([^>]*)\/?>/g;
  let relm;
  while ((relm = relRegex.exec(relsXml)) !== null) {
    const attrs = relm[1];
    const idM = /\bId="([^"]+)"/.exec(attrs);
    const tgtM = /\bTarget="([^"]+)"/.exec(attrs);
    if (idM && tgtM) {
      let target = tgtM[1].replace(/^\/+/, "");
      if (!target.startsWith("xl/")) target = `xl/${target}`;
      relMap.set(idM[1], target);
    }
  }

  const sheets = [];
  const sheetRegex = /<sheet\b([^>]*)\/?>/g;
  let sm;
  let fallbackIdx = 1;
  while ((sm = sheetRegex.exec(workbookXml)) !== null) {
    const attrs = sm[1];
    const nameM = /\bname="([^"]+)"/.exec(attrs);
    const rIdM = /\br:id="([^"]+)"/.exec(attrs);
    const sheetName = nameM ? unescapeXml(nameM[1]) : `Sheet${fallbackIdx}`;
    const target =
      (rIdM && relMap.get(rIdM[1])) || `xl/worksheets/sheet${fallbackIdx}.xml`;
    fallbackIdx++;

    const sheetBuf = files.get(target);
    assert.ok(sheetBuf, `Missing worksheet XML "${target}" referenced by "${sheetName}"`);
    const sheetXml = sheetBuf.toString("utf8");
    assert.ok(
      sheetXml.includes("<worksheet") && sheetXml.includes("<sheetData"),
      `Worksheet ${target} missing <worksheet>/<sheetData>`
    );
    const rows = parseWorksheetRows(sheetXml, sharedStrings);
    sheets.push({
      name: sheetName,
      target,
      headers: rows[0] ?? [],
      rows,
    });
  }

  if (sheets.length === 0) {
    for (const [name, data] of files.entries()) {
      if (name.startsWith("xl/worksheets/") && name.endsWith(".xml")) {
        const rows = parseWorksheetRows(data.toString("utf8"), sharedStrings);
        sheets.push({ name, target: name, headers: rows[0] ?? [], rows });
      }
    }
  }

  assert.ok(sheets.length >= 1, "Expected at least 1 worksheet in .xlsx");
  return {
    sheets,
    byName: Object.fromEntries(sheets.map((s) => [s.name, s])),
  };
}

// ============================================================================
// A.3 Multi-Format Document & Lock File Generators
// ============================================================================

function csvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export const DEFAULT_CSV_HEADERS = [
  "invoice_no",
  "invoice_date",
  "vendor_name",
  "vendor_gstin",
  "hsn_sac",
  "taxable_amount",
  "cgst",
  "sgst",
  "igst",
  "total_amount",
  "ledger_code",
  "cost_center",
];

export function buildInvoiceCsv(invoices, { headers = DEFAULT_CSV_HEADERS } = {}) {
  const lines = [headers.map(csvCell).join(",")];
  for (const inv of invoices) {
    const row = headers.map((h) => {
      if (Array.isArray(inv)) return inv[headers.indexOf(h)] ?? "";
      return inv[h] ?? "";
    });
    lines.push(row.map(csvCell).join(","));
  }
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

export function buildInvoiceTxt(inv) {
  const lines = [
    `INVOICE: ${inv.invoice_no}`,
    `DATE: ${inv.invoice_date}`,
    `VENDOR: ${inv.vendor_name}`,
    `GSTIN: ${inv.vendor_gstin}`,
    `HSN/SAC: ${inv.hsn_sac}`,
    `TAXABLE_AMOUNT: ${inv.taxable_amount}`,
    `CGST: ${inv.cgst ?? 0}`,
    `SGST: ${inv.sgst ?? 0}`,
    `IGST: ${inv.igst ?? 0}`,
    `TOTAL_AMOUNT: ${inv.total_amount}`,
    `LEDGER_CODE: ${inv.ledger_code ?? "5100"}`,
    `COST_CENTER: ${inv.cost_center ?? "OPS"}`,
    `DESCRIPTION: ${inv.description ?? "Professional services invoice"}`,
  ];
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

function escapePdfText(s) {
  return String(s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

export function buildMinimalPdf(lines) {
  const textOps = ["BT", "/F1 11 Tf", "50 750 Td", "15 TL"];
  for (let i = 0; i < lines.length; i++) {
    const prefix = i === 0 ? "" : "T* ";
    textOps.push(`${prefix}(${escapePdfText(lines[i])}) Tj`);
  }
  textOps.push("ET");
  const streamBody = textOps.join("\n") + "\n";
  const streamLen = Buffer.byteLength(streamBody, "utf8");

  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objs.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

export function buildTallyPrimeXml(vouchers) {
  const items = vouchers.map((v) => {
    const dateCompact = String(v.invoice_date || "2026-11-15").replace(/-/g, "");
    const taxable = Number(v.taxable_amount || 0);
    const cgst = Number(v.cgst || 0);
    const sgst = Number(v.sgst || 0);
    const igst = Number(v.igst || 0);
    const total = Number(v.total_amount ?? taxable + cgst + sgst + igst);
    const expenseLedger = v.expense_ledger || v.ledger_code || "IT & Cloud Expenses";

    const dutyEntries = [];
    if (cgst > 0) {
      dutyEntries.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Input CGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${cgst.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`
      );
    }
    if (sgst > 0) {
      dutyEntries.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Input SGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${sgst.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`
      );
    }
    if (igst > 0) {
      dutyEntries.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Input IGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${igst.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`
      );
    }

    return (
      `<TALLYMESSAGE xmlns:UDF="TallyUDF">` +
      `<VOUCHER VCHTYPE="Purchase" ACTION="Create">` +
      `<DATE>${escapeXml(dateCompact)}</DATE>` +
      `<VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>` +
      `<VOUCHERNUMBER>${escapeXml(v.invoice_no)}</VOUCHERNUMBER>` +
      `<REFERENCE>${escapeXml(v.invoice_no)}</REFERENCE>` +
      `<PARTYLEDGERNAME>${escapeXml(v.vendor_name)}</PARTYLEDGERNAME>` +
      `<PARTYGSTIN>${escapeXml(v.vendor_gstin)}</PARTYGSTIN>` +
      `<HSNSACCODE>${escapeXml(v.hsn_sac)}</HSNSACCODE>` +
      `<NARRATION>${escapeXml(v.narration || `Purchase ${v.invoice_no} HSN ${v.hsn_sac}`)}</NARRATION>` +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(expenseLedger)}</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${taxable.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
      dutyEntries.join("") +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(v.vendor_name)}</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>${total.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
      `</VOUCHER>` +
      `</TALLYMESSAGE>`
    );
  });

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ENVELOPE>\n` +
    `  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n` +
    `  <BODY>\n` +
    `    <IMPORTDATA>\n` +
    `      <REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC>\n` +
    `      <REQUESTDATA>\n` +
    `        ${items.join("\n        ")}\n` +
    `      </REQUESTDATA>\n` +
    `    </IMPORTDATA>\n` +
    `  </BODY>\n` +
    `</ENVELOPE>\n`
  );
}

export function buildInvoiceJson(invoices) {
  return Buffer.from(JSON.stringify({ invoices }, null, 2), "utf8");
}

export function buildTempLockFile(targetName = "AP_Ledger.xlsx") {
  const filename = targetName.startsWith("~$") ? targetName : `~$${targetName}`;
  const buf = Buffer.alloc(165, 0);
  const owner = Buffer.from("FinOpsOperator", "utf8");
  buf[0] = owner.length;
  owner.copy(buf, 1);
  return { filename, buffer: buf };
}

export function buildGstRatesV2Payload(version = "v2") {
  return {
    version,
    effective_date: "2026-12-01",
    source_notification: "CBIC-Notification-14/2026-CT(Rate)",
    rules: [
      {
        hsn_sac: "998314",
        description: "IT design and development services (revised)",
        rate_pct: 12,
        effective_date: "2026-12-01",
        notification_ref: "CBIC-14/2026",
      },
      {
        hsn_sac: "998313",
        description: "IT consulting services",
        rate_pct: 18,
        effective_date: "2026-12-01",
        notification_ref: "CBIC-14/2026",
      },
      {
        hsn_sac: "8471",
        description: "Laptops and ADP machines",
        rate_pct: 18,
        effective_date: "2026-12-01",
        notification_ref: "CBIC-14/2026",
      },
      {
        hsn_sac: "996311",
        description: "Food and catering",
        rate_pct: 5,
        effective_date: "2026-12-01",
        notification_ref: "CBIC-14/2026",
      },
      {
        hsn_sac: "996511",
        description: "Road freight transport services",
        rate_pct: 12,
        effective_date: "2026-12-01",
        notification_ref: "CBIC-14/2026",
      },
    ],
  };
}

export function buildGstRatesV1RestorePayload(version = "v1") {
  return {
    version,
    effective_date: "2024-04-01",
    source_notification: "CBIC-Notification-11/2017-CT(Rate)",
    rules: [
      {
        hsn_sac: "998314",
        description: "IT design and development services",
        rate_pct: 18,
        effective_date: "2024-04-01",
        notification_ref: "CBIC-11/2017",
      },
      {
        hsn_sac: "998313",
        description: "IT consulting services",
        rate_pct: 18,
        effective_date: "2024-04-01",
        notification_ref: "CBIC-11/2017",
      },
      {
        hsn_sac: "8471",
        description: "Laptops and ADP machines",
        rate_pct: 18,
        effective_date: "2024-04-01",
        notification_ref: "CBIC-11/2017",
      },
      {
        hsn_sac: "996311",
        description: "Food and catering",
        rate_pct: 5,
        effective_date: "2024-04-01",
        notification_ref: "CBIC-11/2017",
      },
      {
        hsn_sac: "996511",
        description: "Road freight transport services",
        rate_pct: 12,
        effective_date: "2024-04-01",
        notification_ref: "CBIC-11/2017",
      },
    ],
  };
}

export function buildGstr2bPayload({ period = "2026-11", entries = [] } = {}) {
  return {
    period,
    entries: entries.map((e) => ({
      period: e.period || period,
      supplier_gstin: e.supplier_gstin,
      supplier_name: e.supplier_name,
      invoice_no: e.invoice_no,
      invoice_date: e.invoice_date || "2026-11-10",
      taxable_amount: Number(e.taxable_amount),
      cgst: Number(e.cgst || 0),
      sgst: Number(e.sgst || 0),
      igst: Number(e.igst || 0),
      total_amount: Number(
        e.total_amount ?? Number(e.taxable_amount) + Number(e.cgst || 0) + Number(e.sgst || 0) + Number(e.igst || 0)
      ),
    })),
  };
}

// ============================================================================
// A.4 WhatsApp Webhook & X-Hub-Signature-256 Helper
// ============================================================================

export function signWhatsAppPayload(rawBodyString, appSecret) {
  const hex = crypto
    .createHmac("sha256", appSecret)
    .update(rawBodyString, "utf8")
    .digest("hex");
  return `sha256=${hex}`;
}

export function buildWhatsAppWebhookBody({
  sender = "919820011223",
  invoiceText,
  messageId = `wamid.${Date.now()}`,
  timestamp = String(Math.floor(Date.now() / 1000)),
} = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WA_BIZ_1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              contacts: [{ profile: { name: "Vendor Finance" }, wa_id: sender }],
              messages: [
                {
                  from: sender,
                  id: messageId,
                  timestamp,
                  type: "text",
                  text: { body: invoiceText },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}
