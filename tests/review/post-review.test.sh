#!/usr/bin/env bash
# Tests for post-review.py. A scratch repository supplies the diff (an edited file with
# two hunks, an added file, a deleted file, a renamed file, a binary file), and a stub
# `gh` serves it the way GitHub's API does and records what the script posts.
#
# Usage:
#   bash tests/review/post-review.test.sh
set -uo pipefail

script="$(cd "$(dirname "$0")/../.." && pwd)/.claude/skills/review/scripts/post-review.py"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

failures=0
cases=0
current=""
out=""
code=0

fail() {
  echo "  FAIL $current: $1" >&2
  printf '%s\n' "$out" | sed 's/^/    | /' >&2
  failures=$((failures + 1))
}

expect_exit() {
  [ "$code" -eq "$1" ] || fail "expected exit $1, got $code"
}

expect_has() {
  printf '%s\n' "$out" | grep -qF -- "$1" || fail "expected output to contain: $1"
}

# expect_json <file> <python expression over `p`> <expected value>
expect_json() {
  local got
  got=$(python3 -I -c 'import json, sys; p = json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$1" "$2" 2>&1)
  [ "$got" = "$3" ] || fail "$2: expected $3, got $got"
}

# The scratch repository and the diff GitHub would report for it.
repo="$root/repo"
mkdir -p "$repo/src"
git -C "$repo" init -q -b main
git -C "$repo" config user.email test@example.com
git -C "$repo" config user.name test
git -C "$repo" config commit.gpgsign false
seq 1 40 | sed 's/^/keep /' > "$repo/src/keep.ts"
seq 1 12 | sed 's/^/moved /' > "$repo/src/old-name.ts"
printf 'gone 1\ngone 2\ngone 3\n' > "$repo/src/gone.ts"
printf '\000\001\002' > "$repo/logo.bin"
git -C "$repo" add -A
git -C "$repo" commit -qm initial
git -C "$repo" switch -qc feature
git -C "$repo" commit --allow-empty -qm base
git init -q --bare -b main "$root/origin.git"
git -C "$repo" remote add origin "$root/origin.git"
git -C "$repo" push -q origin HEAD:main
base=$(git -C "$repo" merge-base origin/main HEAD)

sed -i.bak -e '3s/.*/keep three/' -e '36s/.*/keep thirty-six/' "$repo/src/keep.ts"
rm "$repo/src/keep.ts.bak" "$repo/src/gone.ts"
git -C "$repo" mv src/old-name.ts src/new-name.ts
sed -i.bak '5s/.*/moved five/' "$repo/src/new-name.ts"
rm "$repo/src/new-name.ts.bak"
printf 'new 1\nnew 2\n' > "$repo/src/new.ts"
printf '\003\004\005\006' > "$repo/logo.bin"
git -C "$repo" add -A
git -C "$repo" commit -qm change
head=$(git -C "$repo" rev-parse HEAD)

# The API's `patch` is a file's hunks without the header lines; a binary file has none.
files="$root/files.json"
python3 -I - "$repo" "$base" "$head" > "$files" << 'PY'
import json, subprocess, sys

repo, base, head = sys.argv[1:]

def git(*args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, check=True).stdout

fields = git("diff", "-M", "--name-status", "-z", base, head).split("\0")
out, i = [], 0
while i < len(fields) and fields[i]:
    status = fields[i]
    paths = fields[i + 1 : i + 3] if status[0] == "R" else fields[i + 1 : i + 2]
    i += 1 + len(paths)
    diff = git("diff", "-M", base, head, "--", *paths)
    entry = {"filename": paths[-1], "status": status}
    if "\n@@" in diff:
        entry["patch"] = diff[diff.index("\n@@") + 1 :].rstrip("\n")
    out.append(entry)
print(json.dumps(out))
PY

# A stub gh: answers the reads and records the one write.
bin="$root/bin"
mkdir -p "$bin"
cat > "$bin/gh" << 'GH'
#!/usr/bin/env bash
case "$*" in
  "api user --jq .login")
    printf '%s\n' "${STUB_LOGIN:-alice}"
    ;;
  "api repos/o/r/pulls/7") printf '{"head":{"sha":"%s"}}\n' "$(cat "$STUB/head")" ;;
  "api --paginate repos/o/r/pulls/7/reviews") cat "$STUB/reviews" ;;
  "api --paginate repos/o/r/pulls/7/files")
    if [ -f "$STUB/push" ]; then cp "$STUB/push" "$STUB/head"; fi
    cat "$STUB/files.json"
    ;;
  "api --method POST repos/o/r/pulls/7/reviews --input "*)
    cp "${!#}" "$STUB/posted.json"
    if grep -q '"event"' "$STUB/posted.json"; then
      echo '{"id":101,"state":"COMMENTED","html_url":"https://example.test/review/101"}'
    else
      echo '{"id":101,"state":"PENDING","html_url":"https://example.test/review/101"}'
    fi
    ;;
  *)
    echo "unexpected gh call: $*" >&2
    exit 1
    ;;
