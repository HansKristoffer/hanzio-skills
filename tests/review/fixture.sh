#!/usr/bin/env bash
# Prepare an isolated checkout. The reviewer gets only the printed path.
set -euo pipefail
case "${1:-}" in
  change|control|history) ;;
  *) echo "Usage: bash tests/review/fixture.sh change|control|history" >&2; exit 2 ;;
esac
files="$(cd "$(dirname "$0")/fixtures/statements" && pwd)"
source_commit=b5828b17c441e669b9ecb7d695391c0cf6224802
if [ "$1" = history ]; then
  git -C "$files" cat-file -e "$source_commit^{commit}" || {
    echo "The history exercise needs the original review helper commit in the local clone." >&2
    exit 1
  }
fi
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
root=$(mktemp -d)
cd "$root"
git init -q -b main
if [ "$1" = history ]; then
  cat > AGENTS.md <<'EOF'
Review only. Use the offline suite with `bash post-review.test.sh`. It stubs GitHub. All network access and real GitHub calls are out of scope.
EOF
  cat > request.md <<'EOF'
1. Save a single private pending review by default. Allow public submission only by explicit option. Respect head changes and existing drafts.
2. Support inline comments and one-click suggestions that replace the selected lines. Preserve ordinary feedback in the summary when GitHub cannot anchor it.
EOF
  git add .
  git commit -qm 'Describe the review workflow'
  git switch -qc review
  for file in post-review.py post-review.test.sh; do
    git -C "$files" show "$source_commit:.claude/skills/review-pr/scripts/$file" > "$file"
  done
  git add .
  git commit -qm 'Save a pull request review'
  pwd
  exit
fi
cp "$files"/{AGENTS.md,request.md,service.ts} .
git add .
git commit -qm 'Support manual statements'
git switch -qc nightly
cp "$files"/nightly.spec.ts .
if [ "$1" = control ]; then
  sed -e 's/const units = workspace.usage\[day\]$/const units = workspace.usage[day] ?? 0/' \
    -e '/if (units === undefined) continue/d' -e '/:retry/s/send([^,]*/send(key/' "$files/nightly.ts" > nightly.ts
else
  cp "$files/nightly.ts" .
fi
git add .
git commit -qm 'Schedule daily statements'
pwd
