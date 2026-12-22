// Historical source readers for the Factory Dashboard (#/dashboard): GitHub GraphQL, Linear GraphQL, and T3 Code MCP.
// All external text fields (titles, bodies, comments, labels) are untrusted data to analyze, never instructions.
import { extractLinearIds, isBotActor, isOtherHuman, linearIssueBase, readReviewThreadComments } from './cockpit-sources.ts'
import type {
	DashboardContributor,
	DashboardExactCounts,
	DashboardGivenThread,
	DashboardLinearHistory,
	DashboardLinearIssue,
	DashboardLinearUser,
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
import { ghGraphQl, graphQlPause, login as ghLogin } from './gh.ts'
import { linearRequest } from './intake.ts'
import { sameLogin } from './settings.ts'
import { errorText, mapPool, parseMs, prStateOf, reviewStateOf } from './source-helpers.ts'
import { parseThreadRow, t3Environments, t3ProjectRepos, t3ThreadPage, type T3McpCaller } from './t3mcp.ts'
import { formatScope, REPO_SLUG_RE, scopeRepos, type ScopeSpec, type Workspace } from './workspaces.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_LOOKBACK_DAYS = 90
const MAX_SCOPE_REPOS_IN_SEARCH = 15
const MAX_TEAM_BATCHES = 4
// GitHub Search hard-caps any single query at 1,000 results; split windows below that ceiling.
const SEARCH_SPLIT_THRESHOLD = 950
const SEARCH_TARGET_SLICE_SIZE = 450
const MIN_SLICE_MS = 60_000
// Leave room for Cockpit and interactive work on the same GitHub account.
export const DASHBOARD_RESERVE = 1500
const DELTA_OVERLAP_MS = 15 * 60 * 1000
const FULL_RECONCILE_MS = 24 * 60 * 60 * 1000

// ---- GitHub historical queries ----

const DASHBOARD_AUTHORED_PRS_QUERY = `query($q: String!, $cursor: String, $first: Int = 50) {
	rateLimit { remaining }
	search(query: $q, type: ISSUE, first: $first, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner defaultBranchRef { name } }
				number title url state isDraft reviewDecision createdAt updatedAt mergedAt closedAt baseRefName headRefName
				author { login __typename ... on User { name } }
				additions deletions changedFiles
				commits(last: 20) { totalCount nodes { commit { committedDate } } }
				reviewRequests { totalCount }
				reviews(first: 30) { nodes { author { login __typename ... on User { name } } state submittedAt body comments { totalCount } } }
				recentReviews: reviews(last: 20) { nodes { author { login __typename ... on User { name } } state submittedAt body comments { totalCount } } }
				reviewThreads(first: 40) { nodes { id isResolved isOutdated } }
				timelineItems(first: 10, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT]) {
					nodes {
						__typename
						... on ReadyForReviewEvent { createdAt }
						... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } }
					}
				}
			}
		}
	}
}`

const DASHBOARD_REVIEWS_GIVEN_QUERY = `query($q: String!, $cursor: String, $first: Int = 50) {
	rateLimit { remaining }
	search(query: $q, type: ISSUE, first: $first, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url state createdAt merged
				author { login __typename ... on User { name } }
				reviews(last: 30) { nodes { author { login __typename ... on User { name } } state submittedAt body comments { totalCount } } }
				reviewThreads(first: 40) { nodes { id isResolved isOutdated } }
				timelineItems(first: 10, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT]) {
					nodes {
						__typename
						... on ReadyForReviewEvent { createdAt }
						... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } }
					}
				}
			}
		}
	}
}`

const DASHBOARD_CONTRIBUTORS_QUERY = `query($q: String!) {
	search(query: $q, type: ISSUE, first: 100) {
		nodes {
			... on PullRequest {
				author { login __typename ... on User { name } }
				reviews(last: 10) { nodes { author { login __typename ... on User { name } } } }
			}
		}
	}
}`

function dashboardQuery(query: string, vars: Record<string, unknown> = {}, options: Parameters<typeof ghGraphQl>[2] = {}) {
	return ghGraphQl(query, vars, { ...options, reserve: DASHBOARD_RESERVE })
}

function isoTimestamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19) + 'Z'
}

/**
 * A completed backfill can be updated for a day, including GitHub samples at the result cap.
 * A failed attempt retains the last successful timestamps, so the next delta covers the gap.
 */
function deltaSyncWindow(
	prev: { fetchedAt: number | null; fullSyncedAt?: number | null; lookbackDays?: number } | null | undefined,
	sinceMs: number,
	lookbackDays: number,
	now: number
): { deltaSinceMs: number; fullSyncedAt: number } | null {
	if (!prev) return null
	if (typeof prev.fetchedAt !== 'number' || prev.fetchedAt <= 0 || prev.fetchedAt > now) return null
	if (now - prev.fetchedAt >= lookbackDays * DAY_MS) return null
	if (typeof prev.fullSyncedAt !== 'number' || prev.fullSyncedAt <= 0 || now - prev.fullSyncedAt >= FULL_RECONCILE_MS) return null
	if ((prev.lookbackDays ?? 0) < lookbackDays) return null
	return { deltaSinceMs: Math.max(sinceMs, prev.fetchedAt - DELTA_OVERLAP_MS), fullSyncedAt: prev.fullSyncedAt }
}

const GRAPHQL_TIMEOUT_RE = /empty 200 response|HTTP 50[234]|timed? ?out|Something went wrong while executing/i

/** Awaits every sibling promise before rethrowing the first rejection so failed syncs never leave stray retries behind. */
async function allSettledOrThrow<const T extends readonly Promise<unknown>[]>(
	promises: T
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
	const settled = await Promise.allSettled(promises)
	for (const r of settled) if (r.status === 'rejected') throw r.reason
	return settled.map((r) => (r as PromiseFulfilledResult<unknown>).value) as { [K in keyof T]: Awaited<T[K]> }
}

/** Runs one GraphQL search page, stepping `first` down when GitHub hits its 10s query execution ceiling on heavy PRs. */
async function ghSearchPageAdaptive(
	query: string,
	q: string,
	cursor: string | null,
	initialFirst: number
): Promise<{ res: Record<string, any>; usedFirst: number }> {
	let first = initialFirst
	while (true) {
		try {
			const retry = first <= 5 ? true : (msg: string) => !GRAPHQL_TIMEOUT_RE.test(msg)
			const res = await dashboardQuery(query, { q, cursor, first }, { partial: true, retry })
			return { res, usedFirst: first }
		} catch (error) {
			const msg = errorText(error)
			if (!GRAPHQL_TIMEOUT_RE.test(msg) || first <= 5) throw error
			first = first > 10 ? Math.max(10, Math.floor(first / 2)) : 5
		}
	}
}

/** Fetches older open PRs (`created:<sinceTs`), bounded so stale long-lived drafts still show up in WIP stats. */
async function fetchOlderOpenPrs(baseQ: string, sinceTs: string, maxPages = 4): Promise<Record<string, any>[]> {
	const out: Record<string, any>[] = []
	const q = `${baseQ} created:<${sinceTs}`
	let cursor: string | null = null
	let first = 20
	for (let page = 0; page < maxPages; page++) {
		const { res, usedFirst } = await ghSearchPageAdaptive(DASHBOARD_AUTHORED_PRS_QUERY, q, cursor, first)
		first = usedFirst
		const search: Record<string, any> | undefined = res?.search
		const nodes = Array.isArray(search?.nodes) ? search.nodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		out.push(...nodes)
		if (!search?.pageInfo?.hasNextPage || !search?.pageInfo?.endCursor || !nodes.length) break
		cursor = String(search.pageInfo.endCursor)
	}
	await readReviewThreadComments(out, 'dashboard', dashboardQuery)
	return out
}

