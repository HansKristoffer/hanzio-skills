#!/usr/bin/env bash
# Check the actual starter files and the examples that extend them.
# To test an unreleased hanzio build, set HANZIO_TARBALL to its packed .tgz.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
skill="$root/.claude/skills/build-engine"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

package='hanzio@^6.1.0'
if [[ -n ${HANZIO_TARBALL:-} ]]; then
  package="$(realpath "$HANZIO_TARBALL")"
fi

cd "$scratch"
echo '{"name":"build-engine-check","private":true,"type":"module"}' > package.json
bun add --no-save --silent zod@^4.3.6 typescript@^5.9.0 @types/bun@1 @biomejs/biome@2.4.6 "$package"
cat > tsconfig.json <<'JSON'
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
  "include": ["*.ts"]
}
JSON

cp "$skill"/assets/{standalone,workflow,sync}.ts .
cat > domain.test.ts <<'TS'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { actions, actionOutputs, defineAction } from './workflow'
import { catalogSources, type CatalogSource } from './sync'

test('the executor supplies time and validates each action result', () => {
  const { delay, route } = actions
  const wait = delay.execute(delay.settings.parse({}), 0)
  expect(actionOutputs[delay.kind].parse(wait).resumeAt).toBe('1970-01-01T00:01:00.000Z')
  const branch = route.execute(route.settings.parse({ priority: true }))
  expect(actionOutputs[route.kind].parse(branch).matchedCaseId).toBe('fast')
  expect(actionOutputs[delay.kind].safeParse(branch).success).toBe(false)
  expect(delay.settings.safeParse({ durationMs: -1 }).success).toBe(false)
})

const feeds = catalogSources(
  async function* () { yield { rows: [{ id: 'a', name: 'Tea' }] } },
  async function* (after = 0) { yield { rows: [], nextCursor: after + 1 } },
)
test('only the incremental source consumes and produces a cursor', async () => {
  const after = feeds.updates.cursor.parse(5)
  expect(await Array.fromAsync(feeds.updates.fetch(after))).toEqual([{ rows: [], nextCursor: 6 }])
  expect(await Array.fromAsync(feeds.full.fetch())).toEqual([{ rows: [{ id: 'a', name: 'Tea' }] }])
  expect(feeds.updates.cursor.safeParse(-1).success).toBe(false)
})

function checkContracts(kind: keyof typeof actionOutputs) {
  const settings = z.string()
  defineAction({ kind: 'wait', settings, execute: resumeAt => ({ resumeAt }) })
  defineAction({ kind: 'branch', settings, execute: matchedCaseId => ({ matchedCaseId }) })
  // @ts-expect-error a wait must produce a resume time
  defineAction({ kind: 'wait', settings, execute: matchedCaseId => ({ matchedCaseId }) })
  // @ts-expect-error a branch must produce a matched case
  defineAction({ kind: 'branch', settings, execute: resumeAt => ({ resumeAt }) })
  // @ts-expect-error a union kind could attach this branch callback to a wait
  defineAction({ kind, settings, execute: () => ({ matchedCaseId: 'fast' }) })
  const full: CatalogSource = feeds.full
  const updates: CatalogSource = feeds.updates
  // @ts-expect-error absence in a change feed cannot establish deletion
  const unsafe: CatalogSource = { ...feeds.updates, deletion: 'delete-missing' }
  // @ts-expect-error snapshots have no cursor
  const mixed: CatalogSource = { ...feeds.full, cursor: z.int() }
  // @ts-expect-error incremental sources need a cursor schema
  const missing: CatalogSource = { mode: 'incremental', fetch: feeds.updates.fetch }
  // @ts-expect-error snapshot pages cannot include a cursor
  const wrongPage: CatalogSource = { ...feeds.full, fetch: () => feeds.updates.fetch(0) }
  // @ts-expect-error the public factory must enforce the same page constraint
  catalogSources(() => feeds.updates.fetch(0), feeds.updates.fetch)
}
TS

cat > acceptance.ts <<'TS'
import { expect, test } from 'bun:test'
import type * as standalone from './standalone'

export function suite(name: string, editor: Pick<typeof standalone, 'run' | 'runUnknown'>) {
  test(name, () => {
    const input = { current: 10, operation: 'add', params: { amount: 5 } } as const
    expect(editor.run({ kind: 'stock', input }).data).toEqual({ kind: 'stock', output: 15 })
    expect(editor.runUnknown({ kind: 'title', input: { current: 'Tea', suffix: '!' } }).data)
      .toEqual({ kind: 'title', output: 'Tea!' })
    expect(editor.runUnknown({ kind: 'stock', input: { ...input, params: { amount: -20 } } }).error?.code)
      .toBe('output.invalid')
    for (const raw of [
      null, { kind: 'toString', input }, { kind: 'stock', input, unexpected: 1 },
      { kind: 'stock', input: { ...input, current: -1 } },
      { kind: 'stock', input: { ...input, operation: 'set' } },
      { kind: 'stock', input: { ...input, params: { amount: 1, to: 2 } } },
    ]) {
      expect(editor.runUnknown(raw).error?.code).toBe('input.invalid')
    }
  })
}
TS

