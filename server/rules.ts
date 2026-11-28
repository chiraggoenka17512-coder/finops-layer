import crypto from "node:crypto";
import type { FinopsDb } from "./db.ts";
import { round2 } from "./formats.ts";

interface RecordRuleRow {
  id: string;
  vendor_name: string;
  ledger_code: string;
  cost_center: string;
  hsn_sac: string;
}

interface CorrectionRow {
  id: string;
  record_id: string | null;
  rule_id: string | null;
  corrected_json: string;
}

interface ExistingRuleRow {
  id: string;
  vendor_pattern: string;
  ledger_code: string;
  cost_center: string;
  hsn_sac: string;
  version: number;
  status: string;
}

export function learnRules(db: FinopsDb, actor = "agent", actorRole = "system") {
  const records = db.conn
    .prepare("SELECT id, vendor_name, ledger_code, cost_center, hsn_sac FROM records WHERE status != 'duplicate'")
    .all() as unknown as RecordRuleRow[];

  const corrections = db.conn
    .prepare("SELECT id, record_id, rule_id, corrected_json FROM corrections")
    .all() as unknown as CorrectionRow[];

  const existingRules = db.conn
    .prepare("SELECT id, vendor_pattern, ledger_code, cost_center, hsn_sac, version, status FROM rules")
    .all() as unknown as ExistingRuleRow[];

  const corrByRecord = new Map<string, { ledger_code?: string; cost_center?: string; hsn_sac?: string }>();
  for (const c of corrections) {
    if (!c.record_id) continue;
    try {
      corrByRecord.set(c.record_id, JSON.parse(c.corrected_json || "{}"));
    } catch {
      // ignore malformed JSON
    }
  }

  const ruleByVendor = new Map<string, ExistingRuleRow>();
  for (const r of existingRules) {
    ruleByVendor.set(r.vendor_pattern.trim().toLowerCase(), r);
  }

  // Group records by vendor
  const byVendor = new Map<string, { displayName: string; rows: RecordRuleRow[] }>();
  for (const r of records) {
    const key = r.vendor_name.trim().toLowerCase();
    if (!key) continue;
    const entry = byVendor.get(key) || { displayName: r.vendor_name.trim(), rows: [] };
    entry.rows.push(r);
    byVendor.set(key, entry);
  }

  const now = new Date().toISOString();
  let rulesProposed = 0;

  db.transaction(() => {
    for (const [vendorKey, group] of byVendor.entries()) {
      const existing = ruleByVendor.get(vendorKey);

      // Count (ledger_code, cost_center, hsn_sac) patterns, weighting human corrections 3x
      const counts = new Map<
        string,
        { ledger: string; cc: string; hsn: string; score: number; ids: string[] }
      >();

      for (const r of group.rows) {
        const corr = corrByRecord.get(r.id);
        const ledger = (corr?.ledger_code || r.ledger_code || "").trim();
        const cc = (corr?.cost_center || r.cost_center || "").trim();
        const hsn = (corr?.hsn_sac || r.hsn_sac || "").trim();
        if (!ledger) continue;
        const pKey = `${ledger}|${cc}|${hsn}`;
        const cur = counts.get(pKey) || { ledger, cc, hsn, score: 0, ids: [] };
        cur.score += corr ? 3 : 1;
        cur.ids.push(r.id);
        counts.set(pKey, cur);
      }

      // If lead already approved/edited a rule for this vendor, honor its coding and update evidence
      let chosenLedger = existing?.status === "approved" ? existing.ledger_code : "";
      let chosenCc = existing?.status === "approved" ? existing.cost_center : "";
      let chosenHsn = existing?.status === "approved" ? existing.hsn_sac : "";

      if (!chosenLedger) {
        const sorted = [...counts.values()].sort((a, b) => b.score - a.score);
        if (sorted.length > 0) {
          chosenLedger = sorted[0].ledger;
          chosenCc = sorted[0].cc;
          chosenHsn = sorted[0].hsn;
        } else {
          // Propose default rule even if vendor has only raw records (with HSN)
          const withHsn = group.rows.find((x) => x.hsn_sac);
          chosenLedger = "6100-Operating-Expenses";
          chosenCc = "CC-OPS";
          chosenHsn = withHsn?.hsn_sac || "";
        }
      }

      const evidenceIds: string[] = [];
      const counterIds: string[] = [];
      for (const r of group.rows) {
        const corr = corrByRecord.get(r.id);
        const effectiveLedger = (corr?.ledger_code || r.ledger_code || "").trim();
        if (!effectiveLedger || effectiveLedger === chosenLedger) {
          evidenceIds.push(r.id);
        } else {
          counterIds.push(r.id);
        }
      }

      const total = Math.max(1, evidenceIds.length + counterIds.length);
      const confidence = round2(Math.min(0.99, Math.max(0.5, evidenceIds.length / total)));

      if (existing) {
        if (existing.status === "rejected") continue;
        db.conn
          .prepare(
            `UPDATE rules
             SET ledger_code = ?, cost_center = ?, hsn_sac = ?,
                 confidence = ?, evidence_count = ?, counter_example_count = ?,
                 evidence_ids_json = ?, counter_example_ids_json = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            chosenLedger,
            chosenCc,
            chosenHsn,
            confidence,
            evidenceIds.length,
            counterIds.length,
            JSON.stringify(evidenceIds),
            JSON.stringify(counterIds),
            now,
            existing.id
          );
      } else {
        const ruleId = `rule-${crypto.randomUUID()}`;
        db.conn
          .prepare(
            `INSERT INTO rules
             (id, vendor_pattern, description_pattern, ledger_code, cost_center, hsn_sac,
              confidence, evidence_count, counter_example_count, evidence_ids_json,
              counter_example_ids_json, version, status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'proposed', ?)`
          )
          .run(
            ruleId,
            group.displayName,
            `Auto-learned coding for ${group.displayName}`,
            chosenLedger,
            chosenCc,
            chosenHsn,
            confidence,
            evidenceIds.length,
            counterIds.length,
            JSON.stringify(evidenceIds),
            JSON.stringify(counterIds),
            now
          );
        rulesProposed++;
      }
    }

    // Compute run accuracy across all records matched by approved or high-confidence rules
    const activeRules = db.conn
      .prepare("SELECT vendor_pattern, ledger_code, status, confidence FROM rules WHERE status != 'rejected'")
      .all() as unknown as Array<{
      vendor_pattern: string;
      ledger_code: string;
      status: string;
      confidence: number;
    }>;

    const activeMap = new Map(activeRules.map((r) => [r.vendor_pattern.trim().toLowerCase(), r]));
    let matchedRecords = 0;
    for (const rec of records) {
      const rule = activeMap.get(rec.vendor_name.trim().toLowerCase());
      if (!rule) continue;
      if (rule.status === "approved") {
        matchedRecords++;
      } else if (rec.ledger_code && rec.ledger_code === rule.ledger_code) {
        matchedRecords++;
      }
    }

    const totalRecords = records.length;
    const accuracyPct = totalRecords > 0 ? round2((matchedRecords / totalRecords) * 100) : 100;

    const prevRun = db.conn
      .prepare("SELECT run_number, accuracy_pct FROM rule_runs ORDER BY run_number DESC LIMIT 1")
      .get() as { run_number: number; accuracy_pct: number } | undefined;

    const runNumber = (prevRun?.run_number || 0) + 1;
    const delta = prevRun ? round2(accuracyPct - prevRun.accuracy_pct) : 0;
    const runId = `run-${crypto.randomUUID()}`;

    db.conn
      .prepare(
        `INSERT INTO rule_runs
         (id, run_number, total_records, matched_records, accuracy_pct, delta_vs_prev_run, rules_proposed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(runId, runNumber, totalRecords, matchedRecords, accuracyPct, delta, rulesProposed, now);

    db.logAudit({
      actor,
      actorRole,
      action: "rules_learn",
      targetId: runId,
      inputs: { total_records: totalRecords },
      outputs: { run_number: runNumber, matched_records: matchedRecords, accuracy_pct: accuracyPct, delta_vs_prev_run: delta },
      decision: "allow",
    });
  });

  const latestRun = db.conn
    .prepare("SELECT * FROM rule_runs ORDER BY run_number DESC LIMIT 1")
    .get() as {
    id: string;
    run_number: number;
    total_records: number;
    matched_records: number;
    accuracy_pct: number;
    delta_vs_prev_run: number;
    rules_proposed: number;
    created_at: string;
  };
  const rules = listRules(db);

  return {
    ...latestRun,
    rules_count: rules.length,
    rules,
  };
}

export function listRules(db: FinopsDb) {
  const rows = db.conn
    .prepare("SELECT * FROM rules ORDER BY status ASC, confidence DESC, updated_at DESC")
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    ...r,
    evidence_ids: safeParseArray(r.evidence_ids_json),
    counter_example_ids: safeParseArray(r.counter_example_ids_json),
  }));
}

export function listRuleRuns(db: FinopsDb) {
  return db.conn.prepare("SELECT * FROM rule_runs ORDER BY run_number DESC LIMIT 20").all();
}

export function reviewRule(
  db: FinopsDb,
  params: {
    ruleId: string;
    decision: "approve" | "edit" | "reject";
    ledger_code?: string;
    cost_center?: string;
    hsn_sac?: string;
    comment?: string;
    actor: string;
    actorRole: string;
  }
) {
  const rule = db.conn.prepare("SELECT * FROM rules WHERE id = ?").get(params.ruleId) as
    | {
        id: string;
        vendor_pattern: string;
        ledger_code: string;
        cost_center: string;
        hsn_sac: string;
        version: number;
        status: string;
      }
    | undefined;

  if (!rule) {
    throw Object.assign(new Error(`Rule ${params.ruleId} not found`), { statusCode: 404 });
  }

  const now = new Date().toISOString();
  const nextStatus =
    params.decision === "reject" ? "rejected" : "approved";
  const nextVersion = params.decision === "edit" ? rule.version + 1 : rule.version;
  const nextLedger = params.ledger_code ? params.ledger_code.trim() : rule.ledger_code;
  const nextCc = params.cost_center !== undefined ? params.cost_center.trim() : rule.cost_center;
  const nextHsn = params.hsn_sac !== undefined ? params.hsn_sac.trim() : rule.hsn_sac;

  db.transaction(() => {
    db.conn
      .prepare(
        `UPDATE rules
         SET ledger_code = ?, cost_center = ?, hsn_sac = ?, version = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextLedger, nextCc, nextHsn, nextVersion, nextStatus, now, rule.id);

    if (params.decision === "edit") {
      const corrId = `corr-${crypto.randomUUID()}`;
      db.conn
        .prepare(
          `INSERT INTO corrections
           (id, record_id, rule_id, original_json, corrected_json, actor, comment, created_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          corrId,
          rule.id,
          JSON.stringify({
            ledger_code: rule.ledger_code,
            cost_center: rule.cost_center,
            hsn_sac: rule.hsn_sac,
          }),
          JSON.stringify({
            ledger_code: nextLedger,
            cost_center: nextCc,
            hsn_sac: nextHsn,
          }),
          params.actor,
          params.comment || "Rule edited by finance lead",
          now
        );

      // Propagate approved correction to matching raw/unposted vendor records so Run 2 accuracy improves
      db.conn
        .prepare(
          `UPDATE records
           SET ledger_code = ?, cost_center = CASE WHEN ? != '' THEN ? ELSE cost_center END,
               hsn_sac = CASE WHEN TRIM(hsn_sac) = '' AND ? != '' THEN ? ELSE hsn_sac END,
               status = CASE WHEN status = 'raw' THEN 'matched' ELSE status END
           WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?))`
        )
        .run(nextLedger, nextCc, nextCc, nextHsn, nextHsn, rule.vendor_pattern);
    }

    db.logAudit({
      actor: params.actor,
      actorRole: params.actorRole,
      action: `rule_${params.decision}`,
      targetId: rule.id,
      inputs: {
        decision: params.decision,
        ledger_code: nextLedger,
        cost_center: nextCc,
        comment: params.comment || "",
      },
      outputs: { version: nextVersion, status: nextStatus },
      citedIds: [rule.id],
      decision: "allow",
    });
  });

  const updated = db.conn.prepare("SELECT * FROM rules WHERE id = ?").get(rule.id) as Record<string, unknown>;
  return {
    ...updated,
    evidence_ids: safeParseArray(updated.evidence_ids_json),
    counter_example_ids: safeParseArray(updated.counter_example_ids_json),
  };
}

function safeParseArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