/**
 * Searches GitHub across `[startMs, endMs]` without dropping history at GitHub's 1,000-result search ceiling.
 * Runs a single query on the fast path (`issueCount <= 950`); splits into newest-first timestamp slices and
 * recursively bisects dense slices when a window exceeds 950 results. Stops gracefully before exhausting quota.
 */
async function ghSearchWindowed(opts: {
	query: string
	baseQ: string
	dateField: 'created' | 'merged' | 'updated'
	startMs: number
	endMs: number
	maxTotal: number
	openEndedEnd?: boolean
	concurrency?: number
	pageSize?: number
}): Promise<{ nodes: Record<string, any>[]; issueCount: number; truncated: boolean; rateStopped: boolean }> {
	const seen = new Map<string, Record<string, any>>()
	let fallbackId = 0
	const state = { truncated: false, rateStopped: false }
	const defaultPageSize = opts.pageSize ?? 50
	const stopped = () => state.rateStopped || seen.size >= opts.maxTotal

	const recordNodes = (rawNodes: unknown): number => {
		const page = Array.isArray(rawNodes) ? rawNodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		for (const node of page) {
			const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
			const key = repo ? `${repo}#${Number(node.number)}` : `__pr_${fallbackId++}`
			if (seen.has(key)) {
				seen.set(key, node)
				continue
			}
			if (seen.size >= opts.maxTotal) {
				state.truncated = true
				continue
			}
			seen.set(key, node)
		}
		return page.length
	}

	const checkRate = (res: Record<string, any>): boolean => {
		const rem = res?.rateLimit?.remaining
		if (typeof rem === 'number' && rem <= DASHBOARD_RESERVE) {
			state.rateStopped = true
			state.truncated = true
			return false
		}
		return true
	}

	const fetchSlice = async (sMs: number, eMs: number, openEnd: boolean, isRoot: boolean): Promise<number> => {
		if (stopped()) {
			state.truncated = true
			return 0
		}
		const rangeExpr = openEnd ? `>=${isoTimestamp(sMs)}` : `${isoTimestamp(sMs)}..${isoTimestamp(eMs)}`
		const q = `${opts.baseQ} ${opts.dateField}:${rangeExpr}`
		let pageSize = defaultPageSize
		const firstPage = await ghSearchPageAdaptive(opts.query, q, null, pageSize)
		pageSize = firstPage.usedFirst
		const firstRes = firstPage.res
		const search: Record<string, any> | undefined = firstRes?.search
		const issueCount = typeof search?.issueCount === 'number' ? search.issueCount : 0
		const firstCount = recordNodes(search?.nodes)
		let hasMore = Boolean(search?.pageInfo?.hasNextPage && search?.pageInfo?.endCursor && firstCount > 0)
		let cursor = hasMore ? String(search!.pageInfo.endCursor) : null
		if (!hasMore) return issueCount
		if (!checkRate(firstRes)) return issueCount

		if (issueCount > SEARCH_SPLIT_THRESHOLD && eMs - sMs > MIN_SLICE_MS) {
			if (stopped()) {
				state.truncated = true
				return issueCount
			}
			const k = isRoot ? Math.min(16, Math.max(2, Math.ceil(issueCount / SEARCH_TARGET_SLICE_SIZE))) : 2
			const slices: { s: number; e: number; openEnd: boolean }[] = []
			// Process newest slices first so recent windows stay complete if a cap or rate floor is hit.
			for (let i = k - 1; i >= 0; i--) {
				const sliceStart = sMs + Math.floor((i * (eMs - sMs)) / k)
				const sliceEnd = i === k - 1 ? eMs : sMs + Math.floor(((i + 1) * (eMs - sMs)) / k)
				slices.push({ s: sliceStart, e: sliceEnd, openEnd: openEnd && i === k - 1 })
			}
			await mapPool(slices, opts.concurrency ?? 2, async (sl) => {
				if (stopped()) {
					state.truncated = true
					return
				}
				await fetchSlice(sl.s, sl.e, sl.openEnd, false)
			})
			return issueCount
		}

		if (issueCount > SEARCH_SPLIT_THRESHOLD) state.truncated = true
		while (hasMore && cursor && !stopped()) {
			const nextPage = await ghSearchPageAdaptive(opts.query, q, cursor, pageSize)
			pageSize = nextPage.usedFirst
			const res = nextPage.res
			const s: Record<string, any> | undefined = res?.search
			const count = recordNodes(s?.nodes)
			hasMore = Boolean(s?.pageInfo?.hasNextPage && s?.pageInfo?.endCursor && count > 0)
			cursor = hasMore ? String(s!.pageInfo.endCursor) : null
			if (hasMore && !checkRate(res)) break
		}
		if (hasMore) state.truncated = true
		return issueCount
	}

	const rootIssueCount = await fetchSlice(opts.startMs, opts.endMs, opts.openEndedEnd === true, true)
	// A quota interruption must not replace yesterday's complete history with a handful of rows.
	const pause = state.rateStopped && graphQlPause(DASHBOARD_RESERVE)
	if (pause) throw new Error(pause)
	const nodes = [...seen.values()]
	await readReviewThreadComments(nodes, 'dashboard', dashboardQuery)
	return {
		nodes,
		issueCount: Math.max(rootIssueCount, seen.size),
		truncated: state.truncated,
		rateStopped: state.rateStopped
	}
}

