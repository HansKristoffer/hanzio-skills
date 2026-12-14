#!/usr/bin/env bash
# Run the skill's actual recipes. A contract change passes on its branch but
# breaks a consumer added on the remote base after the local clone.
set -euo pipefail

skill="$(cd "$(dirname "$0")/../../.claude/skills/review" && pwd)"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export TMPDIR="$root"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

# Select by first command so the host API and posting examples never run.
python3 -I - "$skill" "$root" <<'PY'
from pathlib import Path
import re, sys

skill, root = map(Path, sys.argv[1:])
for name, doc, command in [
    ("local", "SKILL.md", "git fetch "),
    ("pr", "references/github.md", "git fetch "),
    ("combined", "references/rollout.md", "if combined="),
]:
    blocks = re.findall(r"^```bash\n(.*?)^```", (skill / doc).read_text(), re.M | re.S)
    [recipe] = [block for block in blocks if block.startswith(command)]
    (root / name).write_text(recipe)
stack = (skill / "references/browser.md").read_text()
[checkout] = re.findall(r'`(git fetch origin "pull/\$TOP/head".*?)`', stack)
(root / "stack").write_text(checkout + "\n")
PY

git init -q -b main "$root/server"
cd "$root/server"
echo optional > field
echo gone > deleted
echo same > 'old name'
git add .
git commit -qm initial
git clone -q . "$root/reader"

git switch -qc feature
git rm -q deleted
git mv 'old name' 'new name'
echo required > field
git commit -qam change
export BASE=main PR=42
HEAD_OID=$(git rev-parse HEAD)
export HEAD_OID
git update-ref "refs/pull/$PR/head" "$HEAD_OID"

git switch -q main
echo 'grep -Fxq optional field' > consumer.sh
git add consumer.sh
git commit -qm consumer
tip=$(git rev-parse HEAD)
bash consumer.sh

cd "$root/reader"
# Fetching just a branch name here would leave origin/main stale.
git config remote.origin.fetch '+refs/heads/feature:refs/remotes/origin/feature'
git fetch -q origin "pull/$PR/head"
git checkout -q --detach "$HEAD_OID"
echo local > untracked
echo unrelated >> field

bash -eu "$root/local" > "$root/paths"
grep -Fxq $'D\tdeleted' "$root/paths"
grep -Fxq $'R100\told name\tnew name' "$root/paths"
grep -Fxq untracked "$root/paths"
test "$(git rev-parse origin/main)" = "$tip"
test "$(git rev-parse main)" != "$tip"

# Compare the reviewer and cleanup ranges, including the two different scopes
# of a local review. Only the working-tree range should see the unrelated edit.
FROM=$(git merge-base "refs/remotes/origin/$BASE" HEAD)
TO=$HEAD_OID
git diff -M "$FROM" > "$root/working"
git diff -M "$FROM" "$TO" > "$root/bounded"
git diff -M HEAD > "$root/edits"
git diff -M HEAD~1 HEAD > "$root/last"
git diff -M "$FROM" HEAD > "$root/committed"
git diff "$FROM" "$TO" > "$root/cleanup"
grep -Fxq '+unrelated' "$root/working"
grep -Fxq '+unrelated' "$root/edits"
cmp "$root/bounded" "$root/committed"
cmp "$root/last" "$root/committed"
cmp "$root/cleanup" "$root/committed"
git diff -M --name-status "$FROM" "$tip" | grep -Fxq $'A\tconsumer.sh'

# The stack parent needs a clean top even when the caller has local edits.
cat >> "$root/stack" <<'CHECK'
test "$(git -C "$top" rev-parse HEAD)" = "$TOP_HEAD"
test -f "$top/new name" && test ! -e "$top/deleted"
test ! -e "$top/untracked"
git worktree remove "$top"
CHECK
TOP=$PR TOP_HEAD=$HEAD_OID bash -eu "$root/stack"

# Exercise the PR fetch independently, then check the exact combined result.
git update-ref refs/remotes/origin/main "$(git rev-parse main)"
cat "$root/pr" "$root/combined" > "$root/review"
cat >> "$root/review" <<'CHECK'
test "$(git -C "$tree" rev-parse HEAD)" = "$HEAD_OID"
REVIEWED=$BASE_SHA
git -C "$tree" merge-base --is-ancestor "$REVIEWED" "$HEAD_OID"
git -C "$tree" diff "$REVIEWED" "$HEAD_OID" > "$TMPDIR/incremental"
git -C "$tree" diff -M "$BASE_SHA" "$HEAD_OID" > "$TMPDIR/full"
cmp "$TMPDIR/incremental" "$TMPDIR/full"
test "$BASE_SHA" = "$(git rev-parse main)"
test "$BASE_TIP" = "$(git rev-parse origin/main)"
test ! -e "$tree/consumer.sh"
test ! -e "$tree/untracked"
test -f "$scratch/consumer.sh"
test -f "$scratch/new name"
test ! -e "$scratch/deleted"
test "$(cat "$scratch/field")" = required
if (cd "$scratch" && bash consumer.sh); then
  echo "Expected the new consumer to fail on the merged contract" >&2
  exit 1
fi
git worktree remove "$tree"
CHECK
bash -euo pipefail "$root/review"
test "$(git rev-parse origin/main)" = "$tip"
test "$(cat untracked)" = local
grep -Fxq unrelated field
git diff --cached --exit-code
echo "review ranges passed"
