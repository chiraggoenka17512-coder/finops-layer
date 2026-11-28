import zlib from "node:zlib";

export interface ParsedInvoiceRecord {
  vendor_name: string;
  vendor_gstin: string;
  invoice_no: string;
  invoice_date: string;
  hsn_sac: string;
  taxable_amount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total_amount: number;
  place_of_supply: string;
  ledger_code: string;
  cost_center: string;
  description?: string;
}

export interface ParsedSheetProfile {
  sheetName: string;
  headers: string[];
  dateFormat: string;
}

export function round2(val: number): number {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

export function escapeXml(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(str: string): string {
  return String(str ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function colName(index: number): string {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function colIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

export function buildZip(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const crc = zlib.crc32(rawBuf) >>> 0;
    const compBuf = zlib.deflateRawSync(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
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

    localParts.push(lfh, nameBuf, compBuf);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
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

export function buildXlsxBuffer(
  sheets: Array<{ name: string; headers: string[]; rows: Array<Array<string | number>> }>
): Buffer {
  const sharedStrings: string[] = [];
  const sharedMap = new Map<string, number>();
  const internString = (val: unknown) => {
    const s = String(val ?? "");
    const existing = sharedMap.get(s);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    sharedMap.set(s, idx);
    return idx;
  };

  const worksheetEntries: Array<{ name: string; data: string }> = [];
  const sheetMeta: Array<{ sheetNum: number; sheetName: string }> = [];

  sheets.forEach((sheet, sIdx) => {
    const sheetNum = sIdx + 1;
    const sheetName = (sheet.name || `Sheet${sheetNum}`).slice(0, 31);
    const allRows: Array<Array<string | number>> = [sheet.headers, ...sheet.rows];
    const rowXmlParts: string[] = [];

    allRows.forEach((row, rIdx) => {
      const rNum = rIdx + 1;
      const cellParts: string[] = [];
      row.forEach((val, cIdx) => {
        if (val === undefined || val === null || val === "") return;
        const ref = `${colName(cIdx)}${rNum}`;
        if (typeof val === "number" && Number.isFinite(val)) {
          cellParts.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else {
          const idx = internString(val);
          cellParts.push(`<c r="${ref}" t="s"><v>${idx}</v></c>`);
        }
      });
      rowXmlParts.push(`<row r="${rNum}">${cellParts.join("")}</row>`);
    });

    const sheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<sheetData>${rowXmlParts.join("")}</sheetData>` +
      `</worksheet>`;

    worksheetEntries.push({ name: `xl/worksheets/sheet${sheetNum}.xml`, data: sheetXml });
    sheetMeta.push({ sheetNum, sheetName });
  });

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

  return buildZip([
    { name: "[Content_Types].xml", data: contentTypesXml },
    { name: "_rels/.rels", data: rootRelsXml },
    { name: "xl/workbook.xml", data: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", data: wbRelsXml },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/sharedStrings.xml", data: sstXml },
    ...worksheetEntries,
  ]);
}

function parseZipCentralDirectory(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error("Invalid XLSX/ZIP archive");
  }
  let eocdOff = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) {
    throw new Error("Invalid XLSX archive: missing ZIP EOCD");
  }

  const entryCount = buf.readUInt16LE(eocdOff + 10);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  let pos = cdOffset;
  const files = new Map<string, Buffer>();

  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory entry");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lhOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    if (buf.readUInt32LE(lhOff) !== 0x04034b50) {
      throw new Error("Invalid ZIP local file header");
    }
    const lhNameLen = buf.readUInt16LE(lhOff + 26);
    const lhExtraLen = buf.readUInt16LE(lhOff + 28);
    const dataStart = lhOff + 30 + lhNameLen + lhExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method}`);
    }
    files.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function parseSharedStrings(xmlText: string): string[] {
  const strings: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRegex.exec(xmlText)) !== null) {
    const tParts: string[] = [];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRegex.exec(m[1])) !== null) {
      tParts.push(unescapeXml(tm[1]));
    }
    strings.push(tParts.join(""));
  }
  return strings;
}

function parseWorksheetRows(sheetXml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRegex.exec(sheetXml)) !== null) {
    const rowCells: string[] = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm: RegExpExecArray | null;
    let fallbackCol = 0;
    while ((cm = cellRegex.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const body = cm[2];
      const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs);
      const cIdx = refMatch ? colIndex(refMatch[1]) : fallbackCol;
      fallbackCol = cIdx + 1;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : "";
      let value = "";

      if (cellType === "inlineStr") {
        const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
        value = tm ? unescapeXml(tm[1]) : "";
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawV = vm ? unescapeXml(vm[1]) : "";
        if (cellType === "s") {
          const sIdx = Number(rawV);
          value = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : rawV;
        } else {
          value = rawV;
        }
      }
      while (rowCells.length <= cIdx) rowCells.push("");
      rowCells[cIdx] = value;
    }
    if (rowCells.some((c) => c.trim() !== "")) {
      rows.push(rowCells);
    }
  }
  return rows;
}

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((v) => v !== "")) rows.push(row);
  return rows;
}

function normalizeHeader(h: string): string {
  return String(h || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function parseNumber(val: unknown): number {
  const cleaned = String(val ?? "")
    .replace(/[₹,\s]/g, "")
    .trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function normalizeDateStr(raw: string): string {
  const s = String(raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return s || new Date().toISOString().slice(0, 10);
}

function mapRowToInvoice(headers: string[], row: string[]): ParsedInvoiceRecord | null {
  const norm = headers.map(normalizeHeader);
  const get = (...keys: string[]): string => {
    for (const k of keys) {
      const idx = norm.findIndex((h) => h === k || h.includes(k));
      if (idx >= 0 && row[idx] !== undefined && String(row[idx]).trim() !== "") {
        return String(row[idx]).trim();
      }
    }
    return "";
  };

  const invoiceNo = get("invoiceno", "invno", "billno", "vouchernumber", "invoicenumber", "reference");
  const vendorName = get("vendorname", "suppliername", "supplier", "partyname", "party", "vendor");
  const vendorGstin = get("vendorgstin", "suppliergstin", "partygstin", "gstin").toUpperCase();
  const hsnSac = get("hsnsac", "hsncode", "saccode", "hsn", "sac");
  const invoiceDate = normalizeDateStr(get("invoicedate", "invdate", "billdate", "date"));
  const taxable = parseNumber(get("taxableamount", "taxable", "netamt", "netamount", "subtotal", "amount"));
  const cgst = parseNumber(get("cgst"));
  const sgst = parseNumber(get("sgst"));
  const igst = parseNumber(get("igst"));
  const rawTotal = parseNumber(get("totalamount", "totalamt", "total", "grandtotal"));
  const total = rawTotal > 0 ? rawTotal : round2(taxable + cgst + sgst + igst);
  const pos = get("placeofsupply", "statecode", "pos") || (vendorGstin.length >= 2 ? vendorGstin.slice(0, 2) : "");
  const ledgerCode = get("ledgercode", "glcode", "ledger", "accountcode");
  const costCenter = get("costcenter", "cc", "department");

  if (!invoiceNo && !vendorName && taxable === 0 && total === 0) return null;

  return {
    vendor_name: vendorName || "Unknown Vendor",
    vendor_gstin: vendorGstin,
    invoice_no: invoiceNo || `INV-${Date.now()}`,
    invoice_date: invoiceDate,
    hsn_sac: hsnSac,
    taxable_amount: round2(taxable || Math.max(0, total - cgst - sgst - igst)),
    cgst: round2(cgst),
    sgst: round2(sgst),
    igst: round2(igst),
    total_amount: round2(total),
    place_of_supply: pos,
    ledger_code: ledgerCode,
    cost_center: costCenter,
  };
}

export function parseCsvBuffer(buf: Buffer): { records: ParsedInvoiceRecord[]; profile?: ParsedSheetProfile } {
  const rows = parseCsvRows(buf.toString("utf8"));
  if (rows.length < 2) return { records: [] };
  const headers = rows[0];
  const records: ParsedInvoiceRecord[] = [];
  for (let i = 1; i < rows.length; i++) {
    const inv = mapRowToInvoice(headers, rows[i]);
    if (inv) records.push(inv);
  }
  return {
    records,
    profile: { sheetName: "CSV", headers, dateFormat: "YYYY-MM-DD" },
  };
}

export function parseXlsxFile(buf: Buffer): { records: ParsedInvoiceRecord[]; profile?: ParsedSheetProfile } {
  if (!buf || buf.length < 64) {
    throw new Error("Empty or corrupt XLSX file");
  }
  const files = parseZipCentralDirectory(buf);
  if (!files.has("xl/workbook.xml")) {
    throw new Error("Invalid XLSX: missing xl/workbook.xml");
  }

  const sharedStrings = files.has("xl/sharedStrings.xml")
    ? parseSharedStrings(files.get("xl/sharedStrings.xml")!.toString("utf8"))
    : [];

  const workbookXml = files.get("xl/workbook.xml")!.toString("utf8");
  const relsXml = files.has("xl/_rels/workbook.xml.rels")
    ? files.get("xl/_rels/workbook.xml.rels")!.toString("utf8")
    : "";

  const relMap = new Map<string, string>();
  const relRegex = /<Relationship\b([^>]*)\/?>/g;
  let relm: RegExpExecArray | null;
  while ((relm = relRegex.exec(relsXml)) !== null) {
    const idM = /\bId="([^"]+)"/.exec(relm[1]);
    const tgtM = /\bTarget="([^"]+)"/.exec(relm[1]);
    if (idM && tgtM) {
      let target = tgtM[1].replace(/^\/+/, "");
      if (!target.startsWith("xl/")) target = `xl/${target}`;
      relMap.set(idM[1], target);
    }
  }

  const records: ParsedInvoiceRecord[] = [];
  let firstProfile: ParsedSheetProfile | undefined;

  const sheetRegex = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  let idx = 1;
  while ((sm = sheetRegex.exec(workbookXml)) !== null) {
    const nameM = /\bname="([^"]+)"/.exec(sm[1]);
    const rIdM = /\br:id="([^"]+)"/.exec(sm[1]);
    const sheetName = nameM ? unescapeXml(nameM[1]) : `Sheet${idx}`;
    const target = (rIdM && relMap.get(rIdM[1])) || `xl/worksheets/sheet${idx}.xml`;
    idx++;

    const sheetBuf = files.get(target);
    if (!sheetBuf) continue;
    const rows = parseWorksheetRows(sheetBuf.toString("utf8"), sharedStrings);
    if (rows.length < 2) continue;

    const headers = rows[0];
    const sampleDate = rows[1]?.[1] || "";
    const dateFormat = /^\d{2}-\d{2}-\d{4}$/.test(sampleDate) ? "DD-MM-YYYY" : "YYYY-MM-DD";
    if (!firstProfile) {
      firstProfile = { sheetName, headers, dateFormat };
    }
    for (let r = 1; r < rows.length; r++) {
      const inv = mapRowToInvoice(headers, rows[r]);
      if (inv) records.push(inv);
    }
  }

  return { records, profile: firstProfile };
}

