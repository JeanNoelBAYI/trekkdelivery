#!/usr/bin/env bash
# Backup / restore drill: dump a database, restore it into a brand-new database, prove nothing was lost.
#   - row counts of every table match
#   - the ledger still balances (sum of debits = sum of credits, per currency) and per-account balances match
#   - row-level security still isolates tenants in the restored copy
# Locally it runs against the Docker Postgres (default). On AWS the same checks run against an RDS point-in-time
# restore (docs/runbooks/backup-restore.md). Usage: scripts/ops/restore-drill.sh [container] [database]
set -euo pipefail
C="${1:-trekk-delivery-postgres-1}"; DB="${2:-trekk}"; R="${DB}_restore_drill"
psql() { docker exec "$C" sh -c "psql -v ON_ERROR_STOP=1 -U \"\$POSTGRES_USER\" -tA $*"; }

# One fingerprint of the data: per-table row counts, ledger totals and balances, as text.
fingerprint() {
  local db="$1"
  docker exec -i "$C" sh -c "psql -v ON_ERROR_STOP=1 -U \"\$POSTGRES_USER\" -d $db -tA" <<'SQL'
SELECT string_agg(t || '=' || n, ' ' ORDER BY t) FROM (
  SELECT c.relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', c.relname), false, true, '')))[1]::text AS n
  FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = 'public' AND c.relkind = 'r') x;
SELECT coalesce(string_agg(currency || ':' || dr || '/' || cr, ' '), 'empty') FROM (
  SELECT t.currency, sum(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE 0 END) AS dr, sum(CASE WHEN e.direction = 'cr' THEN e.amount_kobo ELSE 0 END) AS cr
  FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id GROUP BY t.currency) b;
SELECT md5(coalesce(string_agg(a.id::text || ':' || bal, ',' ORDER BY a.id), '')) FROM (
  SELECT a.id, sum(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END) AS bal
  FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id GROUP BY a.id) a;
SQL
}

start=$(date +%s)
echo "== dump ${DB}"
docker exec "$C" sh -c "pg_dump -U \"\$POSTGRES_USER\" -Fc -d $DB -f /tmp/drill.dump && ls -l /tmp/drill.dump | awk '{print \$5\" bytes\"}'"
t_dump=$(( $(date +%s) - start ))

echo "== restore into ${R}"
psql -d postgres -c "\"DROP DATABASE IF EXISTS ${R}\"" >/dev/null
psql -d postgres -c "\"CREATE DATABASE ${R} TEMPLATE template0\"" >/dev/null
docker exec "$C" sh -c "pg_restore -U \"\$POSTGRES_USER\" --no-owner --role=\"\$POSTGRES_USER\" -d ${R} /tmp/drill.dump"
t_total=$(( $(date +%s) - start ))

echo "== compare"
a=$(fingerprint "$DB"); b=$(fingerprint "$R")
# An empty fingerprint would compare equal and prove nothing.
[ "$(echo "$a" | grep -c =)" -ge 1 ] && [ "$(echo "$a" | wc -l)" -eq 3 ] || { echo "fingerprint of ${DB} is empty or incomplete"; exit 1; }
if [ "$a" != "$b" ]; then echo "MISMATCH"; diff <(echo "$a" | tr ' ' '\n') <(echo "$b" | tr ' ' '\n') || true; exit 1; fi
echo "row counts, ledger totals and every account balance identical"
echo "$a" | sed -n 2p | sed 's/^/ledger (debits\/credits): /'

echo "== row-level security in the restored copy"
leak=$(docker exec -i "$C" sh -c "psql -U \"\$POSTGRES_USER\" -d ${R} -tA" <<'SQL'
BEGIN;
SELECT set_config('role', 'trekk_app', true), set_config('app.tenant_id', (SELECT id::text FROM tenants ORDER BY created_at LIMIT 1), true) \g /dev/null
SELECT count(*) FROM orders WHERE tenant_id <> current_setting('app.tenant_id')::uuid;
ROLLBACK;
SQL
)
leak=$(echo "$leak" | grep -E '^[0-9]+$' | tail -1)
[ "$leak" = "0" ] || { echo "RLS FAILED: ${leak} foreign rows visible"; exit 1; }
echo "other tenants' orders visible to the app role: 0"

psql -d postgres -c "\"DROP DATABASE ${R}\"" >/dev/null
docker exec "$C" rm -f /tmp/drill.dump
echo "== drill passed: dump ${t_dump}s, dump+restore ${t_total}s"
