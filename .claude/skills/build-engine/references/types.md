# Types and boundaries

Use the installed declarations as the source of truth. A checkout of hanzio can have exports that the project's installed version lacks. Choose the smallest applicable section.

## Run a command

[The command example](../assets/engine.ts) uses one contract per edit and one exhaustive calculation. A title has a single operation. Stock supports set and add, each with its own parameters. Use [the Zod-only version](../assets/standalone.ts) if the installed package lacks `defineRegistry` or `zRegistryUnion`.

```ts
import { run, type Change } from './engine'

const change = {
  kind: 'stock',
  input: { current: 10, operation: 'add', params: { amount: 5 } },
} satisfies Change

const result = run(change)
if (result.ok) result.data.output.toFixed(0) // number
```

- For a **typed caller**, `run` checks the complete command at compile time. A literal kind narrows the reply. A union of commands returns a union of replies.
- For **untrusted input**, pass the decoded JSON value to `runUnknown(raw)`. Narrow on `result.ok`, then `result.data.kind`. Both calls parse input and output and return hanzio's `Result`. Handle `input.invalid` separately from `output.invalid`. Translate failures once at the edge.
- Check **schema direction** when using transforms. Callers supply `z.input<typeof command>`. The calculation gets parsed input and returns a value accepted by the reply schema. Callers receive `z.output<typeof reply>`. Parse raw data once. If a router also parses these schemas, keep them transform-free or put the conversion in a separate codec.
- Keep **business outcomes** distinct from validation errors. A refusal such as insufficient stock is a domain decision when callers must act on it. Model that in the output schema, for example a discriminated union of approved and declined results. Reserve validation failures for broken contracts. Application exceptions propagate.
- Supply **context** explicitly. Load authoritative records in a service before invoking a pure calculation. Return a description of any required effects. For a read-only resolver, inject scoped reads instead.

## Assemble definitions from feature lists

Use [metrics](../assets/metrics.ts) when each feature contributes an ordered list. With `indexRegistry` from `hanzio`, pass an inline list or spread `as const` tuples. The index rejects duplicates and `z.enum(metrics.keys)` preserves the vocabulary. A literal key selects its own filters and result. An arbitrary string or a dynamic array needs a missing-entry branch. On older versions, use a local `Map` with a duplicate check before insertion and keep the original tuple for type inference.

The [actions example](../assets/workflow.ts) pairs each kind with its callback before forming the union. A `wait | branch` variable must be narrowed before attaching a branch-only callback. Infer settings from their schema, parse them before calling `execute` and check the result against `actionOutputs[action.kind]`. If two lists share a namespace, check duplicates across both. Keep checks such as permission to run unattended in the application.

## Match the domain's wire format

Prefer the project's existing envelope. With `hanzio/zod`, `zRegistryUnion` derives a strict discriminated union directly from schemas, or from a schema property via `pick`. Use `extra` for shared fields like the stock operation's `current` in the starter. For an existing protocol that strips unknown keys, check compatibility before changing strictness.

```ts
import { defineRegistry } from 'hanzio'
import { zRegistryUnion } from 'hanzio/zod'
import { z } from 'zod'

export const formats = defineRegistry({
  csv: { row: z.array(z.string()), label: 'CSV' },
  json: { row: z.strictObject({ name: z.string() }), label: 'JSON' },
})
export const fileRow = zRegistryUnion(formats, {
  discriminator: 'format', pick: 'row', as: 'cells', extra: { line: z.int().positive() },
})
export type FileRow = z.output<typeof fileRow>
```

For a type without a runtime schema, build one case per key before forming the union. `{ [K in Kind]: { kind: K, payload: PayloadOf<K> } }[Kind]` keeps each payload attached to its kind. Test with a union-typed key and a payload that belongs to only one member. Keep `Record<string, ...>` out of concrete registry annotations. `satisfies` checks a shape while preserving its keys.

Use `typedSwitch` for closed branches and `satisfies Record<Kind, ...>` for total maps. `typedEntries` projects a registry. `z.enum(typedKeysNonEmpty(registry))` derives a nonempty vocabulary. Use `hasKey` for own-key checks on open inputs. Give application call sites plain objects. If a cast is essential, confine it to a tested dispatcher and explain which runtime check proves the relation.

## Bind custom implementations

Type the implementation from the contract it belongs to. Here each preview must render its format's parsed row. Use a mapped type with `satisfies` for a single literal, or a local binding function for separately assembled maps.

```ts
import { assertPairedRegistry, type NoExtraKeys } from 'hanzio'
import type { z } from 'zod'
import { formats } from './formats'

type Formats = typeof formats
type Previews = {
  [K in keyof Formats]: {
    contract: Formats[K]
    render: (row: z.output<Formats[K]['row']>) => string
  }
}

export function bindPreviews<const P extends Previews>(entries: P & NoExtraKeys<P, Formats>) {
  return assertPairedRegistry(formats, entries)
}

export const previews = bindPreviews({
  csv: { contract: formats.csv, render: row => row.join(' | ') },
  json: { contract: formats.json, render: row => row.name },
})
```

