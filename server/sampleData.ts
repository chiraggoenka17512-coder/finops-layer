import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FinopsDb } from "./db.ts";
import { buildXlsxBuffer, round2 } from "./formats.ts";

interface SampleInvoice {
  id: string;
  source: string;
  channel: string;
  sender: string;
  vendor_name: string;
  vendor_gstin: string;
  invoice_no: string;
  day_offset: number;
  hsn_sac: string;
  taxable_amount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total_amount: number;
  place_of_supply: string;
  ledger_code: string;
  cost_center: string;
  status: string;
}

function makeInv(
  id: string,
  channel: string,
  sender: string,
  vendor_name: string,
  vendor_gstin: string,
  invoice_no: string,
  day_offset: number,
  hsn_sac: string,
  taxable_amount: number,
  gst_rate_pct: number,
  place_of_supply: string,
  ledger_code: string,
  cost_center: string,
  status: string
): SampleInvoice {
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (hsn_sac && gst_rate_pct > 0) {
    if (place_of_supply === "27") {
      const half = round2((taxable_amount * gst_rate_pct) / 200);
      cgst = half;
      sgst = half;
    } else {
      igst = round2((taxable_amount * gst_rate_pct) / 100);
    }
  }
  const total_amount = round2(taxable_amount + cgst + sgst + igst);
  return {
    id,
    source: "demo",
    channel,
    sender,
    vendor_name,
    vendor_gstin,
    invoice_no,
    day_offset,
    hsn_sac,
    taxable_amount,
    cgst,
    sgst,
    igst,
    total_amount,
    place_of_supply,
    ledger_code,
    cost_center,
    status,
  };
}

