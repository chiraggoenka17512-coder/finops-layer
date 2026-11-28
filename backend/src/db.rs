use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::Path;
use std::sync::{Arc, Mutex};

const DEFAULT_GST_RATES_V1_JSON: &str = include_str!("../../data/gst_rates_v1.json");

#[derive(Debug)]
pub enum DbError {
    Sqlite(rusqlite::Error),
    Json(serde_json::Error),
    Io(std::io::Error),
    Join(tokio::task::JoinError),
    LockPoisoned,
    Seed(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DbError::Sqlite(e) => write!(f, "sqlite error: {e}"),
            DbError::Json(e) => write!(f, "json error: {e}"),
            DbError::Io(e) => write!(f, "io error: {e}"),
            DbError::Join(e) => write!(f, "task join error: {e}"),
            DbError::LockPoisoned => write!(f, "database mutex poisoned"),
            DbError::Seed(msg) => write!(f, "seed error: {msg}"),
        }
    }
}

impl std::error::Error for DbError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            DbError::Sqlite(e) => Some(e),
            DbError::Json(e) => Some(e),
            DbError::Io(e) => Some(e),
            DbError::Join(e) => Some(e),
            DbError::LockPoisoned | DbError::Seed(_) => None,
        }
    }
}

impl From<rusqlite::Error> for DbError {
    fn from(err: rusqlite::Error) -> Self {
        DbError::Sqlite(err)
    }
}

impl From<serde_json::Error> for DbError {
    fn from(err: serde_json::Error) -> Self {
        DbError::Json(err)
    }
}

impl From<std::io::Error> for DbError {
    fn from(err: std::io::Error) -> Self {
        DbError::Io(err)
    }
}

impl From<tokio::task::JoinError> for DbError {
    fn from(err: tokio::task::JoinError) -> Self {
        DbError::Join(err)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GstScheduleFile {
    pub version: String,
    pub effective_date: String,
    #[serde(alias = "notification_ref", default)]
    pub source_notification: String,
    #[serde(alias = "rates")]
    pub rules: Vec<GstScheduleRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GstScheduleRule {
    pub hsn_sac: String,
    #[serde(default)]
    pub description: String,
    #[serde(alias = "gst_rate")]
    pub rate_pct: f64,
    #[serde(default)]
    pub effective_date: String,
    #[serde(default)]
    pub notification_ref: String,
}

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, DbError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let mut conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;
             PRAGMA recursive_triggers = ON;",
        )?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_in_memory() -> Result<Self, DbError> {
        let mut conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA recursive_triggers = ON;",
        )?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn with_conn_sync<F, T>(&self, f: F) -> Result<T, DbError>
    where
        F: FnOnce(&Connection) -> Result<T, DbError>,
    {
        let guard = self.conn.lock().map_err(|_| DbError::LockPoisoned)?;
        f(&guard)
    }

    pub fn exec_sync<F, T>(&self, f: F) -> Result<T, DbError>
    where
        F: FnOnce(&mut Connection) -> Result<T, DbError>,
    {
        let mut guard = self.conn.lock().map_err(|_| DbError::LockPoisoned)?;
        f(&mut guard)
    }

    pub async fn with_conn<F, T>(&self, f: F) -> Result<T, DbError>
    where
        F: FnOnce(&Connection) -> Result<T, DbError> + Send + 'static,
        T: Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            f(&guard)
        })
        .await?
    }

    pub async fn exec<F, T>(&self, f: F) -> Result<T, DbError>
    where
        F: FnOnce(&mut Connection) -> Result<T, DbError> + Send + 'static,
        T: Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            f(&mut guard)
        })
        .await?
    }

    pub async fn health_check(&self) -> Result<(), DbError> {
        self.with_conn(|conn| {
            let one: i64 = conn.query_row("SELECT 1", [], |row| row.get(0))?;
            if one == 1 {
                Ok(())
            } else {
                Err(DbError::Seed("unexpected health check result".into()))
            }
        })
        .await
    }

    pub fn seed_gst_rates(&self, data_dir: &Path) -> Result<usize, DbError> {
        self.exec_sync(|conn| seed_gst_rates_sync(conn, data_dir))
    }

    pub async fn seed_gst_rates_async(&self, data_dir: &Path) -> Result<usize, DbError> {
        let dir = data_dir.to_path_buf();
        self.exec(move |conn| seed_gst_rates_sync(conn, &dir)).await
    }
}

