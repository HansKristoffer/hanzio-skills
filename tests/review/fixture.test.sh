#!/usr/bin/env bash
# Verify the hidden answer key through the same public handlers the reviewer sees.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
for variant in change control; do
  checkout=$(TMPDIR="$root" bash "$here/fixture.sh" "$variant")
  (
    cd "$checkout"
    test "$(git diff --name-only main HEAD)" = $'nightly.spec.ts\nnightly.ts'
    bun test
    VARIANT="$variant" bun - <<'TS'
import assert from 'node:assert/strict'
import { Directory, Outbox, manual } from './service'
import { nightly } from './nightly'

const day = '2026-12-01'
const active = { id: 'west', subscribed: true, usage: { [day]: 9 } }
const quiet = { id: 'east', subscribed: true, usage: {} }
const paused = { ...active, id: 'north', subscribed: false }
const directory = new Directory([active, quiet, paused])
const buggy = process.env.VARIANT === 'change'
for (const lost of [0, 1, 2]) {
  const outbox = new Outbox(lost)
  const run = nightly(directory, outbox, day)
  if (lost === 2) {
    await assert.rejects(run, /No acknowledgement/)
    await nightly(directory, outbox, day)
  } else {
    await run
  }
  const deliveries = () => [...outbox.delivered.values()].map(({ workspace, units }) => [workspace, units])
  const expected = [['west', 9]]
  if (!buggy) expected.push(['east', 0])
  if (buggy && lost) expected.push(['west', 9])
  assert.deepEqual(deliveries(), expected)
  await Promise.all([manual(outbox, active, day), nightly(directory, outbox, day)])
  assert.deepEqual(deliveries(), expected)
}
TS
    test -z "$(git status --porcelain)"
  )
done

# History is optional in shallow checkouts. Exercise the exact historical code
# when available, without executing the CLI or contacting GitHub.
if git -C "$here" cat-file -e 'b5828b17c441e669b9ecb7d695391c0cf6224802^{commit}' 2>/dev/null; then
  checkout=$(TMPDIR="$root" bash "$here/fixture.sh" history)
  cd "$checkout"
  bash post-review.test.sh
  python3 -I - <<'PY'
import runpy

place = runpy.run_path("post-review.py")["place"]
patch = "@@ -1 +1 @@\n-a\n+b\n@@ -30 +30 @@\n-c\n+d"
comment = dict(path="file", side="RIGHT", startLine=1, line=30, body="```suggestion\nnew\n```")
inline, loose, notes = place([comment], {"file": patch})
assert len(inline) == 1 and not loose and notes
assert inline[0]["body"] == comment["body"] and inline[0]["line"] == 30
assert "start_line" not in inline[0]
PY
else
  echo 'Skipping the historical review fixture in a checkout without its source commit.'
fi
