import type { Role } from "./auth.ts";

export interface ManifestActionSpec {
  name: string;
  description: string;
  risk_level: "low" | "medium" | "high";
  required_role: Role;
  agent_allowed: boolean;
  requires_citations: boolean;
  input_schema: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

const MANIFEST_LIST: ManifestActionSpec[] = [
  {
    name: "read_records",
    description: "Read normalized invoice records from SQLite with optional status, vendor, or invoice filter.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: false,
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional record status filter (raw, matched, duplicate, itc_hold)" },
        invoice_nos: { type: "array", description: "Optional list of specific invoice numbers to fetch" },
        limit: { type: "number", description: "Maximum number of records to return" },
      },
      required: [],
    },
  },
  {
    name: "list_watched_files",
    description: "List all watched directory files indexed by the filesystem watcher with SHA-256 hashes.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: false,
    input_schema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of files to return" },
      },
      required: [],
    },
  },
  {
    name: "lookup_tax_rate",
    description: "Look up active GST Council HSN/SAC tax rate and validate 15-character supplier GSTIN.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: false,
    input_schema: {
      type: "object",
      properties: {
        hsn_sac: { type: "string", description: "HSN or SAC tariff code" },
        amount: { type: "number", description: "Taxable amount in INR" },
        supplier_gstin: { type: "string", description: "15-character supplier GSTIN" },
      },
      required: ["hsn_sac", "amount"],
    },
  },
  {
    name: "check_gstr2b",
    description: "Reconcile book records against imported GSTR-2B entries and surface compliance issues.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: false,
    input_schema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Optional YYYY-MM filing period" },
      },
      required: [],
    },
  },
  {
    name: "match_invoice",
    description: "Match raw invoice records against approved/learned vendor accounting rules and tax schedules.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        record_ids: { type: "array", description: "List of SQLite record IDs to match" },
      },
      required: ["record_ids"],
    },
  },
  {
    name: "propose_rule",
    description: "Scan historical records and human corrections to propose vendor GL/HSN coding rules.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        vendor_name: { type: "string", description: "Optional vendor filter" },
      },
      required: [],
    },
  },
  {
    name: "write_sandbox",
    description: "Create an isolated Sandbox ChangeSet with revised Excel workbook (.xlsx) and Tally Prime XML vouchers.",
    risk_level: "medium",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Descriptive title for the Smart Batch" },
        record_ids: { type: "array", description: "List of SQLite record IDs to include" },
      },
      required: ["title", "record_ids"],
    },
  },
  {
    name: "run_replay",
    description: "Execute a 90-day test replay on a Sandbox ChangeSet to detect GSTIN, HSN, duplicate, and outlier control breaks.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        changeset_id: { type: "string", description: "Target Sandbox ChangeSet ID" },
      },
      required: ["changeset_id"],
    },
  },
  {
    name: "request_approval",
    description: "Queue a Sandbox ChangeSet into the Review Inbox for single-click human approval.",
    risk_level: "low",
    required_role: "finance_operator",
    agent_allowed: true,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        changeset_id: { type: "string", description: "Sandbox ChangeSet ID to submit for human review" },
      },
      required: ["changeset_id"],
    },
  },
  {
    name: "apply_change",
    description: "Post an approved ChangeSet to live Tally/Anaplan ledgers with atomic pre-state snapshot. Blocked for autonomous agents.",
    risk_level: "high",
    required_role: "finance_lead",
    agent_allowed: false,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        changeset_id: { type: "string", description: "Pending Sandbox ChangeSet ID" },
        comment: { type: "string", description: "Human approval note" },
      },
      required: ["changeset_id"],
    },
  },
  {
    name: "rollback_change",
    description: "Roll back a live ledger snapshot to restore exact pre-apply Tally and Anaplan state. Finance Lead only.",
    risk_level: "high",
    required_role: "finance_lead",
    agent_allowed: false,
    requires_citations: true,
    input_schema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string", description: "Snapshot ID to roll back" },
        reason: { type: "string", description: "Rollback rationale" },
      },
      required: ["snapshot_id"],
    },
  },
];

export const MANIFEST_ACTIONS: readonly ManifestActionSpec[] = Object.freeze(MANIFEST_LIST);

const ACTION_MAP = new Map<string, ManifestActionSpec>(
  MANIFEST_ACTIONS.map((a) => [a.name, a])
);

export function getManifestAction(name: string): ManifestActionSpec | undefined {
  return ACTION_MAP.get(name);
}

export function validateActionPayload(
  actionName: string,
  payload: Record<string, unknown>
): { ok: true; spec: ManifestActionSpec } | { ok: false; error: string } {
  const spec = ACTION_MAP.get(actionName);
  if (!spec) {
    return { ok: false, error: `Action "${actionName}" is not registered in the Manifest` };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: `Action "${actionName}" payload must be a JSON object` };
  }
  for (const reqKey of spec.input_schema.required) {
    const val = payload[reqKey];
    if (val === undefined || val === null || val === "") {
      return { ok: false, error: `Action "${actionName}" missing required field "${reqKey}"` };
    }
  }
  for (const [key, propSpec] of Object.entries(spec.input_schema.properties)) {
    const val = payload[key];
    if (val === undefined || val === null) continue;
    if (propSpec.type === "string" && typeof val !== "string") {
      return { ok: false, error: `Field "${key}" must be a string` };
    }
    if (propSpec.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return { ok: false, error: `Field "${key}" must be a finite number` };
    }
    if (propSpec.type === "array" && !Array.isArray(val)) {
      return { ok: false, error: `Field "${key}" must be an array` };
    }
  }
  return { ok: true, spec };
}

export interface GateDecision {
  allowed: boolean;
  status: "allow" | "approval_required" | "denied";
  reason: string;
}

export function evaluatePermissionGate(params: {
  action: string;
  actorType: "agent" | "human";
  actorRole: Role;
  amount?: number;
  approvalThreshold: number;
}): GateDecision {
  const spec = ACTION_MAP.get(params.action);
  if (!spec) {
    return {
      allowed: false,
      status: "denied",
      reason: `Action "${params.action}" is not registered in the Manifest`,
    };
  }

  // Hard code-enforced rule: agents can NEVER execute apply_change or rollback_change
  if (params.actorType === "agent" && !spec.agent_allowed) {
    return {
      allowed: false,
      status: "approval_required",
      reason: `approval required: agent cannot execute "${params.action}" directly without human review`,
    };
  }

  if (params.actorType === "human") {
    if (params.action === "rollback_change" && params.actorRole !== "finance_lead") {
      return {
        allowed: false,
        status: "denied",
        reason: "finance_lead role required for rollback_change",
      };
    }
    if (
      params.action === "apply_change" &&
      params.actorRole === "finance_operator" &&
      Number(params.amount || 0) > params.approvalThreshold
    ) {
      return {
        allowed: false,
        status: "approval_required",
        reason: `approval required: amount ₹${Number(params.amount || 0).toFixed(2)} exceeds operator threshold ₹${params.approvalThreshold.toFixed(2)} (finance_lead required)`,
      };
    }
  }

  return { allowed: true, status: "allow", reason: "permitted" };
}
