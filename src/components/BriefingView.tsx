import React, { useState } from "react";
import { CalendarClock, Database, RefreshCw, ArrowRight, CheckCircle2 } from "lucide-react";
import { apiJson } from "../api";
import type { MorningBriefing } from "../types";

interface Props {
  briefing: MorningBriefing | null;
  onRefreshAll: () => Promise<void>;
  onNavigate: (tab: string) => void;
}

export function BriefingView({ briefing, onRefreshAll, onNavigate }: Props) {
  const [seeding, setSeeding] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");

  const handleSeedDemo = async () => {
    setSeeding(true);
    setStatusMsg("");
    try {
      const res = await apiJson<{ records_seeded: number; already_seeded: boolean }>("/api/demo/seed", {
        method: "POST",
        body: {},
      });
      await apiJson("/api/compliance/reconcile", { method: "POST", body: {} });
      await apiJson("/api/rules/learn", { method: "POST", body: {} });
      await onRefreshAll();
      setStatusMsg(
        res.already_seeded
          ? "Sample company data is already loaded and reconciled."
          : `Seeded ${res.records_seeded} sample invoices, reconciled GSTR-2B, and learned baseline rules.`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Failed to seed sample company");
    } finally {
      setSeeding(false);
    }
  };

  const handleRunReconcile = async () => {
    setReconciling(true);
    setStatusMsg("");
    try {
      const res = await apiJson<{ matched: number; mismatches: number; total_open_issues: number }>(
        "/api/compliance/reconcile",
        { method: "POST", body: {} }
      );
      await onRefreshAll();
      setStatusMsg(
        `Reconciliation complete: ${res.matched} matched, ${res.mismatches} mismatches, ${res.total_open_issues} open issue(s).`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Reconciliation failed");
    } finally {
      setReconciling(false);
    }
  };

  const stats = briefing?.stats;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">Morning Briefing</h2>
          <p className="text-sm text-[#94A3B8] mt-1 max-w-3xl leading-relaxed">
            {briefing?.summary_text || "Loading daily finance briefing..."}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={handleRunReconcile}
            disabled={reconciling}
            className="px-3 py-2 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs font-medium text-[#F8FAFC] flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${reconciling ? "animate-spin" : ""}`} />
            <span>Reconcile GSTR-2B</span>
          </button>
          <button
            type="button"
            onClick={handleSeedDemo}
            disabled={seeding}
            className="px-3.5 py-2 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
          >
            <Database className="w-3.5 h-3.5" />
            <span>{seeding ? "Seeding..." : "Load Sample Company"}</span>
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="border border-[#1E293B] bg-[#111827] rounded-md px-4 py-2.5 text-xs text-[#CBD5E1] flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-[#34D399] shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* 4-column KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigate("review")}
          className="text-left border border-[#1E293B] bg-[#111827] hover:border-[#334155] rounded-lg p-5 transition-colors"
        >
          <div className="text-xs font-medium text-[#94A3B8]">Pending Review Batches</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[#F8FAFC]">
            {stats?.pending_changesets ?? 0}
          </div>
          <div className="mt-2 text-xs text-[#38BDF8] flex items-center gap-1">
            <span>Open Review Inbox</span>
            <ArrowRight className="w-3 h-3" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("issues")}
          className="text-left border border-[#1E293B] bg-[#111827] hover:border-[#334155] rounded-lg p-5 transition-colors"
        >
          <div className="text-xs font-medium text-[#94A3B8]">Open Compliance Issues</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[#FBBF24]">
            {stats?.open_issues ?? 0}
          </div>
          <div className="mt-2 text-xs text-[#94A3B8]">GSTIN · HSN · GSTR-2B · Outliers</div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("intake")}
          className="text-left border border-[#1E293B] bg-[#111827] hover:border-[#334155] rounded-lg p-5 transition-colors"
        >
          <div className="text-xs font-medium text-[#94A3B8]">Indexed Files &amp; Records</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[#F8FAFC]">
            {stats?.watched_files ?? 0} <span className="text-sm text-[#64748B]">/ {stats?.total_records ?? 0}</span>
          </div>
          <div className="mt-2 text-xs text-[#94A3B8]">
            Active GST Schedule: <span className="font-mono text-[#CBD5E1]">{stats?.active_tax_version || "v1"}</span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("review")}
          className="text-left border border-[#1E293B] bg-[#111827] hover:border-[#334155] rounded-lg p-5 transition-colors"
        >
          <div className="text-xs font-medium text-[#94A3B8]">Live Tally Vouchers</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[#34D399]">
            {stats?.live_vouchers ?? 0}
          </div>
          <div className="mt-2 text-xs text-[#94A3B8]">Snapshot-backed rollback ready</div>
        </button>
      </div>

      {/* Statutory Deadline Radar */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1E293B] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CalendarClock className="w-4 h-4 text-[#38BDF8]" />
            <h3 className="text-sm font-semibold text-[#F8FAFC]">Statutory Filing Deadlines</h3>
          </div>
          <span className="text-xs text-[#64748B]">India GST &amp; TDS Calendar</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-2.5 px-5 font-medium">Filing</th>
                <th className="py-2.5 px-5 font-medium">Description</th>
                <th className="py-2.5 px-5 font-medium">Due Date</th>
                <th className="py-2.5 px-5 font-medium text-right">Countdown</th>
                <th className="py-2.5 px-5 font-medium text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B] text-sm">
              {(briefing?.deadlines || []).map((d) => {
                const statusColor =
                  d.status === "overdue"
                    ? "text-[#F87171]"
                    : d.status === "due_soon"
                      ? "text-[#FBBF24]"
                      : "text-[#34D399]";
                return (
                  <tr key={d.code} className="hover:bg-[#0F172A]/60">
                    <td className="py-3 px-5 font-mono text-xs font-medium text-[#F8FAFC]">{d.code}</td>
                    <td className="py-3 px-5 text-xs text-[#CBD5E1]">
                      <div>{d.title}</div>
                      <div className="text-[#64748B] mt-0.5">{d.description}</div>
                    </td>
                    <td className="py-3 px-5 font-mono tabular-nums text-xs text-[#CBD5E1]">{d.due_date}</td>
                    <td className="py-3 px-5 font-mono tabular-nums text-xs text-right text-[#F8FAFC]">
                      {d.days_remaining >= 0 ? `${d.days_remaining}d` : `${Math.abs(d.days_remaining)}d late`}
                    </td>
                    <td className={`py-3 px-5 text-xs font-medium text-right uppercase ${statusColor}`}>
                      {d.status.replace("_", " ")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
