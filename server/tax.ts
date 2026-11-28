import type { FinopsDb } from "./db.ts";
import { round2 } from "./formats.ts";

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const VALID_GSTIN_STATES = new Set([
  ...Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, "0")),
  "97",
]);

export interface GstinValidationResult {
  valid: boolean;
  gstin: string;
  state_code: string;
  error?: string;
}

export function computeGstinCheckDigit(prefix14: string): string {
  const s = prefix14.toUpperCase();
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const val = GSTIN_CHARS.indexOf(s[i]);
    if (val < 0) return "";
    const factor = i % 2 === 0 ? 1 : 2;
    const prod = val * factor;
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  const rem = sum % 36;
  const checkVal = (36 - rem) % 36;
  return GSTIN_CHARS[checkVal];
}

export function validateGstin(rawGstin: string): GstinValidationResult {
  const gstin = String(rawGstin || "").trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin)) {
    return {
      valid: false,
      gstin,
      state_code: gstin.slice(0, 2),
      error: "GSTIN must match 15-character Indian GSTIN format",
    };
  }
  const stateCode = gstin.slice(0, 2);
  if (!VALID_GSTIN_STATES.has(stateCode)) {
    return {
      valid: false,
      gstin,
      state_code: stateCode,
      error: `Invalid Indian state code "${stateCode}"`,
    };
  }
  const expected = computeGstinCheckDigit(gstin.slice(0, 14));
  if (gstin[14] !== expected) {
    return {
      valid: false,
      gstin,
      state_code: stateCode,
      error: `Invalid GSTIN checksum: expected '${expected}', got '${gstin[14]}'`,
    };
  }
  return { valid: true, gstin, state_code: stateCode };
}

export interface TaxLookupResult {
  status: "ok" | "hold";
  found: boolean;
  hsn_sac: string;
  description: string;
  rate_pct: number;
  gst_rate: number;
  taxable_amount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total_amount: number;
  place_of_supply: string;
  state_code: string;
  gstin_valid: boolean;
  valid: boolean;
  gstin_error?: string;
  tax_table_version: string;
  version: string;
  tax_notification: string;
  notification_ref: string;
  hold_reason: string;
}

export function getActiveTaxTable(db: FinopsDb): {
  id: string;
  version: string;
  effective_date: string;
  source_notification: string;
} | null {
  const row = db.conn
    .prepare(
      "SELECT id, version, effective_date, source_notification FROM tax_tables WHERE active = 1 LIMIT 1"
    )
    .get() as
    | { id: string; version: string; effective_date: string; source_notification: string }
    | undefined;
  return row ?? null;
}

