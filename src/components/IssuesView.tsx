import React, { useState } from "react";
import { Wrench, RefreshCw, CheckCircle2 } from "lucide-react";
import { apiJson } from "../api";
import type { IssueRow } from "../types";

interface Props {
  issues: IssueRow[];
  onRefreshAll: () => Promise<void>;
}

export function IssuesView({ issues, onRefreshAll }: Props) {
  const [filter, setFilter] = useState<"open" | "resolved" | "all">("open");
  const [hsnOverrides, setHsnOverrides] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [message, setMessage] = useState("");

  const filtered = issues.filter((i) => (filter === "all" ? true : i.status === filter));

  const handleReconcile = async () => {
    setReconciling(true);
    setMessage("");
    try {
      const res = await apiJson<{ matched: number; mismatches: number; total_open_issues: number }>(
        "/api/compliance/reconcile",
        { method: "POST", body: {} }
      );
      await onRefreshAll();
      setMessage(`Reconciled: ${res.matched} matched · ${res.mismatches} mismatches · ${res.total_open_issues} open.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Reconciliation failed");
    } finally {
      setReconciling(false);
    }
  };

  const handleApplyFix = async (issue: IssueRow) => {
    setBusyId(issue.id);
    setMessage("");
    try {
      const customHsn = hsnOverrides[issue.id]?.trim();
      await apiJson(`/api/issues/${issue.id}/fix`, {
        method: "POST",
        body: {
          override_params: customHsn ? { hsn_sac: customHsn } : {},
        },
      });
      await onRefreshAll();
      setMessage(`Applied suggested fix for ${issue.id}.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Failed to apply fix");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">Issues &amp; Mismatches</h2>
          <p className="text-xs text-[#94A3B8] mt-0.5">
            GSTR-2B discrepancies · Invalid GSTIN · Missing HSN/SAC · Duplicate invoices · &gt;2.5x Amount Outliers
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center border border-[#1E293B] rounded-md overflow-hidden text-xs">
            {(["open", "resolved", "all"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`px-3 py-1.5 capitalize transition-colors ${
                  filter === f ? "bg-[#1E293B] text-[#F8FAFC] font-medium" : "bg-[#111827] text-[#94A3B8]"
                }`}
              >
                {f}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleReconcile}
            disabled={reconciling}
            className="px-3 py-1.5 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs text-[#F8FAFC] flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${reconciling ? "animate-spin" : ""}`} />
            <span>Run Reconcile</span>
          </button>
        </div>
      </div>

      {message && (
        <div className="border border-[#1E293B] bg-[#111827] rounded-md px-4 py-2.5 text-xs text-[#CBD5E1] flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-[#34D399]" />
          <span>{message}</span>
        </div>
      )}

      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-3 px-4">Type</th>
                <th className="py-3 px-4">Summary</th>
                <th className="py-3 px-4">Suggested Fix</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 px-4 text-center text-[#64748B]">
                    No {filter === "all" ? "" : filter} compliance issues found.
                  </td>
                </tr>
              ) : (
                filtered.map((issue) => {
                  const needsHsn = issue.issue_type.includes("hsn");
                  const sevColor =
                    issue.severity === "critical" ? "text-[#F87171]" : "text-[#FBBF24]";
                  return (
                    <tr key={issue.id} className="hover:bg-[#0F172A]/60 align-top">
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className={`font-mono text-[11px] font-medium ${sevColor}`}>
                          {issue.issue_type}
                        </div>
                        <div className="text-[11px] text-[#64748B] mt-0.5 uppercase">{issue.status}</div>
                      </td>
                      <td className="py-3.5 px-4 text-[#CBD5E1] max-w-md leading-relaxed">
                        {issue.summary}
                      </td>
                      <td className="py-3.5 px-4 text-[#94A3B8]">
                        <div>{issue.suggested_fix_label}</div>
                        {issue.status === "open" && needsHsn && (
                          <input
                            type="text"
                            value={hsnOverrides[issue.id] ?? "998314"}
                            onChange={(e) =>
                              setHsnOverrides((prev) => ({ ...prev, [issue.id]: e.target.value }))
                            }
                            placeholder="HSN/SAC code"
                            className="mt-2 w-28 bg-[#0B1120] border border-[#1E293B] rounded px-2 py-1 font-mono text-[11px] text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
                          />
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        {issue.status === "open" ? (
                          <button
                            type="button"
                            onClick={() => handleApplyFix(issue)}
                            disabled={busyId === issue.id}
                            className="px-3 py-1.5 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] font-semibold text-xs inline-flex items-center gap-1.5 disabled:opacity-40"
                          >
                            <Wrench className="w-3.5 h-3.5" />
                            <span>{busyId === issue.id ? "Applying..." : "Apply Suggested Fix"}</span>
                          </button>
                        ) : (
                          <span className="font-mono text-[11px] text-[#34D399]">
                            Resolved {issue.resolved_at?.slice(0, 10)}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
