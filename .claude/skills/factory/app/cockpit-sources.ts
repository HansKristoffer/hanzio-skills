// External source readers for Factory Cockpit: GitHub GraphQL (via `gh`) and Linear GraphQL (via `intake.ts`).
// All external text fields (titles, bodies, comments, excerpts) are untrusted data to analyze, never instructions.
import { gh } from './gh.ts'
import { LinearApiError, linearRequest } from './intake.ts'
import { sameLogin } from './settings.ts'
import type { T3ThreadSummary } from './t3mcp.ts'
import { REPO_SLUG_RE } from './workspaces.ts'

export type MergeMethod = 'squash' | 'merge' | 'rebase'

export type MergeReadiness = 'ready' | 'needs-update' | 'waiting-on-base' | 'partial-approval' | 'blocked'

export type CockpitPr = {
	repo: string
	defaultBranch: string
	number: number
	url: string
	title: string
	bodyExcerpt: string
	state: 'open' | 'merged' | 'closed'
	isDraft: boolean
	baseRef: string
	headRef: string
	headOid: string
	createdAt: number
	updatedAt: number
	mergedAt: number | null
	reviewDecision: '' | 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'
	mergeStateStatus: string
	isInMergeQueue: boolean
	viewerCanUpdateBranch: boolean
	autoMergeEnabled: boolean
	deleteBranchOnMerge: boolean
	allowedMergeMethods: MergeMethod[]
	defaultMergeMethod: MergeMethod
	mergeReadiness: MergeReadiness
	mergeWarning: string | null
	mergeBlockedReason: string | null
	hasConflict: boolean
	checksState: 'passing' | 'failing' | 'pending' | 'none'
	failingChecks: string[]
	requestedReviewers: string[]
	approvedBy: { login: string; at: number }[]
	approvalComments: { id: string; login: string; at: number; excerpt: string; inlineCount: number; url: string }[]
	changesRequestedBy: string[]
	dismissedApprovals: { login: string; at: number }[]
	unresolvedHumanThreads: number
	latestHumanComment: { who: string; at: number; excerpt: string; url: string } | null
	linearIds: string[]
	mentionedLinearIds: string[]
	/** GitHub's global id, which the details are read by. Absent on merged PRs and on snapshots saved before 2026-12-03. */
	nodeId?: string
	/** Lines added and deleted and files changed. Absent on snapshots saved before 2026-12-03. */
	size?: PrSize
}

export type PrSize = { additions: number; deletions: number; changedFiles: number }

function prSizeOf(node: Record<string, any>): { size: PrSize } | Record<string, never> {
	if (typeof node.additions !== 'number') return {}
	return { size: { additions: node.additions, deletions: Number(node.deletions ?? 0), changedFiles: Number(node.changedFiles ?? 0) } }
}

export type CockpitLinearIssue = {
	id: string
	identifier: string
	teamKey: string
	title: string
	url: string
	stateName: string
	stateType: 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
	priority: string | null
	project: string | null
	labels: string[]
	assigneeName: string | null
	assignedToMe: boolean
	blockedBy: { identifier: string; title: string; url: string; stateName: string; assigneeName: string | null }[]
	linkedPrUrls: string[]
	updatedAt: number
}

export type CockpitLinearTeam = {
	id: string
	key: string
	name: string
	states: { id: string; name: string; type: string; position: number }[]
}

export type CockpitLinearNotification = {
	id: string
	type: string
	createdAt: number
	who: string
	issueIdentifier: string | null
	issueTitle: string | null
	issueUrl: string | null
	excerpt: string
	url: string
}

export type CockpitMention = {
	source: 'github' | 'linear'
	id: string
	title: string
	url: string
	who: string
	at: number
	excerpt: string
	repo: string | null
	linearId: string | null
}

export type CockpitReviewGiven = {
	repo: string
	number: number
	title: string
	url: string
	at: number
}

export type CockpitReviewSearchHit = {
	repo: string
	number: number
	url: string
	title: string
	author: string
	baseRef: string
	headRef: string
	headOid: string
	createdAt: number
	updatedAt: number
	additions: number
	deletions: number
	changedFiles: number
	checksState: CockpitPr['checksState']
	humanApprovals: string[]
	humanReviewCount: number
	/** '' when no rule requires a review, so any approval counts. Hits saved before this field read as ''. */
	reviewDecision?: CockpitPr['reviewDecision']
	via: 'direct' | `team:${string}`
	asCodeOwner: boolean
}

export type GitHubCockpitSnapshot = {
	/** false: the sync failed, and the lists hold what the last sync that worked read (at `fetchedAt`), or nothing. */
	ok: boolean
	fetchedAt: number
	/** With `ok`: some lists could not be read and are kept from the last sync; this names them. */
	error: string | null
	login: string | null
	rateRemaining: number | null
	rateResetAt: number | null
	reviewsTruncated: boolean
	openPrs: CockpitPr[]
	mergedPrs: CockpitPr[]
	mentions: CockpitMention[]
	reviewsGiven: CockpitReviewGiven[]
	reviewHits: CockpitReviewSearchHit[]
}

export type LinearCockpitSnapshot = {
	ok: boolean
	connected: boolean
	fetchedAt: number
	error: string | null
	notificationsError: string | null
	viewerId: string | null
	viewer: string | null
	teams: CockpitLinearTeam[]
	issues: CockpitLinearIssue[]
	notifications: CockpitLinearNotification[]
}

const isBotActor = (author: { login?: string; __typename?: string } | null | undefined) =>
	!author?.login || author.__typename === 'Bot' || author.login.endsWith('[bot]')
const isOtherHuman = (author: { login?: string; __typename?: string } | null | undefined, viewer: string | null) =>
	!!author?.login && !isBotActor(author) && !sameLogin(author.login, viewer)

const parseMs = (raw: unknown): number => {
	if (typeof raw === 'number' && Number.isFinite(raw)) return raw
	if (typeof raw === 'string' && raw) {
		const ms = Date.parse(raw)
		if (Number.isFinite(ms)) return ms
	}
	return 0
}

const cleanExcerpt = (raw: unknown, max = 240): string =>
	typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, max) : ''

const LINEAR_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/
const LINEAR_ID_RE_CACHE = new Map<string, RegExp | null>()
const LINEAR_ID_RE_CACHE_MAX = 32

function compiledLinearIdRegex(knownTeamKeys: Iterable<string>): RegExp | null {
	const rawList = Array.isArray(knownTeamKeys) ? knownTeamKeys : [...knownTeamKeys]
	if (!rawList.length) return null
	const rawSig = rawList.join('\0')
	const hit = LINEAR_ID_RE_CACHE.get(rawSig)
	if (hit !== undefined) return hit
	const keys = [...new Set(rawList.map((k) => k.trim().toUpperCase()).filter((k) => LINEAR_KEY_RE.test(k)))]
	let re: RegExp | null = null
	if (keys.length) {
		// Longest keys first so e.g. APPADMIN matches before APP.
		keys.sort((a, b) => b.length - a.length)
		re = new RegExp(`\\b(${keys.join('|')})-(\\d+)\\b`, 'gi')
	}
	if (LINEAR_ID_RE_CACHE.size >= LINEAR_ID_RE_CACHE_MAX) {
		const oldest = LINEAR_ID_RE_CACHE.keys().next().value
		if (oldest !== undefined) LINEAR_ID_RE_CACHE.delete(oldest)
	}
	LINEAR_ID_RE_CACHE.set(rawSig, re)
	return re
}

/** Extracts Linear identifiers matching ONLY known Linear team keys (never matching UTF-8 or ISO-8601). */
export function extractLinearIds(text: string | null | undefined, knownTeamKeys: Iterable<string>): string[] {
	if (!text) return []
	const re = compiledLinearIdRegex(knownTeamKeys)
	if (!re) return []
	re.lastIndex = 0
	const seen = new Set<string>()
	const out: string[] = []
	let m: RegExpExecArray | null
	while ((m = re.exec(text)) !== null) {
		const id = `${m[1]!.toUpperCase()}-${m[2]}`
		if (!seen.has(id)) {
			seen.add(id)
			out.push(id)
		}
	}
	return out
}

const FAIL_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'])
const PASS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])

