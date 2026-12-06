// Reads T3 Code environments, projects, and threads through t3events.ts's shared single-token MCP session. The
// Cockpit and the Dashboard read them with the same helpers here.
import { GITHUB_PR_URL_RE, mapPool, parseMs } from './source-helpers.ts'
import { isActiveStatus } from './t3.ts'
import type { T3McpCallResult } from './t3events.ts'

export type T3ThreadPr = {
	repository: string
	number: number
	url: string
	state: string
	watching: boolean
}

export type T3ThreadSummary = {
	environmentId: string
	environmentLabel: string
	isLocal: boolean
	threadId: string
	projectId: string
	repo: string | null
	title: string
	link: string
	status: string
	running: boolean
	settled: boolean
	snoozed: boolean
	pinned: boolean
	blockedOnThreadWait: boolean
	pendingBackgroundTasks: number
	pendingRequestCount: number | null
	branch: string | null
	latestRunRequestedAt: number | null
	lastAssistantExcerpt: string | null
	/** `updatedAt` value at which `t3_thread_read` last enriched this thread, so unchanged threads skip re-reads. */
	enrichedUpdatedAt?: number | null
	pullRequests: T3ThreadPr[]
	createdAt: number
	updatedAt: number
}

export type T3EnvStatus = {
	id: string
	label: string
	local: boolean
	reachable: boolean
	error: string | null
}

export type T3CockpitSnapshot = {
	ok: boolean
	fetchedAt: number
	error: string | null
	environments: T3EnvStatus[]
	threads: T3ThreadSummary[]
}

