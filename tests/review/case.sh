#!/usr/bin/env bash
# Check out one historical change for a blind review. No remote and no ref shows
# what happened to it later. Objects are borrowed from the clone, so keep that.
#
# Usage: bash tests/review/case.sh <clone> <base commit> <head commit> <new directory>
set -euo pipefail
[ $# -eq 4 ] || { sed -n '2,5p' "$0" >&2; exit 2; }
objects=$(cd "$1" && cd "$(git rev-parse --git-common-dir)/objects" && pwd)
base=$(git -C "$1" rev-parse --verify "$2^{commit}")
head=$(git -C "$1" rev-parse --verify "$3^{commit}")
git -C "$1" merge-base --is-ancestor "$base" "$head" || { echo "The base is not an ancestor of the head." >&2; exit 1; }
[ ! -e "$4" ] || { echo "$4 already exists." >&2; exit 1; }
git init -q -b main "$4"
echo "$objects" > "$4/.git/objects/info/alternates"
git -C "$4" update-ref refs/heads/main "$base"
git -C "$4" update-ref refs/heads/change "$head"
git -C "$4" checkout -q change
git -C "$4" diff -M --shortstat main change
