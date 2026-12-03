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
	via: 'direct' | `team:${string}`
	asCodeOwner: boolean
}

export type GitHubCockpitSnapshot = {
	ok: boolean
	fetchedAt: number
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

/** Extracts Linear identifiers matching ONLY known Linear team keys (never matching UTF-8 or ISO-8601). */
export function extractLinearIds(text: string | null | undefined, knownTeamKeys: Iterable<string>): string[] {
	if (!text) return []
	const keys = [...new Set([...knownTeamKeys].map((k) => k.trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]{0,19}$/.test(k)))]
	if (!keys.length) return []
	// Longest keys first so e.g. APPADMIN matches before APP.
	keys.sort((a, b) => b.length - a.length)
	const re = new RegExp(`\\b(${keys.join('|')})-(\\d+)\\b`, 'gi')
	const seen = new Set<string>()
	const out: string[] = []
	for (const m of text.matchAll(re)) {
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

const OPEN_PRS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 25, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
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
			}
		}
	}
}`

const MERGED_PRS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 25, after: $cursor) {
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner defaultBranchRef { name } }
				number title url body state isDraft createdAt updatedAt mergedAt baseRefName headRefName headRefOid
			}
		}
	}
}`

const MENTIONS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 25, after: $cursor) {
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
	search(query: $q, type: ISSUE, first: 25, after: $cursor) {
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
				number title url createdAt updatedAt baseRefName headRefName headRefOid isDraft
				author { login }
				additions deletions changedFiles
				reviewRequests(first: 20) {
					nodes {
						asCodeOwner
						requestedReviewer {
							... on User { login }
							... on Team { slug }
						}
					}
				}
				latestOpinionatedReviews(first: 10) {
					nodes { state author { login __typename } }
				}
				commits(last: 1) {
					nodes { commit { statusCheckRollup { state } } }
				}
			}
		}
	}
}`

async function runGraphQl(query: string, vars: Record<string, string | null>): Promise<Record<string, any>> {
	const args = ['api', 'graphql', '-f', `query=${query}`]
	for (const [k, v] of Object.entries(vars)) {
		if (v !== null) args.push('-f', `${k}=${v}`)
	}
	const res = await gh(args)
	if (!res.ok) throw new Error(res.err || res.out || 'GitHub GraphQL call failed')
	const parsed = JSON.parse(res.out) as { data?: Record<string, any>; errors?: { message: string }[] }
	if (parsed.errors?.length && !parsed.data) throw new Error(parsed.errors.map((e) => e.message).join('; '))
	return parsed.data ?? {}
}

async function paginateSearch(
	query: string,
	searchQuery: string,
	maxItems = 200
): Promise<{ nodes: Record<string, any>[]; rateRemaining: number | null; rateResetAt: number | null }> {
	const nodes: Record<string, any>[] = []
	let cursor: string | null = null
	let rateRemaining: number | null = null
	let rateResetAt: number | null = null
	while (nodes.length < maxItems) {
		const data = await runGraphQl(query, { q: searchQuery, cursor })
		if (data.rateLimit) {
			if (typeof data.rateLimit.remaining === 'number') rateRemaining = data.rateLimit.remaining
			if (data.rateLimit.resetAt) rateResetAt = parseMs(data.rateLimit.resetAt) || rateResetAt
		}
		const search = data.search
		const pageNodes = Array.isArray(search?.nodes) ? search.nodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		nodes.push(...pageNodes)
		if (!search?.pageInfo?.hasNextPage || !search?.pageInfo?.endCursor || !pageNodes.length) break
		cursor = String(search.pageInfo.endCursor)
	}
	return { nodes: nodes.slice(0, maxItems), rateRemaining, rateResetAt }
}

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

	const rawDecision = String(node.reviewDecision ?? '')
	const reviewDecision: CockpitPr['reviewDecision'] =
		rawDecision === 'APPROVED' || rawDecision === 'CHANGES_REQUESTED' || rawDecision === 'REVIEW_REQUIRED' ? rawDecision : ''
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
		mentionedLinearIds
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
		mentionedLinearIds
	}
}

function parseReviewHit(node: Record<string, any>, via: 'direct' | `team:${string}`, viewer: string | null): CockpitReviewSearchHit | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number || node.isDraft === true) return null
	const reqNodes = Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : []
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
		via,
		asCodeOwner
	}
}

export type FetchGitHubOptions = {
	trackedRepos: string[]
	reviewTeamConfigs: { repo: string; teams: string[] }[]
	knownTeamKeys: string[]
	viewerLogin?: string | null
	now?: () => number
}

export async function fetchGitHubCockpitSnapshot(options: FetchGitHubOptions): Promise<GitHubCockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	let login = options.viewerLogin ?? null
	try {
		if (!login) {
			const who = await gh(['api', 'user', '--jq', '.login'])
			if (!who.ok || !who.out.trim()) throw new Error(who.err || who.out || 'gh is not signed in')
			login = who.out.trim()
		}
		const sinceIso = new Date(fetchedAt - 72 * 60 * 60 * 1000).toISOString().slice(0, 19) + 'Z'
		const sinceMs = fetchedAt - 72 * 60 * 60 * 1000

		const [openRes, mergedRes, givenRes] = await Promise.all([
			paginateSearch(OPEN_PRS_QUERY, 'is:pr is:open author:@me', 200),
			paginateSearch(MERGED_PRS_QUERY, `is:pr is:merged author:@me merged:>${sinceIso}`, 100),
			paginateSearch(REVIEWS_GIVEN_QUERY, `is:pr reviewed-by:@me -author:@me updated:>${sinceIso}`, 50)
		])

		let rateRemaining = openRes.rateRemaining ?? mergedRes.rateRemaining ?? givenRes.rateRemaining
		let rateResetAt = openRes.rateResetAt ?? mergedRes.rateResetAt ?? givenRes.rateResetAt

		// Scoped human mentions query (only tracked repo owners when known).
		const owners = [...new Set(options.trackedRepos.map((r) => r.split('/')[0]).filter(Boolean))]
		const ownerQual = owners.length && owners.length <= 6 ? owners.map((o) => `org:${o}`).join(' ') : ''
		const mentionQuery = `is:pr mentions:@me -author:@me updated:>${sinceIso}${ownerQual ? ` ${ownerQual}` : ''}`
		const mentionsRes = await paginateSearch(MENTIONS_QUERY, mentionQuery, 50).catch(() => ({ nodes: [], rateRemaining: null, rateResetAt: null }))
		if (mentionsRes.rateRemaining !== null) rateRemaining = mentionsRes.rateRemaining

		const openPrs = openRes.nodes.map((n) => parseOpenPrNode(n, login, options.knownTeamKeys))
		const mergedPrs = mergedRes.nodes.map((n) => parseMergedPrNode(n, options.knownTeamKeys))

		const mentions: CockpitMention[] = []
		for (const n of mentionsRes.nodes) {
			const repo = String(n.repository?.nameWithOwner ?? '').toLowerCase()
			const comments = Array.isArray(n.comments?.nodes) ? n.comments.nodes : []
			for (const c of comments) {
				if (!isOtherHuman(c?.author, login)) continue
				const at = parseMs(c.createdAt)
				if (at < sinceMs) continue
				const body = String(c.body ?? '')
				if (login && !body.toLowerCase().includes(`@${login.toLowerCase()}`)) continue
				mentions.push({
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

		const reviewsGiven: CockpitReviewGiven[] = []
		for (const n of givenRes.nodes) {
			const repo = String(n.repository?.nameWithOwner ?? '').toLowerCase()
			const reviews = Array.isArray(n.reviews?.nodes) ? n.reviews.nodes : []
			let latestAt = 0
			for (const r of reviews) {
				if (!sameLogin(r?.author?.login, login)) continue
				const at = parseMs(r.submittedAt)
				if (at >= sinceMs && at > latestAt) latestAt = at
			}
			if (latestAt > 0) {
				reviewsGiven.push({
					repo,
					number: Number(n.number),
					title: String(n.title ?? ''),
					url: String(n.url ?? ''),
					at: latestAt
				})
			}
		}

		// Dedicated read-only review searches: 1 global direct query + per configured repo/team queries.
		const reviewHitsByUrl = new Map<string, CockpitReviewSearchHit>()
		let reviewsTruncated = false

		const directData = await runGraphQl(COCKPIT_REVIEW_SEARCH_QUERY, { q: 'is:pr is:open draft:false user-review-requested:@me' }).catch(() => null)
		if (directData?.rateLimit?.remaining !== undefined) rateRemaining = Number(directData.rateLimit.remaining)
		if (Number(directData?.search?.issueCount ?? 0) > 50) reviewsTruncated = true
		for (const node of directData?.search?.nodes ?? []) {
			const hit = parseReviewHit(node, 'direct', login)
			if (hit && !sameLogin(hit.author, login)) reviewHitsByUrl.set(hit.url.toLowerCase(), hit)
		}

		const teamJobs: { repo: string; team: string; q: string }[] = []
		for (const cfg of options.reviewTeamConfigs) {
			const [owner] = cfg.repo.split('/')
			if (!owner) continue
			for (const team of cfg.teams) {
				teamJobs.push({
					repo: cfg.repo.toLowerCase(),
					team: team.toLowerCase(),
					q: `is:pr is:open draft:false repo:${cfg.repo} team-review-requested:${owner}/${team}`
				})
			}
		}

		await Promise.all(
			teamJobs.map(async (job) => {
				const data = await runGraphQl(COCKPIT_REVIEW_SEARCH_QUERY, { q: job.q }).catch(() => null)
				if (data?.rateLimit?.remaining !== undefined) rateRemaining = Number(data.rateLimit.remaining)
				if (Number(data?.search?.issueCount ?? 0) > 50) reviewsTruncated = true
				for (const node of data?.search?.nodes ?? []) {
					const hit = parseReviewHit(node, `team:${job.team}`, login)
					if (!hit || sameLogin(hit.author, login)) continue
					const key = hit.url.toLowerCase()
					// Direct review requests take precedence over team hits for the same PR.
					if (!reviewHitsByUrl.has(key)) reviewHitsByUrl.set(key, hit)
					else if (hit.asCodeOwner) reviewHitsByUrl.get(key)!.asCodeOwner = true
				}
			})
		)

		return {
			ok: true,
			fetchedAt,
			error: null,
			login,
			rateRemaining,
			rateResetAt,
			reviewsTruncated,
			openPrs,
			mergedPrs,
			mentions,
			reviewsGiven,
			reviewHits: [...reviewHitsByUrl.values()]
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

const LINEAR_ISSUE_FIELDS = `
	id identifier title url updatedAt priorityLabel
	state { name type }
	team { key }
	labels(first: 20) { nodes { name } }
	assignee { name }
	project { name }
	attachments(first: 20) { nodes { url sourceType title } }
	inverseRelations(first: 50) {
		nodes {
			type
			issue { identifier title url state { name type } assignee { name } }
		}
	}
