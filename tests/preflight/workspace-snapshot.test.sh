#!/usr/bin/env bash
# Test workspace-snapshot.sh and audit-stack.ts git commands in scratch repos with
# deleted files, renamed files (including spaces), untracked/ignored/scratch files,
# unpushed commits, base-branch overlap, remote-only/local-only bases, unreachable
# remotes, deleted remote upstreams, failing git producers, suffix-matching branch
# names, detached HEAD and a local base branch behind its remote.
set -euo pipefail

scripts_dir="$(cd "$(dirname "$0")/../../.claude/skills/preflight/scripts" && pwd)"
script="$scripts_dir/workspace-snapshot.sh"
audit_stack="$scripts_dir/audit-stack.ts"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

assert_contains() {
  local haystack=$1 needle=$2 label=$3
  if ! printf '%s\n' "$haystack" | grep -Fq -- "$needle"; then
    echo "--- output ---" >&2
    printf '%s\n' "$haystack" >&2
    echo "--------------" >&2
    fail "$label (missing: $needle)"
  fi
}

assert_not_contains() {
  local haystack=$1 needle=$2 label=$3
  if printf '%s\n' "$haystack" | grep -Fq -- "$needle"; then
    echo "--- output ---" >&2
    printf '%s\n' "$haystack" >&2
    echo "--------------" >&2
    fail "$label (unexpected: $needle)"
  fi
}

# 1. Create bare origin and initial commit on main.
git init -q --bare "$root/origin.git"
git init -q -b main "$root/seed"
cd "$root/seed"
printf 'ignored.log\n' > .gitignore
printf 'keep\n' > shared.ts
printf 'gone\n' > deleted.txt
printf 'same\n' > 'old name.txt'
mkdir -p sub
printf 'nested\n' > sub/file.ts
git add .
git commit -qm initial
git remote add origin "$root/origin.git"
git push -q -u origin main
git --git-dir="$root/origin.git" symbolic-ref HEAD refs/heads/main

# 2. Clone working copy and create feature branch.
git clone -q "$root/origin.git" "$root/work"
cd "$root/work"
git switch -qc feat/preflight-test
git rm -q deleted.txt
git mv 'old name.txt' 'new name.txt'
printf 'branch edit\n' >> shared.ts
git commit -qam 'first feature commit'
first_feature_sha=$(git rev-parse HEAD)
git push -q -u origin feat/preflight-test

# Add a second local commit that is NOT pushed yet.
printf 'more\n' >> sub/file.ts
git commit -qam 'unpushed local commit'

# 3. Advance origin/main and push a remote-only stack parent + suffix-matching branch from another clone.
git clone -q "$root/origin.git" "$root/other"
cd "$root/other"
printf 'upstream edit\n' >> shared.ts
printf 'brand new\n' > upstream-only.ts
git add shared.ts upstream-only.ts
git commit -qm 'advance main on remote'
remote_main_tip=$(git rev-parse HEAD)
git push -q origin main

git switch -qc feat/remote-parent
printf 'parent\n' > remote-parent.ts
git add remote-parent.ts
git commit -qm 'remote-only stack parent'
remote_parent_tip=$(git rev-parse HEAD)
git push -q origin feat/remote-parent

git switch -qc alice/fix main
printf 'alice\n' > alice.ts
git add alice.ts
git commit -qm 'suffix trap branch'
git push -q origin alice/fix

# 4. Add staged, unstaged, untracked, ignored and scratch files (including nested .plans/) in work.
cd "$root/work"
printf 'staged\n' > staged.ts
git add staged.ts
printf 'unstaged\n' >> sub/file.ts
printf 'fresh untracked\n' > untracked.ts
printf 'should be ignored\n' > ignored.log
printf 'backup\n' > temp.bak
mkdir -p .plans sub/.plans
printf 'scratch plan\n' > .plans/notes.md
printf 'nested plan\n' > sub/.plans/local.md

staged_before=$(git diff --cached --name-only)

# Run with --fetch and --base main (local main is behind origin/main).
out=$(bash "$script" --fetch --base main)

