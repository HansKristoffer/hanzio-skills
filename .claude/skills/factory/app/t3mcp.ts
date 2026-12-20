// Reads T3 Code environments, projects, and threads through t3events.ts's shared single-token MCP session. The
// Cockpit and the Dashboard read them with the same helpers here.
import { GITHUB_PR_URL_RE, githubPrUrl, mapPool, parseMs } from './source-helpers.ts'
import { isActiveStatus } from './t3.ts'
import type { T3McpCallResult } from './t3events.ts'

export type T3ThreadPr = {
	repository: string
	number: number
	url: string
	state: string
	watching: boolean
}

/** A transient miss can recover. After this many consecutive misses, stop offering a link to the owner. */
export const MISSING_LIMIT = 3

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
	/** Canonical Linear issue URLs found in recent thread messages when 1-2 distinct issues appear (bridges threads whose title/branch omit the key). */
	linearUrls?: string[]
	/** `updatedAt` value at which `t3_thread_read` last enriched this thread, so unchanged threads skip re-reads. */
	enrichedUpdatedAt?: number | null
	pullRequests: T3ThreadPr[]
	/** Full list for context only. A link here never selects a worker for a PR. Null cursor means complete. */
	prLinks?: { count: number; urls: string[]; cursor?: string | null; retryAt?: number }
	createdAt: number
	updatedAt: number
}

export function threadPrUrls(t: T3ThreadSummary) {
	const urls = [...t.pullRequests.map((p) => p.url), ...(t.prLinks?.urls ?? [])]
	return [...new Set(urls.map(githubPrUrl).filter((u) => u !== null))]
}

