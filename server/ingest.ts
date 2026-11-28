import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.ts";
import type { FinopsDb } from "./db.ts";
import {
  type ParsedInvoiceRecord,
  type ParsedSheetProfile,
  parseCsvBuffer,
  parseJsonInvoicesBuffer,
  parseKeyValueInvoiceText,
  parsePdfBuffer,
  parseTallyXmlBuffer,
  parseXlsxFile,
} from "./formats.ts";

export const SUPPORTED_EXTENSIONS = new Set([".csv", ".xlsx", ".txt", ".pdf", ".xml", ".json"]);

export function isSupportedFilename(filename: string): boolean {
  const base = path.basename(filename);
  if (base.startsWith("~$") || base.startsWith(".")) return false;
  const ext = path.extname(base).toLowerCase();
  return SUPPORTED_EXTENSIONS.has(ext);
}

export interface IngestResult {
  ingested: number;
  duplicates_skipped: number;
  file_id?: string;
  filename: string;
  sha256: string;
  records: Array<{ id: string; invoice_no: string; vendor_name: string; total_amount: number }>;
  profile_learned?: boolean;
}

export function ingestFileBuffer(
  db: FinopsDb,
  params: {
    filename: string;
    filePath: string;
    buffer: Buffer;
    source: string;
    channel: string;
    sender?: string;
    actor?: string;
    actorRole?: string;
  }
): IngestResult {
  const base = path.basename(params.filename);
  const ext = path.extname(base).toLowerCase();

  if (base.startsWith("~$") || !SUPPORTED_EXTENSIONS.has(ext)) {
    throw Object.assign(new Error(`Unsupported or ignored file type: ${base}`), { statusCode: 415 });
  }
  if (!params.buffer || params.buffer.length === 0) {
    throw Object.assign(new Error(`Empty file uploaded: ${base}`), { statusCode: 400 });
  }

  const sha256 = crypto.createHash("sha256").update(params.buffer).digest("hex");

  const existingFile = db.conn
    .prepare("SELECT id, filename FROM ingested_files WHERE sha256 = ?")
    .get(sha256) as { id: string; filename: string } | undefined;

  if (existingFile) {
    return {
      ingested: 0,
      duplicates_skipped: 1,
      file_id: existingFile.id,
      filename: base,
      sha256,
      records: [],
      profile_learned: false,
    };
  }

  let parsedRecords: ParsedInvoiceRecord[] = [];
  let learnedProfile: ParsedSheetProfile | undefined;

  try {
    if (ext === ".csv") {
      const out = parseCsvBuffer(params.buffer);
      parsedRecords = out.records;
      learnedProfile = out.profile;
    } else if (ext === ".xlsx") {
      const out = parseXlsxFile(params.buffer);
      parsedRecords = out.records;
      learnedProfile = out.profile;
    } else if (ext === ".txt") {
      parsedRecords = parseKeyValueInvoiceText(params.buffer.toString("utf8"));
    } else if (ext === ".pdf") {
      parsedRecords = parsePdfBuffer(params.buffer);
    } else if (ext === ".xml") {
      parsedRecords = parseTallyXmlBuffer(params.buffer);
      if (parsedRecords.length > 0) {
        learnedProfile = {
          sheetName: "TallyVouchers",
          headers: ["VOUCHERNUMBER", "DATE", "PARTYLEDGERNAME", "PARTYGSTIN", "HSNSACCODE", "AMOUNT"],
          dateFormat: "YYYYMMDD",
        };
      }
    } else if (ext === ".json") {
      parsedRecords = parseJsonInvoicesBuffer(params.buffer);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw Object.assign(new Error(`Failed to parse ${base}: ${msg}`), { statusCode: 422 });
  }

  if (parsedRecords.length === 0) {
    throw Object.assign(new Error(`No valid invoice records found in ${base}`), { statusCode: 422 });
  }

  const fileId = `file-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const insertedRecords: Array<{ id: string; invoice_no: string; vendor_name: string; total_amount: number }> = [];

  db.transaction(() => {
    db.conn
      .prepare(
        `INSERT INTO ingested_files
         (id, path, filename, source, sha256, file_type, status, record_count, ingested_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, 'ingested', ?, ?, ?)`
      )
      .run(
        fileId,
        params.filePath,
        base,
        params.source,
        sha256,
        ext.slice(1),
        parsedRecords.length,
        now,
        JSON.stringify({ channel: params.channel, sheet: learnedProfile?.sheetName || "" })
      );

    if (learnedProfile && learnedProfile.headers.length > 0) {
      const profileId = `fmt-${crypto.randomUUID()}`;
      db.conn
        .prepare(
          `INSERT INTO format_profiles
           (id, profile_name, source_type, sheet_name, columns_json, date_format, currency_format, sample_file_id, confidence, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'INR', ?, 0.94, ?)`
        )
        .run(
          profileId,
          `${base} (${learnedProfile.sheetName})`,
          ext.slice(1),
          learnedProfile.sheetName,
          JSON.stringify(learnedProfile.headers),
          learnedProfile.dateFormat,
          fileId,
          now
        );
    }

    const insertRec = db.conn.prepare(
      `INSERT INTO records
       (id, file_id, source, channel, sender, file_hash, record_type, vendor_name, vendor_gstin,
        invoice_no, invoice_date, hsn_sac, taxable_amount, cgst, sgst, igst, total_amount,
        place_of_supply, ledger_code, cost_center, status, raw_json, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, 'invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const inv of parsedRecords) {
      const recId = `rec-${crypto.randomUUID()}`;
      const status = inv.ledger_code ? "matched" : "raw";
      insertRec.run(
        recId,
        fileId,
        params.source,
        params.channel,
        params.sender || "",
        sha256,
        inv.vendor_name,
        inv.vendor_gstin,
        inv.invoice_no,
        inv.invoice_date,
        inv.hsn_sac,
        inv.taxable_amount,
        inv.cgst,
        inv.sgst,
        inv.igst,
        inv.total_amount,
        inv.place_of_supply,
        inv.ledger_code,
        inv.cost_center,
        status,
        JSON.stringify(inv),
        now
      );
      insertedRecords.push({
        id: recId,
        invoice_no: inv.invoice_no,
        vendor_name: inv.vendor_name,
        total_amount: inv.total_amount,
      });
    }

    db.logAudit({
      actor: params.actor || "watcher",
      actorRole: params.actorRole || "system",
      action: "ingest_file",
      targetId: fileId,
      inputs: { filename: base, source: params.source, channel: params.channel },
      outputs: { ingested: insertedRecords.length, sha256 },
      citedIds: insertedRecords.map((r) => r.id),
      decision: "allow",
    });
  });

  return {
    ingested: insertedRecords.length,
    duplicates_skipped: 0,
    file_id: fileId,
    filename: base,
    sha256,
    records: insertedRecords,
    profile_learned: Boolean(learnedProfile),
  };
}