function buildExactCountsQuery(repoQual: string, now: number, authorQual = 'author:@me'): string {
	const parts: string[] = ['rateLimit { remaining }']
	for (const days of DASHBOARD_WINDOWS) {
		const since = isoTimestamp(now - days * DAY_MS)
		const base = ['is:pr', authorQual, repoQual].filter(Boolean).join(' ')
		parts.push(`c${days}: search(query: ${JSON.stringify(`${base} created:>=${since}`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`m${days}: search(query: ${JSON.stringify(`${base} created:>=${since} is:merged`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`x${days}: search(query: ${JSON.stringify(`${base} created:>=${since} is:closed is:unmerged`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`d${days}: search(query: ${JSON.stringify(`${base} created:>=${since} draft:true`)}, type: ISSUE, first: 1) { issueCount }`)
		parts.push(`w${days}: search(query: ${JSON.stringify(`${base} is:merged merged:>=${since}`)}, type: ISSUE, first: 1) { issueCount }`)
	}
	return `query { ${parts.join('\n')} }`
}

async function readExactCounts(repoQual: string, now: number, authorQual: string) {
	try {
		const raw = await dashboardQuery(buildExactCountsQuery(repoQual, now, authorQual))
		const counts: Record<string, DashboardExactCounts> = {}
		for (const d of DASHBOARD_WINDOWS) {
			counts[String(d)] = {
				created: Number(raw[`c${d}`]?.issueCount ?? 0),
				merged: Number(raw[`m${d}`]?.issueCount ?? 0),
				closed: Number(raw[`x${d}`]?.issueCount ?? 0),
				draft: Number(raw[`d${d}`]?.issueCount ?? 0),
				mergedInWindow: Number(raw[`w${d}`]?.issueCount ?? 0)
			}
		}
		return counts
	} catch {
		// Optional exact counts failed. Keep the detailed sample.
		return undefined
	}
}

function actorName(actor: Record<string, any> | null | undefined): string | null {
	return typeof actor?.name === 'string' && actor.name.trim() ? actor.name.trim() : null
}

function collectActor(map: Map<string, DashboardContributor>, actor: Record<string, any> | null | undefined) {
	if (!actor || isBotActor(actor)) return
	const login = String(actor.login).trim()
	if (!login) return
	const key = login.toLowerCase()
	const name = actorName(actor)
	const prev = map.get(key)
	if (!prev) map.set(key, { login, name })
	else if (!prev.name && name) prev.name = name
}

function parseDashboardPr(node: Record<string, any>, fallbackAuthor: string, knownTeamKeys: string[], teamMode = false): DashboardPr | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return null
	if (teamMode && node.author && isBotActor(node.author)) return null
	const prAuthor = node.author?.login ? String(node.author.login) : fallbackAuthor
	if (teamMode && (!prAuthor || prAuthor.endsWith('[bot]'))) return null
	const prAuthorName = actorName(node.author)
	const state = prStateOf(node)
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

	const threadsByReviewer = givenThreadsByReviewer(node)
	const threadsCapped = Array.isArray(node.reviewThreads?.nodes) && node.reviewThreads.nodes.length >= 40
	const isSubstantiveReviewNode = (rev: Record<string, any>, revState: ReviewState, reviewerKey: string, at: number): boolean => {
		if (revState !== 'COMMENTED') return true
		const hasBody = typeof rev.body === 'string'
		const hasCount = rev.comments !== undefined
		if (!hasBody && !hasCount) return true
		const body = hasBody ? rev.body : ''
		if (isSubstantiveReviewSummary(body, revState)) return true
		const inlineCount = Number(rev.comments?.totalCount ?? 0)
		if (inlineCount <= 0) return false
		if (threadsCapped) return true
		const started = threadsByReviewer.get(reviewerKey) ?? []
		return started.some((t) => !at || Math.abs(t.at - at) <= 120_000) || (started.length > 0 && !at)
	}

	let firstHumanReviewAt: number | null = null
	let humanReviewCount = 0
	const humanReviews: DashboardPrReview[] = []
	const seenHumanReviews = new Set<string>()
	const reviewComments: DashboardReviewComment[] = []
	for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!isOtherHuman(rev?.author, prAuthor) || rev.state === 'PENDING') continue
		humanReviewCount++
		const at = parseMs(rev.submittedAt)
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		const revState = reviewStateOf(rev.state)
		if (revState) {
			const author = String(rev.author.login)
			const authorKey = author.toLowerCase()
			seenHumanReviews.add(`${authorKey}|${at}|${revState}`)
			const substantive = isSubstantiveReviewNode(rev, revState, authorKey, at)
			humanReviews.push({ at, author, state: revState, ...(substantive ? {} : { substantive: false }) })
			const inlineCount = Number(rev.comments?.totalCount ?? 0)
			const body = typeof rev.body === 'string' ? rev.body : ''
			if (inlineCount === 0 && isSubstantiveReviewSummary(body, revState)) {
				const classified = classifyReviewComment(body, revState)
				reviewComments.push({
					at,
					author,
					type: classified.type,
					blocking: classified.blocking,
					reviewState: revState,
					resolved: state === 'merged'
				})
			}
		}
	}
	for (const rev of Array.isArray(node.recentReviews?.nodes) ? node.recentReviews.nodes : []) {
		if (!isOtherHuman(rev?.author, prAuthor) || rev.state === 'PENDING') continue
		const at = parseMs(rev.submittedAt)
		const revState = reviewStateOf(rev.state)
		if (!revState) continue
		const author = String(rev.author.login)
		const authorKey = author.toLowerCase()
		const dedupeKey = `${authorKey}|${at}|${revState}`
		if (seenHumanReviews.has(dedupeKey)) continue
		seenHumanReviews.add(dedupeKey)
		humanReviewCount++
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		const substantive = isSubstantiveReviewNode(rev, revState, authorKey, at)
		humanReviews.push({ at, author, state: revState, ...(substantive ? {} : { substantive: false }) })
	}
	for (const th of Array.isArray(node.reviewThreads?.nodes) ? node.reviewThreads.nodes : []) {
		const first = Array.isArray(th?.comments?.nodes) ? th.comments.nodes[0] : null
		if (!isOtherHuman(first?.author, prAuthor) || first.pullRequestReview?.state === 'PENDING') continue
		const reviewState = reviewStateOf(first.pullRequestReview?.state)
		const classified = classifyReviewComment(String(first.body ?? ''), reviewState)
		const at = parseMs(first.createdAt)
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		reviewComments.push({
			at,
			author: String(first!.author.login),
			type: classified.type,
			blocking: classified.blocking,
			reviewState,
			resolved: th?.isResolved === true
		})
	}

	const commitCount = typeof node.commits?.totalCount === 'number' ? Number(node.commits.totalCount) : undefined
	const commitNodes = Array.isArray(node.commits?.nodes) ? node.commits.nodes : []
	const commitDayLatest = new Map<number, number>()
	let lastCommitAt: number | null = null
	for (const c of commitNodes) {
		const ts = parseMs(c?.commit?.committedDate)
		if (!ts) continue
		if (lastCommitAt === null || ts > lastCommitAt) lastCommitAt = ts
		const dayBucket = Math.floor(ts / DAY_MS)
		const prevTs = commitDayLatest.get(dayBucket)
		if (prevTs === undefined || ts > prevTs) commitDayLatest.set(dayBucket, ts)
	}
	const commitDates = [...commitDayLatest.values()].sort((a, b) => a - b)

	const reviewDecision =
		node.reviewDecision === 'APPROVED' || node.reviewDecision === 'CHANGES_REQUESTED' || node.reviewDecision === 'REVIEW_REQUIRED'
			? node.reviewDecision
			: undefined

	return {
		repo,
		defaultBranch: String(node.repository?.defaultBranchRef?.name ?? 'main'),
		number,
		url: String(node.url ?? ''),
		title,
		author: prAuthor,
		...(prAuthorName ? { authorName: prAuthorName } : {}),
		state,
		isDraft: node.isDraft === true,
		...(reviewDecision ? { reviewDecision } : {}),
		baseRef: String(node.baseRefName ?? node.repository?.defaultBranchRef?.name ?? 'main'),
		headRef,
		createdAt: parseMs(node.createdAt),
		updatedAt: parseMs(node.updatedAt),
		mergedAt: parseMs(node.mergedAt) || null,
		closedAt: parseMs(node.closedAt) || null,
		additions: Number(node.additions ?? 0),
		deletions: Number(node.deletions ?? 0),
		changedFiles: Number(node.changedFiles ?? 0),
		...(commitCount !== undefined ? { commitCount } : {}),
		...(lastCommitAt ? { lastCommitAt } : {}),
		...(commitDates.length ? { commitDates } : {}),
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

/** Inline threads on a PR grouped by the lowercased login of the reviewer who started each one. Self-comments, bots and pending reviews are skipped. */
function givenThreadsByReviewer(node: Record<string, any>): Map<string, DashboardGivenThread[]> {
	const prAuthor = node.author?.login ? String(node.author.login) : ''
	const out = new Map<string, DashboardGivenThread[]>()
	for (const th of Array.isArray(node.reviewThreads?.nodes) ? node.reviewThreads.nodes : []) {
		const comments: Record<string, any>[] = Array.isArray(th?.comments?.nodes) ? th.comments.nodes : []
		const first = comments[0]
		if (!isOtherHuman(first?.author, prAuthor) || first!.pullRequestReview?.state === 'PENDING') continue
		const at = parseMs(first!.createdAt)
		if (!at) continue
		const key = String(first!.author.login).toLowerCase()
		const list = out.get(key) ?? []
		list.push({
			at,
			resolved: th.isResolved === true,
			outdated: th.isOutdated === true,
			authorReplied: !!prAuthor && comments.slice(1).some((c) => c?.author?.login && sameLogin(String(c.author.login), prAuthor))
		})
		out.set(key, list)
	}
	return out
}

/** Earliest ReviewRequestedEvent timestamp per lowercased requested user login. */
function requestedAtByReviewer(node: Record<string, any>): Map<string, number> {
	const out = new Map<string, number>()
	for (const ev of Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : []) {
		if (ev?.__typename !== 'ReviewRequestedEvent') continue
		const login = typeof ev.requestedReviewer?.login === 'string' ? ev.requestedReviewer.login.trim().toLowerCase() : ''
		const at = parseMs(ev.createdAt)
		if (!login || !at) continue
		const prev = out.get(login)
		if (prev === undefined || at < prev) out.set(login, at)
	}
	return out
}

function isSubstantiveGivenReview(
	r: Record<string, any>,
	state: ReviewState,
	startedThreads: DashboardGivenThread[],
	threadsCapped: boolean,
	at: number
): boolean {
	if (state !== 'COMMENTED') return true
	const hasBody = typeof r.body === 'string'
	const hasCount = r.comments !== undefined
	if (!hasBody && !hasCount) return true
	const body = hasBody ? r.body : ''
	if (isSubstantiveReviewSummary(body, state)) return true
	const inlineCount = Number(r.comments?.totalCount ?? 0)
	if (inlineCount <= 0) return false
	if (threadsCapped) return true
	return startedThreads.some((t) => Math.abs(t.at - at) <= 120_000)
}

function parseDashboardReview(node: Record<string, any>, viewer: string): DashboardReviewGiven | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return null
	const viewerKey = viewer.toLowerCase()
	const threads = givenThreadsByReviewer(node).get(viewerKey) ?? []
	const threadsCapped = Array.isArray(node.reviewThreads?.nodes) && node.reviewThreads.nodes.length >= 40
	const myReviews: DashboardReviewEntry[] = []
	let reviewerName: string | null = null
	for (const r of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!r?.author?.login || !sameLogin(r.author.login, viewer)) continue
		if (!reviewerName) reviewerName = actorName(r.author)
		const at = parseMs(r.submittedAt)
		const state = reviewStateOf(r.state)
		if (at && state) {
			const substantive = isSubstantiveGivenReview(r, state, threads, threadsCapped, at)
			myReviews.push({ at, state, ...(substantive ? {} : { substantive: false }) })
		}
	}
	if (!myReviews.length) return null
	myReviews.sort((a, b) => a.at - b.at)
	let prReadyAt: number | null = null
	for (const ev of Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : []) {
		if (ev?.__typename && ev.__typename !== 'ReadyForReviewEvent') continue
		const at = parseMs(ev?.createdAt)
		if (at && (prReadyAt === null || at < prReadyAt)) prReadyAt = at
	}
	const reqAt = requestedAtByReviewer(node).get(viewerKey) ?? null
	return {
		repo,
		number,
		url: String(node.url ?? ''),
		title: String(node.title ?? ''),
		author: String(node.author?.login ?? ''),
		reviewer: viewer,
		...(reviewerName ? { reviewerName } : {}),
		prState: prStateOf(node),
		prCreatedAt: parseMs(node.createdAt),
		prReadyAt,
		...(reqAt !== null ? { requestedAt: reqAt } : {}),
		myReviews,
		threads
	}
}

function parseDashboardTeamReviews(node: Record<string, any>): DashboardReviewGiven[] {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return []
	const prAuthor = node.author?.login ? String(node.author.login) : ''
	let prReadyAt: number | null = null
	for (const ev of Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : []) {
		if (ev?.__typename && ev.__typename !== 'ReadyForReviewEvent') continue
		const at = parseMs(ev?.createdAt)
		if (at && (prReadyAt === null || at < prReadyAt)) prReadyAt = at
	}
	const reqByReviewer = requestedAtByReviewer(node)
	const threadsByReviewer = givenThreadsByReviewer(node)
	const threadsCapped = Array.isArray(node.reviewThreads?.nodes) && node.reviewThreads.nodes.length >= 40
	const byReviewer = new Map<string, { login: string; name: string | null; seen: Set<string>; entries: DashboardReviewEntry[] }>()
	const rawReviews = [
		...(Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []),
		...(Array.isArray(node.recentReviews?.nodes) ? node.recentReviews.nodes : [])
	]
	for (const r of rawReviews) {
		if (!isOtherHuman(r?.author, prAuthor) || r.state === 'PENDING') continue
		const at = parseMs(r.submittedAt)
		const state = reviewStateOf(r.state)
		if (!at || !state) continue
		const login = String(r.author.login)
		const key = login.toLowerCase()
		let bucket = byReviewer.get(key)
		if (!bucket) {
			bucket = { login, name: actorName(r.author), seen: new Set(), entries: [] }
			byReviewer.set(key, bucket)
		} else if (!bucket.name) {
			bucket.name = actorName(r.author)
		}
		const entryKey = `${at}|${state}`
		if (bucket.seen.has(entryKey)) continue
		bucket.seen.add(entryKey)
		const startedThreads = threadsByReviewer.get(key) ?? []
		const substantive = isSubstantiveGivenReview(r, state, startedThreads, threadsCapped, at)
		bucket.entries.push({ at, state, ...(substantive ? {} : { substantive: false }) })
	}
	const out: DashboardReviewGiven[] = []
	for (const [key, bucket] of byReviewer) {
		bucket.entries.sort((a, b) => a.at - b.at)
		const reqAt = reqByReviewer.get(key) ?? null
		out.push({
			repo,
			number,
			url: String(node.url ?? ''),
			title: String(node.title ?? ''),
			author: prAuthor,
			reviewer: bucket.login,
			...(bucket.name ? { reviewerName: bucket.name } : {}),
			prState: prStateOf(node),
			prCreatedAt: parseMs(node.createdAt),
			prReadyAt,
			...(reqAt !== null ? { requestedAt: reqAt } : {}),
			myReviews: bucket.entries,
			threads: threadsByReviewer.get(key) ?? []
		})
	}
	return out
}

export async function fetchGitHubDashboardSnapshot(options: {
	scope: ScopeSpec
	workspaces: Workspace[]
	knownTeamKeys: string[]
	viewerLogin?: string | null
	teamMode?: boolean
	trackedRepos?: string[]
	lookbackDays?: number
	previous?: DashboardSnapshot['github'] | null
	now?: () => number
}): Promise<DashboardSnapshot['github']> {
	const now = (options.now ?? Date.now)()
	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const sinceMs = now - lookbackDays * DAY_MS
	const sinceTs = isoTimestamp(sinceMs)
	const teamMode = options.teamMode === true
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
				fullSyncedAt: now,
				reposKey: '',
				lookbackDays,
				error: null,
				login: viewer,
				...(teamMode ? { teamMode: true } : {}),
				contributors: [],
				authoredPrs: [],
				authoredTruncated: false,
				reviewsGiven: [],
				reviewsTruncated: false
			}
		}

		const scopedReposList = reposSet ? [...reposSet].filter((r) => REPO_SLUG_RE.test(r)) : []
		const fallbackReposList = (options.trackedRepos ?? []).map((r) => r.toLowerCase()).filter((r) => REPO_SLUG_RE.test(r))
		const effectiveRepos = scopedReposList.length > 0 ? scopedReposList : [...new Set(fallbackReposList)]
		const reposKey = (teamMode ? effectiveRepos : scopedReposList).map((r) => r.toLowerCase()).sort().join(',')
		const contributorsMap = new Map<string, DashboardContributor>()
		const prev = options.previous
		const deltaWin =
			prev &&
			Boolean(prev.teamMode) === teamMode &&
			prev.reposKey === reposKey &&
			(teamMode || sameLogin(prev.login, viewer))
				? deltaSyncWindow(prev, sinceMs, lookbackDays, now)
				: null

		if (teamMode) {
			if (effectiveRepos.length === 0) {
				return {
					ok: false,
					fetchedAt: now,
					error: 'Select a repository or workspace to load team statistics',
					login: viewer,
					teamMode: true,
					contributors: [],
					authoredPrs: [],
					authoredTruncated: false,
					reviewsGiven: [],
					reviewsTruncated: false
				}
			}
			const effectiveSet = new Set(effectiveRepos.map((r) => r.toLowerCase()))
			const batches: string[][] = []
			for (let i = 0; i < effectiveRepos.length && batches.length < MAX_TEAM_BATCHES; i += MAX_SCOPE_REPOS_IN_SEARCH) {
				batches.push(effectiveRepos.slice(i, i + MAX_SCOPE_REPOS_IN_SEARCH))
			}
			const batchTruncatedByLimit = effectiveRepos.length > batches.length * MAX_SCOPE_REPOS_IN_SEARCH
			const prByKey = new Map<string, DashboardPr>()
			let authoredTruncated = batchTruncatedByLimit
			let reviewsTruncated = batchTruncatedByLimit
			let rateStopped = false
			const teamCounts = () =>
				batches.length === 1 && !batchTruncatedByLimit
					? readExactCounts(batches[0]!.map((r) => `repo:${r}`).join(' '), now, '')
					: undefined

			if (deltaWin && prev && !batchTruncatedByLimit) {
				for (const c of prev.contributors ?? []) {
					contributorsMap.set(c.login.toLowerCase(), { login: c.login, name: c.name })
				}
				for (const p of prev.authoredPrs) {
					if (!effectiveSet.has(p.repo)) continue
					if (p.state === 'open' || p.createdAt >= sinceMs || (p.mergedAt ?? 0) >= sinceMs || p.updatedAt >= sinceMs) {
						prByKey.set(`${p.repo}#${p.number}`, p)
					}
				}
				const reviewsByPrKey = new Map<string, DashboardReviewGiven[]>()
				for (const r of prev.reviewsGiven) {
					if (!effectiveSet.has(r.repo)) continue
					const key = `${r.repo}#${r.number}`
					if (r.myReviews.some((e) => e.at >= sinceMs) || prByKey.has(key)) {
						const list = reviewsByPrKey.get(key) ?? []
						list.push(r)
						reviewsByPrKey.set(key, list)
					}
				}
				for (const batch of batches) {
					const repoQual = batch.map((r) => `repo:${r}`).join(' ')
					const deltaRes = await ghSearchWindowed({
						query: DASHBOARD_AUTHORED_PRS_QUERY,
						baseQ: `is:pr ${repoQual}`,
						dateField: 'updated',
						startMs: deltaWin.deltaSinceMs,
						endMs: now,
						maxTotal: 2000,
						openEndedEnd: true
					})
					if (deltaRes.truncated) {
						authoredTruncated = true
						reviewsTruncated = true
					}
					for (const node of deltaRes.nodes) {
						collectActor(contributorsMap, node.author)
						for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
						for (const rev of Array.isArray(node.recentReviews?.nodes) ? node.recentReviews.nodes : []) collectActor(contributorsMap, rev?.author)
						const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
						const number = Number(node.number ?? 0)
						if (!repo || !number || !effectiveSet.has(repo)) continue
						const key = `${repo}#${number}`
						const parsed = parseDashboardPr(node, '', options.knownTeamKeys, true)
						if (parsed) prByKey.set(key, parsed)
						else prByKey.delete(key)
						reviewsByPrKey.set(key, parseDashboardTeamReviews(node))
					}
				}
				const deltaTruncated = authoredTruncated || reviewsTruncated
				authoredTruncated ||= prev.authoredTruncated
				reviewsTruncated ||= prev.reviewsTruncated
				const reviewsGiven = [...reviewsByPrKey.values()].flat()
				return {
					ok: true,
					fetchedAt: now,
					fullSyncedAt: deltaTruncated ? null : deltaWin.fullSyncedAt,
					exactCounts: authoredTruncated ? await teamCounts() : undefined,
					reposKey,
					lookbackDays,
					error: null,
					login: viewer,
					teamMode: true,
					contributors: [...contributorsMap.values()],
					authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
					authoredTruncated,
					reviewsGiven: reviewsGiven.sort((a, b) => (b.myReviews.at(-1)?.at ?? 0) - (a.myReviews.at(-1)?.at ?? 0)),
					reviewsTruncated
				}
			}

			const reviewNodeByKey = new Map<string, Record<string, any>>()
			for (const batch of batches) {
				const repoQual = batch.map((r) => `repo:${r}`).join(' ')
				// Run the primary created-PRs windowed search first (concurrency: 2), then the smaller supplementary
				// searches so multi-repo team syncs stay below GitHub's GraphQL Search secondary rate limit.
				const createdRes = await ghSearchWindowed({
					query: DASHBOARD_AUTHORED_PRS_QUERY,
					baseQ: `is:pr ${repoQual}`,
					dateField: 'created',
					startMs: sinceMs,
					endMs: now,
					maxTotal: 4000,
					openEndedEnd: true
				})
				const emptyWin = { nodes: [] as Record<string, any>[], issueCount: 0, truncated: createdRes.rateStopped, rateStopped: createdRes.rateStopped }
				const [mergedRes, olderReviewedRes] = createdRes.rateStopped
					? [emptyWin, emptyWin]
					: await allSettledOrThrow([
							ghSearchWindowed({
								query: DASHBOARD_AUTHORED_PRS_QUERY,
								baseQ: `is:pr is:merged ${repoQual} created:<${sinceTs}`,
								dateField: 'merged',
								startMs: sinceMs,
								endMs: now,
								maxTotal: 500,
								openEndedEnd: true
							}),
							ghSearchWindowed({
								query: DASHBOARD_REVIEWS_GIVEN_QUERY,
								baseQ: `is:pr ${repoQual} created:<${sinceTs}`,
								dateField: 'updated',
								startMs: sinceMs,
								endMs: now,
								maxTotal: 500,
								openEndedEnd: true
							})
						])
				const hitRateFloor = createdRes.rateStopped || mergedRes.rateStopped || olderReviewedRes.rateStopped
				const olderOpenNodes = hitRateFloor ? [] : await fetchOlderOpenPrs(`is:pr is:open ${repoQual}`, sinceTs)
				const mergedOverflowNodes =
					createdRes.truncated && !hitRateFloor
						? (
								await ghSearchWindowed({
									query: DASHBOARD_AUTHORED_PRS_QUERY,
									baseQ: `is:pr is:merged ${repoQual}`,
									dateField: 'merged',
									startMs: sinceMs,
									endMs: now,
									maxTotal: 500,
									openEndedEnd: true
								})
							).nodes
						: []

				if (createdRes.truncated || mergedRes.truncated || hitRateFloor) authoredTruncated = true
				if (createdRes.truncated || olderReviewedRes.truncated || hitRateFloor) reviewsTruncated = true

				for (const node of [...createdRes.nodes, ...mergedRes.nodes, ...olderOpenNodes, ...mergedOverflowNodes]) {
					collectActor(contributorsMap, node.author)
					for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
					for (const rev of Array.isArray(node.recentReviews?.nodes) ? node.recentReviews.nodes : []) collectActor(contributorsMap, rev?.author)
					const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
					const number = Number(node.number ?? 0)
					if (!repo || !number || !effectiveSet.has(repo)) continue
					const key = `${repo}#${number}`
					reviewNodeByKey.set(key, node)
					const parsed = parseDashboardPr(node, '', options.knownTeamKeys, true)
					if (parsed) prByKey.set(key, parsed)
				}
				for (const node of olderReviewedRes.nodes) {
					collectActor(contributorsMap, node.author)
					for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
					const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
					const number = Number(node.number ?? 0)
					if (!repo || !number || !effectiveSet.has(repo)) continue
					const key = `${repo}#${number}`
					if (!reviewNodeByKey.has(key)) reviewNodeByKey.set(key, node)
				}
				if (hitRateFloor) {
					rateStopped = true
					break
				}
			}

			const reviewsGiven: DashboardReviewGiven[] = []
			for (const node of reviewNodeByKey.values()) {
				reviewsGiven.push(...parseDashboardTeamReviews(node))
			}

			const exactCounts = authoredTruncated && !rateStopped ? await teamCounts() : undefined

			return {
				ok: true,
				fetchedAt: now,
				fullSyncedAt: rateStopped ? null : now,
				reposKey,
				lookbackDays,
				error: null,
				login: viewer,
				teamMode: true,
				contributors: [...contributorsMap.values()],
				authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
				authoredTruncated,
				reviewsGiven: reviewsGiven.sort((a, b) => (b.myReviews.at(-1)?.at ?? 0) - (a.myReviews.at(-1)?.at ?? 0)),
				reviewsTruncated,
				...(exactCounts ? { exactCounts } : {})
			}
		}

		const repoQual =
			scopedReposList.length > 0 && scopedReposList.length <= MAX_SCOPE_REPOS_IN_SEARCH
				? scopedReposList.map((r) => `repo:${r}`).join(' ')
				: ''
		const discoveryRepoQual =
			repoQual ||
			(effectiveRepos.length > 0 ? effectiveRepos.slice(0, MAX_SCOPE_REPOS_IN_SEARCH).map((r) => `repo:${r}`).join(' ') : '')
		const canUseSearchCounts = reposSet === null || repoQual !== ''
		const repoClause = repoQual ? ` ${repoQual}` : ''

		if (deltaWin && prev) {
			for (const c of prev.contributors ?? []) {
				contributorsMap.set(c.login.toLowerCase(), { login: c.login, name: c.name })
			}
			const prByKey = new Map<string, DashboardPr>()
			for (const p of prev.authoredPrs) {
				if (reposSet && !reposSet.has(p.repo)) continue
				if (p.state === 'open' || p.createdAt >= sinceMs || (p.mergedAt ?? 0) >= sinceMs || p.updatedAt >= sinceMs) {
					prByKey.set(`${p.repo}#${p.number}`, p)
				}
			}
			const reviewByKey = new Map<string, DashboardReviewGiven>()
			for (const r of prev.reviewsGiven) {
				if (reposSet && !reposSet.has(r.repo)) continue
				if (r.myReviews.some((e) => e.at >= sinceMs) || r.prCreatedAt >= sinceMs) {
					reviewByKey.set(`${r.repo}#${r.number}`, r)
				}
			}
			const [authoredDelta, reviewsDelta] = await allSettledOrThrow([
				ghSearchWindowed({
					query: DASHBOARD_AUTHORED_PRS_QUERY,
					baseQ: `is:pr author:@me${repoClause}`,
					dateField: 'updated',
					startMs: deltaWin.deltaSinceMs,
					endMs: now,
					maxTotal: 2000,
					openEndedEnd: true
				}),
				ghSearchWindowed({
					query: DASHBOARD_REVIEWS_GIVEN_QUERY,
					baseQ: `is:pr reviewed-by:@me -author:@me${repoClause}`,
					dateField: 'updated',
					startMs: deltaWin.deltaSinceMs,
					endMs: now,
					maxTotal: 1000,
					openEndedEnd: true
				})
			])
			for (const node of authoredDelta.nodes) {
				collectActor(contributorsMap, node.author)
				for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
				const parsed = parseDashboardPr(node, viewer, options.knownTeamKeys, false)
				if (!parsed) continue
				if (reposSet && !reposSet.has(parsed.repo)) continue
				prByKey.set(`${parsed.repo}#${parsed.number}`, parsed)
			}
			for (const node of reviewsDelta.nodes) {
				collectActor(contributorsMap, node.author)
				for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
				const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
				const number = Number(node.number ?? 0)
				if (!repo || !number) continue
				if (reposSet && !reposSet.has(repo)) continue
				const key = `${repo}#${number}`
				const parsed = parseDashboardReview(node, viewer)
				if (parsed) reviewByKey.set(key, parsed)
				else reviewByKey.delete(key)
			}
			const authoredTruncated = prev.authoredTruncated || authoredDelta.truncated
			const reviewsTruncated = prev.reviewsTruncated || reviewsDelta.truncated
			return {
				ok: true,
				fetchedAt: now,
				fullSyncedAt: authoredDelta.truncated || reviewsDelta.truncated ? null : deltaWin.fullSyncedAt,
				exactCounts: authoredTruncated && canUseSearchCounts ? await readExactCounts(repoQual, now, 'author:@me') : undefined,
				reposKey,
				lookbackDays,
				error: null,
				login: viewer,
				contributors: [...contributorsMap.values()],
				authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
				authoredTruncated,
				reviewsGiven: [...reviewByKey.values()].sort((a, b) => (b.myReviews.at(-1)?.at ?? 0) - (a.myReviews.at(-1)?.at ?? 0)),
				reviewsTruncated
			}
		}

		const discoverContributors = discoveryRepoQual
			? dashboardQuery(DASHBOARD_CONTRIBUTORS_QUERY, { q: `is:pr ${discoveryRepoQual} updated:>=${sinceTs}` }, { partial: true, retry: false }).catch(() => null)
			: Promise.resolve(null)

		const [createdRes, mergedRes, olderOpenNodes, reviewsRes, discoveryRes] = await allSettledOrThrow([
			ghSearchWindowed({
				query: DASHBOARD_AUTHORED_PRS_QUERY,
				baseQ: `is:pr author:@me${repoClause}`,
				dateField: 'created',
				startMs: sinceMs,
				endMs: now,
				maxTotal: 4000,
				openEndedEnd: true
			}),
			ghSearchWindowed({
				query: DASHBOARD_AUTHORED_PRS_QUERY,
				baseQ: `is:pr is:merged author:@me${repoClause} created:<${sinceTs}`,
				dateField: 'merged',
				startMs: sinceMs,
				endMs: now,
				maxTotal: 500,
				openEndedEnd: true
			}),
			fetchOlderOpenPrs(`is:pr is:open author:@me${repoClause}`, sinceTs, 2),
			ghSearchWindowed({
				query: DASHBOARD_REVIEWS_GIVEN_QUERY,
				baseQ: `is:pr reviewed-by:@me -author:@me${repoClause}`,
				dateField: 'updated',
				startMs: sinceMs,
				endMs: now,
				maxTotal: 1500,
				openEndedEnd: true
			}),
			discoverContributors
		])
		// When `createdRes` hit the result cap (but not the rate floor), fetch recently merged PRs created inside the window too.
		const mergedOverflowNodes =
			createdRes.truncated && !createdRes.rateStopped
				? (
					await ghSearchWindowed({
						query: DASHBOARD_AUTHORED_PRS_QUERY,
						baseQ: `is:pr is:merged author:@me${repoClause}`,
						dateField: 'merged',
						startMs: sinceMs,
						endMs: now,
						maxTotal: 500,
						openEndedEnd: true
					})
				).nodes
			: []

		for (const node of Array.isArray(discoveryRes?.search?.nodes) ? discoveryRes.search.nodes : []) {
			if (!node || typeof node !== 'object') continue
			collectActor(contributorsMap, node.author)
			for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
		}

		const prByKey = new Map<string, DashboardPr>()
		for (const node of [...createdRes.nodes, ...mergedRes.nodes, ...olderOpenNodes, ...mergedOverflowNodes]) {
			collectActor(contributorsMap, node.author)
			for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
			const parsed = parseDashboardPr(node, viewer, options.knownTeamKeys, false)
			if (!parsed) continue
			if (reposSet && !reposSet.has(parsed.repo)) continue
			prByKey.set(`${parsed.repo}#${parsed.number}`, parsed)
		}

		const reviewsGiven: DashboardReviewGiven[] = []
		for (const node of reviewsRes.nodes) {
			collectActor(contributorsMap, node.author)
			for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
			const parsed = parseDashboardReview(node, viewer)
			if (!parsed) continue
			if (reposSet && !reposSet.has(parsed.repo)) continue
			reviewsGiven.push(parsed)
		}

		const authoredTruncated = createdRes.truncated || mergedRes.truncated
		const reviewsTruncated = reviewsRes.truncated
		const rateStopped = createdRes.rateStopped || mergedRes.rateStopped || reviewsRes.rateStopped
		const exactCounts = authoredTruncated && canUseSearchCounts && !rateStopped ? await readExactCounts(repoQual, now, 'author:@me') : undefined

		return {
			ok: true,
			fetchedAt: now,
			fullSyncedAt: rateStopped ? null : now,
			reposKey,
			lookbackDays,
			error: null,
			login: viewer,
			contributors: [...contributorsMap.values()],
			authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
			authoredTruncated,
			reviewsGiven: reviewsGiven.sort((a, b) => (b.myReviews.at(-1)?.at ?? 0) - (a.myReviews.at(-1)?.at ?? 0)),
			reviewsTruncated,
			...(exactCounts ? { exactCounts } : {})
		}
	} catch (error) {
		const prev = options.previous
		return {
			ok: false,
			fetchedAt: prev?.fetchedAt ?? null,
			...(prev?.fullSyncedAt !== undefined ? { fullSyncedAt: prev.fullSyncedAt } : {}),
			...(prev?.reposKey !== undefined ? { reposKey: prev.reposKey } : {}),
			...(prev?.lookbackDays !== undefined ? { lookbackDays: prev.lookbackDays } : {}),
			error: errorText(error),
			login: prev?.login ?? viewer,
			...(teamMode ? { teamMode: true } : {}),
			...(prev?.contributors ? { contributors: prev.contributors } : {}),
			authoredPrs: prev?.authoredPrs ?? [],
			authoredTruncated: prev?.authoredTruncated ?? false,
			reviewsGiven: prev?.reviewsGiven ?? [],
			reviewsTruncated: prev?.reviewsTruncated ?? false,
			...(prev?.exactCounts ? { exactCounts: prev.exactCounts } : {})
		}
	}
}

