import assert from "node:assert/strict";
import {
  assertIncludesCi,
  assertStatus,
  isNonEmptyId,
  parseJsonField,
  pick,
  unwrapList,
} from "../lib/assert.mjs";
import { ApiClient } from "../lib/client.mjs";
import { WsClient } from "../lib/ws.mjs";
import {
  GSTIN_KARNATAKA_1,
  GSTIN_KARNATAKA_2,
  GSTIN_MAHARASHTRA_1,
  GSTIN_MAHARASHTRA_2,
  buildGstRatesV2Payload,
  buildGstr2bPayload,
  buildInvoiceCsv,
  buildInvoiceJson,
  buildInvoiceTxt,
  buildMinimalPdf,
  buildTallyPrimeXml,
  buildWhatsAppWebhookBody,
  buildXlsxBuffer,
  makeRunTag,
  signWhatsAppPayload,
} from "../lib/fixtures.mjs";
import {
  assertAuditTrailIntegrity,
  assertGstMath,
  assertLiveLedgerSnapshotParity,
  assertTallyPrimeXmlValid,
  assertValidAgentCitations,
  assertValidXlsx,
} from "../lib/domain_verify.mjs";
import {
  createAuthClients,
  dropWatchFile,
  ensureSeeded,
  fetchLiveState,
  fetchSpaArtifacts,
  getChangesetId,
  getControlBreaks,
  restoreTaxV1,
  runTaskAndWait,
} from "./helpers.mjs";

