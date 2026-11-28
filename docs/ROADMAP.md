# Remaining Work — Agent-Native Finance Operating Layer

This document is the build backlog for turning the current scaffold into the full
**Agent-Native Finance Operating Layer** described in the original spec.

## Status snapshot

| Item | State |
| --- | --- |
| GitHub repository (`finops-layer`, private) | ✅ created |
| Initial commit of backend + `data/` + `e2e/` + `.gitignore` | ✅ pushed (`master`) |
| `.gitignore` excluding `target/`, `node_modules/`, `.env`, local DBs | ✅ done |
| M2 domain logic (tax, ingest, rules, compliance) | ⬜ not started |
| Agent harness (manifest, dispatcher, gate, citations, audit) | ⬜ not started |
| Frontend UI | ⬜ not started |
| Docker image & compose | ⬜ not started |
| CI / GitHub Actions | ⬜ not started |
| End-to-end demo script | ⬜ not started |
| Docs & READMEs | ⬜ not started |
| Permission & security hardening | ⬜ not started |

Legend: ✅ done · 🟡 partial · ⬜ not started

---

## 1️⃣ M2 domain logic — tax, ingest, rules, compliance

**What it must do**

- Load GST/Tax rates from `data/gst_rates_*.json` and expose lookup functions.
- Pull invoices from Gmail (date/vendor filter) and from WhatsApp/file drops.
- Parse CSV/XLSX/PDF invoices and store them as `Record` rows.
- Scan existing records + corrections to propose `Rule` objects (evidence count,
  counter-examples).
- Run GSTR-2B compliance checks (duplicate invoices, amount limits, missing vendor,
  deadline alerts).

**How to implement**

- [ ] `tax.rs` — replace the stub with:
  - `load_rates(pool)` that reads the JSON file, validates the schema, and inserts
    into the `gst_rates` table.
  - `lookup_rate(hsn_code) -> GstRate` helper plus `total_rate()`.
- [ ] `ingest.rs` — implement three async functions:
  - `ingest_gmail(date_range, vendor)` — Gmail REST API (OAuth2): list messages,
    download attachments, convert PDFs via `pdf-extract`, parse CSV/XLSX via
    `calamine` / `rust_xlsxwriter`.
  - `ingest_whatsapp()` — mock endpoint that receives a JSON payload (swap for a
    real webhook later).
  - `ingest_local_folder(path)` — watch `watch_dirs` (already in `config`) and
    stream new files into the SQLite `records` table.
- [ ] `rules.rs` — add the real rule-learning algorithm:
  - Load all records, group by vendor, GL account, HSN, etc.
  - For each pattern compute support/confidence and create a `Rule` row with
    `evidence_ids` and any `counter_example_ids`.
  - Export a JSON `proposed-rules` list for the UI.
- [ ] `compliance.rs` — implement `check_compliance()`:
  - Run the 90-day replay, flag control breaks (duplicate invoice, amount above
    threshold, unknown vendor), write `Issue` rows, return a summary JSON.

---

## 2️⃣ Agent harness — manifest, dispatcher, permission gate, citation check, audit log

**What it must do**

- Expose a manifest JSON listing every allowed action (`read_records`,
  `match_invoice`, `propose_rule`, `write_sandbox`, `run_replay`,
  `request_approval`, `apply_change`, `rollback_change`) with input schemas, risk
  level, and required approver role.
- The tool dispatcher reads a task request, validates the action against the
  manifest, deserialises inputs, and calls the corresponding Rust function.
- The permission gate blocks high-risk actions (`apply_change`, or anything above
  a configured amount) unless a human approval record exists.
- The citation check forces every agent step to return the IDs of the
  `Record`s/`Rule`s it used; uncited steps are rejected and retried.
- The audit logger writes every action (actor, inputs, outputs, timestamps,
  rule/evidence IDs) into `audit_events`.

**How to implement**

