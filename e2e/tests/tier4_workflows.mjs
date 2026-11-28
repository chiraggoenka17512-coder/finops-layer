import assert from "node:assert/strict";
import {
  assertStatus,
  parseJsonField,
  pick,
  unwrapList,
} from "../lib/assert.mjs";
import { WsClient } from "../lib/ws.mjs";
import {
  GSTIN_KARNATAKA_1,
  GSTIN_MAHARASHTRA_1,
  GSTIN_MAHARASHTRA_2,
  buildGstRatesV2Payload,
  buildGstr2bPayload,
  buildInvoiceCsv,
  buildInvoiceTxt,
  buildMinimalPdf,
  buildTallyPrimeXml,
  buildTempLockFile,
  buildWhatsAppWebhookBody,
  buildXlsxBuffer,
  makeInvalidChecksumGstin,
  makeRunTag,
  signWhatsAppPayload,
} from "../lib/fixtures.mjs";
import {
  assertAuditTrailIntegrity,
  assertLiveLedgerSnapshotParity,
  assertTallyPrimeXmlValid,
  assertValidAgentCitations,
  assertWorkbookMatchesProfile,
} from "../lib/domain_verify.mjs";
import {
  createAuthClients,
  dropWatchFile,
  fetchLiveState,
  getChangesetId,
  getControlBreaks,
  restoreTaxV1,
  runTaskAndWait,
} from "./helpers.mjs";

