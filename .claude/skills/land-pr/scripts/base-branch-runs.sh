#!/usr/bin/env bash
# Wait until every workflow run GitHub starts for a merge commit on the base
# branch has finished, then print each one's result. For each failed run, say
# whether its workflow was already failing on the branch before this merge.
# Run it as one background command and end the turn; the harness wakes the
# agent on exit.
#
# Usage: base-branch-runs.sh <merge-sha> [--repo OWNER/REPO] [--branch BRANCH]
#          [--timeout SECONDS] [--appear SECONDS] [--interval SECONDS]
#
# <merge-sha> is the full SHA. --branch defaults to the repository's default
# branch. --appear bounds the wait for the first run to show up (default 180),
# --timeout the wait for all of them to finish (default 1800).
#
# Output, one line per run: <conclusion> <workflow> <url>, tab-separated. A
# failed run (failure, timed_out, startup_failure) gets a fourth field, read
# from the workflow's earlier completed runs on the branch:
#   new: passed on <date> before this merge     this merge turned it red
#   new: first run on <branch>                  no earlier run to compare with
#   red since <date> (<sha>), not this merge    it was failing already
#   red since at least <date> (<sha>), ...      failing in all of the last 100 runs
#
# Exit codes:
#   0  every run passed, or no run started within --appear seconds
#   1  a workflow failed that was not failing before this merge
#   2  only workflows that were already failing failed
#   3  timed out with runs still going (they are listed)
#   4  the GitHub CLI failed three times in a row (often authentication)
set -uo pipefail

usage="usage: base-branch-runs.sh <merge-sha> [--repo OWNER/REPO] [--branch BRANCH] [--timeout SECONDS] [--appear SECONDS] [--interval SECONDS]"
merge=$(printf '%s' "${1:?$usage}" | tr 'A-F' 'a-f')
shift
repo=""
branch=""
timeout=1800
appear=180
interval=30

while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=$2; shift 2 ;;
    --branch) branch=$2; shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
    --appear) appear=$2; shift 2 ;;
    --interval) interval=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done

if [ -z "$repo" ]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner) || exit 4
fi
if [ -z "$branch" ]; then
  branch=$(gh repo view "$repo" --json defaultBranchRef --jq .defaultBranchRef.name) || exit 4
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
gh_failed() {
  failures=$((failures + 1))
  echo "gh failed ($failures/3): $1" >&2
  [ "$failures" -lt 3 ] || exit 4
}

# Sets note to how the workflow $1 stood on the branch before run $2.
earlier() {
  if ! gh run list --repo "$repo" --workflow "$1" --branch "$branch" --status completed --limit 100 \
    --json databaseId,conclusion,createdAt,headSha \
    --jq '.[] | [.databaseId, .conclusion, .createdAt[0:10], .headSha[0:9]] | @tsv' \
    < /dev/null > "$work/history" 2> "$work/error"; then
    gh_failed "$(cat "$work/error")"
    return 1
  fi
  # Newest first; walk back past this run until the last success. Cancelled
  # and skipped runs say nothing about whether the workflow works.
  note=$(sort -t$'\t' -k1,1nr "$work/history" | awk -F'\t' -v id="$2" -v branch="$branch" '
    $1 + 0 >= id + 0 { next }
    $2 == "success" { green = $3; exit }
    $2 ~ /^(failure|timed_out|startup_failure)$/ { since = $3; sha = $4 }
    END {
      if (since == "" && green != "") print "new: passed on " green " before this merge"
      else if (since == "") print "new: first run on " branch
      else if (green != "") print "red since " since " (" sha "), not this merge"
      else print "red since at least " since " (" sha "), not this merge"
    }')
}

# Prints every run with its note and exits with the matching code.
report() {
  local new=0 red=0
  : > "$work/report"
  while IFS=$'\t' read -r id workflow _ conclusion name url; do
    case $conclusion in
      failure | timed_out | startup_failure)
        earlier "$workflow" "$id" || return 1
        case $note in new*) new=1 ;; *) red=1 ;; esac
        printf '%s\t%s\t%s\t%s\n' "$conclusion" "$name" "$url" "$note" >> "$work/report"
        ;;
      *) printf '%s\t%s\t%s\n' "$conclusion" "$name" "$url" >> "$work/report" ;;
    esac
  done < "$work/runs"
  cat "$work/report"
  [ "$new" -eq 0 ] || exit 1
  [ "$red" -eq 0 ] || exit 2
  exit 0
}

start=$SECONDS
previous=""

while :; do
  elapsed=$((SECONDS - start))
  pending=1

  if gh run list --repo "$repo" --commit "$merge" --branch "$branch" --limit 100 \
    --json databaseId,workflowDatabaseId,status,conclusion,workflowName,url \
    --jq '.[] | [.databaseId, .workflowDatabaseId, .status, (.conclusion // ""), .workflowName, .url] | @tsv' \
    > "$work/runs" 2> "$work/error"; then
    failures=0
    current=$(cut -f1,3,4 "$work/runs" | sort)
    if [ -s "$work/runs" ] && ! cut -f3 "$work/runs" | grep -qv '^completed$'; then
      pending=0
      # Every run found has finished. Wait one more round for workflows that a finished run triggers.
      if [ "$current" = "$previous" ]; then
        report
      fi
    fi
    previous=$current

    if [ ! -s "$work/runs" ] && [ "$elapsed" -ge "$appear" ]; then
      echo "no workflow runs for ${merge:0:9} on $branch after ${appear}s"
      exit 0
    fi
  else
    gh_failed "$(cat "$work/error")"
  fi

  if [ "$elapsed" -ge "$timeout" ]; then
    [ "$pending" -eq 1 ] || report
    echo "timed out after ${timeout}s; runs still going:"
    awk -F'\t' '$3 != "completed" { print $3 "\t" $5 "\t" $6 }' "$work/runs" 2> /dev/null
    exit 3
  fi

  sleep "$interval"
done