- [ ] `manifest.rs` — a static `MANIFEST: &'static str` JSON (or load from file).
  Define `struct ActionSpec { name, description, schema, risk, approver_role }`
  and generate JSON Schema with `schemars`.
- [ ] `agent.rs` — `dispatch(action: &str, payload: Value) -> Result<Value>`:
  - Look up the manifest entry and validate the payload with the `jsonschema` crate.
  - Call the matching backend function (e.g. `read_records`, `propose_rule`).
- [ ] `permission_gate(action, payload, user)` — check risk and amount thresholds;
  when blocked return `{ "status": "approval_required" }`.
- [ ] `require_citations!(ids)` macro — ensure the ID array is non-empty; otherwise
  return an error the orchestrator retries.
- [ ] Extend `Db::exec` with `audit_event(action, actor, input, output, citations)`
  inserting into the existing `audit_events` table.

---

## 3️⃣ Frontend UI — dashboard, one-click approval, voice input, file watcher, issues tab

**What it must do**

- Show an Inbox with pending change-sets, diffs, and replay results.
- Provide Approve / Reject / Comment buttons (the approve button text must be
  **"Approve reviewed change"**).
- Voice entry field that streams audio to an LLM (Gemini Live / OpenAI Realtime)
  and shows the transcribed text.
- Real-time file-watcher indicator that highlights new files in the watch dirs.
- Issues/Mismatches tab listing compliance warnings.

**How to implement**

- [ ] Scaffold a React + Vite app under `frontend/`
  (`npm create vite@latest frontend --template react-ts`).
- [ ] Add UI libraries from the `AGENTS.md` routing matrix:
  - Core primitives from `coss/ui` / `shadcn/ui` for forms, tables, dialogs.
  - Motion components from Bencho/Componentry for button hover / loading states.
- [ ] Implement the API client (`src/api.ts`) calling the Axum backend (`/api/*`).
- [ ] Dashboard components:
  - `ChangeSetList` — fetch `/api/changesets`, render the diff
    (`react-diff-viewer`).
  - `ApprovalBar` — "Approve reviewed change" / "Reject" buttons, `POST /api/approve`.
  - `VoiceBar` — Web Speech API or Gemini Live integration (stream audio, show
    transcription, submit as a task).
  - `WatchIndicator` — subscribe to `/ws/watch`, which the backend emits on new
    files via the `notify` crate.
- [ ] Add routing (`react-router-dom`) for Inbox, Issues, Settings.
- [ ] Serve the built static files from Axum (`tower-http::services::ServeDir`).

---

## 4️⃣ Docker image & compose

**What it must do**

- A single container that runs the backend, serves the frontend, and mounts a
  persistent SQLite volume.
- `docker-compose.yml` spins up the container (and optionally a separate DB volume).

**How to implement**

- [ ] Write a `Dockerfile` in the project root (three stages: Rust build → frontend
  build → slim runtime):

  ```dockerfile
  FROM rust:1.78 AS builder
  WORKDIR /app
  COPY backend/ ./backend
  RUN cd backend && cargo build --release

  FROM node:20-alpine AS frontend-builder
  WORKDIR /frontend
  COPY frontend/ ./
  RUN npm install && npm run build

  FROM debian:bookworm-slim
  COPY --from=builder /app/backend/target/release/finops-layer /usr/local/bin/finops
  COPY --from=frontend-builder /frontend/dist /usr/local/share/finops/frontend
  VOLUME /data
  EXPOSE 8080
  CMD ["finops", "--data-dir", "/data"]
  ```

- [ ] Write `docker-compose.yml`:

  ```yaml
  services:
    finops:
      build: .
      ports:
        - "8080:8080"
      volumes:
        - finops-data:/data
      environment:
        - LLM_PROVIDER=scripted
        - VOICE_PROVIDER=browser

  volumes:
    finops-data:
  ```

  > Note: the top-level `version:` key is obsolete in Compose v2 and is omitted.

