import { z } from 'zod'

const stock = z.int().min(0)
const change = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('title'),
    input: z.strictObject({ current: z.string(), suffix: z.string() }),
  }),
  z.strictObject({
    kind: z.literal('stock'),
    input: z.discriminatedUnion('operation', [
      z.strictObject({
        operation: z.literal('set'),
        current: stock,
        params: z.strictObject({ to: stock }),
      }),
      z.strictObject({
        operation: z.literal('add'),
        current: stock,
        params: z.strictObject({ amount: z.int() }),
      }),
    ]),
  }),
])

export type Change = z.input<typeof change>
export type Kind = Change['kind']

const fail = (code: 'input.invalid' | 'output.invalid') =>
  ({ ok: false, data: null, error: { code } } as const)

function checked<const K extends Kind, S extends z.ZodType>(kind: K, schema: S, value: z.input<S>) {
  const result = schema.safeParse(value)
  if (!result.success) return fail('output.invalid')
  return { ok: true, data: { kind, output: result.data }, error: null } as const
}

const title = z.string().min(1).max(80)

export function runUnknown(raw: unknown) {
  const parsed = change.safeParse(raw)
  if (!parsed.success) return fail('input.invalid')
  const { kind, input } = parsed.data
  switch (kind) {
    case 'title':
      return checked(kind, title, input.current + input.suffix)
    case 'stock':
      switch (input.operation) {
        case 'set': return checked(kind, stock, input.params.to)
        case 'add': return checked(kind, stock, input.current + input.params.amount)
      }
  }
}

export const run = (command: Change) => runUnknown(command)