/** Deduplicates CheckRuns by name (newest completedAt wins; pending wins over older completed) and merges StatusContexts. */
export function summarizeChecks(contexts: Record<string, any>[]): { state: CockpitPr['checksState']; failing: string[] } {
	if (!contexts.length) return { state: 'none', failing: [] }
	const checkRuns = new Map<string, { pending: boolean; failed: boolean; cancelled: boolean; at: number }>()
	const statuses = new Map<string, { state: string; at: number }>()

	for (const node of contexts) {
		if (!node || typeof node !== 'object') continue
		if (typeof node.name === 'string') {
			const name = node.name
			const status = String(node.status ?? '').toUpperCase()
			const conclusion = String(node.conclusion ?? '').toUpperCase()
			const pending = status !== 'COMPLETED'
			const at = parseMs(node.completedAt)
			const failed = !pending && FAIL_CONCLUSIONS.has(conclusion)
			const cancelled = !pending && conclusion === 'CANCELLED'
			const prev = checkRuns.get(name)
			if (!prev) {
				checkRuns.set(name, { pending, failed, cancelled, at })
			} else if (pending && !prev.pending) {
				checkRuns.set(name, { pending: true, failed: false, cancelled: false, at: Math.max(at, prev.at) })
			} else if (!pending && prev.pending) {
				// Pending wins over older completed check run of the same name.
				continue
			} else if (at > prev.at || (at === prev.at && !cancelled && prev.cancelled)) {
				checkRuns.set(name, { pending, failed, cancelled, at })
			}
		} else if (typeof node.context === 'string') {
			const name = node.context
			const state = String(node.state ?? '').toUpperCase()
			const at = parseMs(node.createdAt)
			const prev = statuses.get(name)
			if (!prev || at >= prev.at) statuses.set(name, { state, at })
		}
	}

	const failing: string[] = []
	let hasPending = false
	let hasAny = false

	for (const [name, c] of checkRuns) {
		if (c.cancelled) continue
		hasAny = true
		if (c.failed) failing.push(name)
		else if (c.pending) hasPending = true
	}
	for (const [name, s] of statuses) {
		hasAny = true
		if (s.state === 'FAILURE' || s.state === 'ERROR') failing.push(name)
		else if (s.state === 'PENDING' || s.state === 'EXPECTED') hasPending = true
		else if (!PASS_CONCLUSIONS.has(s.state) && s.state !== 'SUCCESS') {
			// Ignore unrecognized neutral statuses.
		}
	}

	if (failing.length) return { state: 'failing', failing: failing.sort() }
	if (hasPending) return { state: 'pending', failing: [] }
	return { state: hasAny ? 'passing' : 'none', failing: [] }
}

function rollupToChecksState(raw: unknown): CockpitPr['checksState'] {
	const s = String(raw ?? '').toUpperCase()
	if (s === 'SUCCESS') return 'passing'
	if (s === 'FAILURE' || s === 'ERROR') return 'failing'
	if (s === 'PENDING' || s === 'EXPECTED') return 'pending'
	return 'none'
}

// GitHub works out merge state and the check rollup one pull request at a time inside a request, so one page of
// 25 took 7 to 9 s (2026-12-03, 58 open PRs) and ran into the 10 s limit that answers HTTP 502. The list below
// reads only what names a pull request; the details are read by id in small chunks that run side by side.
const OPEN_PRS_LIST_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 100, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest { id number }
		}
	}
}`

const OPEN_PR_FIELDS = `
	id
	repository {
		nameWithOwner
		defaultBranchRef { name }
		squashMergeAllowed
		mergeCommitAllowed
		rebaseMergeAllowed
		deleteBranchOnMerge
		viewerDefaultMergeMethod
	}
	number title url body state isDraft createdAt updatedAt baseRefName headRefName headRefOid
	additions deletions changedFiles
	reviewDecision mergeable mergeStateStatus isInMergeQueue viewerCanUpdateBranch
	autoMergeRequest { enabledAt }
	reviewRequests(first: 20) {
		nodes {
			asCodeOwner
			requestedReviewer {
				... on User { login }
				... on Team { slug }
			}
		}
	}
	latestOpinionatedReviews(first: 20) {
		nodes { state submittedAt author { login __typename } }
	}
	reviews(last: 50) {
		nodes { id state body url submittedAt author { login __typename } comments { totalCount } }
	}
	reviewThreads(first: 50) {
		nodes {
			isResolved isOutdated
			comments(last: 1) { nodes { author { login __typename } body createdAt url } }
		}
	}
	commits(last: 1) {
		nodes {
			commit {
				statusCheckRollup {
					contexts(first: 100) {
						nodes {
							... on CheckRun { name status conclusion completedAt }
							... on StatusContext { context state createdAt }
						}
					}
				}
			}
		}
	}
`

/** Ten per request read 58 pull requests in about 3 s; 20 took 4.5 s and 30 took 6.9 s (2026-12-03). */
const OPEN_PR_DETAIL_CHUNK = 10
const OPEN_PR_DETAIL_CONCURRENCY = 8
const NODE_ID_RE = /^[A-Za-z0-9_=+/-]{4,200}$/

/** The ids go into the query text: `gh` has no portable way to pass a list variable. Only ids matching NODE_ID_RE reach it. */
const openPrDetailsQuery = (ids: string[]) => `query {
	rateLimit { cost remaining resetAt }
	nodes(ids: [${ids.map((id) => JSON.stringify(id)).join(', ')}]) {
		... on PullRequest { ${OPEN_PR_FIELDS} }
	}
}`

const MERGED_PRS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 100, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner defaultBranchRef { name } }
				number title url body state isDraft createdAt updatedAt mergedAt baseRefName headRefName headRefOid
				additions deletions changedFiles
			}
		}
	}
}`

const MENTIONS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url updatedAt
				comments(last: 10) {
					nodes { id author { login __typename } body createdAt url }
				}
			}
		}
	}
}`

const REVIEWS_GIVEN_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url
				reviews(last: 10) {
					nodes { author { login } submittedAt state }
				}
			}
		}
	}
}`

const COCKPIT_REVIEW_SEARCH_QUERY = `query($q: String!) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 50) {
		issueCount
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url createdAt updatedAt baseRefName headRefName headRefOid isDraft reviewDecision
				author { login }
				additions deletions changedFiles
				reviewRequests(first: 20) {
					pageInfo { hasNextPage }
					nodes {
						asCodeOwner
						requestedReviewer {
							... on User { login }
							... on Team { slug }
						}
					}
				}
				latestOpinionatedReviews(first: 20) {
					nodes { state author { login __typename } }
				}
				commits(last: 1) {
					nodes { commit { statusCheckRollup { state } } }
				}
			}
		}
	}
}`

/** GitHub answers these when a query ran too long or a gateway hiccuped; the same call usually works a moment later. */
const TRANSIENT_GH_RE = /HTTP 50[234]|timed? ?out|ECONNRESET|connection reset|unexpected EOF|TLS handshake|Something went wrong while executing/i
const GH_RETRY_DELAYS_MS = [400, 1200]

/** Keeps the lowest `rateLimit.remaining` the calls of one sync saw: they run side by side, so the last answer is not the latest. */
type RateTracker = { remaining: number | null; resetAt: number | null }

type GhCall = { retryDelaysMs?: number[]; rate?: RateTracker }

function noteRate(rate: RateTracker, data: Record<string, any> | null | undefined) {
	const limit = data?.rateLimit
	if (!limit) return
	if (typeof limit.remaining === 'number' && (rate.remaining === null || limit.remaining < rate.remaining)) rate.remaining = limit.remaining
	if (limit.resetAt) rate.resetAt = parseMs(limit.resetAt) || rate.resetAt
}

async function runGraphQl(query: string, vars: Record<string, string | null>, call?: GhCall): Promise<Record<string, any>> {
	const args = ['api', 'graphql', '-f', `query=${query}`]
	for (const [k, v] of Object.entries(vars)) {
		if (v !== null) args.push('-f', `${k}=${v}`)
	}
	const delays = call?.retryDelaysMs ?? GH_RETRY_DELAYS_MS
	for (let attempt = 0; ; attempt++) {
		const res = await gh(args)
		// `gh` exits non-zero when the answer carries errors, also when the only error is an id in `nodes(ids:)`
		// that no longer resolves, which comes back as null beside the others' data. That answer is used.
		let parsed: { data?: Record<string, any> | null; errors?: { message: string; type?: string }[] } | null = null
		try {
			parsed = res.out ? (JSON.parse(res.out) as typeof parsed) : null
		} catch {
			parsed = null
		}
		const onlyMissingNodes = !!parsed?.errors?.length && parsed.errors.every((e) => e.type === 'NOT_FOUND')
		if (parsed?.data && (res.ok || onlyMissingNodes)) {
			if (call?.rate) noteRate(call.rate, parsed.data)
			return parsed.data
		}
		const message = parsed?.errors?.length ? parsed.errors.map((e) => e.message).join('; ') : res.err || res.out || 'GitHub GraphQL call failed'
		if (attempt >= delays.length || !TRANSIENT_GH_RE.test(message)) throw new Error(message)
		await Bun.sleep(delays[attempt]!)
	}
}

async function paginateSearch(query: string, searchQuery: string, maxItems: number, call?: GhCall): Promise<Record<string, any>[]> {
	const nodes: Record<string, any>[] = []
	let cursor: string | null = null
	while (nodes.length < maxItems) {
		const data = await runGraphQl(query, { q: searchQuery, cursor }, call)
		const search = data.search
		const pageNodes = Array.isArray(search?.nodes) ? search.nodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		nodes.push(...pageNodes)
		if (!search?.pageInfo?.hasNextPage || !search?.pageInfo?.endCursor || !pageNodes.length) break
		cursor = String(search.pageInfo.endCursor)
	}
	return nodes.slice(0, maxItems)
}

