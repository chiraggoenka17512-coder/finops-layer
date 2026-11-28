export type Role = "finance_operator" | "finance_lead";

export interface AuthUser {
  username: string;
  role: Role;
  approval_threshold: number;
}

export interface AuthStatus {
  configured: boolean;
  needs_setup: boolean;
  lead_user: string;
  operator_user: string;
}

export interface StatutoryDeadline {
  code: string;
  title: string;
  due_date: string;
  days_remaining: number;
  status: "upcoming" | "due_soon" | "overdue";
  description: string;
}

export interface MorningBriefing {
  summary_text: string;
  stats: {
    watched_files: number;
    total_records: number;
    pending_changesets: number;
    open_issues: number;
    live_vouchers: number;
    active_tax_version: string;
    next_deadline: StatutoryDeadline | null;
  };
  deadlines: StatutoryDeadline[];
  generated_at: string;
}

export interface ControlBreak {
  record_id: string;
  invoice_no: string;
  vendor_name: string;
  break_type: string;
  severity: string;
  message: string;
}

export interface ChangeSetEntry {
  id: string;
  record_id: string | null;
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
  ledger_code: string;
  cost_center: string;
  status: string;
  hold_reason: string;
}

export interface ChangeSetApproval {
  id: string;
  actor: string;
  role: string;
  decision: string;
  reason: string;
  created_at: string;
}

export interface ChangeSetDiff {
  record_id: string;
  invoice_no: string;
  vendor_name: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

export interface ChangeSet {
  id: string;
  title: string;
  batch_type: string;
  status: string;
  item_count: number;
  total_amount: number;
  created_by: string;
  created_at: string;
  diffs: ChangeSetDiff[];
  replay_report: {
    days: number;
    evaluated_count: number;
    clean_count: number;
    control_breaks: ControlBreak[];
    passed: boolean;
    replayed_at: string;
  };
  entries: ChangeSetEntry[];
  approvals: ChangeSetApproval[];
}

export interface LiveLedgerRow {
  id: string;
  system: string;
  voucher_type: string;
  party_name: string;
  party_gstin: string;
  invoice_no: string;
  invoice_date: string;
  hsn_sac: string;
  taxable_amount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total_amount: number;
  tax_table_version: string;
  ledger_code: string;
  cost_center: string;
  change_set_id: string | null;
  created_at: string;
}

export interface SnapshotRow {
  id: string;
  change_set_id: string;
  target_system: string;
  rolled_back: boolean;
  rolled_back_at: string | null;
  created_at: string;
}

export interface IssueRow {
  id: string;
  record_id: string | null;
  issue_type: string;
  severity: string;
  summary: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
  suggested_fix_label: string;
  suggested_fix_payload: Record<string, unknown>;
  status: string;
  created_at: string;
  resolved_at: string | null;
}

export interface WatchedFile {
  id: string;
  path: string;
  filename: string;
  source: string;
  sha256: string;
  file_type: string;
  status: string;
  record_count: number;
  ingested_at: string;
}

export interface FormatProfile {
  id: string;
  profile_name: string;
  source_type: string;
  sheet_name: string;
  columns: string[];
  date_format: string;
  currency_format: string;
  confidence: number;
  updated_at: string;
}

export interface TaxRule {
  id: string;
  hsn_sac: string;
  description: string;
  rate_pct: number;
  effective_date: string;
  notification_ref: string;
}

export interface TaxTable {
  id: string;
  version: string;
  effective_date: string;
  source_notification: string;
  active: boolean;
  created_at: string;
  rules: TaxRule[];
}

export interface RuleRow {
  id: string;
  vendor_pattern: string;
  description_pattern: string;
  ledger_code: string;
  cost_center: string;
  hsn_sac: string;
  confidence: number;
  evidence_count: number;
  counter_example_count: number;
  evidence_ids: string[];
  counter_example_ids: string[];
  version: number;
  status: string;
  updated_at: string;
}

export interface RuleRun {
  id: string;
  run_number: number;
  total_records: number;
  matched_records: number;
  accuracy_pct: number;
  delta_vs_prev_run: number;
  rules_proposed: number;
  created_at: string;
}

export interface ManifestAction {
  name: string;
  description: string;
  risk_level: string;
  required_role: string;
  agent_allowed: boolean;
  requires_citations: boolean;
}

export interface AgentStep {
  step: number;
  action: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  cited_record_ids: string[];
  cited_rule_ids: string[];
  status: string;
  decision: string;
  timestamp: string;
}

export interface AgentTask {
  id: string;
  request_text: string;
  task_type: string;
  status: string;
  step_count: number;
  steps: AgentStep[];
  output: {
    status?: string;
    summary?: string;
    changeset_id?: string | null;
    records_processed?: number;
    control_breaks?: number;
  };
  changeset_id: string | null;
  created_by: string;
  created_at: string;
  finished_at: string | null;
}

export interface AuditEvent {
  id: string;
  actor: string;
  actor_role: string;
  action: string;
  target_id: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  cited_ids: string[];
  decision: string;
  timestamp: string;
}