export function parseKeyValueInvoiceText(text: string): ParsedInvoiceRecord[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const kv = new Map<string, string>();
  for (const line of lines) {
    const m = /^([A-Za-z0-9_/\-\s]+?)\s*[:=]\s*(.+)$/.exec(line);
    if (m) {
      const key = normalizeHeader(m[1]);
      kv.set(key, m[2].trim());
    }
  }

  const get = (...keys: string[]) => {
    for (const k of keys) {
      if (kv.has(k)) return kv.get(k)!;
    }
    return "";
  };

  let invoiceNo = get("invoice", "invoiceno", "invoicenumber", "invno", "billno");
  if (!invoiceNo) {
    const m = /\b(INV[-A-Z0-9]+|WA[-A-Z0-9]+|PDF[-A-Z0-9]+|TXT[-A-Z0-9]+)\b/i.exec(text);
    if (m) invoiceNo = m[1];
  }
  let vendorGstin = get("gstin", "vendorgstin", "suppliergstin").toUpperCase();
  if (!vendorGstin) {
    const gm = /\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/.exec(text.toUpperCase());
    if (gm) vendorGstin = gm[1];
  }
  const vendorName = get("vendor", "vendorname", "supplier", "party") || "Text Invoice Vendor";
  const invoiceDate = normalizeDateStr(get("date", "invoicedate"));
  const hsnSac = get("hsnsac", "hsn", "sac", "hsncode");
  const taxable = parseNumber(get("taxableamount", "taxable", "subtotal", "amount"));
  const cgst = parseNumber(get("cgst"));
  const sgst = parseNumber(get("sgst"));
  const igst = parseNumber(get("igst"));
  const total = parseNumber(get("totalamount", "total")) || round2(taxable + cgst + sgst + igst);
  const ledgerCode = get("ledgercode", "ledger");
  const costCenter = get("costcenter");

  if (!invoiceNo && taxable === 0 && total === 0) return [];

  return [
    {
      vendor_name: vendorName,
      vendor_gstin: vendorGstin,
      invoice_no: invoiceNo || `TXT-${Date.now()}`,
      invoice_date: invoiceDate,
      hsn_sac: hsnSac,
      taxable_amount: round2(taxable || Math.max(0, total - cgst - sgst - igst)),
      cgst: round2(cgst),
      sgst: round2(sgst),
      igst: round2(igst),
      total_amount: round2(total),
      place_of_supply: vendorGstin.length >= 2 ? vendorGstin.slice(0, 2) : "",
      ledger_code: ledgerCode,
      cost_center: costCenter,
      description: get("description"),
    },
  ];
}

