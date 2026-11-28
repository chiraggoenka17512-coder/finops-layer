import assert from "node:assert/strict";
import { approxEqual, parseJsonField, pick, round2 } from "./assert.mjs";
import {
  GSTIN_CHARS,
  VALID_GSTIN_STATES,
  computeGstinCheckDigit,
  parseXlsxBuffer,
} from "./fixtures.mjs";

export function assertGstMath({
  taxable,
  ratePct,
  supplierState,
  companyState = "27",
  cgst,
  sgst,
  igst,
  total,
}) {
  const tax = round2((Number(taxable) * Number(ratePct)) / 100);
  const sState = String(supplierState).padStart(2, "0");
  const cState = String(companyState).padStart(2, "0");

  if (sState === cState) {
    const half = round2(tax / 2);
    approxEqual(cgst, half, 0.02, "Intra-state CGST");
    approxEqual(sgst, half, 0.02, "Intra-state SGST");
    approxEqual(igst, 0, 0.01, "Intra-state IGST must be 0");
  } else {
    approxEqual(cgst, 0, 0.01, "Inter-state CGST must be 0");
    approxEqual(sgst, 0, 0.01, "Inter-state SGST must be 0");
    approxEqual(igst, tax, 0.02, "Inter-state IGST");
  }

  const expectedTotal = round2(Number(taxable) + Number(cgst) + Number(sgst) + Number(igst));
  approxEqual(total, expectedTotal, 0.02, "GST invoice total");
}

export function assertGstinValid(gstin) {
  const s = String(gstin || "").toUpperCase();
  assert.match(
    s,
    /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/,
    `GSTIN "${s}" failed 15-char regex`
  );
  const stateCode = s.slice(0, 2);
  assert.ok(
    VALID_GSTIN_STATES.has(stateCode),
    `GSTIN "${s}" has invalid Indian state code "${stateCode}"`
  );
  const expectedDigit = computeGstinCheckDigit(s.slice(0, 14));
  assert.equal(
    s[14],
    expectedDigit,
    `GSTIN "${s}" check digit mismatch: expected '${expectedDigit}', got '${s[14]}'`
  );
  assert.ok(GSTIN_CHARS.includes(s[14]));
  return stateCode;
}

export function assertValidXlsx(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  assert.ok(b.length > 100, `XLSX buffer too small (${b.length} bytes)`);
  assert.equal(b[0], 0x50, "Expected ZIP PK header byte 0");
  assert.equal(b[1], 0x4b, "Expected ZIP PK header byte 1");
  assert.equal(b[2], 0x03, "Expected ZIP PK header byte 2");
  assert.equal(b[3], 0x04, "Expected ZIP PK header byte 3");
  return parseXlsxBuffer(b);
}

export function assertWorkbookMatchesProfile(
  xlsxBuf,
  { expectedHeaders = [], minRows = 1, expectedValues = [] } = {}
) {
  const parsed = assertValidXlsx(xlsxBuf);
  const allRows = parsed.sheets.flatMap((s) => s.rows);
  assert.ok(
    allRows.length >= minRows + 1,
    `Expected at least ${minRows + 1} rows (header + data), got ${allRows.length}`
  );

  if (expectedHeaders.length > 0) {
    const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const headerCandidates = parsed.sheets.map((s) => (s.headers || []).map(norm));
    const matchedSheet = headerCandidates.some((hdrs) =>
      expectedHeaders.every((exp) => {
        const ne = norm(exp);
        return hdrs.some((h) => h === ne || h.includes(ne) || ne.includes(h));
      })
    );
    assert.ok(
      matchedSheet,
      `Workbook headers ${JSON.stringify(parsed.sheets.map((s) => s.headers))} did not match expected profile headers ${JSON.stringify(expectedHeaders)}`
    );
  }

  if (expectedValues.length > 0) {
    const flatText = allRows
      .flat()
      .map((c) => String(c ?? ""))
      .join(" | ");
    for (const val of expectedValues) {
      assert.ok(
        flatText.includes(String(val)),
        `Expected workbook to contain "${val}", got snippet: ${flatText.slice(0, 400)}`
      );
    }
  }

  return parsed;
}

export function assertTallyPrimeXmlValid(xmlText, expectedVouchers = []) {
  assert.equal(typeof xmlText, "string", "Tally XML must be a string");
  assert.ok(xmlText.trim().length > 50, "Tally XML must be non-empty");

  const requiredTags = [
    "<ENVELOPE>",
    "</ENVELOPE>",
    "<BODY>",
    "</BODY>",
    "<IMPORTDATA>",
    "</IMPORTDATA>",
    "<REQUESTDESC>",
    "<REPORTNAME>Vouchers</REPORTNAME>",
    "<REQUESTDATA>",
    "<TALLYMESSAGE",
  ];
  for (const tag of requiredTags) {
    assert.ok(xmlText.includes(tag), `Tally Prime XML missing required tag: ${tag}`);
  }

  const badAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(xmlText);
  assert.equal(badAmp, false, "Tally Prime XML contains unescaped bare '&'");

  if (expectedVouchers.length > 0) {
    assert.ok(xmlText.includes("<VOUCHER"), "Expected <VOUCHER> blocks for non-empty vouchers");
    for (const v of expectedVouchers) {
      if (v.invoiceNo) {
        assert.ok(
          xmlText.includes(String(v.invoiceNo)),
          `Tally XML missing voucher invoiceNo "${v.invoiceNo}"`
        );
      }
      if (v.partyName) {
        assert.ok(
          xmlText.includes(String(v.partyName)),
          `Tally XML missing partyName "${v.partyName}"`
        );
      }
      if (v.totalAmount !== undefined) {
        const amtStr = Number(v.totalAmount).toFixed(2);
        const plainStr = String(Number(v.totalAmount));
        assert.ok(
          xmlText.includes(amtStr) || xmlText.includes(plainStr),
          `Tally XML missing totalAmount ${amtStr} / ${plainStr}`
        );
      }
    }
  }
}