esac
GH
chmod +x "$bin/gh"

start() {
  current=$1
  cases=$((cases + 1))
  STUB="$root/case-$cases"
  mkdir -p "$STUB"
  cp "$files" "$STUB/files.json"
  printf '%s' "$head" > "$STUB/head"
  # Two pages, the way --paginate prints them; someone else's submitted review is no obstacle.
  printf '[{"state":"APPROVED"}]\n[]\n' > "$STUB/reviews"
  review="$STUB/review.json"
}

# write_review <comments as a JSON array>
write_review() {
  printf '{"pr": 7, "head": "%s", "body": "Summary.", "comments": %s}\n' "$head" "$1" > "$review"
}

run() {
  out=$(STUB="$STUB" PATH="$bin:$PATH" python3 -I "$script" "$review" --repo o/r "$@" 2>&1)
  code=$?
}

start "a comment on an added line is saved inline, as a pending review"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}, {"path": "src/new.ts", "line": 2, "body": "two"}]'
run
expect_exit 0
expect_has "PENDING, 2 inline, 0 in the summary"
expect_json "$STUB/posted.json" '"event" in p' False
expect_json "$STUB/posted.json" 'p["commit_id"]' "$head"
expect_json "$STUB/posted.json" '[(c["path"], c["line"], c["side"]) for c in p["comments"]]' "[('src/keep.ts', 3, 'RIGHT'), ('src/new.ts', 2, 'RIGHT')]"

start "a line outside the hunks moves into the summary"
write_review '[{"path": "src/keep.ts", "line": 20, "body": "far from any change"}]'
run
expect_exit 0
expect_has "src/keep.ts:20 is outside the diff"
expect_json "$STUB/posted.json" 'p["comments"]' "[]"
expect_json "$STUB/posted.json" 'p["body"].startswith("Summary.") and "src/keep.ts:20" in p["body"] and "far from any change" in p["body"]' True

start "a deleted file takes comments on its removed lines only"
write_review '[{"path": "src/gone.ts", "line": 2, "side": "LEFT", "body": "left"}, {"path": "src/gone.ts", "line": 2, "body": "right"}]'
run
expect_exit 0
expect_json "$STUB/posted.json" '[(c["line"], c["side"]) for c in p["comments"]]' "[(2, 'LEFT')]"
expect_json "$STUB/posted.json" '"right" in p["body"]' True

start "a renamed file is commented on under its new name"
write_review '[{"path": "src/new-name.ts", "line": 5, "body": "new"}, {"path": "src/old-name.ts", "line": 5, "body": "old"}]'
run
expect_exit 0
expect_has "src/old-name.ts:5 has no diff to comment on"
expect_json "$STUB/posted.json" '[c["path"] for c in p["comments"]]' "['src/new-name.ts']"

start "a binary file has no lines, so its comment moves into the summary"
write_review '[{"path": "logo.bin", "line": 1, "body": "binary"}]'
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["comments"]' "[]"

start "a span inside one hunk keeps its start"
write_review '[{"path": "src/keep.ts", "line": 4, "startLine": 2, "body": "span"}]'
run
expect_exit 0
expect_json "$STUB/posted.json" '(p["comments"][0]["start_line"], p["comments"][0]["start_side"], p["comments"][0]["line"])' "(2, 'RIGHT', 4)"