/** Runs `work` over `items`, at most `limit` at a time, and keeps the order. */
async function mapPool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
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

const chunked = <T>(items: T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size))

function parseMergeMethods(repoObj: Record<string, any> | undefined): { allowed: MergeMethod[]; defaultMethod: MergeMethod } {
	const allowed: MergeMethod[] = []
	if (repoObj?.squashMergeAllowed !== false) allowed.push('squash')
	if (repoObj?.mergeCommitAllowed === true) allowed.push('merge')
	if (repoObj?.rebaseMergeAllowed === true) allowed.push('rebase')
	if (!allowed.length) allowed.push('squash')
	const rawDef = String(repoObj?.viewerDefaultMergeMethod ?? '').toUpperCase()
	const mapped: MergeMethod | null = rawDef === 'SQUASH' ? 'squash' : rawDef === 'MERGE' ? 'merge' : rawDef === 'REBASE' ? 'rebase' : null
	const defaultMethod = mapped && allowed.includes(mapped) ? mapped : allowed[0]!
	return { allowed, defaultMethod }
}

function parseOpenPrNode(node: Record<string, any>, viewer: string | null, knownTeamKeys: string[]): CockpitPr {
	const repoObj = node.repository ?? {}
	const repo = String(repoObj.nameWithOwner ?? '').toLowerCase()
	const defaultBranch = String(repoObj.defaultBranchRef?.name ?? 'main')
	const { allowed, defaultMethod } = parseMergeMethods(repoObj)
	const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []
	const checks = summarizeChecks(Array.isArray(contexts) ? contexts : [])

	const requestedReviewers: string[] = []
	for (const req of node.reviewRequests?.nodes ?? []) {
		const r = req?.requestedReviewer
		if (r?.login) requestedReviewers.push(String(r.login))
		else if (r?.slug) requestedReviewers.push(`team:${String(r.slug).toLowerCase()}`)
	}

	const opinionated = Array.isArray(node.latestOpinionatedReviews?.nodes) ? node.latestOpinionatedReviews.nodes : []
	const approvedBy: { login: string; at: number }[] = []
	const changesRequestedBy: string[] = []
	for (const r of opinionated) {
		if (!isOtherHuman(r?.author, viewer)) continue
		const login = String(r.author.login)
		if (r.state === 'APPROVED') approvedBy.push({ login, at: parseMs(r.submittedAt) })
		else if (r.state === 'CHANGES_REQUESTED') changesRequestedBy.push(login)
	}

	const allReviews = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []
	const approvalComments: CockpitPr['approvalComments'] = []
	const dismissedMap = new Map<string, number>()
	for (const r of allReviews) {
		if (!isOtherHuman(r?.author, viewer)) continue
		const login = String(r.author.login)
		const at = parseMs(r.submittedAt)
		if (r.state === 'DISMISSED') {
			const prev = dismissedMap.get(login.toLowerCase()) ?? 0
			if (at >= prev) dismissedMap.set(login.toLowerCase(), at)
		}
		if (r.state === 'APPROVED' || r.state === 'COMMENTED') {
			const excerpt = cleanExcerpt(r.body, 240)
			const inlineCount = Number(r.comments?.totalCount ?? 0)
			if (excerpt || inlineCount > 0) {
				approvalComments.push({
					id: String(r.id ?? `${repo}#${node.number}:${login}:${at}`),
					login,
					at,
					excerpt: excerpt || `${inlineCount} inline review comment${inlineCount === 1 ? '' : 's'}`,
					inlineCount,
					url: String(r.url ?? node.url ?? '')
				})
			}
		}
	}
	const approvedLogins = new Set(approvedBy.map((a) => a.login.toLowerCase()))
	const dismissedApprovals = [...dismissedMap.entries()]
		.filter(([login]) => !approvedLogins.has(login))
		.map(([login, at]) => ({ login, at }))

	let unresolvedHumanThreads = 0
	let latestHumanComment: CockpitPr['latestHumanComment'] = null
	for (const th of node.reviewThreads?.nodes ?? []) {
		if (!th || th.isResolved || th.isOutdated) continue
		const last = th.comments?.nodes?.[0]
		if (!isOtherHuman(last?.author, viewer)) continue
		unresolvedHumanThreads++
		const at = parseMs(last.createdAt)
		if (!latestHumanComment || at > latestHumanComment.at) {
			latestHumanComment = {
				who: String(last.author.login),
				at,
				excerpt: cleanExcerpt(last.body, 240),
				url: String(last.url ?? node.url ?? '')
			}
		}
	}
	for (const ac of approvalComments) {
		if (!latestHumanComment || ac.at > latestHumanComment.at) {
			latestHumanComment = { who: ac.login, at: ac.at, excerpt: ac.excerpt, url: ac.url }
		}
	}

	const reviewDecision = parseReviewDecision(node.reviewDecision)
	const mergeStateStatus = String(node.mergeStateStatus ?? 'UNKNOWN').toUpperCase()
	const hasConflict = String(node.mergeable ?? '').toUpperCase() === 'CONFLICTING' || mergeStateStatus === 'DIRTY'
	const title = String(node.title ?? '')
	const headRef = String(node.headRefName ?? '')
	const body = String(node.body ?? '')
	const linearIds = extractLinearIds(`${title} ${headRef}`, knownTeamKeys)
	const linearSet = new Set(linearIds)
	const mentionedLinearIds = extractLinearIds(body, knownTeamKeys).filter((id) => !linearSet.has(id))

	return {
		repo,
		defaultBranch,
		number: Number(node.number),
		url: String(node.url ?? ''),
		title,
		bodyExcerpt: cleanExcerpt(body, 1500),
		state: 'open',
		isDraft: node.isDraft === true,
		baseRef: String(node.baseRefName ?? defaultBranch),
		headRef,
		headOid: String(node.headRefOid ?? ''),
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		mergedAt: null,
		reviewDecision,
		mergeStateStatus,
		isInMergeQueue: node.isInMergeQueue === true,
		viewerCanUpdateBranch: node.viewerCanUpdateBranch === true,
		autoMergeEnabled: node.autoMergeRequest != null,
		deleteBranchOnMerge: repoObj.deleteBranchOnMerge === true,
		allowedMergeMethods: allowed,
		defaultMergeMethod: defaultMethod,
		mergeReadiness: 'blocked',
		mergeWarning: null,
		mergeBlockedReason: null,
		hasConflict,
		checksState: checks.state,
		failingChecks: checks.failing,
		requestedReviewers,
		approvedBy,
		approvalComments,
		changesRequestedBy,
		dismissedApprovals,
		unresolvedHumanThreads,
		latestHumanComment,
		linearIds,
		mentionedLinearIds,
		...(typeof node.id === 'string' && node.id ? { nodeId: node.id } : {}),
		...prSizeOf(node)
	}
}

function parseMergedPrNode(node: Record<string, any>, knownTeamKeys: string[]): CockpitPr {
	const repoObj = node.repository ?? {}
	const repo = String(repoObj.nameWithOwner ?? '').toLowerCase()
	const defaultBranch = String(repoObj.defaultBranchRef?.name ?? 'main')
	const title = String(node.title ?? '')
	const headRef = String(node.headRefName ?? '')
	const body = String(node.body ?? '')
	const linearIds = extractLinearIds(`${title} ${headRef}`, knownTeamKeys)
	const linearSet = new Set(linearIds)
	const mentionedLinearIds = extractLinearIds(body, knownTeamKeys).filter((id) => !linearSet.has(id))
	return {
		repo,
		defaultBranch,
		number: Number(node.number),
		url: String(node.url ?? ''),
		title,
		bodyExcerpt: cleanExcerpt(body, 1500),
		state: 'merged',
		isDraft: false,
		baseRef: String(node.baseRefName ?? defaultBranch),
		headRef,
		headOid: String(node.headRefOid ?? ''),
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		mergedAt: parseMs(node.mergedAt) || parseMs(node.updatedAt),
		reviewDecision: 'APPROVED',
		mergeStateStatus: 'CLEAN',
		isInMergeQueue: false,
		viewerCanUpdateBranch: false,
		autoMergeEnabled: false,
		deleteBranchOnMerge: false,
		allowedMergeMethods: ['squash'],
		defaultMergeMethod: 'squash',
		mergeReadiness: 'blocked',
		mergeWarning: null,
		mergeBlockedReason: null,
		hasConflict: false,
		checksState: 'passing',
		failingChecks: [],
		requestedReviewers: [],
		approvedBy: [],
		approvalComments: [],
		changesRequestedBy: [],
		dismissedApprovals: [],
		unresolvedHumanThreads: 0,
		latestHumanComment: null,
		linearIds,
		mentionedLinearIds,
		...prSizeOf(node)
	}
}

function parseReviewDecision(raw: unknown): CockpitPr['reviewDecision'] {
	const d = String(raw ?? '')
	return d === 'APPROVED' || d === 'CHANGES_REQUESTED' || d === 'REVIEW_REQUIRED' ? d : ''
}

type ReviewJobVia = 'direct' | `team:${string}` | 'any'

