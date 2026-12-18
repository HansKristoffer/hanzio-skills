#!/usr/bin/env bash
# Tests wait-for-checks.sh against a stub `gh` that serves PR and branch rules
# fixture JSON.
#
# Usage:
#   bash tests/land-pr/wait-for-checks.test.sh
#
# The script reads only the GitHub API (no local git). The stub answers
# `gh pr view` from $FIXTURES/pr (or $FIXTURES/pr.1, $FIXTURES/pr.2, ... when
# present) and `gh api` for rulesets/branch protection from $FIXTURES/rules and
# $FIXTURES/protection.
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.claude/skills/land-pr/scripts" && pwd)/wait-for-checks.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

mkdir -p "$scratch/bin" "$scratch/state"
cat > "$scratch/bin/gh" <<'EOF'
#!/usr/bin/env bash
# Stub: handles `gh pr view` and `gh api` for required checks.
echo "$*" >> "$FIXTURES/calls"
if [ "$1 $2" = "pr view" ]; then
  [ ! -e "$FIXTURES/fail" ] || { echo "HTTP 502" >&2; exit 1; }
  n=0
  [ -f "$FIXTURES/poll_count" ] && n=$(cat "$FIXTURES/poll_count")
  n=$((n + 1))
  printf '%s' "$n" > "$FIXTURES/poll_count"
  src="$FIXTURES/pr"
  [ -f "$FIXTURES/pr.$n" ] && src="$FIXTURES/pr.$n"
  jq -r "${*: -1}" "$src"
