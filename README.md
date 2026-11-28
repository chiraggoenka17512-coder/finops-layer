# FinOps Layer — Agent-Native Finance Operating Layer

A self-hosted, single-container supervised finance operating console built with **Node.js 22 (Express + built-in `node:sqlite` + WebSockets + Chokidar)** and **React (Vite + TypeScript + Tailwind CSS)**.

## Core Capabilities

- **Always-On File Watcher (`WATCH_DIRS`) & Multi-Format Intake**: Continuously watches mounted folders for `.xlsx`, `.csv`, `.pdf`, `.txt`, Tally Prime `.xml`, and `.json` files (ignoring `~$*` lock files and unsupported extensions), deduplicates via SHA-256 across all channels, learns Excel/Tally column profiles, and pushes live updates over `/ws/events`.
- **Gmail, WhatsApp & Demo Intake Simulator**: Includes Gmail OAuth2 filter configuration, Meta WhatsApp Business Cloud webhook (`GET` verify challenge + `POST` HMAC-SHA256 verification), and an offline Demo Intake Simulator.
- **Versioned GST Council Schedule & GSTR-2B Compliance**: Validates 15-character Indian GSTIN Mod-36 checksums, splits intra-state CGST+SGST vs inter-state IGST, enforces strict holds on missing/unknown HSN/SAC codes without guessing rates, preserves historical v1 tax versions on posted entries when activating v2, flags `>2.5x` historical vendor amount outliers, tracks statutory filing deadlines (TDS, GSTR-1, GSTR-2B, GSTR-3B), and offers one-click suggested fixes.
- **Working-Model Rulebook**: Extracts `vendor -> ledger_code, cost_center, hsn_sac` rules with evidence and counter-example IDs, tracks accuracy delta across runs, and lets Finance Leads approve, edit, or reject rules.
- **Strict Agent Harness**: Bounded task loop (`MAX_AGENT_STEPS <= 12`), immutable 11-action Manifest Registry, JSON schema Dispatcher, code-enforced Permission Gate (hard-blocking autonomous `apply_change` and `rollback_change`), SQLite Citation Verification, and append-only `audit_events` protected by SQLite triggers.
- **Isolated Sandbox, 90-Day Replay & Atomic Rollback**: Generates format-matched `.xlsx` workbooks and XML-escaped Tally Prime vouchers, runs 90-day control-break replay, supports single-click **Approve reviewed change** (`J`/`K`/`A` shortcuts) to Tally & Anaplan adapters, and captures atomic pre/post snapshots for exact rollback.
- **Proactive Morning Briefing & Live Voice**: `GET /api/voice/briefing` and authenticated `/ws/voice` WebSocket paired with browser Web Speech STT/TTS.

## Quick Start

```bash
npm install
npm run build
npm run dev
```

Visit `http://localhost:3000`. On first run without `LEAD_PASS` set in `.env`, the UI prompts you to create the Finance Lead password (salted & hashed with `scrypt`). You can also configure credentials via `.env` (see `.env.example`).

## Testing & Verification

```bash
npm run lint
npm run build
node e2e/run_e2e.mjs --base-url http://localhost:3000 --tier all
```