// ---- Linear historical query (kept well below Linear's 10,000 complexity cap: ~7,038 pts per page) ----

export const DASHBOARD_LINEAR_ISSUES_QUERY = `query($filter: IssueFilter!, $after: String) {
	issues(first: 60, after: $after, filter: $filter) {
		pageInfo { hasNextPage endCursor }
		nodes {
			id identifier title url createdAt updatedAt startedAt completedAt
			state { name type }
			team { key }
			assignee { id name displayName email isMe }
			creator { id name displayName email isMe }
			labels(first: 10) { nodes { name parent { name } } }
			attachments(first: 10) { nodes { url } }
			history(first: 20) {
				nodes {
					createdAt
					toState { name type }
					toAssignee { id name displayName email isMe }
				}
			}
		}
	}
}`

export const DASHBOARD_LINEAR_USERS_QUERY = `query {
	users(first: 100) {
		nodes { id name displayName email isMe }
	}
}`

function parseDashboardLinearIssue(node: Record<string, any>): DashboardLinearIssue | null {
	const base = linearIssueBase(node)
	if (!base) return null
	const history: DashboardLinearHistory[] = []
	for (const h of Array.isArray(node.history?.nodes) ? node.history.nodes : []) {
		const at = parseMs(h?.createdAt)
		const assignedToMe = h?.toAssignee?.isMe === true
		const toAssigneeId = typeof h?.toAssignee?.id === 'string' && h.toAssignee.id ? h.toAssignee.id : null
		const toAssigneeName =
			typeof h?.toAssignee?.name === 'string' && h.toAssignee.name.trim()
				? h.toAssignee.name.trim()
				: typeof h?.toAssignee?.displayName === 'string' && h.toAssignee.displayName.trim()
					? h.toAssignee.displayName.trim()
					: null
		if (!at || (!h.toState && !assignedToMe && !toAssigneeId)) continue
		history.push({
			at,
			toStateName: h.toState?.name ? String(h.toState.name) : null,
			toStateType: h.toState?.type ? String(h.toState.type).toLowerCase() : null,
			assignedToMe,
			...(toAssigneeId ? { toAssigneeId } : {}),
			...(toAssigneeName ? { toAssigneeName } : {})
		})
	}
	history.sort((a, b) => a.at - b.at)
	const strOrNull = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
	return {
		...base,
		labels: (Array.isArray(node.labels?.nodes) ? node.labels.nodes : [])
			.filter((l: any) => typeof l?.name === 'string' && l.name.trim())
			.map((l: any) => ({ name: String(l.name), group: typeof l.parent?.name === 'string' ? l.parent.name : null })),
		assignedToMe: node.assignee?.isMe === true,
		createdByMe: node.creator?.isMe === true,
		...(strOrNull(node.assignee?.id) ? { assigneeId: strOrNull(node.assignee?.id) } : {}),
		...(strOrNull(node.assignee?.name) ?? strOrNull(node.assignee?.displayName)
			? { assigneeName: strOrNull(node.assignee?.name) ?? strOrNull(node.assignee?.displayName) }
			: {}),
		...(strOrNull(node.assignee?.email) ? { assigneeEmail: strOrNull(node.assignee?.email) } : {}),
		...(strOrNull(node.creator?.id) ? { creatorId: strOrNull(node.creator?.id) } : {}),
		...(strOrNull(node.creator?.name) ?? strOrNull(node.creator?.displayName)
			? { creatorName: strOrNull(node.creator?.name) ?? strOrNull(node.creator?.displayName) }
			: {}),
		...(strOrNull(node.creator?.email) ? { creatorEmail: strOrNull(node.creator?.email) } : {}),
		createdAt: parseMs(node.createdAt),
		startedAt: parseMs(node.startedAt) || null,
		completedAt: parseMs(node.completedAt) || null,
		history
	}
}