export function scanWatchDirs(
  db: FinopsDb,
  watchDirs: string[],
  onDetected?: (evt: { type: string; filename: string; file_id?: string; ingested: number }) => void
): { scanned: number; ingested: number; duplicates_skipped: number; files: string[] } {
  let scanned = 0;
  let totalIngested = 0;
  let totalSkipped = 0;
  const files: string[] = [];

  for (const dir of watchDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!isSupportedFilename(entry.name)) continue;
      const fullPath = path.resolve(dir, entry.name);
      // Confinement check
      if (!fullPath.startsWith(path.resolve(dir) + path.sep)) continue;
      scanned++;
      try {
        const buffer = fs.readFileSync(fullPath);
        if (buffer.length === 0) continue;
        const result = ingestFileBuffer(db, {
          filename: entry.name,
          filePath: fullPath,
          buffer,
          source: "watch_dir",
          channel: "watch_dir",
          actor: "watcher",
          actorRole: "system",
        });
        totalIngested += result.ingested;
        totalSkipped += result.duplicates_skipped;
        if (result.ingested > 0) {
          files.push(entry.name);
          onDetected?.({
            type: "file_detected",
            filename: entry.name,
            file_id: result.file_id,
            ingested: result.ingested,
          });
        }
      } catch {
        // Skip unreadable or partial files cleanly
      }
    }
  }

  return { scanned, ingested: totalIngested, duplicates_skipped: totalSkipped, files };
}

export function verifyWhatsAppSignature(rawBody: Buffer, signatureHeader: string | undefined, appSecret: string): boolean {
  if (!appSecret) return true;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function ingestWhatsAppWebhook(
  db: FinopsDb,
  payload: Record<string, unknown>,
  onDetected?: (evt: { type: string; channel: string; ingested: number }) => void
): { ingested: number; duplicates_skipped: number; records: Array<{ id: string; invoice_no: string }> } {
  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  let ingested = 0;
  let duplicates_skipped = 0;
  const created: Array<{ id: string; invoice_no: string }> = [];

  for (const entry of entries) {
    const changes = Array.isArray((entry as { changes?: unknown[] })?.changes)
      ? (entry as { changes: Array<{ value?: Record<string, unknown> }> }).changes
      : [];
    for (const ch of changes) {
      const value = ch.value || {};
      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const msg of messages as Array<Record<string, unknown>>) {
        const msgId = String(msg.id || `wamid-${Date.now()}`);
        const sender = String(msg.from || "whatsapp-sender");
        const bodyText = String((msg.text as { body?: string } | undefined)?.body || "");
        if (!bodyText.trim()) continue;

        const buffer = Buffer.from(`${msgId}\n${bodyText}`, "utf8");
        try {
          const res = ingestFileBuffer(db, {
            filename: `whatsapp_${msgId.replace(/[^a-zA-Z0-9_-]/g, "_")}.txt`,
            filePath: `whatsapp://${sender}/${msgId}`,
            buffer,
            source: "whatsapp",
            channel: "whatsapp",
            sender,
            actor: "whatsapp_webhook",
            actorRole: "system",
          });
          ingested += res.ingested;
          duplicates_skipped += res.duplicates_skipped;
          for (const r of res.records) {
            created.push({ id: r.id, invoice_no: r.invoice_no });
          }
        } catch {
          // Ignore non-invoice chat messages
        }
      }
    }
  }

  if (ingested > 0) {
    onDetected?.({ type: "intake_synced", channel: "whatsapp", ingested });
  }
  return { ingested, duplicates_skipped, records: created };
}

