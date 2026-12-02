#!/usr/bin/env bash
# Read a GitHub issue or PR in full into a folder, for the factory's research stage.
#
# Usage: github-item.sh <issue or PR URL> <folder>
#
# Writes <folder>/item.json: the text, state, labels, people and comments, and
# the items it links (an issue's parent, sub-issues, blocked by, blocking and
# the PRs that close it; a PR's reviews and the issues it closes). Downloads
# every image, video and attached file in its body, comments, reviews and
# review comments into <folder>/files/ right away, since the links GitHub gives
# for them expire after five minutes.
#
# Only GitHub's attachment and image hosts are fetched, and the GitHub token
# goes only to github.com's attachment paths: the links come from text anyone
# can write. At most 40 files are fetched in one run.
#
# Run it again on the same folder to pick up what came later: files already
# saved keep their names and are not fetched again.
#
# Output, one line per file this run handled, tab-separated; <folder>/files.tsv
# keeps every saved file, and this run's failed and skipped ones:
#   <path, or "failed: <why>" or "skipped: <why>">  <where it is>  <link without its query>
#
# Exit codes:
#   0  read; each file that could not be fetched has its line saying why
#   1  gh could not read the item
#   2  usage
#   3  the item's text was read, but not the list of its images and files
set -uo pipefail

