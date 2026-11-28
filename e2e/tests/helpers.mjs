import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { ApiClient } from "../lib/client.mjs";
import { assertStatus, parseJsonField, pick, unwrapList } from "../lib/assert.mjs";
import { buildGstRatesV1RestorePayload } from "../lib/fixtures.mjs";

export async function createAuthClients(config) {
  const anon = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
  const op = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
  const lead = new ApiClient(config.baseUrl, { defaultTimeoutMs: config.timeoutMs });
  await op.ensureLoggedIn(config.operatorUser, config.operatorPass);
  await lead.ensureLoggedIn(config.leadUser, config.leadPass);
  return { anon, op, lead };
}

export async function ensureSeeded(leadClient) {
  const recRes = await leadClient.get("/api/records");
  assertStatus(recRes, 200, "GET /api/records");
  const records = unwrapList(recRes.json);
  if (records.length === 0) {
    const seedRes = await leadClient.postJson("/api/demo/seed", {});
    assertStatus(seedRes, [200, 201], "POST /api/demo/seed");
  }
}

export async function runTaskAndWait(client, payload, timeoutMs = 30000) {
  const res = await client.postJson("/api/tasks", payload, { timeoutMs });
  assertStatus(res, [200, 201, 202], "POST /api/tasks");
  const body = res.json;
  const taskObj = body?.task || body;
  const taskId = pick(taskObj, ["id", "task_id"]);
  const status = String(pick(taskObj, ["status"], "")).toLowerCase();
  const terminal = new Set([
    "completed",
    "done",
    "waiting_approval",
    "max_steps_reached",
    "failed",
    "blocked",
  ]);
  if (terminal.has(status) && pick(taskObj, ["steps", "steps_json"])) {
    return taskObj;
  }

  return client.pollUntil(
    async () => {
      const listRes = await client.get("/api/tasks");
      assertStatus(listRes, 200, "GET /api/tasks");
      const tasks = unwrapList(listRes.json);
      const found = taskId ? tasks.find((t) => pick(t, ["id", "task_id"]) === taskId) : tasks[0];
      if (!found) return null;
      const st = String(pick(found, ["status"], "")).toLowerCase();
      return terminal.has(st) ? found : null;
    },
    { timeoutMs, intervalMs: 300, label: `Task ${taskId || "latest"} completion` }
  );
}

export async function dropWatchFile(watchDir, filename, data) {
  await fs.mkdir(watchDir, { recursive: true });
  const fullPath = path.join(watchDir, filename);
  await fs.writeFile(fullPath, data);
  return {
    fullPath,
    cleanup: async () => {
      await fs.rm(fullPath, { force: true }).catch(() => {});
    },
  };
}

export async function restoreTaxV1(leadClient) {
  const v1 = buildGstRatesV1RestorePayload("v1");
  let res = await leadClient.postJson("/api/tax-tables", v1);
  if (![200, 201].includes(res.status)) {
    const fallback = buildGstRatesV1RestorePayload(`v1-restore-${Date.now()}`);
    res = await leadClient.postJson("/api/tax-tables", fallback);
    assertStatus(res, [200, 201], "Restore v1 GST tax table");
  }
}

export async function fetchLiveState(client) {
  const tallyRes = await client.get("/api/live/tally");
  assertStatus(tallyRes, 200, "GET /api/live/tally");
  const anaplanRes = await client.get("/api/live/anaplan");
  assertStatus(anaplanRes, 200, "GET /api/live/anaplan");
  return {
    tally: unwrapList(tallyRes.json),
    anaplan: unwrapList(anaplanRes.json),
  };
}

export async function fetchSpaArtifacts(anonClient, sharedState) {
  if (sharedState?.spaCache) return sharedState.spaCache;

  const htmlRes = await anonClient.get("/");
  assertStatus(htmlRes, 200, "GET / (SPA HTML)");
  const html = htmlRes.text;
  assert.ok(html.includes('id="root"') || html.includes("id='root'"), "SPA missing #root mount");

  const scriptSrcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]);
  const cssHrefs = [
    ...html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi),
    ...html.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']stylesheet["']/gi),
  ].map((m) => m[1]);

  assert.ok(scriptSrcs.length > 0, `SPA HTML missing <script src="...">: ${html.slice(0, 300)}`);

  const jsTexts = [];
  for (const src of scriptSrcs) {
    const r = await anonClient.get(src);
    assertStatus(r, 200, `GET SPA JS ${src}`);
    assert.ok(r.buffer.length > 500, `SPA JS ${src} unexpectedly small (${r.buffer.length} bytes)`);
    jsTexts.push(r.text);
  }

  const cssTexts = [];
  for (const href of cssHrefs) {
    const r = await anonClient.get(href);
    assertStatus(r, 200, `GET SPA CSS ${href}`);
    assert.ok(r.buffer.length > 50, `SPA CSS ${href} empty`);
    cssTexts.push(r.text);
  }

  const result = {
    html,
    scriptSrcs,
    cssHrefs,
    combinedJs: jsTexts.join("\n"),
    combinedCss: cssTexts.join("\n"),
  };
  if (sharedState) sharedState.spaCache = result;
  return result;
}

export function extractChangesetList(body) {
  return unwrapList(body);
}

export function getChangesetId(cs) {
  return pick(cs, ["id", "changeset_id"]);
}

export function getControlBreaks(cs) {
  const replay = parseJsonField(pick(cs, ["replay_report", "replay_report_json"]), null);
  const breaks = replay ? pick(replay, ["control_breaks", "breaks"], []) : [];
  return Array.isArray(breaks) ? breaks : [];
}
