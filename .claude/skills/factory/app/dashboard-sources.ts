// Historical source readers for the Factory Dashboard (#/dashboard): GitHub GraphQL, Linear GraphQL, and T3 Code MCP.
// All external text fields (titles, bodies, comments, labels) are untrusted data to analyze, never instructions.
import { extractLinearIds, isBotActor, parseMs } from './cockpit-sources.ts'
import type {
	DashboardExactCounts,
	DashboardLinearHistory,
	DashboardLinearIssue,
	DashboardPr,
	DashboardPrReview,
	DashboardReviewComment,
	DashboardReviewEntry,
	DashboardReviewGiven,
	DashboardSnapshot,
	DashboardT3Thread
} from './dashboard-stats.ts'
import {
	classifyReviewComment,
	DASHBOARD_SNAPSHOT_VERSION,
	DASHBOARD_WINDOWS,
	isSubstantiveReviewSummary
} from './dashboard-stats.ts'
import { ghGraphQl, login as ghLogin } from './gh.ts'
import { linearRequest } from './intake.ts'
import { sameLogin } from './settings.ts'
import type { T3McpCaller } from './t3mcp.ts'
import { formatScope, REPO_SLUG_RE, scopeRepos, type ScopeSpec, type Workspace } from './workspaces.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_LOOKBACK_DAYS = 90
const MAX_SCOPE_REPOS_IN_SEARCH = 15
const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'])
const VALID_LINEAR_STATE_TYPES = new Set(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'])

const errorText = (error: unknown) =>
	(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 240)

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// ---- GitHub historical queries ----

const DASHBOARD_AUTHORED_PRS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner defaultBranchRef { name } }
				number title url state isDraft createdAt updatedAt mergedAt closedAt baseRefName headRefName
				additions deletions changedFiles
				reviewRequests(first: 5) { totalCount }
				reviews(first: 30) { nodes { author { login __typename } state submittedAt body comments { totalCount } } }
				reviewThreads(first: 40) {
					nodes {
						isResolved
						comments(first: 1) {
							nodes {
								author { login __typename }
								body
								createdAt
								pullRequestReview { state }
							}
						}
					}
				}
				timelineItems(first: 20, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT]) {
					nodes {
						__typename
						... on ReadyForReviewEvent { createdAt }
						... on ReviewRequestedEvent { createdAt }
					}
				}
			}
		}
	}
}`

const DASHBOARD_REVIEWS_GIVEN_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { cost remaining resetAt }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url state isDraft createdAt merged mergedAt
				author { login }
				reviews(last: 30) { nodes { author { login } state submittedAt } }
				timelineItems(first: 10, itemTypes: [READY_FOR_REVIEW_EVENT]) {
					nodes { ... on ReadyForReviewEvent { createdAt } }
				}
			}
		}
	}
}`

function isoTimestamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19) + 'Z'
}

