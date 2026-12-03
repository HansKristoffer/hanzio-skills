// Reads T3 Code environments, projects, and threads through t3events.ts's shared single-token MCP session.
import type { T3McpCallResult } from './t3events.ts'

const ENDED = new Set(['completed', 'interrupted', 'failed', 'error', 'stopped'])

export type T3LinkedEnv = {
	environmentId: string
	label: string
	status: string
	lastError: string | null
}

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

function parseMs(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (typeof value === 'string' && value.trim()) {
		const parsed = Date.parse(value)
		if (Number.isFinite(parsed)) return parsed
	}
	return 0
}

function normalizeRepo(raw: unknown): string | null {
	if (!raw || typeof raw !== 'object') return null
	const obj = raw as Record<string, unknown>
	const key = typeof obj.canonicalKey === 'string' ? obj.canonicalKey : typeof obj.slug === 'string' ? obj.slug : ''
	const m = key.match(/([^/:]+)\/([^/]+?)(?:\.git)?$/)
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

function normalizePrs(raw: unknown): T3ThreadPr[] {
	if (!Array.isArray(raw)) return []
	const out: T3ThreadPr[] = []
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue
		const p = item as Record<string, unknown>
		const url = typeof p.url === 'string' ? p.url : ''
		const repoRaw = typeof p.repository === 'string' ? p.repository : typeof p.repo === 'string' ? p.repo : ''
		const urlMatch = url.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i)
		const repository = (repoRaw || (urlMatch ? `${urlMatch[1]}/${urlMatch[2]}` : '')).toLowerCase()
		const number = Number(p.number ?? (urlMatch ? urlMatch[3] : 0))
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

/**
 * A web link to the thread. T3 Code gives one for this machine's threads, but for a linked machine's threads it
 * gives a Markdown link to a `t3-thread://` address, which a browser cannot open.
 */
export function threadLink(raw: unknown, environmentId: string, threadId: string): string {
	const text = typeof raw === 'string' ? raw.trim() : ''
	const url = text.match(/^\[[^\]]*\]\((.+)\)$/)?.[1] ?? text
	if (/^https?:\/\//i.test(url)) return url
	return `https://app.t3.codes/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`
}

function extractMcpPayload(data: unknown): Record<string, unknown> {
	if (!data || typeof data !== 'object') return {}
	const d = data as Record<string, unknown>
	if (d.structuredContent && typeof d.structuredContent === 'object') return d.structuredContent as Record<string, unknown>
	if (Array.isArray(d.content)) {
		for (const item of d.content) {
			if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'text') {
				const txt = (item as Record<string, unknown>).text
				if (typeof txt === 'string') {
					try {
						const parsed = JSON.parse(txt)
						if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
					} catch {
						// Non-JSON text content block; keep checking remaining blocks.
					}
				}
			}
		}
	}
	return d
}

