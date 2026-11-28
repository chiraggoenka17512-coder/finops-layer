import crypto from "node:crypto";
import type { FinopsDb } from "./db.ts";
import { round2 } from "./formats.ts";
import { lookupTaxRate, validateGstin } from "./tax.ts";

export interface StatutoryDeadline {
  code: string;
  title: string;
  due_date: string;
  days_remaining: number;
  status: "upcoming" | "due_soon" | "overdue";
  description: string;
}

export function getStatutoryDeadlines(now = new Date()): StatutoryDeadline[] {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth(); // 0-indexed
  const todayUtc = Date.UTC(year, month, now.getUTCDate());

  const defs = [
    { code: "TDS", title: "TDS Monthly Deposit (Challan 281)", day: 7, description: "Tax Deducted at Source deposit for prior month" },
    { code: "GSTR-1", title: "GSTR-1 Outward Supplies Return", day: 11, description: "Monthly B2B/B2C outward invoice return" },
    { code: "GSTR-2B", title: "GSTR-2B Auto-Drafted ITC Statement", day: 14, description: "Reconcile supplier filings before ITC claim" },
    { code: "GSTR-3B", title: "GSTR-3B Summary Return & Tax Payment", day: 20, description: "Final monthly GST offset and cash payment" },
  ];

  return defs.map((d) => {
    let targetUtc = Date.UTC(year, month, d.day);
    let diffDays = Math.round((targetUtc - todayUtc) / 86_400_000);
    // If more than 5 days past in current month, roll to next month's filing cycle
    if (diffDays < -5) {
      targetUtc = Date.UTC(year, month + 1, d.day);
      diffDays = Math.round((targetUtc - todayUtc) / 86_400_000);
    }
    const dueDate = new Date(targetUtc).toISOString().slice(0, 10);
    const status: "upcoming" | "due_soon" | "overdue" =
      diffDays < 0 ? "overdue" : diffDays <= 5 ? "due_soon" : "upcoming";

    return {
      code: d.code,
      title: d.title,
      due_date: dueDate,
      days_remaining: diffDays,
      status,
      description: d.description,
    };
  });
}

