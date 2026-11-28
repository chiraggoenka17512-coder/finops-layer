import React, { useState } from "react";
import {
  CheckCircle2,
  XCircle,
  Download,
  FileCode2,
  RotateCcw,
  AlertTriangle,
  MessageSquare,
} from "lucide-react";
import { apiDownload, apiJson, formatInr } from "../api";
import type { AuthUser, ChangeSet, LiveLedgerRow, SnapshotRow } from "../types";

interface Props {
  user: AuthUser;
  changesets: ChangeSet[];
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
  liveTally: LiveLedgerRow[];
  liveAnaplan: LiveLedgerRow[];
  snapshots: SnapshotRow[];
  onRefreshAll: () => Promise<void>;
}

export function ReviewInboxView({
  user,
  changesets,
  selectedIndex,
  onSelectIndex,
  liveTally,
  liveAnaplan,
  snapshots,
  onRefreshAll,
}: Props) {
  const [comment, setComment] = useState("");
  const [acceptBreaks, setAcceptBreaks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [liveTab, setLiveTab] = useState<"tally" | "anaplan" | "snapshots">("tally");

  const activeCs = changesets[selectedIndex] || changesets[0] || null;
  const controlBreaks = activeCs?.replay_report?.control_breaks || [];
  const overThreshold =
    user.role === "finance_operator" &&
    activeCs !== null &&
    Number(activeCs.total_amount) > user.approval_threshold;

  const handleApprove = async () => {
    if (!activeCs) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiJson<{ snapshot_id: string; entries_posted: number }>(
        `/api/changesets/${activeCs.id}/approve`,
        {
          method: "POST",
          body: {
            comment: comment.trim() || "Approve reviewed change",
            accept_control_breaks: acceptBreaks,
          },
        }
      );
      setComment("");
      setAcceptBreaks(false);
      await onRefreshAll();
      setFeedback({
        kind: "ok",
        text: `Approved batch (${res.entries_posted} voucher(s) posted to Tally & Anaplan). Snapshot ${res.snapshot_id} recorded.`,
      });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Approval failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    if (!activeCs) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiJson(`/api/changesets/${activeCs.id}/reject`, {
        method: "POST",
        body: { comment: comment.trim() || "Rejected in Review Inbox" },
      });
      setComment("");
      await onRefreshAll();
      setFeedback({ kind: "ok", text: `Rejected batch ${activeCs.id}.` });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Rejection failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleComment = async () => {
    if (!activeCs || !comment.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiJson(`/api/changesets/${activeCs.id}/comment`, {
        method: "POST",
        body: { comment: comment.trim() },
      });
      setComment("");
      await onRefreshAll();
      setFeedback({ kind: "ok", text: "Review note appended to audit trail." });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Failed to save comment" });
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (snapId: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiJson<{ restored_rows: number }>(`/api/snapshots/${snapId}/rollback`, {
        method: "POST",
        body: { reason: "Rollback initiated from Review Inbox" },
      });
      await onRefreshAll();
      setFeedback({
        kind: "ok",
        text: `Snapshot ${snapId} rolled back cleanly (${res.restored_rows} live rows restored).`,
      });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Rollback failed" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">Review Inbox</h2>
          <p className="text-xs text-[#94A3B8] mt-0.5">
            Sandbox Smart Batches · 90-Day Replay · Keyboard shortcuts: J / K navigate, A approve
          </p>
        </div>
        <button
          type="button"
          onClick={() => apiDownload("/api/live/tally.xml", "live_tally_vouchers.xml")}
          className="px-3 py-1.5 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5"
        >
          <FileCode2 className="w-3.5 h-3.5 text-[#38BDF8]" />
          <span>Export Live Tally XML</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`border rounded-md px-4 py-2.5 text-xs ${
            feedback.kind === "ok"
              ? "border-[#1E293B] bg-[#111827] text-[#34D399]"
              : "border-[#7F1D1D] bg-[#1F1215] text-[#F87171]"
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Queue */}
        <div className="lg:col-span-4 border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E293B] text-xs font-medium text-[#94A3B8] flex items-center justify-between">
            <span>Smart Batches ({changesets.length})</span>
            <span className="font-mono text-[11px] text-[#64748B]">J / K</span>
          </div>
          <div className="divide-y divide-[#1E293B] max-h-[520px] overflow-y-auto">
            {changesets.length === 0 ? (
              <div className="p-6 text-xs text-[#64748B]">
                No sandbox batches yet. Run a task from Tasks or Voice to build a Smart Batch.
              </div>
            ) : (
              changesets.map((cs, idx) => {
                const selected = activeCs?.id === cs.id;
                const breaks = cs.replay_report?.control_breaks?.length || 0;
                const statusColor =
                  cs.status === "approved"
                    ? "text-[#34D399]"
                    : cs.status === "rejected" || cs.status === "rolled_back"
                      ? "text-[#F87171]"
                      : "text-[#38BDF8]";
                return (
                  <button
                    key={cs.id}
                    type="button"
                    onClick={() => onSelectIndex(idx)}
                    className={`w-full text-left px-4 py-3.5 transition-colors ${
                      selected ? "bg-[#0F172A]" : "hover:bg-[#0F172A]/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#F8FAFC] truncate">{cs.title}</span>
                      <span className={`text-[11px] font-mono uppercase shrink-0 ${statusColor}`}>
                        {cs.status}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#94A3B8] font-mono tabular-nums">
                      <span>
                        {cs.item_count} item(s) · {formatInr(cs.total_amount)}
                      </span>
                      <span className={breaks > 0 ? "text-[#FBBF24]" : "text-[#34D399]"}>
                        {breaks} break(s)
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Detail Panel */}
        <div className="lg:col-span-8 border border-[#1E293B] bg-[#111827] rounded-lg p-5 space-y-5">
          {!activeCs ? (
            <div className="text-xs text-[#64748B] py-12 text-center">
              Select a Sandbox ChangeSet to inspect diffs, 90-day replay results, and approval controls.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1E293B] pb-4">
                <div>
                  <h3 className="text-base font-semibold text-[#F8FAFC]">{activeCs.title}</h3>
                  <div className="mt-1 text-xs text-[#94A3B8] font-mono tabular-nums">
                    {activeCs.id} · {activeCs.item_count} entries · {formatInr(activeCs.total_amount)} ·{" "}
                    {activeCs.replay_report?.days || 90}-day replay
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => apiDownload(`/api/changesets/${activeCs.id}/workbook`, `${activeCs.id}.xlsx`)}
                    className="px-2.5 py-1.5 rounded-md border border-[#1E293B] bg-[#0B1120] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5 text-[#38BDF8]" />
                    <span>Workbook .xlsx</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => apiDownload(`/api/changesets/${activeCs.id}/tally.xml`, `${activeCs.id}.xml`)}
                    className="px-2.5 py-1.5 rounded-md border border-[#1E293B] bg-[#0B1120] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5"
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-[#38BDF8]" />
                    <span>Tally XML</span>
                  </button>
                </div>
              </div>

              {/* 90-Day Replay Control Breaks */}
              {controlBreaks.length > 0 && (
                <div className="border border-[#78350F] bg-[#1C140A] rounded-md p-3.5 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#FBBF24]">
                    <AlertTriangle className="w-4 h-4" />
                    <span>{controlBreaks.length} Control Break(s) Detected in 90-Day Replay</span>
                  </div>
                  <ul className="space-y-1 text-xs text-[#FDE68A]">
                    {controlBreaks.map((cb, i) => (
                      <li key={i} className="font-mono text-[11px]">
                        [{cb.break_type}] {cb.invoice_no}: {cb.message}
                      </li>
                    ))}
                  </ul>
                  {activeCs.status === "pending" && (
                    <label className="flex items-center gap-2 pt-2 text-xs text-[#FDE68A] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={acceptBreaks}
                        onChange={(e) => setAcceptBreaks(e.target.checked)}
                        className="rounded border-[#78350F] bg-[#0B1120]"
                      />
                      <span>Acknowledge control breaks and override hold</span>
                    </label>
                  )}
                </div>
              )}

              {/* Entries Table */}
              <div className="overflow-x-auto border border-[#1E293B] rounded-md">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#1E293B] bg-[#0F172A] text-[11px] uppercase tracking-wider text-[#64748B]">
                      <th className="py-2 px-3">Invoice</th>
                      <th className="py-2 px-3">Vendor</th>
                      <th className="py-2 px-3">HSN</th>
                      <th className="py-2 px-3">Ledger</th>
                      <th className="py-2 px-3 text-right">Tax</th>
                      <th className="py-2 px-3 text-right">Total</th>
                      <th className="py-2 px-3 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B]">
                    {activeCs.entries.map((e) => (
                      <tr key={e.id} className="hover:bg-[#0F172A]/50">
                        <td className="py-2.5 px-3 font-mono text-[#F8FAFC]">{e.invoice_no}</td>
                        <td className="py-2.5 px-3 text-[#CBD5E1]">{e.vendor_name}</td>
                        <td className="py-2.5 px-3 font-mono text-[#94A3B8]">{e.hsn_sac || "—"}</td>
                        <td className="py-2.5 px-3 font-mono text-[#94A3B8]">{e.ledger_code}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#94A3B8]">
                          {e.igst > 0
                            ? `IGST ${e.igst.toFixed(0)}`
                            : `C+S ${(e.cgst + e.sgst).toFixed(0)}`}
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#F8FAFC]">
                          {formatInr(e.total_amount)}
                        </td>
                        <td
                          className={`py-2.5 px-3 font-mono text-right uppercase ${
                            e.status === "ready" ? "text-[#34D399]" : "text-[#FBBF24]"
                          }`}
                        >
                          {e.status}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Action Controls */}
              {activeCs.status === "pending" && (
                <div className="space-y-3 pt-2 border-t border-[#1E293B]">
                  {overThreshold && (
                    <p className="text-xs text-[#FBBF24]">
                      Batch total exceeds Finance Operator threshold ({formatInr(user.approval_threshold)}). Finance Lead approval is required.
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                      placeholder="Add optional review comment..."
                      className="flex-1 min-w-[200px] bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-xs text-[#F8FAFC] placeholder-[#64748B] focus:outline-none focus:border-[#38BDF8]"
                    />
                    <button
                      type="button"
                      onClick={handleComment}
                      disabled={busy || !comment.trim()}
                      className="px-3 py-2 rounded-md border border-[#1E293B] bg-[#0B1120] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Comment</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleReject}
                      disabled={busy}
                      className="px-3 py-2 rounded-md border border-[#7F1D1D] bg-[#1F1215] hover:bg-[#7F1D1D]/40 text-xs text-[#F87171] flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      <span>Reject</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleApprove}
                      disabled={busy || overThreshold}
                      className="px-4 py-2 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Approve reviewed change</span>
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Live Ledger & Snapshot Rollback */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-4 text-xs">
            <button
              type="button"
              onClick={() => setLiveTab("tally")}
              className={`pb-1 font-medium border-b-2 transition-colors ${
                liveTab === "tally"
                  ? "border-[#38BDF8] text-[#F8FAFC]"
                  : "border-transparent text-[#94A3B8] hover:text-[#F8FAFC]"
              }`}
            >
              Live Tally ({liveTally.length})
            </button>
            <button
              type="button"
              onClick={() => setLiveTab("anaplan")}
              className={`pb-1 font-medium border-b-2 transition-colors ${
                liveTab === "anaplan"
                  ? "border-[#38BDF8] text-[#F8FAFC]"
                  : "border-transparent text-[#94A3B8] hover:text-[#F8FAFC]"
              }`}
            >
              Live Anaplan ({liveAnaplan.length})
            </button>
            <button
              type="button"
              onClick={() => setLiveTab("snapshots")}
              className={`pb-1 font-medium border-b-2 transition-colors ${
                liveTab === "snapshots"
                  ? "border-[#38BDF8] text-[#F8FAFC]"
                  : "border-transparent text-[#94A3B8] hover:text-[#F8FAFC]"
              }`}
            >
              Snapshots &amp; Rollback ({snapshots.length})
            </button>
          </div>
          <span className="text-[11px] text-[#64748B]">Atomic Pre/Post State Snapshots</span>
        </div>

        {liveTab === "snapshots" ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                  <th className="py-2.5 px-5">Snapshot ID</th>
                  <th className="py-2.5 px-5">ChangeSet</th>
                  <th className="py-2.5 px-5">Created</th>
                  <th className="py-2.5 px-5">State</th>
                  <th className="py-2.5 px-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {snapshots.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 px-5 text-center text-[#64748B]">
                      No snapshots yet. Approve a Sandbox ChangeSet to create a rollback point.
                    </td>
                  </tr>
                ) : (
                  snapshots.map((s) => (
                    <tr key={s.id} className="hover:bg-[#0F172A]/50">
                      <td className="py-2.5 px-5 font-mono text-[#F8FAFC]">{s.id}</td>
                      <td className="py-2.5 px-5 font-mono text-[#94A3B8]">{s.change_set_id}</td>
                      <td className="py-2.5 px-5 font-mono text-[#94A3B8]">{s.created_at.slice(0, 19).replace("T", " ")}</td>
                      <td className={`py-2.5 px-5 font-mono uppercase ${s.rolled_back ? "text-[#F87171]" : "text-[#34D399]"}`}>
                        {s.rolled_back ? "rolled back" : "active"}
                      </td>
                      <td className="py-2.5 px-5 text-right">
                        {!s.rolled_back && user.role === "finance_lead" && (
                          <button
                            type="button"
                            onClick={() => handleRollback(s.id)}
                            disabled={busy}
                            className="px-2.5 py-1 rounded border border-[#7F1D1D] text-[#F87171] hover:bg-[#7F1D1D]/30 text-[11px] inline-flex items-center gap-1 disabled:opacity-40"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Rollback</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                  <th className="py-2.5 px-5">Invoice</th>
                  <th className="py-2.5 px-5">Party</th>
                  <th className="py-2.5 px-5">Ledger</th>
                  <th className="py-2.5 px-5">Tax Ver</th>
                  <th className="py-2.5 px-5 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {(liveTab === "tally" ? liveTally : liveAnaplan).length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 px-5 text-center text-[#64748B]">
                      No live entries posted yet. Unapproved Sandbox entries never touch live ledgers.
                    </td>
                  </tr>
                ) : (
                  (liveTab === "tally" ? liveTally : liveAnaplan).slice(0, 20).map((row) => (
                    <tr key={row.id} className="hover:bg-[#0F172A]/50">
                      <td className="py-2.5 px-5 font-mono text-[#F8FAFC]">{row.invoice_no}</td>
                      <td className="py-2.5 px-5 text-[#CBD5E1]">{row.party_name}</td>
                      <td className="py-2.5 px-5 font-mono text-[#94A3B8]">{row.ledger_code}</td>
                      <td className="py-2.5 px-5 font-mono text-[#94A3B8]">{row.tax_table_version || "v1"}</td>
                      <td className="py-2.5 px-5 font-mono tabular-nums text-right text-[#F8FAFC]">
                        {formatInr(row.total_amount)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