function buildSampleInvoices(): SampleInvoice[] {
  return [
    makeInv("sample-rec-001", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-101", 72, "998314", 18000, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-002", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-102", 62, "998314", 19500, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-003", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-103", 52, "998314", 21000, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-004", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-104", 42, "998314", 22500, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-005", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-105", 32, "998314", 20000, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-006", "upload", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-106", 22, "998314", 23500, 18, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
    makeInv("sample-rec-007", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-107", 8, "998314", 21500, 18, "27", "", "", "raw"),
    makeInv("sample-rec-008", "watch_dir", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-201", 70, "998222", 15000, 18, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
    makeInv("sample-rec-009", "watch_dir", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-202", 56, "998222", 18000, 18, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
    makeInv("sample-rec-010", "gmail", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-203", 41, "998222", 20000, 18, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
    makeInv("sample-rec-011", "upload", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-204", 28, "998222", 22000, 18, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
    makeInv("sample-rec-012", "gmail", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-205", 11, "998222", 17500, 18, "27", "", "", "raw"),
    makeInv("sample-rec-013", "whatsapp", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-206", 5, "998222", 19000, 18, "27", "", "", "raw"),
    makeInv("sample-rec-014", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-301", 68, "482010", 4500, 12, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
    makeInv("sample-rec-015", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-302", 54, "482010", 5800, 12, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
    makeInv("sample-rec-016", "upload", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-303", 38, "482010", 7200, 12, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
    makeInv("sample-rec-017", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-304", 26, "482010", 6400, 12, "27", "6999-Misc", "CC-OPS", "matched"),
    makeInv("sample-rec-018", "gmail", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-305", 10, "482010", 5200, 12, "27", "", "", "raw"),
    makeInv("sample-rec-019", "upload", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-306", 4, "482010", 8000, 12, "27", "", "", "raw"),
    makeInv("sample-rec-020", "watch_dir", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-401", 65, "996311", 6000, 5, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
    makeInv("sample-rec-021", "watch_dir", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-402", 48, "996311", 7800, 5, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
    makeInv("sample-rec-022", "gmail", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-403", 31, "996311", 9500, 5, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
    makeInv("sample-rec-023", "whatsapp", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-404", 12, "996311", 8400, 5, "27", "", "", "raw"),
    makeInv("sample-rec-024", "gmail", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-405", 3, "996311", 11000, 5, "27", "", "", "raw"),
    makeInv("sample-rec-025", "watch_dir", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-501", 64, "998311", 25000, 18, "27", "6220-Consulting", "CC-FIN", "matched"),
    makeInv("sample-rec-026", "watch_dir", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-502", 49, "998311", 28000, 18, "27", "6220-Consulting", "CC-FIN", "matched"),
    makeInv("sample-rec-027", "gmail", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-503", 33, "998311", 32000, 18, "27", "6220-Consulting", "CC-FIN", "matched"),
    makeInv("sample-rec-028", "upload", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-504", 19, "998311", 35000, 18, "27", "6220-Consulting", "CC-FIN", "matched"),
    makeInv("sample-rec-029", "watch_dir", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-601", 66, "847130", 42000, 18, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
    makeInv("sample-rec-030", "watch_dir", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-602", 50, "847130", 44000, 18, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
    makeInv("sample-rec-031", "gmail", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-603", 36, "847130", 46000, 18, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
    makeInv("sample-rec-032", "upload", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-604", 24, "847130", 48000, 18, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
    makeInv("sample-rec-033", "gmail", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-605", 7, "847130", 45000, 18, "29", "", "", "raw"),
    makeInv("sample-rec-034", "watch_dir", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-701", 67, "996511", 7500, 5, "29", "6410-Freight", "CC-OPS", "matched"),
    makeInv("sample-rec-035", "watch_dir", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-702", 53, "996511", 8800, 5, "29", "6410-Freight", "CC-OPS", "matched"),
    makeInv("sample-rec-036", "gmail", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-703", 37, "996511", 10200, 5, "29", "6410-Freight", "CC-OPS", "matched"),
    makeInv("sample-rec-037", "upload", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-704", 21, "996511", 11800, 5, "29", "6410-Freight", "CC-OPS", "matched"),
    makeInv("sample-rec-038", "gmail", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-705", 9, "996511", 9400, 5, "29", "", "", "raw"),
    makeInv("sample-rec-039", "whatsapp", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-706", 2, "996511", 12000, 5, "29", "", "", "raw"),
    makeInv("sample-rec-040", "watch_dir", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-801", 69, "851762", 9000, 18, "07", "6120-Telecom", "CC-IT", "matched"),
    makeInv("sample-rec-041", "watch_dir", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-802", 55, "851762", 10500, 18, "07", "6120-Telecom", "CC-IT", "matched"),
    makeInv("sample-rec-042", "gmail", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-803", 39, "851762", 12000, 18, "07", "6120-Telecom", "CC-IT", "matched"),
    makeInv("sample-rec-043", "upload", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-804", 23, "851762", 14000, 18, "07", "6120-Telecom", "CC-IT", "matched"),
    makeInv("sample-rec-044", "gmail", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-805", 13, "851762", 11200, 18, "07", "", "", "raw"),
    makeInv("sample-rec-045", "upload", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-806", 1, "851762", 13400, 18, "07", "", "", "raw"),
    makeInv("sample-rec-046", "watch_dir", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-901", 74, "997331", 12000, 18, "33", "6130-Software-Subs", "CC-IT", "matched"),
    makeInv("sample-rec-047", "watch_dir", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-902", 58, "997331", 14000, 18, "33", "6130-Software-Subs", "CC-IT", "matched"),
    makeInv("sample-rec-048", "gmail", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-903", 43, "997331", 16000, 18, "33", "6130-Software-Subs", "CC-IT", "matched"),
    makeInv("sample-rec-049", "upload", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-904", 27, "997331", 18000, 18, "33", "6130-Software-Subs", "CC-IT", "matched"),
    makeInv("sample-rec-050", "gmail", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-905", 14, "997331", 13500, 18, "33", "", "", "raw"),
    makeInv("sample-rec-051", "gmail", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-505", 6, "", 27000, 0, "27", "", "", "raw"),
    makeInv("sample-rec-052", "upload", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-506", 4, "", 30000, 0, "27", "", "", "raw"),
    makeInv("sample-rec-053", "upload", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-204", 18, "998361", 24000, 18, "24", "6510-Marketing", "CC-MKT", "matched"),
    makeInv("sample-rec-054", "gmail", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-204", 15, "998361", 24000, 18, "24", "", "", "raw"),
    makeInv("sample-rec-055", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-108", 3, "998314", 85000, 18, "27", "", "", "raw"),
    makeInv("sample-rec-056", "upload", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-606", 2, "847130", 175000, 18, "29", "", "", "raw"),
    makeInv("sample-rec-057", "whatsapp", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-906", 5, "997331", 15500, 18, "33", "", "", "raw"),
    makeInv("sample-rec-058", "watch_dir", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-201", 60, "998361", 22000, 18, "24", "6510-Marketing", "CC-MKT", "matched"),
    makeInv("sample-rec-059", "watch_dir", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-202", 45, "998361", 26000, 18, "24", "6510-Marketing", "CC-MKT", "matched"),
    makeInv("sample-rec-060", "gmail", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZX", "INV-BD-205", 1, "998361", 19500, 18, "24", "", "", "raw"),
  ];
}

function isoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export interface SeedSummary {
  already_seeded: boolean;
  records_seeded: number;
  corrections_seeded: number;
  gstr2b_seeded: number;
  rules_seeded: number;
  watch_file_path: string;
}

export function seedSampleCompany(db: FinopsDb, watchDir: string): SeedSummary {
  fs.mkdirSync(watchDir, { recursive: true });
  const invoices = buildSampleInvoices();
  const xlsxPath = path.join(watchDir, "sample_ap_ledger.xlsx");

  const headers = [
    "Invoice ID",
    "Vendor Name",
    "Vendor GSTIN",
    "Invoice No",
    "Invoice Date",
    "HSN/SAC",
    "Taxable Amount",
    "CGST",
    "SGST",
    "IGST",
    "Total Amount",
    "Place of Supply",
    "Ledger Code",
    "Cost Center",
    "Status",
  ];

  let fileBytes: Buffer;
  if (fs.existsSync(xlsxPath)) {
    fileBytes = fs.readFileSync(xlsxPath);
  } else {
    const rows = invoices.map((inv) => [
      inv.id,
      inv.vendor_name,
      inv.vendor_gstin,
      inv.invoice_no,
      isoDateDaysAgo(inv.day_offset),
      inv.hsn_sac,
      inv.taxable_amount,
      inv.cgst,
      inv.sgst,
      inv.igst,
      inv.total_amount,
      inv.place_of_supply,
      inv.ledger_code,
      inv.cost_center,
      inv.status,
    ]);
    fileBytes = buildXlsxBuffer([{ name: "AP_Register", headers, rows }]);
    fs.writeFileSync(xlsxPath, fileBytes);
  }

  const sha256Hex = crypto.createHash("sha256").update(fileBytes).digest("hex");

  return db.transaction(() => {
    const existing = db.conn
      .prepare("SELECT COUNT(*) AS cnt FROM records WHERE id LIKE 'sample-rec-%'")
      .get() as { cnt: number };

    if (existing.cnt >= 60) {
      db.conn
        .prepare("UPDATE ingested_files SET sha256 = ?, path = ? WHERE id = 'sample-file-ap-ledger'")
        .run(sha256Hex, xlsxPath);
      return {
        already_seeded: true,
        records_seeded: 0,
        corrections_seeded: 0,
        gstr2b_seeded: 0,
        rules_seeded: 0,
        watch_file_path: xlsxPath,
      };
    }

    const now = new Date().toISOString();

    db.conn
      .prepare(
        `INSERT OR IGNORE INTO ingested_files
         (id, path, filename, source, sha256, file_type, status, record_count, ingested_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "sample-file-ap-ledger",
        xlsxPath,
        "sample_ap_ledger.xlsx",
        "demo",
        sha256Hex,
        "xlsx",
        "ingested",
        invoices.length,
        now,
        JSON.stringify({ sheet: "AP_Register", seeded: true })
      );

    db.conn
      .prepare(
        `INSERT OR IGNORE INTO format_profiles
         (id, profile_name, source_type, sheet_name, columns_json, date_format, currency_format, sample_file_id, confidence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "sample-fmt-ap-xlsx",
        "Sample Company AP Register",
        "xlsx",
        "AP_Register",
        JSON.stringify(headers),
        "YYYY-MM-DD",
        "#,##0.00",
        "sample-file-ap-ledger",
        0.98,
        now
      );

    let recordsSeeded = 0;
    const insertRec = db.conn.prepare(
      `INSERT OR IGNORE INTO records
       (id, file_id, source, channel, sender, file_hash, record_type, vendor_name, vendor_gstin,
        invoice_no, invoice_date, hsn_sac, taxable_amount, cgst, sgst, igst, total_amount,
        place_of_supply, ledger_code, cost_center, status, raw_json, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, 'invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const inv of invoices) {
      const invDate = isoDateDaysAgo(inv.day_offset);
      const res = insertRec.run(
        inv.id,
        "sample-file-ap-ledger",
        inv.source,
        inv.channel,
        inv.sender,
        sha256Hex,
        inv.vendor_name,
        inv.vendor_gstin,
        inv.invoice_no,
        invDate,
        inv.hsn_sac,
        inv.taxable_amount,
        inv.cgst,
        inv.sgst,
        inv.igst,
        inv.total_amount,
        inv.place_of_supply,
        inv.ledger_code,
        inv.cost_center,
        inv.status,
        JSON.stringify({ ...inv, invoice_date: invDate }),
        now
      );
      recordsSeeded += Number(res.changes || 0);
    }

    const omittedFrom2b = new Set([
      "sample-rec-024",
      "sample-rec-039",
      "sample-rec-045",
      "sample-rec-051",
      "sample-rec-052",
      "sample-rec-054",
      "sample-rec-060",
    ]);

    let gstr2bSeeded = 0;
    let idx2b = 0;
    const insert2b = db.conn.prepare(
      `INSERT OR IGNORE INTO gstr2b_entries
       (id, period, supplier_gstin, supplier_name, invoice_no, invoice_date,
        taxable_amount, cgst, sgst, igst, total_amount, matched_record_id, match_status, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unmatched', ?)`
    );

    for (const inv of invoices) {
      if (omittedFrom2b.has(inv.id)) continue;
      idx2b++;
      const entryId = `sample-2b-${String(idx2b).padStart(3, "0")}`;
      const invDate = isoDateDaysAgo(inv.day_offset);
      const period = invDate.slice(0, 7);
      let supplierGstin = inv.vendor_gstin;
      let taxable = inv.taxable_amount;
      const cgst = inv.cgst;
      const sgst = inv.sgst;
      let igst = inv.igst;

      if (entryId === "sample-2b-010") taxable = round2(taxable + 1200);
      if (entryId === "sample-2b-022") taxable = round2(taxable + 800);
      if (entryId === "sample-2b-035") igst = round2(Math.max(0, igst - 540));
      if (entryId === "sample-2b-044") supplierGstin = "33AAACH1357H2ZX";

      const total = round2(taxable + cgst + sgst + igst);
      const res = insert2b.run(
        entryId,
        period,
        supplierGstin,
        inv.vendor_name,
        inv.invoice_no,
        invDate,
        taxable,
        cgst,
        sgst,
        igst,
        total,
        now
      );
      gstr2bSeeded += Number(res.changes || 0);
    }

    const baselineRules = [
      [
        "sample-rule-001",
        "CloudScale India Pvt Ltd",
        "Cloud infrastructure & SaaS",
        "6110-Cloud-Infra",
        "CC-ENG",
        "998314",
        0.96,
        6,
        JSON.stringify([
          "sample-rec-001",
          "sample-rec-002",
          "sample-rec-003",
          "sample-rec-004",
          "sample-rec-005",
          "sample-rec-006",
        ]),
      ],
      [
        "sample-rule-002",
        "Mehta & Associates LLP",
        "Statutory audit & tax advisory",
        "6210-Audit-Fees",
        "CC-FIN",
        "998222",
        0.94,
        4,
        JSON.stringify(["sample-rec-008", "sample-rec-009", "sample-rec-010", "sample-rec-011"]),
      ],
      [
        "sample-rule-003",
        "Tata Tech Hardware Ltd",
        "Laptops & engineering hardware",
        "1410-IT-Hardware",
        "CC-ENG",
        "847130",
        0.95,
        4,
        JSON.stringify(["sample-rec-029", "sample-rec-030", "sample-rec-031", "sample-rec-032"]),
      ],
    ] as const;

    let rulesSeeded = 0;
    const insertRule = db.conn.prepare(
      `INSERT OR IGNORE INTO rules
       (id, vendor_pattern, description_pattern, ledger_code, cost_center, hsn_sac,
        confidence, evidence_count, counter_example_count, evidence_ids_json,
        counter_example_ids_json, version, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', 1, 'approved', ?)`
    );
    for (const r of baselineRules) {
      const res = insertRule.run(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], now);
      rulesSeeded += Number(res.changes || 0);
    }

    const corrections = [
      [
        "sample-corr-001",
        "sample-rec-034",
        JSON.stringify({ ledger_code: "6310-Office-Supplies", cost_center: "CC-OPS", hsn_sac: "996511" }),
        JSON.stringify({ ledger_code: "6410-Freight", cost_center: "CC-OPS", hsn_sac: "996511" }),
        "lead",
        "BlueDart courier bills belong in 6410-Freight, not Office Supplies",
      ],
      [
        "sample-corr-002",
        "sample-rec-020",
        JSON.stringify({ ledger_code: "6310-Office-Supplies", cost_center: "CC-HR", hsn_sac: "996311" }),
        JSON.stringify({ ledger_code: "6320-Staff-Welfare", cost_center: "CC-HR", hsn_sac: "996311" }),
        "lead",
        "SpiceBox catering expenses map to 6320-Staff-Welfare",
      ],
      [
        "sample-corr-003",
        "sample-rec-017",
        JSON.stringify({ ledger_code: "6999-Misc", cost_center: "CC-OPS", hsn_sac: "482010" }),
        JSON.stringify({ ledger_code: "6310-Office-Supplies", cost_center: "CC-OPS", hsn_sac: "482010" }),
        "lead",
        "Reclassify legacy 6999-Misc stationery entry to 6310-Office-Supplies",
      ],
      [
        "sample-corr-004",
        "sample-rec-058",
        JSON.stringify({ ledger_code: "6220-Consulting", cost_center: "CC-MKT", hsn_sac: "998361" }),
        JSON.stringify({ ledger_code: "6510-Marketing", cost_center: "CC-MKT", hsn_sac: "998361" }),
        "operator",
        "BrightSpark Digital Media campaigns belong under 6510-Marketing",
      ],
    ] as const;

    let correctionsSeeded = 0;
    const insertCorr = db.conn.prepare(
      `INSERT OR IGNORE INTO corrections
       (id, record_id, rule_id, original_json, corrected_json, actor, comment, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`
    );
    for (const c of corrections) {
      const res = insertCorr.run(c[0], c[1], c[2], c[3], c[4], c[5], now);
      correctionsSeeded += Number(res.changes || 0);
    }

    return {
      already_seeded: false,
      records_seeded: recordsSeeded,
      corrections_seeded: correctionsSeeded,
      gstr2b_seeded: gstr2bSeeded,
      rules_seeded: rulesSeeded,
      watch_file_path: xlsxPath,
    };
  });
}