`

const LINEAR_CORE_QUERY = `query {
	viewer {
		id
		name
		assignedIssues(first: 50, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
			nodes { ${LINEAR_ISSUE_FIELDS} }
		}
	}
	teams(first: 50) {
		nodes {
			id key name
			states(first: 50) { nodes { id name type position } }
		}
	}
}`

const LINEAR_ATTACHMENTS_QUERY = `query($urls: [String!]!) {
	attachments(first: 50, filter: { url: { in: $urls } }) {
		nodes {
			url
			issue { ${LINEAR_ISSUE_FIELDS} }
		}
	}
}`

const LINEAR_BATCH_ISSUES_QUERY = `query($filter: IssueFilter!) {
	issues(first: 50, filter: $filter) {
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

export type FetchLinearOptions = {
	apiKey: string | null
	prUrls: string[]
	prAndThreadTexts: string[]
	now?: () => number
}

export async function fetchLinearCockpitSnapshot(options: FetchLinearOptions): Promise<LinearCockpitSnapshot> {
	const now = options.now ?? Date.now
	const fetchedAt = now()
	if (!options.apiKey) {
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
		const core = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_CORE_QUERY)
		const viewerId = core.viewer?.id ? String(core.viewer.id) : null
		const viewer = core.viewer?.name ? String(core.viewer.name) : null
		const teams: CockpitLinearTeam[] = (core.teams?.nodes ?? []).map((t: any) => ({
			id: String(t.id),
			key: String(t.key).toUpperCase(),
			name: String(t.name ?? t.key),
			states: (t.states?.nodes ?? [])
				.map((s: any) => ({ id: String(s.id), name: String(s.name), type: String(s.type), position: Number(s.position ?? 0) }))
				.sort((a: any, b: any) => a.position - b.position)
		}))
		const allTeamKeys = teams.map((t) => t.key)
		const byId = new Map<string, CockpitLinearIssue>()
		for (const raw of core.viewer?.assignedIssues?.nodes ?? []) {
			const parsed = parseLinearIssue(raw, viewer)
			if (parsed) byId.set(parsed.identifier, { ...parsed, assignedToMe: true })
		}

		// Reverse PR attachment lookup in chunks of 25 URLs.
		const uniqueUrls = [...new Set(options.prUrls.filter(Boolean))]
		for (let i = 0; i < uniqueUrls.length; i += 25) {
			const chunk = uniqueUrls.slice(i, i + 25)
			const attRes = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_ATTACHMENTS_QUERY, { urls: chunk }).catch(() => null)
			for (const node of attRes?.attachments?.nodes ?? []) {
				const parsed = parseLinearIssue(node?.issue, viewer)
				if (!parsed) continue
				const existing = byId.get(parsed.identifier)
				const url = typeof node?.url === 'string' ? node.url : ''
				if (existing) {
					if (url && !existing.linkedPrUrls.includes(url)) existing.linkedPrUrls.push(url)
				} else {
					if (url && !parsed.linkedPrUrls.includes(url)) parsed.linkedPrUrls.push(url)
					byId.set(parsed.identifier, parsed)
				}
			}
		}

		// Explicit ID lookup from PR titles, PR branches, and T3 thread titles using ALL Linear team keys.
		const neededIds = new Set<string>()
		for (const txt of options.prAndThreadTexts) {
			for (const id of extractLinearIds(txt, allTeamKeys)) {
				if (!byId.has(id)) neededIds.add(id)
			}
		}
		const missingList = [...neededIds]
		for (let i = 0; i < missingList.length; i += 25) {
			const chunk = missingList.slice(i, i + 25)
			const or = chunk
				.map((id) => {
					const m = id.match(/^([A-Z][A-Z0-9_]*)-(\d+)$/)
					return m ? { team: { key: { eq: m[1] } }, number: { eq: Number(m[2]) } } : null
				})
				.filter(Boolean)
			if (!or.length) continue
			const batch = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_BATCH_ISSUES_QUERY, { filter: { or } }).catch(() => null)
			for (const raw of batch?.issues?.nodes ?? []) {
				const parsed = parseLinearIssue(raw, viewer)
				if (parsed && !byId.has(parsed.identifier)) byId.set(parsed.identifier, parsed)
			}
		}

		// Isolated personal IssueNotification query (never takes down assignedIssues on schema/API error).
		let notifications: CockpitLinearNotification[] = []
		let notificationsError: string | null = null
		try {
			const sinceIso = new Date(fetchedAt - 14 * 24 * 60 * 60 * 1000).toISOString()
			const nRes = await linearRequest<Record<string, any>>(options.apiKey, LINEAR_NOTIFICATIONS_QUERY, {
				filter: { type: { in: LINEAR_ISSUE_NOTIF_TYPES }, createdAt: { gte: sinceIso } }
			})
			for (const n of nRes?.notifications?.nodes ?? []) {
				if (!n?.id || n.readAt) continue
				if (n.snoozedUntilAt && parseMs(n.snoozedUntilAt) > fetchedAt) continue
				const who = String(n.actor?.name ?? n.externalUserActor?.name ?? 'Someone')
				const issueId = n.issue?.identifier ? String(n.issue.identifier) : null
				const issueTitle = n.issue?.title ? String(n.issue.title) : null
				const issueUrl = n.issue?.url ? String(n.issue.url) : null
				const excerpt = cleanExcerpt(n.comment?.body, 240) || issueTitle || String(n.type ?? 'Linear update')
				notifications.push({
					id: String(n.id),
					type: String(n.type ?? ''),
					createdAt: parseMs(n.createdAt),
					who,
					issueIdentifier: issueId,
					issueTitle,
					issueUrl,
					excerpt,
					url: String(n.comment?.url ?? issueUrl ?? '')
				})
			}
		} catch (err) {
			notificationsError = (err as Error).message.slice(0, 200)
		}

		return {
			ok: true,
			connected: true,
			fetchedAt,
			error: null,
			notificationsError,
			viewerId,
			viewer,
			teams,
			issues: [...byId.values()],
			notifications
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

const LINEAR_TEAMS_QUERY = `query {
	viewer { id name }
	teams(first: 50) {
		nodes {
			id key name
			states(first: 50) { nodes { id name type position } }
		}
	}
}`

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
	const teams: CockpitLinearTeam[] = (res.teams?.nodes ?? []).map((t: any) => ({
		id: String(t.id),
		key: String(t.key).toUpperCase(),
		name: String(t.name ?? t.key),
		states: (t.states?.nodes ?? [])
			.map((s: any) => ({ id: String(s.id), name: String(s.name), type: String(s.type), position: Number(s.position ?? 0) }))
			.sort((a: any, b: any) => a.position - b.position)
	}))
	return {
		teams,
		viewerId: res.viewer?.id ? String(res.viewer.id) : cachedViewerId,
		viewerName: res.viewer?.name ? String(res.viewer.name) : cachedViewerName
	}
}

async function fetchLinearIssueByIdentifier(apiKey: string, identifier: string, viewerName: string | null): Promise<CockpitLinearIssue | null> {
	const m = identifier.trim().toUpperCase().match(/^([A-Z][A-Z0-9_]*)-(\d+)$/)
	if (!m) return null
	const res = await linearRequest<Record<string, any>>(apiKey, LINEAR_BATCH_ISSUES_QUERY, {
		filter: { or: [{ team: { key: { eq: m[1] } }, number: { eq: Number(m[2]) } }] }
	})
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
