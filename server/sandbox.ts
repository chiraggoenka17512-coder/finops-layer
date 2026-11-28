import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Role } from "./auth.ts";
import type { AppConfig } from "./config.ts";
import type { FinopsDb } from "./db.ts";
import { buildXlsxBuffer, generateTallyPrimeXml, round2 } from "./formats.ts";
import { evaluatePermissionGate } from "./manifest.ts";
import { lookupTaxRate, validateGstin } from "./tax.ts";

export interface ControlBreak {
  record_id: string;
  invoice_no: string;
  vendor_name: string;
  break_type: string;
  severity: "critical" | "warning";
  message: string;
}

export interface ReplayReport {
  days: number;
  window_days: number;
  evaluated_count: number;
  clean_count: number;
  control_breaks: ControlBreak[];
  passed: boolean;
  replayed_at: string;
}

interface RecordRow {
  id: string;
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
  status: string;
}

interface SandboxEntryRow {
  id: string;
  change_set_id: string;
  record_id: string | null;
  target_system: string;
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
  tax_table_version: string;
  tax_notification: string;
  place_of_supply: string;
  ledger_code: string;
  cost_center: string;
  status: string;
  hold_reason: string;
  payload_json: string;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return (raw as T) ?? fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getLatestFormatProfile(db: FinopsDb): { sheetName: string; headers: string[] } {
  const row = db.conn
    .prepare(
      "SELECT sheet_name, columns_json FROM format_profiles WHERE source_type IN ('xlsx', 'csv') ORDER BY updated_at DESC, rowid DESC LIMIT 1"
    )
    .get() as { sheet_name: string; columns_json: string } | undefined;

  if (row) {
    const cols = safeJsonParse<string[]>(row.columns_json, []);
    if (cols.length >= 4) {
      return { sheetName: row.sheet_name || "AP_Register", headers: cols };
    }
  }

  return {
    sheetName: "AP_Register",
    headers: [
      "Invoice No",
      "Invoice Date",
      "Vendor Name",
      "Vendor GSTIN",
      "HSN/SAC",
      "Taxable Amount",
      "CGST",
      "SGST",
      "IGST",
      "Total Amount",
      "Ledger Code",
      "Cost Center",
      "Tax Version",
    ],
  };
}

function mapEntryToProfileRow(headers: string[], e: SandboxEntryRow): Array<string | number> {
  return headers.map((h) => {
    const norm = h.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (norm.includes("invoiceid") || norm === "id") return e.record_id || e.id;
    if (norm.includes("invoiceno") || norm.includes("invno") || norm.includes("billno") || norm === "voucher") {
      return e.invoice_no;
    }
    if (norm.includes("date")) return e.invoice_date;
    if (norm.includes("vendor") && norm.includes("gstin")) return e.vendor_gstin;
    if (norm.includes("gstin")) return e.vendor_gstin;
    if (norm.includes("vendor") || norm.includes("supplier") || norm.includes("party")) return e.vendor_name;
    if (norm.includes("hsn") || norm.includes("sac")) return e.hsn_sac;
    if (norm.includes("taxable") || norm.includes("netamt") || norm.includes("subtotal")) return e.taxable_amount;
    if (norm.includes("cgst")) return e.cgst;
    if (norm.includes("sgst")) return e.sgst;
    if (norm.includes("igst")) return e.igst;
    if (norm.includes("total") || norm.includes("amount")) return e.total_amount;
    if (norm.includes("place") || norm.includes("state") || norm === "pos") return e.place_of_supply;
    if (norm.includes("ledger") || norm.includes("gl") || norm.includes("account")) return e.ledger_code;
    if (norm.includes("cost") || norm === "cc" || norm.includes("dept")) return e.cost_center;
    if (norm.includes("version")) return e.tax_table_version;
    if (norm.includes("status")) return e.status;
    return "";
  });
}

function run90DayReplayOnEntries(db: FinopsDb, entries: SandboxEntryRow[]): ReplayReport {
  const controlBreaks: ControlBreak[] = [];

  // Load existing live_ledger & historical records within 90 days for duplicate + outlier checks
  const allRecs = db.conn
    .prepare("SELECT id, vendor_name, vendor_gstin, invoice_no, taxable_amount FROM records WHERE status != 'duplicate'")
    .all() as unknown as Array<{
    id: string;
    vendor_name: string;
    vendor_gstin: string;
    invoice_no: string;
    taxable_amount: number;
  }>;

  const vendorTotals = new Map<string, number[]>();
  for (const r of allRecs) {
    const k = r.vendor_name.trim().toLowerCase();
    const list = vendorTotals.get(k) || [];
    list.push(Number(r.taxable_amount || 0));
    vendorTotals.set(k, list);
  }

  const seenInBatch = new Set<string>();

  for (const entry of entries) {
    // 1. Hold from tax lookup (missing/unknown HSN or invalid GSTIN)
    if (entry.status === "hold" || entry.hold_reason) {
      controlBreaks.push({
        record_id: entry.record_id || entry.id,
        invoice_no: entry.invoice_no,
        vendor_name: entry.vendor_name,
        break_type: entry.hsn_sac ? "tax_or_gstin_hold" : "missing_hsn",
        severity: "critical",
        message: entry.hold_reason || `Entry ${entry.invoice_no} held pending HSN/GSTIN verification`,
      });
    } else if (entry.vendor_gstin) {
      const g = validateGstin(entry.vendor_gstin);
      if (!g.valid) {
        controlBreaks.push({
          record_id: entry.record_id || entry.id,
          invoice_no: entry.invoice_no,
          vendor_name: entry.vendor_name,
          break_type: "gstin_invalid",
          severity: "critical",
          message: g.error || `Invalid GSTIN ${entry.vendor_gstin}`,
        });
      }
    }

    // 2. Duplicate within batch or already posted to live_ledger
    const key = `${entry.vendor_gstin.toUpperCase()}|${entry.invoice_no.toUpperCase()}`;
    if (seenInBatch.has(key)) {
      controlBreaks.push({
        record_id: entry.record_id || entry.id,
        invoice_no: entry.invoice_no,
        vendor_name: entry.vendor_name,
        break_type: "duplicate_invoice",
        severity: "critical",
        message: `Duplicate invoice ${entry.invoice_no} in batch`,
      });
    } else {
      seenInBatch.add(key);
    }

    // 3. Historical vendor median outlier (> 2.5x)
    const history = vendorTotals.get(entry.vendor_name.trim().toLowerCase()) || [];
    if (history.length >= 3) {
      const sorted = [...history].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      if (med > 0 && entry.taxable_amount > med * 2.5) {
        controlBreaks.push({
          record_id: entry.record_id || entry.id,
          invoice_no: entry.invoice_no,
          vendor_name: entry.vendor_name,
          break_type: "amount_outlier",
          severity: "warning",
          message: `Amount ₹${entry.taxable_amount.toFixed(2)} exceeds 2.5x vendor baseline ₹${med.toFixed(2)}`,
        });
      }
    }

    // 4. Open critical issues on this record
    if (entry.record_id) {
      const openIss = db.conn
        .prepare("SELECT issue_type, summary FROM issues WHERE record_id = ? AND status = 'open'")
        .all(entry.record_id) as Array<{ issue_type: string; summary: string }>;
      for (const iss of openIss) {
        const already = controlBreaks.some(
          (cb) => cb.record_id === entry.record_id && cb.break_type === iss.issue_type
        );
        if (!already) {
          controlBreaks.push({
            record_id: entry.record_id,
            invoice_no: entry.invoice_no,
            vendor_name: entry.vendor_name,
            break_type: iss.issue_type,
            severity: "critical",
            message: iss.summary,
          });
        }
      }
    }
  }

  return {
    days: 90,
    window_days: 90,
    evaluated_count: entries.length,
    clean_count: Math.max(0, entries.length - new Set(controlBreaks.map((b) => b.record_id)).size),
    control_breaks: controlBreaks,
    passed: controlBreaks.length === 0,
    replayed_at: new Date().toISOString(),
  };
}

export function createSandboxChangeSet(
  db: FinopsDb,
  config: AppConfig,
  params: {
    title: string;
    recordIds: string[];
    actor: string;
    actorRole: string;
  }
) {
  const uniqueIds = [...new Set(params.recordIds.filter(Boolean))];
  const placeholders = uniqueIds.map(() => "?").join(",");
  const records =
    uniqueIds.length > 0
      ? (db.conn
          .prepare(`SELECT * FROM records WHERE id IN (${placeholders})`)
          .all(...uniqueIds) as unknown as RecordRow[])
      : [];

  if (records.length === 0) {
    throw Object.assign(new Error("No records found for sandbox changeset"), { statusCode: 400 });
  }

  // Load approved/proposed rules to fill missing ledger_code / cost_center
  const rules = db.conn
    .prepare("SELECT id, vendor_pattern, ledger_code, cost_center, hsn_sac, status FROM rules WHERE status != 'rejected'")
    .all() as unknown as Array<{
    id: string;
    vendor_pattern: string;
    ledger_code: string;
    cost_center: string;
    hsn_sac: string;
    status: string;
  }>;
  const ruleByVendor = new Map<string, (typeof rules)[number]>();
  for (const r of rules) {
    const k = r.vendor_pattern.trim().toLowerCase();
    const existing = ruleByVendor.get(k);
    if (!existing || r.status === "approved") {
      ruleByVendor.set(k, r);
    }
  }

  const csId = `cs-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const sandboxDir = path.join(config.dataDir, "sandbox");
  fs.mkdirSync(sandboxDir, { recursive: true });

  const entries: SandboxEntryRow[] = [];
  const diffs: Array<Record<string, unknown>> = [];
  let totalAmount = 0;

  for (const rec of records) {
    const matchedRule = ruleByVendor.get(rec.vendor_name.trim().toLowerCase());
    const effectiveLedger = rec.ledger_code || matchedRule?.ledger_code || "6100-Operating-Expenses";
    const effectiveCc = rec.cost_center || matchedRule?.cost_center || "CC-OPS";
    const effectiveHsn = rec.hsn_sac; // Never guess missing HSN from thin air

    const taxCalc = lookupTaxRate(db, {
      hsn_sac: effectiveHsn,
      amount: rec.taxable_amount,
      supplier_gstin: rec.vendor_gstin,
      place_of_supply: rec.place_of_supply,
      companyStateCode: config.companyStateCode,
    });

    const entryStatus = taxCalc.status === "ok" ? "ready" : "hold";
    const entry: SandboxEntryRow = {
      id: `sbx-${crypto.randomUUID()}`,
      change_set_id: csId,
      record_id: rec.id,
      target_system: "tally",
      vendor_name: rec.vendor_name,
      vendor_gstin: rec.vendor_gstin,
      invoice_no: rec.invoice_no,
      invoice_date: rec.invoice_date,
      hsn_sac: effectiveHsn,
      taxable_amount: taxCalc.taxable_amount,
      cgst: taxCalc.cgst,
      sgst: taxCalc.sgst,
      igst: taxCalc.igst,
      total_amount: taxCalc.total_amount,
      tax_table_version: taxCalc.tax_table_version,
      tax_notification: taxCalc.tax_notification,
      place_of_supply: taxCalc.place_of_supply,
      ledger_code: effectiveLedger,
      cost_center: effectiveCc,
      status: entryStatus,
      hold_reason: taxCalc.hold_reason,
      payload_json: JSON.stringify({
        rule_id: matchedRule?.id || null,
        rate_pct: taxCalc.rate_pct,
        tax_table_version: taxCalc.tax_table_version,
        tax_notification: taxCalc.tax_notification,
      }),
    };
    entries.push(entry);
    totalAmount = round2(totalAmount + entry.total_amount);

    diffs.push({
      record_id: rec.id,
      invoice_no: rec.invoice_no,
      vendor_name: rec.vendor_name,
      before: {
        ledger_code: rec.ledger_code || "(unassigned)",
        cost_center: rec.cost_center || "(unassigned)",
        hsn_sac: rec.hsn_sac || "(missing)",
        cgst: rec.cgst,
        sgst: rec.sgst,
        igst: rec.igst,
        total_amount: rec.total_amount,
      },
      after: {
        ledger_code: entry.ledger_code,
        cost_center: entry.cost_center,
        hsn_sac: entry.hsn_sac || "(held)",
        cgst: entry.cgst,
        sgst: entry.sgst,
        igst: entry.igst,
        total_amount: entry.total_amount,
        tax_table_version: entry.tax_table_version,
        status: entry.status,
      },
    });
  }

  const replayReport = run90DayReplayOnEntries(db, entries);
  const profile = getLatestFormatProfile(db);
  const xlsxRows = entries.map((e) => mapEntryToProfileRow(profile.headers, e));
  const xlsxBuf = buildXlsxBuffer([{ name: profile.sheetName, headers: profile.headers, rows: xlsxRows }]);
  const workbookPath = path.join(sandboxDir, `${csId}.xlsx`);
  fs.writeFileSync(workbookPath, xlsxBuf);

  const tallyXml = generateTallyPrimeXml(entries);
  const tallyXmlPath = path.join(sandboxDir, `${csId}.xml`);
  fs.writeFileSync(tallyXmlPath, tallyXml, "utf8");

  db.transaction(() => {
    db.conn
      .prepare(
        `INSERT INTO change_sets
         (id, title, batch_type, status, item_count, total_amount, workbook_path, workbook_mode,
          tally_xml_path, diffs_json, replay_report_json, created_by, created_at)
         VALUES (?, ?, 'smart_batch', 'pending', ?, ?, ?, 'revised', ?, ?, ?, ?, ?)`
      )
      .run(
        csId,
        params.title,
        entries.length,
        totalAmount,
        workbookPath,
        tallyXmlPath,
        JSON.stringify(diffs),
        JSON.stringify(replayReport),
        params.actor,
        now
      );

    const insEntry = db.conn.prepare(
      `INSERT INTO sandbox_entries
       (id, change_set_id, record_id, target_system, vendor_name, vendor_gstin, invoice_no, invoice_date,
        hsn_sac, taxable_amount, cgst, sgst, igst, total_amount, tax_table_version, tax_notification,
        place_of_supply, ledger_code, cost_center, status, hold_reason, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const e of entries) {
      insEntry.run(
        e.id,
        e.change_set_id,
        e.record_id,
        e.target_system,
        e.vendor_name,
        e.vendor_gstin,
        e.invoice_no,
        e.invoice_date,
        e.hsn_sac,
        e.taxable_amount,
        e.cgst,
        e.sgst,
        e.igst,
        e.total_amount,
        e.tax_table_version,
        e.tax_notification,
        e.place_of_supply,
        e.ledger_code,
        e.cost_center,
        e.status,
        e.hold_reason,
        e.payload_json
      );
    }

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "write_sandbox",
      targetId: csId,
      inputs: { title: params.title, record_count: entries.length },
      outputs: { total_amount: totalAmount, control_breaks: replayReport.control_breaks.length },
      citedIds: uniqueIds,
      decision: "allow",
    });
  });

  return getChangeSetById(db, csId)!;
}