pub fn migrate(conn: &mut Connection) -> Result<(), DbError> {
    let tx = conn.transaction()?;
    tx.execute_batch(SCHEMA_SQL)?;
    tx.commit()?;
    Ok(())
}

fn load_gst_schedule_json(data_dir: &Path) -> String {
    let candidates = [
        data_dir.join("gst_rates_v1.json"),
        Path::new("data/gst_rates_v1.json").to_path_buf(),
        Path::new("../data/gst_rates_v1.json").to_path_buf(),
    ];
    for path in candidates {
        if let Ok(contents) = std::fs::read_to_string(&path) {
            if !contents.trim().is_empty() {
                return contents;
            }
        }
    }
    DEFAULT_GST_RATES_V1_JSON.to_string()
}

pub fn seed_gst_rates_from_str(conn: &mut Connection, json_str: &str) -> Result<usize, DbError> {
    let schedule: GstScheduleFile = serde_json::from_str(json_str)?;
    if schedule.version.trim().is_empty() {
        return Err(DbError::Seed("gst schedule version cannot be empty".into()));
    }

    let now = Utc::now().to_rfc3339();
    let tx = conn.transaction()?;

    let active_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM tax_tables WHERE active = 1",
        [],
        |row| row.get(0),
    )?;
    let should_activate = if active_count == 0 { 1 } else { 0 };

    let table_id = format!("tax-table-{}", schedule.version);
    tx.execute(
        "INSERT OR IGNORE INTO tax_tables (id, version, effective_date, source_notification, active, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            table_id,
            schedule.version,
            schedule.effective_date,
            schedule.source_notification,
            should_activate,
            now
        ],
    )?;

    let actual_table_id: String = tx.query_row(
        "SELECT id FROM tax_tables WHERE version = ?1",
        params![schedule.version],
        |row| row.get(0),
    )?;

    let mut inserted = 0usize;
    for rule in &schedule.rules {
        let eff_date = if rule.effective_date.trim().is_empty() {
            schedule.effective_date.as_str()
        } else {
            rule.effective_date.as_str()
        };
        let notif = if rule.notification_ref.trim().is_empty() {
            schedule.source_notification.as_str()
        } else {
            rule.notification_ref.as_str()
        };
        let rate_id = format!("gst-{}-{}", schedule.version, rule.hsn_sac.trim());
        let rows = tx.execute(
            "INSERT OR IGNORE INTO gst_rates (id, tax_table_id, version, hsn_sac, description, rate_pct, effective_date, notification_ref)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                rate_id,
                actual_table_id,
                schedule.version,
                rule.hsn_sac.trim(),
                rule.description,
                rule.rate_pct,
                eff_date,
                notif
            ],
        )?;
        inserted += rows;
    }

    tx.commit()?;
    Ok(inserted)
}

pub fn seed_gst_rates_sync(conn: &mut Connection, data_dir: &Path) -> Result<usize, DbError> {
    let json_str = load_gst_schedule_json(data_dir);
    seed_gst_rates_from_str(conn, &json_str)
}

const SCHEMA_SQL: &str = r#"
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
    status TEXT NOT NULL DEFAULT 'pending_review',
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