export function lookupTaxRate(
  db: FinopsDb,
  params: {
    hsn_sac: string;
    amount: number;
    supplier_gstin?: string;
    place_of_supply?: string;
    companyStateCode: string;
  }
): TaxLookupResult {
  const hsn = String(params.hsn_sac || "").trim();
  const amount = round2(Number(params.amount || 0));
  const companyState = String(params.companyStateCode || "27").padStart(2, "0");

  const gstinCheck = params.supplier_gstin
    ? validateGstin(params.supplier_gstin)
    : { valid: true, gstin: "", state_code: params.place_of_supply || companyState };

  const placeOfSupply = (
    params.place_of_supply ||
    (gstinCheck.state_code && /^\d{2}$/.test(gstinCheck.state_code) ? gstinCheck.state_code : companyState)
  ).padStart(2, "0");

  const activeTable = getActiveTaxTable(db);
  const version = activeTable?.version || "v1";

  if (!hsn) {
    return {
      status: "hold",
      found: false,
      hsn_sac: "",
      description: "",
      rate_pct: 0,
      gst_rate: 0,
      taxable_amount: amount,
      cgst: 0,
      sgst: 0,
      igst: 0,
      total_amount: amount,
      place_of_supply: placeOfSupply,
      state_code: placeOfSupply,
      gstin_valid: gstinCheck.valid,
      valid: gstinCheck.valid,
      gstin_error: gstinCheck.error,
      tax_table_version: version,
      version,
      tax_notification: activeTable?.source_notification || "",
      notification_ref: activeTable?.source_notification || "",
      hold_reason: "Missing HSN/SAC code — held for review without guessing GST rate",
    };
  }

  let rateRow = activeTable
    ? (db.conn
        .prepare(
          `SELECT hsn_sac, description, rate_pct, effective_date, notification_ref, version
           FROM gst_rates WHERE tax_table_id = ? AND hsn_sac = ?`
        )
        .get(activeTable.id, hsn) as
        | {
            hsn_sac: string;
            description: string;
            rate_pct: number;
            effective_date: string;
            notification_ref: string;
            version: string;
          }
        | undefined)
    : undefined;

  // Allow 4-digit prefix match if exact 6-digit HSN isn't in a compact schedule, or vice versa (e.g., 8471 <-> 847130)
  if (!rateRow && activeTable && hsn.length >= 4) {
    rateRow = db.conn
      .prepare(
        `SELECT hsn_sac, description, rate_pct, effective_date, notification_ref, version
         FROM gst_rates
         WHERE tax_table_id = ? AND (hsn_sac = ? OR hsn_sac LIKE ?)
         ORDER BY LENGTH(hsn_sac) ASC LIMIT 1`
      )
      .get(activeTable.id, hsn.slice(0, 4), `${hsn}%`) as
      | {
          hsn_sac: string;
          description: string;
          rate_pct: number;
          effective_date: string;
          notification_ref: string;
          version: string;
        }
      | undefined;
  }

  if (!rateRow) {
    return {
      status: "hold",
      found: false,
      hsn_sac: hsn,
      description: "",
      rate_pct: 0,
      gst_rate: 0,
      taxable_amount: amount,
      cgst: 0,
      sgst: 0,
      igst: 0,
      total_amount: amount,
      place_of_supply: placeOfSupply,
      state_code: placeOfSupply,
      gstin_valid: gstinCheck.valid,
      valid: gstinCheck.valid,
      gstin_error: gstinCheck.error,
      tax_table_version: version,
      version,
      tax_notification: activeTable?.source_notification || "",
      notification_ref: activeTable?.source_notification || "",
      hold_reason: `Unknown HSN/SAC "${hsn}" in active tax schedule ${version} — held without guessing GST rate`,
    };
  }

  const ratePct = Number(rateRow.rate_pct);
  const totalTax = round2((amount * ratePct) / 100);
  const isIntra = placeOfSupply === companyState;
  const cgst = isIntra ? round2(totalTax / 2) : 0;
  const sgst = isIntra ? round2(totalTax / 2) : 0;
  const igst = isIntra ? 0 : totalTax;
  const totalAmount = round2(amount + cgst + sgst + igst);
  const notif = rateRow.notification_ref || activeTable?.source_notification || "CBIC GST Schedule";

  return {
    status: gstinCheck.valid ? "ok" : "hold",
    found: true,
    hsn_sac: hsn,
    description: rateRow.description,
    rate_pct: ratePct,
    gst_rate: ratePct,
    taxable_amount: amount,
    cgst,
    sgst,
    igst,
    total_amount: totalAmount,
    place_of_supply: placeOfSupply,
    state_code: placeOfSupply,
    gstin_valid: gstinCheck.valid,
    valid: gstinCheck.valid,
    gstin_error: gstinCheck.error,
    tax_table_version: version,
    version,
    tax_notification: notif,
    notification_ref: notif,
    hold_reason: gstinCheck.valid ? "" : gstinCheck.error || "Invalid supplier GSTIN",
  };
}

export function listTaxTables(db: FinopsDb) {
  const tables = db.conn
    .prepare(
      "SELECT id, version, effective_date, source_notification, active, created_at FROM tax_tables ORDER BY active DESC, created_at DESC"
    )
    .all() as Array<{
    id: string;
    version: string;
    effective_date: string;
    source_notification: string;
    active: number;
    created_at: string;
  }>;

  const rateStmt = db.conn.prepare(
    "SELECT id, hsn_sac, description, rate_pct, effective_date, notification_ref FROM gst_rates WHERE tax_table_id = ? ORDER BY rate_pct ASC, hsn_sac ASC"
  );

  return tables.map((t) => ({
    ...t,
    active: Boolean(t.active),
    rules: rateStmt.all(t.id),
  }));
}
