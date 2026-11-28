import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { ApiClient } from "./client.mjs";
import { parseJsonField, pick, unwrapList } from "./assert.mjs";
import {
  FIXTURES_DIR,
  GSTIN_KARNATAKA_1,
  GSTIN_MAHARASHTRA_1,
  GSTIN_MAHARASHTRA_2,
  buildGstRatesV2Payload,
  buildGstr2bPayload,
  buildInvoiceCsv,
  buildInvoiceJson,
  buildInvoiceTxt,
  buildMinimalPdf,
  buildTallyPrimeXml,
  buildTempLockFile,
  buildWhatsAppWebhookBody,
  buildXlsxBuffer,
  computeGstinCheckDigit,
  makeInvalidChecksumGstin,
  makeInvalidStateGstin,
  makeMalformedGstin,
  makeValidGstin,
  parseXlsxBuffer,
  signWhatsAppPayload,
} from "./fixtures.mjs";
import {
  assertGstMath,
  assertGstinValid,
  assertTallyPrimeXmlValid,
  assertWorkbookMatchesProfile,
} from "./domain_verify.mjs";

export class TestRunner {
  constructor() {
    this.tests = [];
  }

  register({ id, tier, features, name, fn }) {
    assert.ok(id && typeof id === "string", "Test must have string id");
    assert.ok([1, 2, 3, 4].includes(tier), `Invalid tier ${tier} for ${id}`);
    assert.ok(Array.isArray(features) && features.length > 0, `Test ${id} missing features`);
    assert.ok(name && typeof name === "string", `Test ${id} missing name`);
    assert.equal(typeof fn, "function", `Test ${id} fn must be function`);
    if (this.tests.some((t) => t.id === id)) {
      throw new Error(`Duplicate test ID registered: ${id}`);
    }
    this.tests.push({ id, tier, features, name, fn });
  }

  select(tiers) {
    const allowed = new Set(tiers);
    return this.tests.filter((t) => allowed.has(t.tier));
  }

