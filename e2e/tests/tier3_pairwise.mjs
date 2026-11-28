import assert from "node:assert/strict";
import {
  assertStatus,
  parseJsonField,
  pick,
  unwrapList,
} from "../lib/assert.mjs";
import { ApiClient } from "../lib/client.mjs";
import { WsClient } from "../lib/ws.mjs";
import {
  GSTIN_KARNATAKA_1,
  GSTIN_MAHARASHTRA_1,
  GSTIN_MAHARASHTRA_2,
  buildGstr2bPayload,
  buildInvoiceCsv,
  buildWhatsAppWebhookBody,
  buildXlsxBuffer,
  makeRunTag,
  signWhatsAppPayload,
} from "../lib/fixtures.mjs";
import {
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
  runTaskAndWait,
} from "./helpers.mjs";

export function registerTier3Tests(runner) {
  runner.register({
    id: "T3-01",
    tier: 3,
    features: ["F02", "F16", "F21", "F26"],
    name: "Watch-Dir .xlsx Drop -> Format Profile -> Agent Task -> Downloaded .xlsx Matches Profile",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T301");
      const filename = `custom_ap_${tag}.xlsx`;
      const invNo = `PROF-${tag}`;
      const customHeaders = [
        "Bill_No",
        "Bill_Date",
        "Party",
        "Party_GSTIN",
        "HSN_Code",
        "Net_Amt",
        "Total_Amt",
      ];
      const xlsx = buildXlsxBuffer([
        {
          name: "CompanyAP",
          headers: customHeaders,
          rows: [[invNo, "12-11-2026", "Custom Layout Vendor", GSTIN_MAHARASHTRA_1, "998314", 10000, 11800]],
        },
      ]);

      const ws = new WsClient(config.baseUrl, "/ws/events", lead);
      let dropped = null;
      try {
        await ws.waitForOpen(5000);
        dropped = await dropWatchFile(config.watchDir, filename, xlsx);

        await ws.waitForMessage(
          (m) => m.json && (String(pick(m.json, ["type", "event"], "")).includes("file_detected") || m.raw.includes(filename)),
          8000,
          "Watcher file_detected for custom .xlsx"
        );

        await lead.pollUntil(
          async () => {
            const profRes = await lead.get("/api/format-profiles");
            assertStatus(profRes, 200, "GET /api/format-profiles");
            const list = unwrapList(profRes.json);
            return list.find((p) => JSON.stringify(p).includes("Bill_No") || JSON.stringify(p).includes("CompanyAP"));
          },
          { timeoutMs: 8000, label: "Learned format_profile for Bill_No" }
        );

        const task = await runTaskAndWait(lead, {
          request: `Process watched invoice ${invNo} and generate sandbox workbook matching company format profile`,
        });
        const csId = pick(task, ["changeset_id"]);
        assert.ok(csId, "Task did not create changeset_id");

        const wbRes = await lead.get(`/api/changesets/${csId}/workbook`);
        assertStatus(wbRes, 200, `GET /api/changesets/${csId}/workbook`);
        assertWorkbookMatchesProfile(wbRes.buffer, {
          minRows: 1,
          expectedValues: [invNo],
        });
      } finally {
        ws.close();
        if (dropped) await dropped.cleanup();
      }
    },
  });

  runner.register({
    id: "T3-02",
    tier: 3,
    features: ["F17", "F18"],
    name: "2-Run Rule Learning + Human Edit Correction improves Run 2 accuracy over Run 1",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T302");
      const vendor = `DeltaLogistics-${tag}`;
      const csv = buildInvoiceCsv([
        { invoice_no: `DL-1-${tag}`, invoice_date: "2026-10-01", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "996511", taxable_amount: 5000, cgst: 300, sgst: 300, igst: 0, total_amount: 5600, ledger_code: "5210", cost_center: "OPS" },
        { invoice_no: `DL-2-${tag}`, invoice_date: "2026-10-10", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "996511", taxable_amount: 6000, cgst: 360, sgst: 360, igst: 0, total_amount: 6720, ledger_code: "5210", cost_center: "OPS" },
        { invoice_no: `DL-3-${tag}`, invoice_date: "2026-10-20", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "996511", taxable_amount: 7000, cgst: 420, sgst: 420, igst: 0, total_amount: 7840, ledger_code: "", cost_center: "" },
        { invoice_no: `DL-4-${tag}`, invoice_date: "2026-11-01", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "996511", taxable_amount: 8000, cgst: 480, sgst: 480, igst: 0, total_amount: 8960, ledger_code: "", cost_center: "" },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `delta_${tag}.csv`, csv, "text/csv");

      const run1 = await lead.postJson("/api/rules/learn", {});
      assertStatus(run1, [200, 201], "Run 1 POST /api/rules/learn");
      const acc1 = Number(pick(run1.json, ["accuracy_pct"]));

      const rules = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]);
      const targetRule =
        rules.find((r) => JSON.stringify(r).includes(vendor)) ||
        rules.find((r) => String(pick(r, ["status"])).toLowerCase() !== "approved") ||
        rules[0];
      assert.ok(targetRule, "Expected a rule to review between Run 1 and Run 2");
      const ruleId = pick(targetRule, ["id", "rule_id"]);
      const origVer = Number(pick(targetRule, ["version"], 1));

      const editRes = await lead.postJson(`/api/rules/${ruleId}/review`, {
        decision: "edit",
        ledger_code: "5210",
        cost_center: "OPS",
        hsn_sac: "996511",
        comment: "Lead human correction for Delta Logistics",
      });
      assertStatus(editRes, 200, "Lead edit rule");

      const run2 = await lead.postJson("/api/rules/learn", {});
      assertStatus(run2, [200, 201], "Run 2 POST /api/rules/learn");
      const acc2 = Number(pick(run2.json, ["accuracy_pct"]));
      assert.ok(acc2 >= acc1, `Expected Run 2 accuracy (${acc2}) >= Run 1 (${acc1})`);

      const updatedRules = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]);
      const updated = updatedRules.find((r) => pick(r, ["id", "rule_id"]) === ruleId);
      assert.ok(Number(pick(updated, ["version"], 1)) > origVer, "Rule version must bump after human edit");
    },
  });

  runner.register({
    id: "T3-03",
    tier: 3,
    features: ["F12", "F15", "F27", "F28", "F29", "F30"],
    name: "GSTR-2B Mismatch -> One-Click Fix -> Clean Batch Approve -> Tally XML + Exact Rollback",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T303");
      const invNo = `P3-${tag}`;

      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-10",
          vendor_name: "ReconcileFlow Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_2,
          hsn_sac: "998314",
          taxable_amount: 10000,
          cgst: 900,
          sgst: 900,
          igst: 0,
          total_amount: 11800,
        },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `p3_${tag}.csv`, csv, "text/csv");

      const g2b = buildGstr2bPayload({
        period: "2026-11",
        entries: [
          {
            supplier_gstin: GSTIN_MAHARASHTRA_2,
            supplier_name: "ReconcileFlow Vendor",
            invoice_no: invNo,
            invoice_date: "2026-11-10",
            taxable_amount: 9500,
            cgst: 855,
            sgst: 855,
            igst: 0,
            total_amount: 11210,
          },
        ],
      });
      assertStatus(await lead.postJson("/api/compliance/gstr2b", g2b), [200, 201], "Import GSTR-2B");
      assertStatus(await lead.postJson("/api/compliance/reconcile", {}), 200, "Reconcile");

      const issues = unwrapList((await lead.get("/api/issues")).json);
      const issue = issues.find(
        (i) => String(pick(i, ["status"])).toLowerCase() === "open" && JSON.stringify(i).includes(invNo)
      );
      assert.ok(issue, `Expected GSTR-2B mismatch issue for ${invNo}`);
      const issueId = pick(issue, ["id", "issue_id"]);
      assertStatus(await lead.postJson(`/api/issues/${issueId}/fix`, {}), [200, 201], "One-click fix GSTR-2B issue");

      const pre = await fetchLiveState(lead);
      const task = await runTaskAndWait(lead, { request: `Batch clean invoice ${invNo} and run 90-day replay` });
      const csId = pick(task, ["changeset_id"]);
      assert.ok(csId, "Missing changeset_id after fix");

      const cs = unwrapList((await lead.get("/api/changesets")).json).find((c) => getChangesetId(c) === csId);
      assert.equal(getControlBreaks(cs).length, 0, "Expected 0 control breaks after one-click fix");

      const appRes = await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Approve post-fix" });
      assertStatus(appRes, 200, "Approve clean batch");
      const snapId = pick(appRes.json, ["snapshot_id"]);

      const mid = await fetchLiveState(lead);
      assert.ok(mid.tally.length > pre.tally.length, "Live Tally must reflect approved batch");

      const xmlRes = await lead.get("/api/live/tally.xml");
      assertStatus(xmlRes, 200, "GET /api/live/tally.xml");
      assertTallyPrimeXmlValid(xmlRes.text);

      assertStatus(await lead.postJson(`/api/snapshots/${snapId}/rollback`, { reason: "T3-03 rollback" }), 200, "Rollback");
      const post = await fetchLiveState(lead);
      assertLiveLedgerSnapshotParity(pre.tally, post.tally);
      assertLiveLedgerSnapshotParity(pre.anaplan, post.anaplan);
    },
  });

  runner.register({
    id: "T3-04",
    tier: 3,
    features: ["F24", "F25", "F21", "F22", "F28"],
    name: "Morning Briefing + Live Voice /ws/voice -> Agent Task with DB Citations -> Smart Batch",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const tag = makeRunTag("T304");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `VOI-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "VoiceBatch Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `voi_${tag}.csv`, csv, "text/csv");

      const brief = await lead.get("/api/voice/briefing");
      assertStatus(brief, 200, "GET /api/voice/briefing");
      assert.ok(pick(brief.json, ["summary_text", "summary"]));

      const ws = new WsClient(config.baseUrl, "/ws/voice", lead);
      try {
        await ws.waitForOpen(5000);
        ws.sendJson({
          type: "transcript",
          text: `Batch and prepare invoice VOI-${tag} for approval`,
        });
        const msg = await ws.waitForMessage(
          (m) => m.json && typeof pick(m.json, ["text", "message"]) === "string",
          15000,
          "Voice task execution response"
        );
        assert.ok(pick(msg.json, ["text", "message"]).length > 0);
        const taskId = pick(msg.json, ["task_id"]);

        const tasks = unwrapList((await lead.get("/api/tasks")).json);
        const targetTask = (taskId && tasks.find((t) => pick(t, ["id", "task_id"]) === taskId)) || tasks[0];
        assert.ok(targetTask, "Expected task recorded from voice command");
        const recIds = unwrapList((await lead.get("/api/records")).json).map((r) => String(pick(r, ["id", "record_id"])));
        const ruleIds = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]).map((r) =>
          String(pick(r, ["id", "rule_id"]))
        );
        assertValidAgentCitations(targetTask, recIds, ruleIds);
      } finally {
        ws.close();
      }
    },
  });

  runner.register({
    id: "T3-05",
    tier: 3,
    features: ["F07", "F10", "F11", "F13"],
    name: "WhatsApp Intake -> Inter-State GSTIN/HSN IGST Split -> Deadline Radar",
    async fn(config) {
      const { anon, op } = await createAuthClients(config);
      const tag = makeRunTag("T305");
      const invNo = `WA3-${tag}`;
      const body = JSON.stringify(
        buildWhatsAppWebhookBody({
          sender: "919820099887",
          messageId: `wamid.${tag}`,
          invoiceText: `INVOICE: ${invNo}\nDATE: 2026-11-12\nVENDOR: Bangalore Cloud Pvt\nGSTIN: ${GSTIN_KARNATAKA_1}\nHSN/SAC: 998314\nTAXABLE_AMOUNT: 10000\nTOTAL_AMOUNT: 11800`,
        })
      );
      const headers = { "Content-Type": "application/json" };
      if (config.whatsappAppSecret) {
        headers["X-Hub-Signature-256"] = signWhatsAppPayload(body, config.whatsappAppSecret);
      }
      assertStatus(
        await anon.request("POST", "/api/intake/whatsapp/webhook", { rawBody: body, headers }),
        [200, 201],
        "WhatsApp intake"
      );

      const lookup = await op.postJson("/api/tax/lookup", {
        hsn_sac: "998314",
        amount: 10000,
        supplier_gstin: GSTIN_KARNATAKA_1,
      });
      assertStatus(lookup, 200, "Inter-state lookup");
      assert.equal(String(pick(lookup.json, ["place_of_supply", "state_code"])), "29");
      assert.equal(Number(pick(lookup.json, ["igst"])), 1800);
      assert.equal(Number(pick(lookup.json, ["cgst"])), 0);

      const dl = await op.get("/api/compliance/deadlines");
      assertStatus(dl, 200, "GET /api/compliance/deadlines");
      assert.ok(unwrapList(dl.json).length >= 4);
    },
  });

  runner.register({
    id: "T3-06",
    tier: 3,
    features: ["F08", "F04", "F03"],
    name: "Filtered Demo Simulator + Cross-Run SHA-256 Deduplication",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const payload = {
        start_date: "2026-01-01",
        end_date: "2026-12-31",
        vendors: ["CloudScale"],
        channel: "gmail",
      };
      const first = await op.postJson("/api/intake/simulate", payload);
      assertStatus(first, [200, 201], "1st filtered simulate");
      const second = await op.postJson("/api/intake/simulate", payload);
      assertStatus(second, [200, 201], "2nd identical simulate");
      assert.equal(Number(pick(second.json, ["ingested"], 0)), 0, "2nd identical simulate must SHA-256 dedup to 0 ingested");
    },
  });
}