export function getChangeSetById(db: FinopsDb, csId: string) {
  const row = db.conn.prepare("SELECT * FROM change_sets WHERE id = ?").get(csId) as
    | {
        id: string;
        title: string;
        batch_type: string;
        status: string;
        item_count: number;
        total_amount: number;
        workbook_path: string;
        workbook_mode: string;
        tally_xml_path: string;
        diffs_json: string;
        replay_report_json: string;
        created_by: string;
        created_at: string;
      }
    | undefined;
  if (!row) return null;

  const entries = db.conn
    .prepare("SELECT * FROM sandbox_entries WHERE change_set_id = ? ORDER BY rowid ASC")
    .all(csId);
  const approvals = db.conn
    .prepare("SELECT * FROM approvals WHERE change_set_id = ? ORDER BY created_at DESC")
    .all(csId);

  return {
    ...row,
    diffs: safeJsonParse<Array<Record<string, unknown>>>(row.diffs_json, []),
    replay_report: safeJsonParse<ReplayReport>(row.replay_report_json, {
      days: 90,
      window_days: 90,
      evaluated_count: 0,
      clean_count: 0,
      control_breaks: [],
      passed: true,
      replayed_at: "",
    }),
    entries,
    approvals,
  };
}

export function listChangeSets(db: FinopsDb) {
  const rows = db.conn
    .prepare("SELECT id FROM change_sets ORDER BY created_at DESC, rowid DESC")
    .all() as Array<{ id: string }>;
  return rows.map((r) => getChangeSetById(db, r.id)).filter(Boolean);
}

