#!/usr/bin/env bash
# A replayed change shows its own diff and nothing that came after it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

git init -q -b main "$root/clone"
cd "$root/clone"
printf 'one\ntwo\nthree\n' > kept.txt; echo gone > deleted.txt; printf 'a\nb\nc\nd\n' > old-name.txt
git add . && git commit -qm base && base=$(git rev-parse HEAD)
git switch -qc change
git rm -q deleted.txt && git mv old-name.txt new-name.txt && echo four >> kept.txt
git commit -qam change && head=$(git rev-parse HEAD)
echo fixed > kept.txt && git commit -qam 'fix the bug the reviewer should find'
git worktree add -q "$root/linked" main

for clone in "$root/clone" "$root/linked"; do
  replay="$root/replay-$(basename "$clone")"
  bash "$here/case.sh" "$clone" "$base" "$head" "$replay" > /dev/null
  cd "$replay"
  test "$(git rev-parse HEAD)" = "$head"
  test "$(git diff -M --name-status main change | cut -f1 | tr -d '0-9\n')" = DMR
  test -z "$(git remote)"
  test "$(git log --all --format=%s)" = $'change\nbase'
  test -z "$(git status --porcelain)"
done

cd "$root"
if bash "$here/case.sh" clone "$head" "$base" swapped 2> /dev/null; then echo "accepted a base after the head" >&2; exit 1; fi
if bash "$here/case.sh" clone "$base" "$head" replay-clone 2> /dev/null; then echo "wrote into an existing directory" >&2; exit 1; fi
echo "case.sh: ok"