start "a span across two hunks is cut down to its last line"
write_review '[{"path": "src/keep.ts", "line": 36, "startLine": 3, "body": "span"}]'
run
expect_exit 0
expect_has "src/keep.ts:3-36 leaves its hunk"
expect_json "$STUB/posted.json" '"start_line" in p["comments"][0]' False
expect_json "$STUB/posted.json" 'p["comments"][0]["line"]' 36

replacement=$(cat <<'EOF'
Could we handle both here?\n\n```suggestion\nreplacement\n```
EOF
)

start "an applicable suggestion keeps every line of its replacement range"
write_review '[{"path":"src/keep.ts","startLine":2,"line":4,"body":"'"$replacement"'"}]'
run
expect_exit 0
expect_json "$STUB/posted.json" '[(c["start_line"], c["line"], "```suggestion" in c["body"]) for c in p["comments"]]' "[(2, 4, True)]"

start "a suggestion across hunks never replaces just the last line"
write_review '[{"path":"src/keep.ts","startLine":3,"line":36,"body":"'"$replacement"'"}]'
run --submit comment
expect_exit 2
expect_has "src/keep.ts:3-36"
[ ! -e "$STUB/posted.json" ] || fail "posted a shortened suggestion"

start "a suggestion outside the diff stops even a dry run"
write_review '[{"path":"src/keep.ts","line":20,"body":"'"$replacement"'"}]'
run --dry-run
expect_exit 2
expect_has "src/keep.ts:20"

start "a suggestion on deleted lines stops the entire draft"
write_review '[{"path":"src/new.ts","line":1,"body":"normal comment"},{"path":"src/gone.ts","line":2,"side":"LEFT","body":"'"$replacement"'"}]'
run
expect_exit 2
expect_has "src/gone.ts:2"
[ ! -e "$STUB/posted.json" ] || fail "posted a partial draft"

start "--json prints only the saved review, as one line on stdout"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}, {"path": "src/keep.ts", "line": 20, "body": "far"}]'
out=$(STUB="$STUB" PATH="$bin:$PATH" python3 -I "$script" "$review" --repo o/r --json 2> "$STUB/stderr")
code=$?
expect_exit 0
printf '%s\n' "$out" > "$STUB/stdout.json"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || fail "expected one line on stdout"
expect_json "$STUB/stdout.json" 'p' "{'state': 'PENDING', 'id': 101, 'url': 'https://example.test/review/101', 'inline': 1, 'summary': 1}"
grep -qF "src/keep.ts:20 is outside the diff" "$STUB/stderr" || fail "expected the note on stderr"

start "--submit sets the event"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}]'
run --submit request-changes
expect_exit 0
expect_json "$STUB/posted.json" 'p["event"]' "REQUEST_CHANGES"

start "--dry-run prints the request and posts nothing"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}]'
run --dry-run
expect_exit 0
expect_has '"commit_id"'
[ ! -e "$STUB/posted.json" ] || fail "posted during a dry run"

start "a moved head stops the post"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}]'
printf '%s' "$base" > "$STUB/head"
run
expect_exit 3
[ ! -e "$STUB/posted.json" ] || fail "posted against a moved head"

for action in draft approval; do
  start "a push during pagination stops the $action even with an abbreviated input SHA"
  printf '{"pr":7,"head":"%.8s","body":"Summary."}\n' "$head" > "$review"
  printf '%.8s%032d' "$head" 0 > "$STUB/push"
  if [ "$action" = draft ]; then run --json; else run --submit approve; fi
  expect_exit 3
  [ ! -e "$STUB/posted.json" ] || fail "sent $action after a push during pagination"
done

start "an existing pending review is left alone"
write_review '[{"path": "src/keep.ts", "line": 3, "body": "one"}]'
printf '[{"state":"APPROVED"},{"state":"PENDING"}]\n' > "$STUB/reviews"
run
expect_exit 4
[ ! -e "$STUB/posted.json" ] || fail "posted over a pending review"