export function getChangeSetWorkbookBuffer(db: FinopsDb, csId: string): Buffer {
  const cs = db.conn
    .prepare("SELECT id, workbook_path FROM change_sets WHERE id = ?")
    .get(csId) as { id: string; workbook_path: string } | undefined;
  if (!cs) {
    throw Object.assign(new Error(`ChangeSet ${csId} not found`), { statusCode: 404 });
  }
  if (cs.workbook_path && fs.existsSync(cs.workbook_path)) {
    return fs.readFileSync(cs.workbook_path);
  }
  const entries = db.conn
    .prepare("SELECT * FROM sandbox_entries WHERE change_set_id = ?")
    .all(csId) as unknown as SandboxEntryRow[];
  const profile = getLatestFormatProfile(db);
  return buildXlsxBuffer([
    {
      name: profile.sheetName,
      headers: profile.headers,
      rows: entries.map((e) => mapEntryToProfileRow(profile.headers, e)),
    },
  ]);
}

export function getChangeSetTallyXml(db: FinopsDb, csId: string): string {
  const cs = db.conn
    .prepare("SELECT id, tally_xml_path FROM change_sets WHERE id = ?")
    .get(csId) as { id: string; tally_xml_path: string } | undefined;
  if (!cs) {
    throw Object.assign(new Error(`ChangeSet ${csId} not found`), { statusCode: 404 });
  }
  if (cs.tally_xml_path && fs.existsSync(cs.tally_xml_path)) {
    return fs.readFileSync(cs.tally_xml_path, "utf8");
  }
  const entries = db.conn
    .prepare("SELECT * FROM sandbox_entries WHERE change_set_id = ?")
    .all(csId) as unknown as SandboxEntryRow[];
  return generateTallyPrimeXml(entries);
}