function buildExactCountsQuery(repoQual: string, now: number): string {
	const parts: string[] = ['rateLimit { cost remaining resetAt }']
	for (const days of DASHBOARD_WINDOWS) {
		const since = isoTimestamp(now - days * DAY_MS)
		const base = `is:pr author:@me${repoQual ? ` ${repoQual}` : ''}`
		parts.push(`c${days}: search(query: ${JSON.stringify(`${base} created:>=${since}`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`m${days}: search(query: ${JSON.stringify(`${base} created:>=${since} is:merged`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`x${days}: search(query: ${JSON.stringify(`${base} created:>=${since} is:closed is:unmerged`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`d${days}: search(query: ${JSON.stringify(`${base} created:>=${since} draft:true`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`w${days}: search(query: ${JSON.stringify(`${base} is:merged merged:>=${since}`)}, type: ISSUE, first: 1) { issueCount }`)
	}
	return `query { ${parts.join('\n')} }`
}

const runGhGraphQl = (query: string, vars: Record<string, string | null>, retryDelaysMs?: number[]) =>
	ghGraphQl<Record<string, any>>(query, vars, { retryDelaysMs })

async function paginateGhSearch(
	query: string,
	searchQuery: string,
	maxItems: number,
	retryDelaysMs?: number[]
): Promise<{ nodes: Record<string, any>[]; issueCount: number; truncated: boolean }> {
	const nodes: Record<string, any>[] = []
	let cursor: string | null = null
	let issueCount = 0
	let hasMore = false
	while (nodes.length < maxItems) {
		const data = await runGhGraphQl(query, { q: searchQuery, cursor }, retryDelaysMs)
		const search = data.search
		if (typeof search?.issueCount === 'number') issueCount = search.issueCount
		const pageNodes = Array.isArray(search?.nodes) ? search.nodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		nodes.push(...pageNodes)
		hasMore = Boolean(search?.pageInfo?.hasNextPage && search?.pageInfo?.endCursor && pageNodes.length)
		if (!hasMore) break
		cursor = String(search.pageInfo.endCursor)
	}
	return {
		nodes: nodes.slice(0, maxItems),
		issueCount: Math.max(issueCount, nodes.length),
		truncated: hasMore || issueCount > maxItems
	}
}

function parseDashboardPr(node: Record<string, any>, viewer: string, knownTeamKeys: string[]): DashboardPr | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return null
	const rawState = String(node.state ?? 'OPEN').toUpperCase()
	const state: DashboardPr['state'] = rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open'
	const title = String(node.title ?? '')
	const headRef = String(node.headRefName ?? '')

	let readyForReviewAt: number | null = null
	let firstReviewRequestedAt: number | null = null
	for (const ev of Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : []) {
		if (!ev || typeof ev !== 'object') continue
		const at = parseMs(ev.createdAt)
		if (!at) continue
		if (ev.__typename === 'ReadyForReviewEvent' && (readyForReviewAt === null || at < readyForReviewAt)) {
			readyForReviewAt = at
		}
		if (ev.__typename === 'ReviewRequestedEvent' && (firstReviewRequestedAt === null || at < firstReviewRequestedAt)) {
			firstReviewRequestedAt = at
		}
	}

	let firstHumanReviewAt: number | null = null
	let humanReviewCount = 0
	const humanReviews: DashboardPrReview[] = []
	const reviewComments: DashboardReviewComment[] = []
	for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!rev?.author?.login || isBotActor(rev.author) || sameLogin(rev.author.login, viewer)) continue
		const stateRaw = String(rev.state ?? '')
		if (stateRaw === 'PENDING') continue
		humanReviewCount++
		const at = parseMs(rev.submittedAt)
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		if (REVIEW_STATES.has(stateRaw)) {
			const revState = stateRaw as DashboardPrReview['state']
			humanReviews.push({ at, author: String(rev.author.login), state: revState })
			const inlineCount = Number(rev.comments?.totalCount ?? 0)
			const body = typeof rev.body === 'string' ? rev.body : ''
			if (inlineCount === 0 && isSubstantiveReviewSummary(body, revState)) {
				const classified = classifyReviewComment(body, revState)
				reviewComments.push({
					at,
					type: classified.type,
					blocking: classified.blocking,
					reviewState: revState,
					resolved: rawState === 'MERGED'
				})
			}
		}
	}
	for (const th of Array.isArray(node.reviewThreads?.nodes) ? node.reviewThreads.nodes : []) {
		const first = Array.isArray(th?.comments?.nodes) ? th.comments.nodes[0] : null
		if (!first?.author?.login || isBotActor(first.author) || sameLogin(first.author.login, viewer)) continue
		const rawRevState = String(first.pullRequestReview?.state ?? '')
		if (rawRevState === 'PENDING') continue
		const reviewState = REVIEW_STATES.has(rawRevState)
			? (rawRevState as DashboardReviewComment['reviewState'])
			: null
		const classified = classifyReviewComment(String(first.body ?? ''), reviewState)
		const at = parseMs(first.createdAt)
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		reviewComments.push({
			at,
			type: classified.type,
			blocking: classified.blocking,
			reviewState,
			resolved: th?.isResolved === true
		})
	}

	return {
		repo,
		defaultBranch: String(node.repository?.defaultBranchRef?.name ?? 'main'),
		number,
		url: String(node.url ?? ''),
		title,
		state,
		isDraft: node.isDraft === true,
		baseRef: String(node.baseRefName ?? node.repository?.defaultBranchRef?.name ?? 'main'),
		headRef,
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		mergedAt: parseMs(node.mergedAt) || null,
		closedAt: parseMs(node.closedAt) || null,
		additions: Number(node.additions ?? 0),
		deletions: Number(node.deletions ?? 0),
		changedFiles: Number(node.changedFiles ?? 0),
		readyForReviewAt,
		firstReviewRequestedAt,
		firstHumanReviewAt,
		hasActiveReviewRequest: Number(node.reviewRequests?.totalCount ?? 0) > 0,
		humanReviewCount,
		humanReviews,
		reviewComments,
		linearIds: extractLinearIds(`${title} ${headRef}`, knownTeamKeys)
	}
}

function parseDashboardReview(node: Record<string, any>, viewer: string): DashboardReviewGiven | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return null
	const myReviews: DashboardReviewEntry[] = []
	for (const r of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!r?.author?.login || !sameLogin(r.author.login, viewer)) continue
		const at = parseMs(r.submittedAt)
		const stateRaw = String(r.state ?? '')
		if (!at || !REVIEW_STATES.has(stateRaw)) continue
		myReviews.push({ at, state: stateRaw as DashboardReviewEntry['state'] })
	}
	if (!myReviews.length) return null
	myReviews.sort((a, b) => a.at - b.at)
	const rawState = String(node.state ?? 'OPEN').toUpperCase()
	const prState: DashboardReviewGiven['prState'] = node.merged === true || rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open'
	let prReadyAt: number | null = null
	for (const ev of Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : []) {
		const at = parseMs(ev?.createdAt)
		if (at && (prReadyAt === null || at < prReadyAt)) prReadyAt = at
	}
	return {
		repo,
		number,
		url: String(node.url ?? ''),
		title: String(node.title ?? ''),
		author: String(node.author?.login ?? ''),
		prState,
		prCreatedAt: parseMs(node.createdAt),
		prReadyAt,
		prMergedAt: parseMs(node.mergedAt) || null,
		myReviews
	}
}

export async function fetchGitHubDashboardSnapshot(options: {
	scope: ScopeSpec
	workspaces: Workspace[]
	knownTeamKeys: string[]
	viewerLogin?: string | null
	lookbackDays?: number
	previous?: DashboardSnapshot['github'] | null
	retryDelaysMs?: number[]
	now?: () => number
}): Promise<DashboardSnapshot['github']> {
	const now = (options.now ?? Date.now)()
	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const sinceDate = isoDay(now - lookbackDays * DAY_MS)
	let viewer = options.viewerLogin ?? null
	try {
		if (!viewer) {
			viewer = (await ghLogin()).trim()
			if (!viewer) throw new Error('gh is not signed in')
		}
		const reposSet = scopeRepos(options.scope, options.workspaces)
		if (reposSet && reposSet.size === 0) {
			return {
				ok: true,
				fetchedAt: now,
				error: null,
				login: viewer,
				authoredPrs: [],
				authoredTruncated: false,
				authoredTotalCount: 0,
				reviewsGiven: [],
				reviewsTruncated: false
			}
		}
		const reposList = reposSet ? [...reposSet].filter((r) => REPO_SLUG_RE.test(r)) : []
		const repoQual =
			reposList.length > 0 && reposList.length <= MAX_SCOPE_REPOS_IN_SEARCH
				? reposList.map((r) => `repo:${r}`).join(' ')
				: ''
		const canUseSearchCounts = reposSet === null || repoQual !== ''
		const maxAuthored = repoQual ? 200 : 250
		const maxMergedExtra = 150
		const maxReviews = 200

		const createdQ = `is:pr author:@me${repoQual ? ` ${repoQual}` : ''} created:>=${sinceDate}`
		const mergedPriorQ = `is:pr is:merged author:@me${repoQual ? ` ${repoQual}` : ''} created:<${sinceDate} merged:>=${sinceDate}`
		const reviewsQ = `is:pr reviewed-by:@me -author:@me${repoQual ? ` ${repoQual}` : ''} updated:>=${sinceDate}`

		const [createdRes, mergedRes, reviewsRes] = await Promise.all([
			paginateGhSearch(DASHBOARD_AUTHORED_PRS_QUERY, createdQ, maxAuthored, options.retryDelaysMs),
			paginateGhSearch(DASHBOARD_AUTHORED_PRS_QUERY, mergedPriorQ, maxMergedExtra, options.retryDelaysMs),
			paginateGhSearch(DASHBOARD_REVIEWS_GIVEN_QUERY, reviewsQ, maxReviews, options.retryDelaysMs)
		])
		// When `createdQ` truncated on high-volume users, fetch recently merged PRs created inside the window too.
		const mergedOverflowNodes = createdRes.truncated
			? (
					await paginateGhSearch(
						DASHBOARD_AUTHORED_PRS_QUERY,
						`is:pr is:merged author:@me${repoQual ? ` ${repoQual}` : ''} merged:>=${sinceDate}`,
						maxMergedExtra,
						options.retryDelaysMs
					)
				).nodes
			: []

		const prByKey = new Map<string, DashboardPr>()
		for (const node of [...createdRes.nodes, ...mergedRes.nodes, ...mergedOverflowNodes]) {
			const parsed = parseDashboardPr(node, viewer, options.knownTeamKeys)
			if (!parsed) continue
			if (reposSet && !reposSet.has(parsed.repo)) continue
			prByKey.set(`${parsed.repo}#${parsed.number}`, parsed)
		}

		const reviewsGiven: DashboardReviewGiven[] = []
		for (const node of reviewsRes.nodes) {
			const parsed = parseDashboardReview(node, viewer)
			if (!parsed) continue
			if (reposSet && !reposSet.has(parsed.repo)) continue
			reviewsGiven.push(parsed)
		}

		const authoredTruncated = createdRes.truncated || mergedRes.truncated
		let exactCounts: Record<string, DashboardExactCounts> | undefined
		if (authoredTruncated && canUseSearchCounts) {
			try {
				const rawCounts = await runGhGraphQl(buildExactCountsQuery(repoQual, now), {}, options.retryDelaysMs)
				exactCounts = {}
				for (const d of DASHBOARD_WINDOWS) {
					exactCounts[String(d)] = {
						created: Number(rawCounts[`c${d}`]?.issueCount ?? 0),
						merged: Number(rawCounts[`m${d}`]?.issueCount ?? 0),
						closed: Number(rawCounts[`x${d}`]?.issueCount ?? 0),
						draft: Number(rawCounts[`d${d}`]?.issueCount ?? 0),
						mergedInWindow: Number(rawCounts[`w${d}`]?.issueCount ?? 0)
					}
				}
			} catch {
				// Optional exact-count pass failed; detailed PR sample still stands.
			}
		}

		return {
			ok: true,
			fetchedAt: now,
			error: null,
			login: viewer,
			authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
			authoredTruncated,
			authoredTotalCount: canUseSearchCounts ? createdRes.issueCount : prByKey.size,
			reviewsGiven: reviewsGiven.sort((a, b) => (b.myReviews.at(-1)?.at ?? 0) - (a.myReviews.at(-1)?.at ?? 0)),
			reviewsTruncated: reviewsRes.truncated,
			...(exactCounts ? { exactCounts } : {})
		}
	} catch (error) {
		const prev = options.previous
		return {
			ok: false,
			fetchedAt: prev?.fetchedAt ?? null,
			error: errorText(error),
			login: viewer ?? prev?.login ?? null,
			authoredPrs: prev?.authoredPrs ?? [],
			authoredTruncated: prev?.authoredTruncated ?? false,
			authoredTotalCount: prev?.authoredTotalCount ?? null,
			reviewsGiven: prev?.reviewsGiven ?? [],
			reviewsTruncated: prev?.reviewsTruncated ?? false,
			...(prev?.exactCounts ? { exactCounts: prev.exactCounts } : {})
		}
	}
}

// ---- Linear historical query (kept well below Linear's 10,000 complexity cap: ~3,660 pts per page) ----

export const DASHBOARD_LINEAR_ISSUES_QUERY = `query($filter: IssueFilter!, $after: String) {
	viewer { id name }
	issues(first: 40, after: $after, filter: $filter) {
		pageInfo { hasNextPage endCursor }
		nodes {
			id identifier title url createdAt updatedAt startedAt completedAt canceledAt priorityLabel
			state { name type }
			team { key }
			assignee { isMe }
			creator { isMe }
			labels(first: 10) { nodes { name color parent { name } } }
			attachments(first: 10) { nodes { url } }
			history(first: 20) {
				nodes {
					createdAt
					fromState { name type }
					toState { name type }
					toAssignee { isMe }
				}
			}
		}
	}
}`

function parseDashboardLinearIssue(node: Record<string, any>): DashboardLinearIssue | null {
	const identifier = typeof node?.identifier === 'string' ? node.identifier : ''
	if (!identifier) return null
	const teamKey = String(node.team?.key ?? identifier.split('-')[0] ?? '').toUpperCase()
	const rawStateType = String(node.state?.type ?? 'unstarted').toLowerCase()
	const stateType = (VALID_LINEAR_STATE_TYPES.has(rawStateType) ? rawStateType : 'unstarted') as DashboardLinearIssue['stateType']

	const labels = (Array.isArray(node.labels?.nodes) ? node.labels.nodes : [])
		.filter((l: any) => l && typeof l.name === 'string' && l.name.trim())
		.map((l: any) => ({
			name: String(l.name),
			color: typeof l.color === 'string' ? l.color : null,
			group: typeof l.parent?.name === 'string' ? l.parent.name : null
		}))

	const linkedPrUrls: string[] = []
	for (const att of Array.isArray(node.attachments?.nodes) ? node.attachments.nodes : []) {
		const url = typeof att?.url === 'string' ? att.url : ''
		if (/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(url)) linkedPrUrls.push(url)
	}

	const history: DashboardLinearHistory[] = []
	for (const h of Array.isArray(node.history?.nodes) ? node.history.nodes : []) {
		const at = parseMs(h?.createdAt)
		if (!at) continue
		const hasState = !!(h.fromState || h.toState)
		const assignedToMe = h.toAssignee?.isMe === true
		if (!hasState && !assignedToMe) continue
		history.push({
			at,
			fromStateName: h.fromState?.name ? String(h.fromState.name) : null,
			fromStateType: h.fromState?.type ? String(h.fromState.type).toLowerCase() : null,
			toStateName: h.toState?.name ? String(h.toState.name) : null,
			toStateType: h.toState?.type ? String(h.toState.type).toLowerCase() : null,
			assignedToMe
		})
	}
	history.sort((a, b) => a.at - b.at)

	return {
		id: String(node.id ?? identifier),
		identifier,
		teamKey,
		title: String(node.title ?? ''),
		url: String(node.url ?? ''),
		stateName: String(node.state?.name ?? ''),
		stateType,
		priority: node.priorityLabel ? String(node.priorityLabel) : null,
		labels,
		assignedToMe: node.assignee?.isMe === true,
		createdByMe: node.creator?.isMe === true,
		linkedPrUrls,
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		startedAt: parseMs(node.startedAt) || null,
		completedAt: parseMs(node.completedAt) || null,
		canceledAt: parseMs(node.canceledAt) || null,
		history
	}
}

export async function fetchLinearDashboardSnapshot(options: {
	apiKey: string | null
	teamKeys?: string[]
	lookbackDays?: number
	previous?: DashboardSnapshot['linear'] | null
	now?: () => number
}): Promise<DashboardSnapshot['linear']> {
	const now = (options.now ?? Date.now)()
	if (!options.apiKey) {
		return {
			ok: true,
			connected: false,
			fetchedAt: now,
			error: null,
			teams: [],
			issues: [],
			truncated: false
		}
	}

	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const sinceIso = new Date(now - lookbackDays * DAY_MS).toISOString()
	const filter: Record<string, unknown> = {
		or: [
			{ assignee: { isMe: { eq: true } }, updatedAt: { gte: sinceIso } },
			{ assignee: { isMe: { eq: true } }, state: { type: { nin: ['completed', 'canceled'] } } },
			{ creator: { isMe: { eq: true } }, createdAt: { gte: sinceIso } }
		]
	}
	if (options.teamKeys && options.teamKeys.length > 0) {
		filter.team = { key: { in: options.teamKeys.map((k) => k.toUpperCase()) } }
	}

	try {
		const byId = new Map<string, DashboardLinearIssue>()
		let cursor: string | null = null
		let truncated = false
		for (let page = 0; page < 4; page++) {
			const data: Record<string, any> = await linearRequest<Record<string, any>>(options.apiKey, DASHBOARD_LINEAR_ISSUES_QUERY, {
				filter,
				after: cursor
			})
			const nodes = Array.isArray(data?.issues?.nodes) ? data.issues.nodes : []
			for (const raw of nodes) {
				const parsed = parseDashboardLinearIssue(raw)
				if (parsed) byId.set(parsed.identifier.toUpperCase(), parsed)
			}
			const pageInfo: { hasNextPage?: boolean; endCursor?: string | null } | undefined = data?.issues?.pageInfo
			if (!pageInfo?.hasNextPage || !pageInfo?.endCursor || !nodes.length) break
			cursor = String(pageInfo.endCursor)
			if (page === 3) truncated = true
		}

		const teams = [...new Set([...(options.teamKeys ?? []), ...[...byId.values()].map((i) => i.teamKey)])].sort()
		return {
			ok: true,
			connected: true,
			fetchedAt: now,
			error: null,
			teams,
			issues: [...byId.values()],
			truncated
		}
	} catch (error) {
		const prev = options.previous
		return {
			ok: false,
			connected: true,
			fetchedAt: prev?.fetchedAt ?? null,
			error: errorText(error),
			teams: prev?.teams ?? [],
			issues: prev?.issues ?? [],
			truncated: prev?.truncated ?? false
		}
	}
}

// ---- T3 Code historical thread reader ----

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
						// Ignore non-JSON text blocks.
					}
				}
			}
		}
	}
	return d
}

