import { z } from 'zod'

// The executor relies on one output shape per action kind.
export const actionOutputs = {
  wait: z.strictObject({ resumeAt: z.iso.datetime() }),
  branch: z.strictObject({ matchedCaseId: z.string().min(1) }),
}

type Kind = keyof typeof actionOutputs
type Action<S extends z.ZodType> = {
  [K in Kind]: {
    kind: K
    settings: S
    execute: (settings: z.output<S>, nowMs: number) => z.input<(typeof actionOutputs)[K]>
  }
}[Kind]

// Infer S directly from settings and keep the specific action for the caller.
export function defineAction<S extends z.ZodType, const A extends Action<S>>(action: A & { settings: S }): A {
  return action
}

export const actions = {
  delay: defineAction({
    kind: 'wait',
    settings: z.strictObject({ durationMs: z.int().nonnegative().default(60_000) }),
    execute: ({ durationMs }, nowMs) => ({ resumeAt: new Date(nowMs + durationMs).toISOString() }),
  }),
  route: defineAction({
    kind: 'branch',
    settings: z.strictObject({ priority: z.boolean() }),
    execute: ({ priority }) => ({ matchedCaseId: priority ? 'fast' : 'standard' }),
  }),
}