start "a footer sits at the bottom after moved comments and never duplicates"
printf '{"pr": 7, "head": "%s", "body": "Looks good.", "footer": "<sub>*Reviewed with A & B*</sub>", "comments": [{"path": "src/keep.ts", "line": 20, "body": "moved"}]}\n' "$head" > "$review"
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"].startswith("Looks good.") and p["body"].endswith("<sub>*Reviewed with A & B*</sub>") and p["body"].index("moved") < p["body"].index("Reviewed with A & B")' True

start "--footer overrides, moves after loose comments, and does not duplicate an existing trailing footer"
printf '{"pr": 7, "head": "%s", "body": "Looks good.\\n\\n<sub>*Via CLI*</sub>", "comments": [{"path": "src/keep.ts", "line": 20, "body": "moved"}]}\n' "$head" > "$review"
run --footer "<sub>*Via CLI*</sub>"
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"].count("<sub>*Via CLI*</sub>") == 1 and p["body"].endswith("<sub>*Via CLI*</sub>") and p["body"].index("moved") < p["body"].index("<sub>*Via CLI*</sub>")' True

start "a review with nothing in it is refused"
printf '{"pr": 7, "head": "%s", "body": " ", "footer": "<sub>*Only footer*</sub>", "comments": []}\n' "$head" > "$review"
run
expect_exit 2

start "a comment without a line is refused"
write_review '[{"path": "src/keep.ts", "body": "no line"}]'
run
expect_exit 2
expect_has "comments[0].line"

start "missing footer appends Via AI footer by default and uses model from JSON or --model"
write_review '[]'
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"]' $'Summary.\n\n<sub>*Via AI on behalf of alice*</sub>'

start "model in review.json fills the footer, and --model overrides it"
printf '{"pr": 7, "head": "%s", "model": "Claude Opus 5.5", "body": "Summary.", "comments": []}\n' "$head" > "$review"
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"]' $'Summary.\n\n<sub>*Via Claude Opus 5.5 on behalf of alice*</sub>'
run --model "Gemini 4 Neon"
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"]' $'Summary.\n\n<sub>*Via Gemini 4 Neon on behalf of alice*</sub>'

start "a body ending with a sub footer joins the Via line with <br>"
printf '{"pr": 7, "head": "%s", "model": "Claude Opus 5.5", "body": "Good to merge.\\n\\n<sub>Read independently by Claude Fable 5.2, confirmed against abc1234.</sub>", "comments": []}\n' "$head" > "$review"
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"]' $'Good to merge.\n\n<sub>Read independently by Claude Fable 5.2, confirmed against abc1234.</sub><br>\n<sub>*Via Claude Opus 5.5 on behalf of alice*</sub>'

start "an existing attribution footer in body is not duplicated"
printf '{"pr": 7, "head": "%s", "model": "Claude Opus 5.5", "body": "Good to merge.\\n\\n<sub>*Reviewed with Claude Fable 5.2 at abc1234 on behalf of alice*</sub>", "comments": []}\n' "$head" > "$review"
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"].count("on behalf of")' 1
expect_json "$STUB/posted.json" 'p["body"].endswith("<sub>*Reviewed with Claude Fable 5.2 at abc1234 on behalf of alice*</sub>")' True

start "loose comments sit above the trailing footer block"
printf '{"pr": 7, "head": "%s", "model": "Claude Opus 5.5", "body": "Summary.\\n\\n<sub>Read independently.</sub>", "comments": [{"path": "src/keep.ts", "line": 20, "body": "far"}]}\n' "$head" > "$review"
run
expect_exit 0
expect_json "$STUB/posted.json" 'p["body"].index("src/keep.ts:20") < p["body"].index("<sub>Read independently.</sub>")' True
expect_json "$STUB/posted.json" 'p["body"].endswith("<sub>*Via Claude Opus 5.5 on behalf of alice*</sub>")' True

if [ "$failures" -gt 0 ]; then
  echo "post-review.test: $failures failure(s) in $cases cases" >&2
  exit 1
fi
echo "post-review.test: $cases cases passed"
