// Small rules every source reader (GitHub, Linear, T3 Code) shares, so the Cockpit and the Dashboard read the same
// thing the same way.

/** A time as GitHub, Linear or T3 Code give it, in ms; 0 when there is none. */
export const parseMs = (raw: unknown): number => {
	if (typeof raw === 'number' && Number.isFinite(raw)) return raw
	if (typeof raw === 'string' && raw.trim()) {
		const ms = Date.parse(raw)
		if (Number.isFinite(ms)) return ms
	}
	return 0
}

/** An error's message on one line, short enough for a source banner. */
export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 240)

/** Runs `work` over `items`, at most `limit` at a time, and keeps the order. */
export async function mapPool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length)
	let next = 0
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const i = next++
				out[i] = await work(items[i]!)
			}
		})
	)
	return out
}

export const chunked = <T>(items: T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size))

/** A pull request's state from GitHub's `state` and `merged`. */
export const prStateOf = (node: { state?: unknown; merged?: unknown }): 'open' | 'merged' | 'closed' => {
	const raw = String(node.state ?? 'OPEN').toUpperCase()
	return node.merged === true || raw === 'MERGED' ? 'merged' : raw === 'CLOSED' ? 'closed' : 'open'
}

export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
const REVIEW_STATES = new Set<string>(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'])
/** A submitted review's state; null for a pending review or anything else. */
export const reviewStateOf = (raw: unknown): ReviewState | null => (REVIEW_STATES.has(String(raw)) ? (String(raw) as ReviewState) : null)

export type LinearStateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
const LINEAR_STATE_TYPES = new Set<string>(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'])
export const linearStateTypeOf = (raw: unknown): LinearStateType => {
	const type = String(raw ?? 'unstarted').toLowerCase()
	return (LINEAR_STATE_TYPES.has(type) ? type : 'unstarted') as LinearStateType
}

/** A Linear issue's identifier, its team key and its number; null for anything else. */
export const LINEAR_ID_RE = /^([A-Z][A-Z0-9_]*)-(\d+)$/

/** A GitHub pull request link anywhere in a text: owner, name, number. */
export const GITHUB_PR_URL_RE = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i

/**
 * A branch that is not a feature branch: the default branch's usual names, and release branches. A pull request
 * based on one is not stacked on another pull request.
 */
const LONG_LIVED_BRANCH_RE = /^(main|master|develop|development|dev|staging|stage|production|prod|release\/.+|hotfix\/.+)$/i
export const isLongLivedBranch = (branch: string | null | undefined) => !!branch && LONG_LIVED_BRANCH_RE.test(branch.trim())

// Status contexts are a sequence per name. Keep ties and undated results:
// ordering them arbitrarily can turn a failure green.
export function latestStatuses(contexts: Record<string, any>[]) {
	const newest = new Map<string, number>()
	for (const c of contexts) newest.set(c.context, Math.max(newest.get(c.context) ?? 0, parseMs(c.createdAt)))
	return contexts.filter((c) => !parseMs(c.createdAt) || parseMs(c.createdAt) === newest.get(c.context))
}

/** gh pr view lacks attempt numbers. Compare dated completions only within
 * the same Actions run. A pending namesake cannot clear a completed failure. */
export function latestChecks(contexts: Record<string, any>[]) {
	const statuses: Record<string, any>[] = []
	const runs: { name: string; pending: boolean; conclusion: string; key?: string; at: number }[] = []
	const latestSuccess = new Map<string, number>()
	for (const c of contexts) {
		if (c?.__typename === 'StatusContext' || typeof c?.context === 'string') {
			statuses.push(c)
			continue
		}
		const name = String(c?.name ?? 'check')
		const run = String(c?.detailsUrl ?? '').match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+(?=\/|$)/)?.[0]
		const key = run && JSON.stringify([run, c.workflowName, name])
		const at = parseMs(c?.completedAt)
		const pending = c?.status !== 'COMPLETED'
		const conclusion = String(c?.conclusion ?? '').toUpperCase()
		if (key && !pending && conclusion === 'SUCCESS') latestSuccess.set(key, Math.max(at, latestSuccess.get(key) ?? 0))
		runs.push({ name, pending, conclusion, key, at })
	}
	return {
		runs: runs.filter((r) => r.pending || !r.at || !r.key || r.at >= (latestSuccess.get(r.key) ?? 0)),
		statuses: latestStatuses(statuses).map((c) => ({ name: String(c.context ?? 'check'), state: String(c.state ?? '').toUpperCase() }))
	}
}