function createIssueIfMissing(
  db: FinopsDb,
  params: {
    record_id: string | null;
    issue_type: string;
    severity: "critical" | "warning" | "info";
    summary: string;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    suggested_fix_label: string;
    suggested_fix_payload: Record<string, unknown>;
  }
): boolean {
  const existing = db.conn
    .prepare(
      "SELECT id FROM issues WHERE record_id IS ? AND issue_type = ? AND status = 'open' LIMIT 1"
    )
    .get(params.record_id, params.issue_type) as { id: string } | undefined;

  if (existing) return false;

  const id = `iss-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.conn
    .prepare(
      `INSERT INTO issues
       (id, record_id, change_set_id, issue_type, severity, summary, expected_json, actual_json,
        suggested_fix_label, suggested_fix_payload_json, status, created_at, resolved_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)`
    )
    .run(
      id,
      params.record_id,
      params.issue_type,
      params.severity,
      params.summary,
      JSON.stringify(params.expected),
      JSON.stringify(params.actual),
      params.suggested_fix_label,
      JSON.stringify(params.suggested_fix_payload),
      now
    );
  return true;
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
  status: string;
}

interface Gstr2bRow {
  id: string;
  period: string;
  supplier_gstin: string;
  supplier_name: string;
  invoice_no: string;
  invoice_date: string;
  taxable_amount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total_amount: number;
  matched_record_id: string | null;
  match_status: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function runComplianceReconcile(
  db: FinopsDb,
  companyStateCode: string,
  actor = "system",
  actorRole = "system"
) {
  const records = db.conn
    .prepare(
      `SELECT id, vendor_name, vendor_gstin, invoice_no, invoice_date, hsn_sac,
              taxable_amount, cgst, sgst, igst, total_amount, place_of_supply, status
       FROM records ORDER BY invoice_date ASC, rowid ASC`
    )
    .all() as unknown as RecordRow[];

  const g2bEntries = db.conn
    .prepare(
      `SELECT id, period, supplier_gstin, supplier_name, invoice_no, invoice_date,
              taxable_amount, cgst, sgst, igst, total_amount, matched_record_id, match_status
       FROM gstr2b_entries`
    )
    .all() as unknown as Gstr2bRow[];

  const sandboxedRows = db.conn
    .prepare("SELECT DISTINCT record_id FROM sandbox_entries WHERE record_id IS NOT NULL")
    .all() as Array<{ record_id: string }>;
  const sandboxedRecordIds = new Set(sandboxedRows.map((x) => x.record_id));

  let matchedCount = 0;
  let mismatchCount = 0;
  let issuesCreated = 0;

  // Track which periods have GSTR-2B imported
  const g2bByInvNo = new Map<string, Gstr2bRow[]>();
  const g2bPeriods = new Set<string>();
  for (const e of g2bEntries) {
    g2bPeriods.add(e.period);
    const key = e.invoice_no.trim().toUpperCase();
    const list = g2bByInvNo.get(key) || [];
    list.push(e);
    g2bByInvNo.set(key, list);
  }

  // Group by vendor for outlier detection (> 2.5x historical baseline)
  const vendorBuckets = new Map<string, RecordRow[]>();
  for (const r of records) {
    const k = r.vendor_name.trim().toLowerCase();
    const list = vendorBuckets.get(k) || [];
    list.push(r);
    vendorBuckets.set(k, list);
  }

  // Track duplicates on (vendor_gstin, invoice_no)
  const seenInvKeys = new Map<string, string>();

  db.transaction(() => {
    const update2b = db.conn.prepare(
      "UPDATE gstr2b_entries SET matched_record_id = ?, match_status = ? WHERE id = ?"
    );

    for (const r of records) {
      // 1. GSTIN checksum validation
      if (r.vendor_gstin) {
        const gCheck = validateGstin(r.vendor_gstin);
        if (!gCheck.valid) {
          mismatchCount++;
          if (
            createIssueIfMissing(db, {
              record_id: r.id,
              issue_type: "gstin_invalid",
              severity: "critical",
              summary: `Invalid GSTIN "${r.vendor_gstin}" on ${r.invoice_no} (${r.vendor_name}): ${gCheck.error}`,
              expected: { valid_gstin: true },
              actual: { vendor_gstin: r.vendor_gstin, invoice_no: r.invoice_no, vendor_name: r.vendor_name },
              suggested_fix_label: "Hold ITC & request corrected GSTIN from vendor",
              suggested_fix_payload: { action: "hold_itc", invoice_no: r.invoice_no },
            })
          ) {
            issuesCreated++;
          }
        }
      }

      // 2. Missing / Unknown HSN/SAC validation
      const taxCheck = lookupTaxRate(db, {
        hsn_sac: r.hsn_sac,
        amount: r.taxable_amount,
        supplier_gstin: r.vendor_gstin,
        place_of_supply: r.place_of_supply,
        companyStateCode,
      });
      if (!taxCheck.found) {
        mismatchCount++;
        const issueType = r.hsn_sac ? "unknown_hsn" : "missing_hsn";
        if (
          createIssueIfMissing(db, {
            record_id: r.id,
            issue_type: issueType,
            severity: "critical",
            summary: `${r.hsn_sac ? `Unknown HSN/SAC "${r.hsn_sac}"` : "Missing HSN/SAC"} on ${r.invoice_no} (${r.vendor_name}) — held without guessing GST rate`,
            expected: { hsn_sac: "998314", rate_pct: 18 },
            actual: { hsn_sac: r.hsn_sac, invoice_no: r.invoice_no, vendor_name: r.vendor_name },
            suggested_fix_label: "Apply HSN 998314 (18% GST) & recompute tax",
            suggested_fix_payload: { action: "set_hsn", hsn_sac: "998314" },
          })
        ) {
          issuesCreated++;
        }
      }

      // 3. Duplicate invoice detection
      const dupKey = `${r.vendor_gstin.toUpperCase()}|${r.invoice_no.toUpperCase()}`;
      if (r.invoice_no) {
        if (seenInvKeys.has(dupKey)) {
          mismatchCount++;
          const origId = seenInvKeys.get(dupKey)!;
          if (
            createIssueIfMissing(db, {
              record_id: r.id,
              issue_type: "duplicate_invoice",
              severity: "critical",
              summary: `Duplicate invoice ${r.invoice_no} from ${r.vendor_name} (matches ${origId})`,
              expected: { unique_invoice: true, original_record_id: origId },
              actual: { duplicate_record_id: r.id, invoice_no: r.invoice_no, total_amount: r.total_amount },
              suggested_fix_label: "Mark duplicate & exclude from payment batch",
              suggested_fix_payload: { action: "mark_duplicate", original_record_id: origId },
            })
          ) {
            issuesCreated++;
          }
        } else {
          seenInvKeys.set(dupKey, r.id);
        }
      }

      // 4. GSTR-2B reconciliation
      const invKey = r.invoice_no.trim().toUpperCase();
      const candidates = g2bByInvNo.get(invKey) || [];
      const recPeriod = r.invoice_date.slice(0, 7);

      if (candidates.length > 0) {
        const entry =
          candidates.find(
            (c) => c.supplier_gstin.toUpperCase() === r.vendor_gstin.toUpperCase()
          ) || candidates[0];

        const gstinDiff =
          entry.supplier_gstin.toUpperCase() !== r.vendor_gstin.toUpperCase();
        const amtDiff =
          Math.abs(round2(entry.total_amount - r.total_amount)) > 1.0 ||
          Math.abs(round2(entry.taxable_amount - r.taxable_amount)) > 1.0;

        if (!gstinDiff && !amtDiff) {
          update2b.run(r.id, "matched", entry.id);
          matchedCount++;
        } else if (gstinDiff) {
          update2b.run(r.id, "gstin_mismatch", entry.id);
          mismatchCount++;
          if (
            createIssueIfMissing(db, {
              record_id: r.id,
              issue_type: "gstr2b_gstin_mismatch",
              severity: "critical",
              summary: `GSTR-2B GSTIN mismatch on ${r.invoice_no} (${r.vendor_name}): Books ${r.vendor_gstin} vs 2B ${entry.supplier_gstin}`,
              expected: { supplier_gstin: entry.supplier_gstin, gstr2b_id: entry.id },
              actual: { vendor_gstin: r.vendor_gstin, invoice_no: r.invoice_no },
              suggested_fix_label: `Align vendor GSTIN to GSTR-2B (${entry.supplier_gstin})`,
              suggested_fix_payload: {
                action: "sync_gstr2b",
                gstr2b_id: entry.id,
                vendor_gstin: entry.supplier_gstin,
                taxable_amount: entry.taxable_amount,
                cgst: entry.cgst,
                sgst: entry.sgst,
                igst: entry.igst,
                total_amount: entry.total_amount,
              },
            })
          ) {
            issuesCreated++;
          }
        } else {
          update2b.run(r.id, "amount_mismatch", entry.id);
          mismatchCount++;
          if (
            createIssueIfMissing(db, {
              record_id: r.id,
              issue_type: "gstr2b_amount_mismatch",
              severity: "warning",
              summary: `GSTR-2B amount/tax mismatch on ${r.invoice_no} (${r.vendor_name}): Books ₹${r.total_amount.toFixed(2)} vs 2B ₹${entry.total_amount.toFixed(2)}`,
              expected: {
                taxable_amount: entry.taxable_amount,
                cgst: entry.cgst,
                sgst: entry.sgst,
                igst: entry.igst,
                total_amount: entry.total_amount,
                gstr2b_id: entry.id,
              },
              actual: {
                taxable_amount: r.taxable_amount,
                cgst: r.cgst,
                sgst: r.sgst,
                igst: r.igst,
                total_amount: r.total_amount,
                invoice_no: r.invoice_no,
              },
              suggested_fix_label: `Reconcile to GSTR-2B amount (₹${entry.total_amount.toFixed(2)})`,
              suggested_fix_payload: {
                action: "sync_gstr2b",
                gstr2b_id: entry.id,
                taxable_amount: entry.taxable_amount,
                cgst: entry.cgst,
                sgst: entry.sgst,
                igst: entry.igst,
                total_amount: entry.total_amount,
              },
            })
          ) {
            issuesCreated++;
          }
        }
      } else if (
        g2bPeriods.has(recPeriod) &&
        r.status !== "duplicate" &&
        r.status !== "posted" &&
        r.status !== "itc_hold" &&
        !sandboxedRecordIds.has(r.id)
      ) {
        // Missing in GSTR-2B for a period that has been imported
        mismatchCount++;
        if (
          createIssueIfMissing(db, {
            record_id: r.id,
            issue_type: "missing_in_gstr2b",
            severity: "warning",
            summary: `Invoice ${r.invoice_no} (${r.vendor_name}) missing in GSTR-2B for period ${recPeriod}`,
            expected: { present_in_gstr2b: true, period: recPeriod },
            actual: { invoice_no: r.invoice_no, vendor_name: r.vendor_name, total_amount: r.total_amount },
            suggested_fix_label: "Flag ITC hold & draft vendor filing reminder",
            suggested_fix_payload: { action: "hold_itc", invoice_no: r.invoice_no, period: recPeriod },
          })
        ) {
          issuesCreated++;
        }
      }
    }

    // 5. Historical amount outlier detection (> 2.5x vendor baseline median)
    for (const [, bucket] of vendorBuckets.entries()) {
      if (bucket.length < 3) continue;
      const baseline = median(bucket.map((x) => x.taxable_amount));
      if (baseline <= 0) continue;

      for (const r of bucket) {
        if (r.taxable_amount > baseline * 2.5) {
          const multiple = round2(r.taxable_amount / baseline);
          mismatchCount++;
          if (
            createIssueIfMissing(db, {
              record_id: r.id,
              issue_type: "amount_outlier",
              severity: "warning",
              summary: `Amount outlier on ${r.invoice_no} (${r.vendor_name}): ₹${r.taxable_amount.toFixed(2)} is ${multiple}x vendor baseline ₹${baseline.toFixed(2)} (>2.5x)`,
              expected: { baseline_taxable: baseline, max_normal: round2(baseline * 2.5) },
              actual: { taxable_amount: r.taxable_amount, multiple, invoice_no: r.invoice_no, vendor_name: r.vendor_name },
              suggested_fix_label: "Escalate outlier for Finance Lead sign-off",
              suggested_fix_payload: { action: "acknowledge_outlier", invoice_no: r.invoice_no },
            })
          ) {
            issuesCreated++;
          }
        }
      }
    }

    db.logAudit({
      actor,
      actorRole,
      action: "compliance_reconcile",
      inputs: { records_checked: records.length, gstr2b_entries: g2bEntries.length },
      outputs: { matched: matchedCount, mismatches: mismatchCount, issues_created: issuesCreated },
      decision: "allow",
    });
  });

  const openRow = db.conn
    .prepare("SELECT COUNT(*) AS cnt FROM issues WHERE status = 'open'")
    .get() as { cnt: number };

  return {
    matched: matchedCount,
    matched_count: matchedCount,
    mismatches: mismatchCount,
    mismatch_count: mismatchCount,
    issues_created: issuesCreated,
    total_open_issues: openRow.cnt,
  };
}

export function applyIssueFix(
  db: FinopsDb,
  params: {
    issueId: string;
    overrideParams?: Record<string, unknown>;
    companyStateCode: string;
    actor: string;
    actorRole: string;
  }
) {
  const issue = db.conn
    .prepare("SELECT * FROM issues WHERE id = ?")
    .get(params.issueId) as
    | {
        id: string;
        record_id: string | null;
        issue_type: string;
        status: string;
        suggested_fix_payload_json: string;
      }
    | undefined;

  if (!issue) {
    throw Object.assign(new Error(`Issue ${params.issueId} not found`), { statusCode: 404 });
  }
  if (issue.status !== "open") {
    throw Object.assign(new Error(`Issue ${params.issueId} is already ${issue.status}`), { statusCode: 409 });
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(issue.suggested_fix_payload_json || "{}");
  } catch {
    payload = {};
  }
  const merged = { ...payload, ...(params.overrideParams || {}) };
  const now = new Date().toISOString();

  db.transaction(() => {
    if (issue.record_id) {
      const rec = db.conn
        .prepare("SELECT * FROM records WHERE id = ?")
        .get(issue.record_id) as unknown as RecordRow | undefined;

      if (rec) {
        if (merged.hsn_sac) {
          const newHsn = String(merged.hsn_sac).trim();
          const calc = lookupTaxRate(db, {
            hsn_sac: newHsn,
            amount: rec.taxable_amount,
            supplier_gstin: rec.vendor_gstin,
            place_of_supply: rec.place_of_supply,
            companyStateCode: params.companyStateCode,
          });
          db.conn
            .prepare(
              `UPDATE records
               SET hsn_sac = ?, cgst = ?, sgst = ?, igst = ?, total_amount = ?, status = 'matched'
               WHERE id = ?`
            )
            .run(newHsn, calc.cgst, calc.sgst, calc.igst, calc.total_amount, rec.id);
        } else if (merged.action === "sync_gstr2b") {
          const newGstin = merged.vendor_gstin ? String(merged.vendor_gstin) : rec.vendor_gstin;
          const pos = newGstin.length >= 2 ? newGstin.slice(0, 2) : rec.place_of_supply;
          db.conn
            .prepare(
              `UPDATE records
               SET vendor_gstin = ?, place_of_supply = ?, taxable_amount = ?, cgst = ?, sgst = ?, igst = ?, total_amount = ?, status = 'matched'
               WHERE id = ?`
            )
            .run(
              newGstin,
              pos,
              Number(merged.taxable_amount ?? rec.taxable_amount),
              Number(merged.cgst ?? rec.cgst),
              Number(merged.sgst ?? rec.sgst),
              Number(merged.igst ?? rec.igst),
              Number(merged.total_amount ?? rec.total_amount),
              rec.id
            );
          if (merged.gstr2b_id) {
            db.conn
              .prepare("UPDATE gstr2b_entries SET matched_record_id = ?, match_status = 'matched' WHERE id = ?")
              .run(rec.id, String(merged.gstr2b_id));
          }
        } else if (merged.action === "mark_duplicate") {
          db.conn.prepare("UPDATE records SET status = 'duplicate' WHERE id = ?").run(rec.id);
        } else if (merged.action === "hold_itc") {
          db.conn.prepare("UPDATE records SET status = 'itc_hold' WHERE id = ?").run(rec.id);
        }
      }
    }

    db.conn
      .prepare("UPDATE issues SET status = 'resolved', resolved_at = ? WHERE id = ?")
      .run(now, issue.id);

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: "issue_fix",
      targetId: issue.id,
      inputs: { issue_type: issue.issue_type, override_params: params.overrideParams || {} },
      outputs: { status: "resolved", resolved_at: now },
      citedIds: issue.record_id ? [issue.record_id] : [],
      decision: "allow",
    });
  });

  return db.conn.prepare("SELECT * FROM issues WHERE id = ?").get(issue.id);
}
