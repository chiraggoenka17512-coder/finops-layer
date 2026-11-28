import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import chokidar from "chokidar";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { WebSocket, WebSocketServer } from "ws";
import { executeAgentTask, getTaskById, listTasks } from "./server/agent.ts";
import {
  authenticateUser,
  buildSessionCookie,
  createAuthMiddleware,
  extractTokenFromRequest,
  hashPasswordScrypt,
  isAuthConfigured,
  requireLead,
  signSessionToken,
  verifySessionToken,
  type AuthUser,
} from "./server/auth.ts";
import {
  applyIssueFix,
  getStatutoryDeadlines,
  runComplianceReconcile,
} from "./server/compliance.ts";
import { loadConfig } from "./server/config.ts";
import { FinopsDb, type GstScheduleFile } from "./server/db.ts";
import {
  getGmailStatus,
  ingestFileBuffer,
  ingestWhatsAppWebhook,
  isSupportedFilename,
  scanWatchDirs,
  simulateDemoIntake,
  verifyWhatsAppSignature,
} from "./server/ingest.ts";
import { MANIFEST_ACTIONS } from "./server/manifest.ts";
import { learnRules, listRuleRuns, listRules, reviewRule } from "./server/rules.ts";
import { seedSampleCompany } from "./server/sampleData.ts";
import {
  approveChangeSet,
  commentChangeSet,
  getChangeSetById,
  getChangeSetTallyXml,
  getChangeSetWorkbookBuffer,
  getLiveLedger,
  getLiveTallyXml,
  listChangeSets,
  listSnapshots,
  rejectChangeSet,
  rollbackSnapshot,
} from "./server/sandbox.ts";
import { listTaxTables, lookupTaxRate } from "./server/tax.ts";
import { getMorningBriefing, handleVoiceWsMessage } from "./server/voice.ts";

const config = loadConfig();
fs.mkdirSync(config.dataDir, { recursive: true });
for (const dir of config.watchDirs) {
  fs.mkdirSync(dir, { recursive: true });
}

const dbPath = path.join(config.dataDir, "finops.db");
const db = new FinopsDb(dbPath);
db.seedGstRates(config.dataDir);

const app = express();
app.disable("x-powered-by");

// Capture rawBody for WhatsApp HMAC signature verification
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: false }));

// Per-IP brute-force rate limiter tracking failed auth attempts
const authFailures = new Map<string, { count: number; resetAt: number }>();
function authRateLimit(req: Request, res: Response, next: NextFunction) {
  const ip = req.ip || req.socket.remoteAddress || "local";
  const now = Date.now();
  const entry = authFailures.get(ip);
  if (entry && entry.resetAt > now && entry.count >= 25) {
    res.status(429).json({ error: "Too many failed authentication attempts, please retry shortly" });
    return;
  }
  res.on("finish", () => {
    if (res.statusCode === 401 || res.statusCode === 400) {
      const cur = authFailures.get(ip);
      if (!cur || cur.resetAt <= Date.now()) {
        authFailures.set(ip, { count: 1, resetAt: Date.now() + 60_000 });
      } else {
        cur.count++;
      }
    }
  });
  next();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const requireAuth = createAuthMiddleware(config);

// WebSocket hub for real-time /ws/events broadcasts
const eventClients = new Set<WebSocket>();
function broadcastEvent(payload: Record<string, unknown>) {
  const serialized = JSON.stringify({ ...payload, timestamp: new Date().toISOString() });
  for (const ws of eventClients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

function getHttpStatus(err: unknown): number {
  if (err && typeof err === "object" && "statusCode" in err) {
    const code = Number((err as { statusCode?: unknown }).statusCode);
    if (code >= 400 && code < 600) return code;
  }
  return 500;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ============================================================================
// Public Health & Auth Routes
// ============================================================================

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    status: "ok",
    db: db.healthCheck() ? "ok" : "error",
    watcher_dirs: config.watchDirs,
    llm_provider: config.llmProvider,
    voice_provider: config.voiceProvider,
  });
});

app.get("/api/auth/status", (_req, res) => {
  res.json({
    configured: isAuthConfigured(config, db),
    needs_setup: !isAuthConfigured(config, db),
    lead_user: config.leadUser,
    operator_user: config.operatorUser,
  });
});

