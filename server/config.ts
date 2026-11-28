import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

export interface AppConfig {
  port: number;
  dataDir: string;
  frontendDist: string;
  watchDirs: string[];
  gmailSyncIntervalMins: number;
  voiceProvider: string;
  voiceApiKey: string;
  voiceModel: string;
  maxAgentSteps: number;
  sessionSecret: string;
  operatorUser: string;
  operatorPass: string;
  leadUser: string;
  leadPass: string;
  approvalAmountThreshold: number;
  llmProvider: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRedirectUri: string;
  whatsappVerifyToken: string;
  whatsappAppSecret: string;
  companyStateCode: string;
}

const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString("hex");

function envStr(key: string): string {
  const val = process.env[key];
  return typeof val === "string" ? val.trim() : "";
}

function envPositiveInt(key: string, fallback: number): number {
  const raw = envStr(key);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function envNonNegativeNumber(key: string, fallback: number): number {
  const raw = envStr(key);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loadConfig(): AppConfig {
  const dataDir = path.resolve(envStr("DATA_DIR") || "./data");
  const frontendDist = path.resolve(envStr("FRONTEND_DIST") || "./dist");

  const rawWatch = envStr("WATCH_DIRS");
  const watchDirs = rawWatch
    ? rawWatch
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => path.resolve(p))
    : [path.resolve(dataDir, "watch")];

  const llmApiKey = envStr("LLM_API_KEY");
  const voiceApiKey = envStr("VOICE_API_KEY") || llmApiKey;

  return {
    port: envPositiveInt("PORT", 3000),
    dataDir,
    frontendDist,
    watchDirs,
    gmailSyncIntervalMins: envNonNegativeNumber("GMAIL_SYNC_INTERVAL_MINS", 15),
    voiceProvider: (envStr("VOICE_PROVIDER") || "browser").toLowerCase(),
    voiceApiKey,
    voiceModel: envStr("VOICE_MODEL"),
    maxAgentSteps: envPositiveInt("MAX_AGENT_STEPS", 12),
    sessionSecret: envStr("SESSION_SECRET") || EPHEMERAL_SESSION_SECRET,
    operatorUser: envStr("OPERATOR_USER") || "operator",
    operatorPass: envStr("OPERATOR_PASS"),
    leadUser: envStr("LEAD_USER") || "lead",
    leadPass: envStr("LEAD_PASS"),
    approvalAmountThreshold: envNonNegativeNumber("APPROVAL_AMOUNT_THRESHOLD", 50000),
    llmProvider: (envStr("LLM_PROVIDER") || "scripted").toLowerCase(),
    llmBaseUrl: envStr("LLM_BASE_URL") || "https://api.openai.com/v1",
    llmApiKey,
    llmModel: envStr("LLM_MODEL") || "gpt-4o-mini",
    gmailClientId: envStr("GMAIL_CLIENT_ID"),
    gmailClientSecret: envStr("GMAIL_CLIENT_SECRET"),
    gmailRedirectUri:
      envStr("GMAIL_REDIRECT_URI") || "http://localhost:3000/api/intake/gmail/callback",
    whatsappVerifyToken: envStr("WHATSAPP_VERIFY_TOKEN") || "finops-verify-token",
    whatsappAppSecret: envStr("WHATSAPP_APP_SECRET"),
    companyStateCode: (envStr("COMPANY_STATE_CODE") || "27").padStart(2, "0"),
  };
}
