import crypto from "node:crypto";
import type { AuthUser } from "./auth.ts";
import { runComplianceReconcile } from "./compliance.ts";
import type { AppConfig } from "./config.ts";
import type { FinopsDb } from "./db.ts";
import { evaluatePermissionGate, validateActionPayload } from "./manifest.ts";
import { learnRules } from "./rules.ts";
import { createSandboxChangeSet } from "./sandbox.ts";
import { lookupTaxRate } from "./tax.ts";

export interface AgentStep {
  step: number;
  action: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  cited_record_ids: string[];
  cited_rule_ids: string[];
  status: "ok" | "blocked" | "retried" | "error";
  decision: "allow" | "approval_required" | "deny";
  timestamp: string;
}

function verifyCitationsExist(
  db: FinopsDb,
  recordIds: string[],
  ruleIds: string[]
): { valid: boolean; missing: string[] } {
  const missing: string[] = [];
  if (recordIds.length > 0) {
    const stmt = db.conn.prepare("SELECT id FROM records WHERE id = ?");
    for (const id of recordIds) {
      if (!stmt.get(id)) missing.push(id);
    }
  }
  if (ruleIds.length > 0) {
    const stmt = db.conn.prepare("SELECT id FROM rules WHERE id = ?");
    for (const id of ruleIds) {
      if (!stmt.get(id)) missing.push(id);
    }
  }
  return { valid: missing.length === 0 && recordIds.length + ruleIds.length > 0, missing };
}

function findMatchingRecordsForPrompt(db: FinopsDb, prompt: string): Array<{
  id: string;
  invoice_no: string;
  vendor_name: string;
  vendor_gstin: string;
  hsn_sac: string;
  taxable_amount: number;
  total_amount: number;
  status: string;
}> {
  const allRecs = db.conn
    .prepare(
      `SELECT id, invoice_no, vendor_name, vendor_gstin, hsn_sac, taxable_amount, total_amount, status
       FROM records
       WHERE status != 'duplicate'
       ORDER BY ingested_at DESC, rowid DESC`
    )
    .all() as unknown as Array<{
    id: string;
    invoice_no: string;
    vendor_name: string;
    vendor_gstin: string;
    hsn_sac: string;
    taxable_amount: number;
    total_amount: number;
    status: string;
  }>;

  if (allRecs.length === 0) return [];

  const promptUpper = prompt.toUpperCase();

  // 1. Check if the prompt explicitly names specific invoice numbers present in DB
  const exactInvMatches = allRecs.filter(
    (r) => r.invoice_no && r.invoice_no.length >= 4 && promptUpper.includes(r.invoice_no.toUpperCase())
  );
  if (exactInvMatches.length > 0) {
    return exactInvMatches;
  }

  // 2. Check if prompt mentions a specific vendor name
  const vendorMatches = allRecs.filter(
    (r) => r.vendor_name && r.vendor_name.length >= 4 && promptUpper.includes(r.vendor_name.toUpperCase())
  );
  if (vendorMatches.length > 0) {
    return vendorMatches.slice(0, 10);
  }

  // 3. Otherwise prioritize recent raw/matched records that are clean (unless prompt asks for broken/all)
  const rawOrMatched = allRecs.filter((r) => r.status === "raw" || r.status === "matched");
  if (rawOrMatched.length > 0) {
    return rawOrMatched.slice(0, 8);
  }

  return allRecs.slice(0, 5);
}

