#!/usr/bin/env bash
# Check a branch's changes for secrets and for moves that lower the quality floor:
# new suppressions, skipped or focused tests, softened CI, removed assertions, deleted tests.
#
# Usage:
#   bash check-diff.sh [--base <ref>]
#
# Compares the merge base with <ref> against the working tree: commits, staged and
# unstaged changes, and untracked files that are not ignored. Without --base it tries
# origin/HEAD, origin/main, origin/master, main and master. A local branch that is
# behind its origin counterpart is replaced by the origin ref, so commits that are
# already upstream are not reported.
#
# Output (stderr): one "[rule] file:line" per finding. The matched text is never
# printed, because it may be a secret.
#
# Rules:
#   secret             a credential-shaped string, an added .env, key or certificate file, or,
#                      outside tests and fixtures, a long value assigned to a key, token or password
#   suppression        @ts-ignore, @ts-nocheck, bare @ts-expect-error, lint disables, an `as any`
#                      cast; one more than the file lost, so a moved suppression is not a finding
#   skip               .skip / .only / .todo / .fixme on tests, xit, fit and friends (test files only)
#   ci-soften          continue-on-error: true or `|| true` in a workflow or action
#   workflow-injection untrusted ${{ ... }} expression inside a workflow run: or script: step
#   assertion-removed  a test file loses more assertions than it gains
#   test-deleted       a test file is deleted
#
# Exit codes:
#   0  clean
#   1  at least one finding
#   2  could not run (not a git repository, no base, git failed)
set -uo pipefail

bail() {
  echo "check-diff: $1" >&2
  exit 2
}

usage() {
  sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

base=""
while [ $# -gt 0 ]; do
  case "$1" in
    --base)
      [ $# -ge 2 ] || bail "--base needs a ref"
      base=$2
      shift 2
      ;;
    -h | --help) usage ;;
    *) bail "unknown argument: $1" ;;
  esac
done

top=$(git rev-parse --show-toplevel 2> /dev/null) || bail "not a git repository"
cd "$top" || bail "cannot enter $top"

has_commit() {
  git rev-parse --verify --quiet "$1^{commit}" > /dev/null
}

if [ -z "$base" ]; then
  for ref in origin/HEAD origin/main origin/master main master; do
    if has_commit "$ref"; then
      base=$ref
      break
    fi
  done
  [ -n "$base" ] || bail "no base ref found; pass --base <ref>"
else
  has_commit "$base" || bail "unknown base ref: $base"
  # A local base behind its remote would pull upstream commits into the diff.
  if has_commit "origin/$base" && git merge-base --is-ancestor "$base" "origin/$base" 2> /dev/null; then
    base="origin/$base"
  fi
fi

merge_base=$(git merge-base "$base" HEAD 2> /dev/null) || bail "no merge base between $base and HEAD"

git_diff() {
  GIT_INDEX_FILE="$tmp/index" git -c core.quotePath=false diff --no-color --no-ext-diff -M \
    --src-prefix=a/ --dst-prefix=b/ "$@" "$merge_base" --
}

tmp=$(mktemp -d) || bail "cannot create a temporary directory"
trap 'rm -rf "$tmp"' EXIT
stream=$tmp/stream
: > "$stream"

# Let Git pair unstaged moves with their old paths. Intent-to-add records the paths
# without staging file contents or writing to the caller's index.
index=$(git rev-parse --git-path index) || bail "cannot locate the index"
if [ -f "$index" ]; then
  cp "$index" "$tmp/index" || bail "cannot copy the index"
fi
GIT_INDEX_FILE="$tmp/index" git add --intent-to-add -- . || bail "cannot include untracked files"

# File-level records first. Check both the old and new names of a rename.
names=$tmp/names
git_diff --name-status -z > "$names" || bail "cannot list changes against $merge_base"
while IFS= read -r -d '' status; do
  IFS= read -r -d '' path || break
  case "$status" in
    R*)
      old_path=$path
      IFS= read -r -d '' path || break
      printf '#STATUS\tR\t%s\t%s\n' "$old_path" "$path" >> "$stream"
      ;;
    C*)
      IFS= read -r -d '' path || break
      printf '#STATUS\tA\t%s\n' "$path" >> "$stream"
      ;;
    A*) printf '#STATUS\tA\t%s\n' "$path" >> "$stream" ;;
    D*) printf '#STATUS\tD\t%s\n' "$path" >> "$stream" ;;
  esac
