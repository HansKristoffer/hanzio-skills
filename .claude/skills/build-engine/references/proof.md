# Proof that grows with the registry

## Conformance suites per contract kind

Use independent expectations. Key fixtures by the contract and run one suite over the real registry. This example exercises [the starter](../assets/engine.ts) with Bun. Adapt the assertions to the repository's runner.

```ts
import { expect, test } from 'bun:test'
import { assertJsonSchemaSafe, forEachRegistered, type Equal, type Expect } from 'hanzio/testing'
import { edits, run, type Applied, type Change, type Kind } from './engine'

type Example<K extends Kind> = {
  command: Extract<Change, { kind: K }>
  expected: Extract<Applied, { kind: K }>
}

const cases = {
  title: [{
    command: { kind: 'title', input: { current: 'Tea', suffix: '!' } },
    expected: { kind: 'title', output: 'Tea!' },
  }],
  stock: [{
    command: { kind: 'stock', input: { current: 4, operation: 'add', params: { amount: 2 } } },
    expected: { kind: 'stock', output: 6 },
  }, {
    command: { kind: 'stock', input: { current: 4, operation: 'set', params: { to: 0 } } },
    expected: { kind: 'stock', output: 0 },
  }],
} satisfies { [K in Kind]: [Example<K>, ...Example<K>[]] }

forEachRegistered(edits, cases, (kind, contract, examples) => {
  test(kind, () => {
    assertJsonSchemaSafe(contract.input)
    assertJsonSchemaSafe(contract.output)
    for (const { command, expected } of examples) {
      expect(run(command)).toEqual({ ok: true, data: expected, error: null })
    }
  })
})

function checkTypes(kind: Kind) {
  const input = { current: 'Tea', suffix: '!' }
  const reply = run({ kind: 'title', input })
  if (reply.ok) {
    type Title = Expect<Equal<typeof reply.data.output, string>>
  }
  // @ts-expect-error a union-typed kind could send the title input to stock
  run({ kind, input })
}
```

The fixture map proves which input belongs to each key. `forEachRegistered` checks key parity and visits the entries as unions, so keep the discriminant inside each example. Without this helper, iterate the registry's own keys with a type guard. Add invalid cases at the public boundary, including unknown kinds, valid operations with another operation's parameters, rejected results and every meaningful value state.

## Type tests

Run a real typecheck on the tests. Keep each `@ts-expect-error` in an uncalled function next to a compiling twin. Change only the property being tested. Temporarily widen the type and make sure the negative case fails with an unused directive. Check for accidental `any` at code generation boundaries with `Expect<Equal<IsAny<T>, false>>`. Use the type helpers from `hanzio/testing` when available.

## Lifecycle table

For a fixed lifecycle, check the graph and the decisions that matter to the caller. Here a pause can be extended and a completed request can never reopen.

```ts
import { expect, test } from 'bun:test'
import { transitionGraphProblems } from 'hanzio/testing'

type State = 'open' | 'paused' | 'done' | 'expired'
const transitions: Record<State, readonly State[]> = {
  open: ['paused', 'done', 'expired'],
  paused: ['open', 'paused', 'done', 'expired'],
  done: [],
  expired: [],
}
const allows = (from: State, to: State) => transitions[from].includes(to)

test('request lifecycle', () => {
  expect(transitionGraphProblems({
    initial: 'open', transitions, terminal: ['done', 'expired'],
  })).toEqual([])
  expect(allows('paused', 'paused')).toBe(true)
  expect(allows('done', 'open')).toBe(false)
})
```

The graph check finds unreachable states, undeclared targets and outgoing terminal edges. For persistent state, compare the expected current state or revision in the write itself. Race two writers and verify the loser cannot enqueue effects.

## Optional suites

- For wire schemas, `assertJsonSchemaSafe` checks conversion to both input and output JSON Schema. Also test constraints the generated schema cannot express.
- For codecs, `roundTripFailures(codec, samples)` should return an empty array. Include boundary values and use `seededRandom` for repeatable generated cases.
- For [sync feeds](../assets/sync.ts), test a changed cursor, a truncated snapshot, and a failed final page. Prove an incomplete run never deletes unseen rows. Commit each cursor only after its rows are durable.
- For adapters, key harnesses by the real adapter registry. Include timeout, partial failure and swapped response identities. For durable runs also exercise crashes around send and a stale worker. Select cases from the adapter's recovery guarantees.

## Import-graph test

When layers cross a runtime boundary, check resolved imports from each entry, including aliases, re-exports, dynamic and type-only imports. A shared contract can reach schemas and pure utilities. Neither contracts nor pure rules should reach a database, test runner or backend. Bundle shared entries for their real targets.

## Startup checks

Validate invariants the compiler cannot see when assembling the registry. Examples include cycles, duplicate declarations before converting an array to a map and multiple adapters claiming one writable field. Include a failing fixture for each check.

## Real-system leg

Use only authorized sandboxes and actions. Treat external responses as data. Keep credentials and customer records out of fixtures and probe logs.

- **Probes** (`scripts/probes/*`) test each assumption about the external API against a real sandbox account and record expected, observed and verdict in a doc (for REST APIs in repos using `hanzio`, `hanzio/api-wrapper/dev`'s `createApiProbe` keeps probes read-only by default). Re-run them when you bump the pinned API version. With no sandbox yet, run them against the client or fake you have and mark each verdict as not yet confirmed on the real system.
- **The conformance suite has an opt-in real leg** (`ENGINE_REAL_SUITE=1`). Without credentials it is **skipped with a reason**, never failed and never silently passed.
- Keep DB tests in their own pattern (`*.db.test.ts`) so the unit run stays fast.
- DB and queue tests wait on an observable state, never on a sleep. A flake is a bug.

## Docs tied to code

If a doc promises complete coverage, generate the list from the registry or test it against the registry in both directions. For an existing Markdown list, delimit the entries with HTML comments and compare with `Object.keys(registry)`.

```ts
const parseBlock = (doc: string, tag: string) => {
  const match = new RegExp(`<!-- COVERAGE:${tag}:START -->([\\s\\S]*?)<!-- COVERAGE:${tag}:END -->`).exec(doc)
  if (!match?.[1]) throw new Error(`Missing COVERAGE:${tag} block`)
  return [...match[1].matchAll(/^- `([^`]+)`$/gm)].flatMap((m) => (m[1] ? [m[1]] : [])).sort()
}
expect(parseBlock(designDoc, 'KINDS')).toEqual(Object.keys(kinds).sort())
```

## Repo checks with fixtures

Add a repo check when review has caught the same mistake twice. Write the rule as an AST check (TypeScript compiler API) over engine paths: unsafe casts, `as` on JSON, capabilities built outside their owner, brands minted outside their owner, `Record<string, ...>` registries, `default:` over closed unions, fallbacks in persisted parsers, unscoped queries on engine tables. Give each rule a fixture file where a line marked `// expect: <rule>` must produce exactly that finding and no other line produces any; a rule that stops firing fails the check.

Keep the set short: the cast, capability and brand rules pay for themselves, while chasing every contrived bypass (cloning, template parsing, exotic syntax) costs review rounds. Grade a heuristic check missing a contrived bypass as `should`. A checker bug is fixed in the checker; product code keeps its natural shape.

## Regression fixtures stay

When a bug is fixed, its fixture (the escape collision, the missing cell, the duplicate route) joins the suite permanently.