PRAGMA user_version = 1;
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use tempfile::tempdir;

    #[test]
    fn migrations_create_all_18_tables_and_are_idempotent() {
        let db = Db::open_in_memory().expect("open in-memory db");
        let expected: BTreeSet<&str> = [
            "ingested_files",
            "records",
            "tax_tables",
            "gst_rates",
            "gstr2b_entries",
            "format_profiles",
            "rules",
            "corrections",
            "rule_runs",
            "change_sets",
            "issues",
            "sandbox_entries",
            "approvals",
            "snapshots",
            "live_ledger",
            "tasks",
            "audit_events",
            "oauth_tokens",
        ]
        .into_iter()
        .collect();

        let tables: BTreeSet<String> = db
            .with_conn_sync(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                )?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows.into_iter().collect())
            })
            .expect("query tables");

        assert_eq!(tables.len(), 18);
        for t in expected {
            assert!(tables.contains(t), "missing table: {t}");
        }

        // Re-run migrate idempotently
        db.exec_sync(|conn| migrate(conn)).expect("second migrate");
        let count_after: i64 = db
            .with_conn_sync(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(count_after, 18);
    }

    #[test]
    fn file_backed_db_sets_wal_fk_and_busy_timeout() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("nested").join("finops.db");
        let db = Db::open(&db_path).expect("open file-backed db");

        db.with_conn_sync(|conn| {
            let mode: String = conn.query_row("PRAGMA journal_mode;", [], |r| r.get(0))?;
            assert_eq!(mode.to_ascii_lowercase(), "wal");

            let fk: i64 = conn.query_row("PRAGMA foreign_keys;", [], |r| r.get(0))?;
            assert_eq!(fk, 1);

            let timeout: i64 = conn.query_row("PRAGMA busy_timeout;", [], |r| r.get(0))?;
            assert_eq!(timeout, 5000);

            let recursive_triggers: i64 =
                conn.query_row("PRAGMA recursive_triggers;", [], |r| r.get(0))?;
            assert_eq!(recursive_triggers, 1);
            Ok(())
        })
        .unwrap();

        let fk_err = db.exec_sync(|conn| {
            conn.execute(
                "INSERT INTO records (id, file_id, ingested_at) VALUES ('r1', 'nonexistent-file', '2026-01-01T00:00:00Z')",
                [],
            )?;
            Ok(())
        });
        assert!(fk_err.is_err(), "foreign key violation must fail");

        db.exec_sync(|conn| {
            conn.execute(
                "INSERT INTO audit_events (id, actor, actor_role, action, target_id, decision, timestamp)
                 VALUES ('evt-file-1', 'agent', 'agent', 'classify_records', 'rec-1', 'allow', '2026-11-28T10:00:00Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let replace_err = db.exec_sync(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO audit_events (id, actor, actor_role, action, target_id, decision, timestamp)
                 VALUES ('evt-file-1', 'attacker', 'attacker', 'tampered', 'rec-1', 'deny', '2026-11-28T12:00:00Z')",
                [],
            )?;
            Ok(())
        });
        assert!(
            replace_err.is_err(),
            "INSERT OR REPLACE on audit_events must be blocked on file-backed DB"
        );
    }

    #[test]
    fn audit_events_is_append_only_via_triggers() {
        let db = Db::open_in_memory().expect("open in-memory db");
        let recursive_triggers: i64 = db
            .with_conn_sync(|conn| {
                Ok(conn.query_row("PRAGMA recursive_triggers;", [], |r| r.get(0))?)
            })
            .unwrap();
        assert_eq!(recursive_triggers, 1);

        db.exec_sync(|conn| {
            conn.execute(
                "INSERT INTO audit_events (id, actor, actor_role, action, target_id, decision, timestamp)
                 VALUES ('evt-1', 'agent', 'agent', 'classify_records', 'rec-1', 'allow', '2026-11-28T10:00:00Z')",
                [],
            )?;
            Ok(())
        })
        .expect("insert audit event");

        let upd = db.exec_sync(|conn| {
            conn.execute(
                "UPDATE audit_events SET decision = 'deny' WHERE id = 'evt-1'",
                [],
            )?;
            Ok(())
        });
        assert!(upd.is_err(), "UPDATE on audit_events must be blocked");

        let del = db.exec_sync(|conn| {
            conn.execute("DELETE FROM audit_events WHERE id = 'evt-1'", [])?;
            Ok(())
        });
        assert!(del.is_err(), "DELETE on audit_events must be blocked");

        let rep = db.exec_sync(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO audit_events (id, actor, actor_role, action, target_id, decision, timestamp)
                 VALUES ('evt-1', 'attacker', 'attacker', 'tampered', 'rec-1', 'deny', '2026-11-28T12:00:00Z')",
                [],
            )?;
            Ok(())
        });
        assert!(
            rep.is_err(),
            "INSERT OR REPLACE on audit_events must be blocked"
        );

        let ignored_rows = db
            .exec_sync(|conn| {
                Ok(conn.execute(
                    "INSERT OR IGNORE INTO audit_events (id, actor, actor_role, action, target_id, decision, timestamp)
                     VALUES ('evt-1', 'other', 'agent', 'noop', 'rec-1', 'deny', '2026-11-28T12:05:00Z')",
                    [],
                )?)
            })
            .expect("INSERT OR IGNORE should not error");
        assert_eq!(ignored_rows, 0);

        let (actor, decision): (String, String) = db
            .with_conn_sync(|conn| {
                Ok(conn.query_row(
                    "SELECT actor, decision FROM audit_events WHERE id = 'evt-1'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!(actor, "agent");
        assert_eq!(decision, "allow");
    }

    #[test]
    fn hot_indexes_exist() {
        let db = Db::open_in_memory().unwrap();
        let indexes: BTreeSet<String> = db
            .with_conn_sync(|conn| {
                let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type='index'")?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows.into_iter().collect())
            })
            .unwrap();

        for idx in [
            "idx_records_file_id",
            "idx_records_file_hash",
            "idx_records_vendor_name",
            "idx_gst_rates_hsn_sac",
            "idx_issues_status",
            "idx_audit_events_timestamp",
        ] {
            assert!(indexes.contains(idx), "missing index {idx}");
        }
    }

    #[test]
    fn gst_rates_v1_json_parses_and_contains_required_codes() {
        let schedule: GstScheduleFile =
            serde_json::from_str(DEFAULT_GST_RATES_V1_JSON).expect("parse gst_rates_v1.json");
        assert_eq!(schedule.version, "v1");
        assert!(schedule.rules.len() >= 24);

        let required = [
            ("998314", 18.0),
            ("998311", 18.0),
            ("998222", 18.0),
            ("998361", 18.0),
            ("997331", 18.0),
            ("996511", 5.0),
            ("847130", 18.0),
            ("847150", 18.0),
            ("482010", 12.0),
            ("851762", 18.0),
            ("996311", 5.0),
            ("998599", 18.0),
        ];
        for (code, expected_rate) in required {
            let found = schedule
                .rules
                .iter()
                .find(|r| r.hsn_sac == code)
                .unwrap_or_else(|| panic!("missing HSN/SAC {code}"));
            assert!(
                (found.rate_pct - expected_rate).abs() < f64::EPSILON,
                "rate mismatch for {code}"
            );
            assert!(!found.notification_ref.trim().is_empty());
        }

        for slab in [0.0_f64, 5.0, 12.0, 18.0, 28.0] {
            assert!(
                schedule
                    .rules
                    .iter()
                    .any(|r| (r.rate_pct - slab).abs() < f64::EPSILON),
                "missing GST slab {slab}%"
            );
        }
    }

    #[test]
    fn seed_gst_rates_is_idempotent_and_respects_newer_active_version() {
        let db = Db::open_in_memory().unwrap();
        let dir = tempdir().unwrap();

        let inserted1 = db.seed_gst_rates(dir.path()).expect("first seed");
        assert!(inserted1 >= 24);

        let inserted2 = db.seed_gst_rates(dir.path()).expect("second seed");
        assert_eq!(inserted2, 0);

        // Simulate adding and activating v2
        db.exec_sync(|conn| {
            conn.execute("UPDATE tax_tables SET active = 0", [])?;
            conn.execute(
                "INSERT INTO tax_tables (id, version, effective_date, source_notification, active, created_at)
                 VALUES ('tax-table-v2', 'v2', '2026-04-01', 'CBIC 01/2026', 1, '2026-04-01T00:00:00Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        // Re-seeding v1 must NOT flip active back from v2 to v1
        let inserted3 = db.seed_gst_rates(dir.path()).expect("third seed");
        assert_eq!(inserted3, 0);

        let active_version: String = db
            .with_conn_sync(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM tax_tables WHERE active = 1",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(active_version, "v2");
    }

    #[tokio::test]
    async fn async_with_conn_and_exec_work_under_tokio() {
        let db = Db::open_in_memory().unwrap();
        db.health_check().await.expect("health check");

        db.exec(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO ingested_files (id, path, filename, source, sha256, file_type, status, record_count, ingested_at)
                 VALUES ('f1', '/tmp/a.csv', 'a.csv', 'upload', 'abc123', 'csv', 'ingested', 1, '2026-11-28T10:00:00Z')",
                [],
            )?;
            tx.execute(
                "INSERT INTO records (id, file_id, vendor_name, invoice_no, total_amount, ingested_at)
                 VALUES ('r1', 'f1', 'CloudScale', 'INV-1', 11800.0, '2026-11-28T10:00:00Z')",
                [],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
        .expect("async tx insert");

        let vendor: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT vendor_name FROM records WHERE id = 'r1'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .expect("async query");
        assert_eq!(vendor, "CloudScale");
    }
}
