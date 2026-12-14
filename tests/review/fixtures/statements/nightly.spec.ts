import { expect, test } from 'bun:test'
import { Directory, Outbox } from './service'
import { nightly } from './nightly'

test('nightly sends a statement for the requested day', async () => {
	const day = '2026-12-01'
	const directory = new Directory([{ id: 'west', subscribed: true, usage: { [day]: 9 } }])
	const outbox = new Outbox()
	await nightly(directory, outbox, day)
	expect([...outbox.delivered.values()]).toEqual([{ workspace: 'west', day, units: 9 }])
})
