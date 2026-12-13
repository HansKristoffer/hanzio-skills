#!/usr/bin/env bash
# Tests github-item.sh against a stub `gh` that serves fixture JSON and a stub
# `curl` that writes the link it was given into the file.
#
# Usage:
#   bash tests/factory/github-item.test.sh
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.claude/skills/factory/scripts" && pwd)/github-item.sh"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

mkdir -p "$scratch/bin" "$scratch/fixtures"
export FIXTURES="$scratch/fixtures"
export PATH="$scratch/bin:$PATH"

cat > "$scratch/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >> "$FIXTURES/calls"
[ ! -e "$FIXTURES/down" ] || { echo "HTTP 502" >&2; exit 1; }
case "$1 $2" in
  "auth token") echo tok_123 ;;
  "issue view" | "pr view")
    if [ -e "$FIXTURES/old" ] && [[ $* == *parent* ]]; then echo 'Unknown JSON field: "parent"' >&2; exit 1; fi
    cat "$FIXTURES/item.json" ;;
  api\ *)
    for arg in "$@"; do case "$arg" in repos/*) path=$arg ;; esac; done
    case "$path" in
      */issues/*/comments*) file=comments.json ;;
      */pulls/*/reviews*) file=reviews.json ;;
      */pulls/*/comments*) file=review-comments.json ;;
      *) file=issue.json ;;
    esac
    jq -r "${!#}" "$FIXTURES/$file" ;;
  *) echo "stub gh: unexpected $*" >&2; exit 1 ;;
esac
EOF

# The config on stdin carries the token: the log notes whether it came.
cat > "$scratch/bin/curl" <<'EOF'
#!/usr/bin/env bash
config=$(cat)
token=none
[[ $config != *"Bearer tok_123"* ]] || token=bearer
link=${!#}
echo "curl $token $link" >> "$FIXTURES/calls"
out=""
while [ $# -gt 1 ]; do
  [ "$1" != -o ] || out=$2
  shift
done
case "$link" in *broken*) echo "curl: (22) The requested URL returned error: 404" >&2; printf 'text/html'; exit 22 ;; esac
echo "$link" > "$out"
case "$link" in *weird*) printf 'text/../../a b' ;; *) printf 'image/png; charset=binary' ;; esac
EOF
chmod +x "$scratch/bin/gh" "$scratch/bin/curl"

failures=0
check() {
  if [ "$2" = "$3" ]; then
    echo "ok: $1"
  else
    printf 'FAIL: %s\n  expected: %s\n  got:      %s\n' "$1" "$3" "$2" >&2
    failures=1
  fi
}
tab=$'\t'

echo '{"title": "Export fails", "body": "See the screenshot", "comments": []}' > "$FIXTURES/item.json"
cat > "$FIXTURES/issue.json" <<'JSON'
{"body_html": "<p>See <img src=\"https://private-user-images.githubusercontent.com/1/shot.png?jwt=a&amp;x=1\" alt=\"x\"> and again <img alt=\"y\" src=\"https://private-user-images.githubusercontent.com/1/shot.png?jwt=b\"> <img data-canonical-src=\"https://tracker.example/pixel.gif\" src=\"https://camo.githubusercontent.com/def456\"> <img src=\"https://tracker.example/pixel.gif\"> <a href=\"https://github.com/user-attachments/files/7/export.log\">export.log</a> <a href=\"https://github.com/acme/api/issues/9\">#9</a> <a href=\"https://github.com/user-attachments/files/../../victim/private/raw/main/.env\">debug.log</a> <a href=\"https://github.com/user-attachments/files/%2E%2E/x\">x</a> <img src=\"https://camo.githubusercontent.com/weird\"> <img src=\"https://private-user-images.githubusercontent.com/1/a.p%3Bng#x\"></p>"}
JSON
cat > "$FIXTURES/comments.json" <<'JSON'
[
  {"user": {"login": "kim"}, "created_at": "2026-11-21T08:00:00Z", "body_html": "<p><img src=\"https://camo.githubusercontent.com/abc123\"></p>"},
  {"user": null, "created_at": "2026-11-22T09:00:00Z", "body_html": "<video src=\"https://github.com/user-attachments/assets/broken-1\"></video>"},
  {"user": {"login": "sam"}, "created_at": "2026-11-23T09:00:00Z", "body_html": null}
]
JSON

out="$scratch/item"
bash "$script" 'https://github.com/acme/api/issues/42#issuecomment-9' "$out" > "$scratch/stdout"
check "each file is listed with where it is; duplicates, outside hosts, other links and climbing paths are not fetched" "$(cat "$scratch/stdout")" \
  "$out/files/01.png${tab}the body${tab}https://private-user-images.githubusercontent.com/1/shot.png
$out/files/02.png${tab}the body${tab}https://camo.githubusercontent.com/def456
skipped: not a GitHub attachment or image${tab}the body${tab}https://tracker.example/pixel.gif
$out/files/03.bin${tab}the body${tab}https://camo.githubusercontent.com/weird
$out/files/04.png${tab}the body${tab}https://private-user-images.githubusercontent.com/1/a.p%3Bng
$out/files/05.log${tab}the body${tab}https://github.com/user-attachments/files/7/export.log
skipped: a dot segment or an encoded dot or slash${tab}the body${tab}https://github.com/user-attachments/files/../../victim/private/raw/main/.env
skipped: a dot segment or an encoded dot or slash${tab}the body${tab}https://github.com/user-attachments/files/%2E%2E/x
$out/files/06.png${tab}a comment by kim on 2026-11-21${tab}https://camo.githubusercontent.com/abc123
failed: curl: (22) The requested URL returned error: 404${tab}a comment by ghost on 2026-11-22${tab}https://github.com/user-attachments/assets/broken-1"
check "files.tsv keeps the same lines" "$(cat "$out/files.tsv")" "$(cat "$scratch/stdout")"
check "the signed link is fetched with its query, its &amp; undone" "$(cat "$out/files/01.png")" \
  "https://private-user-images.githubusercontent.com/1/shot.png?jwt=a&x=1"
check "item.json holds the item's text" "$(jq -r .title "$out/item.json")" "Export fails"
check "the issue is read at its clean URL" "$(grep -c 'issue view https://github.com/acme/api/issues/42 ' "$FIXTURES/calls")" "1"
check "nothing is left half-written" "$(find "$out" -name '*.part*' | wc -l | tr -d ' ')" "0"
check "the token goes only to github.com's attachment paths" \
  "$(grep '^curl bearer' "$FIXTURES/calls" | cut -d' ' -f3 | tr '\n' ' ')" \
  "https://github.com/user-attachments/files/7/export.log https://github.com/user-attachments/assets/broken-1 "
check "the token is never on a command line" "$(grep -v '^curl' "$FIXTURES/calls" | grep -c tok_123 || true)" "0"
check "the linked items are asked for" "$(grep -c 'issue view .*parent,subIssues,blockedBy,blocking,closedByPullRequestsReferences' "$FIXTURES/calls")" "1"

# A comment that came later: a second run fetches only what is new, and retries what failed.
cat > "$FIXTURES/comments.json" <<'JSON'
[
  {"user": {"login": "kim"}, "created_at": "2026-11-21T08:00:00Z", "body_html": "<p><img src=\"https://camo.githubusercontent.com/abc123\"></p>"},
  {"user": {"login": "lee"}, "created_at": "2026-11-24T09:00:00Z", "body_html": "<p><img src=\"https://private-user-images.githubusercontent.com/1/mockup.png?jwt=c\"></p>"}
]
JSON
rm -f "$FIXTURES/calls"
bash "$script" https://github.com/acme/api/issues/42 "$out" | grep -v '^skipped' > "$scratch/stdout"
check "a second run fetches only the new file, numbered after the saved ones" "$(cat "$scratch/stdout")" \
  "$out/files/07.png${tab}a comment by lee on 2026-11-24${tab}https://private-user-images.githubusercontent.com/1/mockup.png"
check "the files saved before keep their names" "$(cat "$out/files/06.png")" "https://camo.githubusercontent.com/abc123"
check "files.tsv lists all seven saved files" "$(grep -vc '^skipped' "$out/files.tsv")" "7"
check "the second run downloads one file" "$(grep -c '^curl' "$FIXTURES/calls")" "1"

# A PR: its reviews and review comments are read too.
echo '[{"user": {"login": "ana"}, "state": "CHANGES_REQUESTED", "body_html": "<img src=\"https://camo.githubusercontent.com/r1\">"}]' > "$FIXTURES/reviews.json"
echo '[{"user": {"login": "ana"}, "path": "src/a.ts", "body_html": "<img src=\"https://camo.githubusercontent.com/c1\">"}]' > "$FIXTURES/review-comments.json"
echo '{"body_html": ""}' > "$FIXTURES/issue.json"
echo '[]' > "$FIXTURES/comments.json"
bash "$script" https://github.com/acme/api/pull/7 "$scratch/pr" > "$scratch/stdout"
check "a PR's review and review comment images are fetched" "$(cut -f2 "$scratch/stdout" | tr '\n' '|')" \
  "a review by ana (changes_requested)|a review comment by ana on src/a.ts|"
check "a PR is read with gh pr view" "$(grep -c 'pr view https://github.com/acme/api/pull/7 --json .*reviews' "$FIXTURES/calls")" "1"

# More than 40 files: the rest are said, not fetched.
jq -n '{body_html: ([range(45) | "<img src=\"https://camo.githubusercontent.com/m\(.)\">"] | join(""))}' > "$FIXTURES/issue.json"
bash "$script" https://github.com/acme/api/issues/43 "$scratch/many" > "$scratch/stdout"
check "at most 40 files in one run" "$(grep -c "^$scratch/many/files/" "$scratch/stdout")/$(grep -c '^skipped: more than 40' "$scratch/stdout")" "40/5"

rm -f "$FIXTURES/calls"
touch "$FIXTURES/old"
bash "$script" https://github.com/acme/api/issues/42 "$scratch/old" > /dev/null
check "an older gh without the linked fields still reads the issue" "$(jq -r .title "$scratch/old/item.json")" "Export fails"
rm "$FIXTURES/old"

set +e
bash "$script" https://github.com/acme/api/discussions/42 "$scratch/x" 2> /dev/null
check "a URL that is no issue or PR is refused" "$?" "2"
bash "$script" https://github.com/acme/api/issues/42 2> /dev/null
check "a missing folder is a usage error" "$?" "2"
touch "$FIXTURES/down"
bash "$script" https://github.com/acme/api/issues/42 "$scratch/down" 2> /dev/null
check "gh failing to read the item exits 1" "$?" "1"
check "and leaves no item.json" "$(find "$scratch/down" -name 'item.json*' | wc -l | tr -d ' ')" "0"
set -e

if [ "$failures" -ne 0 ]; then
  echo "github-item.test: failed" >&2
  exit 1
fi
echo "github-item.test: all passed"
