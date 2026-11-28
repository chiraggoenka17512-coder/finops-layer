import React, { useState } from "react";
import { Upload, FolderSearch, Calculator, Play, RefreshCw } from "lucide-react";
import { apiJson, apiUpload, formatInr } from "../api";
import type { AuthUser, TaxTable, WatchedFile } from "../types";

interface Props {
  user: AuthUser;
  watchedFiles: WatchedFile[];
  watchDirs: string[];
  taxTables: TaxTable[];
  onRefreshAll: () => Promise<void>;
}

export function IntakeTaxView({ user, watchedFiles, watchDirs, taxTables, onRefreshAll }: Props) {
  const [uploading, setUploading] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [notice, setNotice] = useState("");

  // GST Calculator state
  const [hsn, setHsn] = useState("998314");
  const [amount, setAmount] = useState("10000");
  const [gstin, setGstin] = useState("27AABCA1234A1ZJ");
  const [taxResult, setTaxResult] = useState<Record<string, unknown> | null>(null);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setNotice("");
    try {
      const res = await apiUpload<{ ingested: number; duplicates_skipped: number; filename: string }>(
        "/api/intake/upload",
        file
      );
      await onRefreshAll();
      setNotice(
        res.ingested > 0
          ? `Ingested ${res.ingested} record(s) from ${res.filename}.`
          : `Skipped duplicate file ${res.filename} (SHA-256 already indexed).`
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    setNotice("");
    try {
      const res = await apiJson<{ scanned: number; ingested: number }>("/api/watcher/rescan", {
        method: "POST",
        body: {},
      });
      await onRefreshAll();
      setNotice(`Scanned ${res.scanned} file(s) across watched folders; ingested ${res.ingested} new record(s).`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setRescanning(false);
    }
  };

  const handleSimulate = async () => {
    setSimulating(true);
    setNotice("");
    try {
      const res = await apiJson<{ ingested: number; duplicates_skipped: number }>("/api/intake/simulate", {
        method: "POST",
        body: { start_date: "2026-01-01", end_date: "2026-12-31", vendors: [], channel: "gmail" },
      });
      await onRefreshAll();
      setNotice(
        `Demo Intake Simulator: ${res.ingested} ingested, ${res.duplicates_skipped} duplicate(s) skipped.`
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Simulation failed");
    } finally {
      setSimulating(false);
    }
  };

  const handleLookupTax = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiJson<Record<string, unknown>>("/api/tax/lookup", {
        method: "POST",
        body: { hsn_sac: hsn.trim(), amount: Number(amount || 0), supplier_gstin: gstin.trim() },
      });
      setTaxResult(res);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Tax lookup failed");
    }
  };

  const activeTable = taxTables.find((t) => t.active) || taxTables[0] || null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[#F8FAFC]">
            Watched Files, Intake &amp; GST Tax Table
          </h2>
          <p className="text-xs text-[#94A3B8] mt-0.5 font-mono">
            WATCH_DIRS: {watchDirs.join(", ") || "./data/watch"} · SHA-256 Deduplicated
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="cursor-pointer px-3 py-1.5 rounded-md bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] text-xs font-semibold inline-flex items-center gap-1.5">
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? "Uploading..." : "Upload Invoice (.xlsx/.csv/.pdf/.xml)"}</span>
            <input type="file" className="hidden" onChange={handleUpload} disabled={uploading} />
          </label>
          <button
            type="button"
            onClick={handleSimulate}
            disabled={simulating}
            className="px-3 py-1.5 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5 text-[#38BDF8]" />
            <span>Demo Intake Simulator</span>
          </button>
          <button
            type="button"
            onClick={handleRescan}
            disabled={rescanning}
            className="px-3 py-1.5 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rescanning ? "animate-spin" : ""}`} />
            <span>Rescan Folders</span>
          </button>
        </div>
      </div>

      {notice && (
        <div className="border border-[#1E293B] bg-[#111827] rounded-md px-4 py-2.5 text-xs text-[#CBD5E1]">
          {notice}
        </div>
      )}

      {/* Watched Files Table */}
      <div className="border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-[#1E293B] flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#F8FAFC]">
            <FolderSearch className="w-4 h-4 text-[#38BDF8]" />
            <span>Watched &amp; Indexed Files ({watchedFiles.length})</span>
          </div>
          <span className="text-[11px] text-[#64748B]">Auto-ignores ~$ lock files &amp; unsupported extensions</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                <th className="py-2.5 px-5">Filename</th>
                <th className="py-2.5 px-5">Source</th>
                <th className="py-2.5 px-5">Type</th>
                <th className="py-2.5 px-5 text-right">Records</th>
                <th className="py-2.5 px-5">SHA-256</th>
                <th className="py-2.5 px-5 text-right">Indexed At</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {watchedFiles.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-5 text-center text-[#64748B]">
                    No files indexed yet. Drop files into WATCH_DIRS or upload above.
                  </td>
                </tr>
              ) : (
                watchedFiles.slice(0, 30).map((f) => (
                  <tr key={f.id} className="hover:bg-[#0F172A]/60">
                    <td className="py-2.5 px-5 font-mono text-[#F8FAFC]">{f.filename}</td>
                    <td className="py-2.5 px-5 text-[#94A3B8]">{f.source}</td>
                    <td className="py-2.5 px-5 font-mono uppercase text-[#94A3B8]">{f.file_type}</td>
                    <td className="py-2.5 px-5 font-mono tabular-nums text-right text-[#F8FAFC]">
                      {f.record_count}
                    </td>
                    <td className="py-2.5 px-5 font-mono text-[11px] text-[#64748B]">
                      {f.sha256.slice(0, 14)}…
                    </td>
                    <td className="py-2.5 px-5 font-mono text-right text-[#94A3B8]">
                      {f.ingested_at.slice(0, 19).replace("T", " ")}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* GST Tax Calculator & Active Schedule */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-5 border border-[#1E293B] bg-[#111827] rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#F8FAFC]">
            <Calculator className="w-4 h-4 text-[#38BDF8]" />
            <span>HSN/SAC &amp; GSTIN Tax Lookup</span>
          </div>
          <form onSubmit={handleLookupTax} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-[#94A3B8] mb-1">HSN / SAC Code</label>
                <input
                  type="text"
                  value={hsn}
                  onChange={(e) => setHsn(e.target.value)}
                  className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-1.5 font-mono text-xs text-[#F8FAFC]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#94A3B8] mb-1">Taxable Amount (INR)</label>
                <input
                  type="number"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-1.5 font-mono text-xs text-[#F8FAFC]"
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] text-[#94A3B8] mb-1">Supplier GSTIN (15-char)</label>
              <input
                type="text"
                value={gstin}
                onChange={(e) => setGstin(e.target.value)}
                className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-1.5 font-mono text-xs text-[#F8FAFC]"
              />
            </div>
            <button
              type="submit"
              className="w-full py-2 rounded-md bg-[#1E293B] hover:bg-[#334155] text-xs font-medium text-[#F8FAFC]"
            >
              Validate GSTIN &amp; Compute Split
            </button>
          </form>

          {taxResult && (
            <div className="border-t border-[#1E293B] pt-3 space-y-1.5 text-xs font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="text-[#94A3B8]">Status / Schedule</span>
                <span className={taxResult.status === "ok" ? "text-[#34D399]" : "text-[#F87171]"}>
                  {String(taxResult.status).toUpperCase()} · {String(taxResult.tax_table_version)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#94A3B8]">GSTIN Valid / State</span>
                <span className="text-[#F8FAFC]">
                  {taxResult.gstin_valid ? "VALID" : "INVALID"} · State {String(taxResult.place_of_supply)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#94A3B8]">Rate / CGST / SGST / IGST</span>
                <span className="text-[#F8FAFC]">
                  {Number(taxResult.rate_pct)}% · {Number(taxResult.cgst)} / {Number(taxResult.sgst)} / {Number(taxResult.igst)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#94A3B8]">Total Invoice</span>
                <span className="text-[#38BDF8]">{formatInr(Number(taxResult.total_amount || 0))}</span>
              </div>
              {Boolean(taxResult.hold_reason) && (
                <div className="text-[11px] text-[#FBBF24] pt-1">{String(taxResult.hold_reason)}</div>
              )}
            </div>
          )}
        </div>

        <div className="lg:col-span-7 border border-[#1E293B] bg-[#111827] rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-[#1E293B] flex items-center justify-between">
            <span className="text-xs font-semibold text-[#F8FAFC]">
              Active GST Council Schedule ({activeTable?.version || "v1"})
            </span>
            <span className="text-[11px] font-mono text-[#94A3B8]">
              {taxTables.length} version(s) preserved · {user.role === "finance_lead" ? "Lead can activate v2" : "Read-only"}
            </span>
          </div>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1E293B] text-[11px] uppercase tracking-wider text-[#64748B]">
                  <th className="py-2 px-4">HSN/SAC</th>
                  <th className="py-2 px-4">Description</th>
                  <th className="py-2 px-4 text-right">Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {(activeTable?.rules || []).map((r) => (
                  <tr key={r.id} className="hover:bg-[#0F172A]/60">
                    <td className="py-2 px-4 font-mono text-[#F8FAFC]">{r.hsn_sac}</td>
                    <td className="py-2 px-4 text-[#CBD5E1]">{r.description}</td>
                    <td className="py-2 px-4 font-mono tabular-nums text-right text-[#38BDF8]">
                      {r.rate_pct}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
