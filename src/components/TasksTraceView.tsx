import React, { useState } from "react";
import { Play, ShieldAlert, ShieldCheck, Terminal } from "lucide-react";
import { apiJson } from "../api";
import type { AgentTask, ManifestAction } from "../types";

interface Props {
  tasks: AgentTask[];
  manifest: ManifestAction[];
  onRefreshAll: () => Promise<void>;
  onOpenReview: () => void;
}

export function TasksTraceView({ tasks, manifest, onRefreshAll, onOpenReview }: Props) {
  const [prompt, setPrompt] = useState(
    "Reconcile pending vendor invoices, generate sandbox workbook and Tally vouchers, and run 90-day replay"
  );
  const [running, setRunning] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const activeTask =
    tasks.find((t) => t.id === selectedTaskId) || tasks[0] || null;

  const handleRunTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setRunning(true);
    setError("");
    try {
      const created = await apiJson<AgentTask>("/api/tasks", {
        method: "POST",
        body: { request: prompt.trim() },
      });
      setSelectedTaskId(created.id);
      await onRefreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Task execution failed");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">
          Agent Tasks &amp; Harness Trace
        </h2>
        <p className="text-xs text-[#94A3B8] mt-0.5">
          Bounded Task Loop (max 12 steps) · Manifest Dispatcher · Citation Verification · Code-Enforced Permission Gate
        </p>
      </div>

      {/* Task Composer */}
      <form
        onSubmit={handleRunTask}
        className="border border-[#1E293B] bg-[#111827] rounded-lg p-4 space-y-3"
      >
        <label className="block text-xs font-medium text-[#94A3B8]">
          Dispatch Supervised Finance Task
        </label>
        <div className="flex flex-wrap gap-2">
          <textarea
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            className="flex-1 min-w-[260px] bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-xs text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
          />
          <button
            type="submit"
            disabled={running || !prompt.trim()}
            className="px-4 py-2 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] text-xs font-semibold flex items-center gap-1.5 self-start disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{running ? "Running Harness..." : "Run Agent Task"}</span>
          </button>
        </div>
        {error && <p className="text-xs text-[#F87171]">{error}</p>}
      </form>

      {/* Task History + Step Trace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-4 border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E293B] text-xs font-medium text-[#94A3B8]">
            Recent Runs ({tasks.length})
          </div>
          <div className="divide-y divide-[#1E293B] max-h-96 overflow-y-auto">
            {tasks.length === 0 ? (
              <div className="p-5 text-xs text-[#64748B]">No agent tasks executed yet.</div>
            ) : (
              tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedTaskId(t.id)}
                  className={`w-full text-left px-4 py-3 transition-colors ${
                    activeTask?.id === t.id ? "bg-[#0F172A]" : "hover:bg-[#0F172A]/50"
                  }`}
                >
                  <div className="text-xs text-[#F8FAFC] line-clamp-2">{t.request_text}</div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] font-mono text-[#94A3B8]">
                    <span>{t.step_count} steps</span>
                    <span
                      className={
                        t.status === "completed" ? "text-[#34D399]" : "text-[#FBBF24]"
                      }
                    >
                      {t.status}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="lg:col-span-8 border border-[#1E293B] bg-[#111827] rounded-lg p-5 space-y-4">
          {!activeTask ? (
            <div className="text-xs text-[#64748B] py-10 text-center">
              Run a task to inspect Manifest-dispatched tool steps, SQLite citations, and Permission Gate decisions.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#1E293B] pb-3">
                <div>
                  <div className="text-xs font-mono text-[#94A3B8]">{activeTask.id}</div>
                  <p className="text-sm text-[#F8FAFC] mt-1">{activeTask.output?.summary || activeTask.request_text}</p>
                </div>
                {activeTask.changeset_id && (
                  <button
                    type="button"
                    onClick={onOpenReview}
                    className="px-3 py-1.5 rounded-md border border-[#38BDF8] text-[#38BDF8] hover:bg-[#38BDF8]/10 text-xs font-medium"
                  >
                    Open in Review Inbox
                  </button>
                )}
              </div>

              <div className="space-y-2">
                {activeTask.steps.map((s) => {
                  const blocked = s.status === "blocked" || s.decision === "approval_required";
                  return (
                    <div
                      key={s.step}
                      className="border border-[#1E293B] bg-[#0B1120] rounded-md px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono">
                          <Terminal className="w-3.5 h-3.5 text-[#38BDF8]" />
                          <span className="text-[#64748B]">#{s.step}</span>
                          <span className="text-[#F8FAFC] font-medium">{s.action}</span>
                        </div>
                        <span
                          className={`font-mono text-[11px] uppercase ${
                            blocked ? "text-[#FBBF24]" : "text-[#34D399]"
                          }`}
                        >
                          {s.decision}
                        </span>
                      </div>
                      <div className="mt-1.5 text-[11px] font-mono text-[#94A3B8] break-all">
                        Citations: {s.cited_record_ids.length} record(s) · {s.cited_rule_ids.length} rule(s)
                        {s.cited_record_ids.length > 0 && ` [${s.cited_record_ids.slice(0, 3).join(", ")}${s.cited_record_ids.length > 3 ? "…" : ""}]`}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Immutable 11-Action Manifest Registry */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[#1E293B] flex items-center justify-between">
          <span className="text-xs font-semibold text-[#F8FAFC]">
            Immutable Action Manifest ({manifest.length} Actions)
          </span>
          <span className="text-[11px] text-[#64748B]">Code-enforced read-only registry</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-2.5 px-4">Action</th>
                <th className="py-2.5 px-4">Description</th>
                <th className="py-2.5 px-4">Risk</th>
                <th className="py-2.5 px-4">Role</th>
                <th className="py-2.5 px-4 text-right">Agent Gate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {manifest.map((m) => (
                <tr key={m.name} className="hover:bg-[#0F172A]/60">
                  <td className="py-2.5 px-4 font-mono text-[#F8FAFC]">{m.name}</td>
                  <td className="py-2.5 px-4 text-[#94A3B8]">{m.description}</td>
                  <td
                    className={`py-2.5 px-4 font-mono uppercase ${
                      m.risk_level === "high"
                        ? "text-[#F87171]"
                        : m.risk_level === "medium"
                          ? "text-[#FBBF24]"
                          : "text-[#34D399]"
                    }`}
                  >
                    {m.risk_level}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[#CBD5E1]">{m.required_role}</td>
                  <td className="py-2.5 px-4 text-right font-mono">
                    {m.agent_allowed ? (
                      <span className="text-[#34D399] inline-flex items-center gap-1">
                        <ShieldCheck className="w-3.5 h-3.5" /> Allow
                      </span>
                    ) : (
                      <span className="text-[#F87171] inline-flex items-center gap-1">
                        <ShieldAlert className="w-3.5 h-3.5" /> Human Only
                      </span>
                    )}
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