  async runOfflineValidation(config) {
    console.log("=== finops-layer E2E Offline Validation (--validate / --dry-run) ===");

    // 1. Node v24 built-ins check
    const major = Number(process.versions.node.split(".")[0]);
    assert.ok(major >= 24, `Expected Node >= 24, found ${process.version}`);
    assert.equal(typeof fetch, "function", "Global fetch missing");
    assert.equal(typeof WebSocket, "function", "Global WebSocket missing");
    assert.equal(typeof Headers.prototype.getSetCookie, "function", "Headers.getSetCookie missing");
    assert.equal(typeof FormData, "function", "Global FormData missing");
    assert.equal(typeof Blob, "function", "Global Blob missing");
    assert.equal(typeof AbortSignal.timeout, "function", "AbortSignal.timeout missing");
    console.log(`[OK] Runtime Node ${process.version} built-ins verified`);

    // 2. Test inventory uniqueness & metadata check
    const selected = this.select(config.tiers);
    assert.ok(this.tests.length >= 68, `Expected >= 68 registered tests, found ${this.tests.length}`);
    assert.ok(selected.length > 0, `No tests matched tiers ${config.tiers.join(",")}`);
    console.log(`[OK] Registered ${this.tests.length} unique tests (${selected.length} selected for tiers [${config.tiers.join(",")}])`);

    // 3. Static fixture validation
    const expectedFiles = [
      "gst_rates_v2.json",
      "gst_rates_v1_restore.json",
      "sample_ap.csv",
      "sample_gstr2b.json",
      "sample_tally.xml",
    ];
    for (const file of expectedFiles) {
      const full = path.join(FIXTURES_DIR, file);
      const raw = await fs.readFile(full, "utf8");
      assert.ok(raw.trim().length > 0, `Static fixture ${file} is empty`);
      if (file.endsWith(".json")) {
        const parsed = JSON.parse(raw);
        assert.ok(parsed && typeof parsed === "object", `Invalid JSON in ${file}`);
      } else if (file.endsWith(".xml")) {
        assertTallyPrimeXmlValid(raw);
      }
    }
    console.log(`[OK] Static fixtures validated (${expectedFiles.length} files in e2e/fixtures/)`);

    // 4. GSTIN Mod-36 self-tests
    assert.equal(computeGstinCheckDigit("27AAACT2727Q1Z"), "W");
    assert.equal(computeGstinCheckDigit("27AAACR5055K1Z"), "7");
    assert.equal(assertGstinValid(GSTIN_MAHARASHTRA_1), "27");
    assert.equal(assertGstinValid(GSTIN_MAHARASHTRA_2), "27");
    assert.equal(assertGstinValid(GSTIN_KARNATAKA_1), "29");
    assert.throws(() => assertGstinValid(makeInvalidChecksumGstin(GSTIN_MAHARASHTRA_1)));
    assert.throws(() => assertGstinValid(makeInvalidStateGstin()));
    assert.throws(() => assertGstinValid(makeMalformedGstin()));
    const dynGstin = makeValidGstin({ stateCode: "33", pan: "AAACC1234F" });
    assert.equal(assertGstinValid(dynGstin), "33");
    console.log("[OK] GSTIN Mod-36 checksum & state code self-tests passed");

    // 5. GST Math self-tests
    assertGstMath({
      taxable: 10000,
      ratePct: 18,
      supplierState: "27",
      companyState: "27",
      cgst: 900,
      sgst: 900,
      igst: 0,
      total: 11800,
    });
    assertGstMath({
      taxable: 10000,
      ratePct: 18,
      supplierState: "29",
      companyState: "27",
      cgst: 0,
      sgst: 0,
      igst: 1800,
      total: 11800,
    });
    assert.throws(() =>
      assertGstMath({
        taxable: 10000,
        ratePct: 18,
        supplierState: "29",
        companyState: "27",
        cgst: 900,
        sgst: 900,
        igst: 0,
        total: 11800,
      })
    );
    console.log("[OK] GST intra-state CGST/SGST vs inter-state IGST math self-tests passed");

    // 6. Central-Directory ZIP/XLSX roundtrip (both standard & streaming data-descriptor bit 0x0008)
    const sampleRows = [
      ["INV-1001", "2026-11-01", "A & B <Tech>", GSTIN_MAHARASHTRA_1, "998314", 10000, 900, 900, 0, 11800, "5100", "TECH"],
      ["INV-1002", "2026-11-02", "CloudScale IN", GSTIN_KARNATAKA_1, "998314", 20000, 0, 0, 3600, 23600, "5110", "OPS"],
    ];
    const headers = [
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
    ];
    for (const dd of [false, true]) {
      const xlsxBuf = buildXlsxBuffer(
        [{ name: "AP_Invoices", headers, rows: sampleRows }],
        { useDataDescriptor: dd }
      );
      const parsed = parseXlsxBuffer(xlsxBuf);
      assert.equal(parsed.sheets[0].name, "AP_Invoices");
      assert.equal(parsed.sheets[0].rows.length, 3);
      assert.equal(parsed.sheets[0].rows[1][2], "A & B <Tech>");
      assert.equal(parsed.sheets[0].rows[2][8], 3600);
      assertWorkbookMatchesProfile(xlsxBuf, {
        expectedHeaders: ["Invoice No", "Vendor GSTIN", "HSN/SAC", "Total Amount"],
        minRows: 2,
        expectedValues: ["INV-1001", "A & B <Tech>", "23600"],
      });
    }
    console.log("[OK] OOXML .xlsx builder & Central-Directory ZIP reader (incl. bit 0x0008) passed");

    // 7. Minimal PDF xref offset verification & CSV/TXT/JSON/Lock/XML/GSTR2B/HMAC self-tests
    const pdfBuf = buildMinimalPdf(["INVOICE: INV-PDF-1", "VENDOR: Acme (India)", "TOTAL: 11800"]);
    const pdfText = pdfBuf.toString("utf8");
    assert.ok(pdfText.startsWith("%PDF-1.4\n"), "PDF header check failed");
    const xrefIdx = pdfText.indexOf("xref\n");
    assert.ok(xrefIdx > 0, "PDF missing xref");
    assert.ok(pdfText.includes(`startxref\n${xrefIdx}\n%%EOF`), "PDF startxref byte offset mismatch");
    for (let objId = 1; objId <= 5; objId++) {
      const expectedOffset = Buffer.byteLength(pdfText.slice(0, pdfText.indexOf(`${objId} 0 obj\n`)), "utf8");
      assert.ok(
        pdfText.includes(`${String(expectedOffset).padStart(10, "0")} 00000 n \n`),
        `PDF xref offset mismatch for object ${objId}`
      );
    }

    const tallyXml = buildTallyPrimeXml([
      {
        invoice_no: "INV-XML-1",
        invoice_date: "2026-11-12",
        vendor_name: 'A & B <Corp> "India"',
        vendor_gstin: GSTIN_MAHARASHTRA_1,
        hsn_sac: "998314",
        taxable_amount: 10000,
        cgst: 900,
        sgst: 900,
        igst: 0,
        total_amount: 11800,
      },
    ]);
    assertTallyPrimeXmlValid(tallyXml, [
      { invoiceNo: "INV-XML-1", partyName: "A &amp; B &lt;Corp&gt; &quot;India&quot;", totalAmount: 11800 },
    ]);

    const csvBuf = buildInvoiceCsv([{ invoice_no: "INV-1", vendor_name: 'Acme, "Pvt" Ltd' }]);
    assert.ok(csvBuf.toString("utf8").includes('"Acme, ""Pvt"" Ltd"'), "CSV RFC-4180 escaping failed");
    assert.ok(buildInvoiceTxt({ invoice_no: "INV-1", invoice_date: "2026-11-01", vendor_name: "Acme", vendor_gstin: GSTIN_MAHARASHTRA_1, hsn_sac: "998314", taxable_amount: 1000, total_amount: 1180 }).toString("utf8").includes("INVOICE: INV-1"));
    assert.ok(JSON.parse(buildInvoiceJson([{ invoice_no: "INV-1" }]).toString("utf8")).invoices.length === 1);
    assert.equal(buildTempLockFile("AP_Ledger.xlsx").filename, "~$AP_Ledger.xlsx");
    assert.equal(buildGstRatesV2Payload().rules[0].rate_pct, 12);
    assert.equal(buildGstr2bPayload({ period: "2026-11", entries: [] }).period, "2026-11");

    const waBody = JSON.stringify(buildWhatsAppWebhookBody({ invoiceText: "INV-WA-1 10000" }));
    const sig = signWhatsAppPayload(waBody, "secret123");
    assert.match(sig, /^sha256=[0-9a-f]{64}$/);
    console.log("[OK] PDF xref offsets, Tally Prime XML escaping, CSV/TXT/JSON/Lock & WhatsApp HMAC passed");

    // 8. Client Cookie jar, tamper & helper self-tests
    const client = new ApiClient(config.baseUrl);
    client._ingestSetCookies(["finops_session=abc123.sigxyz; HttpOnly; SameSite=Lax; Path=/"]);
    assert.equal(client.cookieHeader(), "finops_session=abc123.sigxyz");
    const tampered = client.cloneWithTamperedCookie("finops_session");
    assert.notEqual(tampered.cookieHeader(), client.cookieHeader());
    client._ingestSetCookies(["finops_session=; Max-Age=0; Path=/"]);
    assert.equal(client.cookieHeader(), "");
    assert.equal(pick({ a: null, b: 42 }, ["a", "b"]), 42);
    assert.deepEqual(unwrapList({ records: [1, 2] }), [1, 2]);
    assert.deepEqual(parseJsonField('{"ok":true}'), { ok: true });
    console.log("[OK] ApiClient cookie jar, tamper clone & assertion helpers passed");

    // 9. Print test inventory table
    console.log(`\nPlanned Test Inventory (${selected.length} tests):`);
    for (const t of selected) {
      console.log(`  [Tier ${t.tier}] ${t.id.padEnd(6)} (${t.features.join(",")}) — ${t.name}`);
    }
    console.log("\nOffline validation PASSED (0 errors).");
    return 0;
  }

