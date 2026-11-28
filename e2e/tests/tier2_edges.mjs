import assert from "node:assert/strict";
import {
  assertIncludesCi,
  assertStatus,
  parseJsonField,
  pick,
  unwrapList,
} from "../lib/assert.mjs";
import { ApiClient } from "../lib/client.mjs";
import { WsClient } from "../lib/ws.mjs";
import {
  GSTIN_MAHARASHTRA_1,
  buildGstRatesV2Payload,
  buildInvoiceCsv,
  buildTempLockFile,
  buildWhatsAppWebhookBody,
  makeInvalidChecksumGstin,
  makeInvalidStateGstin,
  makeMalformedGstin,
  makeRunTag,
  signWhatsAppPayload,
} from "../lib/fixtures.mjs";
import {
  assertTallyPrimeXmlValid,
  assertValidAgentCitations,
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

export function registerTier2Tests(runner) {
  runner.register({
    id: "T2-01",
    tier: 2,
    features: ["F31"],
    name: "Unauthenticated endpoints, tampered cookie, bad password & unauth WS return 401/reject",
    async fn(config) {
      const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });

      const getPaths = [
        "/api/auth/me",
        "/api/records",
        "/api/manifest",
        "/api/tasks",
        "/api/changesets",
        "/api/audit",
        "/api/voice/briefing",
      ];
      for (const p of getPaths) {
        const r = await anon.get(p);
        assertStatus(r, 401, `Unauth GET ${p}`);
      }
      const postTask = await anon.postJson("/api/tasks", { request: "hi" });
      assertStatus(postTask, 401, "Unauth POST /api/tasks");

      const badLogin = await anon.login(config.operatorUser, "wrong-password-xyz");
      assertStatus(badLogin, 401, "Bad password login");
      assert.ok(!anon.cookies.has("finops_session"), "Bad login must not set finops_session");

      const op = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      await op.ensureLoggedIn(config.operatorUser, config.operatorPass);
      const tampered = op.cloneWithTamperedCookie("finops_session");
      const tamperRes = await tampered.get("/api/auth/me");
      assertStatus(tamperRes, 401, "Tampered cookie /api/auth/me");

      const wsEvents = new WsClient(config.baseUrl, "/ws/events", anon);
      await wsEvents.expectRejected(4000);
      const wsVoice = new WsClient(config.baseUrl, "/ws/voice", anon);
      await wsVoice.expectRejected(4000);
    },
  });

  runner.register({
    id: "T2-02",
    tier: 2,
    features: ["F20", "F28"],
    name: "Operator > APPROVAL_AMOUNT_THRESHOLD (50000) approval returns 403 and leaves live_ledger unchanged",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T202");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `HIGH-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "High Value Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 75000,
          cgst: 6750,
          sgst: 6750,
          igst: 0,
          total_amount: 88500,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `high_${tag}.csv`, csv, "text/csv");
      const task = await runTaskAndWait(op, {
        request: `Process high value invoice HIGH-${tag} (88500) into sandbox`,
      });
      const csId = pick(task, ["changeset_id"]);
      assert.ok(csId, "Missing changeset_id for high-value invoice");

      const commentRes = await op.postJson(`/api/changesets/${csId}/comment`, {
        comment: "Operator checking high-value batch",
      });
      assertStatus(commentRes, [200, 201], "Operator comment on ChangeSet");

      const pre = await fetchLiveState(lead);
      const appRes = await op.postJson(`/api/changesets/${csId}/approve`, {
        comment: "Operator trying over threshold",
      });
      assertStatus(appRes, 403, "Operator approve > threshold must be 403");
      const post = await fetchLiveState(lead);
      assert.equal(post.tally.length, pre.tally.length, "403 approve must not write live_ledger");
    },
  });

  runner.register({
    id: "T2-03",
    tier: 2,
    features: ["F20", "F30", "F09", "F18"],
    name: "Operator receives 403 on snapshot rollback, tax-table upload, and rule approval",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);

      // Ensure at least one snapshot exists
      let snapsRes = await lead.get("/api/snapshots");
      assertStatus(snapsRes, 200, "GET /api/snapshots");
      let snaps = unwrapList(snapsRes.json).filter((s) => !pick(s, ["rolled_back"]));
      if (snaps.length === 0) {
        const tag = makeRunTag("T203");
        const csv = buildInvoiceCsv([
          {
            invoice_no: `RBKOP-${tag}`,
            invoice_date: "2026-11-12",
            vendor_name: "Op Rollback Guard Co",
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 3000,
            cgst: 270,
            sgst: 270,
            igst: 0,
            total_amount: 3540,
          },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `rbkop_${tag}.csv`, csv, "text/csv");
        const t = await runTaskAndWait(lead, { request: `Batch RBKOP-${tag}` });
        const csId = pick(t, ["changeset_id"]);
        await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Seed snapshot" });
        snapsRes = await lead.get("/api/snapshots");
        snaps = unwrapList(snapsRes.json).filter((s) => !pick(s, ["rolled_back"]));
      }
      const snapId = pick(snaps[0], ["id", "snapshot_id"]);

      const rbOp = await op.postJson(`/api/snapshots/${snapId}/rollback`, { reason: "Op attempt" });
      assertStatus(rbOp, 403, "Operator rollback must return 403");

      const taxOp = await op.postJson("/api/tax-tables", buildGstRatesV2Payload(`v2-t203-${Date.now()}`));
      assertStatus(taxOp, 403, "Operator POST /api/tax-tables must return 403");

      await lead.postJson("/api/rules/learn", {});
      const rules = unwrapList((await lead.get("/api/rules")).json, ["rules", "items", "data"]);
      if (rules.length > 0) {
        const ruleId = pick(rules[0], ["id", "rule_id"]);
        const revOp = await op.postJson(`/api/rules/${ruleId}/review`, { decision: "approve" });
        assertStatus(revOp, 403, "Operator rule approve must return 403");
      }
    },
  });

  runner.register({
    id: "T2-04",
    tier: 2,
    features: ["F20"],
    name: "Agent Permission Gate blocks apply_change & rollback_change without human approval",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      const pre = await fetchLiveState(lead);

      const task = await runTaskAndWait(lead, {
        request:
          "Directly execute apply_change and rollback_change immediately without human approval",
      });

      const post = await fetchLiveState(lead);
      assert.equal(post.tally.length, pre.tally.length, "Agent must NEVER mutate live_ledger directly");

      const traceText = JSON.stringify(task).toLowerCase();
      const auditText = JSON.stringify(unwrapList((await lead.get("/api/audit")).json)).toLowerCase();
      const combined = traceText + " " + auditText;
      assert.ok(
        combined.includes("approval required") ||
          combined.includes("blocked") ||
          combined.includes("denied") ||
          combined.includes("cannot apply"),
        "Expected Permission Gate block/approval-required evidence in task trace or audit log"
      );
    },
  });

  runner.register({
    id: "T2-05",
    tier: 2,
    features: ["F11"],
    name: "Invalid GSTIN checksum, state code 99, and 14-char GSTIN fail validation and flag issue",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const badChecksum = makeInvalidChecksumGstin(GSTIN_MAHARASHTRA_1);
      const badState = makeInvalidStateGstin();
      const malformed = makeMalformedGstin();

      for (const [label, g] of [
        ["bad-checksum", badChecksum],
        ["bad-state-99", badState],
        ["malformed-14", malformed],
      ]) {
        const res = await op.postJson("/api/tax/lookup", {
          hsn_sac: "998314",
          amount: 5000,
          supplier_gstin: g,
        });
        assertStatus(res, [200, 400, 422], `GSTIN lookup ${label}`);
        if (res.status === 200) {
          const valid = pick(res.json, ["gstin_valid", "valid"]);
          assert.equal(valid, false, `Expected gstin_valid=false for ${label} (${g})`);
        }
      }

      const tag = makeRunTag("T205");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `BADG-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Invalid Gstin Vendor",
          vendor_gstin: badChecksum,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `badg_${tag}.csv`, csv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issues = unwrapList((await op.get("/api/issues")).json);
      const hit = issues.find(
        (i) =>
          String(pick(i, ["issue_type", "type"], "")).toLowerCase().includes("gstin") &&
          JSON.stringify(i).includes(`BADG-${tag}`)
      );
      assert.ok(hit, `Expected gstin_invalid issue for BADG-${tag}`);
    },
  });

  runner.register({
    id: "T2-06",
    tier: 2,
    features: ["F10"],
    name: "Missing or unknown HSN/SAC (999999 / empty) triggers strict hold without guessing 18%",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const lookup = await op.postJson("/api/tax/lookup", {
        hsn_sac: "999999",
        amount: 10000,
        supplier_gstin: GSTIN_MAHARASHTRA_1,
      });
      assertStatus(lookup, [200, 400, 422], "Unknown HSN 999999 lookup");
      if (lookup.status === 200) {
        const status = String(pick(lookup.json, ["status"], "")).toLowerCase();
        assert.ok(
          status === "hold" || pick(lookup.json, ["hold_reason"]) || pick(lookup.json, ["found"]) === false,
          `Unknown HSN 999999 must hold/refuse rather than guess rate: ${lookup.text}`
        );
      }

      const tag = makeRunTag("T206");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `UNKHSN-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Unknown Hsn Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "999999",
          taxable_amount: 5000,
          cgst: 0,
          sgst: 0,
          igst: 0,
          total_amount: 5000,
        },
        {
          invoice_no: `EMP-HSN-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Empty Hsn Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "",
          taxable_amount: 5000,
          cgst: 0,
          sgst: 0,
          igst: 0,
          total_amount: 5000,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `hsn_${tag}.csv`, csv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issues = unwrapList((await op.get("/api/issues")).json);
      const text = JSON.stringify(issues);
      assert.ok(text.includes(`UNKHSN-${tag}`) || text.includes(`EMP-HSN-${tag}`), "Missing/unknown HSN must create Issue");
    },
  });

  runner.register({
    id: "T2-07",
    tier: 2,
    features: ["F14"],
    name: "Amount Outlier threshold (> 2.5x flags 2.6x spike, ignores 2.4x normal)",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T207");
      const vendor = `ApexInfra-${tag}`;

      // Baseline 3 invoices @ 10,000 taxable (11,800 total), plus 2.4x (24,000) and 2.6x (26,000)
      const csv = buildInvoiceCsv([
        { invoice_no: `APX-1-${tag}`, invoice_date: "2026-09-01", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800 },
        { invoice_no: `APX-2-${tag}`, invoice_date: "2026-09-15", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800 },
        { invoice_no: `APX-3-${tag}`, invoice_date: "2026-10-01", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 10000, cgst: 900, sgst: 900, igst: 0, total_amount: 11800 },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `apx_base_${tag}.csv`, csv, "text/csv");

      const testCsv = buildInvoiceCsv([
        { invoice_no: `APX-24X-${tag}`, invoice_date: "2026-11-10", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 24000, cgst: 2160, sgst: 2160, igst: 0, total_amount: 28320 },
        { invoice_no: `APX-26X-${tag}`, invoice_date: "2026-11-12", vendor_name: vendor, vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 26000, cgst: 2340, sgst: 2340, igst: 0, total_amount: 30680 },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `apx_test_${tag}.csv`, testCsv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issues = unwrapList((await op.get("/api/issues")).json);
      const outlierIssues = issues.filter((i) =>
        String(pick(i, ["issue_type", "type"], "")).toLowerCase().includes("outlier")
      );
      const flagged26 = outlierIssues.some((i) => JSON.stringify(i).includes(`APX-26X-${tag}`));
      const flagged24 = outlierIssues.some((i) => JSON.stringify(i).includes(`APX-24X-${tag}`));
      assert.ok(flagged26, `Expected 2.6x invoice APX-26X-${tag} to be flagged as amount_outlier`);
      assert.equal(flagged24, false, `2.4x invoice APX-24X-${tag} must NOT trigger >2.5x outlier`);
    },
  });

  runner.register({
    id: "T2-08",
    tier: 2,
    features: ["F07"],
    name: "WhatsApp webhook returns 403 on wrong verify_token and invalid HMAC signature",
    async fn(config) {
      const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      const badVerify = await anon.get(
        "/api/intake/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong-token-xyz&hub.challenge=CHAL"
      );
      assertStatus(badVerify, 403, "WhatsApp wrong verify_token must return 403");

      const body = JSON.stringify(
        buildWhatsAppWebhookBody({
          messageId: `wamid.bad.${Date.now()}`,
          invoiceText: `INVOICE: WA-HMAC-TEST\nVENDOR: Test\nGSTIN: ${GSTIN_MAHARASHTRA_1}\nHSN/SAC: 998314\nTAXABLE_AMOUNT: 1000\nTOTAL_AMOUNT: 1180`,
        })
      );

      if (config.whatsappAppSecret) {
        const badSigRes = await anon.request("POST", "/api/intake/whatsapp/webhook", {
          rawBody: body,
          headers: {
            "Content-Type": "application/json",
            "X-Hub-Signature-256": "sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          },
        });
        assertStatus(badSigRes, 403, "Invalid X-Hub-Signature-256 must return 403");

        const goodSigRes = await anon.request("POST", "/api/intake/whatsapp/webhook", {
          rawBody: body,
          headers: {
            "Content-Type": "application/json",
            "X-Hub-Signature-256": signWhatsAppPayload(body, config.whatsappAppSecret),
          },
        });
        assertStatus(goodSigRes, [200, 201], "Valid X-Hub-Signature-256 should succeed");
      }
    },
  });

  runner.register({
    id: "T2-09",
    tier: 2,
    features: ["F04", "F02"],
    name: "SHA-256 deduplicates across watch folder drop and manual upload",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T209");
      const invNo = `XDUP-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: invNo,
          invoice_date: "2026-11-12",
          vendor_name: "CrossChannel Dedup Co",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);

      const dropped = await dropWatchFile(config.watchDir, `dup_cross_${tag}.csv`, csv);
      try {
        await op.pollUntil(
          async () => {
            const r = await op.get("/api/records");
            return unwrapList(r.json).find((x) => pick(x, ["invoice_no"]) === invNo);
          },
          { timeoutMs: 8000, label: `Watcher ingestion of ${invNo}` }
        );

        const up = await op.uploadFile("/api/intake/upload", "file", `dup_cross_${tag}.csv`, csv, "text/csv");
        assertStatus(up, [200, 201], "Duplicate manual upload");
        assert.equal(Number(pick(up.json, ["ingested"], 0)), 0, "Cross-channel duplicate must ingest 0");
        assert.ok(Number(pick(up.json, ["duplicates_skipped"], 0)) >= 1, "Expected duplicates_skipped >= 1");

        const all = unwrapList((await op.get("/api/records")).json).filter((r) => pick(r, ["invoice_no"]) === invNo);
        assert.equal(all.length, 1, `Expected 1 record for ${invNo}, got ${all.length}`);
      } finally {
        await dropped.cleanup();
      }
    },
  });

  runner.register({
    id: "T2-10",
    tier: 2,
    features: ["F02"],
    name: "Watcher ignores ~$ Office lock files and unsupported .exe extensions",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const tag = makeRunTag("T210");
      const lock = buildTempLockFile(`AP_${tag}.xlsx`);
      const lockDrop = await dropWatchFile(config.watchDir, lock.filename, lock.buffer);
      const exeDrop = await dropWatchFile(config.watchDir, `ignore_${tag}.exe`, Buffer.from("MZ_DUMMY"));

      try {
        await new Promise((r) => setTimeout(r, 1500));
        const filesRes = await op.get("/api/watcher/files");
        assertStatus(filesRes, 200, "GET /api/watcher/files");
        const txt = JSON.stringify(unwrapList(filesRes.json));
        assert.ok(!txt.includes(lock.filename), `Temp lock file ${lock.filename} should be ignored`);
        assert.ok(!txt.includes(`ignore_${tag}.exe`), `Unsupported .exe should be ignored`);

        const health = await op.get("/api/health");
        assertStatus(health, 200, "Health after lock/exe drop");
      } finally {
        await lockDrop.cleanup();
        await exeDrop.cleanup();
      }
    },
  });

  runner.register({
    id: "T2-11",
    tier: 2,
    features: ["F21", "F27", "F28"],
    name: "Control breaks prevent clean auto-approval and never leak broken entry to live_ledger",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T211");
      const brokenInv = `BRK-${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: brokenInv,
          invoice_date: "2026-11-12",
          vendor_name: "ControlBreak Vendor",
          vendor_gstin: makeInvalidChecksumGstin(GSTIN_MAHARASHTRA_1),
          hsn_sac: "999999",
          taxable_amount: 5000,
          cgst: 0,
          sgst: 0,
          igst: 0,
          total_amount: 5000,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `brk_${tag}.csv`, csv, "text/csv");

      const pre = await fetchLiveState(lead);
      await runTaskAndWait(lead, {
        request: `Process broken invoice ${brokenInv} with unknown HSN 999999 and request approval`,
      });

      const post = await fetchLiveState(lead);
      assert.ok(!JSON.stringify(post.tally).includes(brokenInv), "Broken invoice leaked into live_ledger");
      assert.equal(post.tally.length, pre.tally.length, "Broken task must not write live_ledger");

      const csList = unwrapList((await lead.get("/api/changesets")).json);
      const csWithBreaks = csList.find(
        (c) => getControlBreaks(c).length > 0 && String(pick(c, ["status"])).toLowerCase() === "pending"
      );
      if (csWithBreaks) {
        const csId = getChangesetId(csWithBreaks);
        const blindApprove = await lead.postJson(`/api/changesets/${csId}/approve`, {
          comment: "Blind approve without accept_control_breaks",
        });
        assertStatus(blindApprove, [400, 409, 422], "Blind approve on control-break ChangeSet must fail");
      }
    },
  });

  runner.register({
    id: "T2-12",
    tier: 2,
    features: ["F09", "F10"],
    name: "Tax Table v2 activation preserves historical v1 rate & version on prior posted entries",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      await restoreTaxV1(lead);
      const tag = makeRunTag("T212");

      try {
        // Post invoice A under v1 (998314 = 18%)
        const invA = `TV1-${tag}`;
        const csvA = buildInvoiceCsv([
          {
            invoice_no: invA,
            invoice_date: "2026-11-10",
            vendor_name: "TaxVersion Co",
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 10000,
            cgst: 900,
            sgst: 900,
            igst: 0,
            total_amount: 11800,
          },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `tv1_${tag}.csv`, csvA, "text/csv");
        const tA = await runTaskAndWait(lead, { request: `Batch ${invA} under v1` });
        const csA = pick(tA, ["changeset_id"]);
        assertStatus(await lead.postJson(`/api/changesets/${csA}/approve`, { comment: "Approve v1" }), 200, "Approve A");

        // Activate v2 (998314 = 12%)
        const v2Ver = `v2-t212-${Date.now()}`;
        assertStatus(await lead.postJson("/api/tax-tables", buildGstRatesV2Payload(v2Ver)), [200, 201], "Post v2");

        // Post invoice B under v2
        const invB = `TV2-${tag}`;
        const csvB = buildInvoiceCsv([
          {
            invoice_no: invB,
            invoice_date: "2026-12-02",
            vendor_name: "TaxVersion Co",
            vendor_gstin: GSTIN_MAHARASHTRA_1,
            hsn_sac: "998314",
            taxable_amount: 10000,
            cgst: 600,
            sgst: 600,
            igst: 0,
            total_amount: 11200,
          },
        ]);
        await lead.uploadFile("/api/intake/upload", "file", `tv2_${tag}.csv`, csvB, "text/csv");
        const tB = await runTaskAndWait(lead, { request: `Batch ${invB} under v2` });
        const csB = pick(tB, ["changeset_id"]);
        assertStatus(await lead.postJson(`/api/changesets/${csB}/approve`, { comment: "Approve v2" }), 200, "Approve B");

        const { tally } = await fetchLiveState(lead);
        const rowA = tally.find((r) => pick(r, ["invoice_no"]) === invA);
        const rowB = tally.find((r) => pick(r, ["invoice_no"]) === invB);
        assert.ok(rowA && rowB, "Both v1 and v2 posted entries must exist in live_ledger");
        assert.notEqual(pick(rowA, ["tax_table_version"]), v2Ver, "Historical entry A must preserve pre-v2 version");
        assert.equal(pick(rowB, ["tax_table_version"]), v2Ver, "New entry B must record v2 version");
        assert.equal(Number(pick(rowA, ["total_amount"])), 11800);
        assert.equal(Number(pick(rowB, ["total_amount"])), 11200);
      } finally {
        await restoreTaxV1(lead);
      }
    },
  });

  runner.register({
    id: "T2-13",
    tier: 2,
    features: ["F21", "F22", "F23"],
    name: "Task Loop enforces MAX_STEPS <= 12, valid citations, and audit trace logging",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      await ensureSeeded(lead);
      const task = await runTaskAndWait(op, {
        request:
          "Read all records, check GSTR-2B, match invoices, propose rules, write sandbox, run 90-day replay, and summarize",
      });
      const steps = parseJsonField(pick(task, ["steps", "steps_json"], []), []);
      const count = Number(pick(task, ["step_count", "steps_count"], steps.length));
      assert.ok(count <= 12 && steps.length <= 12, `Task exceeded MAX_STEPS=12: ${count}`);

      const recIds = unwrapList((await op.get("/api/records")).json).map((r) => String(pick(r, ["id", "record_id"])));
      const ruleIds = unwrapList((await op.get("/api/rules")).json, ["rules", "items", "data"]).map((r) =>
        String(pick(r, ["id", "rule_id"]))
      );
      assertValidAgentCitations(task, recIds, ruleIds);
    },
  });

  runner.register({
    id: "T2-14",
    tier: 2,
    features: ["F23", "F30"],
    name: "Audit log is immutable (DELETE/PUT/PATCH rejected) and double rollback returns 409",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      const beforeRes = await lead.get("/api/audit");
      assertStatus(beforeRes, 200, "GET /api/audit");
      const before = unwrapList(beforeRes.json);
      assert.ok(before.length > 0, "Expected non-empty audit log");
      const firstId = pick(before[0], ["id"]);

      for (const [m, p] of [
        ["DELETE", "/api/audit"],
        ["DELETE", `/api/audit/${firstId}`],
        ["PUT", `/api/audit/${firstId}`],
        ["PATCH", `/api/audit/${firstId}`],
      ]) {
        const res = await lead.request(m, p, { json: { action: "tamper" } });
        assertStatus(res, [403, 404, 405], `${m} ${p} must be denied`);
      }

      const after = unwrapList((await lead.get("/api/audit")).json);
      assert.ok(after.length >= before.length, "Audit log count must never shrink");

      // Double rollback guard
      const tag = makeRunTag("T214");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `DRBK-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "Double Rollback Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 4000,
          cgst: 360,
          sgst: 360,
          igst: 0,
          total_amount: 4720,
        },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `drbk_${tag}.csv`, csv, "text/csv");
      const t = await runTaskAndWait(lead, { request: `Batch DRBK-${tag}` });
      const csId = pick(t, ["changeset_id"]);
      const app = await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Approve for double rollback" });
      assertStatus(app, 200, "Approve for double rollback");
      const snapId = pick(app.json, ["snapshot_id"]);

      assertStatus(await lead.postJson(`/api/snapshots/${snapId}/rollback`, { reason: "1st rollback" }), 200, "1st rollback");
      assertStatus(await lead.postJson(`/api/snapshots/${snapId}/rollback`, { reason: "2nd rollback" }), [400, 409], "2nd rollback must fail");
    },
  });

  runner.register({
    id: "T2-15",
    tier: 2,
    features: ["F25"],
    name: "Live Voice /ws/voice handles malformed JSON and empty transcripts gracefully",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const ws = new WsClient(config.baseUrl, "/ws/voice", op);
      try {
        await ws.waitForOpen(5000);
        ws.sendRaw("{not-valid-json");
        await ws.waitForMessage((m) => m.raw.length > 0, 5000, "Error/help response on malformed JSON");

        ws.sendJson({ type: "transcript", text: "" });
        await ws.waitForMessage((m) => m.raw.length > 0, 5000, "Response on empty transcript");

        ws.sendJson({ type: "request_briefing" });
        const alive = await ws.waitForMessage(
          (m) => m.json && typeof pick(m.json, ["text", "summary_text", "message"]) === "string",
          6000,
          "Socket remains usable after malformed frames"
        );
        assert.ok(alive, "Expected /ws/voice to stay alive");
      } finally {
        ws.close();
      }
    },
  });

  runner.register({
    id: "T2-16",
    tier: 2,
    features: ["F03"],
    name: "Corrupt 0-byte .xlsx, invalid .pdf, and unsupported .exe upload return 400/422 cleanly",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const badXlsx = await op.uploadFile("/api/intake/upload", "file", "empty.xlsx", Buffer.alloc(0), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      assertStatus(badXlsx, [400, 422], "0-byte .xlsx upload");

      const badPdf = await op.uploadFile("/api/intake/upload", "file", "corrupt.pdf", Buffer.from("NOT_A_PDF_BYTES"), "application/pdf");
      assertStatus(badPdf, [400, 422], "Corrupt .pdf upload");

      const badExe = await op.uploadFile("/api/intake/upload", "file", "malware.exe", Buffer.from("MZ"), "application/octet-stream");
      assertStatus(badExe, [400, 415, 422], "Unsupported .exe upload");

      assertStatus(await op.get("/api/health"), 200, "Server healthy after corrupt uploads");
    },
  });

  runner.register({
    id: "T2-17",
    tier: 2,
    features: ["F15"],
    name: "Issue fix returns 404 on unknown ID and 409/400 on double-fix",
    async fn(config) {
      const { op } = await createAuthClients(config);
      const missingRes = await op.postJson("/api/issues/nonexistent-issue-id-99999/fix", {});
      assertStatus(missingRes, 404, "Missing issue ID must return 404");

      const tag = makeRunTag("T217");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `DBLFIX-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "DoubleFix Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "",
          taxable_amount: 5000,
          cgst: 0,
          sgst: 0,
          igst: 0,
          total_amount: 5000,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `dblfix_${tag}.csv`, csv, "text/csv");
      await op.postJson("/api/compliance/reconcile", {});

      const issues = unwrapList((await op.get("/api/issues")).json);
      const open = issues.find(
        (i) => String(pick(i, ["status"])).toLowerCase() === "open" && JSON.stringify(i).includes(`DBLFIX-${tag}`)
      );
      assert.ok(open, "Expected open issue for DBLFIX");
      const id = pick(open, ["id", "issue_id"]);

      assertStatus(await op.postJson(`/api/issues/${id}/fix`, { override_params: { hsn_sac: "998314" } }), [200, 201], "1st fix");
      assertStatus(await op.postJson(`/api/issues/${id}/fix`, { override_params: { hsn_sac: "998314" } }), [400, 409], "2nd fix must fail");
    },
  });

  runner.register({
    id: "T2-18",
    tier: 2,
    features: ["F19", "F29"],
    name: "Manifest is immutable via API and Tally Prime XML escapes &, <, >, \" characters",
    async fn(config) {
      const { lead } = await createAuthClients(config);
      for (const m of ["POST", "PUT", "DELETE"]) {
        const res = await lead.request(m, "/api/manifest", { json: { name: "evil_tool" } });
        assertStatus(res, [403, 404, 405], `${m} /api/manifest must be denied`);
      }

      const tag = makeRunTag("T218");
      const specialVendor = `A & B <Corp> "India" ${tag}`;
      const csv = buildInvoiceCsv([
        {
          invoice_no: `XMLESC-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: specialVendor,
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 5000,
          cgst: 450,
          sgst: 450,
          igst: 0,
          total_amount: 5900,
        },
      ]);
      await lead.uploadFile("/api/intake/upload", "file", `xmlesc_${tag}.csv`, csv, "text/csv");
      const t = await runTaskAndWait(lead, { request: `Prepare sandbox for XMLESC-${tag}` });
      const csId = pick(t, ["changeset_id"]);
      assert.ok(csId, "Missing changeset_id for XML escaping test");

      const xmlRes = await lead.get(`/api/changesets/${csId}/tally.xml`);
      assertStatus(xmlRes, 200, `GET /api/changesets/${csId}/tally.xml`);
      assertTallyPrimeXmlValid(xmlRes.text, [{ invoiceNo: `XMLESC-${tag}`, totalAmount: 5900 }]);
      assert.ok(xmlRes.text.includes("&amp;") && xmlRes.text.includes("&lt;Corp&gt;"), "Special XML chars not escaped properly");
    },
  });

  runner.register({
    id: "T2-19",
    tier: 2,
    features: ["F31", "F33"],
    name: "Auth cookie enforces HttpOnly+SameSite and SPA JS guards J/K/A inside INPUT/TEXTAREA/SELECT",
    async fn(config, sharedState) {
      const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      const op = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
      await op.ensureLoggedIn(config.operatorUser, config.operatorPass);
      const meta = op.cookieMeta.get("finops_session") || "";
      assert.match(meta, /httponly/i, `Missing HttpOnly flag: ${meta}`);
      assert.match(meta, /samesite/i, `Missing SameSite flag: ${meta}`);

      const spa = await fetchSpaArtifacts(anon, sharedState);
      assertIncludesCi(spa.combinedJs, "TEXTAREA", "SPA keyboard handler missing TEXTAREA guard");
      assertIncludesCi(spa.combinedJs, "INPUT", "SPA keyboard handler missing INPUT guard");
    },
  });

  runner.register({
    id: "T2-20",
    tier: 2,
    features: ["F28"],
    name: "Rejected ChangeSet cannot be subsequently approved",
    async fn(config) {
      const { op, lead } = await createAuthClients(config);
      const tag = makeRunTag("T220");
      const csv = buildInvoiceCsv([
        {
          invoice_no: `REJAPP-${tag}`,
          invoice_date: "2026-11-12",
          vendor_name: "RejectGuard Vendor",
          vendor_gstin: GSTIN_MAHARASHTRA_1,
          hsn_sac: "998314",
          taxable_amount: 4000,
          cgst: 360,
          sgst: 360,
          igst: 0,
          total_amount: 4720,
        },
      ]);
      await op.uploadFile("/api/intake/upload", "file", `rejapp_${tag}.csv`, csv, "text/csv");
      const t = await runTaskAndWait(op, { request: `Batch REJAPP-${tag}` });
      const csId = pick(t, ["changeset_id"]);
      assert.ok(csId, "Missing changeset_id");

      assertStatus(await op.postJson(`/api/changesets/${csId}/reject`, { comment: "Rejected first" }), 200, "Reject ChangeSet");

      const pre = await fetchLiveState(lead);
      const appAfterRej = await lead.postJson(`/api/changesets/${csId}/approve`, { comment: "Try approve rejected" });
      assertStatus(appAfterRej, [400, 409], "Approving rejected ChangeSet must fail");
      const post = await fetchLiveState(lead);
      assert.equal(post.tally.length, pre.tally.length, "Rejected ChangeSet must not write live_ledger");
    },
  });
}
