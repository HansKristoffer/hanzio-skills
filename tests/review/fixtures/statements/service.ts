export type Workspace = {
	id: string
	subscribed: boolean
	usage: Record<string, number | undefined>
}

export class Directory {
	constructor(private readonly workspaces: Workspace[]) {}

	subscribers() {
		return this.workspaces.filter(workspace => workspace.subscribed)
	}
}

type Statement = { workspace: string, day: string, units: number }

export class Outbox {
	readonly delivered = new Map<string, Statement>()

	constructor(private acknowledgementsToLose = 0) {}

	async send(key: string, statement: Statement) {
		if (!this.delivered.has(key)) this.delivered.set(key, statement)
		if (this.acknowledgementsToLose > 0) {
			this.acknowledgementsToLose--
			return 'timeout'
		}
		return 'ok'
	}
}

export async function manual(outbox: Outbox, workspace: Workspace, day: string) {
	if (!workspace.subscribed) return
	const statement = { workspace: workspace.id, day, units: workspace.usage[day] ?? 0 }
	if (await outbox.send(`${workspace.id}:${day}`, statement) === 'timeout') throw new Error('No acknowledgement')
}
