#!/usr/bin/env bash
# Wait until every relevant check on a pull request's head commit has finished,
# then print each check's result and the PR's mergeability. Run it as one
# background command and end the turn; the harness wakes the agent on exit.
#
# Usage: wait-for-checks.sh <pr> [--repo OWNER/REPO] [--sha HEAD_SHA]
#          [--run RUN_ID --attempt N] [--timeout SECONDS] [--interval SECONDS]
#
# Pass --sha after a push: GitHub can report the previous head for a few
# seconds, and without it the script would return that head's results. The
# full SHA or its first 7 or more characters both work.
#
# Pass --run and --attempt after `gh run rerun`: the head does not change, and
# until the new attempt registers the PR still shows the old attempt's result,
# so waiting on the checks alone would return the failure being retried.
#
# Exit codes:
#   0  every relevant check finished (failures are listed in the output), or
#      the PR is closed/merged
#   2  the PR head moved to another commit
#   3  timed out with checks still pending
#   4  the GitHub CLI failed three times in a row (often authentication)
#   5  no checks appeared on the head within five minutes
#   6  another watcher already holds the lock for this PR
set -uo pipefail

pr=${1:?usage: wait-for-checks.sh <pr> [--repo OWNER/REPO] [--sha HEAD_SHA] [--run RUN_ID --attempt N] [--timeout SECONDS] [--interval SECONDS]}
shift
repo=""
head=""
run=""
attempt=0
timeout=3600
interval=30

while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=$2; shift 2 ;;
    --sha) head=$(printf '%s' "$2" | tr 'A-F' 'a-f'); shift 2 ;;
    --run) run=$2; shift 2 ;;
    --attempt) attempt=$2; shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
    --interval) interval=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done

case $head in
  "") ;;
  *[!0-9a-f]*) echo "--sha is not a commit SHA: $head" >&2; exit 64 ;;
  *)
    if [ "${#head}" -lt 7 ] || [ "${#head}" -gt 40 ]; then
      echo "--sha needs 7 to 40 hex characters, got ${#head}" >&2
      exit 64
    fi
    ;;
esac

if [ -n "$run" ] && [ "$attempt" -lt 1 ]; then
  echo "--run needs --attempt: the attempt number the rerun starts" >&2
  exit 64
fi

if [ -z "$repo" ]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner) || exit 4
fi

state_dir=${WAIT_FOR_CHECKS_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/land-pr-wait}
safe_repo=$(printf '%s' "$repo" | sed 's|/|__|g' | tr -c 'A-Za-z0-9._-' '_')
safe_pr=$(printf '%s' "$pr" | tr -c 'A-Za-z0-9._-' '_')
lock_dir="$state_dir/${safe_repo}__${safe_pr}.lock.d"
owns_lock=0

cleanup() {
  if [ "$owns_lock" -eq 1 ]; then
    rm -rf "$lock_dir"
  fi
}
trap cleanup EXIT

acquire_lock() {
  mkdir -p "$state_dir" || return 1
  if mkdir "$lock_dir" 2>/dev/null; then
    owns_lock=1
    printf '%s\n' "$$" > "$lock_dir/pid.$$"
    mv "$lock_dir/pid.$$" "$lock_dir/pid"
    return 0
  fi

  local old_pid=""
  if [ ! -f "$lock_dir/pid" ]; then
    sleep 1
  fi
  if [ -f "$lock_dir/pid" ]; then
    old_pid=$(tr -dc '0-9' < "$lock_dir/pid" 2>/dev/null || true)
  fi
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    echo "pid $old_pid already watches $repo#$pr; stop it first (kill $old_pid) if no updates reach you" >&2
    exit 6
  fi

  # Previous watcher exited without cleanup; reclaim stale lock.
  rm -rf "$lock_dir"
  if mkdir "$lock_dir" 2>/dev/null; then
    owns_lock=1
    printf '%s\n' "$$" > "$lock_dir/pid.$$"
    mv "$lock_dir/pid.$$" "$lock_dir/pid"
    return 0
  fi
  echo "another watcher already holds the lock for $repo#$pr" >&2
  exit 6
}

