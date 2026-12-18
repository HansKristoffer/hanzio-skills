#!/usr/bin/env bash
# Collect ground-truth workspace, branch, base-drift and file-overlap facts
# without mutating the repository's index or working tree.
#
# Usage:
#   bash workspace-snapshot.sh [--base <ref>] [--fetch]
#
# Exit codes:
#   0  snapshot printed to stdout
#   2  could not run (invalid usage, not a git repo, missing base, fetch or git error)
set -uo pipefail

bail() {
  echo "workspace-snapshot: $1" >&2
  exit 2
}

usage() {
  sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

base=""
do_fetch=0
while [ $# -gt 0 ]; do
  case "$1" in
    --base)
      [ $# -ge 2 ] || bail "--base needs a ref"
      base=$2
      shift 2
      ;;
    --fetch)
      do_fetch=1
      shift
      ;;
    -h | --help) usage ;;
    *) bail "unknown argument: $1" ;;
  esac
done

top=$(git rev-parse --show-toplevel 2> /dev/null) || bail "not a git repository"
cd "$top" || bail "cannot enter $top"

head_sha=$(git rev-parse --verify --quiet "HEAD^{commit}" 2> /dev/null) || bail "HEAD does not point to a commit"
branch=$(git symbolic-ref --quiet --short HEAD 2> /dev/null || echo "(detached)")

has_commit() {
  git rev-parse --verify --quiet "$1^{commit}" > /dev/null 2>&1
}

# Distinguish branch-present (0), reachable remote with branch absent (2) and transport/auth error (bail).
remote_branch_status() {
  local rc=0
  git ls-remote --exit-code --heads origin "refs/heads/$1" > /dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    return 0
  elif [ "$rc" -eq 2 ]; then
    return 2
  else
    bail "cannot reach remote 'origin' (git ls-remote exited $rc)"
  fi
}

has_origin=0
if git remote get-url origin > /dev/null 2>&1; then
  has_origin=1
fi

if [ "$do_fetch" -eq 1 ] && [ "$has_origin" -eq 0 ]; then
  bail "--fetch requested but remote 'origin' is not configured"
fi

# Resolve default base when --base is omitted.
if [ -z "$base" ]; then
  origin_head=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2> /dev/null || true)
  if [ -n "$origin_head" ]; then
    base=$origin_head
  else
    for candidate in origin/main origin/master main master; do
      if has_commit "$candidate"; then
        base=$candidate
        break
      fi
    done
  fi
  [ -n "$base" ] || bail "no base ref found; pass --base <ref>"
fi

