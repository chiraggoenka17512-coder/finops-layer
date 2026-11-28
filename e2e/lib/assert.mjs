import assert from "node:assert/strict";

export function pick(obj, keys, fallback = undefined) {
  if (!obj || typeof obj !== "object") return fallback;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      return obj[k];
    }
  }
  return fallback;
}

export const DEFAULT_LIST_KEYS = [
  "items",
  "data",
  "records",
  "rules",
  "issues",
  "changesets",
  "change_sets",
  "snapshots",
  "actions",
  "tasks",
  "events",
  "audit_events",
  "audit",
  "files",
  "vouchers",
  "line_items",
  "tax_tables",
  "entries",
  "gstr2b",
  "deadlines",
  "profiles",
  "format_profiles",
  "runs",
];

export function unwrapList(body, candidateKeys = DEFAULT_LIST_KEYS) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object") {
    for (const k of candidateKeys) {
      if (Array.isArray(body[k])) return body[k];
    }
  }
  assert.fail(
    `Expected array or wrapped list (${candidateKeys.slice(0, 8).join(", ")}...), got: ${JSON.stringify(body)?.slice(0, 300)}`
  );
}

export function parseJsonField(val, fallback = null) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    return JSON.parse(trimmed);
  }
  return val;
}

export function assertStatus(res, expected, label = "HTTP request") {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(res.status)) {
    const snippet = (res.text || "").replace(/\s+/g, " ").slice(0, 400);
    assert.fail(
      `${label}: expected HTTP ${allowed.join("|")}, got ${res.status} on ${res.url}; body=${snippet}`
    );
  }
}

export function assertIncludesCi(text, needle, label = "Text check") {
  const hay = String(text ?? "").toLowerCase();
  const n = String(needle ?? "").toLowerCase();
  if (!hay.includes(n)) {
    assert.fail(
      `${label}: expected "${needle}" (case-insensitive) in "${String(text ?? "").slice(0, 300)}"`
    );
  }
}

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function approxEqual(a, b, tol = 0.02, label = "Numeric comparison") {
  const na = Number(a);
  const nb = Number(b);
  assert.ok(
    Number.isFinite(na) && Number.isFinite(nb),
    `${label}: non-finite numbers (${a}, ${b})`
  );
  const diff = Math.abs(na - nb);
  assert.ok(
    diff <= tol,
    `${label}: expected ${na} ≈ ${nb} (diff=${diff.toFixed(4)} > tol=${tol})`
  );
}

export function isNonEmptyId(val) {
  return typeof val === "string" ? val.trim().length > 0 : Number.isInteger(val);
}