export function parsePdfBuffer(buf: Buffer): ParsedInvoiceRecord[] {
  const head = buf.subarray(0, 8).toString("latin1");
  if (!head.startsWith("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header");
  }
  const raw = buf.toString("latin1");
  const extractedLines: string[] = [];

  // Extract parenthesized PDF text strings from Tj/TJ operators
  const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRegex.exec(raw)) !== null) {
    const unescaped = m[1]
      .replace(/\\\(/g, "(")
      .replace(/\\\)/g, ")")
      .replace(/\\\\/g, "\\");
    extractedLines.push(unescaped);
  }

  // Fallback for FlateDecode compressed text streams
  if (extractedLines.length === 0) {
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let sm: RegExpExecArray | null;
    while ((sm = streamRegex.exec(raw)) !== null) {
      try {
        const inflated = zlib.inflateSync(Buffer.from(sm[1], "latin1")).toString("utf8");
        let tm: RegExpExecArray | null;
        while ((tm = tjRegex.exec(inflated)) !== null) {
          extractedLines.push(tm[1]);
        }
      } catch {
        // ignore non-deflate streams
      }
    }
  }

  const text = extractedLines.join("\n");
  const records = parseKeyValueInvoiceText(text);
  if (records.length === 0) {
    throw new Error("PDF contains no extractable invoice fields");
  }
  return records;
}

