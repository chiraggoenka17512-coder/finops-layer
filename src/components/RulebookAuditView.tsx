import React, { useState } from "react";
import { BookOpen, RefreshCw, Check, X, ScrollText } from "lucide-react";
import { apiJson } from "../api";
import type { AuditEvent, AuthUser, FormatProfile, RuleRow, RuleRun } from "../types";

interface Props {
  user: AuthUser;
  rules: RuleRow[];
  ruleRuns: RuleRun[];
  profiles: FormatProfile[];
  auditEvents: AuditEvent[];
  onRefreshAll: () => Promise<void>;
}

export function RulebookAuditView({
  user,
  rules,
  ruleRuns,
  profiles,
  auditEvents,
  onRefreshAll,
}: Props) {
  const [learning, setLearning] = useState(false);
  const [busyRule, setBusyRule] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const latestRun = ruleRuns[0] || null;

  const handleLearnRules = async () => {
    setLearning(true);
    setMsg("");
    try {
      const res = await apiJson<{ run_number: number; accuracy_pct: number; delta_vs_prev_run: number }>(
        "/api/rules/learn",
        { method: "POST", body: {} }
      );
      await onRefreshAll();
      setMsg(
        `Rule learning Run #${res.run_number} complete: ${res.accuracy_pct}% accuracy (${res.delta_vs_prev_run >= 0 ? "+" : ""}${res.delta_vs_prev_run}% vs previous run).`
      );
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Rule learning failed");
    } finally {
      setLearning(false);
    }
  };

  const handleReviewRule = async (ruleId: string, decision: "approve" | "reject") => {
    setBusyRule(ruleId);
    setMsg("");
    try {
      await apiJson(`/api/rules/${ruleId}/review`, {
        method: "POST",
        body: { decision, comment: `${decision} via Rulebook console` },
      });
      await onRefreshAll();
      setMsg(`Rule ${ruleId} marked ${decision}d.`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Rule review failed");
    } finally {
      setBusyRule(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">
            Rulebook, Format Profiles &amp; Audit Log
          </h2>
          <p className="text-xs text-[#94A3B8] mt-0.5">
            Working-Model Vendor Coding Rules · Learned Excel/Tally Formats · Immutable Append-Only Audit Trail
          </p>
        </div>
        <button
          type="button"
          onClick={handleLearnRules}
          disabled={learning}
          className="px-3.5 py-2 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${learning ? "animate-spin" : ""}`} />
          <span>{learning ? "Learning..." : "Run Rule Extraction"}</span>
        </button>
      </div>

      {msg && (
        <div className="border border-[#1E293B] bg-[#111827] rounded-md px-4 py-2.5 text-xs text-[#CBD5E1]">
          {msg}
        </div>
      )}

      {/* Rulebook Table */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#F8FAFC]">
            <BookOpen className="w-4 h-4 text-[#38BDF8]" />
            <span>Learned Rulebook ({rules.length})</span>
          </div>
          {latestRun && (
            <span className="text-xs font-mono tabular-nums text-[#94A3B8]">
              Run #{latestRun.run_number} · Accuracy {latestRun.accuracy_pct}% ({latestRun.delta_vs_prev_run >= 0 ? "+" : ""}
              {latestRun.delta_vs_prev_run}%)
            </span>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-2.5 px-4">Vendor</th>
                <th className="py-2.5 px-4">Ledger / Cost Center</th>
                <th className="py-2.5 px-4">HSN</th>
                <th className="py-2.5 px-4 text-right">Evidence</th>
                <th className="py-2.5 px-4 text-right">Status</th>
                {user.role === "finance_lead" && <th className="py-2.5 px-4 text-right">Lead Review</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {rules.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-[#64748B]">
                    No vendor rules extracted yet. Run Rule Extraction above.
                  </td>
                </tr>
              ) : (
                rules.map((r) => (
                  <tr key={r.id} className="hover:bg-[#0F172A]/60">
                    <td className="py-2.5 px-4 text-[#F8FAFC] font-medium">
                      {r.vendor_pattern}
                      <span className="ml-2 font-mono text-[10px] text-[#64748B]">v{r.version}</span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#CBD5E1]">
                      {r.ledger_code} · {r.cost_center || "—"}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#94A3B8]">{r.hsn_sac || "—"}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-right text-[#94A3B8]">
                      {r.evidence_count} ok / {r.counter_example_count} counter
                    </td>
                    <td
                      className={`py-2.5 px-4 font-mono text-right uppercase ${
                        r.status === "approved"
                          ? "text-[#34D399]"
                          : r.status === "rejected"
                            ? "text-[#F87171]"
                            : "text-[#FBBF24]"
                      }`}
                    >
                      {r.status}
                    </td>
                    {user.role === "finance_lead" && (
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleReviewRule(r.id, "approve")}
                          disabled={busyRule === r.id}
                          className="p-1 text-[#34D399] hover:bg-[#34D399]/10 rounded mr-1"
                          title="Approve rule"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleReviewRule(r.id, "reject")}
                          disabled={busyRule === r.id}
                          className="p-1 text-[#F87171] hover:bg-[#F87171]/10 rounded"
                          title="Reject rule"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Learned Format Profiles */}
      {profiles.length > 0 && (
        <div className="border border-[#1E293B] bg-[#111827] rounded-lg p-5 space-y-3">
          <h3 className="text-xs font-semibold text-[#F8FAFC]">
            Learned Excel &amp; Tally Format Profiles ({profiles.length})
          </h3>
          <div className="divide-y divide-[#1E293B]">
            {profiles.slice(0, 5).map((p) => (
              <div key={p.id} className="py-2.5 first:pt-0 last:pb-0">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-[#F8FAFC]">{p.profile_name}</span>
                  <span className="font-mono text-[11px] text-[#94A3B8]">
                    {p.source_type.toUpperCase()} · {p.date_format} · {Math.round(p.confidence * 100)}%
                  </span>
                </div>
                <div className="mt-1 font-mono text-[11px] text-[#64748B] truncate">
                  Columns: {p.columns.join(" · ")}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Immutable Audit Log */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[#1E293B] flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#F8FAFC]">
            <ScrollText className="w-4 h-4 text-[#38BDF8]" />
            <span>Immutable Audit Log ({auditEvents.length})</span>
          </div>
          <span className="text-[11px] text-[#64748B]">Append-only SQLite triggers enabled</span>
        </div>
        <div className="overflow-x-auto max-h-96 overflow-y-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-4">Actor</th>
                <th className="py-2.5 px-4">Action</th>
                <th className="py-2.5 px-4">Target</th>
                <th className="py-2.5 px-4 text-right">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {auditEvents.slice(0, 60).map((evt) => (
                <tr key={evt.id} className="hover:bg-[#0F172A]/60">
                  <td className="py-2 px-4 font-mono tabular-nums text-[11px] text-[#94A3B8]">
                    {evt.timestamp.slice(0, 19).replace("T", " ")}
                  </td>
                  <td className="py-2 px-4 font-mono text-[#CBD5E1]">
                    {evt.actor} <span className="text-[#64748B]">({evt.actor_role})</span>
                  </td>
                  <td className="py-2 px-4 font-mono text-[#F8FAFC]">{evt.action}</td>
                  <td className="py-2 px-4 font-mono text-[11px] text-[#64748B] truncate max-w-[180px]">
                    {evt.target_id || "—"}
                  </td>
                  <td
                    className={`py-2 px-4 font-mono text-right uppercase ${
                      evt.decision === "allow"
                        ? "text-[#34D399]"
                        : evt.decision === "approval_required"
                          ? "text-[#FBBF24]"
                          : "text-[#F87171]"
                    }`}
                  >
                    {evt.decision}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