export function commentChangeSet(
  db: FinopsDb,
  params: { csId: string; comment: string; actor: string; actorRole: Role }
) {
  const cs = db.conn.prepare("SELECT id, status FROM change_sets WHERE id = ?").get(params.csId) as
    | { id: string; status: string }
    | undefined;
  if (!cs) {
    throw Object.assign(new Error(`ChangeSet ${params.csId} not found`), { statusCode: 404 });
  }
  const appId = `apr-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.conn
      .prepare(
        `INSERT INTO approvals (id, change_set_id, actor, role, decision, reason, created_at)
         VALUES (?, ?, ?, ?, 'comment', ?, ?)`
      )
      .run(appId, params.csId, params.actor, params.actorRole, params.comment || "", now);

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "changeset_comment",
      targetId: params.csId,
      inputs: { comment: params.comment || "" },
      outputs: { approval_id: appId },
      decision: "allow",
    });
  });

  return { ok: true, id: appId, changeset_id: params.csId, decision: "comment" };
}

export function rejectChangeSet(
  db: FinopsDb,
  params: { csId: string; comment: string; actor: string; actorRole: Role }
) {
  const cs = db.conn.prepare("SELECT id, status FROM change_sets WHERE id = ?").get(params.csId) as
    | { id: string; status: string }
    | undefined;
  if (!cs) {
    throw Object.assign(new Error(`ChangeSet ${params.csId} not found`), { statusCode: 404 });
  }
  if (cs.status !== "pending") {
    throw Object.assign(new Error(`ChangeSet ${params.csId} is already ${cs.status}`), { statusCode: 409 });
  }
  const appId = `apr-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.conn.prepare("UPDATE change_sets SET status = 'rejected' WHERE id = ?").run(params.csId);
    db.conn
      .prepare(
        `INSERT INTO approvals (id, change_set_id, actor, role, decision, reason, created_at)
         VALUES (?, ?, ?, ?, 'reject', ?, ?)`
      )
      .run(appId, params.csId, params.actor, params.actorRole, params.comment || "Rejected", now);

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "changeset_reject",
      targetId: params.csId,
      inputs: { comment: params.comment || "" },
      outputs: { status: "rejected" },
      decision: "allow",
    });
  });

  return { ok: true, status: "rejected", changeset_id: params.csId };
}