The mapped type enforces the required callbacks. `NoExtraKeys` catches extras even on a variable. `assertPairedRegistry` checks key parity and contract identity at runtime. A structural copy can have the right type and still be the wrong instance.

For an existing implementation interface, declare callbacks as function properties to get strict parameter checks. Keep context explicit, such as `{ signal: AbortSignal, locale: string }`. Use `AsyncIterable` for streams. Validate the incoming row before selecting its bound implementation. Match batched results by stable ID or input index.

## Boundaries and storage

- Parse the whole boundary, including webhooks, job envelopes, file rows, external responses and persisted JSON. Use `parseJson` from `hanzio/zod` for text. `zJsonValue` and `zJsonObject` check JSON compatibility. Domain fields still need their own schemas.
- If a batch must have a first element, `z.tuple([item], item)` gives the handler `[Item, ...Item[]]` and rejects empty batches at both boundaries. In Zod 4, `z.array(item).nonempty()` checks at runtime and infers `Item[]`.
- Keep wire contracts JSON-compatible. Use `z.codec` for a reversible conversion and name it for the boundary (`wire`, `cell`, `remote`). Check both directions in [proof](proof.md). Use `.exactOptional()` when omission and explicit undefined differ. Use tagged operations for unchanged and clear.
- Keep stable error codes paired with details. `defineErrorCatalog` from `hanzio/zod` gives a `.make(code, details)` constructor and a wire `.schema`. Make messages total over the codes. `safeZodIssues` keeps paths and codes only. Redact dynamic path segments that may contain private data.

## Persisted JSON is versioned

Give a stored shape a version when old records must remain readable. Write the latest and upcast on read. Silent defaults can turn corruption into a plausible state. With `hanzio/zod`, `zVersioned` rejects duplicate versions and nested `.default()`, `.prefault()` or `.catch()` fallbacks. Use `findSchemaFallbacks` for an existing parser.

```ts
import { zVersioned } from 'hanzio/zod'
import { z } from 'zod'

const v1 = z.strictObject({ version: z.literal(1), count: z.int().min(0) })
const v2 = z.strictObject({ version: z.literal(2), stock: z.int().min(0) })
export const snapshot = zVersioned([v1, v2], {
  upcast: (value): z.output<typeof v2> =>
    value.version === 1 ? { version: 2, stock: value.count } : value,
})
```

Use `snapshot.parseResult(raw)` to read, `snapshot.latest` to validate writes and `snapshot.schema` for the untransformed wire schema. Test a real old record and a corrupt one. Check upgrades at runtime when they can violate tighter constraints.

## Identity and authority

- Give model IDs distinct types with `Id` and `createIdHelpers` from `hanzio/zod`. Validate external IDs with their own schemas. A client-supplied tenant ID is data. Derive authority from verified authentication.
- For an approved plan or a reconciled lease, only the module checking the evidence can mint the capability. Use a private `unique symbol` brand. Make the next action require it. A parsed status alone proves nothing.
- Snapshot nested plain data before freezing with `deepFreeze` and `DeepReadonly`. A shallow copy still shares nested objects. Hash a canonical representation such as `stableStringify` of validated JSON. Recheck revision, hash and evidence on reload. Fence concurrent writes in the store.

## Strict program

Typecheck the paths that actually consume the contracts, including the backend and tests. Prefer `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitReturns`, `noImplicitOverride` and `noPropertyAccessFromIndexSignature`. Scope new checks to the work. For a large registry, measure typecheck time before introducing more conditional types.

For Biome projects, adapt these overrides to the installed rule names and actual layers. Check indirect and type-only imports with the [import graph](proof.md#import-graph-test).

```json
{
  "overrides": [
    {
      "includes": ["src/contracts/**", "src/engine/**", "src/adapters/**", "src/runtime/**", "!**/*.test.ts"],
      "linter": {
        "rules": {
          "suspicious": { "noExplicitAny": "error" },
          "style": { "noNonNullAssertion": "error" },
          "nursery": { "useExhaustiveSwitchCases": "error" }
        }
      }
    },
    {
      "includes": ["src/contracts/**", "src/engine/**", "!**/*.test.ts"],
      "linter": {
        "rules": {
          "style": {
            "noRestrictedImports": {
              "level": "error",
              "options": {
                "patterns": [{ "group": ["node:*", "node:*/**", "**/adapters/**", "**/runtime/**"] }]
              }
            }
          }
        }
      }
    }
  ]
}
```
