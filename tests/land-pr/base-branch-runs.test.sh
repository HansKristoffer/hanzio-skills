#!/usr/bin/env bash
# Tests base-branch-runs.sh against a stub `gh` that serves fixture JSON.
#
# Usage:
#   bash tests/land-pr/base-branch-runs.test.sh
#
# The script reads only the GitHub API (no local git), so the fixtures stand in
# for `gh run list` output. `gh run list --commit` is answered from
# $FIXTURES/commit.<n> for its n-th call (the highest one keeps answering, so a
# run can move from in_progress to completed between polls), and
# `gh run list --workflow <id>` from $FIXTURES/workflow-<id>.
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.claude/skills/land-pr/scripts" && pwd)/base-branch-runs.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

mkdir -p "$scratch/bin"
cat > "$scratch/bin/gh" <<'EOF'
#!/usr/bin/env bash
# Stub: gh run list ... --jq <expr>, and gh repo view for the default branch.
echo "$*" >> "$FIXTURES/calls"
[ ! -e "$FIXTURES/fail" ] || { echo "HTTP 502" >&2; exit 1; }
if [ "$1 $2" = "repo view" ]; then
  echo main
  exit 0
fi
[ "$1 $2" = "run list" ] || { echo "stub gh: unexpected $*" >&2; exit 1; }
file=""
while [ $# -gt 0 ]; do
  case $1 in
    --commit)
      count=$(( $(cat "$FIXTURES/.count" 2> /dev/null || echo 0) + 1 ))
      echo "$count" > "$FIXTURES/.count"
      for n in $(seq "$count" -1 1); do
        if [ -e "$FIXTURES/commit.$n" ]; then file="$FIXTURES/commit.$n"; break; fi
      done
      shift 2 ;;
    --workflow) file="$FIXTURES/workflow-$2"; shift 2 ;;
    --jq) jq_expr=$2; shift 2 ;;
    *) shift ;;
  esac
done
[ -e "$file" ] || { echo "stub gh: no fixture for this call" >&2; exit 1; }
jq -r "$jq_expr" "$file"
EOF
chmod +x "$scratch/bin/gh"
export PATH="$scratch/bin:$PATH"

repo=acme/app
merge=aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111
failures=0

check() {
  if [ "$2" = "$3" ]; then
    echo "ok: $1"
  else
    echo "FAIL: $1 (expected $3, got $2)" >&2
    failures=1
  fi
}

fixtures() {
  rm -rf "$scratch/fixtures"
  mkdir -p "$scratch/fixtures"
  export FIXTURES="$scratch/fixtures"
}

# run <id> <workflow-id> <status> <conclusion> <name>: one run of the merge commit.
merge_run() {
  printf '{"databaseId": %s, "workflowDatabaseId": %s, "status": "%s", "conclusion": "%s", "workflowName": "%s", "url": "https://gh.example/runs/%s"}' \
    "$1" "$2" "$3" "$4" "$5" "$1"
}

# history <workflow-id> <id:conclusion:date> ...: completed runs on the branch, newest first.
history() {
  local workflow=$1 entry first=1
  shift
  {
    echo '['
    for entry in "$@"; do
      IFS=: read -r id conclusion date <<< "$entry"
      [ "$first" -eq 1 ] || echo ','
      first=0
      printf '{"databaseId": %s, "conclusion": "%s", "createdAt": "%sT10:00:00Z", "headSha": "sha%s0000000"}' \
        "$id" "$conclusion" "$date" "$id"
    done
    echo ']'
  } > "$FIXTURES/workflow-$workflow"
}

run() {
  set +e
  output=$(bash "$script" "$merge" --repo "$repo" --branch main --interval 0 "$@" 2>&1)
  status=$?
  set -e
}

fixtures
echo "[$(merge_run 500 1 in_progress '' Build), $(merge_run 501 2 completed success Lint)]" > "$FIXTURES/commit.1"
echo "[$(merge_run 500 1 completed success Build), $(merge_run 501 2 completed success Lint)]" > "$FIXTURES/commit.2"
run
check "runs that go from in progress to success exit 0" "$status" 0
check "it prints conclusion, workflow and url per run" "$output" "$(printf 'success\tBuild\thttps://gh.example/runs/500\nsuccess\tLint\thttps://gh.example/runs/501')"
check "it reads no history when nothing failed" "$(grep -c -- '--workflow' "$FIXTURES/calls" || true)" 0

fixtures
echo "[$(merge_run 500 1 completed success Build), $(merge_run 501 3 completed failure Release)]" > "$FIXTURES/commit.1"
# A later push's run (600) must not count as "before"; a cancelled run says nothing.
history 3 600:failure:2026-11-30 501:failure:2026-11-29 450:cancelled:2026-11-28 400:success:2026-11-27
run
check "a workflow this merge turned red exits 1" "$status" 1
check "it says the workflow passed before" "$(grep -c "failure	Release	https://gh.example/runs/501	new: passed on 2026-11-27 before this merge" <<< "$output")" 1

fixtures
echo "[$(merge_run 500 3 completed failure Release), $(merge_run 501 4 completed timed_out Deploy)]" > "$FIXTURES/commit.1"
history 3 500:failure:2026-11-29 450:failure:2026-11-20 440:skipped:2026-11-15 430:failure:2026-11-12 420:success:2026-11-11
history 4 501:timed_out:2026-11-29 480:failure:2026-11-24
run
check "only already-red workflows failing exits 2" "$status" 2
check "it gives the date the streak started" "$(grep -c "red since 2026-11-12 (sha430000), not this merge" <<< "$output")" 1
check "with no green run in reach it says since at least" "$(grep -c "red since at least 2026-11-24 (sha480000), not this merge" <<< "$output")" 1

fixtures
echo "[$(merge_run 500 3 completed success Release), $(merge_run 501 5 completed failure New)]" > "$FIXTURES/commit.1"
history 5 501:failure:2026-11-29
run
check "a failing workflow with no earlier run counts as new" "$status" 1
check "and says it is the first run" "$(grep -c "new: first run on main" <<< "$output")" 1

fixtures
echo "[$(merge_run 500 3 completed failure Release), $(merge_run 501 6 completed failure Broken)]" > "$FIXTURES/commit.1"
history 3 500:failure:2026-11-29 450:failure:2026-11-12 420:success:2026-11-11
history 6 501:failure:2026-11-29 470:success:2026-11-28
run
check "a new failure beside an already-red one exits 1" "$status" 1

fixtures
echo '[]' > "$FIXTURES/commit.1"
run --appear 0
check "no runs within --appear exits 0" "$status" 0
check "and says so" "$output" "no workflow runs for aaaa1111a on main after 0s"

fixtures
echo "[$(merge_run 500 1 completed success Build), $(merge_run 501 2 waiting '' Deploy)]" > "$FIXTURES/commit.1"
run --timeout 0
check "a run still going at --timeout exits 3" "$status" 3
check "the timeout lists it with its status" "$(grep -c "^waiting	Deploy	https://gh.example/runs/501" <<< "$output")" 1

fixtures
echo "[$(merge_run 500 1 completed success Build)]" > "$FIXTURES/commit.1"
set +e
output=$(bash "$script" "$merge" --repo "$repo" --interval 0 2>&1)
status=$?
set -e
check "without --branch it reads the default branch" "$(grep -c 'run list .*--branch main' "$FIXTURES/calls")" 2

fixtures
touch "$FIXTURES/fail"
run
check "three failed gh calls in a row exit 4" "$status" 4

exit "$failures"