explicit_origin_base=0
bare_base=$base
case "$base" in
  refs/remotes/origin/*)
    bare_base=${base#refs/remotes/origin/}
    explicit_origin_base=1
    ;;
  origin/*)
    bare_base=${base#origin/}
    explicit_origin_base=1
    ;;
esac

remote_upstream_absent=0
if [ "$do_fetch" -eq 1 ]; then
  if [ "$explicit_origin_base" -eq 1 ]; then
    git fetch -q origin "+refs/heads/$bare_base:refs/remotes/origin/$bare_base" \
      || bail "failed to fetch origin/$bare_base"
  else
    base_rc=0
    remote_branch_status "$bare_base" || base_rc=$?
    if [ "$base_rc" -eq 0 ]; then
      git fetch -q origin "+refs/heads/$bare_base:refs/remotes/origin/$bare_base" \
        || bail "failed to fetch origin/$bare_base"
    elif ! has_commit "$base"; then
      bail "unknown base ref locally and on origin: $base"
    fi
  fi

  # Refresh upstream tracking ref when it points to origin, otherwise refresh origin/<branch> if present.
  upstream_ref=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2> /dev/null || echo "")
  if [[ "$upstream_ref" == origin/* ]]; then
    remote_branch=${upstream_ref#origin/}
    up_rc=0
    remote_branch_status "$remote_branch" || up_rc=$?
    if [ "$up_rc" -eq 0 ]; then
      git fetch -q origin "+refs/heads/$remote_branch:refs/remotes/origin/$remote_branch" \
        || bail "failed to fetch origin/$remote_branch"
    else
      remote_upstream_absent=1
    fi
  elif [ "$branch" != "(detached)" ]; then
    br_rc=0
    remote_branch_status "$branch" || br_rc=$?
    if [ "$br_rc" -eq 0 ]; then
      git fetch -q origin "+refs/heads/$branch:refs/remotes/origin/$branch" \
        || bail "failed to fetch origin/$branch"
    else
      remote_upstream_absent=1
    fi
  fi
fi

local_base_behind_origin="false"
resolved_base="$base"
if has_commit "origin/$bare_base"; then
  if [ "$explicit_origin_base" -eq 0 ] && ! has_commit "$base"; then
    resolved_base="origin/$bare_base"
  elif [ "$explicit_origin_base" -eq 0 ] && has_commit "$bare_base"; then
    if [ "$(git rev-parse "$bare_base^{commit}")" != "$(git rev-parse "origin/$bare_base^{commit}")" ] \
      && git merge-base --is-ancestor "$bare_base^{commit}" "origin/$bare_base^{commit}" 2> /dev/null; then
      local_base_behind_origin="true"
      resolved_base="origin/$bare_base"
    fi
  elif [ "$explicit_origin_base" -eq 1 ] && has_commit "$bare_base"; then
    if [ "$(git rev-parse "$bare_base^{commit}")" != "$(git rev-parse "origin/$bare_base^{commit}")" ] \
      && git merge-base --is-ancestor "$bare_base^{commit}" "origin/$bare_base^{commit}" 2> /dev/null; then
      local_base_behind_origin="true"
    fi
  fi
fi

has_commit "$resolved_base" || bail "unknown base ref: $resolved_base"
base_tip=$(git rev-parse "$resolved_base^{commit}") || bail "cannot resolve $resolved_base"
merge_base=$(git merge-base "$base_tip" "$head_sha" 2> /dev/null) || bail "no merge base between $resolved_base and HEAD"

base_ahead_commits=$(git rev-list --count "$merge_base..$base_tip") || bail "cannot count base commits"
head_commits=$(git rev-list --count "$merge_base..$head_sha") || bail "cannot count branch commits"

upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2> /dev/null || echo "none")
upstream_sha="none"
ahead_of_upstream="unknown"
behind_upstream="unknown"
if [ "$remote_upstream_absent" -eq 1 ] && { [ "$upstream" = "none" ] || [[ "$upstream" == origin/* ]]; }; then
  upstream="none"
elif [ "$upstream" != "none" ] && has_commit "$upstream"; then
  upstream_sha=$(git rev-parse "$upstream^{commit}") || bail "cannot resolve upstream $upstream"
  counts=$(git rev-list --left-right --count "$head_sha...$upstream_sha") || bail "cannot compare HEAD with $upstream"
  IFS=$'\t' read -r ahead_of_upstream behind_upstream <<< "$counts"
elif [ "$branch" != "(detached)" ] && has_commit "origin/$branch"; then
  upstream="origin/$branch"
  upstream_sha=$(git rev-parse "origin/$branch^{commit}") || bail "cannot resolve origin/$branch"
  counts=$(git rev-list --left-right --count "$head_sha...$upstream_sha") || bail "cannot compare HEAD with origin/$branch"
fi

tmp=$(mktemp -d) || bail "cannot create a temporary directory"
trap 'rm -rf "$tmp"' EXIT

index=$(git rev-parse --git-path index) || bail "cannot locate the git index"
if [ -f "$index" ]; then
  cp "$index" "$tmp/index" || bail "cannot copy the git index"
fi
GIT_INDEX_FILE="$tmp/index" git add --intent-to-add -- . || bail "cannot inspect untracked files"

# Materialize every Git producer first so non-zero exit codes fail loudly instead of vanishing in process substitutions.
git -c core.quotePath=false diff --cached --name-only -z > "$tmp/staged.z" || bail "cannot inspect staged changes"
staged_count=0
while IFS= read -r -d '' _; do
  staged_count=$((staged_count + 1))
done < "$tmp/staged.z"

git -c core.quotePath=false diff --name-only -z > "$tmp/unstaged.z" || bail "cannot inspect unstaged changes"
unstaged_count=0
while IFS= read -r -d '' _; do
  unstaged_count=$((unstaged_count + 1))
done < "$tmp/unstaged.z"

git -c core.quotePath=false ls-files --others --exclude-standard -z > "$tmp/untracked.z" || bail "cannot list untracked files"
untracked_file=$tmp/untracked.txt
: > "$untracked_file"
untracked_count=0
while IFS= read -r -d '' path; do
  printf '%s\n' "$path" >> "$untracked_file"
  untracked_count=$((untracked_count + 1))
done < "$tmp/untracked.z"

working_tree_clean="true"
if [ "$staged_count" -gt 0 ] || [ "$unstaged_count" -gt 0 ] || [ "$untracked_count" -gt 0 ]; then
  working_tree_clean="false"
fi

# Collect all changes since merge_base (commits + staged + unstaged + untracked).
GIT_INDEX_FILE="$tmp/index" git -c core.quotePath=false diff --no-color --no-ext-diff -M --name-status -z "$merge_base" -- \
  > "$tmp/branch_changes.z" || bail "cannot diff against $merge_base"
branch_changes=$tmp/branch_changes.tsv
branch_paths=$tmp/branch_paths.txt
: > "$branch_changes"
: > "$branch_paths"

while IFS= read -r -d '' status; do
  IFS= read -r -d '' path || break
  case "$status" in
    R* | C*)
      old_path=$path
      IFS= read -r -d '' new_path || break
      printf '%s\t%s\t%s\n' "$status" "$old_path" "$new_path" >> "$branch_changes"
      printf '%s\n%s\n' "$old_path" "$new_path" >> "$branch_paths"
      ;;
    *)
      printf '%s\t%s\n' "$status" "$path" >> "$branch_changes"
      printf '%s\n' "$path" >> "$branch_paths"
      ;;
  esac
done < "$tmp/branch_changes.z"

# Collect base-branch changes since merge_base and compute overlap.
base_paths=$tmp/base_paths.txt
: > "$base_paths"
if [ "$base_ahead_commits" -gt 0 ]; then
  git -c core.quotePath=false diff --no-color --no-ext-diff -M --name-status -z "$merge_base" "$base_tip" -- \
    > "$tmp/base_changes.z" || bail "cannot diff base drift $merge_base..$base_tip"
  while IFS= read -r -d '' status; do
    IFS= read -r -d '' path || break
    case "$status" in
      R* | C*)
        old_path=$path
        IFS= read -r -d '' new_path || break
        printf '%s\n%s\n' "$old_path" "$new_path" >> "$base_paths"
        ;;
      *)
        printf '%s\n' "$path" >> "$base_paths"
        ;;
    esac
  done < "$tmp/base_changes.z"
fi

LC_ALL=C sort -u "$branch_paths" > "$tmp/branch_paths.sorted"
LC_ALL=C sort -u "$base_paths" > "$tmp/base_paths.sorted"
overlap_file=$tmp/overlap.txt
LC_ALL=C comm -12 "$tmp/branch_paths.sorted" "$tmp/base_paths.sorted" > "$overlap_file"

# Flag likely leftover scratch files (untracked or added).
scratch_file=$tmp/scratch.txt
: > "$scratch_file"
check_scratch() {
  local p=$1
  case "$p" in
    *.bak | *.orig | *.tmp | *-old | *-old.* | *.swp | *~ | .plans/* | */.plans/* | scratch/* | */scratch/*)
      printf '%s\n' "$p" >> "$scratch_file"
      ;;
  esac
}
while IFS= read -r p; do
  [ -n "$p" ] && check_scratch "$p"
done < "$untracked_file"
while IFS=$'\t' read -r st p1 p2; do
  case "$st" in
    A*) check_scratch "$p1" ;;
    R* | C*) check_scratch "$p2" ;;
  esac
done < "$branch_changes"
LC_ALL=C sort -u "$scratch_file" > "$tmp/scratch.sorted"

printf 'branch: %s\n' "$branch"
printf 'head: %s\n' "$head_sha"
printf 'upstream: %s\n' "$upstream"
printf 'upstream_sha: %s\n' "$upstream_sha"
printf 'ahead_of_upstream: %s\n' "$ahead_of_upstream"
printf 'behind_upstream: %s\n' "$behind_upstream"
printf 'base_ref: %s\n' "$resolved_base"
printf 'base_tip: %s\n' "$base_tip"
printf 'merge_base: %s\n' "$merge_base"
printf 'base_ahead_commits: %s\n' "$base_ahead_commits"
printf 'head_commits: %s\n' "$head_commits"
printf 'local_base_behind_origin: %s\n' "$local_base_behind_origin"
printf 'working_tree_clean: %s\n' "$working_tree_clean"
printf 'staged_files: %s\n' "$staged_count"
printf 'unstaged_files: %s\n' "$unstaged_count"
printf 'untracked_files: %s\n' "$untracked_count"

echo "changed_files:"
if [ -s "$branch_changes" ]; then
  sed 's/^/  /' "$branch_changes"
else
  echo "  (none)"
fi

echo "untracked:"
if [ -s "$untracked_file" ]; then
  sed 's/^/  /' "$untracked_file"
else
  echo "  (none)"
fi

echo "scratch_candidates:"
if [ -s "$tmp/scratch.sorted" ]; then
  sed 's/^/  /' "$tmp/scratch.sorted"
else
  echo "  (none)"
fi

echo "base_overlap:"
if [ -s "$overlap_file" ]; then
  sed 's/^/  /' "$overlap_file"
else
  echo "  (none)"
fi

echo "commits:"
if [ "$head_commits" -gt 0 ]; then
  git log --oneline -n 50 "$merge_base..$head_sha" > "$tmp/commits.txt" || bail "cannot list commits"
  sed 's/^/  /' "$tmp/commits.txt"
  if [ "$head_commits" -gt 50 ]; then
    echo "  ... ($((head_commits - 50)) more)"
  fi
else
  echo "  (none)"
fi
