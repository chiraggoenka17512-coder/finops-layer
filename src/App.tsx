import React, { useCallback, useEffect, useState } from "react";
import {
  LayoutDashboard,
  Inbox,
  AlertOctagon,
  FolderKanban,
  Cpu,
  BookOpen,
  LogOut,
  ShieldCheck,
} from "lucide-react";
import { apiJson, buildWsUrl, setAuthToken } from "./api";
import { AuthGate } from "./components/AuthGate";
import { BriefingView } from "./components/BriefingView";
import { IntakeTaxView } from "./components/IntakeTaxView";
import { IssuesView } from "./components/IssuesView";
import { ReviewInboxView } from "./components/ReviewInboxView";
import { RulebookAuditView } from "./components/RulebookAuditView";
import { TasksTraceView } from "./components/TasksTraceView";
import { VoiceDock } from "./components/VoiceDock";
import type {
  AgentTask,
  AuditEvent,
  AuthStatus,
  AuthUser,
  ChangeSet,
  FormatProfile,
  IssueRow,
  LiveLedgerRow,
  ManifestAction,
  MorningBriefing,
  RuleRow,
  RuleRun,
  SnapshotRow,
  TaxTable,
  WatchedFile,
} from "./types";

type TabId = "briefing" | "review" | "issues" | "intake" | "tasks" | "rulebook";