elif [ "$1" = "api" ]; then
  path=$2
  case "$path" in
    repos/*/rules/branches/*)
      [ -f "$FIXTURES/rules" ] || { echo "HTTP 404" >&2; exit 1; }
      jq -r "${*: -1}" "$FIXTURES/rules"
      ;;
    repos/*/branches/*/protection/required_status_checks)
      [ -f "$FIXTURES/protection" ] || { echo "HTTP 404" >&2; exit 1; }
      jq -r "${*: -1}" "$FIXTURES/protection"
      ;;
    *)
      echo "stub gh: unexpected api $*" >&2
      exit 1
      ;;
  esac
else
  echo "stub gh: unexpected $*" >&2
  exit 1
fi
EOF
chmod +x "$scratch/bin/gh"
export PATH="$scratch/bin:$PATH"
export FIXTURES="$scratch/fixtures"
export WAIT_FOR_CHECKS_STATE_DIR="$scratch/state"

head=cc837abe0f1d2c3b4a5968778695a4b3c2d1e0f9
failures=0

check() {
  if [ "$2" = "$3" ]; then
    echo "ok: $1"
  else
    echo "FAIL: $1 (expected $3, got $2)" >&2
    failures=1
  fi
}

# One finished check on $head, unless a case overwrites the fixture.
fixtures() {
  rm -rf "$FIXTURES" "$WAIT_FOR_CHECKS_STATE_DIR"
  mkdir -p "$FIXTURES" "$WAIT_FOR_CHECKS_STATE_DIR"
  cat > "$FIXTURES/pr" <<JSON
{
  "headRefOid": "$head",
  "baseRefName": "main",
  "state": "OPEN",
  "mergeable": "MERGEABLE",
  "mergeStateStatus": "CLEAN",
  "statusCheckRollup": [
    {"name": "test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example/1"}
  ]
}
JSON
}

run() {
  set +e
  output=$(bash "$script" 12 --repo acme/app --interval 0 "$@" 2>&1)
  status=$?
  set -e
}

calls() {
  if [ -e "$FIXTURES/calls" ]; then
    wc -l < "$FIXTURES/calls" | tr -d ' '
  else
    echo 0
  fi
}

fixtures
run --sha "$head"
check "the full head SHA exits 0" "$status" 0
check "it prints the check's result" "$(grep -c 'SUCCESS.*CI.*test' <<< "$output")" 1

fixtures
run --sha cc837ab
check "a 7-character prefix of the head exits 0" "$status" 0
check "it reports the full head" "$(grep -c "^head $head OPEN" <<< "$output")" 1

fixtures
run --sha CC837ABE0F
check "an upper-case prefix matches too" "$status" 0

fixtures
run --sha dd00000 --timeout 0
check "a prefix of another commit never returns this head's results" "$status" 3
check "it names both commits" "$(grep -c "PR head is still $head, expected dd00000" <<< "$output")" 1

fixtures
run --sha cc837
check "a prefix shorter than 7 characters is refused" "$status" 64
check "it is refused before any call to GitHub" "$(calls)" 0

fixtures
run --sha HEAD
check "a ref name is refused" "$status" 64
check "it says why" "$(grep -c 'is not a commit SHA' <<< "$output")" 1

fixtures
run --sha "${head}0"
check "more than 40 characters is refused" "$status" 64

fixtures
run
check "without --sha it follows the head it finds" "$status" 0

fixtures
jq '.statusCheckRollup[0].status = "IN_PROGRESS"' "$FIXTURES/pr" > "$FIXTURES/pr.tmp"
mv "$FIXTURES/pr.tmp" "$FIXTURES/pr"
run --sha cc837ab --timeout 0
check "a pending check on the pinned head times out" "$status" 3
check "it counts the pending check" "$(grep -c "1 of 1 checks pending on $head" <<< "$output")" 1

fixtures
touch "$FIXTURES/fail"
run --sha cc837ab
check "three GitHub CLI failures exit 4" "$status" 4

# Unstarted required check from rulesets counts as pending, not green by omission.
fixtures
cat > "$FIXTURES/rules" <<'JSON'
[
  {"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "test"}, {"context": "lint"}]}}
]
JSON
run --sha "$head" --timeout 0
check "an unstarted required check keeps the wait pending" "$status" 3
check "it counts the missing required check in the pending total" "$(grep -c "1 of 2 checks pending on $head" <<< "$output")" 1

# Required check from classic branch protection with slash in base branch name.
fixtures
jq '.baseRefName = "release/v1"' "$FIXTURES/pr" > "$FIXTURES/pr.tmp"
mv "$FIXTURES/pr.tmp" "$FIXTURES/pr"
cat > "$FIXTURES/protection" <<'JSON'
{"contexts": ["test", "build"]}
JSON
run --sha "$head" --timeout 0
check "branch protection required check keeps wait pending" "$status" 3
check "slash in base branch name is URL-encoded" "$(grep -c 'release%2Fv1' "$FIXTURES/calls")" 2

# Two-poll stability guard prevents returning when a second check registers on poll 2.
fixtures
cp "$FIXTURES/pr" "$FIXTURES/pr.1"
jq '.statusCheckRollup += [{"name": "e2e", "workflowName": "CI", "status": "IN_PROGRESS", "conclusion": null, "detailsUrl": "https://ci.example/2"}]' "$FIXTURES/pr" > "$FIXTURES/pr.2"
jq '.statusCheckRollup += [{"name": "e2e", "workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example/2"}]' "$FIXTURES/pr" > "$FIXTURES/pr.3"
cp "$FIXTURES/pr.3" "$FIXTURES/pr.4"
run --sha "$head"
check "two-poll stability waits for late-registering checks" "$status" 0
check "final report includes the late-registering check" "$(grep -c 'SUCCESS.*CI.*e2e' <<< "$output")" 1

# Advisory CodeRabbit check does not block completion unless required.
fixtures
jq '.statusCheckRollup += [{"name": "CodeRabbit", "workflowName": "", "status": "IN_PROGRESS", "conclusion": null, "detailsUrl": "https://cr.example/1"}]' "$FIXTURES/pr" > "$FIXTURES/pr.tmp"
mv "$FIXTURES/pr.tmp" "$FIXTURES/pr"
run --sha "$head"
check "pending advisory CodeRabbit check does not block" "$status" 0
check "advisory check still appears in the printed report" "$(grep -c 'CodeRabbit' <<< "$output")" 1

# Explicitly required CodeRabbit check still blocks until completed.
fixtures
jq '.statusCheckRollup += [{"name": "CodeRabbit", "workflowName": "", "status": "IN_PROGRESS", "conclusion": null, "detailsUrl": "https://cr.example/1"}]' "$FIXTURES/pr" > "$FIXTURES/pr.tmp"
mv "$FIXTURES/pr.tmp" "$FIXTURES/pr"
cat > "$FIXTURES/protection" <<'JSON'
{"contexts": ["test", "CodeRabbit"]}
JSON
run --sha "$head" --timeout 0
check "required CodeRabbit check still blocks while pending" "$status" 3

# Per-PR lock rejects a second watcher for the same PR and preserves the active lock.
fixtures
lock_dir="$WAIT_FOR_CHECKS_STATE_DIR/acme__app__12.lock.d"
mkdir -p "$lock_dir"
sleep 30 &
holder_pid=$!
printf '%s\n' "$holder_pid" > "$lock_dir/pid"
run --sha "$head"
kill "$holder_pid" 2>/dev/null || true
wait "$holder_pid" 2>/dev/null || true
check "duplicate watcher exits 6" "$status" 6
check "it names the active watcher PID" "$(grep -c "pid $holder_pid already watches" <<< "$output")" 1
check "refused watcher leaves the active lock intact" "$([ -d "$lock_dir" ] && echo 1 || echo 0)" 1

# Stale lock from a dead PID is reclaimed cleanly.
fixtures
lock_dir="$WAIT_FOR_CHECKS_STATE_DIR/acme__app__12.lock.d"
mkdir -p "$lock_dir"
printf '%s\n' "999999" > "$lock_dir/pid"
run --sha "$head"
check "stale lock is reclaimed and succeeds" "$status" 0
check "lock directory is removed on exit" "$([ -d "$lock_dir" ] && echo 1 || echo 0)" 0

if [ "$failures" -ne 0 ]; then
  echo "wait-for-checks.test: failed" >&2
  exit 1
fi
echo "wait-for-checks.test: passed"