---

## 5️⃣ CI / GitHub Actions workflow

**What it must do**

- Run `cargo test` for the Rust backend.
- Run `npm ci && npm test` for the React/E2E suite (`e2e/` already holds the tests).
- Fail the push if any test fails.

**How to implement**

- [ ] Create `.github/workflows/ci.yml`:

  ```yaml
  name: CI
  on: [push, pull_request]

  jobs:
    backend:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: dtolnay/rust-toolchain@stable
        - uses: Swatinem/rust-cache@v2
          with:
            workspaces: backend
        - name: Build & test backend
          run: cargo test --manifest-path backend/Cargo.toml

    e2e:
      runs-on: ubuntu-latest
      needs: backend
      steps:
        - uses: actions/checkout@v4
        - uses: dtolnay/rust-toolchain@stable
        - run: cargo build --manifest-path backend/Cargo.toml
        - uses: actions/setup-node@v4
          with:
            node-version: 20
        - name: Install e2e deps
          run: npm ci
          working-directory: e2e
        - name: Run e2e suite
          run: npm test
          working-directory: e2e
  ```

  > Note: `actions/setup-rust@v2` does not exist; `dtolnay/rust-toolchain` is the
  > maintained action. `e2e/` has no `package-lock.json` yet — either commit one or
  > switch `npm ci` to `npm install` until it exists.

---

## 6️⃣ Full end-to-end demo script

**What it must do**

- Load sample data (60 invoices, AP sheet, corrections).
- Show the learned rulebook; approve two rules, reject one.
- Run a task "Reconcile this month's invoices…", display the sandbox diff and
  replay stats, then click "Approve reviewed change".
- Show the audit-log entry, then run a second task to prove rule-learning from the
  correction.

**How to implement**

- [ ] Add `scripts/demo.sh` driving the steps through the CLI or HTTP API:
  populate the DB via `sample_data`, call `/api/rules/propose`, `POST` approvals,
  start a task, poll results.
- [ ] Optionally record a short screen capture to embed in the README.

---

## 7️⃣ Documentation & READMEs

**What it must do**

- Project overview, quick start (`docker compose`), architecture diagram, API spec,
  contribution guide.

**How to implement**

- [ ] Write a root `README.md` with sections: Overview, Quick Start, Architecture,
  API, Development.
- [ ] Add `docs/CODEMAPS/` (per the `AGENTS.md` rules) linking the UI libraries used.
- [ ] Generate an OpenAPI schema from the Axum handlers (`utoipa` crate) and publish
  it as `docs/openapi.json`.

---

## 8️⃣ Permission & security hardening

**What it must do**

- Keep the LLM provider key and every other secret in `.env`, never exposed to the
  browser.
- Enforce role-based checks in the manifest dispatcher.
- Add rate-limiting and CORS policies.

**How to implement**

- [ ] `config.rs` already reads `.env`; keep `LLM_API_KEY` and `VOICE_API_KEY`
  server-side only.
- [ ] `manifest.rs` — verify `actor.role` (operator vs lead) before allowing
  high-risk actions.
- [ ] Use `tower-http::cors::CorsLayer` to restrict origins and
  `tower-http::trace::TraceLayer` for logging.

---

## 9️⃣ GitHub repository push

**What it must do**

- The repo must exist on GitHub (private) and the credential must have repo scope.
- Push the full directory and the CI workflow.

**Status**

- ✅ Repo exists: `chiraggoenka17512-coder/finops-layer` (private).
- ✅ Initial commit pushed to `master` with `origin` tracking set.
- ⬜ Remaining: add the CI workflow (item 5) and push subsequent commits.

**Reference commands**

```bash
git add -A
git commit -m "feat: <change>"
git push
```

> Note: the working branch is `master`, not `main`. Rename with
> `git branch -M main && git push -u origin main` if `main` is preferred.
