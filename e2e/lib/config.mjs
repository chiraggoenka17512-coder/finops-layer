import path from "node:path";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const E2E_DIR = path.resolve(LIB_DIR, "..");

export function printUsage() {
  console.log(`finops-layer Opaque-Box E2E Test Runner (Node.js v24 ESM, zero deps)

Usage:
  node e2e/run_e2e.mjs [options]

Options:
  --tier <1|2|3|4|all>   Comma-separated tiers to run (default: all)
  --base-url <url>       Target server URL (default: $BASE_URL or http://localhost:8080)
  --watch-dir <path>     Target WATCH_DIRS folder (default: $WATCH_DIR or ../data/watch)
  --timeout-ms <ms>      Default HTTP request timeout in ms (default: 15000)
  --validate             Run offline self-checks and inventory check without server
  --dry-run              Alias for --validate (prints selected test inventory)
  --help, -h             Show this help message and exit 0

Environment Variables:
  BASE_URL                   Target server base URL
  WATCH_DIR                  Local watch folder path
  OPERATOR_USER / _PASS      finance_operator credentials (default: operator / operator123)
  LEAD_USER / _PASS          finance_lead credentials (default: lead / lead123)
  APPROVAL_AMOUNT_THRESHOLD  Operator threshold (default: 50000)
  COMPANY_STATE_CODE         2-digit GST state code (default: 27)
  WHATSAPP_VERIFY_TOKEN      Webhook verify token (default: finops-verify-token)
  WHATSAPP_APP_SECRET        Optional Meta app secret for X-Hub-Signature-256
`);
}

export function parseTiers(raw) {
  const val = String(raw || "all").trim().toLowerCase();
  if (val === "all") return [1, 2, 3, 4];
  const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid --tier value: "${raw}". Expected 1|2|3|4|all.`);
  }
  const set = new Set();
  for (const part of parts) {
    if (part === "all") {
      [1, 2, 3, 4].forEach((t) => set.add(t));
      continue;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1 || n > 4) {
      throw new Error(`Invalid --tier value: "${part}". Expected 1, 2, 3, 4, or all.`);
    }
    set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

export function parseCliAndEnv(argv = process.argv.slice(2), env = process.env) {
  let tierArg = "all";
  let baseUrl = env.BASE_URL || "http://localhost:8080";
  let watchDir = env.WATCH_DIR || path.resolve(E2E_DIR, "../data/watch");
  let timeoutMs = Number(env.E2E_TIMEOUT_MS || 15000);
  let validate = false;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--validate") {
      validate = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--tier" || arg.startsWith("--tier=")) {
      const v = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (v === undefined) throw new Error("Missing value for --tier");
      tierArg = v;
    } else if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      const v = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (!v) throw new Error("Missing value for --base-url");
      baseUrl = v;
    } else if (arg === "--watch-dir" || arg.startsWith("--watch-dir=")) {
      const v = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (!v) throw new Error("Missing value for --watch-dir");
      watchDir = v;
    } else if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      const v = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --timeout-ms value: "${v}"`);
      }
      timeoutMs = Math.trunc(n);
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  const tiers = parseTiers(tierArg);
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");

  return {
    help,
    validate: validate || dryRun,
    dryRun,
    tiers,
    baseUrl: normalizedBaseUrl,
    watchDir: path.resolve(watchDir),
    timeoutMs,
    operatorUser: env.OPERATOR_USER || "operator",
    operatorPass: env.OPERATOR_PASS || "operator123",
    leadUser: env.LEAD_USER || "lead",
    leadPass: env.LEAD_PASS || "lead123",
    approvalAmountThreshold: Number(env.APPROVAL_AMOUNT_THRESHOLD || 50000),
    companyStateCode: String(env.COMPANY_STATE_CODE || "27").padStart(2, "0"),
    whatsappVerifyToken: env.WHATSAPP_VERIFY_TOKEN || "finops-verify-token",
    whatsappAppSecret: env.WHATSAPP_APP_SECRET || "",
  };
}
