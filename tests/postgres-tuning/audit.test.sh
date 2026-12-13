#!/usr/bin/env bash
# PG* should point at a disposable database. Only create transaction-local fixtures.
set -euo pipefail

if [ "${TEST_POSTGRES_AUDIT:-}" != 1 ]; then
  echo 'skip: set TEST_POSTGRES_AUDIT=1 with PG* for a disposable PostgreSQL database'
  exit 0
fi

audit="$(cd "$(dirname "$0")/../../.claude/skills/postgres-tuning/scripts" && pwd)/audit.sql"
out=$(mktemp)
trap 'rm -f "$out"' EXIT

# A covering index cannot search by the included second column of a foreign key.
psql -X -w -qAt -v ON_ERROR_STOP=1 -v audit="$audit" > "$out" <<'SQL'
BEGIN;
CREATE TEMP TABLE parents (a int, b int, PRIMARY KEY (a,b));
CREATE TEMP TABLE covered (a int, b int, CONSTRAINT only_included FOREIGN KEY (a,b) REFERENCES parents);
CREATE INDEX covering ON covered (a) INCLUDE (b);
CREATE TEMP TABLE indexed (a int, b int, CONSTRAINT both_keys FOREIGN KEY (a,b) REFERENCES parents);
CREATE INDEX reversed ON indexed (b,a);
\i :audit
ROLLBACK;
SQL

grep -Fxq '== Done' "$out"
missing=$(sed -n '/^== 5\./,/^== 6\./p' "$out")
grep -Fq '|only_included|' <<< "$missing" || { echo 'missed a key stored only in INCLUDE'; exit 1; }
if grep -Fq '|both_keys|' <<< "$missing"; then
  echo 'reported a foreign key that has a usable index'
  exit 1
fi
echo 'ok: audit distinguishes INCLUDE columns from indexed foreign key columns'