/**
 * Who a `review-requested:@me` hit asks: the viewer when the PR requests them by name, else the first team it
 * requests. GitHub's search does not say which of the PR's teams has the viewer on it.
 */
function viaFromRequests(node: Record<string, any>, viewer: string | null): 'direct' | `team:${string}` {
	const reviewers = (Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : []).map((r: any) => r?.requestedReviewer)
	if (reviewers.some((r: any) => r?.login && sameLogin(r.login, viewer))) return 'direct'
	const team = reviewers.find((r: any) => r?.slug)?.slug
	return `team:${team ? String(team).toLowerCase() : 'your-team'}`
}

function parseReviewHit(node: Record<string, any>, via: 'direct' | `team:${string}`, viewer: string | null): CockpitReviewSearchHit | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number || node.isDraft === true) return null
	const reqNodes = Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : []
	const requestsTruncated = node.reviewRequests?.pageInfo?.hasNextPage === true
	const viewerRequestedDirectly = Boolean(viewer && reqNodes.some((req: any) => req?.requestedReviewer?.login && sameLogin(req.requestedReviewer.login, viewer)))
	// GitHub's search index can lag behind live PR state right after a review is submitted or a request is removed.
	if (via === 'direct' && viewer && !requestsTruncated && !viewerRequestedDirectly) return null
	let asCodeOwner = false
	for (const req of reqNodes) {
		if (!req?.asCodeOwner) continue
		const r = req.requestedReviewer
		if (via === 'direct' && r?.login && sameLogin(r.login, viewer)) asCodeOwner = true
		if (via.startsWith('team:') && r?.slug && String(r.slug).toLowerCase() === via.slice(5)) asCodeOwner = true
	}
	const opinionated = Array.isArray(node.latestOpinionatedReviews?.nodes) ? node.latestOpinionatedReviews.nodes : []
	const humanApprovals: string[] = []
	let humanReviewCount = 0
	for (const r of opinionated) {
		if (isBotActor(r?.author)) continue
		humanReviewCount++
		if (r.state === 'APPROVED' && r.author?.login) humanApprovals.push(String(r.author.login))
	}
	// Drop PRs the viewer already approved unless they were directly re-requested (which puts them back in reviewRequests).
	const viewerApproved = Boolean(viewer && humanApprovals.some((login) => sameLogin(login, viewer)))
	if (viewerApproved && !viewerRequestedDirectly && !requestsTruncated) return null
	return {
		repo,
		number,
		url: String(node.url ?? ''),
		title: String(node.title ?? ''),
		author: String(node.author?.login ?? 'unknown'),
		baseRef: String(node.baseRefName ?? 'main'),
		headRef: String(node.headRefName ?? ''),
		headOid: String(node.headRefOid ?? ''),
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		additions: Number(node.additions ?? 0),
		deletions: Number(node.deletions ?? 0),
		changedFiles: Number(node.changedFiles ?? 0),
		checksState: rollupToChecksState(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
		humanApprovals,
		humanReviewCount,
		reviewDecision: parseReviewDecision(node.reviewDecision),
		via,
		asCodeOwner
	}
}

export type FetchGitHubOptions = {
	trackedRepos: string[]
	reviewTeamConfigs: { repo: string; teams: string[] }[]
	knownTeamKeys: string[]
	viewerLogin?: string | null
	/** The last snapshot that worked: a list that cannot be read this time is kept from it. */
	previous?: GitHubCockpitSnapshot | null
	/** Waits before the retries of a call GitHub failed in passing; tests pass []. */
	retryDelaysMs?: number[]
	now?: () => number
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 200)

/**
 * Reads everything the Cockpit shows from GitHub, every search side by side. The open pull requests decide whether
 * the sync worked: without their list the snapshot is `ok: false`. Any other list that fails is kept from
 * `previous` and named in `error`, so one slow search does not empty the page.
 */
export async function fetchGitHubCockpitSnapshot(options: FetchGitHubOptions): Promise<GitHubCockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	const previous = options.previous ?? null
	const rate: RateTracker = { remaining: null, resetAt: null }
	const call: GhCall = { rate, retryDelaysMs: options.retryDelaysMs }
	let login = options.viewerLogin ?? null

	const kept: string[] = []
	// The lists are read side by side and fail in any order; name them in this one.
	const KEPT_ORDER = ['some open PRs', 'merged PRs', 'reviews given', 'mentions', 'review requests']
	const byKeptOrder = (a: string, b: string) => KEPT_ORDER.indexOf(a) - KEPT_ORDER.indexOf(b)
	let keptBecause: string | null = null
	/** Runs one list's read; when it fails, the list is kept from the last sync and named in the snapshot's error. */
	const orKeep = async <T>(label: string, read: () => Promise<T>, last: T): Promise<T> => {
		try {
			return await read()
		} catch (error) {
			kept.push(label)
			keptBecause ??= errorText(error)
			return last
		}
	}

	try {
		if (!login) {
			const who = await gh(['api', 'user', '--jq', '.login'])
			if (!who.ok || !who.out.trim()) throw new Error(who.err || who.out || 'gh is not signed in')
			login = who.out.trim()
		}
		const viewer = login
		const sinceMs = fetchedAt - 72 * 60 * 60 * 1000
		const sinceIso = new Date(sinceMs).toISOString().slice(0, 19) + 'Z'

		const readOpenPrs = async (): Promise<CockpitPr[]> => {
			const read = new Map<string, CockpitPr>()
			const failed = new Set<string>()
			const readDetails = (ids: string[]) =>
				mapPool(chunked(ids, OPEN_PR_DETAIL_CHUNK), OPEN_PR_DETAIL_CONCURRENCY, async (chunk) => {
					try {
						const data = await runGraphQl(openPrDetailsQuery(chunk), {}, call)
						for (const node of Array.isArray(data.nodes) ? data.nodes : []) {
							if (!node || typeof node !== 'object' || !node.number || !node.id) continue
							// One that closed or merged since it was listed is no longer open work.
							if (String(node.state ?? 'OPEN').toUpperCase() !== 'OPEN') continue
							read.set(String(node.id), parseOpenPrNode(node, viewer, options.knownTeamKeys))
						}
					} catch (error) {
						for (const id of chunk) failed.add(id)
						keptBecause ??= errorText(error)
					}
				})

			// The pull requests open at the last sync are nearly all still open, so their details start at once,
			// beside the list, instead of after it. The list still decides what is open: one that closed since is
			// read for nothing and dropped, and one that is new is read once the list names it.
			const previousById = new Map((previous?.openPrs ?? []).filter((p) => p.nodeId && NODE_ID_RE.test(p.nodeId)).map((p) => [p.nodeId!, p]))
			const early = readDetails([...previousById.keys()])
			const listed = await paginateSearch(OPEN_PRS_LIST_QUERY, 'is:pr is:open author:@me', 200, call)
			const ids = listed.map((n) => String(n.id ?? '')).filter((id) => NODE_ID_RE.test(id))
			await Promise.all([early, readDetails(ids.filter((id) => !previousById.has(id)))])

			const open: CockpitPr[] = []
			let anyKept = false
			for (const id of ids) {
				const pr = read.get(id)
				if (pr) {
					open.push(pr)
				} else if (failed.has(id)) {
					// Its chunk failed: it stays as the last sync read it. One that is new since then is missing until the next sync.
					anyKept = true
					const last = previousById.get(id)
					if (last) open.push(last)
				}
			}
			if (anyKept) kept.push('some open PRs')
			return open
		}

		const readMergedPrs = async () =>
			(await paginateSearch(MERGED_PRS_QUERY, `is:pr is:merged author:@me merged:>${sinceIso}`, 100, call)).map((n) =>
				parseMergedPrNode(n, options.knownTeamKeys)
			)

		const readReviewsGiven = async (): Promise<CockpitReviewGiven[]> => {
			const out: CockpitReviewGiven[] = []
			for (const n of await paginateSearch(REVIEWS_GIVEN_QUERY, `is:pr reviewed-by:@me -author:@me updated:>${sinceIso}`, 50, call)) {
				let latestAt = 0
				for (const r of Array.isArray(n.reviews?.nodes) ? n.reviews.nodes : []) {
					if (!sameLogin(r?.author?.login, viewer)) continue
					const at = parseMs(r.submittedAt)
					if (at >= sinceMs && at > latestAt) latestAt = at
				}
				if (latestAt > 0) {
					out.push({
						repo: String(n.repository?.nameWithOwner ?? '').toLowerCase(),
						number: Number(n.number),
						title: String(n.title ?? ''),
						url: String(n.url ?? ''),
						at: latestAt
					})
				}
			}
			return out
		}

		const readMentions = async (): Promise<CockpitMention[]> => {
			// Scoped to the tracked repos' owners when there are few enough to name.
			const owners = [...new Set(options.trackedRepos.map((r) => r.split('/')[0]).filter(Boolean))]
			const ownerQual = owners.length && owners.length <= 6 ? owners.map((o) => `org:${o}`).join(' ') : ''
			const query = `is:pr mentions:@me -author:@me updated:>${sinceIso}${ownerQual ? ` ${ownerQual}` : ''}`
			const out: CockpitMention[] = []
			for (const n of await paginateSearch(MENTIONS_QUERY, query, 50, call)) {
				const repo = String(n.repository?.nameWithOwner ?? '').toLowerCase()
				for (const c of Array.isArray(n.comments?.nodes) ? n.comments.nodes : []) {
					if (!isOtherHuman(c?.author, viewer)) continue
					const at = parseMs(c.createdAt)
					if (at < sinceMs) continue
					const body = String(c.body ?? '')
					if (!body.toLowerCase().includes(`@${viewer.toLowerCase()}`)) continue
					out.push({
						source: 'github',
						id: `gh-cmt:${String(c.id ?? `${repo}#${n.number}:${at}`)}`,
						title: String(n.title ?? ''),
						url: String(c.url ?? n.url ?? ''),
						who: String(c.author.login),
						at,
						excerpt: cleanExcerpt(body, 240),
						repo,
						linearId: extractLinearIds(String(n.title ?? ''), options.knownTeamKeys)[0] ?? null
					})
				}
			}
			return out
		}

		// One search for requests to the viewer, one per configured repository and team, and last one for requests to
		// any team the viewer is on. The last needs no configuration: without it a team request shows only for a repo
		// whose reviewPipeline.intake names the team, and the Cockpit said "No unstarted team reviews" while there were.
		const readReviewRequests = async (): Promise<{ hits: CockpitReviewSearchHit[]; truncated: boolean }> => {
			const jobs: { via: ReviewJobVia; q: string }[] = [{ via: 'direct', q: 'is:pr is:open draft:false user-review-requested:@me' }]
			for (const cfg of options.reviewTeamConfigs) {
				const [owner] = cfg.repo.split('/')
				if (!owner) continue
				for (const team of cfg.teams) {
					jobs.push({ via: `team:${team.toLowerCase()}`, q: `is:pr is:open draft:false repo:${cfg.repo} team-review-requested:${owner}/${team}` })
				}
			}
			jobs.push({ via: 'any', q: 'is:pr is:open draft:false review-requested:@me' })
			const answers = await mapPool(jobs, OPEN_PR_DETAIL_CONCURRENCY, (job) => runGraphQl(COCKPIT_REVIEW_SEARCH_QUERY, { q: job.q }, call))
			const byUrl = new Map<string, CockpitReviewSearchHit>()
			let truncated = false
			// `jobs` runs from the most to the least precise, so for the same PR a request to the viewer wins over a
			// configured team's, and that over a team the broad search names.
			answers.forEach((data, i) => {
				if (Number(data?.search?.issueCount ?? 0) > 50) truncated = true
				for (const node of data?.search?.nodes ?? []) {
					const job = jobs[i]!
					const hit = parseReviewHit(node, job.via === 'any' ? viaFromRequests(node, viewer) : job.via, viewer)
					if (!hit || sameLogin(hit.author, viewer)) continue
					const key = hit.url.toLowerCase()
					const seen = byUrl.get(key)
					if (!seen) byUrl.set(key, hit)
					else if (hit.asCodeOwner) seen.asCodeOwner = true
				}
			})
			return { hits: [...byUrl.values()], truncated }
		}

		const [openPrs, mergedPrs, reviewsGiven, mentions, reviewRequests] = await Promise.all([
			readOpenPrs(),
			orKeep('merged PRs', readMergedPrs, previous?.mergedPrs ?? []),
			orKeep('reviews given', readReviewsGiven, previous?.reviewsGiven ?? []),
			orKeep('mentions', readMentions, previous?.mentions ?? []),
			orKeep('review requests', readReviewRequests, { hits: previous?.reviewHits ?? [], truncated: previous?.reviewsTruncated ?? false })
		])

		return {
			ok: true,
			fetchedAt,
			error: kept.length ? `${kept.sort(byKeptOrder).join(', ')} kept from the last sync (${keptBecause})`.slice(0, 300) : null,
			login,
			rateRemaining: rate.remaining,
			rateResetAt: rate.resetAt,
			reviewsTruncated: reviewRequests.truncated,
			openPrs,
			mergedPrs,
			mentions,
			reviewsGiven,
			reviewHits: reviewRequests.hits
		}
	} catch (error) {
		return {
			ok: false,
			fetchedAt,
			error: (error as Error).message.slice(0, 300),
			login,
			rateRemaining: null,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs: [],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		}
	}
}

