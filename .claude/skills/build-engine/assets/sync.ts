import { z } from 'zod'

// Only a complete snapshot can establish that a previously seen record is gone.
export type Source<Row, Cursor> =
  | {
      mode: 'snapshot'
      deletion?: 'none' | 'delete-missing'
      cursor?: never
      fetch: () => AsyncIterable<{ rows: Row[], nextCursor?: never }>
    }
  | {
      mode: 'incremental'
      deletion?: 'none'
      cursor: z.ZodType<Cursor>
      fetch: (after: Cursor | undefined) => AsyncIterable<{ rows: Row[], nextCursor: Cursor }>
    }

type Item = { id: string, name: string }
export type CatalogSource = Source<Item, number>
type Fetch<M extends CatalogSource['mode']> = Extract<CatalogSource, { mode: M }>['fetch']

export function catalogSources(all: Fetch<'snapshot'>, changes: Fetch<'incremental'>) {
  return {
    full: { mode: 'snapshot', deletion: 'delete-missing', fetch: all },
    updates: { mode: 'incremental', cursor: z.int().nonnegative(), fetch: changes },
  } satisfies Record<string, CatalogSource>
}
