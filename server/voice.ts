import type { AuthUser } from "./auth.ts";
import { executeAgentTask } from "./agent.ts";
import { getStatutoryDeadlines } from "./compliance.ts";
import type { AppConfig } from "./config.ts";
import type { FinopsDb } from "./db.ts";

export function getMorningBriefing(db: FinopsDb) {
  const filesRow = db.conn.prepare("SELECT COUNT(*) AS cnt FROM ingested_files").get() as { cnt: number };
  const recRow = db.conn.prepare("SELECT COUNT(*) AS cnt FROM records").get() as { cnt: number };
  const pendingCsRow = db.conn
    .prepare("SELECT COUNT(*) AS cnt FROM change_sets WHERE status = 'pending'")
    .get() as { cnt: number };
  const openIssuesRow = db.conn
    .prepare("SELECT COUNT(*) AS cnt FROM issues WHERE status = 'open'")
    .get() as { cnt: number };
  const liveRow = db.conn
    .prepare("SELECT COUNT(*) AS cnt FROM live_ledger WHERE system = 'tally'")
    .get() as { cnt: number };
  const activeTax = db.conn
    .prepare("SELECT version FROM tax_tables WHERE active = 1 LIMIT 1")
    .get() as { version: string } | undefined;

  const deadlines = getStatutoryDeadlines();
  const nextDeadline =
    [...deadlines].sort((a, b) => a.days_remaining - b.days_remaining)[0] || null;

  const deadlinePhrase = nextDeadline
    ? `Next statutory filing is ${nextDeadline.code} due on ${nextDeadline.due_date} (${nextDeadline.days_remaining} day(s) remaining).`
    : "No upcoming statutory filings found.";

  const summaryText =
    `Good morning. FinOps Layer is monitoring ${filesRow.cnt} indexed file(s) and ${recRow.cnt} invoice record(s) under GST schedule ${activeTax?.version || "v1"}. ` +
    `You have ${pendingCsRow.cnt} pending sandbox batch(es) ready for review, ${openIssuesRow.cnt} open compliance issue(s), and ${liveRow.cnt} live Tally voucher(s). ` +
    deadlinePhrase;

  return {
    summary_text: summaryText,
    stats: {
      watched_files: filesRow.cnt,
      total_records: recRow.cnt,
      pending_changesets: pendingCsRow.cnt,
      open_issues: openIssuesRow.cnt,
      live_vouchers: liveRow.cnt,
      active_tax_version: activeTax?.version || "v1",
      next_deadline: nextDeadline,
    },
    deadlines,
    generated_at: new Date().toISOString(),
  };
}

export function handleVoiceWsMessage(
  db: FinopsDb,
  config: AppConfig,
  user: AuthUser,
  rawMessage: string
): Record<string, unknown> {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawMessage);
    if (!parsed || typeof parsed !== "object") {
      return {
        type: "error",
        text: "Please send a valid JSON command such as { type: 'request_briefing' } or { type: 'transcript', text: '...' }.",
      };
    }
    msg = parsed as Record<string, unknown>;
  } catch {
    return {
      type: "error",
      text: "Could not parse voice frame as JSON. Send { type: 'request_briefing' } or { type: 'transcript', text: '...' }.",
    };
  }

  const msgType = String(msg.type || "").toLowerCase();

  if (msgType === "request_briefing" || msgType === "briefing") {
    const briefing = getMorningBriefing(db);
    return {
      type: "briefing",
      text: briefing.summary_text,
      summary_text: briefing.summary_text,
      stats: briefing.stats,
      deadlines: briefing.deadlines,
    };
  }

  if (msgType === "transcript" || msgType === "command") {
    const text = String(msg.text || "").trim();
    if (!text) {
      return {
        type: "voice_reply",
        text: "I did not catch a voice command. Try asking for the Morning Briefing, open GSTR-2B issues, or to batch pending invoices.",
      };
    }

    const lower = text.toLowerCase();
    // Actionable batch/sandbox/reconcile voice command -> run full Agent Harness
    const shouldRunTask =
      lower.includes("batch") ||
      lower.includes("sandbox") ||
      lower.includes("process") ||
      lower.includes("prepare") ||
      lower.includes("voucher") ||
      lower.includes("apply_change") ||
      lower.includes("rollback") ||
      /\b[A-Z]{2,6}-[A-Z0-9-]+\b/.test(text);

    if (shouldRunTask) {
      const task = executeAgentTask(db, config, user, text);
      const out = task.output as { summary?: string };
      return {
        type: "task_reply",
        text: out?.summary || `Completed voice task ${task.id}.`,
        task_id: task.id,
        changeset_id: task.changeset_id,
        step_count: task.step_count,
      };
    }

    // Conversational / briefing / issues / deadlines query
    const briefing = getMorningBriefing(db);
    if (lower.includes("deadline") || lower.includes("gst") || lower.includes("issue") || lower.includes("mismatch")) {
      const topIssues = db.conn
        .prepare("SELECT issue_type, summary FROM issues WHERE status = 'open' ORDER BY created_at DESC LIMIT 3")
        .all() as Array<{ issue_type: string; summary: string }>;
      const issueSummary =
        topIssues.length > 0
          ? `Top open issues: ${topIssues.map((i) => i.summary).join("; ")}.`
          : "There are currently zero open compliance issues.";
      const next = briefing.stats.next_deadline;
      const dlText = next
        ? ` Next filing deadline: ${next.code} due ${next.due_date} (${next.days_remaining} days).`
        : "";
      return {
        type: "voice_reply",
        text: `${briefing.stats.open_issues} open compliance issue(s). ${issueSummary}${dlText}`,
        stats: briefing.stats,
      };
    }

    return {
      type: "voice_reply",
      text: briefing.summary_text,
      stats: briefing.stats,
    };
  }

  return {
    type: "voice_reply",
    text: "Voice channel ready. Send 'request_briefing' or a 'transcript' command.",
  };
}