app.post("/api/auth/setup", authRateLimit, (req, res) => {
  if (isAuthConfigured(config, db)) {
    res.status(409).json({ error: "Workspace credentials are already configured" });
    return;
  }
  const leadUsername = String(req.body?.lead_username || config.leadUser).trim();
  const leadPassword = String(req.body?.lead_password || "");
  const opUsername = String(req.body?.operator_username || config.operatorUser).trim();
  const opPassword = String(req.body?.operator_password || "");

  if (!leadUsername || leadPassword.length < 8) {
    res.status(400).json({ error: "Lead password must be at least 8 characters" });
    return;
  }
  if (opPassword && opPassword.length < 8) {
    res.status(400).json({ error: "Operator password must be at least 8 characters if provided" });
    return;
  }
  if (opPassword && opUsername.toLowerCase() === leadUsername.toLowerCase()) {
    res.status(400).json({ error: "Lead and Operator usernames must differ" });
    return;
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    const leadHash = hashPasswordScrypt(leadPassword);
    db.conn
      .prepare(
        `INSERT INTO app_credentials (role, username, password_hash, salt, created_at)
         VALUES ('finance_lead', ?, ?, ?, ?)`
      )
      .run(leadUsername, leadHash.hash, leadHash.salt, now);

    if (opPassword && opUsername) {
      const opHash = hashPasswordScrypt(opPassword);
      db.conn
        .prepare(
          `INSERT INTO app_credentials (role, username, password_hash, salt, created_at)
           VALUES ('finance_operator', ?, ?, ?, ?)`
        )
        .run(opUsername, opHash.hash, opHash.salt, now);
    }

    db.logAudit({
      actor: leadUsername,
      actorRole: "finance_lead",
      action: "auth_initial_setup",
      outputs: { configured: true },
      decision: "allow",
    });
  });

  const token = signSessionToken(config.sessionSecret, leadUsername, "finance_lead");
  res.setHeader("Set-Cookie", buildSessionCookie(req, token));
  res.status(201).json({
    ok: true,
    username: leadUsername,
    role: "finance_lead",
    approval_threshold: config.approvalAmountThreshold,
    token,
  });
});

app.post("/api/auth/login", authRateLimit, (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const user = authenticateUser(config, db, username, password);
  if (!user) {
    res.status(401).json({ error: "Invalid username or password" });
    return;
  }

  const token = signSessionToken(config.sessionSecret, user.username, user.role);
  res.setHeader("Set-Cookie", buildSessionCookie(req, token));
  db.logAudit({
    actor: user.username,
    actorRole: user.role,
    action: "auth_login",
    decision: "allow",
  });

  res.json({
    ok: true,
    username: user.username,
    role: user.role,
    approval_threshold: config.approvalAmountThreshold,
    token,
  });
});

app.post("/api/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", buildSessionCookie(req, "", 0));
  res.json({ ok: true });
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({
    username: req.user!.username,
    role: req.user!.role,
    approval_threshold: config.approvalAmountThreshold,
  });
});

// ============================================================================
// WhatsApp Webhook (Public Meta verification + HMAC-verified intake)
// ============================================================================

app.get("/api/intake/whatsapp/webhook", (req, res) => {
  const mode = String(req.query["hub.mode"] || "");
  const token = String(req.query["hub.verify_token"] || "");
  const challenge = String(req.query["hub.challenge"] || "");

  if (mode === "subscribe" && token && token === config.whatsappVerifyToken) {
    res.status(200).type("text/plain").send(challenge);
    return;
  }
  res.status(403).json({ error: "WhatsApp webhook verification failed" });
});

app.post("/api/intake/whatsapp/webhook", (req, res) => {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const sig = req.headers["x-hub-signature-256"] as string | undefined;

  if (config.whatsappAppSecret && !verifyWhatsAppSignature(rawBody, sig, config.whatsappAppSecret)) {
    res.status(403).json({ error: "Invalid X-Hub-Signature-256" });
    return;
  }

  const result = ingestWhatsAppWebhook(db, req.body || {}, (evt) => broadcastEvent(evt));
  res.json({ ok: true, ...result });
});

// ============================================================================
// Demo Seeding & File Watcher / Intake Routes
// ============================================================================

