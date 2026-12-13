#!/usr/bin/env bash
# Runs gather.sh against a scratch repository with a deleted test file, a renamed test file and a local base branch
# behind its remote, with a fake gh that answers from that repository.
# Usage: bash tests/summarize-pr/gather.test.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/../../.claude/skills/summarize-pr/scripts" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

fail() {
	echo "FAIL: $1" >&2
	exit 1
}

git init -q --bare "$scratch/origin.git"
git clone -q "$scratch/origin.git" "$scratch/repo" 2> /dev/null
cd "$scratch/repo"
git config user.email test@example.com
git config user.name Test
git checkout -q -b main
mkdir -p src
cat > src/old.test.ts <<'EOF'
import { it } from "bun:test"

it("keeps the old behavior", () => {})
EOF
cat > src/moved.test.ts <<'EOF'
import { it } from "bun:test"

it("survives a rename", () => {})
EOF
echo 'export const a = 1' > src/a.ts
git add -A
git commit -q -m base
git push -q origin main 2> /dev/null

# The remote's main moves on, and the local main stays behind it.
git checkout -q -b other
echo 'export const b = 2' > src/b.ts
git add -A
git commit -q -m "newer base"
git push -q origin other:main 2> /dev/null
git checkout -q main
git branch -q -D other
git fetch -q origin

git checkout -q -b feature origin/main
git rm -q src/old.test.ts
git mv src/moved.test.ts src/renamed.test.ts
echo 'export const a = 3' > src/a.ts
git add -A
git commit -q -m feature
head_sha=$(git rev-parse HEAD)
[ "$(git rev-list --count main..origin/main)" = 1 ] || fail "the local main is not behind origin/main"

fake="$scratch/fake"
mkdir -p "$fake/bin"
jq -n --arg head "$head_sha" --arg base "$(git rev-parse origin/main)" '{
	number: 7, title: "Change a", url: "https://github.com/acme/app/pull/7", state: "OPEN",
	author: { login: "me" }, baseRefName: "main", baseRefOid: $base, headRefName: "feature", headRefOid: $head,
	additions: 1, deletions: 4, changedFiles: 3,
	body: "> [!TIP]\n> Review [the summary of this PR](http://factory:4440/overview/abc)\n\nMakes a three. Builds on #3."
}' > "$fake/pr.json"
jq -n '{ files: [{ path: "src/a.ts", additions: 1, deletions: 1 }, { path: "src/old.test.ts", additions: 0, deletions: 3 }] }' \
	> "$fake/files.json"
jq -n '{ data: { repository: { pullRequest: { reviewThreads: { totalCount: 2, nodes: [
	{ path: "src/a.ts", line: 1, startLine: null, diffSide: "RIGHT", isResolved: false, isOutdated: false,
		comments: { nodes: [{ author: { __typename: "User", login: "alice", avatarUrl: null }, body: "Why 3?", url: "https://github.com/acme/app/pull/7#r1" }] } },
	{ path: "src/a.ts", line: 1, startLine: null, diffSide: "RIGHT", isResolved: false, isOutdated: false,
		comments: { nodes: [{ author: { __typename: "Bot", login: "reviewer", avatarUrl: null }, body: "Nit.", url: "https://github.com/acme/app/pull/7#r2" }] } }
] } } } } }' > "$fake/graphql.json"

cat > "$fake/bin/gh" <<EOF
#!/usr/bin/env bash
# Answers the gh calls gather.sh makes, from canned JSON and the scratch repository.
filter=""
args=("\$@")
for i in "\${!args[@]}"; do
	[ "\${args[\$i]}" = --jq ] && filter=\${args[\$((i + 1))]}
done
case "\$1 \$2" in
	"pr view")
		if [[ " \$* " == *" -R "* ]]; then out='{"state":"MERGED","url":"https://github.com/acme/app/pull/3","title":"Earlier"}'
		elif [[ " \$* " == *" files"* ]]; then out=\$(cat "$fake/files.json")
		else out=\$(cat "$fake/pr.json"); fi ;;
	"pr diff") git -C "$scratch/repo" diff -M origin/main...feature; exit ;;
	"api graphql") out=\$(cat "$fake/graphql.json") ;;
	"api user") out='{"login":"me"}' ;;
	*) echo "fake gh: unexpected call: \$*" >&2; exit 1 ;;