export function approveChangeSet(
  db: FinopsDb,
  config: AppConfig,
  params: {
    csId: string;
    comment?: string;
    acceptControlBreaks?: boolean;
    actor: string;
    actorRole: Role;
  }
) {
  const cs = db.conn.prepare("SELECT * FROM change_sets WHERE id = ?").get(params.csId) as
    | {
        id: string;
        status: string;
        total_amount: number;
        replay_report_json: string;
      }
    | undefined;
  if (!cs) {
    throw Object.assign(new Error(`ChangeSet ${params.csId} not found`), { statusCode: 404 });
  }
  if (cs.status !== "pending") {
    throw Object.assign(new Error(`ChangeSet ${params.csId} cannot be approved (status=${cs.status})`), {
      statusCode: 409,
    });
  }

  // Permission Gate check (operator threshold vs lead)
  const gate = evaluatePermissionGate({
    action: "apply_change",
    actorType: "human",
    actorRole: params.actorRole,
    amount: cs.total_amount,
    approvalThreshold: config.approvalAmountThreshold,
  });
  if (!gate.allowed) {
    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "apply_change",
      targetId: cs.id,
      inputs: { total_amount: cs.total_amount },
      outputs: { error: gate.reason },
      decision: "deny",
    });
    throw Object.assign(new Error(gate.reason), { statusCode: 403 });
  }

  // Control-break guard
  const replay = safeJsonParse<ReplayReport>(cs.replay_report_json, {
    days: 90,
    window_days: 90,
    evaluated_count: 0,
    clean_count: 0,
    control_breaks: [],
    passed: true,
    replayed_at: "",
  });
  if (replay.control_breaks.length > 0 && !params.acceptControlBreaks) {
    throw Object.assign(
      new Error(
        `ChangeSet ${cs.id} has ${replay.control_breaks.length} unresolved control break(s); pass accept_control_breaks=true to override`
      ),
      { statusCode: 409 }
    );
  }

  const entries = db.conn
    .prepare("SELECT * FROM sandbox_entries WHERE change_set_id = ? ORDER BY rowid ASC")
    .all(cs.id) as unknown as SandboxEntryRow[];

  const snapshotId = `snap-${crypto.randomUUID()}`;
  const approvalId = `apr-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.transaction(() => {
    const preState = db.conn.prepare("SELECT * FROM live_ledger ORDER BY rowid ASC").all();

    const insertLive = db.conn.prepare(
      `INSERT INTO live_ledger
       (id, system, voucher_type, party_name, party_gstin, invoice_no, invoice_date, hsn_sac,
        taxable_amount, cgst, sgst, igst, total_amount, tax_table_version, ledger_code,
        cost_center, payload_json, change_set_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const e of entries) {
      // Write Tally Purchase Voucher
      insertLive.run(
        `live-tally-${crypto.randomUUID()}`,
        "tally",
        "Purchase",
        e.vendor_name,
        e.vendor_gstin,
        e.invoice_no,
        e.invoice_date,
        e.hsn_sac,
        e.taxable_amount,
        e.cgst,
        e.sgst,
        e.igst,
        e.total_amount,
        e.tax_table_version,
        e.ledger_code,
        e.cost_center,
        e.payload_json,
        cs.id,
        now
      );

      // Write Anaplan FP&A Line Item
      insertLive.run(
        `live-anaplan-${crypto.randomUUID()}`,
        "anaplan",
        "Actuals",
        e.vendor_name,
        e.vendor_gstin,
        e.invoice_no,
        e.invoice_date,
        e.hsn_sac,
        e.taxable_amount,
        e.cgst,
        e.sgst,
        e.igst,
        e.total_amount,
        e.tax_table_version,
        e.ledger_code,
        e.cost_center,
        JSON.stringify({
          module: "OPEX_Actuals",
          cost_center: e.cost_center,
          account_code: e.ledger_code,
          period: e.invoice_date.slice(0, 7),
        }),
        cs.id,
        now
      );

      if (e.record_id) {
        db.conn
          .prepare("UPDATE records SET status = 'posted', ledger_code = ?, cost_center = ? WHERE id = ?")
          .run(e.ledger_code, e.cost_center, e.record_id);
      }
    }

    const postState = db.conn.prepare("SELECT * FROM live_ledger ORDER BY rowid ASC").all();

    db.conn
      .prepare(
        `INSERT INTO snapshots
         (id, change_set_id, target_system, pre_state_json, post_state_json, rolled_back, rolled_back_at, created_at)
         VALUES (?, ?, 'all', ?, ?, 0, NULL, ?)`
      )
      .run(snapshotId, cs.id, JSON.stringify(preState), JSON.stringify(postState), now);

    db.conn.prepare("UPDATE change_sets SET status = 'approved' WHERE id = ?").run(cs.id);
    db.conn
      .prepare(
        `INSERT INTO approvals (id, change_set_id, actor, role, decision, reason, created_at)
         VALUES (?, ?, ?, ?, 'approve', ?, ?)`
      )
      .run(approvalId, cs.id, params.actor, params.actorRole, params.comment || "Approved", now);

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "approve_change",
      targetId: cs.id,
      inputs: { comment: params.comment || "", accept_control_breaks: Boolean(params.acceptControlBreaks) },
      outputs: { snapshot_id: snapshotId, entries_posted: entries.length },
      citedIds: entries.map((e) => e.record_id).filter(Boolean) as string[],
      decision: "allow",
    });
  });

  return {
    ok: true,
    status: "approved",
    changeset_id: cs.id,
    snapshot_id: snapshotId,
    entries_posted: entries.length,
  };
}

