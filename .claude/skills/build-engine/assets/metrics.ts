import { indexRegistry } from 'hanzio'
import { z } from 'zod'

// The caller supplies reads scoped to the authorized tenant.
type Reads = {
  count: (days: number) => Promise<number>
  top: (limit: number) => Promise<{ name: string, units: number }[]>
}
export const metricOutputs = {
  kpi: z.strictObject({ value: z.int().nonnegative() }),
  table: z.array(z.strictObject({ name: z.string(), units: z.int().nonnegative() })),
}

type Kind = keyof typeof metricOutputs
type Metric<S extends z.ZodType> = {
  [K in Kind]: {
    key: string
    kind: K
    filters: S
    resolve: (filters: z.output<S>, reads: Reads) => Promise<z.input<(typeof metricOutputs)[K]>>
  }
}[Kind]

export function defineMetric<S extends z.ZodType, const M extends Metric<S>>(metric: M & { filters: S }): M {
  return metric
}

const total = defineMetric({
  key: 'sales.total',
  kind: 'kpi',
  filters: z.strictObject({ days: z.int().positive() }),
  resolve: async ({ days }, reads) => ({ value: await reads.count(days) }),
})
const top = defineMetric({
  key: 'sales.top',
  kind: 'table',
  filters: z.strictObject({ limit: z.int().min(1).max(100).default(10) }),
  resolve: ({ limit }, reads) => reads.top(limit),
})

export const metrics = indexRegistry([total, top])
export const metricKey = z.enum(metrics.keys)

export async function topSales(raw: unknown, reads: Reads) {
  const report = metrics.get('sales.top')
  const rows = await report.resolve(report.filters.parse(raw), reads)
  return metricOutputs[report.kind].parse(rows)
}