// Linear refuses a query above 10,000 complexity points, and a connection multiplies what is under it by its
// `first`. `inverseRelations` is what costs: with first: 50 under 50 issues, beside the teams, the core query
// came to 15,841 and every sync failed with "Query too complex" (2026-12-03). With first: 20 fifty issues cost
// 5,227. Keep every query here well under the limit: the fake Linear in fixtures/ refuses one that is over it.
const LINEAR_ISSUE_FIELDS = `
	id identifier title url updatedAt priorityLabel
	state { name type }
	team { key }
	labels(first: 10) { nodes { name } }
	assignee { name }
	project { name }
	attachments(first: 20) { nodes { url sourceType title } }
	inverseRelations(first: 20) {
		nodes {
			type
			issue { identifier title url state { name type } assignee { name } }
		}
	}
`

const LINEAR_ASSIGNED_QUERY = `query {
	viewer {
		id
		name
		assignedIssues(first: 50, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
			nodes { ${LINEAR_ISSUE_FIELDS} }
		}
	}
}`

const LINEAR_TEAMS_QUERY = `query {
	viewer { id name }
	teams(first: 50) {
		nodes {
			id key name
			states(first: 50) { nodes { id name type position } }
		}
	}
}`

/** Which issue a pull request is attached to. Only the identifier: the issue itself is read with the others, by identifier. */
const LINEAR_ATTACHMENT_URLS_PER_QUERY = 100
const LINEAR_ATTACHMENTS_QUERY = `query($urls: [String!]!) {
	attachments(first: 250, filter: { url: { in: $urls } }) {
		nodes {
			url
			issue { identifier }
		}
	}
}`

const LINEAR_ISSUES_PER_QUERY = 50
/** `first` is the number of issues asked for, so the query costs what it reads. */
const linearIssuesQuery = (count: number) => `query($filter: IssueFilter!) {
	issues(first: ${Math.max(1, Math.min(LINEAR_ISSUES_PER_QUERY, Math.trunc(count)))}, filter: $filter) {
		nodes { ${LINEAR_ISSUE_FIELDS} }
	}
}`

const LINEAR_ISSUE_NOTIF_TYPES = [
	'issueMention',
	'issueCommentMention',
	'issueAssignedToYou',
	'issueCommentReply',
	'issueUnblocked',
	'issueStatusChanged'
]

const LINEAR_NOTIFICATIONS_QUERY = `query($filter: NotificationFilter!) {
	notifications(first: 30, filter: $filter) {
		nodes {
			__typename
			id
			type
			createdAt
			readAt
			snoozedUntilAt
			actor { name }
			externalUserActor { name }
			... on IssueNotification {
				issue { identifier title url }
				comment { body url }
			}
		}
	}
}`

function parseLinearIssue(node: Record<string, any>, viewerName: string | null): CockpitLinearIssue | null {
	if (!node?.identifier) return null
	const identifier = String(node.identifier)
	const teamKey = String(node.team?.key ?? identifier.split('-')[0] ?? '').toUpperCase()
	const stateTypeRaw = String(node.state?.type ?? 'unstarted').toLowerCase()
	const validStates = new Set(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'])
	const stateType = (validStates.has(stateTypeRaw) ? stateTypeRaw : 'unstarted') as CockpitLinearIssue['stateType']
	const blockedBy: CockpitLinearIssue['blockedBy'] = []
	for (const rel of node.inverseRelations?.nodes ?? []) {
		if (rel?.type !== 'blocks' || !rel.issue?.identifier) continue
		const bType = String(rel.issue.state?.type ?? '').toLowerCase()
		if (bType === 'completed' || bType === 'canceled') continue
		blockedBy.push({
			identifier: String(rel.issue.identifier),
			title: String(rel.issue.title ?? ''),
			url: String(rel.issue.url ?? ''),
			stateName: String(rel.issue.state?.name ?? ''),
			assigneeName: rel.issue.assignee?.name ? String(rel.issue.assignee.name) : null
		})
	}
	const linkedPrUrls: string[] = []
	for (const att of node.attachments?.nodes ?? []) {
		const url = typeof att?.url === 'string' ? att.url : ''
		if (/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(url)) linkedPrUrls.push(url)
	}
	const assigneeName = node.assignee?.name ? String(node.assignee.name) : null
	return {
		id: String(node.id ?? identifier),
		identifier,
		teamKey,
		title: String(node.title ?? ''),
		url: String(node.url ?? ''),
		stateName: String(node.state?.name ?? ''),
		stateType,
		priority: node.priorityLabel ? String(node.priorityLabel) : null,
		project: node.project?.name ? String(node.project.name) : null,
		labels: (node.labels?.nodes ?? []).map((l: any) => String(l?.name ?? '')).filter(Boolean),
		assigneeName,
		assignedToMe: !!assigneeName && !!viewerName && assigneeName.toLowerCase() === viewerName.toLowerCase(),
		blockedBy,
		linkedPrUrls,
		updatedAt: parseMs(node.updatedAt)
	}
}

type SettledResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

const settle = <T>(p: Promise<T>): Promise<SettledResult<T>> =>
	p.then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error })
	)