export type T3McpCaller = (name: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<T3McpCallResult>

const listOf = (payload: Record<string, unknown>, ...keys: string[]): Record<string, unknown>[] => {
	for (const key of keys) {
		if (Array.isArray(payload[key])) return (payload[key] as unknown[]).filter((v) => v && typeof v === 'object') as Record<string, unknown>[]
	}
	return []
}

const envArgsOf = (env: T3EnvStatus) => (env.local ? {} : { environmentId: env.id })

/** This machine's environment and, with `linked`, every linked one. Only reachable ones are read. */
export async function t3Environments(callTool: T3McpCaller, linked: boolean): Promise<{ ok: true; envs: T3EnvStatus[] } | { ok: false; error: string }> {
	const res = await callTool('t3_environment_links', {})
	if (!res.ok) return res
	const payload = res.data
	const local = payload.local as Record<string, unknown> | undefined
	// T3 Code names this machine with a top-level `environmentId`; thread links need it, so `local` is a last resort.
	const localId = String(local?.environmentId ?? payload.localEnvironmentId ?? payload.environmentId ?? 'local')
	const envs: T3EnvStatus[] = [{ id: localId, label: String(local?.label ?? payload.localLabel ?? 'This machine'), local: true, reachable: true, error: null }]
	if (!linked) return { ok: true, envs }
	for (const link of listOf(payload, 'links', 'environments')) {
		const id = String(link.environmentId ?? link.id ?? '').trim()
		if (!id || id === localId) continue
		const status = String(link.status ?? '').toLowerCase()
		const reachable = status === 'reachable' || status === 'connected' || status === 'online' || link.reachable === true
		const error = typeof link.lastError === 'string' && link.lastError ? link.lastError : reachable ? null : `Environment is ${status || 'unreachable'}`
		envs.push({ id, label: String(link.label ?? link.name ?? id).trim(), local: false, reachable, error })
	}
	return { ok: true, envs }
}

function normalizeRepo(raw: unknown): string | null {
	if (!raw || typeof raw !== 'object') return null
	const obj = raw as Record<string, unknown>
	const key = typeof obj.canonicalKey === 'string' ? obj.canonicalKey : typeof obj.slug === 'string' ? obj.slug : ''
	const m = key.match(/([^/:]+)\/([^/]+?)(?:\.git)?$/)
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

/** Each project of an environment and the repository it checks out, up to five pages of 100. */
export async function t3ProjectRepos(callTool: T3McpCaller, env: T3EnvStatus): Promise<{ ok: true; repos: Map<string, string | null> } | { ok: false; error: string }> {
	const repos = new Map<string, string | null>()
	let cursor: number | undefined
	for (let page = 0; page < 5; page++) {
		const res = await callTool('t3_project_list', { ...envArgsOf(env), limit: 100, ...(cursor !== undefined && { cursor }) })
		if (!res.ok) return res
		const batch = listOf(res.data, 'projects', 'items')
		for (const p of batch) {
			const id = String(p.projectId ?? p.id ?? '')
			if (id) repos.set(id, normalizeRepo(p.repositoryIdentity ?? p.repository))
		}
		const next = typeof res.data.nextCursor === 'number' && res.data.nextCursor > (cursor ?? -1) ? res.data.nextCursor : null
		if (next === null || !batch.length) break
		cursor = next
	}
	return { ok: true, repos }
}

/** The threads of one `t3_thread_list` page, its `nextCursor`, or why the call failed. */
export async function t3ThreadPage(
	callTool: T3McpCaller,
	env: T3EnvStatus,
	args: Record<string, unknown>
): Promise<{ ok: true; rows: Record<string, unknown>[]; next: number | null } | { ok: false; error: string }> {
	const res = await callTool('t3_thread_list', { ...envArgsOf(env), includeSubagents: false, limit: 100, ...args })
	if (!res.ok) return res
	const cursor = typeof args.cursor === 'number' ? args.cursor : -1
	return {
		ok: true,
		rows: listOf(res.data, 'threads', 'items'),
		next: typeof res.data.nextCursor === 'number' && res.data.nextCursor > cursor ? res.data.nextCursor : null
	}
}

function normalizePrs(raw: unknown): T3ThreadPr[] {
	const out: T3ThreadPr[] = []
	for (const p of Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []) {
		if (!p || typeof p !== 'object') continue
		const url = typeof p.url === 'string' ? p.url : ''
		const repoRaw = typeof p.repository === 'string' ? p.repository : typeof p.repo === 'string' ? p.repo : ''
		const m = url.match(GITHUB_PR_URL_RE)
		const repository = (repoRaw || (m ? `${m[1]}/${m[2]}` : '')).toLowerCase()
		const number = Number(p.number ?? (m ? m[3] : 0))
		if (!repository || !Number.isInteger(number) || number <= 0) continue
		out.push({
			repository,
			number,
			url: url || `https://github.com/${repository}/pull/${number}`,
			state: String(p.state ?? 'open').toLowerCase(),
			watching: p.watching === true
		})
	}
	return out
}

/** What every reader takes from a thread row: null for a subagent's thread or a row without an id. */
export function parseThreadRow(t: Record<string, unknown>, env: T3EnvStatus, repoByProject: Map<string, string | null>) {
	if (t.parentThreadId) return null
	const threadId = String(t.threadId ?? t.id ?? '')
	if (!threadId) return null
	const projectId = String(t.projectId ?? '')
	const updatedAt = parseMs(t.updatedAt ?? t.lastActivityAt)
	const pullRequests = normalizePrs(t.pullRequests)
	return {
		environmentId: String(t.environmentId ?? env.id),
		threadId,
		projectId,
		repo: repoByProject.get(projectId) ?? pullRequests[0]?.repository ?? null,
		title: String(t.title ?? '').trim() || 'Untitled thread',
		branch: typeof t.branch === 'string' && t.branch ? t.branch : null,
		settled: t.settled === true,
		pinned: t.pinned === true,
		pullRequests,
		createdAt: parseMs(t.createdAt) || updatedAt,
		updatedAt
	}
}

/** A web link to a thread. T3 Code gives a Markdown link to a `t3-thread://` address, which a browser cannot open. */
function normalizeThreadLink(rawLink: unknown, envId: string, threadId: string): string {
	const fallback = `https://app.t3.codes/threads/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`
	if (typeof rawLink !== 'string') return fallback
	let candidate = rawLink.trim()
	if (!candidate) return fallback
	const mdMatch = candidate.match(/\]\(([^)\s]+)\)\s*$/)
	if (mdMatch?.[1]) candidate = mdMatch[1].trim()
	const t3Proto = candidate.match(/^t3-thread:\/\/(?:v\d+\/)?([^/\s]+)\/([^/\s?#]+)/i)
	if (t3Proto?.[1] && t3Proto[2]) {
		return `https://app.t3.codes/threads/${encodeURIComponent(t3Proto[1])}/${encodeURIComponent(t3Proto[2])}`
	}
	if (/^(https?:|t3:)\/\//i.test(candidate)) return candidate
	return fallback
}

function extractLastAssistantExcerpt(messages: unknown): string | null {
	if (!Array.isArray(messages)) return null
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]
		if (!m || typeof m !== 'object') continue
		const msg = m as Record<string, unknown>
		const role = String(msg.role ?? '').toLowerCase()
		const type = String(msg.type ?? '').toLowerCase()
		if (role !== 'assistant' && type !== 'assistant_message') continue
		const text = typeof msg.text === 'string' ? msg.text : typeof msg.content === 'string' ? msg.content : ''
		const cleaned = text.replace(/\s+/g, ' ').trim()
		if (cleaned) return cleaned.slice(0, 600)
	}
	return null
}

function extractLatestRunRequestedAt(detail: Record<string, unknown>): number | null {
	const runs = Array.isArray(detail.recentRuns) ? detail.recentRuns : Array.isArray(detail.runs) ? detail.runs : []
	let latest = 0
	for (const r of runs) {
		if (!r || typeof r !== 'object') continue
		const rec = r as Record<string, unknown>
		const ts = parseMs(rec.requestedAt ?? rec.createdAt ?? rec.startedAt ?? rec.updatedAt)
		if (ts > latest) latest = ts
	}
	return latest > 0 ? latest : null
}

export type ReadT3Options = {
	callTool: T3McpCaller
	includeLinkedMachines: boolean
	maxThreadReadsPerPass: number
	previousThreads?: T3ThreadSummary[]
	localOnly?: boolean
	now?: () => number
}

export async function readT3CockpitSnapshot(options: ReadT3Options): Promise<T3CockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	const prevByKey = new Map<string, T3ThreadSummary>()
	for (const t of options.previousThreads ?? []) prevByKey.set(`${t.environmentId}:${t.threadId}`, t)

	const listed = await t3Environments(options.callTool, options.includeLinkedMachines && !options.localOnly)
	if (!listed.ok) return { ok: false, fetchedAt, error: listed.error, environments: [], threads: [] }
	const environments = listed.envs

	// Read local and reachable linked environments side by side so one slow machine never serializes the rest.
	const envResults = await Promise.all(
		environments
			.filter((env) => env.reachable)
			.map(async (env): Promise<T3ThreadSummary[]> => {
				const [projects, page] = await Promise.all([
					t3ProjectRepos(options.callTool, env),
					t3ThreadPage(options.callTool, env, { allProjects: true })
				])
				if (!projects.ok || !page.ok) {
					env.reachable = false
					env.error = (!projects.ok ? projects.error : !page.ok ? page.error : null) || 'Failed to list threads'
					return []
				}
				return page.rows.flatMap((t) => {
					const row = parseThreadRow(t, env, projects.repos)
					if (!row) return []
					const status = String(t.status ?? 'completed')
					const pendingBg = t.pendingBackgroundTasks
					const prev = prevByKey.get(`${row.environmentId}:${row.threadId}`) ?? prevByKey.get(`${env.id}:${row.threadId}`)
					const canReuseEnrichment = !!prev && prev.updatedAt === row.updatedAt && row.updatedAt > 0
					return [
						{
							...row,
							environmentLabel: env.label,
							isLocal: env.local,
							link: normalizeThreadLink(t.link, row.environmentId, row.threadId),
							status,
							running: isActiveStatus(status),
							snoozed: t.snoozed === true,
							blockedOnThreadWait: t.blockedOnThreadWait === true,
							pendingBackgroundTasks: Array.isArray(pendingBg) ? pendingBg.length : Number(pendingBg ?? 0) || 0,
							// Preserve prior enrichment across settles/read failures until overwritten by a fresh t3_thread_read.
							pendingRequestCount: typeof t.pendingRequestCount === 'number' ? t.pendingRequestCount : canReuseEnrichment ? prev.pendingRequestCount : null,
							branch: row.branch ?? prev?.branch ?? null,
							latestRunRequestedAt: prev?.latestRunRequestedAt ?? null,
							lastAssistantExcerpt: prev?.lastAssistantExcerpt ?? null,
							enrichedUpdatedAt: canReuseEnrichment ? (prev.enrichedUpdatedAt ?? (prev.pendingRequestCount !== null ? prev.updatedAt : null)) : null
						}
					]
				})
			})
	)
	const allThreads = envResults.flat()

	// Enrich at most `maxThreadReadsPerPass` active/unsettled or newly-updated threads sorted by updatedAt desc,
	// skipping threads whose updatedAt was already enriched.
	const limit = Math.max(0, Math.min(50, options.maxThreadReadsPerPass))
	const candidates = allThreads
		.filter((t) => {
			if (t.snoozed) return false
			const prev = prevByKey.get(`${t.environmentId}:${t.threadId}`)
			if (t.enrichedUpdatedAt && t.enrichedUpdatedAt === t.updatedAt) return false
			const movedSincePrev = !!prev && t.updatedAt > prev.updatedAt
			return !t.settled || t.running || t.pullRequests.length > 0 || (movedSincePrev && !!prev.branch)
		})
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, limit)

	await mapPool(candidates, 6, async (thread) => {
		const res = await options.callTool('t3_thread_read', {
			threadId: thread.threadId,
			limit: 6,
			maxCharsPerItem: 800,
			...(!thread.isLocal && { environmentId: thread.environmentId })
		})
		if (!res.ok) return
		const payload = res.data
		const detail = (payload.thread && typeof payload.thread === 'object' ? payload.thread : payload) as Record<string, unknown>
		if (typeof detail.pendingRequestCount === 'number') thread.pendingRequestCount = detail.pendingRequestCount
		if (typeof detail.branch === 'string' && detail.branch) thread.branch = detail.branch
		const latestRun = extractLatestRunRequestedAt(detail) ?? extractLatestRunRequestedAt(payload)
		if (latestRun) thread.latestRunRequestedAt = latestRun
		const excerpt = extractLastAssistantExcerpt(payload.items ?? detail.items ?? payload.messages ?? detail.messages)
		if (excerpt) thread.lastAssistantExcerpt = excerpt
		thread.enrichedUpdatedAt = thread.updatedAt
	})

	const localStatus = environments.find((e) => e.local)
	return {
		ok: localStatus ? localStatus.reachable : true,
		fetchedAt,
		error: localStatus && !localStatus.reachable ? localStatus.error : null,
		environments,
		threads: allThreads.sort((a, b) => b.updatedAt - a.updatedAt)
	}
}
