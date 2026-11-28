#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
LEAD_USER="${LEAD_USER:-lead}"
LEAD_PASS="${LEAD_PASS:-lead123}"
COOKIE_JAR="$(mktemp)"
trap 'rm -f "$COOKIE_JAR"' EXIT

echo "1. Health check"
curl -fsS "${BASE_URL}/api/health" && echo ""

echo "2. Sign in as Finance Lead"
curl -fsS -c "$COOKIE_JAR" -X POST "${BASE_URL}/api/auth/login" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"${LEAD_USER}\",\"password\":\"${LEAD_PASS}\"}" && echo ""

echo "3. Seed Sample Company (60 invoices + GSTR-2B + rules)"
curl -fsS -b "$COOKIE_JAR" -X POST "${BASE_URL}/api/demo/seed" -H "Content-Type: application/json" -d '{}' && echo ""

echo "4. Run GSTR-2B Reconciliation & Rule Extraction"
curl -fsS -b "$COOKIE_JAR" -X POST "${BASE_URL}/api/compliance/reconcile" -H "Content-Type: application/json" -d '{}' && echo ""
curl -fsS -b "$COOKIE_JAR" -X POST "${BASE_URL}/api/rules/learn" -H "Content-Type: application/json" -d '{}' && echo ""

echo "5. Dispatch Supervised Agent Task"
curl -fsS -b "$COOKIE_JAR" -X POST "${BASE_URL}/api/tasks" \
  -H "Content-Type: application/json" \
  -d '{"request":"Reconcile pending vendor invoices, generate sandbox workbook and Tally vouchers, and run 90-day replay"}' && echo ""

echo "6. Fetch Morning Briefing"
curl -fsS -b "$COOKIE_JAR" "${BASE_URL}/api/voice/briefing" && echo ""