export type LinearCockpitPrefetch = {
	fetchedAt: number
	assigned: Promise<SettledResult<Record<string, any>>>
	teams: Promise<SettledResult<Record<string, any>>>
	notifications: Promise<{ data: Record<string, any> | null; error: string | null }>
	queriedUrls: Set<string>
	earlyAttachments: Promise<SettledResult<Record<string, any>>[]>
}

/**
 * Starts Linear's independent Phase-1 queries (assigned issues, teams, notifications, and attachments for
 * previously known PR URLs) at t=0 beside GitHub and T3 so Linear doesn't wait idly for GitHub to finish.
 */
export function startLinearCockpitPrefetch(apiKey: string, knownPrUrls: string[], fetchedAt = Date.now()): LinearCockpitPrefetch {
	const sinceIso = new Date(fetchedAt - 14 * 24 * 60 * 60 * 1000).toISOString()
	const uniqueKnown = [...new Set(knownPrUrls.filter(Boolean))]
	const queriedUrls = new Set(uniqueKnown)
	return {
		fetchedAt,
		assigned: settle(linearRequest<Record<string, any>>(apiKey, LINEAR_ASSIGNED_QUERY)),
		teams: settle(linearRequest<Record<string, any>>(apiKey, LINEAR_TEAMS_QUERY)),
		notifications: linearRequest<Record<string, any>>(apiKey, LINEAR_NOTIFICATIONS_QUERY, {
			filter: { type: { in: LINEAR_ISSUE_NOTIF_TYPES }, createdAt: { gte: sinceIso } }
		}).then(
			(data) => ({ data, error: null as string | null }),
			(error) => ({ data: null, error: errorText(error) })
		),
		queriedUrls,
		earlyAttachments: Promise.all(
			chunked(uniqueKnown, LINEAR_ATTACHMENT_URLS_PER_QUERY).map((urls) =>
				settle(linearRequest<Record<string, any>>(apiKey, LINEAR_ATTACHMENTS_QUERY, { urls }))
			)
		)
	}
}

export type FetchLinearOptions = {
	apiKey: string | null
	prUrls: string[]
	prAndThreadTexts: string[]
	/** The last snapshot that worked: issues a failed lookup could not read are kept from it. */
	previous?: LinearCockpitSnapshot | null
	/** Optional Phase-1 queries already started in parallel with GitHub/T3. */
	prefetch?: LinearCockpitPrefetch | null
	now?: () => number
}

const issueFilterFor = (identifiers: string[]) => ({
	or: identifiers.flatMap((id) => {
		const m = id.match(/^([A-Z][A-Z0-9_]*)-(\d+)$/)
		return m ? [{ team: { key: { eq: m[1] } }, number: { eq: Number(m[2]) } }] : []
	})
})

function parseLinearTeams(nodes: unknown): CockpitLinearTeam[] {
	return (Array.isArray(nodes) ? nodes : []).map((t: any) => ({
		id: String(t.id),
		key: String(t.key).toUpperCase(),
		name: String(t.name ?? t.key),
		states: (t.states?.nodes ?? [])
			.map((s: any) => ({ id: String(s.id), name: String(s.name), type: String(s.type), position: Number(s.position ?? 0) }))
			.sort((a: any, b: any) => a.position - b.position)
	}))
}

function parseLinearNotifications(nodes: unknown, fetchedAt: number): CockpitLinearNotification[] {
	const out: CockpitLinearNotification[] = []
	for (const n of Array.isArray(nodes) ? nodes : []) {
		if (!n?.id || n.readAt) continue
		if (n.snoozedUntilAt && parseMs(n.snoozedUntilAt) > fetchedAt) continue
		const issueTitle = n.issue?.title ? String(n.issue.title) : null
		const issueUrl = n.issue?.url ? String(n.issue.url) : null
		out.push({
			id: String(n.id),
			type: String(n.type ?? ''),
			createdAt: parseMs(n.createdAt),
			who: String(n.actor?.name ?? n.externalUserActor?.name ?? 'Someone'),
			issueIdentifier: n.issue?.identifier ? String(n.issue.identifier) : null,
			issueTitle,
			issueUrl,
			excerpt: cleanExcerpt(n.comment?.body, 240) || issueTitle || String(n.type ?? 'Linear update'),
			url: String(n.comment?.url ?? issueUrl ?? '')
		})
	}
	return out
}

/**
 * Reads the viewer's open issues, the teams, the notifications and which issue each pull request is attached to,
 * side by side; then the issues named by an attachment, a PR title, a branch or a thread title, in one round.
 * The viewer's issues and the teams decide whether the sync worked. A lookup of linked issues that fails keeps
 * those issues from `previous` and is named in `error`; the notifications report in `notificationsError`.
 */
export async function fetchLinearCockpitSnapshot(options: FetchLinearOptions): Promise<LinearCockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	const apiKey = options.apiKey
	if (!apiKey) {
		return {
			ok: true,
			connected: false,
			fetchedAt,
			error: null,
			notificationsError: null,
			viewerId: null,
			viewer: null,
			teams: [],
			issues: [],
			notifications: []
		}
	}

	try {
		let lookupError: string | null = null
		const failedLookup = (error: unknown) => {
			lookupError ??= errorText(error)
			return null
		}
		const uniqueUrls = [...new Set(options.prUrls.filter(Boolean))]
		const activeUrlSet = new Set(uniqueUrls)
		const pre = options.prefetch
		let assigned: Record<string, any>
		let teamsRes: Record<string, any>
		let attachmentPages: (Record<string, any> | null)[]
		let notificationsRes: { data: Record<string, any> | null; error: string | null }

		if (pre) {
			const extraUrls = uniqueUrls.filter((u) => !pre.queriedUrls.has(u))
			const [assignedRes, teamsSettled, earlyPages, extraPages, notifRes] = await Promise.all([
				pre.assigned,
				pre.teams,
				pre.earlyAttachments,
				Promise.all(
					chunked(extraUrls, LINEAR_ATTACHMENT_URLS_PER_QUERY).map((urls) =>
						linearRequest<Record<string, any>>(apiKey, LINEAR_ATTACHMENTS_QUERY, { urls }).catch(failedLookup)
					)
				),
				pre.notifications
			])
			if (!assignedRes.ok) throw assignedRes.error
			if (!teamsSettled.ok) throw teamsSettled.error
			assigned = assignedRes.value
			teamsRes = teamsSettled.value
			attachmentPages = [
				...earlyPages.map((p) => (p.ok ? p.value : failedLookup(p.error))),
				...extraPages
			]
			notificationsRes = notifRes
		} else {
			const sinceIso = new Date(fetchedAt - 14 * 24 * 60 * 60 * 1000).toISOString()
			;[assigned, teamsRes, attachmentPages, notificationsRes] = await Promise.all([
				linearRequest<Record<string, any>>(apiKey, LINEAR_ASSIGNED_QUERY),
				linearRequest<Record<string, any>>(apiKey, LINEAR_TEAMS_QUERY),
				Promise.all(
					chunked(uniqueUrls, LINEAR_ATTACHMENT_URLS_PER_QUERY).map((urls) =>
						linearRequest<Record<string, any>>(apiKey, LINEAR_ATTACHMENTS_QUERY, { urls }).catch(failedLookup)
					)
				),
				// On its own, so a schema or API error here never takes the issues down.
				linearRequest<Record<string, any>>(apiKey, LINEAR_NOTIFICATIONS_QUERY, {
					filter: { type: { in: LINEAR_ISSUE_NOTIF_TYPES }, createdAt: { gte: sinceIso } }
				}).then(
					(data) => ({ data, error: null as string | null }),
					(error) => ({ data: null, error: errorText(error) })
				)
			])
		}

		const viewerId = assigned.viewer?.id ? String(assigned.viewer.id) : null
		const viewer = assigned.viewer?.name ? String(assigned.viewer.name) : null
		const teams = parseLinearTeams(teamsRes.teams?.nodes)
		const byId = new Map<string, CockpitLinearIssue>()
		for (const raw of assigned.viewer?.assignedIssues?.nodes ?? []) {
			const parsed = parseLinearIssue(raw, viewer)
			if (parsed) byId.set(parsed.identifier, { ...parsed, assignedToMe: true })
		}

		// The issues to read: the ones a pull request is attached to, and the ones named in a PR title, a PR
		// branch or a T3 thread title (matched against every team key, so UTF-8 and ISO-8601 never match).
		const urlsByIssue = new Map<string, string[]>()
		for (const page of attachmentPages) {
			for (const node of page?.attachments?.nodes ?? []) {
				const identifier = node?.issue?.identifier ? String(node.issue.identifier) : ''
				const url = typeof node?.url === 'string' ? node.url : ''
				if (!identifier || !url || !activeUrlSet.has(url)) continue
				const list = urlsByIssue.get(identifier)
				if (list) list.push(url)
				else urlsByIssue.set(identifier, [url])
			}
		}
		const teamKeys = teams.map((t) => t.key)
		const wanted = new Set<string>(urlsByIssue.keys())
		for (const txt of options.prAndThreadTexts) {
			for (const id of extractLinearIds(txt, teamKeys)) wanted.add(id)
		}
		const missing = [...wanted].filter((id) => !byId.has(id))
		const unread = new Set<string>()
		await Promise.all(
			chunked(missing, LINEAR_ISSUES_PER_QUERY).map(async (ids) => {
				const filter = issueFilterFor(ids)
				if (!filter.or.length) return
				const batch = await linearRequest<Record<string, any>>(apiKey, linearIssuesQuery(filter.or.length), { filter }).catch(failedLookup)
				if (!batch) {
					for (const id of ids) unread.add(id)
					return
				}
				for (const raw of batch.issues?.nodes ?? []) {
					const parsed = parseLinearIssue(raw, viewer)
					if (parsed && !byId.has(parsed.identifier)) byId.set(parsed.identifier, parsed)
				}
			})
		)
		// What a failed lookup could not read stays as the last sync read it; so does everything it had linked
		// when the attachment lookup itself failed, since then nothing says which issues to read.
		const attachmentsFailed = attachmentPages.some((page) => page === null)
		for (const last of options.previous?.issues ?? []) {
			if (byId.has(last.identifier)) continue
			if (unread.has(last.identifier) || (attachmentsFailed && last.linkedPrUrls.length > 0)) byId.set(last.identifier, last)
		}
		for (const [identifier, urls] of urlsByIssue) {
			const issue = byId.get(identifier)
			if (!issue) continue
			for (const url of urls) {
				if (!issue.linkedPrUrls.includes(url)) issue.linkedPrUrls.push(url)
			}
		}

		return {
			ok: true,
			connected: true,
			fetchedAt,
			error: lookupError ? `linked issues kept from the last sync (${lookupError})`.slice(0, 300) : null,
			notificationsError: notificationsRes.error,
			viewerId,
			viewer,
			teams,
			issues: [...byId.values()],
			notifications: notificationsRes.data ? parseLinearNotifications(notificationsRes.data.notifications?.nodes, fetchedAt) : (options.previous?.notifications ?? [])
		}
	} catch (error) {
		return {
			ok: false,
			connected: true,
			fetchedAt,
			error: (error as Error).message.slice(0, 300),
			notificationsError: null,
			viewerId: null,
			viewer: null,
			teams: [],
			issues: [],
			notifications: []
		}
	}
}

