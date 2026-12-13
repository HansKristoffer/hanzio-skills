#!/usr/bin/env bash
# Tests read-only-url.sh.
#
# Usage:
#   bash tests/prod-data/read-only-url.test.sh
#   TEST_DATABASE_URL=postgresql://... bash tests/prod-data/read-only-url.test.sh
#
# The URL rewriting runs everywhere. The probe cases need a Postgres you can
# write to in TEST_DATABASE_URL (a throwaway one) and psql; without them they
# are skipped. The script uses no git, so there is no scratch repository here.
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.claude/skills/prod-data/scripts" && pwd)/read-only-url.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

failures=0
check() {
  if [ "$2" = "$3" ]; then
    echo "ok: $1"
  else
    echo "FAIL: $1 (expected $3, got $2)" >&2
    failures=1
  fi
}

run() {
  set +e
  output=$(bash "$script" "$@" 2>&1)
  status=$?
  set -e
}

run
check "a missing argument is a usage error" "$status" 2
printf 'postgresql://app:s3cret@db.internal:5432/app\n' > "$scratch/plain"
touch "$scratch/plain.ro"
chmod 644 "$scratch/plain.ro"
run "$scratch/plain" --no-probe
check "a URL without a query exits 0" "$status" 0
check "it gets ?options=" "$(cat "$scratch/plain.ro")" "postgresql://app:s3cret@db.internal:5432/app?options=-c%20default_transaction_read_only%3Don"
check "only the path is printed" "$output" "wrote $scratch/plain.ro"
check "the password never reaches the output" "$(grep -c s3cret <<< "$output" || true)" 0
check "a previously public .ro file becomes private" "$(stat -c %a "$scratch/plain.ro" 2> /dev/null || stat -f %Lp "$scratch/plain.ro")" 600

printf 'postgres://app:pw@db.internal/app?sslmode=require\n' > "$scratch/query"
run "$scratch/query" --no-probe
check "a URL with a query gets &options=" "$(cat "$scratch/query.ro")" "postgres://app:pw@db.internal/app?sslmode=require&options=-c%20default_transaction_read_only%3Don"

printf 'postgres://app:pw@db/app?options=-c%%20search_path%%3Dx\n' > "$scratch/options"
run "$scratch/options" --no-probe
check "a URL that already sets options exits 2" "$status" 2

printf 'mysql://app:pw@db/app\n' > "$scratch/mysql"
run "$scratch/mysql" --no-probe
check "a non-Postgres URL exits 2" "$status" 2

run "$scratch/missing" --no-probe
check "a missing file exits 2" "$status" 2

mkdir -p "$scratch/bin"
cp "$(dirname "$0")/fixtures/psql.sh" "$scratch/bin/psql"
chmod +x "$scratch/bin/psql"
export ARGS="$scratch/args"
PATH="$scratch/bin:$PATH" RESULT=connection run "$scratch/plain"
check "a connection error mentioning read-only is not proof" "$status" 3
check "probe errors keep credentials private" "$(grep -c s3cret <<< "$output" || true)" 0
check "the URL stays out of psql arguments" "$(grep -c s3cret "$ARGS" || true)" 0
PATH="$scratch/bin:$PATH" RESULT=writable run "$scratch/plain"
check "a successful write stops the run" "$status" 1
PATH="$scratch/bin:$PATH" RESULT=denied run "$scratch/plain"
check "a permission failure leaves read-only unproven" "$status" 3
PATH="$scratch/bin:$PATH" RESULT=readonly run "$scratch/plain"
check "only a read-only transaction proves refusal" "$status" 0
printf '%s\n' 'postgres://app:a%40b+c%3Dd@db/app?sslmode=require' > "$scratch/encoded"
PATH="$scratch/bin:$PATH" RESULT=encoded run "$scratch/encoded"
check "the probe preserves encoded credentials and SSL mode" "$status" 0
printf '%s\n' 'postgres://app@db/app?host=other' > "$scratch/ambiguous"
PATH="$scratch/bin:$PATH" RESULT=readonly run "$scratch/ambiguous"
check "ambiguous connection settings cannot pass the probe" "$status" 3

if [ -n "${TEST_DATABASE_URL:-}" ] && command -v psql > /dev/null; then
  printf '%s\n' "$TEST_DATABASE_URL" > "$scratch/live"
  run "$scratch/live"
  check "the probe proves a read-only connection" "$status" 0
  check "and says Postgres refused the write" "$(grep -c 'refused the write' <<< "$output")" 1
else
  echo "skip: probe cases (set TEST_DATABASE_URL to a throwaway Postgres and install psql)"
fi

exit "$failures"