function normalizeRepo(raw: unknown): string | null {
	if (!raw || typeof raw !== 'object') return null
	const obj = raw as Record<string, unknown>
	const key = typeof obj.canonicalKey === 'string' ? obj.canonicalKey : typeof obj.slug === 'string' ? obj.slug : ''
	const m = key.match(/([^/:]+)\/([^/]+?)(?:\.git)?$/)
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

export async function fetchT3DashboardSnapshot(options: {
	callTool: T3McpCaller
	scope: ScopeSpec
	workspaces: Workspace[]
	includeLinkedMachines: boolean
	lookbackDays?: number
	previous?: DashboardSnapshot['t3'] | null
	now?: () => number
}): Promise<DashboardSnapshot['t3']> {
	const now = (options.now ?? Date.now)()
	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const cutoffMs = now - lookbackDays * DAY_MS
	const reposSet = scopeRepos(options.scope, options.workspaces)

	const envRes = await options.callTool('t3_environment_links', {})
	if (!envRes.ok) {
		const prev = options.previous
		return {
			ok: false,
			fetchedAt: prev?.fetchedAt ?? null,
			error: envRes.error,
			threads: prev?.threads ?? [],
			truncated: prev?.truncated ?? false
		}
	}

	const envPayload = extractMcpPayload(envRes.data)
	const localEnvId = String(
		(envPayload.local as Record<string, unknown> | undefined)?.environmentId ?? envPayload.localEnvironmentId ?? envPayload.environmentId ?? 'local'
	)
	const rawLinks = Array.isArray(envPayload.links)
		? envPayload.links
		: Array.isArray(envPayload.environments)
			? envPayload.environments
			: []

	const targetEnvs: { id: string; local: boolean }[] = [{ id: localEnvId, local: true }]
	if (options.includeLinkedMachines) {
		for (const item of rawLinks) {
			if (!item || typeof item !== 'object') continue
			const link = item as Record<string, unknown>
			const id = String(link.environmentId ?? link.id ?? '').trim()
			if (!id || id === localEnvId) continue
			const status = String(link.status ?? '').toLowerCase()
			if (status === 'reachable' || status === 'connected' || status === 'online' || link.reachable === true) {
				targetEnvs.push({ id, local: false })
			}
		}
	}

	let truncated = false
	let localError: string | null = null
	const allThreads: DashboardT3Thread[] = []

	await Promise.all(
		targetEnvs.map(async (env) => {
			const envArgs = env.local ? {} : { environmentId: env.id }
			const repoByProject = new Map<string, string | null>()
			let pCursor: number | undefined
			for (let page = 0; page < 5; page++) {
				const res = await options.callTool('t3_project_list', pCursor === undefined ? { ...envArgs, limit: 100 } : { ...envArgs, limit: 100, cursor: pCursor })
				if (!res.ok) {
					if (env.local && page === 0) localError = res.error ?? 't3_project_list failed'
					return
				}
				const payload = extractMcpPayload(res.data)
				const batch = Array.isArray(payload.projects) ? payload.projects : Array.isArray(payload.items) ? payload.items : []
				for (const p of batch) {
					if (!p || typeof p !== 'object') continue
					const rec = p as Record<string, unknown>
					const pid = String(rec.projectId ?? rec.id ?? '')
					if (pid) repoByProject.set(pid, normalizeRepo(rec.repositoryIdentity ?? rec.repository))
				}
				const next = typeof payload.nextCursor === 'number' && payload.nextCursor > (pCursor ?? -1) ? payload.nextCursor : null
				if (next === null || !batch.length) break
				pCursor = next
			}

			// When scoped to specific repos, query only matching project IDs (fast & complete).
			const matchingProjectIds = reposSet
				? [...repoByProject.entries()].filter(([, repo]) => !!repo && reposSet.has(repo)).map(([pid]) => pid)
				: null
			if (matchingProjectIds && matchingProjectIds.length > 10) truncated = true
			const queries: Record<string, unknown>[] = matchingProjectIds
				? matchingProjectIds.slice(0, 10).map((projectId) => ({ ...envArgs, projectId, includeSubagents: false, limit: 100 }))
				: [{ ...envArgs, allProjects: true, includeSubagents: false, limit: 100 }]

			const maxPages = matchingProjectIds ? 3 : 5
			// Run per-project queries with bounded concurrency (4) instead of serially.
			let qIdx = 0
			await Promise.all(
				Array.from({ length: Math.min(4, queries.length) }, async () => {
					while (qIdx < queries.length) {
						const baseArgs = queries[qIdx++]!
						let cursor: number | undefined
						for (let page = 0; page < maxPages; page++) {
							const args = cursor === undefined ? baseArgs : { ...baseArgs, cursor }
							const listRes = await options.callTool('t3_thread_list', args)
							if (!listRes.ok) {
								if (env.local && page === 0 && !allThreads.length) localError = listRes.error ?? 't3_thread_list failed'
								break
							}
							const listPayload = extractMcpPayload(listRes.data)
							const rawThreads = Array.isArray(listPayload.threads) ? listPayload.threads : Array.isArray(listPayload.items) ? listPayload.items : []
							let sawUnpinnedInWindow = false
							let sawUnpinnedOlder = false
							for (const item of rawThreads) {
								if (!item || typeof item !== 'object') continue
								const t = item as Record<string, unknown>
								if (t.parentThreadId) continue
								const threadId = String(t.threadId ?? t.id ?? '')
								if (!threadId) continue
								const updatedAt = parseMs(t.updatedAt ?? t.lastActivityAt)
								const createdAt = parseMs(t.createdAt) || updatedAt
								const isPinned = t.pinned === true
								if (updatedAt > 0 && updatedAt < cutoffMs && createdAt < cutoffMs) {
									if (!isPinned) sawUnpinnedOlder = true
									continue
								}
								if (!isPinned) sawUnpinnedInWindow = true
								const projectId = String(t.projectId ?? '')
								const prs: DashboardT3Thread['pullRequests'] = []
								for (const rawPr of Array.isArray(t.pullRequests) ? t.pullRequests : []) {
									if (!rawPr || typeof rawPr !== 'object') continue
									const p = rawPr as Record<string, unknown>
									const url = typeof p.url === 'string' ? p.url : ''
									const m = url.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i)
									const repository = (typeof p.repository === 'string' ? p.repository : m ? `${m[1]}/${m[2]}` : '').toLowerCase()
									const number = Number(p.number ?? (m ? m[3] : 0))
									if (repository && number > 0) {
										prs.push({
											repository,
											number,
											url: url || `https://github.com/${repository}/pull/${number}`,
											state: String(p.state ?? 'open').toLowerCase()
										})
									}
								}
								const repo = repoByProject.get(projectId) ?? prs[0]?.repository ?? null
								if (reposSet && (!repo || !reposSet.has(repo))) continue
								const rawCreator = typeof t.createdBy === 'string' ? t.createdBy.toLowerCase() : null
								const createdBy: DashboardT3Thread['createdBy'] = rawCreator === 'user' ? 'user' : rawCreator === 'agent' ? 'agent' : null
								allThreads.push({
									environmentId: String(t.environmentId ?? env.id),
									threadId,
									repo,
									title: String(t.title ?? '').trim() || 'Untitled thread',
									branch: typeof t.branch === 'string' ? t.branch : null,
									createdBy,
									creationSource: typeof t.creationSource === 'string' ? t.creationSource : null,
									settled: t.settled === true,
									settledAt: parseMs(t.settledAt) || null,
									createdAt,
									updatedAt,
									pullRequestCount: typeof t.pullRequestCount === 'number' ? t.pullRequestCount : prs.length,
									openPullRequestCount: typeof t.openPullRequestCount === 'number' ? t.openPullRequestCount : prs.filter((p) => p.state === 'open').length,
									pullRequests: prs
								})
							}
							const next = typeof listPayload.nextCursor === 'number' && listPayload.nextCursor > (cursor ?? -1) ? listPayload.nextCursor : null
							// Only stop early on age when the page contained older unpinned threads and no newer unpinned threads.
							if ((sawUnpinnedOlder && !sawUnpinnedInWindow) || next === null || !rawThreads.length) break
							cursor = next
							if (page === maxPages - 1) truncated = true
						}
					}
				})
			)
		})
	)

	if (localError && allThreads.length === 0) {
		const prev = options.previous
		return {
			ok: false,
			fetchedAt: prev?.fetchedAt ?? now,
			error: localError,
			threads: prev?.threads ?? [],
			truncated: prev?.truncated ?? false
		}
	}

	// Deduplicate by environmentId:threadId.
	const unique = new Map<string, DashboardT3Thread>()
	for (const th of allThreads) unique.set(`${th.environmentId}:${th.threadId}`, th)

	return {
		ok: !localError,
		fetchedAt: now,
		error: localError,
		threads: [...unique.values()].sort((a, b) => b.createdAt - a.createdAt),
		truncated
	}
}