export function simulateDemoIntake(
  db: FinopsDb,
  params: {
    start_date?: string;
    end_date?: string;
    vendors?: string[];
    channel?: string;
    actor: string;
    actorRole: string;
  }
): { ingested: number; duplicates_skipped: number; channel: string; records: Array<{ id: string; invoice_no: string }> } {
  const channel = (params.channel || "gmail").toLowerCase();
  const vendorFilters = (params.vendors || []).map((v) => v.toLowerCase().trim()).filter(Boolean);
  const startDate = params.start_date || "2026-01-01";
  const endDate = params.end_date || "2026-12-31";

  const catalog = [
    {
      vendor_name: "CloudScale India Pvt Ltd",
      vendor_gstin: "27AABCA1234A1ZJ",
      invoice_no: `SIM-CS-2026-11A`,
      invoice_date: "2026-11-10",
      hsn_sac: "998314",
      taxable_amount: 14500,
      cgst: 1305,
      sgst: 1305,
      igst: 0,
      total_amount: 17110,
      ledger_code: "6110-Cloud-Infra",
      cost_center: "CC-ENG",
    },
    {
      vendor_name: "BlueDart Express Logistics",
      vendor_gstin: "29AABCB2345F1ZY",
      invoice_no: `SIM-BL-2026-11B`,
      invoice_date: "2026-11-12",
      hsn_sac: "996511",
      taxable_amount: 8200,
      cgst: 0,
      sgst: 0,
      igst: 410,
      total_amount: 8610,
      ledger_code: "6410-Freight",
      cost_center: "CC-OPS",
    },
    {
      vendor_name: "Mehta & Associates LLP",
      vendor_gstin: "27AABCM5678B1ZH",
      invoice_no: `SIM-MA-2026-11C`,
      invoice_date: "2026-11-14",
      hsn_sac: "998222",
      taxable_amount: 16000,
      cgst: 1440,
      sgst: 1440,
      igst: 0,
      total_amount: 18880,
      ledger_code: "6210-Audit-Fees",
      cost_center: "CC-FIN",
    },
  ];

  const matching = catalog.filter((item) => {
    const inDate = item.invoice_date >= startDate && item.invoice_date <= endDate;
    const inVendor =
      vendorFilters.length === 0 ||
      vendorFilters.some((vf) => item.vendor_name.toLowerCase().includes(vf));
    return inDate && inVendor;
  });

  let ingested = 0;
  let duplicates_skipped = 0;
  const created: Array<{ id: string; invoice_no: string }> = [];

  for (const item of matching) {
    // Deterministic JSON payload per (channel, invoice) so identical re-runs deduplicate via SHA-256
    const deterministicBuf = Buffer.from(JSON.stringify({ channel, invoices: [item] }), "utf8");
    const res = ingestFileBuffer(db, {
      filename: `sim_${channel}_${item.invoice_no}.json`,
      filePath: `simulator://${channel}/${item.invoice_no}.json`,
      buffer: deterministicBuf,
      source: "simulator",
      channel,
      sender: `billing@${item.vendor_name.toLowerCase().replace(/[^a-z0-9]/g, "")}.in`,
      actor: params.actor,
      actorRole: params.actorRole,
    });
    ingested += res.ingested;
    duplicates_skipped += res.duplicates_skipped;
    for (const r of res.records) {
      created.push({ id: r.id, invoice_no: r.invoice_no });
    }
  }

  return { ingested, duplicates_skipped, channel, records: created };
}

export function getGmailStatus(db: FinopsDb, config: AppConfig) {
  const tokenRow = db.conn
    .prepare("SELECT access_token, filter_json, updated_at FROM oauth_tokens WHERE provider = 'gmail'")
    .get() as { access_token: string; filter_json: string; updated_at: string } | undefined;

  let filter: Record<string, unknown> = {};
  if (tokenRow?.filter_json) {
    try {
      filter = JSON.parse(tokenRow.filter_json);
    } catch {
      filter = {};
    }
  }

  return {
    configured: Boolean(config.gmailClientId && config.gmailClientSecret),
    connected: Boolean(tokenRow?.access_token),
    interval_mins: config.gmailSyncIntervalMins,
    sync_interval_mins: config.gmailSyncIntervalMins,
    last_sync_at: tokenRow?.updated_at || null,
    filter,
  };
}
