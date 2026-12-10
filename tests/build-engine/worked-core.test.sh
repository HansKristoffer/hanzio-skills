#!/usr/bin/env bash
# Extracts the worked-core TypeScript snippet and Biome JSON snippet from
# .claude/skills/build-engine/references/types.md and verifies that:
# 1. The Biome JSON snippet parses cleanly.
# 2. The worked-core snippet typechecks under strict TS + EOPT + noUncheckedIndexedAccess
#    against zod 4 (including its @ts-expect-error assertions), and runs under Bun.
#
# Usage:
#   bash tests/build-engine/worked-core.test.sh
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
types_md="$repo_root/.claude/skills/build-engine/references/types.md"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 -I - "$types_md" "$scratch" <<'PY'
import json
import pathlib
import re
import sys

types_md = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
out_dir = pathlib.Path(sys.argv[2])

def extract_first_fence(markdown: str, heading: str, lang: str) -> str:
    pattern = rf"^## {re.escape(heading)}\s*$.*?^```{re.escape(lang)}\n(.*?)^```"
    match = re.search(pattern, markdown, flags=re.MULTILINE | re.DOTALL)
    if not match:
        raise SystemExit(f"FAIL: missing ```{lang} block under ## {heading}")
    return match.group(1)

worked_ts = extract_first_fence(types_md, "The core, worked", "ts")
if "ok: true; data:" not in worked_ts:
    raise SystemExit("FAIL: worked core Result shape must use hanzio's { ok: true; data; error: null }")
if "@ts-expect-error" not in worked_ts:
    raise SystemExit("FAIL: worked core must include @ts-expect-error type tests")
(out_dir / "worked-core.ts").write_text(worked_ts, encoding="utf-8")

biome_json = extract_first_fence(types_md, "Strict program", "json")
parsed = json.loads(biome_json)
if not isinstance(parsed, dict) or "overrides" not in parsed:
    raise SystemExit("FAIL: Strict program Biome snippet must define overrides")
PY

echo "ok: extracted worked-core.ts and validated Biome JSON snippet"

cat > "$scratch/package.json" <<'JSON'
{
  "name": "build-engine-worked-core-check",
  "private": true,
  "type": "module"
}
JSON

cat > "$scratch/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitReturns": true,
    "noImplicitOverride": true,
    "noPropertyAccessFromIndexSignature": true,
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["worked-core.ts", "hanzio-compat.ts"]
}
JSON

cat > "$scratch/hanzio-compat.ts" <<'TS'
import {
  err,
  hasKey,
  ok,
  type Result as HanzioResult,
  stableStringify,
  typedEntries,
  typedKeysNonEmpty,
  typedSwitch,
} from 'hanzio'
import { createApiClient } from 'hanzio/api-wrapper'
import { createApiProbe } from 'hanzio/api-wrapper/dev'
import { createIdHelpers, type Id, parseJson, zJsonObject, zJsonValue } from 'hanzio/zod'
import type { Result as CoreResult } from './worked-core.ts'

type AssertMutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
type _ResultMatchesHanzio = AssertMutual<CoreResult<number, string>, HanzioResult<number, string>>

export const _used = {
  err,
  hasKey,
  ok,
  stableStringify,
  typedEntries,
  typedKeysNonEmpty,
  typedSwitch,
  createApiClient,
  createApiProbe,
  createIdHelpers,
  parseJson,
  zJsonObject,
  zJsonValue,
}
export type _Used = { id: Id<'Invoice'>; match: _ResultMatchesHanzio }
TS

(
  cd "$scratch"
  bun add --silent --no-save zod@^4.3.6 typescript@^5.9.0 hanzio@^6.1.0
  ./node_modules/.bin/tsc -p tsconfig.json
  bun -e "
    import { applyChange } from './worked-core.ts'
    const res = applyChange({ kind: 'integer', operation: 'add', params: { amount: 5 } }, 10)
    if (!res.ok || res.data.kind !== 'integer' || res.data.value !== 15 || res.error !== null) {
      throw new Error('Unexpected applyChange result: ' + JSON.stringify(res))
    }
    const bad = applyChange({ kind: 'integer', operation: 'add', params: { amount: -20 } }, 10)
    if (bad.ok || bad.data !== null || bad.error.code !== 'result.invalid') {
      throw new Error('Expected result.invalid error: ' + JSON.stringify(bad))
    }
  "
)

echo "ok: worked-core.ts compiled under strict TS + EOPT against zod 4 and hanzio 6.1 and passed runtime assertions"