function normalizeLedgerRow(row) {
  return {
    voucher_type: String(pick(row, ["voucher_type", "VoucherType", "type"], "")).toLowerCase(),
    party_name: String(pick(row, ["party_name", "PartyLedgerName", "vendor_name", "party"], "")),
    invoice_no: String(pick(row, ["invoice_no", "voucher_number", "reference"], "")),
    total_amount: round2(pick(row, ["total_amount", "amount", "total"], 0)),
    tax_table_version: String(pick(row, ["tax_table_version", "tax_version"], "")),
    ledger_code: String(pick(row, ["ledger_code", "account_code", "line_item"], "")),
  };
}

export function assertLiveLedgerSnapshotParity(snapshotBefore, ledgerAfterRollback) {
  assert.equal(
    ledgerAfterRollback.length,
    snapshotBefore.length,
    `Live ledger count mismatch after rollback: expected ${snapshotBefore.length}, got ${ledgerAfterRollback.length}`
  );
  const sortKey = (r) => `${r.invoice_no}|${r.party_name}|${r.voucher_type}|${r.total_amount}|${r.ledger_code}`;
  const normBefore = snapshotBefore.map(normalizeLedgerRow).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const normAfter = ledgerAfterRollback.map(normalizeLedgerRow).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  assert.deepEqual(normAfter, normBefore, "Live ledger rows differ from pre-snapshot state after rollback");
}

export function assertAuditTrailIntegrity(auditEvents, requiredActions = []) {
  assert.ok(Array.isArray(auditEvents) && auditEvents.length > 0, "Audit trail must be non-empty");
  for (const evt of auditEvents) {
    const actor = pick(evt, ["actor", "username"]);
    const action = pick(evt, ["action", "event_type"]);
    const timestamp = pick(evt, ["timestamp", "created_at"]);
    assert.ok(actor, `Audit event missing actor: ${JSON.stringify(evt)}`);
    assert.ok(action, `Audit event missing action: ${JSON.stringify(evt)}`);
    assert.ok(timestamp, `Audit event missing timestamp: ${JSON.stringify(evt)}`);
    assert.ok(!Number.isNaN(Date.parse(timestamp)), `Invalid audit timestamp: ${timestamp}`);
  }
  const actionsSeen = auditEvents.map((e) => String(pick(e, ["action", "event_type"], "")).toLowerCase());
  for (const req of requiredActions) {
    const needle = req.toLowerCase();
    assert.ok(
      actionsSeen.some((a) => a.includes(needle)),
      `Audit trail missing required action "${req}". Seen: ${[...new Set(actionsSeen)].join(", ")}`
    );
  }
}

export function assertValidAgentCitations(task, validRecordIds, validRuleIds) {
  const steps = parseJsonField(pick(task, ["steps", "steps_json"], []), []);
  assert.ok(Array.isArray(steps) && steps.length > 0, "Task must contain non-empty steps array");
  const validAll = new Set([...validRecordIds, ...validRuleIds]);
  let toolStepsChecked = 0;

  for (const step of steps) {
    const action = String(pick(step, ["action", "tool", "name"], "")).toLowerCase();
    if (!action || action === "done" || action === "final" || action === "think") continue;
    const status = String(pick(step, ["status", "decision"], "")).toLowerCase();
    if (status.includes("reject") || status.includes("retry") || status.includes("error")) continue;

    const recCites = parseJsonField(pick(step, ["cited_record_ids", "record_ids"], []), []) || [];
    const ruleCites = parseJsonField(pick(step, ["cited_rule_ids", "rule_ids"], []), []) || [];
    const genericCites = parseJsonField(pick(step, ["citations", "cited_ids", "evidence_refs"], []), []) || [];
    const allCites = [...recCites, ...ruleCites, ...genericCites].map(String).filter(Boolean);

    if (
      ["match_invoice", "propose_rule", "write_sandbox", "run_replay", "request_approval"].includes(action)
    ) {
      assert.ok(
        allCites.length > 0,
        `Agent step "${action}" must have non-empty SQLite citations: ${JSON.stringify(step)}`
      );
    }

    for (const cid of allCites) {
      assert.ok(
        validAll.has(cid),
        `Agent step "${action}" cited non-existent ID "${cid}" not found in /api/records or /api/rules`
      );
    }
    toolStepsChecked++;
  }
  assert.ok(toolStepsChecked > 0, "Expected at least 1 executed domain tool step in task trace");
}