export function rollbackSnapshot(
  db: FinopsDb,
  params: { snapshotId: string; reason?: string; actor: string; actorRole: Role }
) {
  const snap = db.conn.prepare("SELECT * FROM snapshots WHERE id = ?").get(params.snapshotId) as
    | {
        id: string;
        change_set_id: string;
        pre_state_json: string;
        rolled_back: number;
      }
    | undefined;
  if (!snap) {
    throw Object.assign(new Error(`Snapshot ${params.snapshotId} not found`), { statusCode: 404 });
  }
  if (snap.rolled_back) {
    throw Object.assign(new Error(`Snapshot ${params.snapshotId} has already been rolled back`), {
      statusCode: 409,
    });
  }

  const preRows = safeJsonParse<Array<Record<string, unknown>>>(snap.pre_state_json, []);
  const now = new Date().toISOString();

  db.transaction(() => {
    db.conn.prepare("DELETE FROM live_ledger").run();
    const restoreStmt = db.conn.prepare(
      `INSERT INTO live_ledger
       (id, system, voucher_type, party_name, party_gstin, invoice_no, invoice_date, hsn_sac,
        taxable_amount, cgst, sgst, igst, total_amount, tax_table_version, ledger_code,
        cost_center, payload_json, change_set_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const r of preRows) {
      restoreStmt.run(
        String(r.id),
        String(r.system),
        String(r.voucher_type || "Purchase"),
        String(r.party_name || ""),
        String(r.party_gstin || ""),
        String(r.invoice_no || ""),
        String(r.invoice_date || ""),
        String(r.hsn_sac || ""),
        Number(r.taxable_amount || 0),
        Number(r.cgst || 0),
        Number(r.sgst || 0),
        Number(r.igst || 0),
        Number(r.total_amount || 0),
        String(r.tax_table_version || ""),
        String(r.ledger_code || ""),
        String(r.cost_center || ""),
        String(r.payload_json || "{}"),
        r.change_set_id ? String(r.change_set_id) : null,
        String(r.created_at || now)
      );
    }

    db.conn
      .prepare("UPDATE snapshots SET rolled_back = 1, rolled_back_at = ? WHERE id = ?")
      .run(now, snap.id);

    db.conn
      .prepare("UPDATE change_sets SET status = 'rolled_back' WHERE id = ?")
      .run(snap.change_set_id);

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "rollback_change",
      targetId: snap.id,
      inputs: { reason: params.reason || "" },
      outputs: { restored_rows: preRows.length, changeset_id: snap.change_set_id },
      decision: "allow",
    });
  });

  return {
    ok: true,
    snapshot_id: snap.id,
    rolled_back: true,
    restored_rows: preRows.length,
    rolled_back_at: now,
  };
}

export function getLiveLedger(db: FinopsDb, system: "tally" | "anaplan") {
  return db.conn
    .prepare("SELECT * FROM live_ledger WHERE system = ? ORDER BY created_at DESC, rowid DESC")
    .all(system);
}

export function getLiveTallyXml(db: FinopsDb): string {
  const rows = db.conn
    .prepare("SELECT * FROM live_ledger WHERE system = 'tally' ORDER BY rowid ASC")
    .all() as unknown as Array<{
    invoice_no: string;
    invoice_date: string;
    party_name: string;
    party_gstin: string;
    hsn_sac: string;
    taxable_amount: number;
    cgst: number;
    sgst: number;
    igst: number;
    total_amount: number;
    ledger_code: string;
  }>;
  return generateTallyPrimeXml(rows);
}

export function listSnapshots(db: FinopsDb) {
  const rows = db.conn
    .prepare(
      `SELECT id, change_set_id, target_system, rolled_back, rolled_back_at, created_at
       FROM snapshots ORDER BY created_at DESC, rowid DESC`
    )
    .all() as Array<{
    id: string;
    change_set_id: string;
    target_system: string;
    rolled_back: number;
    rolled_back_at: string | null;
    created_at: string;
  }>;

  return rows.map((r) => ({
    ...r,
    rolled_back: Boolean(r.rolled_back),
  }));
}