export function parseTallyXmlBuffer(buf: Buffer): ParsedInvoiceRecord[] {
  const xml = buf.toString("utf8");
  const records: ParsedInvoiceRecord[] = [];
  const voucherRegex = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
  let vm: RegExpExecArray | null;

  const extractTag = (block: string, tag: string): string => {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block);
    return m ? unescapeXml(m[1].trim()) : "";
  };

  while ((vm = voucherRegex.exec(xml)) !== null) {
    const block = vm[1];
    const invoiceNo = extractTag(block, "VOUCHERNUMBER") || extractTag(block, "REFERENCE");
    const invoiceDate = normalizeDateStr(extractTag(block, "DATE"));
    const vendorName = extractTag(block, "PARTYLEDGERNAME") || "Tally Party";
    const vendorGstin = extractTag(block, "PARTYGSTIN").toUpperCase();
    const hsnSac = extractTag(block, "HSNSACCODE");

    let taxable = 0;
    let cgst = 0;
    let sgst = 0;
    let igst = 0;
    let total = 0;
    let ledgerCode = "";

    const ledgerRegex = /<ALLLEDGERENTRIES\.LIST>([\s\S]*?)<\/ALLLEDGERENTRIES\.LIST>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = ledgerRegex.exec(block)) !== null) {
      const name = extractTag(lm[1], "LEDGERNAME");
      const amt = parseNumber(extractTag(lm[1], "AMOUNT"));
      const absAmt = Math.abs(amt);
      const lower = name.toLowerCase();
      if (lower.includes("cgst")) {
        cgst += absAmt;
      } else if (lower.includes("sgst")) {
        sgst += absAmt;
      } else if (lower.includes("igst")) {
        igst += absAmt;
      } else if (name.toLowerCase() === vendorName.toLowerCase() || amt > 0) {
        total = Math.max(total, absAmt);
      } else {
        taxable += absAmt;
        if (!ledgerCode) ledgerCode = name;
      }
    }

    if (total === 0) total = round2(taxable + cgst + sgst + igst);
    if (taxable === 0) taxable = round2(Math.max(0, total - cgst - sgst - igst));

    if (invoiceNo || total > 0) {
      records.push({
        vendor_name: vendorName,
        vendor_gstin: vendorGstin,
        invoice_no: invoiceNo || `XML-${Date.now()}`,
        invoice_date: invoiceDate,
        hsn_sac: hsnSac,
        taxable_amount: round2(taxable),
        cgst: round2(cgst),
        sgst: round2(sgst),
        igst: round2(igst),
        total_amount: round2(total),
        place_of_supply: vendorGstin.length >= 2 ? vendorGstin.slice(0, 2) : "",
        ledger_code: ledgerCode,
        cost_center: "",
      });
    }
  }
  return records;
}