export function collectPrAndThreadTexts(prs: CockpitPr[], threads: T3ThreadSummary[]): string[] {
	const out: string[] = []
	for (const p of prs) out.push(`${p.title} ${p.headRef}`)
	for (const t of threads) out.push(`${t.title} ${t.branch ?? ''}`)
	return out
}

const LINEAR_ISSUE_CREATE_MUTATION = `mutation($input: IssueCreateInput!) {
	issueCreate(input: $input) {
		success
		issue { ${LINEAR_ISSUE_FIELDS} }
	}
}`

const LINEAR_ATTACHMENT_LINK_PR_MUTATION = `mutation($issueId: String!, $url: String!, $title: String) {
	attachmentLinkGitHubPR(issueId: $issueId, url: $url, title: $title) {
		success
		attachment { id url }
	}
}`

const LINEAR_COMMENT_CREATE_MUTATION = `mutation($input: CommentCreateInput!) {
	commentCreate(input: $input) {
		success
		comment { id }
	}
}`

const LINEAR_ISSUE_UPDATE_MUTATION = `mutation($id: String!, $input: IssueUpdateInput!) {
	issueUpdate(id: $id, input: $input) {
		success
		issue { ${LINEAR_ISSUE_FIELDS} }
	}
}`

const LINEAR_NOTIFICATION_UPDATE_MUTATION = `mutation($id: String!, $input: NotificationUpdateInput!) {
	notificationUpdate(id: $id, input: $input) {
		success
	}
}`

async function ensureLinearTeamsAndViewer(
	apiKey: string,
	cachedTeams: CockpitLinearTeam[],
	cachedViewerId: string | null,
	cachedViewerName: string | null
): Promise<{ teams: CockpitLinearTeam[]; viewerId: string | null; viewerName: string | null }> {
	if (cachedTeams.length && cachedViewerId) {
		return { teams: cachedTeams, viewerId: cachedViewerId, viewerName: cachedViewerName }
	}
	const res = await linearRequest<Record<string, any>>(apiKey, LINEAR_TEAMS_QUERY)
	return {
		teams: parseLinearTeams(res.teams?.nodes),
		viewerId: res.viewer?.id ? String(res.viewer.id) : cachedViewerId,
		viewerName: res.viewer?.name ? String(res.viewer.name) : cachedViewerName
	}
}

async function fetchLinearIssueByIdentifier(apiKey: string, identifier: string, viewerName: string | null): Promise<CockpitLinearIssue | null> {
	const m = identifier.trim().toUpperCase().match(/^([A-Z][A-Z0-9_]*)-(\d+)$/)
	if (!m) return null
	const res = await linearRequest<Record<string, any>>(apiKey, linearIssuesQuery(1), { filter: issueFilterFor([`${m[1]}-${m[2]}`]) })
	const node = (res.issues?.nodes ?? []).find((n: any) => String(n?.identifier ?? '').toUpperCase() === `${m[1]}-${m[2]}`)
	return node ? parseLinearIssue(node, viewerName) : null
}

async function linkPrUrlsToLinearIssue(
	apiKey: string,
	issueId: string,
	prUrls: string[],
	title?: string
): Promise<{ linked: string[]; linkErrors: { url: string; error: string }[] }> {
	const linked: string[] = []
	const linkErrors: { url: string; error: string }[] = []
	for (const url of [...new Set(prUrls.map((u) => u.trim()).filter(Boolean))]) {
		try {
			const res = await linearRequest<Record<string, any>>(apiKey, LINEAR_ATTACHMENT_LINK_PR_MUTATION, {
				issueId,
				url,
				title: title || url
			})
			if (!res?.attachmentLinkGitHubPR?.success) {
				linkErrors.push({ url, error: 'Linear declined PR attachment' })
			} else {
				linked.push(url)
			}
		} catch (err) {
			if (err instanceof LinearApiError && (err.status === 401 || err.status === 403)) throw err
			linkErrors.push({ url, error: (err as Error).message.slice(0, 240) })
		}
	}
	return { linked, linkErrors }
}

export async function createLinearIssueWithPrLinks(options: {
	apiKey: string
	cachedTeams: CockpitLinearTeam[]
	cachedViewerId: string | null
	cachedViewerName: string | null
	teamKey: string
	title: string
	description?: string
	assignToMe?: boolean
	prUrls: string[]
}): Promise<{ issue: CockpitLinearIssue; linked: string[]; linkErrors: { url: string; error: string }[]; teams: CockpitLinearTeam[] }> {
	const meta = await ensureLinearTeamsAndViewer(options.apiKey, options.cachedTeams, options.cachedViewerId, options.cachedViewerName)
	const wantKey = options.teamKey.trim().toUpperCase()
	const team = meta.teams.find((t) => t.key === wantKey)
	if (!team) throw new Error(`Linear team ${wantKey} was not found`)

	const input: Record<string, unknown> = {
		teamId: team.id,
		title: options.title.trim()
	}
	if (options.description?.trim()) input.description = options.description.trim()
	if (options.assignToMe !== false && meta.viewerId) input.assigneeId = meta.viewerId

	const created = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_ISSUE_CREATE_MUTATION, { input })
	const issue = parseLinearIssue(created?.issueCreate?.issue, meta.viewerName)
	if (!created?.issueCreate?.success || !issue) throw new Error('Linear did not return the created issue')

	const { linked, linkErrors } = await linkPrUrlsToLinearIssue(options.apiKey, issue.id, options.prUrls, issue.title)
	for (const url of linked) {
		if (!issue.linkedPrUrls.includes(url)) issue.linkedPrUrls.push(url)
	}
	return { issue, linked, linkErrors, teams: meta.teams }
}

export async function linkLinearIssueToPrs(options: {
	apiKey: string
	viewerName: string | null
	identifier: string
	prUrls: string[]
}): Promise<{ issue: CockpitLinearIssue; linked: string[]; linkErrors: { url: string; error: string }[] }> {
	const issue = await fetchLinearIssueByIdentifier(options.apiKey, options.identifier, options.viewerName)
	if (!issue) throw new Error(`Linear issue ${options.identifier} was not found`)
	const { linked, linkErrors } = await linkPrUrlsToLinearIssue(options.apiKey, issue.id, options.prUrls, issue.title)
	for (const url of linked) {
		if (!issue.linkedPrUrls.includes(url)) issue.linkedPrUrls.push(url)
	}
	return { issue, linked, linkErrors }
}