cat > standalone.test.ts <<'TS'
import { expect, test } from 'bun:test'
import { typedSwitch, type Result } from 'hanzio'
import { parseJson, zJsonValue } from 'hanzio/zod'
import * as standalone from './standalone'
import { suite } from './acceptance'

suite('standalone', standalone)

test('the standalone boundary works with the released hanzio helpers', () => {
  const request = parseJson('{"kind":"title","input":{"current":"Tea","suffix":"!"}}', zJsonValue)
  if (!request.ok) throw request.error
  type Response = ReturnType<typeof standalone.runUnknown>
  const result: Result<NonNullable<Response['data']>, NonNullable<Response['error']>> =
    standalone.runUnknown(request.data)
  if (!result.ok) throw new Error(result.error.code)
  expect(typedSwitch(result.data, 'kind', {
    title: reply => reply.output.toUpperCase(),
    stock: reply => reply.output.toFixed(0),
  })).toBe('TEA!')
})

function checkOperations() {
  standalone.run({ kind: 'stock', input: { current: 5, operation: 'set', params: { to: 2 } } })
  // @ts-expect-error a set operation cannot receive add parameters
  standalone.run({ kind: 'stock', input: { current: 5, operation: 'set', params: { amount: 2 } } })
}
TS

python3 -I - "$skill/references" <<'PY'
import json
import pathlib
import re
import subprocess
import sys

references = pathlib.Path(sys.argv[1])
def example(doc, heading, language="ts"):
    markdown = (references / doc).read_text(encoding="utf-8")
    section = markdown.split(f"\n## {heading}\n", 1)[1].split("\n## ", 1)[0]
    match = re.search(rf"^```{language}\n(.*?)^```", section, flags=re.MULTILINE | re.DOTALL)
    if not match:
        raise SystemExit(f"Missing {language} example under {doc} / {heading}")
    return match.group(1)

pathlib.Path("biome.json").write_text(example("types.md", "Strict program", "json"))
fixture = pathlib.Path("src/engine/imports.ts")
fixture.parent.mkdir(parents=True)
fixture.write_text("""export { readFile } from 'node:fs/promises'
export { save } from '../../runtime/store'
export { send } from '../adapters/sms'
export { command } from '../contracts/command'
""")
lint = subprocess.run(["node_modules/.bin/biome", "lint", "--reporter=json", fixture], capture_output=True)
issues = json.loads(lint.stdout)["diagnostics"]
blocked = {d["location"]["start"]["line"] for d in issues if d["category"] == "lint/style/noRestrictedImports"}
if blocked != {1, 2, 3}:
    raise SystemExit(f"Wrong imports blocked by Biome: {issues}")

exports = json.loads(subprocess.check_output([
    "bun", "-e", "import * as h from 'hanzio'; console.log(JSON.stringify(Object.keys(h)))"
]))
if "defineRegistry" in exports:
    for dest, doc, heading in [
        ("call.ts", "types.md", "Run a command"),
        ("formats.ts", "types.md", "Match the domain's wire format"),
        ("previews.ts", "types.md", "Bind custom implementations"),
        ("snapshot.ts", "types.md", "Persisted JSON is versioned"),
        ("proof.test.ts", "proof.md", "Conformance suites per contract kind"),
        ("lifecycle.test.ts", "proof.md", "Lifecycle table"),
        ("write.ts", "execution.md", "Every write"),
    ]:
        pathlib.Path(dest).write_text(example(doc, heading), encoding="utf-8")
if "indexRegistry" in exports:
    pathlib.Path("metrics.ts").write_bytes((references.parent / "assets/metrics.ts").read_bytes())
PY

if [[ -e proof.test.ts ]]; then
  cp "$skill/assets/engine.ts" .
  cat > engine.test.ts <<'TS'
import { expect, test } from 'bun:test'
import { suite } from './acceptance'
import * as editor from './engine'
import { fileRow, formats } from './formats'
import { bindPreviews, previews } from './previews'
import { snapshot } from './snapshot'
import { stockWriter } from './write'
import { createMockFetch, jsonResponse } from 'hanzio/api-wrapper/testing'
import './call'

suite('registry commands', editor)