urlencode() {
  local raw=$1 out="" i ch hex
  LC_ALL=C
  for ((i = 0; i < ${#raw}; i++)); do
    ch=${raw:i:1}
    case $ch in
      [a-zA-Z0-9.~_-]) out+=$ch ;;
      *)
        printf -v hex '%%%02X' "'$ch"
        out+=$hex
        ;;
    esac
  done
  printf '%s' "$out"
}

in_list() {
  local needle=$1 item
  shift
  for item in "$@"; do
    if [ "$item" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

is_advisory() {
  local lower
  lower=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case $lower in
    *coderabbit*) return 0 ;;
    *) return 1 ;;
  esac
}

required_checks=()
required_loaded=0

load_required_checks() {
  local base=$1 encoded line raw
  required_loaded=1
  [ -n "$base" ] || return 0
  encoded=$(urlencode "$base")

  raw=$(
    {
      gh api "repos/$repo/rules/branches/$encoded" \
        --jq '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context' 2>/dev/null || true
      gh api "repos/$repo/branches/$encoded/protection/required_status_checks" \
        --jq '.contexts[]?, .checks[]?.context' 2>/dev/null || true
    } | LC_ALL=C sort -u
  )

  while IFS= read -r line; do
    [ -n "$line" ] && required_checks+=("$line")
  done <<< "$raw"
}

acquire_lock

fields=headRefOid,baseRefName,state,mergeable,mergeStateStatus,statusCheckRollup

# Emit unit-separated lines so spaces and empty fields survive parsing in Bash 3.2+.
# Line 1: head <US> sha <US> base <US> state <US> mergeable <US> mergeStateStatus
# Lines 2+: check <US> name <US> pending(0|1) <US> done_key <US> workflow <US> url
read -r -d '' pr_query <<'JQ' || true
def clean: tostring | gsub("[\u001f\t\r\n]+"; " ");
"head\u001f\(.headRefOid // "")\u001f\(.baseRefName // "")\u001f\(.state // "")\u001f\(.mergeable // "")\u001f\(.mergeStateStatus // "")",
((.statusCheckRollup // [])[] |
  "check\u001f\((.name // .context // "") | clean)\u001f\(if .status then (if .status != "COMPLETED" then "1" else "0" end) else (if (.state == "PENDING" or .state == "EXPECTED") then "1" else "0" end) end)\u001f\((.conclusion // .state // .status // "") | clean)\u001f\((.workflowName // "") | clean)\u001f\((.detailsUrl // .targetUrl // "") | clean)")
JQ

print_report() {
  printf 'head %s %s mergeable=%s mergeState=%s\n' "$sha" "$state" "$mergeable" "$merge_state"
  if [ "${#report_lines[@]}" -gt 0 ]; then
    printf '%s\n' "${report_lines[@]}"
  fi
}

start=$SECONDS
failures=0
pending="?"
total="?"
prev_snapshot=""
us=$'\x1f'

while :; do
  elapsed=$((SECONDS - start))

  if raw=$(gh pr view "$pr" --repo "$repo" --json "$fields" --jq "$pr_query" 2>&1); then
    failures=0
    sha=""
    base=""
    state=""
    mergeable=""
    merge_state=""
    reported_total=0
    total=0
    pending=0
    seen_names=()
    snap_lines=()
    report_lines=()

    while IFS= read -r row; do
      [ -n "$row" ] || continue
      IFS="$us" read -r kind f1 f2 f3 f4 f5 <<< "$row"
      if [ "$kind" = "head" ]; then
        sha=$f1
        base=$f2
        state=$f3
        mergeable=$f4
        merge_state=$f5
      elif [ "$kind" = "check" ]; then
        reported_total=$((reported_total + 1))
        name=$f1
        is_pending=$f2
        done_key=$f3
        workflow=$f4
        url=$f5
        seen_names+=("$name")
        report_lines+=("$(printf '%s\t%s\t%s\t%s' "$done_key" "$workflow" "$name" "$url")")
      fi
    done <<< "$raw"

    if [ "$required_loaded" -eq 0 ] && [ -n "$base" ]; then
      load_required_checks "$base"
    fi

    # Evaluate check readiness against required checks and advisory exclusions.
    while IFS= read -r row; do
      [ -n "$row" ] || continue
      IFS="$us" read -r kind f1 f2 f3 f4 f5 <<< "$row"
      [ "$kind" = "check" ] || continue
      name=$f1
      is_pending=$f2
      done_key=$f3
      if is_advisory "$name"; then
        if [ "${#required_checks[@]}" -eq 0 ] || ! in_list "$name" "${required_checks[@]}"; then
          continue
        fi
      fi
      total=$((total + 1))
      if [ "$is_pending" = "1" ]; then
        pending=$((pending + 1))
      fi
      snap_lines+=("${name}|${is_pending}|${done_key}")
    done <<< "$raw"

    if [ "${#required_checks[@]}" -gt 0 ]; then
      for req in "${required_checks[@]}"; do
        if [ "${#seen_names[@]}" -eq 0 ] || ! in_list "$req" "${seen_names[@]}"; then
          total=$((total + 1))
          pending=$((pending + 1))
          snap_lines+=("${req}|1|MISSING")
        fi
      done
    fi

    snapshot=""
    if [ "${#snap_lines[@]}" -gt 0 ]; then
      snapshot=$(printf '%s\n' "${snap_lines[@]}" | LC_ALL=C sort -u)
    fi

    # Pin the full SHA: no --sha was given, or it was a prefix of this head.
    if [ -z "$head" ] || [ "${sha#"$head"}" != "$sha" ]; then
      head=$sha
    fi

    if [ "$state" != OPEN ]; then
      print_report
      exit 0
    fi

    if [ "$sha" != "$head" ]; then
      prev_snapshot=""
      # Right after a push GitHub may still show the old head; give it two minutes.
      if [ "$elapsed" -ge 120 ]; then
        echo "PR head is $sha, expected $head"
        exit 2
      fi
    elif [ -n "$run" ]; then
      # Done when the rerun's own attempt has finished, whatever the rollup says.
      if progress=$(gh run view "$run" --repo "$repo" --json attempt,status --jq '"\(.attempt) \(.status)"' 2>&1); then
        read -r ran status <<< "$progress"
        if [ "$ran" -ge "$attempt" ] && [ "$status" = completed ]; then
          print_report
          gh run view "$run" --repo "$repo" --json attempt,conclusion,url --jq '"rerun attempt \(.attempt): \(.conclusion) \(.url)"'
          exit 0
        fi
      fi
    elif [ "$total" -gt 0 ] && [ "$pending" -eq 0 ]; then
      # Two identical consecutive finished polls guard against half-registered checks.
      if [ -n "$prev_snapshot" ] && [ "$snapshot" = "$prev_snapshot" ]; then
        print_report
        exit 0
      fi
      prev_snapshot=$snapshot
    elif [ "$reported_total" -eq 0 ] && [ "$elapsed" -ge 300 ]; then
      echo "no checks reported on $head after five minutes"
      exit 5
    else
      prev_snapshot=""
    fi
  else
    prev_snapshot=""
    failures=$((failures + 1))
    echo "gh pr view failed ($failures/3): $raw" >&2

    if [ "$failures" -ge 3 ]; then
      exit 4
    fi
  fi

  if [ "$elapsed" -ge "$timeout" ]; then
    if [ "${sha:-$head}" != "$head" ]; then
      echo "timed out after ${timeout}s; PR head is still $sha, expected $head"
    else
      echo "timed out after ${timeout}s with $pending of $total checks pending on $head"
    fi
    exit 3
  fi

  sleep "$interval"
done
