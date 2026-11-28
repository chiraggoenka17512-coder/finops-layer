import assert from "node:assert/strict";
import { assertStatus } from "./assert.mjs";

export class ApiClient {
  constructor(baseUrl, { defaultTimeoutMs = 15000 } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.cookies = new Map();
    this.cookieMeta = new Map();
    this.lastSetCookies = [];
  }

  _ingestSetCookies(setCookieHeaders) {
    this.lastSetCookies = [...setCookieHeaders];
    for (const raw of setCookieHeaders) {
      const parts = raw.split(";").map((p) => p.trim());
      if (parts.length === 0) continue;
      const eq = parts[0].indexOf("=");
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1).trim();
      const lowerAttrs = parts.slice(1).map((a) => a.toLowerCase());
      const expired =
        value === "" ||
        lowerAttrs.some((a) => a === "max-age=0" || a.startsWith("max-age=-")) ||
        lowerAttrs.some((a) => a.startsWith("expires=thu, 01 jan 1970"));

      this.cookieMeta.set(name, raw);
      if (expired) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  cookieHeader() {
    if (this.cookies.size === 0) return "";
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  clone() {
    const copy = new ApiClient(this.baseUrl, { defaultTimeoutMs: this.defaultTimeoutMs });
    copy.cookies = new Map(this.cookies);
    copy.cookieMeta = new Map(this.cookieMeta);
    copy.lastSetCookies = [...this.lastSetCookies];
    return copy;
  }

  cloneWithTamperedCookie(cookieName = "finops_session") {
    const copy = this.clone();
    const orig = copy.cookies.get(cookieName);
    if (!orig) {
      copy.cookies.set(cookieName, "tampered.invalid.signature");
      return copy;
    }
    const idx = Math.max(0, orig.length - 2);
    const ch = orig[idx];
    const replacement = ch === "A" ? "B" : "A";
    const tampered = orig.slice(0, idx) + replacement + orig.slice(idx + 1);
    copy.cookies.set(cookieName, tampered);
    return copy;
  }

  async request(method, reqPath, { json, formData, rawBody, headers = {}, timeoutMs } = {}) {
    const url = reqPath.startsWith("http")
      ? reqPath
      : `${this.baseUrl}${reqPath.startsWith("/") ? "" : "/"}${reqPath}`;

    const reqHeaders = new Headers(headers);
    const cookie = this.cookieHeader();
    if (cookie && !reqHeaders.has("Cookie")) {
      reqHeaders.set("Cookie", cookie);
    }

    let body;
    if (json !== undefined) {
      body = JSON.stringify(json);
      if (!reqHeaders.has("Content-Type")) {
        reqHeaders.set("Content-Type", "application/json");
      }
    } else if (formData !== undefined) {
      body = formData;
    } else if (rawBody !== undefined) {
      body = rawBody;
    }

    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs ?? this.defaultTimeoutMs),
    });

    const setCookies =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      this._ingestSetCookies(setCookies);
    }

    const arrBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrBuf);
    const text = buffer.toString("utf8");
    let parsedJson = null;
    try {
      parsedJson = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsedJson = null;
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      buffer,
      text,
      json: parsedJson,
      url,
      setCookies,
    };
  }

  get(reqPath, opts = {}) {
    return this.request("GET", reqPath, opts);
  }

  postJson(reqPath, json, opts = {}) {
    return this.request("POST", reqPath, { ...opts, json });
  }

  putJson(reqPath, json, opts = {}) {
    return this.request("PUT", reqPath, { ...opts, json });
  }

  patchJson(reqPath, json, opts = {}) {
    return this.request("PATCH", reqPath, { ...opts, json });
  }

  delete(reqPath, opts = {}) {
    return this.request("DELETE", reqPath, opts);
  }

  postForm(reqPath, formData, opts = {}) {
    return this.request("POST", reqPath, { ...opts, formData });
  }

  async uploadFile(reqPath, fieldName, filename, bufferOrString, mimeType = "application/octet-stream") {
    const fd = new FormData();
    const bytes =
      typeof bufferOrString === "string"
        ? Buffer.from(bufferOrString, "utf8")
        : Buffer.from(bufferOrString);
    fd.append(fieldName, new Blob([bytes], { type: mimeType }), filename);
    return this.postForm(reqPath, fd);
  }

  async login(username, password) {
    return this.postJson("/api/auth/login", { username, password });
  }

  async ensureLoggedIn(username, password) {
    const res = await this.login(username, password);
    assertStatus(res, 200, `Login as ${username}`);
    assert.ok(
      this.cookies.has("finops_session") && this.cookies.get("finops_session").length > 0,
      `Expected non-empty finops_session cookie for ${username}`
    );
    const rawMeta = this.cookieMeta.get("finops_session") || "";
    assert.match(rawMeta, /httponly/i, `Expected HttpOnly on finops_session: ${rawMeta}`);
    return res;
  }

  async pollUntil(fn, { timeoutMs = 15000, intervalMs = 250, label = "pollUntil" } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        const result = await fn();
        if (result) return result;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(
      `${label} timed out after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ""}`
    );
  }
}
