import React, { useState } from "react";
import { Lock, ShieldCheck, ArrowRight } from "lucide-react";
import { apiJson, setAuthToken } from "../api";
import type { AuthStatus, AuthUser } from "../types";

interface Props {
  authStatus: AuthStatus;
  onAuthenticated: (user: AuthUser) => void;
}

export function AuthGate({ authStatus, onAuthenticated }: Props) {
  const [username, setUsername] = useState(authStatus.lead_user || "lead");
  const [password, setPassword] = useState("");
  const [opUsername, setOpUsername] = useState(authStatus.operator_user || "operator");
  const [opPassword, setOpPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const res = await apiJson<AuthUser & { token?: string }>("/api/auth/login", {
        method: "POST",
        body: { username: username.trim(), password },
      });
      if (res.token) setAuthToken(res.token);
      onAuthenticated({
        username: res.username,
        role: res.role,
        approval_threshold: res.approval_threshold,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleInitialSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password.length < 8) {
      setError("Finance Lead password must be at least 8 characters.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiJson<AuthUser & { token?: string }>("/api/auth/setup", {
        method: "POST",
        body: {
          lead_username: username.trim(),
          lead_password: password,
          operator_username: opUsername.trim(),
          operator_password: opPassword,
        },
      });
      if (res.token) setAuthToken(res.token);
      onAuthenticated({
        username: res.username,
        role: res.role,
        approval_threshold: res.approval_threshold,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Initial setup failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B1120] text-[#F8FAFC] flex items-center justify-center p-6">
      <div className="w-full max-w-md border border-[#1E293B] bg-[#111827] rounded-lg p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-9 h-9 rounded-md bg-[#0F172A] border border-[#1E293B] flex items-center justify-center text-[#38BDF8]">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[#F8FAFC]">FinOps Layer</h1>
            <p className="text-xs text-[#94A3B8]">
              {authStatus.needs_setup
                ? "First-Run Workspace Credential Setup"
                : "Supervised Finance Operating Console"}
            </p>
          </div>
        </div>

        {authStatus.needs_setup ? (
          <form onSubmit={handleInitialSetup} className="space-y-4">
            <p className="text-xs leading-relaxed text-[#94A3B8]">
              Claim this self-hosted workspace by creating the Finance Lead password (stored salted &amp; hashed with scrypt).
              You may also optionally create a Finance Operator login.
            </p>
            <div>
              <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">
                Finance Lead Username
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">
                Finance Lead Password (min 8 chars)
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                placeholder="Choose a strong password"
                className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
              />
            </div>
            <div className="pt-2 border-t border-[#1E293B] grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">
                  Operator Username (opt)
                </label>
                <input
                  type="text"
                  value={opUsername}
                  onChange={(e) => setOpUsername(e.target.value)}
                  className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">
                  Operator Password (opt)
                </label>
                <input
                  type="password"
                  value={opPassword}
                  onChange={(e) => setOpPassword(e.target.value)}
                  placeholder="Optional"
                  className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
                />
              </div>
            </div>

            {error && <p className="text-xs text-[#F87171]">{error}</p>}

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] font-medium text-sm py-2.5 rounded-md transition-colors disabled:opacity-50"
            >
              <Lock className="w-4 h-4" />
              {submitting ? "Initializing..." : "Initialize & Sign In"}
            </button>
          </form>
        ) : (
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">Username</label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                autoComplete="username"
                className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#94A3B8] mb-1.5">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-2 text-sm text-[#F8FAFC] focus:outline-none focus:border-[#38BDF8]"
              />
            </div>

            {error && <p className="text-xs text-[#F87171]">{error}</p>}

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 bg-[#38BDF8] hover:bg-[#0EA5E9] text-[#0B1120] font-medium text-sm py-2.5 rounded-md transition-colors disabled:opacity-50"
            >
              <span>{submitting ? "Signing in..." : "Sign In"}</span>
              <ArrowRight className="w-4 h-4" />
            </button>

            <p className="text-xs text-[#64748B] pt-2 border-t border-[#1E293B]">
              Roles: <span className="font-mono text-[#94A3B8]">{authStatus.lead_user}</span> (Finance Lead) ·{" "}
              <span className="font-mono text-[#94A3B8]">{authStatus.operator_user}</span> (Finance Operator)
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