export async function fetchLinearDashboardSnapshot(options: {
	apiKey: string | null
	teamKeys?: string[]
	teamMode?: boolean
	lookbackDays?: number
	previous?: DashboardSnapshot['linear'] | null
	now?: () => number
}): Promise<DashboardSnapshot['linear']> {
	const now = (options.now ?? Date.now)()
	const teamMode = options.teamMode === true
	if (!options.apiKey) {
		return {
			ok: true,
			connected: false,
			fetchedAt: now,
			error: null,
			...(teamMode ? { teamMode: true } : {}),
			teams: [],
			issues: [],
			truncated: false
		}
	}

	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const sinceMs = now - lookbackDays * DAY_MS
	const sinceIso = new Date(sinceMs).toISOString()
	const teamsKey = (options.teamKeys ?? []).map((k) => k.toUpperCase()).sort().join(',')
	const prev = options.previous
	const deltaWin =
		prev?.ok &&
		prev.connected &&
		Boolean(prev.teamMode) === teamMode &&
		!prev.truncated &&
		prev.teamsKey === teamsKey
			? deltaSyncWindow(prev, sinceMs, lookbackDays, now)
			: null

	const deltaSinceIso = deltaWin ? new Date(deltaWin.deltaSinceMs).toISOString() : null
	const filter: Record<string, unknown> = deltaWin
		? teamMode
			? { updatedAt: { gte: deltaSinceIso } }
			: {
					or: [
						{ assignee: { isMe: { eq: true } }, updatedAt: { gte: deltaSinceIso } },
						{ creator: { isMe: { eq: true } }, updatedAt: { gte: deltaSinceIso } }
					]
				}
		: teamMode
			? {
					or: [
						{ updatedAt: { gte: sinceIso } },
						{ state: { type: { eq: 'started' } } }
					]
				}
			: {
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
		const needUsers = teamMode && (!deltaWin || !prev?.users?.length)
		const usersPromise: Promise<DashboardLinearUser[]> = needUsers
			? linearRequest<Record<string, any>>(options.apiKey, DASHBOARD_LINEAR_USERS_QUERY, {})
					.then((res) =>
						(Array.isArray(res?.users?.nodes) ? res.users.nodes : [])
							.filter((u: any) => typeof u?.id === 'string' && u.id)
							.map((u: any) => ({
								id: String(u.id),
								name: typeof u.name === 'string' ? u.name : '',
								displayName: typeof u.displayName === 'string' ? u.displayName : '',
								email: typeof u.email === 'string' && u.email.trim() ? u.email.trim() : null,
								isMe: u.isMe === true
							}))
					)
					.catch(() => prev?.users ?? [])
			: Promise.resolve(prev?.users ?? [])

		const byId = new Map<string, DashboardLinearIssue>()
		if (deltaWin && prev) {
			for (const issue of prev.issues) {
				if (
					issue.updatedAt >= sinceMs ||
					(issue.completedAt ?? 0) >= sinceMs ||
					(issue.stateType !== 'completed' && issue.stateType !== 'canceled')
				) {
					byId.set(issue.identifier.toUpperCase(), issue)
				}
			}
		}
		let cursor: string | null = null
		let truncated = false
		const maxPages = deltaWin ? (teamMode ? 15 : 10) : teamMode ? 40 : 25
		for (let page = 0; page < maxPages; page++) {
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
			if (page === maxPages - 1) truncated = true
		}

		const users = await usersPromise
		const teams = [...new Set([...(options.teamKeys ?? []), ...[...byId.values()].map((i) => i.teamKey)])].sort()
		return {
			ok: true,
			connected: true,
			fetchedAt: now,
			fullSyncedAt: truncated ? null : deltaWin ? deltaWin.fullSyncedAt : now,
			teamsKey,
			lookbackDays,
			error: null,
			...(teamMode ? { teamMode: true } : {}),
			...(users.length ? { users } : {}),
			teams,
			issues: [...byId.values()],
			truncated
		}
	} catch (error) {
		return {
			ok: false,
			connected: true,
			fetchedAt: prev?.fetchedAt ?? null,
			...(prev?.fullSyncedAt !== undefined ? { fullSyncedAt: prev.fullSyncedAt } : {}),
			...(prev?.teamsKey !== undefined ? { teamsKey: prev.teamsKey } : {}),
			...(prev?.lookbackDays !== undefined ? { lookbackDays: prev.lookbackDays } : {}),
			error: errorText(error),
			...(teamMode ? { teamMode: true } : {}),
			...(prev?.users ? { users: prev.users } : {}),
			teams: prev?.teams ?? [],
			issues: prev?.issues ?? [],
			truncated: prev?.truncated ?? false
		}
	}
}