function extractLastAssistantExcerpt(messages: unknown): string | null {
	if (!Array.isArray(messages)) return null
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]
		if (!m || typeof m !== 'object') continue
		const msg = m as Record<string, unknown>
		if (String(msg.role ?? '').toLowerCase() !== 'assistant') continue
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
	for (const t of options.previousThreads ?? []) {
		prevByKey.set(`${t.environmentId}:${t.threadId}`, t)
	}

	const envRes = await options.callTool('t3_environment_links', {})
	if (!envRes.ok) {
		return {
			ok: false,
			fetchedAt,
			error: envRes.error,
			environments: [],
			threads: []
		}
	}

	const envPayload = extractMcpPayload(envRes.data)
	// T3 Code names this machine with a top-level `environmentId`; thread links need it, so `local` is a last resort.
	const localEnvId = String(
		(envPayload.local as Record<string, unknown> | undefined)?.environmentId ?? envPayload.localEnvironmentId ?? envPayload.environmentId ?? 'local'
	)
	const localLabel = String((envPayload.local as Record<string, unknown> | undefined)?.label ?? envPayload.localLabel ?? 'This machine')

	const rawLinks = Array.isArray(envPayload.links)
		? envPayload.links
		: Array.isArray(envPayload.environments)
			? envPayload.environments
			: []

	const environments: T3EnvStatus[] = [{ id: localEnvId, label: localLabel, local: true, reachable: true, error: null }]
	const targetEnvs: { id: string; label: string; local: boolean }[] = [{ id: localEnvId, label: localLabel, local: true }]

	if (options.includeLinkedMachines && !options.localOnly) {
		for (const item of rawLinks) {
			if (!item || typeof item !== 'object') continue
			const link = item as Record<string, unknown>
			const id = String(link.environmentId ?? link.id ?? '').trim()
			if (!id || id === localEnvId) continue
			const label = String(link.label ?? link.name ?? id).trim()
			const status = String(link.status ?? '').toLowerCase()
			const reachable = status === 'reachable' || status === 'connected' || status === 'online' || link.reachable === true
			const lastError = typeof link.lastError === 'string' && link.lastError ? link.lastError : reachable ? null : `Environment is ${status || 'unreachable'}`
			environments.push({ id, label, local: false, reachable, error: lastError })
			if (reachable) targetEnvs.push({ id, label, local: false })
		}
	}

	const allThreads: T3ThreadSummary[] = []
	for (const env of targetEnvs) {
		const envArgs = env.local ? {} : { environmentId: env.id }
		const [projRes, listRes] = await Promise.all([
			options.callTool('t3_project_list', envArgs),
			// Outside a thread, T3 Code lists nothing without a project or `allProjects`.
			options.callTool('t3_thread_list', { ...envArgs, allProjects: true, limit: 100 })
		])

		if (!projRes.ok || !listRes.ok) {
			const entry = environments.find((e) => e.id === env.id)
			if (entry) {
				entry.reachable = false
				entry.error = (!projRes.ok ? projRes.error : !listRes.ok ? listRes.error : null) || 'Failed to list threads'
			}
			continue
		}

		const projPayload = extractMcpPayload(projRes.data)
		const projects = Array.isArray(projPayload.projects) ? projPayload.projects : Array.isArray(projPayload.items) ? projPayload.items : []
		const repoByProject = new Map<string, string | null>()
		for (const p of projects) {
			if (!p || typeof p !== 'object') continue
			const rec = p as Record<string, unknown>
			const pid = String(rec.projectId ?? rec.id ?? '')
			if (pid) repoByProject.set(pid, normalizeRepo(rec.repositoryIdentity ?? rec.repository))
		}

		const listPayload = extractMcpPayload(listRes.data)
		const rawThreads = Array.isArray(listPayload.threads) ? listPayload.threads : Array.isArray(listPayload.items) ? listPayload.items : []
		for (const item of rawThreads) {
			if (!item || typeof item !== 'object') continue
			const t = item as Record<string, unknown>
			if (t.parentThreadId) continue
			const threadId = String(t.threadId ?? t.id ?? '')
			if (!threadId) continue
			const projectId = String(t.projectId ?? '')
			const status = String(t.status ?? 'completed')
			const updatedAt = parseMs(t.updatedAt ?? t.lastActivityAt)
			const createdAt = parseMs(t.createdAt) || updatedAt
			const pendingBg = t.pendingBackgroundTasks
			const prev = prevByKey.get(`${env.id}:${threadId}`)
			const canReuseEnrichment = !!prev && prev.updatedAt === updatedAt && updatedAt > 0
			const envIdVal = String(t.environmentId ?? env.id)
			const link = threadLink(t.link, envIdVal, threadId)
			const pullRequests = normalizePrs(t.pullRequests)
			const repoFromPr = pullRequests[0]?.repository ?? null

			allThreads.push({
				environmentId: envIdVal,
				environmentLabel: env.label,
				isLocal: env.local,
				threadId,
				projectId,
				repo: repoByProject.get(projectId) ?? repoFromPr,
				title: String(t.title ?? '').trim() || 'Untitled thread',
				link,
				status,
				running: !ENDED.has(status),
				settled: t.settled === true,
				snoozed: t.snoozed === true,
				pinned: t.pinned === true,
				blockedOnThreadWait: t.blockedOnThreadWait === true,
				pendingBackgroundTasks: Array.isArray(pendingBg) ? pendingBg.length : Number(pendingBg ?? 0) || 0,
				pendingRequestCount:
					typeof t.pendingRequestCount === 'number'
						? t.pendingRequestCount
						: canReuseEnrichment
							? prev.pendingRequestCount
							: null,
				branch: typeof t.branch === 'string' ? t.branch : canReuseEnrichment ? prev.branch : null,
				latestRunRequestedAt: canReuseEnrichment ? prev.latestRunRequestedAt : null,
				lastAssistantExcerpt: canReuseEnrichment ? prev.lastAssistantExcerpt : null,
				pullRequests,
				createdAt,
				updatedAt
			})
		}
	}

	// Enrich at most `maxThreadReadsPerPass` unsettled/active threads sorted by updatedAt desc,
	// skipping threads whose updatedAt matches the previously cached enrichment.
	const limit = Math.max(0, Math.min(50, options.maxThreadReadsPerPass))
	const candidates = allThreads
		.filter((t) => {
			if (t.snoozed) return false
			const prev = prevByKey.get(`${t.environmentId}:${t.threadId}`)
			if (prev && prev.updatedAt === t.updatedAt && prev.updatedAt > 0 && prev.pendingRequestCount !== null) return false
			return !t.settled || t.running || t.pullRequests.length > 0
		})
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, limit)

	await Promise.all(
		candidates.map(async (thread) => {
			const args: Record<string, unknown> = { threadId: thread.threadId, limit: 6 }
			if (!thread.isLocal) args.environmentId = thread.environmentId
			const res = await options.callTool('t3_thread_read', args)
			if (!res.ok) return
			const payload = extractMcpPayload(res.data)
			const detail = (payload.thread && typeof payload.thread === 'object' ? payload.thread : payload) as Record<string, unknown>
			if (typeof detail.pendingRequestCount === 'number') thread.pendingRequestCount = detail.pendingRequestCount
			if (typeof detail.branch === 'string' && detail.branch) thread.branch = detail.branch
			const latestRun = extractLatestRunRequestedAt(detail) ?? extractLatestRunRequestedAt(payload)
			if (latestRun) thread.latestRunRequestedAt = latestRun
			const excerpt = extractLastAssistantExcerpt(payload.messages ?? detail.messages)
			if (excerpt) thread.lastAssistantExcerpt = excerpt
		})
	)

	const localStatus = environments.find((e) => e.local)
	return {
		ok: localStatus ? localStatus.reachable : true,
		fetchedAt,
		error: localStatus && !localStatus.reachable ? localStatus.error : null,
		environments,
		threads: allThreads.sort((a, b) => b.updatedAt - a.updatedAt)
	}
}