app.post("/api/demo/seed", requireAuth, (req, res) => {
  try {
    const summary = seedSampleCompany(db, config.watchDirs[0]);
    db.logAudit({
      actor: req.user!.username,
      actorRole: req.user!.role,
      action: "demo_seed",
      outputs: summary,
      decision: "allow",
    });
    res.json({ ok: true, ...summary });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.get("/api/watcher/files", requireAuth, (_req, res) => {
  const files = db.conn
    .prepare("SELECT * FROM ingested_files ORDER BY ingested_at DESC, rowid DESC")
    .all();
  res.json({ files, watch_dirs: config.watchDirs });
});

app.post("/api/watcher/rescan", requireAuth, (_req, res) => {
  const result = scanWatchDirs(db, config.watchDirs, (evt) => broadcastEvent(evt));
  res.json({ ok: true, ...result });
});

app.post("/api/intake/scan", requireAuth, (_req, res) => {
  const result = scanWatchDirs(db, config.watchDirs, (evt) => broadcastEvent(evt));
  res.json({ ok: true, ...result });
});

app.post("/api/intake/upload", requireAuth, upload.single("file"), (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "Missing multipart file field 'file'" });
      return;
    }
    const result = ingestFileBuffer(db, {
      filename: req.file.originalname || "upload.csv",
      filePath: `upload://${req.file.originalname || "upload.csv"}`,
      buffer: req.file.buffer,
      source: "upload",
      channel: "upload",
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    if (result.ingested > 0) {
      broadcastEvent({
        type: "intake_synced",
        channel: "upload",
        filename: result.filename,
        ingested: result.ingested,
      });
    }
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/intake/simulate", requireAuth, (req, res) => {
  try {
    const result = simulateDemoIntake(db, {
      start_date: req.body?.start_date ? String(req.body.start_date) : undefined,
      end_date: req.body?.end_date ? String(req.body.end_date) : undefined,
      vendors: Array.isArray(req.body?.vendors) ? req.body.vendors.map(String) : [],
      channel: req.body?.channel ? String(req.body.channel) : "gmail",
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    if (result.ingested > 0) {
      broadcastEvent({
        type: "intake_synced",
        channel: result.channel,
        ingested: result.ingested,
      });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.get("/api/intake/gmail/status", requireAuth, (_req, res) => {
  res.json(getGmailStatus(db, config));
});

app.get("/api/intake/gmail/auth", requireAuth, (_req, res) => {
  if (!config.gmailClientId || !config.gmailClientSecret) {
    res.status(503).json({
      configured: false,
      error: "Gmail OAuth credentials are not configured in environment variables",
    });
    return;
  }
  const params = new URLSearchParams({
    client_id: config.gmailClientId,
    redirect_uri: config.gmailRedirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/gmail.readonly",
    access_type: "offline",
    prompt: "consent",
  });
  res.json({
    configured: true,
    auth_url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
  });
});

app.post("/api/intake/gmail/sync", requireAuth, (req, res) => {
  const filter = {
    start_date: String(req.body?.start_date || ""),
    end_date: String(req.body?.end_date || ""),
    vendors: Array.isArray(req.body?.vendors) ? req.body.vendors.map(String) : [],
    label: String(req.body?.label || "Invoices"),
  };

  if (req.body?.save_schedule) {
    db.conn
      .prepare(
        `INSERT INTO oauth_tokens (provider, access_token, refresh_token, expires_at, filter_json, updated_at)
         VALUES ('gmail', '', '', '', ?, ?)
         ON CONFLICT(provider) DO UPDATE SET filter_json = excluded.filter_json, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(filter), new Date().toISOString());
  }

  const status = getGmailStatus(db, config);
  if (!status.configured || !status.connected) {
    res.status(200).json({
      ok: false,
      configured: status.configured,
      connected: status.connected,
      ingested: 0,
      filter,
      message: "Gmail OAuth is not connected yet; filter schedule saved. Use Demo Intake Simulator or connect Gmail OAuth.",
    });
    return;
  }

  res.json({ ok: true, connected: true, ingested: 0, filter });
});

app.get("/api/records", requireAuth, (req, res) => {
  const channel = req.query.channel ? String(req.query.channel).trim() : "";
  const status = req.query.status ? String(req.query.status).trim() : "";
  const vendor = req.query.vendor ? String(req.query.vendor).trim() : "";

  const clauses: string[] = [];
  const params: string[] = [];
  if (channel) {
    clauses.push("LOWER(channel) = LOWER(?)");
    params.push(channel);
  }
  if (status) {
    clauses.push("LOWER(status) = LOWER(?)");
    params.push(status);
  }
  if (vendor) {
    clauses.push("LOWER(vendor_name) LIKE LOWER(?)");
    params.push(`%${vendor}%`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const records = db.conn
    .prepare(`SELECT * FROM records ${where} ORDER BY ingested_at DESC, rowid DESC LIMIT 500`)
    .all(...params);
  res.json({ records, count: records.length });
});

app.get("/api/format-profiles", requireAuth, (_req, res) => {
  const rows = db.conn
    .prepare("SELECT * FROM format_profiles ORDER BY updated_at DESC, rowid DESC")
    .all() as Array<Record<string, unknown>>;

  const profiles = rows.map((r) => {
    let columns: string[] = [];
    try {
      columns = JSON.parse(String(r.columns_json || "[]"));
    } catch {
      columns = [];
    }
    return { ...r, columns };
  });
  res.json({ profiles });
});

// ============================================================================
// Versioned GST Tax Table & Lookup Routes
// ============================================================================

app.get("/api/tax-tables", requireAuth, (_req, res) => {
  const tables = listTaxTables(db);
  res.json({ tax_tables: tables });
});

app.post("/api/tax-tables", requireAuth, requireLead, (req, res) => {
  try {
    const schedule = req.body as GstScheduleFile;
    const inserted = db.upsertTaxSchedule(schedule, true);
    db.logAudit({
      actor: req.user!.username,
      actorRole: req.user!.role,
      action: "tax_table_activate",
      targetId: String(schedule.version || ""),
      inputs: { version: schedule.version, effective_date: schedule.effective_date },
      outputs: { rates_upserted: inserted },
      decision: "allow",
    });
    res.status(201).json({
      ok: true,
      version: schedule.version,
      rates_upserted: inserted,
      tax_tables: listTaxTables(db),
    });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

app.post("/api/tax/lookup", requireAuth, (req, res) => {
  const hsnSac = String(req.body?.hsn_sac || "").trim();
  const amount = Number(req.body?.amount ?? 0);
  const supplierGstin = req.body?.supplier_gstin ? String(req.body.supplier_gstin).trim() : undefined;
  const placeOfSupply = req.body?.place_of_supply ? String(req.body.place_of_supply).trim() : undefined;

  const result = lookupTaxRate(db, {
    hsn_sac: hsnSac,
    amount: Number.isFinite(amount) ? amount : 0,
    supplier_gstin: supplierGstin,
    place_of_supply: placeOfSupply,
    companyStateCode: config.companyStateCode,
  });
  res.json(result);
});

// ============================================================================
// GSTR-2B Compliance, Statutory Deadlines & Issues Engine
// ============================================================================

app.get("/api/compliance/deadlines", requireAuth, (_req, res) => {
  res.json({ deadlines: getStatutoryDeadlines() });
});

app.get("/api/compliance/gstr2b", requireAuth, (_req, res) => {
  const entries = db.conn
    .prepare("SELECT * FROM gstr2b_entries ORDER BY invoice_date DESC, rowid DESC LIMIT 500")
    .all();
  res.json({ entries, count: entries.length });
});

app.post("/api/compliance/gstr2b", requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    const defaultPeriod = String(body.period || new Date().toISOString().slice(0, 7));
    const entries = Array.isArray(body)
      ? body
      : Array.isArray(body.entries)
        ? body.entries
        : Array.isArray(body.b2b)
          ? body.b2b
          : [];

    if (entries.length === 0) {
      res.status(400).json({ error: "GSTR-2B payload must include a non-empty entries array" });
      return;
    }

    const now = new Date().toISOString();
    let imported = 0;

    db.transaction(() => {
      const ins = db.conn.prepare(
        `INSERT INTO gstr2b_entries
         (id, period, supplier_gstin, supplier_name, invoice_no, invoice_date,
          taxable_amount, cgst, sgst, igst, total_amount, matched_record_id, match_status, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unmatched', ?)`
      );
      for (const e of entries as Array<Record<string, unknown>>) {
        const id = `g2b-${crypto.randomUUID()}`;
        const period = String(e.period || defaultPeriod);
        const gstin = String(e.supplier_gstin || e.gstin || "").toUpperCase();
        const name = String(e.supplier_name || e.vendor_name || "");
        const invNo = String(e.invoice_no || e.inum || "");
        const invDate = String(e.invoice_date || e.idt || `${period}-10`);
        const taxable = Number(e.taxable_amount ?? e.txval ?? 0);
        const cgst = Number(e.cgst ?? e.camt ?? 0);
        const sgst = Number(e.sgst ?? e.samt ?? 0);
        const igst = Number(e.igst ?? e.iamt ?? 0);
        const total = Number(e.total_amount ?? e.val ?? taxable + cgst + sgst + igst);
        ins.run(id, period, gstin, name, invNo, invDate, taxable, cgst, sgst, igst, total, now);
        imported++;
      }

      db.logAudit({
        actor: req.user!.username,
        actorRole: req.user!.role,
        action: "gstr2b_import",
        inputs: { period: defaultPeriod, count: imported },
        outputs: { imported },
        decision: "allow",
      });
    });

    res.status(201).json({ ok: true, imported, period: defaultPeriod });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/compliance/reconcile", requireAuth, (req, res) => {
  try {
    const result = runComplianceReconcile(
      db,
      config.companyStateCode,
      req.user!.username,
      req.user!.role
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.get("/api/issues", requireAuth, (req, res) => {
  const status = req.query.status ? String(req.query.status).trim() : "";
  const rows = status
    ? (db.conn
        .prepare("SELECT * FROM issues WHERE LOWER(status) = LOWER(?) ORDER BY created_at DESC, rowid DESC")
        .all(status) as Array<Record<string, unknown>>)
    : (db.conn
        .prepare("SELECT * FROM issues ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, rowid DESC")
        .all() as Array<Record<string, unknown>>);

  const issues = rows.map((r) => {
    const parse = (s: unknown) => {
      try {
        return JSON.parse(String(s || "{}"));
      } catch {
        return {};
      }
    };
    return {
      ...r,
      expected: parse(r.expected_json),
      actual: parse(r.actual_json),
      suggested_fix_payload: parse(r.suggested_fix_payload_json),
    };
  });
  res.json({ issues, count: issues.length });
});

app.post("/api/issues/:id/fix", requireAuth, (req, res) => {
  try {
    const updated = applyIssueFix(db, {
      issueId: String(req.params.id),
      overrideParams: (req.body?.override_params || req.body?.override || {}) as Record<string, unknown>,
      companyStateCode: config.companyStateCode,
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    res.json({ ok: true, issue: updated });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

// ============================================================================
// Rule Learning & Rulebook Review Routes
// ============================================================================

app.get("/api/rules", requireAuth, (_req, res) => {
  res.json({
    rules: listRules(db),
    runs: listRuleRuns(db),
  });
});

app.post("/api/rules/learn", requireAuth, (req, res) => {
  try {
    const result = learnRules(db, req.user!.username, req.user!.role);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/rules/:id/review", requireAuth, requireLead, (req, res) => {
  try {
    const decision = String(req.body?.decision || "").toLowerCase();
    if (decision !== "approve" && decision !== "edit" && decision !== "reject") {
      res.status(400).json({ error: "decision must be 'approve', 'edit', or 'reject'" });
      return;
    }
    const updated = reviewRule(db, {
      ruleId: String(req.params.id),
      decision,
      ledger_code: req.body?.ledger_code ? String(req.body.ledger_code) : undefined,
      cost_center: req.body?.cost_center !== undefined ? String(req.body.cost_center) : undefined,
      hsn_sac: req.body?.hsn_sac !== undefined ? String(req.body.hsn_sac) : undefined,
      comment: req.body?.comment ? String(req.body.comment) : undefined,
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    res.json({ ok: true, rule: updated });
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

// ============================================================================
// Immutable Manifest & Agent Task Harness Routes
// ============================================================================

app.get("/api/manifest", requireAuth, (_req, res) => {
  res.json({ actions: MANIFEST_ACTIONS });
});

app.all("/api/manifest", requireAuth, (_req, res) => {
  res.status(405).json({ error: "Manifest is immutable and read-only via API" });
});

app.get("/api/tasks", requireAuth, (_req, res) => {
  res.json({ tasks: listTasks(db) });
});

app.get("/api/tasks/:id", requireAuth, (req, res) => {
  const id = String(req.params.id);
  const task = getTaskById(db, id);
  if (!task) {
    res.status(404).json({ error: `Task ${id} not found` });
    return;
  }
  res.json(task);
});

app.post("/api/tasks", requireAuth, (req, res) => {
  try {
    const requestText = String(req.body?.request || req.body?.prompt || req.body?.text || "").trim();
    if (!requestText) {
      res.status(400).json({ error: "Task request text is required" });
      return;
    }
    const task = executeAgentTask(db, config, req.user!, requestText);
    if (task.changeset_id) {
      broadcastEvent({
        type: "changeset_created",
        task_id: task.id,
        changeset_id: task.changeset_id,
      });
    }
    res.status(201).json(task);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

// ============================================================================
// Sandbox ChangeSets, Smart Batch Approval, Live Adapters & Rollback
// ============================================================================

app.get("/api/changesets", requireAuth, (_req, res) => {
  res.json({ changesets: listChangeSets(db) });
});

app.get("/api/changesets/:id", requireAuth, (req, res) => {
  const id = String(req.params.id);
  const cs = getChangeSetById(db, id);
  if (!cs) {
    res.status(404).json({ error: `ChangeSet ${id} not found` });
    return;
  }
  res.json(cs);
});

app.get("/api/changesets/:id/workbook", requireAuth, (req, res) => {
  try {
    const id = String(req.params.id);
    const buf = getChangeSetWorkbookBuffer(db, id);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${id}.xlsx"`);
    res.send(buf);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.get("/api/changesets/:id/tally.xml", requireAuth, (req, res) => {
  try {
    const xml = getChangeSetTallyXml(db, String(req.params.id));
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.send(xml);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/changesets/:id/comment", requireAuth, (req, res) => {
  try {
    const out = commentChangeSet(db, {
      csId: String(req.params.id),
      comment: String(req.body?.comment || req.body?.reason || ""),
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    res.json(out);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/changesets/:id/reject", requireAuth, (req, res) => {
  try {
    const out = rejectChangeSet(db, {
      csId: String(req.params.id),
      comment: String(req.body?.comment || req.body?.reason || ""),
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    res.json(out);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.post("/api/changesets/:id/approve", requireAuth, (req, res) => {
  try {
    const out = approveChangeSet(db, config, {
      csId: String(req.params.id),
      comment: String(req.body?.comment || req.body?.reason || ""),
      acceptControlBreaks: Boolean(req.body?.accept_control_breaks),
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    broadcastEvent({
      type: "changeset_approved",
      changeset_id: out.changeset_id,
      snapshot_id: out.snapshot_id,
    });
    res.json(out);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

app.get("/api/live/tally", requireAuth, (_req, res) => {
  const entries = getLiveLedger(db, "tally");
  res.json({ entries, count: entries.length });
});

app.get("/api/live/anaplan", requireAuth, (_req, res) => {
  const entries = getLiveLedger(db, "anaplan");
  res.json({ entries, count: entries.length });
});

app.get("/api/live/tally.xml", requireAuth, (_req, res) => {
  const xml = getLiveTallyXml(db);
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.send(xml);
});

app.get("/api/snapshots", requireAuth, (_req, res) => {
  res.json({ snapshots: listSnapshots(db) });
});

app.post("/api/snapshots/:id/rollback", requireAuth, requireLead, (req, res) => {
  try {
    const out = rollbackSnapshot(db, {
      snapshotId: String(req.params.id),
      reason: String(req.body?.reason || req.body?.comment || ""),
      actor: req.user!.username,
      actorRole: req.user!.role,
    });
    broadcastEvent({ type: "snapshot_rolled_back", snapshot_id: out.snapshot_id });
    res.json(out);
  } catch (err) {
    res.status(getHttpStatus(err)).json({ error: errMsg(err) });
  }
});

// ============================================================================
// Immutable Audit Trail & Morning Briefing
// ============================================================================

app.get("/api/audit", requireAuth, (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
  const rows = db.conn
    .prepare("SELECT * FROM audit_events ORDER BY timestamp DESC, rowid DESC LIMIT ?")
    .all(limit) as Array<Record<string, unknown>>;

  const events = rows.map((r) => {
    const parse = <T,>(raw: unknown, fb: T): T => {
      try {
        return JSON.parse(String(raw || ""));
      } catch {
        return fb;
      }
    };
    return {
      ...r,
      inputs: parse(r.inputs_json, {}),
      outputs: parse(r.outputs_json, {}),
      cited_ids: parse(r.cited_ids_json, []),
    };
  });
  res.json({ events, count: events.length });
});

app.all("/api/audit", requireAuth, (_req, res) => {
  res.status(405).json({ error: "audit_events is immutable and append-only" });
});

app.all("/api/audit/:id", requireAuth, (_req, res) => {
  res.status(405).json({ error: "audit_events is immutable and append-only" });
});

app.get("/api/voice/briefing", requireAuth, (_req, res) => {
  res.json(getMorningBriefing(db));
});

// ============================================================================
// Frontend Static Serving / Vite Dev Fallback
// ============================================================================

async function setupFrontend() {
  const distIndex = path.join(config.frontendDist, "index.html");
  if (fs.existsSync(distIndex)) {
    app.use(express.static(config.frontendDist, { index: false }));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api/") || req.path.startsWith("/ws/")) {
        next();
        return;
      }
      res.sendFile(distIndex);
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }
}

// ============================================================================
// Live Filesystem Watcher (WATCH_DIRS)
// ============================================================================

function startWatchers() {
  // Initial startup scan
  scanWatchDirs(db, config.watchDirs, (evt) => broadcastEvent(evt));

  const watcher = chokidar.watch(config.watchDirs, {
    ignoreInitial: true,
    depth: 1,
    awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 },
  });

  const handleFileEvent = (filePath: string) => {
    const base = path.basename(filePath);
    if (!isSupportedFilename(base)) return;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0) return;
      const buf = fs.readFileSync(filePath);
      const res = ingestFileBuffer(db, {
        filename: base,
        filePath: path.resolve(filePath),
        buffer: buf,
        source: "watch_dir",
        channel: "watch_dir",
        actor: "watcher",
        actorRole: "system",
      });
      if (res.ingested > 0) {
        broadcastEvent({
          type: "file_detected",
          filename: base,
          file_id: res.file_id,
          ingested: res.ingested,
        });
      }
    } catch {
      // Ignore partial or corrupt watcher files cleanly
    }
  };

  watcher.on("add", handleFileEvent);
  watcher.on("change", handleFileEvent);
}

// ============================================================================
// HTTP + Authenticated WebSocket Server Boot
// ============================================================================

async function main() {
  await setupFrontend();

  const server = http.createServer(app);
  const wssEvents = new WebSocketServer({ noServer: true });
  const wssVoice = new WebSocketServer({ noServer: true });

  wssEvents.on("connection", (ws) => {
    eventClients.add(ws);
    ws.send(JSON.stringify({ type: "connected", channel: "events", timestamp: new Date().toISOString() }));
    ws.on("close", () => eventClients.delete(ws));
    ws.on("error", () => eventClients.delete(ws));
  });

  wssVoice.on("connection", (ws: WebSocket, _req: http.IncomingMessage, user: AuthUser) => {
    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      const reply = handleVoiceWsMessage(db, config, user, data.toString("utf8"));
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(reply));
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (pathname !== "/ws/events" && pathname !== "/ws/voice") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractTokenFromRequest(req);
    const claims = token ? verifySessionToken(config.sessionSecret, token) : null;
    if (!claims) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const user: AuthUser = { username: claims.username, role: claims.role };

    if (pathname === "/ws/events") {
      wssEvents.handleUpgrade(req, socket, head, (ws) => {
        wssEvents.emit("connection", ws, req, user);
      });
    } else {
      wssVoice.handleUpgrade(req, socket, head, (ws) => {
        wssVoice.emit("connection", ws, req, user);
      });
    }
  });

  startWatchers();

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`FinOps Layer listening on http://0.0.0.0:${config.port}`);
  });
}

main().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