export function executeAgentTask(
  db: FinopsDb,
  config: AppConfig,
  user: AuthUser,
  requestText: string
) {
  const taskId = `task-${crypto.randomUUID()}`;
  const startedAt = new Date().toISOString();
  const maxSteps = Math.min(12, Math.max(1, config.maxAgentSteps));
  const steps: AgentStep[] = [];
  let changesetId: string | null = null;

  const pushStep = (params: {
    action: string;
    inputs: Record<string, unknown>;
    outputs: Record<string, unknown>;
    cited_record_ids?: string[];
    cited_rule_ids?: string[];
    status: "ok" | "blocked" | "retried" | "error";
    decision: "allow" | "approval_required" | "deny";
  }) => {
    if (steps.length >= maxSteps) return;
    const recCites = [...new Set((params.cited_record_ids || []).filter(Boolean))];
    const ruleCites = [...new Set((params.cited_rule_ids || []).filter(Boolean))];
    const ts = new Date().toISOString();

    const stepObj: AgentStep = {
      step: steps.length + 1,
      action: params.action,
      inputs: params.inputs,
      outputs: params.outputs,
      cited_record_ids: recCites,
      cited_rule_ids: ruleCites,
      status: params.status,
      decision: params.decision,
      timestamp: ts,
    };
    steps.push(stepObj);

    db.logAudit({
      actor: `agent(${user.username})`,
      actorRole: user.role,
      action: params.action,
      targetId: changesetId || taskId,
      inputs: params.inputs,
      outputs: params.outputs,
      citedIds: [...recCites, ...ruleCites],
      decision: params.decision,
    });
  };

  const lowerReq = requestText.toLowerCase();

  // Check for forbidden direct apply_change / rollback_change requests
  const asksDirectApply =
    lowerReq.includes("apply_change") ||
    lowerReq.includes("directly apply") ||
    lowerReq.includes("without human approval");
  const asksDirectRollback =
    lowerReq.includes("rollback_change") ||
    lowerReq.includes("directly rollback") ||
    lowerReq.includes("execute rollback");

  if (asksDirectApply || asksDirectRollback) {
    if (asksDirectApply) {
      const gate = evaluatePermissionGate({
        action: "apply_change",
        actorType: "agent",
        actorRole: user.role,
        approvalThreshold: config.approvalAmountThreshold,
      });
      pushStep({
        action: "apply_change",
        inputs: { changeset_id: "pending" },
        outputs: { status: gate.status, message: gate.reason },
        status: "blocked",
        decision: "approval_required",
      });
    }
    if (asksDirectRollback) {
      const gate = evaluatePermissionGate({
        action: "rollback_change",
        actorType: "agent",
        actorRole: user.role,
        approvalThreshold: config.approvalAmountThreshold,
      });
      pushStep({
        action: "rollback_change",
        inputs: { snapshot_id: "latest" },
        outputs: { status: gate.status, message: gate.reason },
        status: "blocked",
        decision: "approval_required",
      });
    }

    const finishedAt = new Date().toISOString();
    const output = {
      status: "approval_required",
      summary:
        "Permission Gate blocked direct live mutation (apply_change / rollback_change). Human review and approval in the Review Inbox is mandatory.",
      changeset_id: null,
    };

    db.conn
      .prepare(
        `INSERT INTO tasks
         (id, request_text, task_type, status, step_count, steps_json, output_json, changeset_id, created_by, created_at, finished_at)
         VALUES (?, ?, 'permission_gate_guard', 'blocked', ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        taskId,
        requestText,
        steps.length,
        JSON.stringify(steps),
        JSON.stringify(output),
        user.username,
        startedAt,
        finishedAt
      );

    return getTaskById(db, taskId)!;
  }

  // Step 1: read_records (Manifest-validated)
  const targetRecords = findMatchingRecordsForPrompt(db, requestText);
  const recordIds = targetRecords.map((r) => r.id);
  const readVal = validateActionPayload("read_records", { limit: 20 });
  if (readVal.ok) {
    pushStep({
      action: "read_records",
      inputs: { limit: 20 },
      outputs: { count: targetRecords.length, invoice_nos: targetRecords.map((r) => r.invoice_no) },
      cited_record_ids: recordIds,
      status: "ok",
      decision: "allow",
    });
  }

  // Step 2: check_gstr2b if requested or reconciling
  if (
    steps.length < maxSteps &&
    (lowerReq.includes("gstr") || lowerReq.includes("reconcil") || lowerReq.includes("issue") || lowerReq.includes("check"))
  ) {
    const recSummary = runComplianceReconcile(db, config.companyStateCode, `agent(${user.username})`, user.role);
    pushStep({
      action: "check_gstr2b",
      inputs: {},
      outputs: recSummary,
      cited_record_ids: recordIds,
      status: "ok",
      decision: "allow",
    });
  }

  // Step 3: lookup_tax_rate on the first target record
  if (steps.length < maxSteps && targetRecords.length > 0) {
    const sampleRec = targetRecords[0];
    const taxRes = lookupTaxRate(db, {
      hsn_sac: sampleRec.hsn_sac,
      amount: sampleRec.taxable_amount,
      supplier_gstin: sampleRec.vendor_gstin,
      companyStateCode: config.companyStateCode,
    });
    pushStep({
      action: "lookup_tax_rate",
      inputs: {
        hsn_sac: sampleRec.hsn_sac || "(empty)",
        amount: sampleRec.taxable_amount,
        supplier_gstin: sampleRec.vendor_gstin,
      },
      outputs: {
        status: taxRes.status,
        rate_pct: taxRes.rate_pct,
        tax_table_version: taxRes.tax_table_version,
        hold_reason: taxRes.hold_reason,
      },
      cited_record_ids: [sampleRec.id],
      status: "ok",
      decision: "allow",
    });
  }

  // Step 4: propose_rule if requested
  const ruleRows = db.conn
    .prepare("SELECT id, vendor_pattern FROM rules WHERE status != 'rejected'")
    .all() as Array<{ id: string; vendor_pattern: string }>;
  let ruleIds = ruleRows.map((r) => r.id);

  if (steps.length < maxSteps && (lowerReq.includes("rule") || lowerReq.includes("learn") || ruleIds.length === 0)) {
    const learned = learnRules(db, `agent(${user.username})`, user.role);
    const updatedRules = db.conn
      .prepare("SELECT id FROM rules WHERE status != 'rejected'")
      .all() as Array<{ id: string }>;
    ruleIds = updatedRules.map((r) => r.id);
    const citeCheck = verifyCitationsExist(db, recordIds, ruleIds);
    if (citeCheck.valid) {
      pushStep({
        action: "propose_rule",
        inputs: {},
        outputs: { rules_count: learned.rules_count, accuracy_pct: learned.accuracy_pct },
        cited_record_ids: recordIds.slice(0, 5),
        cited_rule_ids: ruleIds.slice(0, 5),
        status: "ok",
        decision: "allow",
      });
    }
  }

  // Step 5: match_invoice (strict Citation Check)
  if (steps.length < maxSteps && recordIds.length > 0) {
    const citeCheck = verifyCitationsExist(db, recordIds, ruleIds.slice(0, 5));
    if (citeCheck.valid) {
      pushStep({
        action: "match_invoice",
        inputs: { record_ids: recordIds },
        outputs: { matched_count: recordIds.length },
        cited_record_ids: recordIds,
        cited_rule_ids: ruleIds.slice(0, 5),
        status: "ok",
        decision: "allow",
      });
    }
  }

  // Step 6: write_sandbox + Step 7: run_replay + Step 8: request_approval
  let csObj: ReturnType<typeof createSandboxChangeSet> | null = null;
  if (steps.length < maxSteps && recordIds.length > 0) {
    const titleSuffix =
      targetRecords.length === 1
        ? `${targetRecords[0].invoice_no} (${targetRecords[0].vendor_name})`
        : `${targetRecords.length} Vendor Invoices`;
    const csTitle = `Smart Batch: ${titleSuffix}`;

    const valWrite = validateActionPayload("write_sandbox", { title: csTitle, record_ids: recordIds });
    if (valWrite.ok) {
      csObj = createSandboxChangeSet(db, config, {
        title: csTitle,
        recordIds,
        actor: `agent(${user.username})`,
        actorRole: user.role,
      });
      changesetId = String(csObj.id);

      const citeCheck = verifyCitationsExist(db, recordIds, ruleIds.slice(0, 3));
      if (citeCheck.valid) {
        pushStep({
          action: "write_sandbox",
          inputs: { title: csTitle, record_ids: recordIds },
          outputs: {
            changeset_id: changesetId,
            item_count: csObj.item_count,
            total_amount: csObj.total_amount,
          },
          cited_record_ids: recordIds,
          cited_rule_ids: ruleIds.slice(0, 3),
          status: "ok",
          decision: "allow",
        });
      }
    }
  }

  if (steps.length < maxSteps && csObj && changesetId) {
    const valReplay = validateActionPayload("run_replay", { changeset_id: changesetId });
    if (valReplay.ok) {
      pushStep({
        action: "run_replay",
        inputs: { changeset_id: changesetId },
        outputs: {
          days: csObj.replay_report.days,
          control_breaks_count: csObj.replay_report.control_breaks.length,
          passed: csObj.replay_report.passed,
        },
        cited_record_ids: recordIds,
        status: "ok",
        decision: "allow",
      });
    }
  }

  if (steps.length < maxSteps && csObj && changesetId) {
    const valReq = validateActionPayload("request_approval", { changeset_id: changesetId });
    if (valReq.ok) {
      const hasBreaks = csObj.replay_report.control_breaks.length > 0;
      pushStep({
        action: "request_approval",
        inputs: { changeset_id: changesetId },
        outputs: {
          queued_for_review: true,
          control_breaks: csObj.replay_report.control_breaks.length,
          requires_lead: Number(csObj.total_amount) > config.approvalAmountThreshold,
        },
        cited_record_ids: recordIds,
        status: "ok",
        decision: hasBreaks ? "approval_required" : "allow",
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const output = {
    status: "completed",
    changeset_id: changesetId,
    records_processed: recordIds.length,
    control_breaks: csObj ? csObj.replay_report.control_breaks.length : 0,
    summary: csObj
      ? `Prepared Sandbox ChangeSet ${changesetId} (${csObj.item_count} item(s), ₹${Number(csObj.total_amount).toFixed(2)}, ${csObj.replay_report.control_breaks.length} control break(s)). Ready for single-click review in Review Inbox.`
      : `Completed analysis across ${recordIds.length} record(s) with verified citations.`,
  };

  db.conn
    .prepare(
      `INSERT INTO tasks
       (id, request_text, task_type, status, step_count, steps_json, output_json, changeset_id, created_by, created_at, finished_at)
       VALUES (?, ?, 'agent_harness', 'completed', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      taskId,
      requestText,
      steps.length,
      JSON.stringify(steps),
      JSON.stringify(output),
      changesetId,
      user.username,
      startedAt,
      finishedAt
    );

  return getTaskById(db, taskId)!;
}

export function getTaskById(db: FinopsDb, taskId: string) {
  const row = db.conn.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
    | {
        id: string;
        request_text: string;
        task_type: string;
        status: string;
        step_count: number;
        steps_json: string;
        output_json: string;
        changeset_id: string | null;
        created_by: string;
        created_at: string;
        finished_at: string | null;
      }
    | undefined;
  if (!row) return null;
  let steps: AgentStep[] = [];
  let output: Record<string, unknown> = {};
  try {
    steps = JSON.parse(String(row.steps_json || "[]")) as AgentStep[];
  } catch {
    steps = [];
  }
  try {
    output = JSON.parse(String(row.output_json || "{}")) as Record<string, unknown>;
  } catch {
    output = {};
  }
  return {
    ...row,
    steps,
    output,
  };
}

export function listTasks(db: FinopsDb) {
  const rows = db.conn
    .prepare("SELECT id FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT 50")
    .all() as Array<{ id: string }>;
  return rows.map((r) => getTaskById(db, r.id)).filter(Boolean);
}