esac
if [ -n "\$filter" ]; then jq -r "\$filter" <<< "\$out"; else printf '%s\n' "\$out"; fi
EOF
chmod +x "$fake/bin/gh"

out="$scratch/out"
log=$(PATH="$fake/bin:$PATH" bash "$here/gather.sh" "$out" 7) || fail "gather.sh failed: $log"

[ "$(cat "$out/description.md")" = "Makes a three. Builds on #3." ] || fail "description.md kept the summary link: $(cat "$out/description.md")"
grep -q "Summary link in the description: yes" <<< "$log" || fail "the summary link was not seen: $log"
grep -q $'^src/old.test.ts\t3\tkeeps the old behavior$' "$out/removed-tests.txt" || fail "removed-tests.txt misses the deleted test: $(cat "$out/removed-tests.txt")"
! grep -q "survives a rename" "$out/removed-tests.txt" || fail "a renamed test counts as removed"
[ "$(jq -r '[.[] | select(.startedByHuman)] | length' "$out/threads.json")" = 1 ] || fail "the human thread was not told from the bot thread"
[ "$(jq -r '.[1].comments[0].author' "$out/threads.json")" = "reviewer[bot]" ] || fail "a bot author has no [bot] suffix"
grep -q "MERGED https://github.com/acme/app/pull/3" "$out/linked-prs.txt" || fail "the linked PR's state is missing"
[ ! -s "$out/preview-url.txt" ] || fail "preview-url.txt is not empty"
! grep -q "warning: the local HEAD" <<< "$log" || fail "warned about the HEAD although it is the PR head"
grep -q "src/a.ts" "$out/full.diff" || fail "full.diff is missing the changed file"

stack=$(cat <<'STACK'
**Stack (2 of 2, [stack #3](https://github.com/acme/app/stack/3)):**
1. #3 Earlier (base: `main`)
2. **#7 Change a** (this PR, base: `#3`)
STACK
)
jq --arg stack "$stack" '.body = $stack + "\n\n" + .body' "$fake/pr.json" > "$fake/stack.json"
mv "$fake/stack.json" "$fake/pr.json"
log=$(PATH="$fake/bin:$PATH" bash "$here/gather.sh" "$out" 7) || fail "gathering a stack failed"
grep -q "Summary link in the description: yes" <<< "$log" || fail "missed the summary below the stack"
[ "$(cat "$out/description.md")" = "$stack

Makes a three. Builds on #3." ] || fail "the stack or description changed while removing the summary"

# An edit retains the comment URL. The watcher must still refresh the page.
jq '.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0].body = "What changed?"' "$fake/graphql.json" > "$fake/edited.json"
mv "$fake/edited.json" "$fake/graphql.json"
log=$(PATH="$fake/bin:$PATH" python3 -I - "$here/watch.sh" "$out" <<'PY'
import subprocess, sys
subprocess.run(["bash", sys.argv[1], sys.argv[2], "0"], check=True, timeout=8)
PY
) || fail "watching an edited comment failed"
grep -q 'changed: review threads' <<< "$log" || fail "a human edit did not refresh the review threads"

# A fresh clone lacks the fork's head. Its local main is behind as well.
git push -q origin feature:refs/pull/7/head
git clone -q --no-local --branch main --single-branch "$scratch/origin.git" "$scratch/fresh"
cd "$scratch/fresh"
git branch -f old HEAD~1
git switch -q --detach old
git branch -f main old
if git cat-file -e "${head_sha}^{commit}" 2>/dev/null; then fail "fixture already has the PR head"; fi
PATH="$fake/bin:$PATH" bash "$here/gather.sh" "$out" 7 > "$scratch/clone.log" || fail "the PR head was not fetched"
git cat-file -e "${head_sha}^{commit}" || fail "head object missing"
[ "$(git rev-parse HEAD)" = "$(git rev-parse old)" ] || fail "the checkout moved"

# A missing pinned commit must not turn a stale ref into a successful verification.
jq '.baseRefOid = "0000000000000000000000000000000000000000"' "$fake/pr.json" > "$fake/missing.json"
mv "$fake/missing.json" "$fake/pr.json"
if PATH="$fake/bin:$PATH" bash "$here/gather.sh" "$out" 7 > "$scratch/missing.log" 2>&1; then
	fail "accepted a PR without its pinned base"
fi
grep -q 'cannot verify the pinned PR commits' "$scratch/missing.log" || fail "unexpected failure with a missing base"

echo "gather.test.sh: all passed"