done < "$names"

git_diff --unified=0 >> "$stream" || bail "cannot diff against $merge_base"

read -r -d '' rules << 'AWK'
function rep(s, n,    r, i) { r = ""; for (i = 0; i < n; i++) r = r s; return r }
function is_code(f) { return f ~ /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|astro)$/ }
function is_test(f) {
  return f ~ /(^|\/)(test|tests|__tests__|e2e|spec)\// || f ~ /[._-](test|spec|e2e)\.[A-Za-z0-9]+$/
}
function is_fixture(f) { return is_test(f) || f ~ /(^|\/)(fixtures|__fixtures__|__mocks__|testdata)\// }
function is_workflow(f) { return f ~ /(^|\/)\.github\/workflows\/[^\/]+\.ya?ml$/ || f ~ /(^|\/)action\.ya?ml$/ }
function basename(f) { sub(/.*\//, "", f); return f }
function flag(rule, f, n) { print "[" rule "] " f ":" n }

function secret_file(f,    b) {
  b = basename(f)
  if (b ~ /^\.env(\..*)?$/ && b !~ /^\.env\.(example|sample|template)$/) return 1
  if (b ~ /\.(pem|key|p12|pfx)$/) return 1
  if (b ~ /^id_(rsa|dsa|ecdsa|ed25519)/ && b !~ /\.pub$/) return 1
  return 0
}

function placeholder(v) {
  v = tolower(v)
  return v ~ /example|placeholder|changeme|dummy|your|redacted|xxxx|\*\*\*\*|\$\{|<[a-z_-]+>/
}

# Tests and fixtures are full of made-up tokens, so only credential shapes count there.
function has_secret(f, t,    low, i) {
  for (i = 1; i <= nshape; i++) if (t ~ shape[i]) return 1
  if (is_fixture(f)) return 0
  low = tolower(t)
  if (match(low, quoted)) {
    if (!placeholder(substr(t, RSTART, RLENGTH))) return 1
  }
  if (match(t, envline)) {
    if (!placeholder(substr(t, RSTART, RLENGTH))) return 1
  }
  return 0
}

function is_comment_line(t) { return t ~ /^[ \t]*(\/\/|\/[*]|[*]|<!--)/ }

# An `as any` cast, not the words in a comment or a sentence ("the same as any other call").
function has_any_cast(t,    rest) {
  if (is_comment_line(t)) return 0
  while (match(t, "(^|" NOT_ID ")as[ \t]+any")) {
    rest = substr(t, RSTART + RLENGTH)
    if (rest !~ /^[A-Za-z0-9_$]/ && (rest !~ /^[ \t]+[A-Za-z_$]/ || rest ~ ("^[ \t]+as(" NOT_ID "|$)"))) return 1
    t = rest
  }
  return 0
}

# The kind of suppression on a line: the directive with the rule it names, or "".
function suppression(t) {
  if (match(t, /(@ts-ignore|@ts-nocheck|eslint-disable[a-z-]*|biome-ignore|oxlint-disable[a-z-]*)([ \t]+[A-Za-z0-9@_\/-]+)?/)) return substr(t, RSTART, RLENGTH)
  if (t ~ /@ts-expect-error[ \t]*(\*\/[ \t]*\}?[ \t]*)?$/) return "@ts-expect-error"
  if (has_any_cast(t)) return "as any"
  return ""
}

function has_skip(t) {
  if (is_comment_line(t)) return 0
  if (t ~ ("(^|" NOT_ID ")(describe|it|test|suite|context|bench)(\\.[A-Za-z]+)*\\.(skip|only|todo|fixme)(" NOT_ID "|$)")) return 1
  if (t ~ ("(^|" NOT_ID_DOT ")(xit|xdescribe|xtest|xcontext|fit|fdescribe)[ \t]*\\(")) return 1
  return 0
}

function has_ci_soften(t) {
  if (t ~ /continue-on-error:[ \t]*["']?true/) return 1
  if (t ~ /\|\|[ \t]*(true|:)([ \t;)]|$)/) return 1
  return 0
}

# Map lines inside a workflow's `run:` or `script:` values so env:, with:, and if: stay clean.
function load_workflow_exec(f,    line, ln, ind, key_ind, in_block, block_ind, rest) {
  if (f in wf_loaded) return
  wf_loaded[f] = 1
  ln = 0
  in_block = 0
  block_ind = -1
  while ((getline line < f) > 0) {
    ln++
    sub(/\r$/, "", line)
    if (line ~ /^[ \t]*$/) {
      if (in_block) wf_exec[f SUBSEP ln] = 1
      continue
    }
    match(line, /^[ ]*/)
    ind = RLENGTH
    if (in_block) {
      if (ind > block_ind) {
        wf_exec[f SUBSEP ln] = 1
        continue
      }
      in_block = 0
    }
    if (match(line, /^[ ]*(-[ ]+)?(run|script):[ \t]*/)) {
      rest = substr(line, RSTART + RLENGTH)
      match(line, /^[ ]*(-[ ]+)?/)
      key_ind = RLENGTH
      if (rest ~ /^[|>][0-9+-]*[ \t]*(#.*)?$/) {
        in_block = 1
        block_ind = key_ind
      } else if (rest != "" && rest !~ /^#/) {
        wf_exec[f SUBSEP ln] = 1
      }
    }
  }
  close(f)
}

function has_workflow_injection(f, n, t,    rest, expr) {
  load_workflow_exec(f)
  if (!((f SUBSEP n) in wf_exec)) return 0
  rest = t
  while (match(rest, /\$\{\{[^}]*\}\}/)) {
    expr = substr(rest, RSTART, RLENGTH)
    if (expr ~ wf_untrusted) return 1
    rest = substr(rest, RSTART + RLENGTH)
  }
  return 0
}

function is_assertion(t) { return t ~ ("(^|" NOT_ID ")(expect|assert)[ \t]*[.(]") }

function added(f, n, t,    kind) {
  if (has_secret(f, t)) flag("secret", f, n)
  if (is_code(f)) {
    kind = suppression(t)
    if (kind != "") { nsup++; sup_file[nsup] = f; sup_line[nsup] = n; sup_kind[nsup] = kind }
    if (is_test(f) && has_skip(t)) flag("skip", f, n)
    if (is_test(f) && is_assertion(t)) gained[f]++
  }
  if (is_workflow(f)) {
    if (has_ci_soften(t)) flag("ci-soften", f, n)
    if (has_workflow_injection(f, n, t)) flag("workflow-injection", f, n)
  }
}

function removed(f, n, t,    kind) {
  if (f in deleted) return
  if (is_code(f)) {
    kind = suppression(t)
    if (kind != "") sup_lost[f SUBSEP kind]++
  }
  if (is_code(f) && is_test(f) && is_assertion(t)) {
    lost[f]++
    if (!(f in first_lost)) first_lost[f] = n
  }
}

BEGIN {
  NOT_ID = "[^A-Za-z0-9_$]"
  NOT_ID_DOT = "[^A-Za-z0-9_$.]"
  ALNUM = "[A-Za-z0-9]"
  TOK = "[A-Za-z0-9_-]"
  nshape = 0
  shape[++nshape] = "-----BEGIN [A-Z ]*PRIVATE KEY"
  shape[++nshape] = "(AKIA|ASIA)" rep("[0-9A-Z]", 16)
  shape[++nshape] = "gh[pousr]_" rep(ALNUM, 36)
  shape[++nshape] = "github_pat_" rep("[A-Za-z0-9_]", 22)
  shape[++nshape] = "xox[abposr]-" rep("[A-Za-z0-9-]", 10)
  shape[++nshape] = "(sk|rk)_live_" rep(ALNUM, 16)
  shape[++nshape] = "sk-ant-" rep(TOK, 20)
  shape[++nshape] = "(^|[^A-Za-z0-9_-])sk-" rep(TOK, 20)
  VALUE = rep("[^\"' \t]", 16) "[^\"' \t]*"
  quoted = "(api[_-]?key|secret|token|password|passwd)[a-z0-9_-]*[\"']?[ \t]*[:=][ \t]*[\"']" VALUE "[\"']"
  quoted = "(" quoted "|bearer " rep("[a-z0-9._~+/-]", 20) ")"
  envline = "^[ \t]*(export[ \t]+)?[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*[ \t]*=[ \t]*" rep("[^ \t\"'$<{]", 16)
  wf_untrusted = "github\\.event\\.(issue\\.(title|body)|pull_request\\.(title|body|head\\.(ref|label|repo\\.default_branch))|comment\\.body|review(_comment)?\\.body|discussion\\.(title|body)|pages(\\.\\*|\\[[^]]*\\])\\.page_name|commits(\\.\\*|\\[[^]]*\\])\\.(message|author\\.(email|name))|head_commit\\.(message|author\\.(email|name))|workflow_run\\.(head_branch|head_repository\\.description|head_commit\\.(message|author\\.(email|name)))|inputs\\.[A-Za-z0-9_-]+)[^A-Za-z0-9_]|github\\.head_ref[^A-Za-z0-9_]|[^A-Za-z0-9_.]inputs\\.[A-Za-z0-9_-]+[^A-Za-z0-9_]"
}

/^#STATUS\t/ {
  split($0, s, "\t")
  if (s[2] == "R") {
    if (secret_file(s[4])) flag("secret", s[4], 1)
    if (is_test(s[3]) && !is_test(s[4])) flag("test-deleted", s[3], 1)
  }
  if (s[2] == "A" && secret_file(s[3])) flag("secret", s[3], 1)
  if (s[2] == "D") { deleted[s[3]] = 1; if (is_test(s[3])) flag("test-deleted", s[3], 1) }
  next
}
/^diff --git / { in_hunk = 0; old = ""; cur = ""; next }
!in_hunk && /^--- / { old = substr($0, 5); sub(/^a\//, "", old); sub(/\t$/, "", old); next }
!in_hunk && /^\+\+\+ / {
  cur = substr($0, 5)
  sub(/\t$/, "", cur)
  if (cur == "/dev/null") cur = old
  else sub(/^b\//, "", cur)
  next
}
/^@@ / {
  in_hunk = 1
  if (match($0, /\+[0-9]+/)) pos = substr($0, RSTART + 1, RLENGTH - 1) + 0
  if (pos == 0) pos = 1
  next
}
in_hunk && /^\+/ { added(cur, pos, substr($0, 2)); pos++; next }
in_hunk && /^-/ { removed(cur, pos, substr($0, 2)); next }

END {
  # A suppression the same file lost is one that moved; flag only what it gained.
  for (i = 1; i <= nsup; i++) {
    key = sup_file[i] SUBSEP sup_kind[i]
    if (sup_lost[key] > 0) sup_lost[key]--
    else flag("suppression", sup_file[i], sup_line[i])
  }
  for (f in lost) if (lost[f] > gained[f] + 0) flag("assertion-removed", f, first_lost[f])
}
AWK

findings=$tmp/findings
LC_ALL=C awk "$rules" "$stream" > "$findings" || bail "cannot scan the diff"

# gitleaks, when installed, also scans the branch's commits with its own rules.
if command -v gitleaks > /dev/null 2>&1 && [ "$(git rev-list --count "$merge_base..HEAD")" -gt 0 ]; then
  report=$tmp/gitleaks.json
  if gitleaks git --no-banner --log-opts="$merge_base..HEAD" --report-format json \
    --report-path "$report" --exit-code 0 . > /dev/null 2>&1 \
    || gitleaks detect --no-banner --source . --log-opts="$merge_base..HEAD" --report-format json \
      --report-path "$report" --exit-code 0 > /dev/null 2>&1; then
    awk '
      /"StartLine":/ { line = $2; sub(/,$/, "", line) }
      /"File":/ { f = $0; sub(/^[^:]*:[ \t]*"/, "", f); sub(/",?[ \t]*$/, "", f); print "[secret] " f ":" line }
    ' "$report" >> "$findings"
  else
    echo "check-diff: gitleaks failed, so only the built-in secret patterns ran" >&2
  fi
fi

count=$(sort -u "$findings" | tee "$tmp/sorted" | wc -l | tr -d ' ')
if [ "$count" -gt 0 ]; then
  cat "$tmp/sorted" >&2
  echo "check-diff: $count finding(s) against $base" >&2
  exit 1
fi
echo "check-diff: clean against $base" >&2
exit 0