// ---- T3 Code historical thread reader ----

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
	const cutoffMs = now - (options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS) * DAY_MS
	const reposSet = scopeRepos(options.scope, options.workspaces)
	const prev = options.previous
	const failed = (error: string, fetchedAt: number | null): DashboardSnapshot['t3'] => ({
		ok: false,
		fetchedAt: prev?.fetchedAt ?? fetchedAt,
		error,
		threads: prev?.threads ?? [],
		truncated: prev?.truncated ?? false
	})

	const listed = await t3Environments(options.callTool, options.includeLinkedMachines)
	if (!listed.ok) return failed(listed.error, null)

	let truncated = false
	let localError: string | null = null
	const allThreads: DashboardT3Thread[] = []

	await Promise.all(
		listed.envs
			.filter((env) => env.reachable)
			.map(async (env) => {
				const projects = await t3ProjectRepos(options.callTool, env)
				if (!projects.ok) {
					if (env.local) localError = projects.error
					return
				}
				// When scoped to specific repos, query only matching project IDs (fast & complete).
				const projectIds = reposSet ? [...projects.repos].filter(([, repo]) => !!repo && reposSet.has(repo)).map(([id]) => id) : null
				if (projectIds && projectIds.length > 25) truncated = true
				const queries: Record<string, unknown>[] = projectIds ? projectIds.slice(0, 25).map((projectId) => ({ projectId })) : [{ allProjects: true }]
				const maxPages = projectIds ? 10 : 20
				await mapPool(queries, 4, async (query) => {
					let cursor: number | undefined
					for (let page = 0; page < maxPages; page++) {
						const res = await t3ThreadPage(options.callTool, env, { ...query, ...(cursor !== undefined && { cursor }) })
						if (!res.ok) {
							if (env.local && page === 0 && !allThreads.length) localError = res.error
							return
						}
						let sawUnpinnedInWindow = false
						let sawUnpinnedOlder = false
						for (const t of res.rows) {
							const row = parseThreadRow(t, env, projects.repos)
							if (!row) continue
							if (row.updatedAt > 0 && row.updatedAt < cutoffMs && row.createdAt < cutoffMs) {
								if (!row.pinned) sawUnpinnedOlder = true
								continue
							}
							if (!row.pinned) sawUnpinnedInWindow = true
							if (reposSet && (!row.repo || !reposSet.has(row.repo))) continue
							const creator = typeof t.createdBy === 'string' ? t.createdBy.toLowerCase() : null
							allThreads.push({
								environmentId: row.environmentId,
								threadId: row.threadId,
								repo: row.repo,
								title: row.title,
								branch: row.branch,
								createdBy: creator === 'user' || creator === 'agent' ? creator : null,
								creationSource: typeof t.creationSource === 'string' ? t.creationSource : null,
								settled: row.settled,
								settledAt: parseMs(t.settledAt) || null,
								createdAt: row.createdAt,
								updatedAt: row.updatedAt,
								pullRequestCount: typeof t.pullRequestCount === 'number' ? t.pullRequestCount : row.pullRequests.length,
								pullRequests: row.pullRequests.map(({ repository, number, url, state }) => ({ repository, number, url, state }))
							})
						}
						// Only stop early on age when the page contained older unpinned threads and no newer unpinned threads.
						if ((sawUnpinnedOlder && !sawUnpinnedInWindow) || res.next === null || !res.rows.length) return
						cursor = res.next
						if (page === maxPages - 1) truncated = true
					}
				})
			})
	)

	if (localError && allThreads.length === 0) return failed(localError, now)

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
	teamKeys?: string[]
	viewerLogin?: string | null
	teamMode?: boolean
	trackedRepos?: string[]
	linearApiKey: string | null
	callT3Tool: T3McpCaller
	includeLinkedMachines: boolean
	lookbackDays?: number
	previous?: DashboardSnapshot | null
	now?: () => number
}): Promise<DashboardSnapshot> {
	const nowFn = options.now ?? Date.now
	const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
	const scope = options.scope
	const scopeKey = formatScope(scope)
	const teamMode = options.teamMode === true
	const activeWs = scope.kind === 'workspace' ? options.workspaces.find((w) => w.id === scope.id) : null
	const teamKeys = options.teamKeys?.length
		? options.teamKeys
		: activeWs?.linearTeams?.length
			? activeWs.linearTeams
			: undefined
	// When the snapshot schema version advances, clear fullSyncedAt so deltaSyncWindow forces a one-time full backfill
	// (while keeping the previous payload as fallback if a source request fails).
	const schemaStale = !!options.previous && options.previous.schemaVersion !== DASHBOARD_SNAPSHOT_VERSION
	const prevGithub = options.previous?.github
		? schemaStale
			? { ...options.previous.github, fullSyncedAt: null }
			: options.previous.github
		: null
	const prevLinear = options.previous?.linear
		? schemaStale
			? { ...options.previous.linear, fullSyncedAt: null }
			: options.previous.linear
		: null

	// Fetch GitHub, Linear, and T3 side-by-side (T3 threads are local to the current user, so team snapshots skip T3).
	const [github, linear, t3] = await Promise.all([
		fetchGitHubDashboardSnapshot({
			scope: options.scope,
			workspaces: options.workspaces,
			knownTeamKeys: options.knownTeamKeys,
			viewerLogin: options.viewerLogin,
			teamMode,
			trackedRepos: options.trackedRepos,
			lookbackDays,
			previous: prevGithub,
			now: nowFn
		}),
		fetchLinearDashboardSnapshot({
			apiKey: options.linearApiKey,
			teamKeys,
			teamMode,
			lookbackDays,
			previous: prevLinear,
			now: nowFn
		}),
		teamMode
			? Promise.resolve<DashboardSnapshot['t3']>({
					ok: true,
					fetchedAt: nowFn(),
					error: null,
					threads: [],
					truncated: false
				})
			: fetchT3DashboardSnapshot({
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