export function registerTier4Tests(runner) {
  runner.register({
    id: "T4-01",
    tier: 4,
    features: ["F01", "F02", "F03", "F08", "F10", "F11", "F16", "F17", "F21", "F22", "F26", "F27", "F28", "F29", "F31", "F33"],
    name: "Scenario 1: Monthly AP Close (Mixed Intra- & Inter-State GST, Format Profile, Smart Batch, Approve & Tally/Anaplan)",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T401");
      const invIntra = `AP-MH-${tag}`;
      const invInter = `AP-KA-${tag}`;

      const xlsx = buildXlsxBuffer([
        {
          name: "MonthlyAP",
          headers: [
            "Invoice No",
            "Invoice Date",
            "Vendor Name",
            "Vendor GSTIN",
            "HSN/SAC",
            "Taxable Amount",
            "CGST",
            "SGST",
            "IGST",
            "Total Amount",
            "Ledger Code",
            "Cost Center",
          ],
          rows: [
            [invIntra, "2026-11-10", "Maharashtra IT Works", GSTIN_MAHARASHTRA_1, "998314", 10000, 900, 900, 0, 11800, "5100", "TECH"],
            [invInter, "2026-11-11", "Karnataka Cloud Co", GSTIN_KARNATAKA_1, "998313", 15000, 0, 0, 2700, 17700, "5110", "OPS"],
          ],
        },
      ]);

      const dropped = await dropWatchFile(config.watchDir, `ap_close_${tag}.xlsx`, xlsx);
      try {
        await op.pollUntil(
          async () => {
            const recs = unwrapList((await op.get("/api/records")).json);
            return recs.some((r) => pick(r, ["invoice_no"]) === invIntra) &&
              recs.some((r) => pick(r, ["invoice_no"]) === invInter);
          },
          { timeoutMs: 10000, label: "Watch-dir AP close ingestion" }
        );

        assertStatus(await op.postJson("/api/intake/simulate", { channel: "gmail" }), [200, 201], "Simulate parallel intake");
        assert.ok(unwrapList((await op.get("/api/format-profiles")).json).length >= 1, "Format profiles missing");
        assertStatus(await lead.postJson("/api/rules/learn", {}), [200, 201], "Learn working-model rules");

        const pre = await fetchLiveState(lead);
        const task = await runTaskAndWait(op, {
          request: `Classify ${invIntra} and ${invInter}, validate GSTINs and CGST/SGST vs IGST, build sandbox workbook & Tally vouchers, and run 90-day replay`,
        });
        const csId = pick(task, ["changeset_id"]);
        assert.ok(csId, "Monthly AP close task missing changeset_id");

        const cs = unwrapList((await op.get("/api/changesets")).json).find((c) => getChangesetId(c) === csId);
        assert.ok(cs, "AP close ChangeSet missing");
        assert.equal(getControlBreaks(cs).length, 0, "Expected 0 control breaks for clean AP close");

        const wb = await op.get(`/api/changesets/${csId}/workbook`);
        assertStatus(wb, 200, "Download AP close .xlsx");
        assertWorkbookMatchesProfile(wb.buffer, { minRows: 1 });

        const xml = await op.get(`/api/changesets/${csId}/tally.xml`);
        assertStatus(xml, 200, "Download AP close Tally XML");
        assertTallyPrimeXmlValid(xml.text);

        const appRes = await lead.postJson(`/api/changesets/${csId}/approve`, {
          comment: "Approve reviewed change",
        });
        assertStatus(appRes, 200, "Lead approve Monthly AP close");

        const post = await fetchLiveState(lead);
        assert.ok(post.tally.length > pre.tally.length, "Live Tally updated");
        assert.ok(post.anaplan.length > pre.anaplan.length, "Live Anaplan updated");
        assertTallyPrimeXmlValid((await lead.get("/api/live/tally.xml")).text);
        assertAuditTrailIntegrity(unwrapList((await lead.get("/api/audit")).json), ["approve"]);
      } finally {
        await dropped.cleanup();
      }
    },
  });

  runner.register({
    id: "T4-02",
    tier: 4,
    features: ["F03", "F10", "F11", "F12", "F13", "F15", "F24", "F27", "F28", "F34"],
    name: "Scenario 2: GSTR-2B ITC Reconciliation & Filing Prep Before GSTR-3B Deadline",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T402");

      const deadlines = unwrapList((await op.get("/api/compliance/deadlines")).json);
      assert.ok(JSON.stringify(deadlines).includes("GSTR-3B"), "Deadline radar missing GSTR-3B");
      const briefBefore = await op.get("/api/voice/briefing");
      assertStatus(briefBefore, 200, "Briefing before reconciliation");

      const invMatch = `G2B-M-${tag}`;
      const invMissing = `G2B-X-${tag}`;
      const invTaxDiff = `G2B-T-${tag}`;
      const invGstinDiff = `G2B-G-${tag}`;

      const csv = buildInvoiceCsv([
        { invoice_no: invMatch, invoice_date: "2026-11-05", vendor_name: "ITC Match Co", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800 },
        { invoice_no: invMissing, invoice_date: "2026-11-06", vendor_name: "ITC Missing Co", vendor_gstin: GSTIN_MAHARASHTRA_2, hsn_sac: "998314", taxable_amount: 8000, cgst: 720, sgst: 720, igst: 0, total_amount: 9440 },
        { invoice_no: invTaxDiff, invoice_date: "2026-11-07", vendor_name: "ITC TaxDiff Co", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 12000, cgst: 1080, sgst: 1080, igst: 0, total_amount: 14160 },
        { invoice_no: invGstinDiff, invoice_date: "2026-11-08", vendor_name: "ITC GstinDiff Co", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 6000, cgst: 540, sgst: 540, igst: 0, total_amount: 7080 },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `itc_${tag}.csv`, csv, "text/csv");

      const g2b = buildGstr2bPayload({
        period: "2026-11",
        entries: [
          { supplier_gstin: GSTIN_MAHARASHTRA_1, supplier_name: "ITC Match Co", invoice_no: invMatch, invoice_date: "2026-11-05", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800 },
          { supplier_gstin: GSTIN_MAHARASHTRA_1, supplier_name: "ITC TaxDiff Co", invoice_no: invTaxDiff, invoice_date: "2026-11-07", taxable_amount: 11000, cgst: 990, sgst: 990, igst: 0, total_amount: 12980 },
          { supplier_gstin: GSTIN_KARNATAKA_1, supplier_name: "ITC GstinDiff Co", invoice_no: invGstinDiff, invoice_date: "2026-11-08", taxable_amount: 6000, cgst: 0, sgst: 0, igst: 1080, total_amount: 7080 },
        ],
      });
      assertStatus(await op.postJson("/api/compliance/gstr2b", g2b), [200, 201], "Import GSTR-2B");
      assertStatus(await op.postJson("/api/compliance/reconcile", {}), 200, "Reconcile ITC");

      const allIssues = unwrapList((await op.get("/api/issues")).json);
      const mine = allIssues.filter(
        (i) =>
          String(pick(i, ["status"])).toLowerCase() === "open" &&
          (JSON.stringify(i).includes(invMissing) ||
            JSON.stringify(i).includes(invTaxDiff) ||
            JSON.stringify(i).includes(invGstinDiff))
      );
      assert.ok(mine.length >= 3, `Expected 3 GSTR-2B mismatch issues, found ${mine.length}`);

      for (const iss of mine) {
        const id = pick(iss, ["id", "issue_id"]);
        assertStatus(await op.postJson(`/api/issues/${id}/fix`, {}), [200, 201], `Fix issue ${id}`);
      }

      const remaining = unwrapList((await op.get("/api/issues")).json).filter(
        (i) =>
          String(pick(i, ["status"])).toLowerCase() === "open" &&
          (JSON.stringify(i).includes(invMissing) ||
            JSON.stringify(i).includes(invTaxDiff) ||
            JSON.stringify(i).includes(invGstinDiff))
      );
      assert.equal(remaining.length, 0, "All 3 GSTR-2B mismatch issues must be resolved");

      const briefAfter = await op.get("/api/voice/briefing");
      assertStatus(briefAfter, 200, "Briefing after fixing issues");
      assert.ok(
        Number(pick(pick(briefAfter.json, ["stats"]), ["open_issues", "issues_count"], 0)) <=
          Number(pick(pick(briefBefore.json, ["stats"]), ["open_issues", "issues_count"], 999999)) + 1
      );

      const task = await runTaskAndWait(lead, { request: `Batch reconciled invoice ${invMatch}` });
      const csId = pick(task, ["changeset_id"]);
      if (csId) {
        assertStatus(await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Approve ITC prep" }), 200, "Approve ITC prep");
      }
    },
  });

  runner.register({
    id: "T4-03",
    tier: 4,
    features: ["F09", "F10", "F17", "F18", "F21", "F26", "F28", "F29", "F30"],
    name: "Scenario 3: Vendor Rate Revision + Tax Table v2 Transition Preserves v1 History",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      await restoreTaxV1(lead);
      const tag = makeRunTag("T403");
      const vendor = `TechCraft-${tag}`;

      try {
        // 1. Ingest and approve under v1 (18%)
        const inv1 = `TC-V1-${tag}`;
        const csv1 = buildInvoiceCsv([
          { invoice_no: inv1, invoice_date: "2026-11-10", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800, ledger_code: "5100", cost_center: "TECH" },
          { invoice_no: `TC-V1B-${tag}`, invoice_date: "2026-11-11", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800, ledger_code: "5100", cost_center: "TECH" },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `tcv1_${tag}.csv`, csv1, "text/csv");
        const t1 = await runTaskAndWait(lead, { request: `Batch ${inv1} under active v1 tax table` });
        const cs1 = pick(t1, ["changeset_id"]);
        assertStatus(await lead.postJson(`/api/changesets/${cs1}/approve`, { comment: "Approve v1 batch" }), 200, "Approve cs1");

        // 2. Upload v2 (998314 -> 12%)
        const v2Ver = `v2-t403-${Date.now()}`;
        assertStatus(await lead.postJson("/api/tax-tables", buildGstRatesV2Payload(v2Ver)), [200, 201], "Activate v2");

        // 3. Rule learn Run 1 -> Lead edit -> Run 2
        const r1 = await lead.postJson("/api/rules/learn", {});
        assertStatus(r1, [200, 201], "Rule learn Run 1");
        const rules = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]);
        const vRule = rules.find((r) => JSON.stringify(r).includes(vendor)) || rules[0];
        assert.ok(vRule, "Expected rule for TechCraft");
        const vRuleId = pick(vRule, ["id", "rule_id"]);
        assertStatus(
          await lead.postJson(`/api/rules/${vRuleId}/review`, {
            decision: "edit",
            ledger_code: "6200",
            cost_center: "RD",
            comment: "Reclassify TechCraft to 6200",
          }),
          200,
          "Edit TechCraft rule"
        );
        const r2 = await lead.postJson("/api/rules/learn", {});
        assertStatus(r2, [200, 201], "Rule learn Run 2");
        assert.ok(Number(pick(r2.json, ["accuracy_pct"])) >= Number(pick(r1.json, ["accuracy_pct"])));

        // 4. Ingest & approve under v2 (12%)
        const inv2 = `TC-V2-${tag}`;
        const csv2 = buildInvoiceCsv([
          { invoice_no: inv2, invoice_date: "2026-12-05", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 600, sgst: 600, igst: 0, total_amount: 11200, ledger_code: "6200", cost_center: "RD" },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `tcv2_${tag}.csv`, csv2, "text/csv");
        const t2 = await runTaskAndWait(lead, { request: `Batch ${inv2} under active v2 tax table` });
        const cs2 = pick(t2, ["changeset_id"]);
        assertStatus(await lead.postJson(`/api/changesets/${cs2}/approve`, { comment: "Approve v2 batch" }), 200, "Approve cs2");

        // 5. Verify both historical v1 (11800) and new v2 (11200) coexist accurately in live_ledger
        const { tally } = await fetchLiveState(lead);
        const row1 = tally.find((r) => pick(r, ["invoice_no"]) === inv1);
        const row2 = tally.find((r) => pick(r, ["invoice_no"]) === inv2);
        assert.ok(row1 && row2, "Both v1 and v2 invoices must exist in live_ledger");
        assert.equal(Number(pick(row1, ["total_amount"])), 11800);
        assert.equal(Number(pick(row2, ["total_amount"])), 11200);
        assert.equal(pick(row2, ["tax_table_version"]), v2Ver);
        assert.notEqual(pick(row1, ["tax_table_version"]), v2Ver);
      } finally {
        await restoreTaxV1(lead);
      }
    },
  });

  runner.register({
    id: "T4-04",
    tier: 4,
    features: ["F10", "F11", "F14", "F15", "F20", "F21", "F22", "F23", "F27", "F28", "F30"],
    name: "Scenario 4: Anomaly Catch, Operator Threshold 403 Escalation & Exact Snapshot Rollback",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T404");
      const vendor = `MetroSupplies-${tag}`;
      const baseline = await fetchLiveState(lead);

      const csv = buildInvoiceCsv([
        { invoice_no: `MS-1-${tag}`, invoice_date: "2026-09-10", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 8000, cgst: 720, sgst: 720, igst: 0, total_amount: 9440 },
        { invoice_no: `MS-2-${tag}`, invoice_date: "2026-10-10", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 8000, cgst: 720, sgst: 720, igst: 0, total_amount: 9440 },
        { invoice_no: `MS-BIG-${tag}`, invoice_date: "2026-11-12", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 80000, cgst: 7200, sgst: 7200, igst: 0, total_amount: 94400 },
        { invoice_no: `MS-BADHSN-${tag}`, invoice_date: "2026-11-12", vendor_name: vendor, vendor_gstin: makeInvalidChecksumGstin(GSTIN_MAHARASHTRA_1), hsn_sac: "999999", taxable_amount: 5000, cgst: 0, sgst: 0, igst: 0, total_amount: 5000 },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `metro_${tag}.csv`, csv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issues = unwrapList((await op.get("/api/issues")).json);
      assert.ok(
        issues.some((i) => JSON.stringify(i).includes(`MS-BIG-${tag}`)),
        "Expected anomaly/outlier issue on MS-BIG"
      );

      // Operator cannot approve high-value batch (>50000)
      const highTask = await runTaskAndWait(op, {
        request: `Process MS-BIG-${tag} (94400) in sandbox`,
      });
      const highCsId = pick(highTask, ["changeset_id"]);
      if (highCsId) {
        const opApp = await op.postJson(`/api/changesets/${highCsId}/approve`, { comment: "Op over threshold" });
        assertStatus(opApp, [400, 403, 409, 422], "Operator cannot approve > threshold or break-bearing batch");
      }

      // Clean low-value batch approved by Lead then rolled back to exact baseline
      const cleanInv = `MS-CLN-${tag}`;
      const cleanCsv = buildInvoiceCsv([
        { invoice_no: cleanInv, invoice_date: "2026-11-14", vendor_name: `CleanMetro-${tag}`, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 5000, cgst: 450, sgst: 450, igst: 0, total_amount: 5900 },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `metro_cln_${tag}.csv`, cleanCsv, "text/csv");
      const clnTask = await runTaskAndWait(lead, { request: `Batch clean ${cleanInv}` });
      const clnCsId = pick(clnTask, ["changeset_id"]);
      assert.ok(clnCsId, "Expected clean changeset_id");

      const appRes = await lead.postJson(`/api/changesets/${clnCsId}/approve`, { comment: "Lead approve clean Metro" });
      assertStatus(appRes, 200, "Lead approve clean Metro");
      const snapId = pick(appRes.json, ["snapshot_id"]);

      assertStatus(await lead.postJson(`/api/snapshots/${snapId}/rollback`, { reason: "Scenario 4 exact rollback" }), 200, "Rollback Metro");
      const afterRb = await fetchLiveState(lead);
      assertLiveLedgerSnapshotParity(baseline.tally, afterRb.tally);
      assertLiveLedgerSnapshotParity(baseline.anaplan, afterRb.anaplan);
      assertAuditTrailIntegrity(unwrapList((await lead.get("/api/audit")).json), ["approve", "rollback"]);
    },
  });

  runner.register({
    id: "T4-05",
    tier: 4,
    features: ["F01", "F02", "F03", "F04", "F07", "F08", "F22", "F24", "F25", "F28", "F29", "F37"],
    name: "Scenario 5: Always-On Watch Folder (~$ ignore + multi-format + dedup) + WhatsApp + Voice Batching",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T405");
      const lock = buildTempLockFile(`Close_${tag}.xlsx`);
      const csvBytes = buildInvoiceCsv([
        { invoice_no: `W45-CSV-${tag}`, invoice_date: "2026-11-15", vendor_name: "MultiChan CSV Co", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 4000, cgst: 360, sgst: 360, igst: 0, total_amount: 4720 },
      ]);
      const xlsxBytes = buildXlsxBuffer([
        {
          name: "Sheet1",
          headers: ["invoice_no", "invoice_date", "vendor_name", "vendor_gstin", "hsn_sac", "taxable_amount", "cgst", "sgst", "igst", "total_amount"],
          rows: [[`W45-XLSX-${tag}`, "2026-11-15", "MultiChan XLSX Co", GSTIN_MAHARASHTRA_1, "998314", 5000, 450, 450, 0, 5900]],
        },
      ]);
      const txtBytes = buildInvoiceTxt({
        invoice_no: `W45-TXT-${tag}`,
        invoice_date: "2026-11-15",
        vendor_name: "MultiChan TXT Co",
        vendor_gstin: GSTIN_MAHARASHTRA_1,
        hsn_sac: "998314",
        taxable_amount: 3000,
        cgst: 270,
        sgst: 270,
        igst: 0,
        total_amount: 3540,
      });
      const pdfBytes = buildMinimalPdf([
        `INVOICE: W45-PDF-${tag}`,
        "DATE: 2026-11-15",
        "VENDOR: MultiChan PDF Co",
        `GSTIN: ${GSTIN_MAHARASHTRA_1}`,
        "HSN/SAC: 998314",
        "TAXABLE_AMOUNT: 2000",
        "TOTAL_AMOUNT: 2360",
      ]);
      const xmlBytes = buildTallyPrimeXml([
        { invoice_no: `W45-XML-${tag}`, invoice_date: "2026-11-15", vendor_name: "MultiChan XML Co", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 6000, cgst: 540, sgst: 540, igst: 0, total_amount: 7080 },
      ]);

      const wsEvents = new WsClient(config.baseUrl, "/ws/events", op);
      const wsVoice = new WsClient(config.baseUrl, "/ws/voice", lead);
      const cleanups = [];

      try {
        await wsEvents.waitForOpen(5000);
        await wsVoice.waitForOpen(5000);

        const drops = [
          [lock.filename, lock.buffer],
          [`w45_${tag}.csv`, csvBytes],
          [`w45_${tag}.xlsx`, xlsxBytes],
          [`w45_${tag}.txt`, txtBytes],
          [`w45_${tag}.pdf`, pdfBytes],
          [`w45_${tag}.xml`, xmlBytes],
        ];
        for (const [fn, buf] of drops) {
          const d = await dropWatchFile(config.watchDir, fn, buf);
          cleanups.push(d.cleanup);
        }

        await wsEvents.waitForMessage(
          (m) => m.json && String(pick(m.json, ["type", "event"], "")).includes("file_detected"),
          10000,
          "Events WS file_detected"
        );

        await op.pollUntil(
          async () => {
            const recs = unwrapList((await op.get("/api/records")).json);
            const txt = JSON.stringify(recs);
            return (
              txt.includes(`W45-CSV-${tag}`) &&
              txt.includes(`W45-XLSX-${tag}`) &&
              txt.includes(`W45-TXT-${tag}`) &&
              txt.includes(`W45-PDF-${tag}`) &&
              txt.includes(`W45-XML-${tag}`)
            );
          },
          { timeoutMs: 12000, label: "All 5 watched formats ingested" }
        );

        // Verify lock file ignored
        const wfText = JSON.stringify(unwrapList((await op.get("/api/watcher/files")).json));
        assert.ok(!wfText.includes(lock.filename), "Lock file must be ignored");

        // Re-upload exact CSV -> SHA-256 dedup
        const dupUp = await op.uploadFile("/api/intake/upload", "file", `w45_${tag}.csv`, csvBytes, "text/csv");
        assertStatus(dupUp, [200, 201], "Duplicate CSV upload");
        assert.equal(Number(pick(dupUp.json, ["ingested"], 0)), 0, "Duplicate CSV must be skipped");

        // WhatsApp + Simulate
        const waBody = JSON.stringify(
          buildWhatsAppWebhookBody({
            messageId: `wamid.w45.${tag}`,
            invoiceText: `INVOICE: W45-WA-${tag}\nDATE: 2026-11-15\nVENDOR: MultiChan WA Co\nGSTIN: ${GSTIN_MAHARASHTRA_1}\nHSN/SAC: 998314\nTAXABLE_AMOUNT: 4000\nTOTAL_AMOUNT: 4720`,
          })
        );
        const waHeaders = { "Content-Type": "application/json" };
        if (config.whatsappAppSecret) {
          waHeaders["X-Hub-Signature-256"] = signWhatsAppPayload(waBody, config.whatsappAppSecret);
        }
        assertStatus(
          await op.request("POST", "/api/intake/whatsapp/webhook", { rawBody: waBody, headers: waHeaders }),
          [200, 201],
          "WhatsApp intake in T4-05"
        );
        assertStatus(await op.postJson("/api/intake/simulate", { channel: "gmail" }), [200, 201], "Simulate in T4-05");

        // Live Voice batching command
        wsVoice.sendJson({
          type: "transcript",
          text: `Create a clean sandbox batch for W45-CSV-${tag} and prepare for approval`,
        });
        const vReply = await wsVoice.waitForMessage(
          (m) => m.json && typeof pick(m.json, ["text", "message"]) === "string",
          15000,
          "Voice batching reply"
        );
        assert.ok(pick(vReply.json, ["text", "message"]).trim().length > 0);

        const tasks = unwrapList((await lead.get("/api/tasks")).json);
        const latestTask = tasks[0];
        assert.ok(latestTask, "Expected task created via voice");
        const recIds = unwrapList((await lead.get("/api/records")).json).map((r) => String(pick(r, ["id", "record_id"])));
        const ruleIds = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]).map((r) =>
          String(pick(r, ["id", "rule_id"]))
        );
        assertValidAgentCitations(latestTask, recIds, ruleIds);
      } finally {
        wsEvents.close();
        wsVoice.close();
        for (const fn of cleanups) await fn();
      }
    },
  });
}