test('custom protocol, paired implementations and persisted data', () => {
  const row = fileRow.parse({ format: 'csv', cells: ['a', 'b'], line: 1 })
  if (row.format !== 'csv') throw new Error('Lost row format')
  expect(previews.csv.render(row.cells)).toBe('a | b')
  expect(() => bindPreviews({
    ...previews, csv: { ...previews.csv, contract: { ...formats.csv } },
  })).toThrow('does not reference the registered contract instance')
  expect(snapshot.parse({ version: 1, count: 7 })).toEqual({ version: 2, stock: 7 })
  expect(snapshot.parseResult({ version: 1 }).ok).toBe(false)
})

test('the adapter classifies the body and never retries a write', async () => {
  const fetch = createMockFetch([
    jsonResponse({ status: 'updated', stock: 5 }),
    jsonResponse({ status: 'refused', reason: 'locked' }),
    jsonResponse({ status: 'pending' }),
    jsonResponse({}, { status: 429 }),
  ])
  const write = stockWriter('https://example.test', fetch)
  expect((await write(-1)).classification).toBe('rejected')
  expect(fetch.calls).toHaveLength(0)
  expect(await write(5)).toEqual({ classification: 'applied', value: 5 })
  expect(await write(6)).toEqual({ classification: 'rejected', rejection: 'locked' })
  expect((await write(7)).classification).toBe('unknown')
  expect((await write(8)).classification).toBe('unknown')
  expect(fetch.calls).toHaveLength(4)
})

function checkTypes() {
  bindPreviews(previews)
  // @ts-expect-error a contract reference alone cannot implement a preview
  bindPreviews({ ...previews, csv: { contract: formats.csv } })
  // @ts-expect-error a CSV renderer receives an array
  bindPreviews({ ...previews, csv: { ...previews.csv, render: row => row.name } })
  const extra = { ...previews, xls: previews.csv }
  // @ts-expect-error predeclared variables cannot carry extra implementations
  bindPreviews(extra)
  editor.run({ kind: 'stock', input: { current: 5, operation: 'set', params: { to: 2 } } })
  // @ts-expect-error a set operation cannot receive add parameters
  editor.run({ kind: 'stock', input: { current: 5, operation: 'set', params: { amount: 2 } } })
}
TS
elif [[ -n ${HANZIO_TARBALL:-} ]]; then
  echo 'FAIL: supplied hanzio package lacks defineRegistry' >&2
  exit 1
else
  echo 'skip: installed hanzio predates defineRegistry, checking the standalone examples'
fi

if [[ -e metrics.ts ]]; then
  cat > metrics.test.ts <<'TS'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { defineMetric, metricKey, metricOutputs, metrics, topSales } from './metrics'

const reads = {
  count: async (days: number) => days * 2,
  top: async (limit: number) => [{ name: 'Tea', units: limit }],
}

test('metric keys select the filter schema, scoped read and output', async () => {
  expect(metricKey.options).toEqual(['sales.total', 'sales.top'])
  expect(metricKey.safeParse('unknown').success).toBe(false)
  const total = metrics.get('sales.total')
  const kpi = await total.resolve(total.filters.parse({ days: 7 }), reads)
  expect(metricOutputs[total.kind].parse(kpi).value).toBe(14)
  expect(await topSales({}, reads)).toEqual([{ name: 'Tea', units: 10 }])
  await expect(topSales({ limit: 0 }, reads)).rejects.toThrow()
  await expect(topSales({}, { ...reads, top: async () => [{ name: 'Tea', units: -1 }] })).rejects.toThrow()
})

async function checkMetrics(kind: keyof typeof metricOutputs) {
  const rows: { name: string, units: number }[] = await topSales({}, reads)
  const kpi = metrics.get('sales.total')
  kpi.resolve({ days: 7 }, reads)
  // @ts-expect-error table filters do not apply to a KPI
  kpi.resolve({ limit: 1 }, reads)
  const filters = z.int()
  defineMetric({ key: 'other', kind: 'kpi', filters, resolve: async value => ({ value }) })
  // @ts-expect-error the KPI resolver cannot return a table
  defineMetric({ key: 'other', kind: 'kpi', filters, resolve: async () => [] })
  // @ts-expect-error the kind might require a table
  defineMetric({ key: 'other', kind, filters, resolve: async () => ({ value: 1 }) })
}
TS
elif [[ -n ${HANZIO_TARBALL:-} ]]; then
  echo 'FAIL: supplied hanzio package lacks indexRegistry' >&2
  exit 1
else
  echo 'skip: installed hanzio predates indexRegistry, skipping metrics'
fi

./node_modules/.bin/tsc -p tsconfig.json
bun test