export function registerTier1Tests(runner) {
  runner.register({
    id: "T1-01",
    tier: 1,
    features: ["F01"],
    name: "Startup Watch-Dir Scan indexes watched files",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      let res = await lead.get("/api/watcher/files");
      assertStatus(res, 200, "GET /api/watcher/files");
      let files = unwrapList(res.json);

      if (files.length === 0) {
        const tag = makeRunTag("T101");
        const csv = buildInvoiceCsv([
          {
            invoice_no: `INV-${tag}`,
            invoice_date: "2026-11-10",
            vendor_name: "Watch Scan Vendor",
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 5000,
            cgst: 450,
            sgst: 450,
            igst: 0,
            total_amount: 5900,
            ledger_code: "5100",
            cost_center: "OPS",
          },
        ]);
        const dropped = await dropWatchFile(config.watchDir, `t1_01_${tag}.csv`, csv);
        try {
          const scanRes = await lead.postJson("/api/intake/scan", {});
          assertStatus(scanRes, [200, 201], "POST /api/intake/scan");
          res = await lead.get("/api/watcher/files");
          assertStatus(res, 200, "GET /api/watcher/files after scan");
          files = unwrapList(res.json);
        } finally {
          await dropped.cleanup();
        }
      }

      assert.ok(files.length >= 1, "Expected at least 1 indexed watched file");
      const first = files[0];
      assert.ok(pick(first, ["filename", "path", "name"]), "Watched file missing filename/path");
      assert.ok(pick(first, ["sha256", "file_hash", "hash"]), "Watched file missing sha256/file_hash");
      const rc = pick(first, ["record_count", "records_count"], 1);
      assert.ok(Number(rc) >= 1, `Expected record_count >= 1, got ${rc}`);
    },
  });

  runner.register({
    id: "T1-02",
    tier: 1,
    features: ["F02"],
    name: "Always-On Filesystem Watcher detects dropped CSV and broadcasts /ws/events",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T102");
      const filename = `t1_02_${tag}.csv`;
      const invNo = `INV-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-11",
          vendor_name: "Live Watcher Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
          ledger_code: "5100",
          cost_center: "TECH",
        },
      ]);

      const ws = new WsClient(config.baseUrl, "/ws/events", lead);
      let dropped = null;
      try {
        await ws.waitForOpen(5000);
        dropped = await dropWatchFile(config.watchDir, filename, csv);

        const evt = await ws.waitForMessage(
          (m) => {
            if (!m.json) return false;
            const kind = String(pick(m.json, ["type", "event", "kind"], "")).toLowerCase();
            return kind.includes("file_detected") || kind.includes("intake_synced") || m.raw.includes(filename);
          },
          8000,
          "Watcher file_detected event"
        );
        assert.ok(evt, "Expected /ws/events notification on file drop");

        const rec = await lead.pollUntil(
          async () => {
            const r = await lead.get("/api/records");
            assertStatus(r, 200, "GET /api/records");
            return unwrapList(r.json).find((x) => pick(x, ["invoice_no"]) === invNo);
          },
          { timeoutMs: 8000, label: `Watched record ${invNo}` }
        );
        assert.equal(pick(rec, ["invoice_no"]), invNo);
      } finally {
        ws.close();
        if (dropped) await dropped.cleanup();
      }
    },
  });

  runner.register({
    id: "T1-03",
    tier: 1,
    features: ["F03"],
    name: "Multi-Format Parser & Manual Upload (.csv, .xlsx, .txt, .pdf, .xml, .json)",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T103");

      const csvInv = {
        invoice_no: `CSV-${tag}`,
        invoice_date: "2026-11-12",
        vendor_name: "Format CSV Vendor",
        vendor_gstin: GSTIN_MAHARASHTRA_1,
        hsn_sac: "998314",
        taxable_amount: 5000,
        cgst: 450,
        sgst: 450,
        igst: 0,
        total_amount: 5900,
        ledger_code: "5100",
        cost_center: "OPS",
      };
      const xlsxBuf = buildXlsxBuffer([
        {
          name: "Invoices",
          headers: [
            "invoice_no",
            "invoice_date",
            "vendor_name",
            "vendor_gstin",
            "hsn_sac",
            "taxable_amount",
            "cgst",
            "sgst",
            "igst",
            "total_amount",
            "ledger_code",
            "cost_center",
          ],
          rows: [
            [`XLSX-${tag}`, "2026-11-12", "Format XLSX Vendor", GSTIN_MAHARASHTRA_2, "998313", 6000, 540, 540, 0, 7080, "5100", "TECH"],
          ],
        },
      ]);
      const txtBuf = buildInvoiceTxt({
        invoice_no: `TXT-${tag}`,
        invoice_date: "2026-11-12",
        vendor_name: "Format TXT Vendor",
        vendor_gstin: GSTIN_MAHARASHTRA_1,
        hsn_sac: "998314",
        taxable_amount: 4000,
        cgst: 360,
        sgst: 360,
        igst: 0,
        total_amount: 4720,
      });
      const pdfBuf = buildMinimalPdf([
        `INVOICE: PDF-${tag}`,
        "DATE: 2026-11-12",
        "VENDOR: Format PDF Vendor",
        `GSTIN: ${GSTIN_MAHARASHTRA_1}`,
        "HSN/SAC: 998314",
        "TAXABLE_AMOUNT: 7000",
        "TOTAL_AMOUNT: 8260",
      ]);
      const xmlStr = buildTallyPrimeXml([
        {
          invoice_no: `XML-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Format XML Vendor",
          vendor_gstin: GSTIN_KARNATAKA_1,
          hsn_sac: "998314",
          taxable_amount: 8000,
          cgst: 0,
          sgst: 0,
          igst: 1440,
          total_amount: 9440,
        },
      ]);
      const jsonBuf = buildInvoiceJson([
        {
          invoice_no: `JSON-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Format JSON Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "8471",
          taxable_amount: 9000,
          cgst: 810,
          sgst: 810,
          igst: 0,
          total_amount: 10620,
          ledger_code: "5200",
          cost_center: "IT",
        },
      ]);

      const uploads = [
        [`f_${tag}.csv`, buildInvoiceCsv([csvInv]), "text/csv"],
        [`f_${tag}.xlsx`, xlsxBuf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        [`f_${tag}.txt`, txtBuf, "text/plain"],
        [`f_${tag}.pdf`, pdfBuf, "application/pdf"],
        [`f_${tag}.xml`, xmlStr, "application/xml"],
        [`f_${tag}.json`, jsonBuf, "application/json"],
      ];

      for (const [name, data, mime] of uploads) {
        const res = await op.uploadFile("/api/intake/upload", "file", name, data, mime);
        assertStatus(res, [200, 201], `Upload ${name}`);
        const ingested = Number(pick(res.json, ["ingested", "count", "records_ingested"], 0));
        assert.ok(ingested >= 1, `Expected ingested >= 1 for ${name}, got ${res.text}`);
      }

      const recRes = await op.get("/api/records");
      assertStatus(recRes, 200, "GET /api/records");
      const allText = JSON.stringify(unwrapList(recRes.json));
      for (const prefix of ["CSV", "XLSX", "TXT", "PDF", "XML", "JSON"]) {
        assert.ok(allText.includes(`${prefix}-${tag}`), `Uploaded ${prefix}-${tag} missing in /api/records`);
      }
    },
  });

  runner.register({
    id: "T1-04",
    tier: 1,
    features: ["F04"],
    name: "SHA-256 Deduplication prevents duplicate ingestion across identical uploads",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T104");
      const invNo = `DUP-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-12",
          vendor_name: "Dedup Vendor Pvt Ltd",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);

      const first = await op.uploadFile("/api/intake/upload", "file", `dup_${tag}.csv`, csv, "text/csv");
      assertStatus(first, [200, 201], "1st upload");
      assert.ok(Number(pick(first.json, ["ingested"], 0)) >= 1, "1st upload should ingest >= 1");

      const second = await op.uploadFile("/api/intake/upload", "file", `dup_${tag}.csv`, csv, "text/csv");
      assertStatus(second, [200, 201], "2nd identical upload");
      assert.equal(Number(pick(second.json, ["ingested"], 0)), 0, "2nd upload must ingest 0");
      assert.ok(
        Number(pick(second.json, ["duplicates_skipped", "skipped"], 0)) >= 1,
        `Expected duplicates_skipped >= 1, got ${second.text}`
      );

      const recRes = await op.get("/api/records");
      assertStatus(recRes, 200, "GET /api/records");
      const matches = unwrapList(recRes.json).filter((r) => pick(r, ["invoice_no"]) === invNo);
      assert.equal(matches.length, 1, `Expected exactly 1 record for ${invNo}, got ${matches.length}`);
    },
  });

  runner.register({
    id: "T1-05",
    tier: 1,
    features: ["F05"],
    name: "Gmail OAuth2 Connection status & auth endpoint without secret leakage",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const statusRes = await op.get("/api/intake/gmail/status");
      assertStatus(statusRes, 200, "GET /api/intake/gmail/status");
      assert.equal(typeof pick(statusRes.json, ["configured"]), "boolean");
      assert.equal(typeof pick(statusRes.json, ["connected"]), "boolean");
      assert.ok(
        pick(statusRes.json, ["interval_mins", "sync_interval_mins"]) !== undefined,
        "Missing interval_mins in gmail status"
      );
      assert.ok(!statusRes.text.includes("client_secret"), "Gmail status leaked client_secret");

      const authRes = await op.get("/api/intake/gmail/auth");
      assertStatus(authRes, [200, 302, 400, 503], "GET /api/intake/gmail/auth");
    },
  });

  runner.register({
    id: "T1-06",
    tier: 1,
    features: ["F06"],
    name: "Filtered Gmail Sync returns structured response without crashing when unconfigured",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.postJson("/api/intake/gmail/sync", {
        start_date: "2026-11-01",
        end_date: "2026-11-30",
        vendors: ["acme@vendor.in"],
        label: "Invoices",
        save_schedule: true,
      });
      assertStatus(res, [200, 400, 503], "POST /api/intake/gmail/sync");
      assert.ok(res.json && typeof res.json === "object", "Expected structured JSON from gmail sync");
    },
  });

  runner.register({
    id: "T1-07",
    tier: 1,
    features: ["F07"],
    name: "WhatsApp Business Cloud Webhook GET challenge & POST intake",
    async fn(config) {
      const { anon, op } = await createAuthClients(config);
      const challenge = `CHAL_${makeRunTag("WA")}`;
      const getRes = await anon.get(
        `/api/intake/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(config.whatsappVerifyToken)}&hub.challenge=${challenge}`
      );
      assertStatus(getRes, 200, "GET /api/intake/whatsapp/webhook verify");
      assert.ok(getRes.text.includes(challenge), `Expected challenge "${challenge}", got "${getRes.text}"`);

      const tag = makeRunTag("T107");
      const invNo = `WA-${tag}`;
      const payload = buildWhatsAppWebhookBody({
        sender: "919820011223",
        messageId: `wamid.${tag}`,
        invoiceText: `INVOICE: ${invNo}\nDATE: 2026-11-12\nVENDOR: WhatsApp Vendor Co\nGSTIN: ${GSTIN_MAHARASHTRA_1}\nHSN/SAC: 998314\nTAXABLE_AMOUNT: 5000\nTOTAL_AMOUNT: 5900`,
      });
      const rawBody = JSON.stringify(payload);
      const headers = { "Content-Type": "application/json" };
      if (config.whatsappAppSecret) {
        headers["X-Hub-Signature-256"] = signWhatsAppPayload(rawBody, config.whatsappAppSecret);
      }
      const postRes = await anon.request("POST", "/api/intake/whatsapp/webhook", { rawBody, headers });
      assertStatus(postRes, [200, 201], "POST /api/intake/whatsapp/webhook");
      assert.ok(Number(pick(postRes.json, ["ingested"], 0)) >= 1, "Expected WhatsApp ingested >= 1");

      const recRes = await op.get("/api/records?channel=whatsapp");
      assertStatus(recRes, 200, "GET /api/records?channel=whatsapp");
      const found = unwrapList(recRes.json).some(
        (r) => pick(r, ["invoice_no"]) === invNo || JSON.stringify(r).includes(invNo)
      );
      assert.ok(found, `WhatsApp invoice ${invNo} missing in /api/records`);
    },
  });

  runner.register({
    id: "T1-08",
    tier: 1,
    features: ["F08"],
    name: "Offline Demo Intake Simulator ingests filtered vendor/channel records",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.postJson("/api/intake/simulate", {
        start_date: "2026-01-01",
        end_date: "2026-12-31",
        vendors: [],
        channel: "gmail",
      });
      assertStatus(res, [200, 201], "POST /api/intake/simulate");
      assert.ok(pick(res.json, ["ingested"]) !== undefined, "Simulate response missing ingested count");
      const recRes = await op.get("/api/records");
      assertStatus(recRes, 200, "GET /api/records after simulate");
      assert.ok(unwrapList(recRes.json).length >= 1, "Expected >= 1 record after simulate");
    },
  });

  runner.register({
    id: "T1-09",
    tier: 1,
    features: ["F09"],
    name: "Versioned GST Council Schedule lists v1 and activates v2 while preserving v1",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const beforeRes = await lead.get("/api/tax-tables");
      assertStatus(beforeRes, 200, "GET /api/tax-tables (initial)");
      const beforeTables = unwrapList(beforeRes.json);
      assert.ok(beforeTables.length >= 1, "Expected seeded v1 tax table");

      const v2Payload = buildGstRatesV2Payload(`v2-t109-${Date.now()}`);
      try {
        const postRes = await lead.postJson("/api/tax-tables", v2Payload);
        assertStatus(postRes, [200, 201], "POST /api/tax-tables v2");

        const afterRes = await lead.get("/api/tax-tables");
        assertStatus(afterRes, 200, "GET /api/tax-tables (after v2)");
        const afterTables = unwrapList(afterRes.json);
        assert.ok(afterTables.length >= 2, "Expected both v1 and v2 preserved in /api/tax-tables");
        const hasV2 = afterTables.some((t) => pick(t, ["version"]) === v2Payload.version);
        assert.ok(hasV2, "Newly posted v2 schedule missing from /api/tax-tables");
      } finally {
        await restoreTaxV1(lead);
      }
    },
  });

  runner.register({
    id: "T1-10",
    tier: 1,
    features: ["F10"],
    name: "HSN/SAC Lookup & Intra-State CGST+SGST vs Inter-State IGST Split",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const intra = await op.postJson("/api/tax/lookup", {
        hsn_sac: "998314",
        amount: 10000,
        supplier_gstin: GSTIN_MAHARASHTRA_1,
      });
      assertStatus(intra, 200, "POST /api/tax/lookup (intra-state 27)");
      const rate = Number(pick(intra.json, ["rate_pct", "gst_rate"]));
      assert.equal(rate, 18, `Expected HSN 998314 rate 18%, got ${rate}`);
      assertGstMath({
        taxable: 10000,
        ratePct: rate,
        supplierState: "27",
        companyState: config.companyStateCode,
        cgst: pick(intra.json, ["cgst"]),
        sgst: pick(intra.json, ["sgst"]),
        igst: pick(intra.json, ["igst"]),
        total: pick(intra.json, ["total_amount", "total"], 10000 + Number(pick(intra.json, ["cgst"])) + Number(pick(intra.json, ["sgst"]))),
      });
      assert.ok(pick(intra.json, ["tax_table_version", "version"]), "Missing tax_table_version");
      assert.ok(pick(intra.json, ["tax_notification", "notification_ref"]), "Missing tax_notification");

      const inter = await op.postJson("/api/tax/lookup", {
        hsn_sac: "998314",
        amount: 10000,
        supplier_gstin: GSTIN_KARNATAKA_1,
      });
      assertStatus(inter, 200, "POST /api/tax/lookup (inter-state 29)");
      assertGstMath({
        taxable: 10000,
        ratePct: Number(pick(inter.json, ["rate_pct", "gst_rate"])),
        supplierState: "29",
        companyState: config.companyStateCode,
        cgst: pick(inter.json, ["cgst"]),
        sgst: pick(inter.json, ["sgst"]),
        igst: pick(inter.json, ["igst"]),
        total: pick(inter.json, ["total_amount", "total"], 10000 + Number(pick(inter.json, ["igst"]))),
      });
    },
  });

  runner.register({
    id: "T1-11",
    tier: 1,
    features: ["F11"],
    name: "GSTIN 15-Digit Checksum & State Code Derivation",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.postJson("/api/tax/lookup", {
        hsn_sac: "998314",
        amount: 10000,
        supplier_gstin: GSTIN_KARNATAKA_1,
      });
      assertStatus(res, 200, "POST /api/tax/lookup GSTIN validation");
      const valid = pick(res.json, ["gstin_valid", "valid"], true);
      assert.equal(valid, true, `Expected valid GSTIN ${GSTIN_KARNATAKA_1}`);
      assert.equal(String(pick(res.json, ["place_of_supply", "state_code"])), "29");
      assert.equal(Number(pick(res.json, ["igst"])), 1800);
    },
  });

  runner.register({
    id: "T1-12",
    tier: 1,
    features: ["F12"],
    name: "GSTR-2B vs Books Reconciliation detects match and amount mismatch",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T112");
      const invMatch = `G2B-OK-${tag}`;
      const invMis = `G2B-MIS-${tag}`;

      const csv = buildInvoiceCsv([
        {
          invoice_no: invMatch,
          invoice_date: "2026-11-08",
          vendor_name: "Matched Vendor Ltd",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
        },
        {
          invoice_no: invMis,
          invoice_date: "2026-11-09",
          vendor_name: "Mismatch Vendor Ltd",
          vendor_gstin: GSTIN_MAHARASHTRA_2,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
        },
      ]);
      const up = await op.uploadFile("/api/intake/upload", "file", `g2b_${tag}.csv`, csv, "text/csv");
      assertStatus(up, [200, 201], "Upload GSTR-2B books invoices");

      const g2bPayload = buildGstr2bPayload({
        period: "2026-11",
        entries: [
          {
            supplier_gstin: GSTIN_MAHARASHTRA_1,
            supplier_name: "Matched Vendor Ltd",
            invoice_no: invMatch,
            invoice_date: "2026-11-08",
            taxable_amount: 10000,
            cgst: 900,
            sgst: 900,
            igst: 0,
            total_amount: 11800,
          },
          {
            supplier_gstin: GSTIN_MAHARASHTRA_2,
            supplier_name: "Mismatch Vendor Ltd",
            invoice_no: invMis,
            invoice_date: "2026-11-09",
            taxable_amount: 9000,
            cgst: 810,
            sgst: 810,
            igst: 0,
            total_amount: 10620,
          },
        ],
      });

      const impRes = await op.postJson("/api/compliance/gstr2b", g2bPayload);
      assertStatus(impRes, [200, 201], "POST /api/compliance/gstr2b");

      const recRes = await op.postJson("/api/compliance/reconcile", {});
      assertStatus(recRes, 200, "POST /api/compliance/reconcile");
      assert.ok(Number(pick(recRes.json, ["matched", "matched_count"], 0)) >= 1, "Expected >= 1 GSTR-2B match");
      assert.ok(Number(pick(recRes.json, ["mismatches", "mismatch_count", "issues_created"], 0)) >= 1, "Expected >= 1 mismatch");

      const listRes = await op.get("/api/compliance/gstr2b");
      assertStatus(listRes, 200, "GET /api/compliance/gstr2b");
      assert.ok(unwrapList(listRes.json).length >= 2, "Expected >= 2 GSTR-2B entries");
    },
  });

  runner.register({
    id: "T1-13",
    tier: 1,
    features: ["F13"],
    name: "Statutory Deadline Radar lists TDS, GSTR-1, GSTR-2B, GSTR-3B",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.get("/api/compliance/deadlines");
      assertStatus(res, 200, "GET /api/compliance/deadlines");
      const items = unwrapList(res.json);
      assert.ok(items.length >= 4, `Expected >= 4 statutory deadlines, got ${items.length}`);
      const text = JSON.stringify(items).toUpperCase();
      for (const code of ["TDS", "GSTR-1", "GSTR-2B", "GSTR-3B"]) {
        assert.ok(text.includes(code), `Deadlines missing ${code}`);
      }
      for (const d of items) {
        assert.ok(pick(d, ["due_date"]), "Deadline missing due_date");
        assert.equal(typeof pick(d, ["days_remaining"]), "number", "days_remaining must be number");
        assert.ok(["upcoming", "due_soon", "overdue"].includes(String(pick(d, ["status"])).toLowerCase()));
      }
    },
  });

  runner.register({
    id: "T1-14",
    tier: 1,
    features: ["F14"],
    name: "Historical Amount Anomaly / Outlier Detection flags > 2.5x vendor average",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T114");
      const vendor = `OutlierVendor-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: `OUT-1-${tag}`,
          invoice_date: "2026-10-05",
          vendor_name: vendor,
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
        },
        {
          invoice_no: `OUT-2-${tag}`,
          invoice_date: "2026-10-20",
          vendor_name: vendor,
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
        },
        {
          invoice_no: `OUT-SPIKE-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: vendor,
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 100000,
          cgst: 9000,
          sgst: 9000,
          igst: 0,
          total_amount: 118000,
        },
      ]);
      const up = await op.uploadFile("/api/intake/upload", "file", `outlier_${tag}.csv`, csv, "text/csv");
      assertStatus(up, [200, 201], "Upload outlier history + spike");

      const recRes = await op.postJson("/api/compliance/reconcile", {});
      assertStatus(recRes, 200, "POST /api/compliance/reconcile for outlier");

      const issuesRes = await op.get("/api/issues");
      assertStatus(issuesRes, 200, "GET /api/issues");
      const issues = unwrapList(issuesRes.json);
      const hit = issues.find(
        (i) =>
          String(pick(i, ["issue_type", "type"], "")).toLowerCase().includes("outlier") &&
          JSON.stringify(i).includes(vendor)
      );
      assert.ok(hit, `Expected amount_outlier issue for ${vendor}`);
    },
  });

  runner.register({
    id: "T1-15",
    tier: 1,
    features: ["F15"],
    name: "Issues / Mismatches Engine & One-Click Fix resolves issue and logs audit",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T115");
      const invNo = `MISS-HSN-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-12",
          vendor_name: `MissingHsnVendor-${tag}`,
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "",
          taxable_amount: 5000,
          cgst: 0,
          sgst: 0,
          igst: 0,
          total_amount: 5000,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `issue_${tag}.csv`, csv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issuesRes = await op.get("/api/issues");
      assertStatus(issuesRes, 200, "GET /api/issues");
      const issues = unwrapList(issuesRes.json);
      const openIssue =
        issues.find(
          (i) =>
            String(pick(i, ["status"], "open")).toLowerCase() === "open" &&
            JSON.stringify(i).includes(invNo)
        ) ||
        issues.find((i) => String(pick(i, ["status"], "open")).toLowerCase() === "open");

      assert.ok(openIssue, "Expected at least one open issue to fix");
      assert.ok(pick(openIssue, ["suggested_fix_label", "pre_drafted_fix"]), "Issue missing pre-drafted fix label");

      const issueId = pick(openIssue, ["id", "issue_id"]);
      const fixRes = await op.postJson(`/api/issues/${issueId}/fix`, {
        override_params: { hsn_sac: "998314" },
      });
      assertStatus(fixRes, [200, 201], `POST /api/issues/${issueId}/fix`);

      const afterRes = await op.get("/api/issues");
      const resolved = unwrapList(afterRes.json).find((i) => pick(i, ["id", "issue_id"]) === issueId);
      assert.ok(resolved, "Fixed issue disappeared");
      assert.equal(String(pick(resolved, ["status"])).toLowerCase(), "resolved");
      assert.ok(pick(resolved, ["resolved_at"]), "Resolved issue missing resolved_at");
    },
  });

  runner.register({
    id: "T1-16",
    tier: 1,
    features: ["F16"],
    name: "Excel & Tally Format Profiler learns uploaded custom .xlsx column layout",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T116");
      const xlsx = buildXlsxBuffer([
        {
          name: "CustomAP",
          headers: ["InvNo", "InvDate", "Supplier", "GSTIN", "HSN", "Taxable", "Total"],
          rows: [[`FP-${tag}`, "12-11-2026", "Profile Co", GSTIN_MAHARASHTRA_1, "998314", 5000, 5900]],
        },
      ]);
      const up = await op.uploadFile(
        "/api/intake/upload",
        "file",
        `profile_${tag}.xlsx`,
        xlsx,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      assertStatus(up, [200, 201], "Upload custom .xlsx for format profile");

      const profRes = await op.get("/api/format-profiles");
      assertStatus(profRes, 200, "GET /api/format-profiles");
      const profiles = unwrapList(profRes.json);
      assert.ok(profiles.length >= 1, "Expected >= 1 learned format profile");
      const text = JSON.stringify(profiles);
      assert.ok(text.includes("InvNo") || text.includes("CustomAP") || text.includes("columns"), "Format profile missing column metadata");
    },
  });

  runner.register({
    id: "T1-17",
    tier: 1,
    features: ["F17"],
    name: "Working-Model Rule Extraction computes accuracy and evidence IDs",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      await ensureSeeded(lead);

      const learnRes = await lead.postJson("/api/rules/learn", {});
      assertStatus(learnRes, [200, 201], "POST /api/rules/learn");
      assert.ok(pick(learnRes.json, ["run_number"]) !== undefined, "Missing run_number");
      assert.ok(pick(learnRes.json, ["accuracy_pct"]) !== undefined, "Missing accuracy_pct");

      const rulesRes = await lead.get("/api/rules");
      assertStatus(rulesRes, 200, "GET /api/rules");
      const rules = unwrapList(rulesRes.json, ["rules", "items", "data"]);
      assert.ok(rules.length >= 1, "Expected >= 1 learned rule");
      const ev = parseJsonField(pick(rules[0], ["evidence_ids", "evidence_ids_json"], []), []);
      assert.ok(Array.isArray(ev) && ev.length >= 1, "Rule missing non-empty evidence_ids");
    },
  });

  runner.register({
    id: "T1-18",
    tier: 1,
    features: ["F18"],
    name: "Rulebook Review & Versioning supports approve, edit (correction), and reject",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      await lead.postJson("/api/rules/learn", {});

      const rulesRes = await lead.get("/api/rules");
      assertStatus(rulesRes, 200, "GET /api/rules");
      const rules = unwrapList(rulesRes.json, ["rules", "items", "data"]);
      assert.ok(rules.length >= 1, "Need at least 1 rule for review");

      const r1 = rules[0];
      const r1Id = pick(r1, ["id", "rule_id"]);
      const origVer = Number(pick(r1, ["version"], 1));

      const appRes = await lead.postJson(`/api/rules/${r1Id}/review`, {
        decision: "approve",
        comment: "Approved in T1-18",
      });
      assertStatus(appRes, 200, "POST /api/rules/:id/review approve");

      const editRes = await lead.postJson(`/api/rules/${r1Id}/review`, {
        decision: "edit",
        ledger_code: "6100",
        cost_center: "OPS",
        comment: "Edited in T1-18",
      });
      assertStatus(editRes, 200, "POST /api/rules/:id/review edit");

      if (rules.length >= 2) {
        const r2Id = pick(rules[1], ["id", "rule_id"]);
        const rejRes = await lead.postJson(`/api/rules/${r2Id}/review`, {
          decision: "reject",
          comment: "Rejected in T1-18",
        });
        assertStatus(rejRes, 200, "POST /api/rules/:id/review reject");
      }

      const afterRes = await lead.get("/api/rules");
      const updated = unwrapList(afterRes.json, ["rules", "items", "data"]).find(
        (r) => pick(r, ["id", "rule_id"]) === r1Id
      );
      assert.ok(updated, "Reviewed rule missing after edit");
      assert.equal(pick(updated, ["ledger_code"]), "6100");
      assert.ok(Number(pick(updated, ["version"], 1)) > origVer, "Expected rule version increment on edit");
    },
  });

  runner.register({
    id: "T1-19",
    tier: 1,
    features: ["F19"],
    name: "Manifest Registry exposes 11 typed actions with risk levels and schemas",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.get("/api/manifest");
      assertStatus(res, 200, "GET /api/manifest");
      const actions = unwrapList(res.json, ["actions", "manifest", "items", "data"]);
      const expected = [
        "read_records",
        "list_watched_files",
        "lookup_tax_rate",
        "check_gstr2b",
        "match_invoice",
        "propose_rule",
        "write_sandbox",
        "run_replay",
        "request_approval",
        "apply_change",
        "rollback_change",
      ];
      const byName = new Map(actions.map((a) => [pick(a, ["name", "action"]), a]));
      for (const name of expected) {
        const act = byName.get(name);
        assert.ok(act, `Manifest missing action "${name}"`);
        assert.ok(pick(act, ["description"]), `Manifest action "${name}" missing description`);
        assert.ok(pick(act, ["input_schema", "schema", "parameters"]), `Manifest action "${name}" missing input schema`);
        assert.ok(pick(act, ["risk_level"]), `Manifest action "${name}" missing risk_level`);
        assert.ok(pick(act, ["required_role"]), `Manifest action "${name}" missing required_role`);
      }
      assert.equal(byName.get("apply_change").risk_level, "high");
      assert.equal(byName.get("apply_change").required_role, "finance_lead");
      assert.equal(byName.get("rollback_change").risk_level, "high");
      assert.equal(byName.get("rollback_change").required_role, "finance_lead");
      assert.ok(!byName.has("delete_audit"), "delete_audit must NOT exist in manifest");
      assert.ok(!byName.has("modify_manifest"), "modify_manifest must NOT exist in manifest");
    },
  });

  runner.register({
    id: "T1-20",
    tier: 1,
    features: ["F20"],
    name: "Code-Enforced Permission Gate allows finance_lead approval and blocks operator on lead-only actions",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);

      // Operator blocked from activating new tax table
      const opTaxRes = await op.postJson("/api/tax-tables", buildGstRatesV2Payload(`v2-opblock-${Date.now()}`));
      assertStatus(opTaxRes, 403, "Operator POST /api/tax-tables must return 403");

      // Create clean low-amount ChangeSet via task and approve as Lead
      const tag = makeRunTag("T120");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `GATE-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Gate Clean Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `gate_${tag}.csv`, csv, "text/csv");
      const task = await runTaskAndWait(op, {
        request: `Process clean invoice GATE-${tag}, prepare sandbox batch and request approval`,
      });
      const csId = pick(task, ["changeset_id"]);
      assert.ok(csId, "Task did not produce a changeset_id");

      const appRes = await lead.postJson(`/api/changesets/${csId}/approve`, {
        comment: "Lead gate check T1-20",
      });
      assertStatus(appRes, 200, "Lead approve clean ChangeSet");
      assert.ok(pick(appRes.json, ["snapshot_id"]), "Approve response missing snapshot_id");
    },
  });

  runner.register({
    id: "T1-21",
    tier: 1,
    features: ["F21"],
    name: "Bounded Task Loop executes steps <= MAX_STEPS (12) and creates ChangeSet",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      const task = await runTaskAndWait(op, {
        request: "Reconcile clean vendor invoices, generate sandbox workbook and Tally vouchers, and run 90-day replay",
      });
      const steps = parseJsonField(pick(task, ["steps", "steps_json"], []), []);
      const stepCount = Number(pick(task, ["step_count", "steps_count"], steps.length));
      assert.ok(stepCount >= 1 && stepCount <= 12, `Expected 1 <= step_count <= 12, got ${stepCount}`);
      assert.ok(steps.length >= 1 && steps.length <= 12, `Expected 1 <= steps.length <= 12, got ${steps.length}`);
      assert.ok(pick(task, ["output", "output_json", "status"]), "Task missing output/status");

      const csRes = await op.get("/api/changesets");
      assertStatus(csRes, 200, "GET /api/changesets");
      assert.ok(unwrapList(csRes.json).length >= 1, "Expected >= 1 ChangeSet after task");
    },
  });

  runner.register({
    id: "T1-22",
    tier: 1,
    features: ["F22"],
    name: "Citation Check ensures every agent tool step cites real SQLite record/rule IDs",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      const task = await runTaskAndWait(op, {
        request: "Match pending invoices using learned rules and prepare sandbox batch",
      });

      const [recRes, rulesRes] = await Promise.all([op.get("/api/records"), op.get("/api/rules")]);
      assertStatus(recRes, 200, "GET /api/records");
      assertStatus(rulesRes, 200, "GET /api/rules");
      const validRecordIds = unwrapList(recRes.json).map((r) => String(pick(r, ["id", "record_id"])));
      const validRuleIds = unwrapList(rulesRes.json, ["rules", "items", "data"]).map((r) =>
        String(pick(r, ["id", "rule_id"]))
      );
      assertValidAgentCitations(task, validRecordIds, validRuleIds);
    },
  });

  runner.register({
    id: "T1-23",
    tier: 1,
    features: ["F23"],
    name: "Immutable Audit Logger records chronological harness and human events",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.get("/api/audit");
      assertStatus(res, 200, "GET /api/audit");
      const events = unwrapList(res.json);
      assertAuditTrailIntegrity(events);
    },
  });

  runner.register({
    id: "T1-24",
    tier: 1,
    features: ["F24"],
    name: "Proactive Morning Briefing returns summary_text, stats, and deadlines",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const res = await op.get("/api/voice/briefing");
      assertStatus(res, 200, "GET /api/voice/briefing");
      const summary = pick(res.json, ["summary_text", "summary", "briefing"]);
      assert.ok(typeof summary === "string" && summary.trim().length > 10, "Briefing summary_text empty");
      const stats = pick(res.json, ["stats"]);
      assert.ok(stats && typeof stats === "object", "Briefing missing stats object");
      assert.equal(typeof pick(stats, ["open_issues", "issues_count"]), "number");
      assert.ok(
        pick(stats, ["next_deadline"]) || pick(res.json, ["deadlines", "next_deadline"]),
        "Briefing missing deadline info"
      );
    },
  });

  runner.register({
    id: "T1-25",
    tier: 1,
    features: ["F25"],
    name: "Live Hybrid Voice /ws/voice handles briefing & transcript commands",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const ws = new WsClient(config.baseUrl, "/ws/voice", lead);
      try {
        await ws.waitForOpen(5000);
        ws.sendJson({ type: "request_briefing" });
        const m1 = await ws.waitForMessage(
          (m) => m.json && typeof pick(m.json, ["text", "summary_text", "message"]) === "string",
          8000,
          "Voice briefing reply"
        );
        assert.ok(pick(m1.json, ["text", "summary_text", "message"]).trim().length > 0);

        ws.sendJson({ type: "transcript", text: "Summarize open issues and next GST deadline" });
        const m2 = await ws.waitForMessage(
          (m) => {
            if (!m.json) return false;
            const tp = String(pick(m.json, ["type"], "")).toLowerCase();
            return (
              (tp.includes("reply") || tp.includes("response") || tp.includes("task")) &&
              typeof pick(m.json, ["text", "message"]) === "string"
            );
          },
          10000,
          "Voice transcript reply"
        );
        assert.ok(pick(m2.json, ["text", "message"]).trim().length > 0);
      } finally {
        ws.close();
      }
    },
  });

  runner.register({
    id: "T1-26",
    tier: 1,
    features: ["F26"],
    name: "Isolated Sandbox keeps unapproved entries out of live_ledger & generates valid .xlsx",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T126");
      const invNo = `SBX-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-12",
          vendor_name: "Sandbox Isolation Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 12000,
          cgst: 1080,
          sgst: 1080,
          igst: 0,
          total_amount: 14160,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `sbx_${tag}.csv`, csv, "text/csv");
      const task = await runTaskAndWait(op, {
        request: `Write sandbox batch for ${invNo} without approving`,
      });
      const csId = pick(task, ["changeset_id"]);
      assert.ok(csId, "Expected sandbox changeset_id");

      // Must NOT be in live_ledger prior to approval
      const { tally } = await fetchLiveState(lead);
      assert.ok(
        !JSON.stringify(tally).includes(invNo),
        `Unapproved sandbox invoice ${invNo} leaked into /api/live/tally`
      );

      const csRes = await op.get("/api/changesets");
      const cs = unwrapList(csRes.json).find((c) => getChangesetId(c) === csId);
      assert.ok(cs, "Created ChangeSet missing from /api/changesets");
      assert.ok(parseJsonField(pick(cs, ["diffs", "diffs_json"])), "ChangeSet missing diffs");

      const wbRes = await op.get(`/api/changesets/${csId}/workbook`);
      assertStatus(wbRes, 200, `GET /api/changesets/${csId}/workbook`);
      const parsed = assertValidXlsx(wbRes.buffer);
      assert.ok(parsed.sheets[0].rows.length >= 2, "Downloaded workbook missing data rows");
    },
  });

  runner.register({
    id: "T1-27",
    tier: 1,
    features: ["F27"],
    name: "90-Day Test Replay & Control Breaks attached to ChangeSet",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      const task = await runTaskAndWait(op, {
        request: "Prepare sandbox batch and execute 90-day test replay",
      });
      const csId = pick(task, ["changeset_id"]);
      const csRes = await op.get("/api/changesets");
      const list = unwrapList(csRes.json);
      const cs = (csId && list.find((c) => getChangesetId(c) === csId)) || list[0];
      assert.ok(cs, "Expected ChangeSet for replay verification");

      const replay = parseJsonField(pick(cs, ["replay_report", "replay_report_json"]));
      assert.ok(replay && typeof replay === "object", "ChangeSet missing replay_report");
      const days = Number(pick(replay, ["days", "window_days"], 90));
      assert.equal(days, 90, `Expected 90-day replay window, got ${days}`);
      assert.ok(Array.isArray(pick(replay, ["control_breaks", "breaks"], [])), "Missing control_breaks array");
    },
  });

  runner.register({
    id: "T1-28",
    tier: 1,
    features: ["F28"],
    name: "Smart Batching Comment, Reject, and Single-Click Approve workflow",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T128");

      // Create two clean invoices & tasks (one to reject, one to comment + approve)
      for (const suffix of ["REJ", "APP"]) {
        const csv = buildInvoiceCsv([
          {
            invoice_no: `SB-${suffix}-${tag}`,
            invoice_date: "2026-11-12",
            vendor_name: `SmartBatch ${suffix} Co`,
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 4000,
            cgst: 360,
            sgst: 360,
            igst: 0,
            total_amount: 4720,
          },
        ]);
        await op.uploadFile("/api/intake/upload", "file", `sb_${suffix}_${tag}.csv`, csv, "text/csv");
      }

      const taskRej = await runTaskAndWait(op, { request: `Batch SB-REJ-${tag} into sandbox` });
      const rejId = pick(taskRej, ["changeset_id"]);
      assert.ok(rejId, "Missing changeset_id for reject test");
      const rejRes = await op.postJson(`/api/changesets/${rejId}/reject`, { comment: "Reject in T1-28" });
      assertStatus(rejRes, 200, "POST /api/changesets/:id/reject");

      const taskApp = await runTaskAndWait(op, { request: `Batch SB-APP-${tag} into sandbox` });
      const appId = pick(taskApp, ["changeset_id"]);
      assert.ok(appId, "Missing changeset_id for approve test");

      const comRes = await op.postJson(`/api/changesets/${appId}/comment`, { comment: "Looks clean" });
      assertStatus(comRes, [200, 201], "POST /api/changesets/:id/comment");

      const pre = await fetchLiveState(lead);
      const appRes = await lead.postJson(`/api/changesets/${appId}/approve`, {
        comment: "Approve reviewed change",
      });
      assertStatus(appRes, 200, "POST /api/changesets/:id/approve");
      const post = await fetchLiveState(lead);
      assert.ok(post.tally.length > pre.tally.length, "Expected /api/live/tally count to increase on approve");
    },
  });

  runner.register({
    id: "T1-29",
    tier: 1,
    features: ["F29"],
    name: "Tally & Anaplan Mock Adapters + Tally Prime XML Export",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      let { tally, anaplan } = await fetchLiveState(lead);

      if (tally.length === 0) {
        const tag = makeRunTag("T129");
        const csv = buildInvoiceCsv([
          {
            invoice_no: `XMLV-${tag}`,
            invoice_date: "2026-11-12",
            vendor_name: "Tally Adapter Vendor",
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 5000,
            cgst: 450,
            sgst: 450,
            igst: 0,
            total_amount: 5900,
          },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `t129_${tag}.csv`, csv, "text/csv");
        const task = await runTaskAndWait(lead, { request: `Create sandbox for XMLV-${tag}` });
        const csId = pick(task, ["changeset_id"]);
        await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Seed live for T1-29" });
        ({ tally, anaplan } = await fetchLiveState(lead));
      }

      assert.ok(tally.length >= 1, "Expected >= 1 live Tally voucher");
      assert.ok(anaplan.length >= 1, "Expected >= 1 live Anaplan line item");

      const liveXmlRes = await lead.get("/api/live/tally.xml");
      assertStatus(liveXmlRes, 200, "GET /api/live/tally.xml");
      assertTallyPrimeXmlValid(liveXmlRes.text, [{ invoiceNo: pick(tally[0], ["invoice_no"]) }]);

      const csRes = await lead.get("/api/changesets");
      const firstCsId = getChangesetId(unwrapList(csRes.json)[0]);
      const csXmlRes = await lead.get(`/api/changesets/${firstCsId}/tally.xml`);
      assertStatus(csXmlRes, 200, `GET /api/changesets/${firstCsId}/tally.xml`);
      assertTallyPrimeXmlValid(csXmlRes.text);
    },
  });

  runner.register({
    id: "T1-30",
    tier: 1,
    features: ["F30"],
    name: "Snapshot & Exact Rollback restores pre-apply live_ledger parity",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T130");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `RBK-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Rollback Exact Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 6000,
          cgst: 540,
          sgst: 540,
          igst: 0,
          total_amount: 7080,
        },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `rbk_${tag}.csv`, csv, "text/csv");
      const task = await runTaskAndWait(lead, { request: `Batch RBK-${tag} for rollback test` });
      const csId = pick(task, ["changeset_id"]);
      assert.ok(csId, "Missing changeset_id for rollback test");

      const pre = await fetchLiveState(lead);
      const appRes = await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Apply for T1-30" });
      assertStatus(appRes, 200, "Approve ChangeSet before rollback");
      const snapId = pick(appRes.json, ["snapshot_id"]);
      assert.ok(isNonEmptyId(snapId), "Missing snapshot_id after approve");

      const mid = await fetchLiveState(lead);
      assert.ok(mid.tally.length > pre.tally.length, "Expected live tally growth after apply");

      const rbRes = await lead.postJson(`/api/snapshots/${snapId}/rollback`, {
        reason: "Exact rollback T1-30",
      });
      assertStatus(rbRes, 200, `POST /api/snapshots/${snapId}/rollback`);

      const post = await fetchLiveState(lead);
      assertLiveLedgerSnapshotParity(pre.tally, post.tally);
      assertLiveLedgerSnapshotParity(pre.anaplan, post.anaplan);

      const snapsRes = await lead.get("/api/snapshots");
      assertStatus(snapsRes, 200, "GET /api/snapshots");
      const snap = unwrapList(snapsRes.json).find((s) => pick(s, ["id", "snapshot_id"]) === snapId);
      assert.ok(snap && Boolean(pick(snap, ["rolled_back"])) === true, "Snapshot rolled_back must be true");
    },
  });

  runner.register({
    id: "T1-31",
    tier: 1,
    features: ["F31"],
    name: "Local .env Auth issues HMAC HttpOnly cookies, /me roles, and logout clears session",
    async fn(config) {
      const op = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      const lead = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });

      await op.ensureLoggedIn(config.operatorUser, config.operatorPass);
      const opMe = await op.get("/api/auth/me");
      assertStatus(opMe, 200, "GET /api/auth/me (operator)");
      assert.equal(pick(opMe.json, ["role"]), "finance_operator");
      assert.equal(Number(pick(opMe.json, ["approval_threshold"])), config.approvalAmountThreshold);
      assert.ok(!opMe.text.includes("SESSION_SECRET") && !opMe.text.includes(config.operatorPass), "Auth /me leaked secret");

      await lead.ensureLoggedIn(config.leadUser, config.leadPass);
      const leadMe = await lead.get("/api/auth/me");
      assertStatus(leadMe, 200, "GET /api/auth/me (lead)");
      assert.equal(pick(leadMe.json, ["role"]), "finance_lead");

      const logoutRes = await op.postJson("/api/auth/logout", {});
      assertStatus(logoutRes, 200, "POST /api/auth/logout");
      const postMe = await op.get("/api/auth/me");
      assertStatus(postMe, 401, "GET /api/auth/me after logout");
    },
  });

  runner.register({
    id: "T1-32",
    tier: 1,
    features: ["F32"],
    name: "SPA Dark-Mode Console & Morning Briefing / Voice Dock bundle smoke check",
    async fn(config, sharedState) {
      const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "briefing", "SPA JS bundle missing Briefing view");
      assertIncludesCi(spa.combinedJs, "voice", "SPA JS bundle missing Voice dock");
    },
  });

  runner.register({
    id: "T1-33",
    tier: 1,
    features: ["F33"],
    name: "SPA Review Inbox & J/K/A shortcuts + /api/changesets contract",
    async fn(config, sharedState) {
      const { anon, op } = await createAuthClients(config);
      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "Approve reviewed change", "SPA missing single-click approve label");
      const csRes = await op.get("/api/changesets");
      assertStatus(csRes, 200, "GET /api/changesets");
      assert.ok(Array.isArray(unwrapList(csRes.json)));
    },
  });

  runner.register({
    id: "T1-34",
    tier: 1,
    features: ["F34"],
    name: "SPA Issues / Mismatches tab & Apply Suggested Fix contract",
    async fn(config, sharedState) {
      const { anon, op } = await createAuthClients(config);
      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "Issues", "SPA missing Issues tab label");
      assertIncludesCi(spa.combinedJs, "Apply Suggested Fix", "SPA missing Apply Suggested Fix button");
      const issuesRes = await op.get("/api/issues");
      assertStatus(issuesRes, 200, "GET /api/issues");
      assert.ok(Array.isArray(unwrapList(issuesRes.json)));
    },
  });

  runner.register({
    id: "T1-35",
    tier: 1,
    features: ["F35"],
    name: "SPA Watched Files, Intake & GST Tax Table contract",
    async fn(config, sharedState) {
      const { anon, op } = await createAuthClients(config);
      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "Watched", "SPA missing Watched Files copy");
      const [wfRes, ttRes] = await Promise.all([op.get("/api/watcher/files"), op.get("/api/tax-tables")]);
      assertStatus(wfRes, 200, "GET /api/watcher/files");
      assertStatus(ttRes, 200, "GET /api/tax-tables");
    },
  });

  runner.register({
    id: "T1-36",
    tier: 1,
    features: ["F36"],
    name: "SPA Tasks, Harness Trace, Rulebook & Audit Log + /api/demo/seed contract",
    async fn(config, sharedState) {
      const { anon, lead } = await createAuthClients(config);
      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "Audit", "SPA missing Audit Log tab");
      assertIncludesCi(spa.combinedJs, "Rulebook", "SPA missing Rulebook tab");
      const seedRes = await lead.postJson("/api/demo/seed", {});
      assertStatus(seedRes, [200, 201], "POST /api/demo/seed");
      assert.ok(pick(seedRes.json, ["records_seeded"]) !== undefined, "Demo seed missing records_seeded");
    },
  });

  runner.register({
    id: "T1-37",
    tier: 1,
    features: ["F37"],
    name: "Health endpoint reports DB, watcher_dirs, llm_provider & voice_provider without secrets",
    async fn(config) {
      const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      const res = await anon.get("/api/health");
      assertStatus(res, 200, "GET /api/health");
      assert.ok(pick(res.json, ["ok", "status"]), "Health missing ok/status");
      assert.ok(pick(res.json, ["db", "database"]), "Health missing db indicator");
      assert.ok(pick(res.json, ["watcher_dirs", "watch_dirs"]), "Health missing watcher_dirs");
      assert.ok(pick(res.json, ["llm_provider"]), "Health missing llm_provider");
      assert.ok(pick(res.json, ["voice_provider"]), "Health missing voice_provider");
      assert.ok(!res.text.includes("SESSION_SECRET") && !res.text.includes("LLM_API_KEY"));
    },
  });
}