/** A shift coordinator naming many tickets is not an investigation of each one. */
export function ninjaThreadKeys(t: T3ThreadSummary) {
	const text = `${t.title} ${t.branch ?? ''} ${(t.linearUrls ?? []).join(' ')}`
	return [...new Set(text.toUpperCase().match(/\bNINJ-\d+\b/g) ?? [])]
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
): Promise<{ ok: true; rows: Record<string, unknown>[]; next: number | string | null } | { ok: false; error: string }> {
	const res = await callTool('t3_thread_list', { ...envArgsOf(env), includeSubagents: false, limit: 100, ...args })
	if (!res.ok) return res
	const prev = args.cursor
	const rawNext = res.data.nextCursor
	const next =
		typeof rawNext === 'number' && rawNext > (typeof prev === 'number' ? prev : -1)
			? rawNext
			: typeof rawNext === 'string' && rawNext.trim() && rawNext !== prev
				? rawNext
				: null
	return {
		ok: true,
		rows: listOf(res.data, 'threads', 'items'),
		next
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

function safeDecodeSegment(raw: string): string {
	try {
		return decodeURIComponent(raw)
	} catch {
		return raw
	}
}

/** A web link to a thread. T3 Code can give a Markdown link or a `t3-thread://` address, which a regular browser cannot open. */
export function normalizeThreadLink(rawLink: unknown, envId?: string | null, threadId?: string | null): string | null {
	const env = typeof envId === 'string' && envId.trim() ? envId.trim() : null
	const tid = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null
	const fallback = env && tid ? `https://app.t3.codes/threads/${encodeURIComponent(env)}/${encodeURIComponent(tid)}` : null
	if (typeof rawLink !== 'string') return fallback
	let candidate = rawLink.trim()
	if (!candidate) return fallback
	const mdMatch = candidate.match(/\]\(([^)\s]+)\)\s*$/)
	if (mdMatch?.[1]) candidate = mdMatch[1].trim()
	const t3Proto = candidate.match(/^t3-thread:\/\/(?:v\d+\/)?([^/\s]+)\/([^/\s?#]+)/i)
	if (t3Proto?.[1] && t3Proto[2]) {
		return `https://app.t3.codes/threads/${encodeURIComponent(safeDecodeSegment(t3Proto[1]))}/${encodeURIComponent(safeDecodeSegment(t3Proto[2]))}`
	}
	if (/^(https?:|t3:)\/\//i.test(candidate)) return candidate
	return fallback
}

const LINEAR_ISSUE_URL_RE = /https:\/\/linear\.app\/([^/\s)]+)\/issue\/([A-Za-z][A-Za-z0-9_-]*-\d+)/gi

function extractMessageLinearUrls(messages: unknown): string[] {
	if (!Array.isArray(messages)) return []
	const byId = new Map<string, string>()
	for (const m of messages) {
		if (!m || typeof m !== 'object') continue
		const msg = m as Record<string, unknown>
		const text = typeof msg.text === 'string' ? msg.text : typeof msg.content === 'string' ? msg.content : ''
		if (!text) continue
		for (const match of text.matchAll(LINEAR_ISSUE_URL_RE)) {
			const ws = match[1]
			const id = match[2]?.toUpperCase()
			if (!ws || !id || byId.has(id)) continue
			byId.set(id, `https://linear.app/${ws}/issue/${id}`)
			if (byId.size > 2) return []
		}
	}
	return [...byId.values()]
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
	/** Local thread IDs that must stay present even when older than the paginated list window (e.g. open Factory issues). */
	requiredThreadIds?: string[]
	maxPages?: number
	lookbackMs?: number
	localOnly?: boolean
	now?: () => number
}

const DEFAULT_LOCAL_PAGES = 5
const DEFAULT_REMOTE_PAGES = 2
const DEFAULT_LOOKBACK_MS = 14 * 24 * 60 * 60_000

export async function readT3CockpitSnapshot(options: ReadT3Options): Promise<T3CockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	const lookbackCutoff = fetchedAt - (options.lookbackMs ?? DEFAULT_LOOKBACK_MS)
	const requiredSet = new Set((options.requiredThreadIds ?? []).filter(Boolean))
	const prevByKey = new Map<string, T3ThreadSummary>()
	for (const t of options.previousThreads ?? []) prevByKey.set(`${t.environmentId}:${t.threadId}`, t)

	const listed = await t3Environments(options.callTool, options.includeLinkedMachines && !options.localOnly)
	if (!listed.ok) return { ok: false, fetchedAt, error: listed.error, environments: [], threads: [] }
	const environments = listed.envs

	// T3's preview omits closed PRs and can even truncate open ones. Unlinking can change it without a new message.
	function trackPrLinks(t: T3ThreadSummary, count: unknown) {
		if (typeof count !== 'number' || count <= t.pullRequests.length) {
			delete t.prLinks
			return
		}
		const prev = prevByKey.get(`${t.environmentId}:${t.threadId}`)
		t.prLinks = prev?.prLinks?.count === count && t.updatedAt && t.updatedAt === prev.updatedAt &&
			t.pullRequests.length === prev.pullRequests.length && t.pullRequests.every((p, i) => p.url === prev.pullRequests[i]?.url)
			? prev.prLinks : { count, urls: [] }
	}

	function toSummary(t: Record<string, unknown>, env: T3EnvStatus, repos: Map<string, string | null>): T3ThreadSummary | null {
		const row = parseThreadRow(t, env, repos)
		if (!row) return null
		const status = String(t.status ?? 'completed')
		const pendingBg = t.pendingBackgroundTasks
		const prev = prevByKey.get(`${row.environmentId}:${row.threadId}`) ?? prevByKey.get(`${env.id}:${row.threadId}`)
		const canReuseEnrichment = !!prev && prev.updatedAt === row.updatedAt && row.updatedAt > 0
		const previousCount = canReuseEnrichment ? prev.pendingRequestCount : null
		// The list reports waitingForInput even outside the detail read budget. A reply can clear
		// it without changing updatedAt. Use an exact count when available.
		const pendingRequestCount = typeof t.pendingRequestCount === 'number' ? t.pendingRequestCount
			: t.waitingForInput === false ? 0 : t.waitingForInput === true ? previousCount || 1 : previousCount
		const thread: T3ThreadSummary = {
			...row,
			environmentLabel: env.label,
			isLocal: env.local,
			link: normalizeThreadLink(t.link, row.environmentId, row.threadId)!,
			status,
			running: isActiveStatus(status),
			snoozed: t.snoozed === true,
			blockedOnThreadWait: t.blockedOnThreadWait === true,
			pendingBackgroundTasks: Array.isArray(pendingBg) ? pendingBg.length : Number(pendingBg ?? 0) || 0,
			pendingRequestCount,
			branch: row.branch ?? prev?.branch ?? null,
			latestRunRequestedAt: prev?.latestRunRequestedAt ?? null,
			lastAssistantExcerpt: prev?.lastAssistantExcerpt ?? null,
			...(prev?.linearUrls?.length ? { linearUrls: prev.linearUrls } : {}),
			enrichedUpdatedAt: canReuseEnrichment ? prev.enrichedUpdatedAt ?? null : null
		}
		trackPrLinks(thread, t.pullRequestCount)
		return thread
	}

	function applyThreadDetail(thread: T3ThreadSummary, payload: Record<string, unknown>) {
		const detail = (payload.thread && typeof payload.thread === 'object' ? payload.thread : payload) as Record<string, unknown>
		const activeWork = payload.activeWork && typeof payload.activeWork === 'object' ? (payload.activeWork as Record<string, unknown>) : null
		if (typeof detail.pendingRequestCount === 'number') thread.pendingRequestCount = detail.pendingRequestCount
		else if (typeof activeWork?.pendingRequestCount === 'number') thread.pendingRequestCount = activeWork.pendingRequestCount
		if (typeof detail.branch === 'string' && detail.branch) thread.branch = detail.branch
		if (typeof detail.status === 'string' && detail.status) {
			thread.status = detail.status
			thread.running = isActiveStatus(detail.status)
		}
		if (typeof detail.settled === 'boolean') thread.settled = detail.settled
		if (typeof detail.snoozed === 'boolean') thread.snoozed = detail.snoozed
		if (typeof detail.link === 'string' && detail.link) {
			thread.link = normalizeThreadLink(detail.link, thread.environmentId, thread.threadId) ?? thread.link
		}
		if (Array.isArray(detail.pullRequests) && detail.pullRequests.length) {
			thread.pullRequests = normalizePrs(detail.pullRequests)
		}
		if (detail.pullRequestCount !== undefined || thread.prLinks) trackPrLinks(thread, detail.pullRequestCount ?? thread.prLinks?.count)
		const latestRun = extractLatestRunRequestedAt(detail) ?? extractLatestRunRequestedAt(payload)
		if (latestRun) thread.latestRunRequestedAt = latestRun
		const msgs = payload.items ?? detail.items ?? payload.messages ?? detail.messages
		const excerpt = extractLastAssistantExcerpt(msgs)
		if (excerpt) thread.lastAssistantExcerpt = excerpt
		const linearUrls = extractMessageLinearUrls(msgs)
		if (linearUrls.length) thread.linearUrls = linearUrls
		thread.enrichedUpdatedAt = thread.updatedAt
	}

	// Read local and reachable linked environments side by side so one slow machine never serializes the rest.
	const envResults = await Promise.all(
		environments
			.filter((env) => env.reachable)
			.map(async (env): Promise<T3ThreadSummary[]> => {
				const maxPages = Math.max(1, options.maxPages ?? (env.local ? DEFAULT_LOCAL_PAGES : DEFAULT_REMOTE_PAGES))
				const [projects, firstPage] = await Promise.all([
					t3ProjectRepos(options.callTool, env),
					t3ThreadPage(options.callTool, env, { allProjects: true })
				])
				if (!projects.ok || !firstPage.ok) {
					env.reachable = false
					env.error = (!projects.ok ? projects.error : !firstPage.ok ? firstPage.error : null) || 'Failed to list threads'
					return []
				}
				const byId = new Map<string, T3ThreadSummary>()
				const ingest = (rows: Record<string, unknown>[]) => {
					let oldest = Infinity
					for (const t of rows) {
						const summary = toSummary(t, env, projects.repos)
						if (!summary) continue
						if (!byId.has(summary.threadId)) byId.set(summary.threadId, summary)
						if (summary.updatedAt > 0 && summary.updatedAt < oldest) oldest = summary.updatedAt
					}
					return oldest
				}
				let oldest = ingest(firstPage.rows)
				let cursor = firstPage.next
				const seenCursors = new Set<number | string>()
				for (let p = 1; p < maxPages && cursor !== null && !seenCursors.has(cursor) && oldest >= lookbackCutoff; p++) {
					seenCursors.add(cursor)
					const page = await t3ThreadPage(options.callTool, env, { allProjects: true, cursor })
					if (!page.ok || !page.rows.length) break
					oldest = Math.min(oldest, ingest(page.rows))
					cursor = page.next
				}
				// Ensure open Factory issue threads stay linked even if they scrolled past the paginated window.
				if (env.local && requiredSet.size) {
					const missing = [...requiredSet].filter((id) => !byId.has(id)).slice(0, 25)
					await mapPool(missing, 6, async (threadId) => {
						const res = await options.callTool('t3_thread_read', { threadId, limit: 6, maxCharsPerItem: 800 })
						if (!res.ok) {
							const prev = prevByKey.get(`${env.id}:${threadId}`)
							if (prev) byId.set(threadId, prev)
							return
						}
						const detail = (res.data.thread && typeof res.data.thread === 'object' ? res.data.thread : res.data) as Record<string, unknown>
						const summary = toSummary({ ...detail, threadId }, env, projects.repos)
						if (!summary) return
						applyThreadDetail(summary, res.data)
						byId.set(threadId, summary)
					})
				}
				return [...byId.values()]
			})
	)
	const allThreads = envResults.flat()

	// Enrich at most `maxThreadReadsPerPass` active/unsettled, required, or newly-updated threads sorted by priority and updatedAt desc,
	// skipping threads whose updatedAt was already enriched.
	const limit = Math.max(0, Math.min(50, options.maxThreadReadsPerPass))
	const recentCutoff = fetchedAt - 72 * 60 * 60_000
	const required = (t: T3ThreadSummary) => t.isLocal && requiredSet.has(t.threadId)
	const isPriority = (t: T3ThreadSummary) => !!t.pendingRequestCount || !t.settled || t.running || t.pullRequests.length > 0 || required(t)
	const tickets = new Set(allThreads.filter((t) => [1, 2].includes(ninjaThreadKeys(t).length)))
	// A release check may share only the repository and a PR with the investigation.
	const repos = new Set(allThreads.filter((t) => required(t) || tickets.has(t)).map((t) => t.repo).filter(Boolean))
	const missingLinks = (t: T3ThreadSummary) => t.prLinks && t.prLinks.cursor !== null && (t.prLinks.retryAt ?? 0) <= fetchedAt &&
		(required(t) || tickets.has(t) || repos.has(t.repo))
	const reserved = Math.min(allThreads.filter(missingLinks).length, Math.round(limit / 3))
	const candidates = allThreads
		.filter((t) => {
			if (t.snoozed) return false
			const prev = prevByKey.get(`${t.environmentId}:${t.threadId}`)
			if (t.enrichedUpdatedAt && t.enrichedUpdatedAt === t.updatedAt) return false
			const movedSincePrev = !!prev && t.updatedAt > prev.updatedAt
			const recentUnbranched = !t.branch && !prev?.branch && t.updatedAt >= recentCutoff
			return isPriority(t) || (movedSincePrev && !!prev.branch) || recentUnbranched
		})
		.sort((a, b) => Number(isPriority(b)) - Number(isPriority(a)) || b.updatedAt - a.updatedAt)
		.slice(0, limit - reserved)

	await mapPool(candidates, 6, async (thread) => {
		const res = await options.callTool('t3_thread_read', {
			threadId: thread.threadId,
			limit: 6,
			maxCharsPerItem: 800,
			...(!thread.isLocal && { environmentId: thread.environmentId })
		})
		if (!res.ok) return
		applyThreadDetail(thread, res.data)
	})

	// Share the detail budget. Resume one page per thread per refresh, with a cooldown on older T3 versions.
	const gaps = allThreads.filter(missingLinks).sort((a, b) => Number(required(b)) - Number(required(a)) ||
		Number(tickets.has(b)) - Number(tickets.has(a)) || b.updatedAt - a.updatedAt)
	await mapPool(gaps.slice(0, limit - candidates.length), 4, async (thread) => {
		const links = thread.prLinks!
		const res = await options.callTool('list_thread_pull_requests', {
			threadId: thread.threadId, ...(!thread.isLocal && { environmentId: thread.environmentId }),
			...(links.cursor && { cursor: links.cursor })
		})
		if (!res.ok || !Array.isArray(res.data.pullRequests)) {
			thread.prLinks = { ...links, retryAt: fetchedAt + 5 * 60_000 }
			return
		}
		const urls = new Set(links.urls)
		for (const pr of listOf(res.data, 'pullRequests')) {
			const url = typeof pr.url === 'string' && githubPrUrl(pr.url)
			if (url) urls.add(url)
		}
		const next = res.data.nextCursor
		const more = typeof next === 'string' && next && next !== links.cursor && (!links.cursor || urls.size > links.urls.length)
		thread.prLinks = { count: links.count, urls: [...urls], cursor: more ? next : null }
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