MAX_FILES=40
usage='usage: github-item.sh <issue or PR URL> <folder>'
if [ $# -ne 2 ] || [ -z "$1" ] || [ -z "$2" ]; then
  echo "$usage" >&2
  exit 2
fi
dir=$2
if [[ ! $1 =~ ^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/(issues|pull)/([0-9]+)([/?#].*)?$ ]]; then
  echo "github-item: $1 is not a GitHub issue or PR URL" >&2
  exit 2
fi
repo="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
kind=${BASH_REMATCH[3]}
number=${BASH_REMATCH[4]}
url="https://github.com/$repo/$kind/$number"
mkdir -p "$dir/files" || exit 1

# The item's text, written whole or not at all.
read_item() {
  if [ "$kind" = pull ]; then
    gh pr view "$url" --json title,body,state,author,labels,assignees,comments,reviews,closingIssuesReferences
  else
    # An older gh lacks the linked fields: read the rest without them.
    gh issue view "$url" --json title,body,state,stateReason,author,labels,assignees,milestone,createdAt,comments,parent,subIssues,blockedBy,blocking,closedByPullRequestsReferences 2> /dev/null ||
      gh issue view "$url" --json title,body,state,stateReason,author,labels,assignees,milestone,createdAt,comments
  fi
}
if ! err=$(read_item 2>&1 > "$dir/item.json.part"); then
  rm -f "$dir/item.json.part"
  echo "github-item: gh could not read $url: $err" >&2
  exit 1
fi
mv "$dir/item.json.part" "$dir/item.json"

# The HTML holds each image's signed link; the markdown holds a link that needs a browser's session.
# `\s` before the attribute keeps `data-canonical-src`, the image's outside address, out.
# shellcheck disable=SC2016 # $where is jq's, not the shell's.
media='def who: (.user.login // "ghost");
def links: (.body_html // "")
  | [scan("<(?:img|video|source)\\s(?:[^>]*\\s)?src=\"([^\"]+)\""),
     scan("<a\\s(?:[^>]*\\s)?href=\"(https://github\\.com/(?:user-attachments/(?:files|assets)/|[^\"/]+/[^\"/]+/(?:files|assets)/)[^\"]+)\"")]
  | .[][0] | gsub("&amp;"; "&");
def row($where): links | "\($where)\t\(.)";'
html=(-H 'Accept: application/vnd.github.html+json')
list_links() {
  gh api "${html[@]}" "repos/$repo/issues/$number" --jq "$media row(\"the body\")" &&
    gh api --paginate "${html[@]}" "repos/$repo/issues/$number/comments?per_page=100" \
      --jq "$media .[] | row(\"a comment by \(who) on \(.created_at[:10])\")" || return 1
  [ "$kind" = pull ] || return 0
  gh api --paginate "${html[@]}" "repos/$repo/pulls/$number/reviews?per_page=100" \
    --jq "$media .[] | row(\"a review by \(who) (\(.state | ascii_downcase))\")" &&
    gh api --paginate "${html[@]}" "repos/$repo/pulls/$number/comments?per_page=100" \
      --jq "$media .[] | row(\"a review comment by \(who) on \(.path)\")"
}
if ! links=$(list_links); then
  echo "github-item: read $dir/item.json, but gh could not list the item's images and files" >&2
  exit 3
fi

# Where the token may go, and what may be fetched at all. Dot segments and encoded dots or slashes are refused
# before this, so a path cannot climb out of the attachment paths.
SIGNED_IN_PATH='^https://github\.com/(user-attachments/(assets|files)/[A-Za-z0-9_.~+%-]+(/[A-Za-z0-9_.~+%-]+)?|[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(assets|files)/[0-9]+/[A-Za-z0-9_.~+%-]+)$'
OPEN_HOST='^https://(private-user-images|user-images|camo|raw)\.githubusercontent\.com/[A-Za-z0-9_./~+%-]+$'

# A run after the first keeps what is saved, and tries again what failed or was skipped.
saved=$(awk -F'\t' '$1 !~ /^(failed|skipped):/' "$dir/files.tsv" 2> /dev/null || true)
last=$(find "$dir/files" -type f -name '[0-9]*.*' ! -name '*.part' 2> /dev/null | sed 's|.*/||; s|\..*||' | sort -n | tail -1)
n=$((10#${last:-0}))
fetched=0
token=""
new="$dir/files.tsv.new"
printf '%s\n' "$saved" | sed '/^$/d' > "$new"

say() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" | tee -a "$new"; }

while IFS=$'\t' read -r where link; do
  [ -n "$link" ] || continue
  shown=${link%%[?#]*}
  lower=$(printf '%s' "$link" | tr '[:upper:]' '[:lower:]')
  if [[ $lower == *..* || $lower == *%2e* || $lower == *%2f* || $lower == *%5c* || $link == *\\* ]]; then
    say "skipped: a dot segment or an encoded dot or slash" "$where" "$shown"
    continue
  fi
  auth=false
  if [[ $shown =~ $SIGNED_IN_PATH ]]; then
    auth=true
  elif [[ ! $shown =~ $OPEN_HOST ]]; then
    say "skipped: not a GitHub attachment or image" "$where" "$shown"
    continue
  fi
  if [ "$fetched" -ge "$MAX_FILES" ]; then
    say "skipped: more than $MAX_FILES files in one run" "$where" "$shown"
    continue
  fi
  fetched=$((fetched + 1))
  n=$((n + 1))
  part="$dir/files/$(printf '%02d' "$n").part"
  config=""
  if $auth; then
    [ -n "$token" ] || token=$(gh auth token --hostname github.com 2> /dev/null || true)
    # On stdin, so the token stays out of the process list; curl drops it when a redirect leaves github.com.
    [ -z "$token" ] || config="header = \"Authorization: Bearer $token\""
  fi
  if ! type=$(printf '%s\n' "$config" | curl -K - -fsSL -g --path-as-is --proto '=https' --proto-redir '=https' --max-redirs 5 \
    --max-time 120 --max-filesize 104857600 -o "$part" -w '%{content_type}' "$link" 2> "$part.err"); then
    why=$(head -n 1 "$part.err")
    rm -f "$part" "$part.err"
    say "failed: ${why:-curl failed}" "$where" "$shown"
    continue
  fi
  rm -f "$part.err"
  base=${shown##*/}
  ext=""
  [[ $base != *.* ]] || ext=${base##*.}
  if [[ ! $ext =~ ^[A-Za-z0-9]{1,8}$ ]]; then
    ext=${type%%;*}
    ext=${ext##*/}
    ext=${ext%%+*}
    [ "$ext" != jpeg ] || ext=jpg
  fi
  [[ $ext =~ ^[A-Za-z0-9]{1,8}$ ]] || ext=bin
  file="${part%.part}.$ext"
  if ! mv "$part" "$file"; then
    rm -f "$part"
    say "failed: could not save $file" "$where" "$shown"
    continue
  fi
  say "$file" "$where" "$shown"
done < <(
  # The same file can appear twice, each time with a fresh signature: keep the first, and skip what is saved.
  {
    printf '%s\n' "$saved" | awk -F'\t' 'NF >= 3 { print "saved\t" $3 }'
    printf '%s\n' "$links"
  } | awk -F'\t' '{ key = $2; sub(/[?#].*/, "", key) } !seen[key]++ && $1 != "saved"'
)

mv "$new" "$dir/files.tsv"
