import { defineRegistry, err, ok, typedSwitch, type Result } from 'hanzio'
import { zRegistryUnion } from 'hanzio/zod'
import { z } from 'zod'

// The client can share these schemas. A preview never authorizes a write.
const stock = z.int().min(0)
export const edits = defineRegistry({
  title: {
    label: 'Title',
    input: z.strictObject({ current: z.string(), suffix: z.string() }),
    output: z.string().min(1).max(80),
  },
  stock: {
    label: 'Stock',
    input: zRegistryUnion(
      {
        set: z.strictObject({ to: stock }),
        add: z.strictObject({ amount: z.int() }),
      },
      { discriminator: 'operation', as: 'params', extra: { current: stock } },
    ),
    output: stock,
  },
})

const command = zRegistryUnion(edits, { discriminator: 'kind', pick: 'input', as: 'input' })
const reply = zRegistryUnion(edits, { discriminator: 'kind', pick: 'output', as: 'output' })
export type Kind = keyof typeof edits
export type Change = z.input<typeof command>
export type Applied = z.output<typeof reply>
type Invalid = { code: 'input.invalid' | 'output.invalid' }

function calculate(change: z.output<typeof command>): z.input<typeof reply> {
  return typedSwitch(change, 'kind', {
    title: ({ kind, input }) => ({ kind, output: input.current + input.suffix }),
    stock: ({ kind, input }) => ({
      kind,
      output: typedSwitch(input, 'operation', {
        set: ({ params }) => params.to,
        add: ({ current, params }) => current + params.amount,
      }),
    }),
  })
}

export function runUnknown(raw: unknown): Result<Applied, Invalid> {
  const change = command.safeParse(raw)
  if (!change.success) return err({ code: 'input.invalid' })
  const applied = reply.safeParse(calculate(change.data))
  if (!applied.success) return err({ code: 'output.invalid' })
  return ok(applied.data)
}

// Each calculation returns the incoming kind, so a literal call has one reply.
export function run<K extends Kind>(
  change: Change & { kind: K },
): Result<Extract<Applied, { kind: K }>, Invalid>
export function run(change: Change) {
  return runUnknown(change)
}