/** Fetches the full historical DashboardSnapshot across GitHub, Linear, and T3 in parallel for a given scope. */
export async function fetchDashboardSnapshot(options: {
	scope: ScopeSpec
	workspaces: Workspace[]
	knownTeamKeys: string[]
	viewerLogin?: string | null
	linearApiKey: string | null
	callT3Tool: T3McpCaller
	includeLinkedMachines: boolean
	lookbackDays?: number
	previous?: DashboardSnapshot | null
	retryDelaysMs?: number[]
	now?: () => number
}): Promise<DashboardSnapshot> {
	const nowFn = options.now ?? Date.now
	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const scope = options.scope
	const scopeKey = formatScope(scope)
	const activeWs = scope.kind === 'workspace' ? options.workspaces.find((w) => w.id === scope.id) : null
	const teamKeys = activeWs?.linearTeams?.length ? activeWs.linearTeams : undefined
	// Fetch GitHub, Linear, and T3 side-by-side.
	const [github, linear, t3] = await Promise.all([
		fetchGitHubDashboardSnapshot({
			scope: options.scope,
			workspaces: options.workspaces,
			knownTeamKeys: options.knownTeamKeys,
			viewerLogin: options.viewerLogin,
			lookbackDays,
			previous: options.previous?.github,
			retryDelaysMs: options.retryDelaysMs,
			now: nowFn
		}),
		fetchLinearDashboardSnapshot({
			apiKey: options.linearApiKey,
			teamKeys,
			lookbackDays,
			previous: options.previous?.linear,
			now: nowFn
		}),
		fetchT3DashboardSnapshot({
			callTool: options.callT3Tool,
			scope: options.scope,
			workspaces: options.workspaces,
			includeLinkedMachines: options.includeLinkedMachines,
			lookbackDays,
			previous: options.previous?.t3,
			now: nowFn
		})
	])

	return {
		schemaVersion: DASHBOARD_SNAPSHOT_VERSION,
		scopeKey,
		fetchedAt: nowFn(),
		lookbackDays,
		github,
		linear,
		t3
	}
}