  async runLive(config) {
    const selected = this.select(config.tiers);
    console.log("=== finops-layer Opaque-Box E2E Suite ===");
    console.log(`Target Base URL : ${config.baseUrl}`);
    console.log(`Watch Directory : ${config.watchDir}`);
    console.log(`Selected Tiers  : [${config.tiers.join(", ")}] (${selected.length} tests)`);

    // Pre-flight GET /api/health
    const probe = new ApiClient(config.baseUrl, { defaultTimeoutMs: Math.min(config.timeoutMs, 8000) });
    try {
      const health = await probe.get("/api/health");
      if (health.status !== 200) {
        console.error(
          `[ERROR] Pre-flight GET /api/health returned HTTP ${health.status}: ${health.text.slice(0, 300)}`
        );
        return 2;
      }
      console.log(`[PRE-FLIGHT OK] /api/health -> 200 ${health.text.slice(0, 200)}`);
    } catch (err) {
      console.error(
        `[ERROR] Server unreachable at ${config.baseUrl}/api/health: ${err?.cause?.code || err.message}`
      );
      return 2;
    }

    const sharedState = { config };
    let passed = 0;
    let failed = 0;
    const failures = [];
    const startedAt = Date.now();

    for (const test of selected) {
      const t0 = Date.now();
      try {
        await test.fn(config, sharedState);
        const ms = Date.now() - t0;
        passed++;
        console.log(`[PASS] ${test.id} (${ms}ms) — ${test.name}`);
      } catch (err) {
        const ms = Date.now() - t0;
        failed++;
        const msg = err?.message || String(err);
        failures.push({ id: test.id, name: test.name, msg });
        console.error(`[FAIL] ${test.id} (${ms}ms) — ${test.name}`);
        console.error(`       ${msg.split("\n").join("\n       ")}`);
      }
    }

    const totalMs = Date.now() - startedAt;
    console.log("\n=== E2E Summary ===");
    console.log(`Total: ${selected.length} | Passed: ${passed} | Failed: ${failed} | Duration: ${totalMs}ms`);
    if (failures.length > 0) {
      console.error("Failed tests:");
      for (const f of failures) {
        console.error(`  - ${f.id}: ${f.name} -> ${f.msg.slice(0, 250)}`);
      }
    }

    return failed === 0 && passed > 0 ? 0 : 1;
  }
}