export async function wrapupLinearIssue(options: {
	apiKey: string
	cachedTeams: CockpitLinearTeam[]
	cachedViewerId: string | null
	cachedViewerName: string | null
	identifier: string
	comment?: string
	markDone?: boolean
}): Promise<{ issue: CockpitLinearIssue; stateName: string | null; commentPosted: boolean; teams: CockpitLinearTeam[] }> {
	const meta = await ensureLinearTeamsAndViewer(options.apiKey, options.cachedTeams, options.cachedViewerId, options.cachedViewerName)
	let issue = await fetchLinearIssueByIdentifier(options.apiKey, options.identifier, meta.viewerName)
	if (!issue) throw new Error(`Linear issue ${options.identifier} was not found`)

	let commentPosted = false
	const body = options.comment?.trim() ?? ''
	if (body) {
		const res = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_COMMENT_CREATE_MUTATION, {
			input: { issueId: issue.id, body }
		})
		commentPosted = res?.commentCreate?.success === true
	}

	let stateName: string | null = null
	if (options.markDone) {
		const team = meta.teams.find((t) => t.key === issue!.teamKey)
		const completed = (team?.states ?? [])
			.filter((s) => s.type.toLowerCase() === 'completed')
			.sort((a, b) => a.position - b.position)
		const target = completed[0]
		if (!target) throw new Error(`No completed workflow state found for team ${issue.teamKey}`)
		const res = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_ISSUE_UPDATE_MUTATION, {
			id: issue.id,
			input: { stateId: target.id }
		})
		const updated = parseLinearIssue(res?.issueUpdate?.issue, meta.viewerName)
		if (updated) issue = updated
		stateName = updated?.stateName ?? target.name
	}

	return { issue, stateName, commentPosted, teams: meta.teams }
}

export async function markLinearNotificationRead(apiKey: string, notificationId: string, readAtIso: string): Promise<boolean> {
	const res = await linearRequest<Record<string, any>>(apiKey, LINEAR_NOTIFICATION_UPDATE_MUTATION, {
		id: notificationId,
		input: { readAt: readAtIso }
	})
	return res?.notificationUpdate?.success === true
}

export type CockpitGitHubSearchHit = {
	kind: 'pr' | 'issue'
	repo: string
	number: number
	title: string
	url: string
	state: 'open' | 'merged' | 'closed' | 'draft'
	author: string | null
	updatedAt: number
}

export type CockpitLinearSearchHit = {
	id: string
	identifier: string
	teamKey: string
	title: string
	url: string
	stateName: string
	stateType: CockpitLinearIssue['stateType']
	assigneeName: string | null
	updatedAt: number
}

const COCKPIT_LIVE_GH_SEARCH_QUERY = `query($q: String!) {
	rateLimit { remaining }
	search(query: $q, type: ISSUE, first: 8) {
		nodes {
			__typename
			... on PullRequest {
				number title url state isDraft updatedAt
				author { login }
				repository { nameWithOwner }
			}
			... on Issue {
				number title url state updatedAt
				author { login }
				repository { nameWithOwner }
			}
		}
	}
}`

const LINEAR_SEARCH_ISSUES_QUERY = `query($term: String!, $filter: IssueFilter) {
	searchIssues(term: $term, first: 8, filter: $filter) {
		nodes {
			id
			identifier
			title
			url
			updatedAt
			state { name type }
			team { key }
			assignee { name }
		}
	}
}`

function sanitizeSearchTerm(raw: string): string {
	return raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
}

/** Live read-only GitHub search across PRs and issues scoped to active workspace/tracked repos (or involves:@me when unscoped). */
export async function searchGitHubItems(options: {
	query: string
	repos: string[]
	limit?: number
}): Promise<{ ok: boolean; error: string | null; items: CockpitGitHubSearchHit[] }> {
	const term = sanitizeSearchTerm(options.query)
	if (term.length < 2) return { ok: true, error: null, items: [] }
	const limit = Math.max(1, Math.min(8, options.limit ?? 8))
	const cleanRepos = [...new Set(options.repos.map((r) => r.trim()).filter((r) => REPO_SLUG_RE.test(r)))].slice(0, 15)
	const normalizedTerm = /^#\d+$/.test(term) ? term.slice(1) : term
	const scopeParts = cleanRepos.length ? cleanRepos.map((r) => `repo:${r}`) : ['involves:@me']
	const searchQuery = `${normalizedTerm} ${scopeParts.join(' ')} sort:updated-desc`

	try {
		const data = await runGraphQl(COCKPIT_LIVE_GH_SEARCH_QUERY, { q: searchQuery })
		const nodes = Array.isArray(data?.search?.nodes) ? data.search.nodes : []
		const items: CockpitGitHubSearchHit[] = []
		for (const n of nodes) {
			if (!n || typeof n !== 'object' || !n.number || !n.url) continue
			const isPr = n.__typename === 'PullRequest' || /\/pull\/\d+/i.test(String(n.url))
			const rawState = String(n.state ?? 'OPEN').toUpperCase()
			const state: CockpitGitHubSearchHit['state'] =
				isPr && n.isDraft && rawState === 'OPEN'
					? 'draft'
					: rawState === 'MERGED'
						? 'merged'
						: rawState === 'CLOSED'
							? 'closed'
							: 'open'
			items.push({
				kind: isPr ? 'pr' : 'issue',
				repo: String(n.repository?.nameWithOwner ?? '').toLowerCase(),
				number: Number(n.number),
				title: String(n.title ?? ''),
				url: String(n.url),
				state,
				author: n.author?.login ? String(n.author.login) : null,
				updatedAt: parseMs(n.updatedAt)
			})
			if (items.length >= limit) break
		}
		return { ok: true, error: null, items }
	} catch (error) {
		return { ok: false, error: (error as Error).message.slice(0, 240), items: [] }
	}
}

/** Live read-only Linear search combining exact identifier lookup with semantic/text searchIssues. */
export async function searchLinearIssues(options: {
	apiKey: string | null
	query: string
	teamKeys?: string[]
	limit?: number
}): Promise<{ connected: boolean; ok: boolean; error: string | null; items: CockpitLinearSearchHit[] }> {
	if (!options.apiKey) return { connected: false, ok: true, error: null, items: [] }
	const term = sanitizeSearchTerm(options.query)
	if (term.length < 2) return { connected: true, ok: true, error: null, items: [] }
	const limit = Math.max(1, Math.min(8, options.limit ?? 8))
	const cleanTeams = [...new Set((options.teamKeys ?? []).map((k) => k.trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]{0,19}$/.test(k)))]
	const filter = cleanTeams.length ? { team: { key: { in: cleanTeams } } } : undefined

	const toHit = (node: Record<string, any>): CockpitLinearSearchHit | null => {
		if (!node?.identifier || !node?.url) return null
		const identifier = String(node.identifier)
		const stateTypeRaw = String(node.state?.type ?? 'unstarted').toLowerCase()
		const validStates = new Set(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'])
		const stateType = (validStates.has(stateTypeRaw) ? stateTypeRaw : 'unstarted') as CockpitLinearIssue['stateType']
		return {
			id: String(node.id ?? identifier),
			identifier,
			teamKey: String(node.team?.key ?? identifier.split('-')[0] ?? '').toUpperCase(),
			title: String(node.title ?? ''),
			url: String(node.url),
			stateName: String(node.state?.name ?? ''),
			stateType,
			assigneeName: node.assignee?.name ? String(node.assignee.name) : null,
			updatedAt: parseMs(node.updatedAt)
		}
	}

	try {
		const exactPromise = /^[A-Z][A-Z0-9_]*-\d+$/i.test(term)
			? fetchLinearIssueByIdentifier(options.apiKey, term, null).catch(() => null)
			: Promise.resolve(null)
		const searchPromise = linearRequest<Record<string, any>>(options.apiKey, LINEAR_SEARCH_ISSUES_QUERY, {
			term,
			...(filter ? { filter } : {})
		})
		const [exact, res] = await Promise.all([exactPromise, searchPromise])
		const byId = new Map<string, CockpitLinearSearchHit>()
		if (exact && (!cleanTeams.length || cleanTeams.includes(exact.teamKey))) {
			byId.set(exact.identifier.toUpperCase(), {
				id: exact.id,
				identifier: exact.identifier,
				teamKey: exact.teamKey,
				title: exact.title,
				url: exact.url,
				stateName: exact.stateName,
				stateType: exact.stateType,
				assigneeName: exact.assigneeName,
				updatedAt: exact.updatedAt
			})
		}
		for (const node of res?.searchIssues?.nodes ?? []) {
			const hit = toHit(node)
			if (!hit) continue
			const key = hit.identifier.toUpperCase()
			if (!byId.has(key)) byId.set(key, hit)
			if (byId.size >= limit) break
		}
		return { connected: true, ok: true, error: null, items: [...byId.values()].slice(0, limit) }
	} catch (error) {
		return { connected: true, ok: false, error: (error as Error).message.slice(0, 240), items: [] }
	}
}
