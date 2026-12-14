import { Directory, Outbox } from './service'

export async function nightly(directory: Directory, outbox: Outbox, day: string) {
	for (const workspace of directory.subscribers()) {
		const units = workspace.usage[day]
		if (units === undefined) continue
		const statement = { workspace: workspace.id, day, units }
		const key = `${workspace.id}:${day}`
		if (await outbox.send(key, statement) === 'ok') continue
		if (await outbox.send(`${key}:retry`, statement) === 'timeout') throw new Error('No acknowledgement')
	}
}