export function parseJsonInvoicesBuffer(buf: Buffer): ParsedInvoiceRecord[] {
  const parsed = JSON.parse(buf.toString("utf8")) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { invoices?: unknown[] })?.invoices)
      ? (parsed as { invoices: unknown[] }).invoices
      : Array.isArray((parsed as { records?: unknown[] })?.records)
        ? (parsed as { records: unknown[] }).records
        : [parsed];

  const records: ParsedInvoiceRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const taxable = parseNumber(obj.taxable_amount ?? obj.taxable ?? obj.amount);
    const cgst = parseNumber(obj.cgst);
    const sgst = parseNumber(obj.sgst);
    const igst = parseNumber(obj.igst);
    const total = parseNumber(obj.total_amount ?? obj.total) || round2(taxable + cgst + sgst + igst);
    const gstin = String(obj.vendor_gstin ?? obj.supplier_gstin ?? obj.gstin ?? "").toUpperCase();
    const invoiceNo = String(obj.invoice_no ?? obj.voucher_number ?? "");
    if (!invoiceNo && total === 0) continue;

    records.push({
      vendor_name: String(obj.vendor_name ?? obj.supplier_name ?? obj.party_name ?? "JSON Vendor"),
      vendor_gstin: gstin,
      invoice_no: invoiceNo || `JSON-${Date.now()}`,
      invoice_date: normalizeDateStr(String(obj.invoice_date ?? obj.date ?? "")),
      hsn_sac: String(obj.hsn_sac ?? obj.hsn ?? ""),
      taxable_amount: round2(taxable || Math.max(0, total - cgst - sgst - igst)),
      cgst: round2(cgst),
      sgst: round2(sgst),
      igst: round2(igst),
      total_amount: round2(total),
      place_of_supply: String(obj.place_of_supply ?? (gstin.length >= 2 ? gstin.slice(0, 2) : "")),
      ledger_code: String(obj.ledger_code ?? ""),
      cost_center: String(obj.cost_center ?? ""),
    });
  }
  return records;
}

export function generateTallyPrimeXml(
  vouchers: Array<{
    invoice_no: string;
    invoice_date: string;
    vendor_name?: string;
    party_name?: string;
    vendor_gstin?: string;
    party_gstin?: string;
    hsn_sac?: string;
    taxable_amount: number;
    cgst: number;
    sgst: number;
    igst: number;
    total_amount: number;
    ledger_code?: string;
  }>
): string {
  const items = vouchers.map((v) => {
    const dateCompact = String(v.invoice_date || "2026-11-15").replace(/-/g, "");
    const party = v.party_name || v.vendor_name || "Vendor";
    const gstin = v.party_gstin || v.vendor_gstin || "";
    const hsn = v.hsn_sac || "";
    const taxable = round2(v.taxable_amount);
    const cgst = round2(v.cgst);
    const sgst = round2(v.sgst);
    const igst = round2(v.igst);
    const total = round2(v.total_amount || taxable + cgst + sgst + igst);
    const expenseLedger = v.ledger_code || "IT & Cloud Expenses";

    const dutyParts: string[] = [];
    if (cgst > 0) {
      dutyParts.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Input CGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${cgst.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`
      );
    }
    if (sgst > 0) {
      dutyParts.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Input SGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${sgst.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`
      );
    }
    if (igst > 0) {
      dutyParts.push(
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
      `<PARTYLEDGERNAME>${escapeXml(party)}</PARTYLEDGERNAME>` +
      `<PARTYGSTIN>${escapeXml(gstin)}</PARTYGSTIN>` +
      `<HSNSACCODE>${escapeXml(hsn)}</HSNSACCODE>` +
      `<NARRATION>${escapeXml(`Purchase ${v.invoice_no} HSN ${hsn}`)}</NARRATION>` +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(expenseLedger)}</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${taxable.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
      dutyParts.join("") +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(party)}</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>${total.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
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
