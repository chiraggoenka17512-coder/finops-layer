import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface GstScheduleRule {
  hsn_sac: string;
  description?: string;
  rate_pct?: number;
  gst_rate?: number;
  effective_date?: string;
  notification_ref?: string;
}

export interface GstScheduleFile {
  version: string;
  effective_date: string;
  source_notification?: string;
  notification_ref?: string;
  rules?: GstScheduleRule[];
  rates?: GstScheduleRule[];
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ingested_files (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    filename TEXT NOT NULL,
    source TEXT NOT NULL,
    sha256 TEXT NOT NULL UNIQUE,
    file_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ingested',
    record_count INTEGER NOT NULL DEFAULT 0,
    ingested_at TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    file_id TEXT REFERENCES ingested_files(id),
    source TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    sender TEXT NOT NULL DEFAULT '',
    file_hash TEXT NOT NULL DEFAULT '',
    record_type TEXT NOT NULL DEFAULT 'invoice',
    vendor_name TEXT NOT NULL DEFAULT '',
    vendor_gstin TEXT NOT NULL DEFAULT '',
    invoice_no TEXT NOT NULL DEFAULT '',
    invoice_date TEXT NOT NULL DEFAULT '',
    hsn_sac TEXT NOT NULL DEFAULT '',
    taxable_amount REAL NOT NULL DEFAULT 0.0,
    cgst REAL NOT NULL DEFAULT 0.0,
    sgst REAL NOT NULL DEFAULT 0.0,
    igst REAL NOT NULL DEFAULT 0.0,
    total_amount REAL NOT NULL DEFAULT 0.0,
    place_of_supply TEXT NOT NULL DEFAULT '',
    ledger_code TEXT NOT NULL DEFAULT '',
    cost_center TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'raw',
    raw_json TEXT NOT NULL DEFAULT '{}',
    ingested_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tax_tables (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL UNIQUE,
    effective_date TEXT NOT NULL,
    source_notification TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gst_rates (
    id TEXT PRIMARY KEY,
    tax_table_id TEXT NOT NULL REFERENCES tax_tables(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    hsn_sac TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    rate_pct REAL NOT NULL,
    effective_date TEXT NOT NULL,
    notification_ref TEXT NOT NULL DEFAULT '',
    UNIQUE(tax_table_id, hsn_sac)
);

CREATE TABLE IF NOT EXISTS gstr2b_entries (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    supplier_gstin TEXT NOT NULL,
    supplier_name TEXT NOT NULL DEFAULT '',
    invoice_no TEXT NOT NULL,
    invoice_date TEXT NOT NULL DEFAULT '',
    taxable_amount REAL NOT NULL DEFAULT 0.0,
    cgst REAL NOT NULL DEFAULT 0.0,
    sgst REAL NOT NULL DEFAULT 0.0,
    igst REAL NOT NULL DEFAULT 0.0,
    total_amount REAL NOT NULL DEFAULT 0.0,
    matched_record_id TEXT REFERENCES records(id),
    match_status TEXT NOT NULL DEFAULT 'unmatched',
    imported_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS format_profiles (
    id TEXT PRIMARY KEY,
    profile_name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    sheet_name TEXT NOT NULL DEFAULT '',
    columns_json TEXT NOT NULL DEFAULT '[]',
    date_format TEXT NOT NULL DEFAULT 'YYYY-MM-DD',
    currency_format TEXT NOT NULL DEFAULT 'INR',
    sample_file_id TEXT REFERENCES ingested_files(id),
    confidence REAL NOT NULL DEFAULT 0.0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
    id TEXT PRIMARY KEY,
    vendor_pattern TEXT NOT NULL,
    description_pattern TEXT NOT NULL DEFAULT '',
    ledger_code TEXT NOT NULL,
    cost_center TEXT NOT NULL DEFAULT '',
    hsn_sac TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0.0,
    evidence_count INTEGER NOT NULL DEFAULT 0,
    counter_example_count INTEGER NOT NULL DEFAULT 0,
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    counter_example_ids_json TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'proposed',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corrections (
    id TEXT PRIMARY KEY,
    record_id TEXT REFERENCES records(id),
    rule_id TEXT REFERENCES rules(id),
    original_json TEXT NOT NULL DEFAULT '{}',
    corrected_json TEXT NOT NULL DEFAULT '{}',
    actor TEXT NOT NULL,
    comment TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_runs (
    id TEXT PRIMARY KEY,
    run_number INTEGER NOT NULL,
    total_records INTEGER NOT NULL DEFAULT 0,
    matched_records INTEGER NOT NULL DEFAULT 0,
    accuracy_pct REAL NOT NULL DEFAULT 0.0,
    delta_vs_prev_run REAL NOT NULL DEFAULT 0.0,
    rules_proposed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_sets (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    batch_type TEXT NOT NULL DEFAULT 'smart_batch',
    status TEXT NOT NULL DEFAULT 'pending',
    item_count INTEGER NOT NULL DEFAULT 0,
    total_amount REAL NOT NULL DEFAULT 0.0,
    workbook_path TEXT NOT NULL DEFAULT '',
    workbook_mode TEXT NOT NULL DEFAULT 'revised',
    tally_xml_path TEXT NOT NULL DEFAULT '',
    diffs_json TEXT NOT NULL DEFAULT '[]',
    replay_report_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL DEFAULT 'agent',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS issues (
    id TEXT PRIMARY KEY,
    record_id TEXT REFERENCES records(id),
    change_set_id TEXT REFERENCES change_sets(id),
    issue_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'warning',
    summary TEXT NOT NULL,
    expected_json TEXT NOT NULL DEFAULT '{}',
    actual_json TEXT NOT NULL DEFAULT '{}',
    suggested_fix_label TEXT NOT NULL DEFAULT '',
    suggested_fix_payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS sandbox_entries (
    id TEXT PRIMARY KEY,
    change_set_id TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
    record_id TEXT REFERENCES records(id),
    target_system TEXT NOT NULL DEFAULT 'tally',
    vendor_name TEXT NOT NULL DEFAULT '',
    vendor_gstin TEXT NOT NULL DEFAULT '',
    invoice_no TEXT NOT NULL DEFAULT '',
    invoice_date TEXT NOT NULL DEFAULT '',
    hsn_sac TEXT NOT NULL DEFAULT '',
    taxable_amount REAL NOT NULL DEFAULT 0.0,
    cgst REAL NOT NULL DEFAULT 0.0,
    sgst REAL NOT NULL DEFAULT 0.0,
    igst REAL NOT NULL DEFAULT 0.0,
    total_amount REAL NOT NULL DEFAULT 0.0,
    tax_table_version TEXT NOT NULL DEFAULT '',
    tax_notification TEXT NOT NULL DEFAULT '',
    place_of_supply TEXT NOT NULL DEFAULT '',
    ledger_code TEXT NOT NULL DEFAULT '',
    cost_center TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    hold_reason TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    change_set_id TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    role TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    change_set_id TEXT NOT NULL REFERENCES change_sets(id),
    target_system TEXT NOT NULL DEFAULT 'all',
    pre_state_json TEXT NOT NULL,
    post_state_json TEXT NOT NULL,
    rolled_back INTEGER NOT NULL DEFAULT 0,
    rolled_back_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS live_ledger (
    id TEXT PRIMARY KEY,
    system TEXT NOT NULL,
    voucher_type TEXT NOT NULL DEFAULT 'Purchase',
    party_name TEXT NOT NULL DEFAULT '',
    party_gstin TEXT NOT NULL DEFAULT '',
    invoice_no TEXT NOT NULL DEFAULT '',
    invoice_date TEXT NOT NULL DEFAULT '',
    hsn_sac TEXT NOT NULL DEFAULT '',
    taxable_amount REAL NOT NULL DEFAULT 0.0,
    cgst REAL NOT NULL DEFAULT 0.0,
    sgst REAL NOT NULL DEFAULT 0.0,
    igst REAL NOT NULL DEFAULT 0.0,
    total_amount REAL NOT NULL DEFAULT 0.0,
    tax_table_version TEXT NOT NULL DEFAULT '',
    ledger_code TEXT NOT NULL DEFAULT '',
    cost_center TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    change_set_id TEXT REFERENCES change_sets(id),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    request_text TEXT NOT NULL,
    task_type TEXT NOT NULL DEFAULT 'general',
    status TEXT NOT NULL DEFAULT 'pending',
    step_count INTEGER NOT NULL DEFAULT 0,
    steps_json TEXT NOT NULL DEFAULT '[]',
    output_json TEXT NOT NULL DEFAULT '{}',
    changeset_id TEXT REFERENCES change_sets(id),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT NOT NULL DEFAULT '',
    inputs_json TEXT NOT NULL DEFAULT '{}',
    outputs_json TEXT NOT NULL DEFAULT '{}',
    cited_ids_json TEXT NOT NULL DEFAULT '[]',
    decision TEXT NOT NULL DEFAULT 'allow',
    timestamp TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
    provider TEXT PRIMARY KEY,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL DEFAULT '',
    filter_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_credentials (
    role TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only: DELETE is forbidden');
END;

CREATE INDEX IF NOT EXISTS idx_records_file_id ON records(file_id);
CREATE INDEX IF NOT EXISTS idx_records_file_hash ON records(file_hash);
CREATE INDEX IF NOT EXISTS idx_records_vendor_name ON records(vendor_name);
CREATE INDEX IF NOT EXISTS idx_gst_rates_hsn_sac ON gst_rates(hsn_sac);
CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp ON audit_events(timestamp);
CREATE INDEX IF NOT EXISTS idx_records_status ON records(status);
CREATE INDEX IF NOT EXISTS idx_sandbox_entries_change_set ON sandbox_entries(change_set_id);
CREATE INDEX IF NOT EXISTS idx_gstr2b_match_status ON gstr2b_entries(match_status);
CREATE INDEX IF NOT EXISTS idx_live_ledger_system ON live_ledger(system);
`;

export class FinopsDb {
  public readonly conn: DatabaseSync;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA recursive_triggers = ON;
    `);
    this.conn.exec(SCHEMA_SQL);
  }

  healthCheck(): boolean {
    const row = this.conn.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  transaction<T>(fn: () => T): T {
    this.conn.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.conn.exec("COMMIT");
      return result;
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  logAudit(params: {
    actor: string;
    actorRole: string;
    action: string;
    targetId?: string;
    inputs?: unknown;
    outputs?: unknown;
    citedIds?: string[];
    decision?: string;
  }): string {
    const id = `evt-${crypto.randomUUID()}`;
    const timestamp = new Date().toISOString();
    this.conn
      .prepare(
        `INSERT INTO audit_events
         (id, actor, actor_role, action, target_id, inputs_json, outputs_json, cited_ids_json, decision, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.actor,
        params.actorRole,
        params.action,
        params.targetId || "",
        JSON.stringify(params.inputs ?? {}),
        JSON.stringify(params.outputs ?? {}),
        JSON.stringify(params.citedIds ?? []),
        params.decision || "allow",
        timestamp
      );
    return id;
  }

  seedGstRates(dataDir: string): number {
    const candidates = [
      path.join(dataDir, "gst_rates_v1.json"),
      path.resolve("./data/gst_rates_v1.json"),
    ];
    let raw = "";
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        raw = fs.readFileSync(p, "utf8");
        if (raw.trim()) break;
      }
    }
    if (!raw.trim()) {
      throw new Error("Unable to locate data/gst_rates_v1.json");
    }
    const schedule = JSON.parse(raw) as GstScheduleFile;
    return this.upsertTaxSchedule(schedule, false);
  }

  upsertTaxSchedule(schedule: GstScheduleFile, forceActivate: boolean): number {
    const version = String(schedule.version || "").trim();
    if (!version) {
      throw new Error("GST schedule version cannot be empty");
    }
    const rules = schedule.rules || schedule.rates || [];
    if (!Array.isArray(rules) || rules.length === 0) {
      throw new Error("GST schedule must include at least one HSN/SAC rate rule");
    }
    const effectiveDate = String(schedule.effective_date || new Date().toISOString().slice(0, 10));
    const sourceNotification = String(
      schedule.source_notification || schedule.notification_ref || ""
    );
    const now = new Date().toISOString();

    return this.transaction(() => {
      const existing = this.conn
        .prepare("SELECT id FROM tax_tables WHERE version = ?")
        .get(version) as { id: string } | undefined;

      const activeRow = this.conn
        .prepare("SELECT COUNT(*) AS cnt FROM tax_tables WHERE active = 1")
        .get() as { cnt: number };

      const shouldActivate = forceActivate || activeRow.cnt === 0;
      if (shouldActivate) {
        this.conn.prepare("UPDATE tax_tables SET active = 0").run();
      }

      let tableId: string;
      if (existing) {
        tableId = existing.id;
        this.conn
          .prepare(
            `UPDATE tax_tables
             SET effective_date = ?, source_notification = ?, active = CASE WHEN ? = 1 THEN 1 ELSE active END
             WHERE id = ?`
          )
          .run(effectiveDate, sourceNotification, shouldActivate ? 1 : 0, tableId);
      } else {
        tableId = `tax-table-${version}`;
        this.conn
          .prepare(
            `INSERT INTO tax_tables (id, version, effective_date, source_notification, active, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(tableId, version, effectiveDate, sourceNotification, shouldActivate ? 1 : 0, now);
      }

      let inserted = 0;
      const upsertRate = this.conn.prepare(
        `INSERT INTO gst_rates (id, tax_table_id, version, hsn_sac, description, rate_pct, effective_date, notification_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tax_table_id, hsn_sac) DO UPDATE SET
           description = excluded.description,
           rate_pct = excluded.rate_pct,
           effective_date = excluded.effective_date,
           notification_ref = excluded.notification_ref`
      );

      for (const r of rules) {
        const hsn = String(r.hsn_sac || "").trim();
        if (!hsn) continue;
        const ratePct = Number(r.rate_pct ?? r.gst_rate ?? 0);
        const eff = String(r.effective_date || effectiveDate).trim() || effectiveDate;
        const notif = String(r.notification_ref || sourceNotification).trim() || sourceNotification;
        const desc = String(r.description || "");
        const rateId = `gst-${version}-${hsn}`;
        const res = upsertRate.run(rateId, tableId, version, hsn, desc, ratePct, eff, notif);
        inserted += Number(res.changes || 0);
      }

      return inserted;
    });
  }
}