export function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<TabId>("briefing");
  const [wsLive, setWsLive] = useState(false);

  // Domain state
  const [briefing, setBriefing] = useState<MorningBriefing | null>(null);
  const [changesets, setChangesets] = useState<ChangeSet[]>([]);
  const [selectedCsIndex, setSelectedCsIndex] = useState(0);
  const [liveTally, setLiveTally] = useState<LiveLedgerRow[]>([]);
  const [liveAnaplan, setLiveAnaplan] = useState<LiveLedgerRow[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotRow[]>([]);
  const [issues, setIssues] = useState<IssueRow[]>([]);
  const [watchedFiles, setWatchedFiles] = useState<WatchedFile[]>([]);
  const [watchDirs, setWatchDirs] = useState<string[]>([]);
  const [taxTables, setTaxTables] = useState<TaxTable[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [manifest, setManifest] = useState<ManifestAction[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [ruleRuns, setRuleRuns] = useState<RuleRun[]>([]);
  const [profiles, setProfiles] = useState<FormatProfile[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);

  const refreshAll = useCallback(async () => {
    const [
      bRes,
      csRes,
      tallyRes,
      anaplanRes,
      snapRes,
      issRes,
      wfRes,
      ttRes,
      taskRes,
      manRes,
      ruleRes,
      profRes,
      audRes,
    ] = await Promise.all([
      apiJson<MorningBriefing>("/api/voice/briefing"),
      apiJson<{ changesets: ChangeSet[] }>("/api/changesets"),
      apiJson<{ entries: LiveLedgerRow[] }>("/api/live/tally"),
      apiJson<{ entries: LiveLedgerRow[] }>("/api/live/anaplan"),
      apiJson<{ snapshots: SnapshotRow[] }>("/api/snapshots"),
      apiJson<{ issues: IssueRow[] }>("/api/issues"),
      apiJson<{ files: WatchedFile[]; watch_dirs: string[] }>("/api/watcher/files"),
      apiJson<{ tax_tables: TaxTable[] }>("/api/tax-tables"),
      apiJson<{ tasks: AgentTask[] }>("/api/tasks"),
      apiJson<{ actions: ManifestAction[] }>("/api/manifest"),
      apiJson<{ rules: RuleRow[]; runs: RuleRun[] }>("/api/rules"),
      apiJson<{ profiles: FormatProfile[] }>("/api/format-profiles"),
      apiJson<{ events: AuditEvent[] }>("/api/audit"),
    ]);

    setBriefing(bRes);
    setChangesets(csRes.changesets || []);
    setLiveTally(tallyRes.entries || []);
    setLiveAnaplan(anaplanRes.entries || []);
    setSnapshots(snapRes.snapshots || []);
    setIssues(issRes.issues || []);
    setWatchedFiles(wfRes.files || []);
    setWatchDirs(wfRes.watch_dirs || []);
    setTaxTables(ttRes.tax_tables || []);
    setTasks(taskRes.tasks || []);
    setManifest(manRes.actions || []);
    setRules(ruleRes.rules || []);
    setRuleRuns(ruleRes.runs || []);
    setProfiles(profRes.profiles || []);
    setAuditEvents(audRes.events || []);
  }, []);

  // Boot: check auth status and active session cookie
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const status = await apiJson<AuthStatus>("/api/auth/status");
        if (!mounted) return;
        setAuthStatus(status);
        try {
          const me = await apiJson<AuthUser>("/api/auth/me");
          if (mounted) setUser(me);
        } catch {
          // not logged in yet
        }
      } finally {
        if (mounted) setBooting(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  // Load workspace data and attach /ws/events once signed in
  useEffect(() => {
    if (!user) return;
    refreshAll().catch(() => {});

    let active = true;
    const ws = new WebSocket(buildWsUrl("/ws/events"));
    ws.onopen = () => {
      if (active) setWsLive(true);
    };
    ws.onclose = () => {
      if (active) setWsLive(false);
    };
    ws.onmessage = () => {
      refreshAll().catch(() => {});
    };
    return () => {
      active = false;
      ws.close();
    };
  }, [user, refreshAll]);

  // Global J / K / A keyboard shortcuts for Review Inbox, strictly guarded inside INPUT / TEXTAREA / SELECT
  useEffect(() => {
    if (!user || tab !== "review") return;

    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() || "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }

      const key = ev.key.toLowerCase();
      if (key === "j" && changesets.length > 0) {
        ev.preventDefault();
        setSelectedCsIndex((i) => Math.min(changesets.length - 1, i + 1));
      } else if (key === "k" && changesets.length > 0) {
        ev.preventDefault();
        setSelectedCsIndex((i) => Math.max(0, i - 1));
      } else if (key === "a") {
        const current = changesets[selectedCsIndex];
        if (
          current &&
          current.status === "pending" &&
          (current.replay_report?.control_breaks?.length || 0) === 0
        ) {
          ev.preventDefault();
          apiJson(`/api/changesets/${current.id}/approve`, {
            method: "POST",
            body: { comment: "Approve reviewed change (keyboard shortcut A)" },
          })
            .then(() => refreshAll())
            .catch(() => {});
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [user, tab, changesets, selectedCsIndex, refreshAll]);

  const handleLogout = async () => {
    try {
      await apiJson("/api/auth/logout", { method: "POST", body: {} });
    } catch {
      // ignore
    }
    setAuthToken(null);
    setUser(null);
  };

  if (booting) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-[#94A3B8] flex items-center justify-center text-xs font-mono">
        Loading FinOps Layer...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        authStatus={
          authStatus || {
            configured: true,
            needs_setup: false,
            lead_user: "lead",
            operator_user: "operator",
          }
        }
        onAuthenticated={(u) => setUser(u)}
      />
    );
  }

  const pendingCount = changesets.filter((c) => c.status === "pending").length;
  const openIssuesCount = issues.filter((i) => i.status === "open").length;

  const navItems: Array<{ id: TabId; label: string; icon: React.ReactNode; count?: number }> = [
    { id: "briefing", label: "Briefing", icon: <LayoutDashboard className="w-4 h-4" /> },
    { id: "review", label: "Review Inbox", icon: <Inbox className="w-4 h-4" />, count: pendingCount },
    { id: "issues", label: "Issues", icon: <AlertOctagon className="w-4 h-4" />, count: openIssuesCount },
    { id: "intake", label: "Watched & Tax", icon: <FolderKanban className="w-4 h-4" /> },
    { id: "tasks", label: "Tasks & Trace", icon: <Cpu className="w-4 h-4" /> },
    { id: "rulebook", label: "Rulebook & Audit", icon: <BookOpen className="w-4 h-4" /> },
  ];

  return (
    <div className="min-h-screen bg-[#0B1120] text-[#F8FAFC] flex">
      {/* Left Sidebar (256px) */}
      <aside className="w-60 shrink-0 border-r border-[#1E293B] bg-[#0F172A] flex flex-col">
        <div className="px-5 py-4 border-b border-[#1E293B] flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-md bg-[#111827] border border-[#1E293B] flex items-center justify-center text-[#38BDF8]">
            <ShieldCheck className="w-4 h-4" />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight text-[#F8FAFC]">FinOps Layer</div>
            <div className="text-[11px] text-[#64748B]">Finance Operating Layer</div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                  active
                    ? "bg-[#1E293B] text-[#F8FAFC]"
                    : "text-[#94A3B8] hover:text-[#F8FAFC] hover:bg-[#1E293B]/40"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <span className={active ? "text-[#38BDF8]" : "text-[#64748B]"}>{item.icon}</span>
                  <span>{item.label}</span>
                </span>
                {item.count !== undefined && item.count > 0 && (
                  <span className="font-mono tabular-nums text-[11px] text-[#38BDF8]">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#1E293B] space-y-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#94A3B8] font-mono">{user.username}</span>
            <span className="text-[#64748B] font-mono">
              {user.role === "finance_lead" ? "Lead" : "Operator"}
            </span>
          </div>
          <div className="flex items-center justify-between text-[11px] text-[#64748B]">
            <span className="flex items-center gap-1.5">
              <span
                className={`w-1.5 h-1.5 rounded-full ${wsLive ? "bg-[#34D399]" : "bg-[#64748B]"}`}
              />
              <span>{wsLive ? "Watcher Live" : "Connecting"}</span>
            </span>
            <button
              type="button"
              onClick={handleLogout}
              className="text-[#94A3B8] hover:text-[#F8FAFC] inline-flex items-center gap-1"
            >
              <LogOut className="w-3 h-3" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <VoiceDock onTaskTriggered={() => refreshAll().catch(() => {})} />

        <main className="flex-1 p-6 max-w-6xl w-full mx-auto">
          {tab === "briefing" && (
            <BriefingView
              briefing={briefing}
              onRefreshAll={refreshAll}
              onNavigate={(next) => setTab(next as TabId)}
            />
          )}
          {tab === "review" && (
            <ReviewInboxView
              user={user}
              changesets={changesets}
              selectedIndex={selectedCsIndex}
              onSelectIndex={setSelectedCsIndex}
              liveTally={liveTally}
              liveAnaplan={liveAnaplan}
              snapshots={snapshots}
              onRefreshAll={refreshAll}
            />
          )}
          {tab === "issues" && (
            <IssuesView issues={issues} onRefreshAll={refreshAll} />
          )}
          {tab === "intake" && (
            <IntakeTaxView
              user={user}
              watchedFiles={watchedFiles}
              watchDirs={watchDirs}
              taxTables={taxTables}
              onRefreshAll={refreshAll}
            />
          )}
          {tab === "tasks" && (
            <TasksTraceView
              tasks={tasks}
              manifest={manifest}
              onRefreshAll={refreshAll}
              onOpenReview={() => setTab("review")}
            />
          )}
          {tab === "rulebook" && (
            <RulebookAuditView
              user={user}
              rules={rules}
              ruleRuns={ruleRuns}
              profiles={profiles}
              auditEvents={auditEvents}
              onRefreshAll={refreshAll}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