assert_contains "$out" "branch: feat/preflight-test" "reports current branch"
assert_contains "$out" "ahead_of_upstream: 1" "reports unpushed commit"
assert_contains "$out" "behind_upstream: 0" "reports behind upstream count"
assert_contains "$out" "base_ref: origin/main" "promotes stale local main to origin/main"
assert_contains "$out" "base_tip: $remote_main_tip" "fetches latest origin/main tip"
assert_contains "$out" "base_ahead_commits: 1" "counts base commits ahead of merge base"
assert_contains "$out" "head_commits: 2" "counts branch commits"
assert_contains "$out" "local_base_behind_origin: true" "flags local base behind origin"
assert_contains "$out" "working_tree_clean: false" "flags dirty working tree"
assert_contains "$out" "staged_files: 1" "counts staged file"
assert_contains "$out" "unstaged_files: 1" "counts unstaged file"
assert_contains "$out" "untracked_files: 4" "counts non-ignored untracked files"
assert_contains "$out" $'  D\tdeleted.txt' "reports deleted file"
assert_contains "$out" $'  R100\told name.txt\tnew name.txt' "reports renamed file with spaces"
assert_contains "$out" "  shared.ts" "detects overlapping base file"
assert_contains "$out" "  temp.bak" "flags .bak scratch candidate"
assert_contains "$out" "  .plans/notes.md" "flags root .plans scratch candidate"
assert_contains "$out" "  sub/.plans/local.md" "flags nested .plans scratch candidate"
assert_not_contains "$out" "ignored.log" "excludes gitignored file"
assert_not_contains "$out" "upstream-only.ts" "does not leak upstream-only commits into changed files"

# Verify caller's real git index and local main were not mutated.
staged_after=$(git diff --cached --name-only)
[ "$staged_before" = "$staged_after" ] || fail "git index was modified"
[ "$(git rev-parse main)" != "$remote_main_tip" ] || fail "local main branch should stay untouched"

# 5. Remote-only --base with --fetch (no local feat/remote-parent branch).
remote_base_out=$(bash "$script" --fetch --base feat/remote-parent)
assert_contains "$remote_base_out" "base_ref: origin/feat/remote-parent" "promotes remote-only base to origin/<base>"
assert_contains "$remote_base_out" "base_tip: $remote_parent_tip" "resolves remote-only base tip"

# 6. Exercise audit-stack.ts git commands in this scratch repo (with deletes, renames and stale local main).
if command -v bun > /dev/null 2>&1; then
  # feat/remote-parent has no local unpushed commits -> clean pass (exit 0).
  clean_read=$(printf '[{"number":11,"state":"open","isDraft":true,"baseBranch":"main","headBranch":"feat/remote-parent","headSha":"%s","mergeability":"mergeable","unresolvedThreads":0,"body":"Ready.","checks":{"passed":1,"failed":[],"pending":0},"checkRuns":[{"name":"Typecheck","status":"success"}]}]' "$remote_parent_tip")
  clean_audit=$(printf '%s' "$clean_read" | bun "$audit_stack" main 11)
  assert_contains "$clean_audit" '"issues":[]' "audit-stack passes clean layer against stale local main"

  # feat/preflight-test has 1 unpushed local commit over origin -> caught (exit 1).
  unpushed_read=$(printf '[{"number":12,"state":"open","isDraft":true,"baseBranch":"main","headBranch":"feat/preflight-test","headSha":"%s","mergeability":"mergeable","unresolvedThreads":0,"body":"Ready.","checks":{"passed":1,"failed":[],"pending":0},"checkRuns":[{"name":"Typecheck","status":"success"}]}]' "$first_feature_sha")
  set +e
  unpushed_audit=$(printf '%s' "$unpushed_read" | bun "$audit_stack" main 12)
  unpushed_code=$?
  set -e
  [ "$unpushed_code" -eq 1 ] || fail "expected exit 1 for unpushed local layer, got $unpushed_code"
  assert_contains "$unpushed_audit" 'local branch has unpushed commits' "audit-stack flags unpushed local commits"
fi

# 7. Local-only --base with --fetch + suffix-matching branch name + detached HEAD.
git clone -q "$root/origin.git" "$root/stackwork"
cd "$root/stackwork"
git switch -qc feat/local-parent
printf 'local parent\n' > local-parent.ts
git add local-parent.ts
git commit -qm 'unpushed parent layer'
local_parent_tip=$(git rev-parse HEAD)

