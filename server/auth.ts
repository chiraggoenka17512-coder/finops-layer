import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "./config.ts";
import type { FinopsDb } from "./db.ts";

export type Role = "finance_operator" | "finance_lead";

export interface AuthUser {
  username: string;
  role: Role;
}

export interface SessionClaims {
  username: string;
  role: Role;
  exp: number;
}

export const SESSION_COOKIE_NAME = "finops_session";
export const SESSION_TTL_SECS = 86_400;

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function hashPasswordScrypt(password: string, salt?: string): { hash: string; salt: string } {
  const s = salt || crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, s, 32).toString("hex");
  return { hash: derived, salt: s };
}

export function verifyPasswordScrypt(password: string, expectedHash: string, salt: string): boolean {
  const { hash } = hashPasswordScrypt(password, salt);
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(expectedHash, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function constantTimeStrEq(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function signSessionToken(
  secret: string,
  username: string,
  role: Role,
  ttlSecs = SESSION_TTL_SECS
): string {
  const claims: SessionClaims = {
    username,
    role,
    exp: Math.floor(Date.now() / 1000) + ttlSecs,
  };
  const payloadHex = Buffer.from(JSON.stringify(claims), "utf8").toString("hex");
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(payloadHex, "utf8")
    .digest("hex");
  return `${payloadHex}.${sigHex}`;
}

export function verifySessionToken(secret: string, token: string): SessionClaims | null {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadHex, sigHex] = parts;
  if (!/^[0-9a-f]+$/i.test(payloadHex) || !/^[0-9a-f]+$/i.test(sigHex)) return null;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(payloadHex, "utf8")
    .digest();
  const providedSig = Buffer.from(sigHex, "hex");
  if (expectedSig.length !== providedSig.length) return null;
  if (!crypto.timingSafeEqual(expectedSig, providedSig)) return null;

  try {
    const claims = JSON.parse(Buffer.from(payloadHex, "hex").toString("utf8")) as SessionClaims;
    if (
      !claims.username ||
      (claims.role !== "finance_operator" && claims.role !== "finance_lead") ||
      typeof claims.exp !== "number" ||
      claims.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export function extractCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

export function extractTokenFromRequest(req: IncomingMessage | Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookieToken = extractCookie(req.headers.cookie, SESSION_COOKIE_NAME);
  if (cookieToken) return cookieToken;

  // Allow WebSocket query param fallback for iframe environments where cookies may be restricted
  if (req.url && req.url.includes("?")) {
    try {
      const parsed = new URL(req.url, "http://localhost");
      const qTok = parsed.searchParams.get("token");
      if (qTok) return qTok;
    } catch {
      // ignore invalid URL
    }
  }
  return null;
}

export function isAuthConfigured(config: AppConfig, db: FinopsDb): boolean {
  if (config.leadPass || config.operatorPass) return true;
  const row = db.conn
    .prepare("SELECT COUNT(*) AS cnt FROM app_credentials")
    .get() as { cnt: number };
  return row.cnt > 0;
}

export function authenticateUser(
  config: AppConfig,
  db: FinopsDb,
  username: string,
  password: string
): AuthUser | null {
  if (!username || !password) return null;

  // Configured environment credentials always take precedence
  if (config.leadPass && constantTimeStrEq(username, config.leadUser) && constantTimeStrEq(password, config.leadPass)) {
    return { username: config.leadUser, role: "finance_lead" };
  }
  if (
    config.operatorPass &&
    constantTimeStrEq(username, config.operatorUser) &&
    constantTimeStrEq(password, config.operatorPass)
  ) {
    return { username: config.operatorUser, role: "finance_operator" };
  }

  // Persisted first-run claimed credentials (scrypt-hashed)
  const stored = db.conn
    .prepare("SELECT username, role, password_hash, salt FROM app_credentials WHERE username = ?")
    .get(username) as
    | { username: string; role: Role; password_hash: string; salt: string }
    | undefined;
  if (stored && verifyPasswordScrypt(password, stored.password_hash, stored.salt)) {
    return { username: stored.username, role: stored.role };
  }

  return null;
}

export function buildSessionCookie(req: Request, token: string, maxAgeSecs = SESSION_TTL_SECS): string {
  const isHttps =
    req.secure ||
    String(req.headers["x-forwarded-proto"] || "")
      .toLowerCase()
      .includes("https");
  if (isHttps) {
    return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAgeSecs}`;
  }
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSecs}`;
}

export function createAuthMiddleware(config: AppConfig) {
  return function requireAuth(req: Request, res: Response, next: NextFunction) {
    const token = extractTokenFromRequest(req);
    if (!token) {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    const claims = verifySessionToken(config.sessionSecret, token);
    if (!claims) {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    req.user = { username: claims.username, role: claims.role };
    next();
  };
}

export function requireLead(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: "authentication required" });
    return;
  }
  if (req.user.role !== "finance_lead") {
    res.status(403).json({ error: "finance_lead role required" });
    return;
  }
  next();
}