git switch -qc fix
printf 'child\n' > child.ts
git add child.ts
git commit -qm 'unpushed child named fix (suffix of alice/fix)'

suffix_out=$(bash "$script" --fetch --base feat/local-parent)
assert_contains "$suffix_out" "branch: fix" "handles unpushed branch matching remote suffix alice/fix"
assert_contains "$suffix_out" "base_ref: feat/local-parent" "keeps local-only parent base under --fetch"
assert_contains "$suffix_out" "base_tip: $local_parent_tip" "uses local-only parent tip"
assert_contains "$suffix_out" "upstream: none" "does not confuse alice/fix for fix upstream"

git checkout -q --detach HEAD
detached_out=$(bash "$script" --base origin/main)
assert_contains "$detached_out" "branch: (detached)" "handles detached HEAD"
assert_contains "$detached_out" "working_tree_clean: true" "detached clean tree"

# 8. Unreachable remote under --fetch fails with exit 2 (never silently falls back to stale local base).
git clone -q "$root/origin.git" "$root/broken-remote"
cd "$root/broken-remote"
git switch -qc feat/offline-test
git remote set-url origin "$root/does-not-exist.git"
set +e
unreachable_err=$(bash "$script" --fetch --base main 2>&1)
unreachable_code=$?
set -e
[ "$unreachable_code" -eq 2 ] || fail "expected exit 2 on unreachable origin with --fetch --base main, got $unreachable_code"
assert_contains "$unreachable_err" "cannot reach remote 'origin'" "reports unreachable remote"

# 9. Deleted remote feature branch is not reported as a matching upstream after --fetch.
git clone -q "$root/origin.git" "$root/deleted-up"
cd "$root/deleted-up"
git switch -qc feat/temp-upstream
printf 'temp\n' > temp.ts
git add temp.ts
git commit -qm 'push then delete upstream'
git push -q -u origin feat/temp-upstream
git --git-dir="$root/origin.git" branch -D feat/temp-upstream > /dev/null
deleted_up_out=$(bash "$script" --fetch --base main)
assert_contains "$deleted_up_out" "upstream: none" "clears deleted remote upstream under --fetch"
assert_contains "$deleted_up_out" "ahead_of_upstream: unknown" "does not report 0 ahead against deleted remote branch"

# 10. Git producer failure (e.g. broken diff.orderFile) fails with exit 2 instead of reporting clean tree.
git clone -q "$root/origin.git" "$root/bad-diff"
cd "$root/bad-diff"
printf 'dirty edit\n' >> shared.ts
git config diff.orderFile "$root/missing-order-file"
set +e
bad_diff_err=$(bash "$script" --base origin/main 2>&1)
bad_diff_code=$?
set -e
[ "$bad_diff_code" -eq 2 ] || fail "expected exit 2 on git diff producer failure, got $bad_diff_code"
assert_contains "$bad_diff_err" "cannot inspect" "reports failed git inspection instead of clean tree"

# 11. Run from a nested subdirectory with omitted --base (auto-detects origin/HEAD).
sub_out=$(cd "$root/work/sub" && bash "$script")
assert_contains "$sub_out" "base_ref: origin/main" "works from subdirectory and resolves origin/HEAD"
assert_contains "$sub_out" $'  R100\told name.txt\tnew name.txt' "keeps repo-relative paths from subdirectory"

# 12. Error handling when --fetch has no origin remote.
git init -q -b main "$root/local-only"
cd "$root/local-only"
printf 'a\n' > a.txt
git add a.txt
git commit -qm init
set +e
err=$(bash "$script" --fetch 2>&1)
code=$?
set -e
[ "$code" -eq 2 ] || fail "expected exit 2 when --fetch has no origin, got $code"
assert_contains "$err" "remote 'origin' is not configured" "reports missing origin on --fetch"

# Local-only repo without --fetch works against local main.
local_out=$(bash "$script")
assert_contains "$local_out" "base_ref: main" "falls back to local main without origin"
assert_contains "$local_out" "working_tree_clean: true" "reports clean working tree"

echo "workspace-snapshot.test: all passed"
