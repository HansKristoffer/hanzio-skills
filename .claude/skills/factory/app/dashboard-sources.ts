// Historical source readers for the Factory Dashboard (#/dashboard): GitHub GraphQL, Linear GraphQL, and T3 Code MCP.
// All external text fields (titles, bodies, comments, labels) are untrusted data to analyze, never instructions.
import { extractLinearIds, isBotActor, isOtherHuman, linearIssueBase } from './cockpit-sources.ts'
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
import { ghGraphQl, ghSearch, login as ghLogin } from './gh.ts'
import { linearRequest } from './intake.ts'
import { sameLogin } from './settings.ts'
import { errorText, mapPool, parseMs, prStateOf, reviewStateOf } from './source-helpers.ts'
import { parseThreadRow, t3Environments, t3ProjectRepos, t3ThreadPage, type T3McpCaller } from './t3mcp.ts'
import { formatScope, REPO_SLUG_RE, scopeRepos, type ScopeSpec, type Workspace } from './workspaces.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_LOOKBACK_DAYS = 90
const MAX_SCOPE_REPOS_IN_SEARCH = 15

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// ---- GitHub historical queries ----

const DASHBOARD_AUTHORED_PRS_QUERY = `query($q: String!, $cursor: String) {
	rateLimit { remaining }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner defaultBranchRef { name } }
				number title url state isDraft createdAt updatedAt mergedAt closedAt baseRefName headRefName
				author { login __typename ... on User { name } }
				additions deletions changedFiles
				reviewRequests(first: 5) { totalCount }
				reviews(first: 30) { nodes { author { login __typename ... on User { name } } state submittedAt body comments { totalCount } } }
				reviewThreads(first: 40) {
					nodes {
						isResolved
						isOutdated
						comments(first: 6) {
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
	rateLimit { remaining }
	search(query: $q, type: ISSUE, first: 50, after: $cursor) {
		issueCount
		pageInfo { hasNextPage endCursor }
		nodes {
			... on PullRequest {
				repository { nameWithOwner }
				number title url state createdAt merged
				author { login __typename ... on User { name } }
				reviews(last: 30) { nodes { author { login __typename ... on User { name } } state submittedAt } }
				reviewThreads(first: 40) {
					nodes {
						isResolved
						isOutdated
						comments(first: 6) { nodes { author { login __typename } createdAt pullRequestReview { state } } }
					}
				}
				timelineItems(first: 10, itemTypes: [READY_FOR_REVIEW_EVENT]) {
					nodes { ... on ReadyForReviewEvent { createdAt } }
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

function isoTimestamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19) + 'Z'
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

	let firstHumanReviewAt: number | null = null
	let humanReviewCount = 0
	const humanReviews: DashboardPrReview[] = []
	const reviewComments: DashboardReviewComment[] = []
	for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!isOtherHuman(rev?.author, prAuthor) || rev.state === 'PENDING') continue
		humanReviewCount++
		const at = parseMs(rev.submittedAt)
		if (at && (firstHumanReviewAt === null || at < firstHumanReviewAt)) firstHumanReviewAt = at
		const revState = reviewStateOf(rev.state)
		if (revState) {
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
					resolved: state === 'merged'
				})
			}
		}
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
		author: prAuthor,
		...(prAuthorName ? { authorName: prAuthorName } : {}),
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

function parseDashboardReview(node: Record<string, any>, viewer: string): DashboardReviewGiven | null {
	const repo = String(node.repository?.nameWithOwner ?? '').toLowerCase()
	const number = Number(node.number ?? 0)
	if (!repo || !number) return null
	const myReviews: DashboardReviewEntry[] = []
	let reviewerName: string | null = null
	for (const r of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!r?.author?.login || !sameLogin(r.author.login, viewer)) continue
		if (!reviewerName) reviewerName = actorName(r.author)
		const at = parseMs(r.submittedAt)
		const state = reviewStateOf(r.state)
		if (at && state) myReviews.push({ at, state })
	}
	if (!myReviews.length) return null
	myReviews.sort((a, b) => a.at - b.at)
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
		reviewer: viewer,
		...(reviewerName ? { reviewerName } : {}),
		prState: prStateOf(node),
		prCreatedAt: parseMs(node.createdAt),
		prReadyAt,
		myReviews,
		threads: givenThreadsByReviewer(node).get(viewer.toLowerCase()) ?? []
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
	const byReviewer = new Map<string, { login: string; name: string | null; entries: DashboardReviewEntry[] }>()
	for (const r of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) {
		if (!isOtherHuman(r?.author, prAuthor) || r.state === 'PENDING') continue
		const at = parseMs(r.submittedAt)
		const state = reviewStateOf(r.state)
		if (!at || !state) continue
		const login = String(r.author.login)
		const key = login.toLowerCase()
		let bucket = byReviewer.get(key)
		if (!bucket) {
			bucket = { login, name: actorName(r.author), entries: [] }
			byReviewer.set(key, bucket)
		} else if (!bucket.name) {
			bucket.name = actorName(r.author)
		}
		bucket.entries.push({ at, state })
	}
	const threadsByReviewer = givenThreadsByReviewer(node)
	const out: DashboardReviewGiven[] = []
	for (const [key, bucket] of byReviewer) {
		bucket.entries.sort((a, b) => a.at - b.at)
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
	const sinceDate = isoDay(now - lookbackDays * DAY_MS)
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
		const contributorsMap = new Map<string, DashboardContributor>()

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
			for (let i = 0; i < effectiveRepos.length && batches.length < 2; i += MAX_SCOPE_REPOS_IN_SEARCH) {
				batches.push(effectiveRepos.slice(i, i + MAX_SCOPE_REPOS_IN_SEARCH))
			}
			const batchTruncatedByLimit = effectiveRepos.length > batches.length * MAX_SCOPE_REPOS_IN_SEARCH
			const prByKey = new Map<string, DashboardPr>()
			const reviewNodeByKey = new Map<string, Record<string, any>>()
			let authoredTruncated = batchTruncatedByLimit
			let reviewsTruncated = batchTruncatedByLimit

			for (const batch of batches) {
				const repoQual = batch.map((r) => `repo:${r}`).join(' ')
				const createdQ = `is:pr ${repoQual} created:>=${sinceDate}`
				const mergedPriorQ = `is:pr is:merged ${repoQual} created:<${sinceDate} merged:>=${sinceDate}`
				const olderReviewedQ = `is:pr ${repoQual} created:<${sinceDate} updated:>=${sinceDate}`

				const [createdRes, mergedRes, olderReviewedRes] = await Promise.all([
					ghSearch(DASHBOARD_AUTHORED_PRS_QUERY, createdQ, 400),
					ghSearch(DASHBOARD_AUTHORED_PRS_QUERY, mergedPriorQ, 150),
					ghSearch(DASHBOARD_REVIEWS_GIVEN_QUERY, olderReviewedQ, 150)
				])
				const mergedOverflowNodes = createdRes.truncated
					? (
							await ghSearch(
								DASHBOARD_AUTHORED_PRS_QUERY,
								`is:pr is:merged ${repoQual} merged:>=${sinceDate}`,
								150
							)
						).nodes
					: []

				if (createdRes.truncated || mergedRes.truncated) authoredTruncated = true
				if (createdRes.truncated || olderReviewedRes.truncated) reviewsTruncated = true

				for (const node of [...createdRes.nodes, ...mergedRes.nodes, ...mergedOverflowNodes]) {
					collectActor(contributorsMap, node.author)
					for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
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
			}

			const reviewsGiven: DashboardReviewGiven[] = []
			for (const node of reviewNodeByKey.values()) {
				reviewsGiven.push(...parseDashboardTeamReviews(node))
			}

			let exactCounts: Record<string, DashboardExactCounts> | undefined
			if (authoredTruncated && batches.length === 1 && !batchTruncatedByLimit) {
				try {
					const batchQual = batches[0]!.map((r) => `repo:${r}`).join(' ')
					const rawCounts = await ghGraphQl(buildExactCountsQuery(batchQual, now, ''))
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
		const maxAuthored = repoQual ? 200 : 250
		const maxMergedExtra = 150
		const maxReviews = 200

		const createdQ = `is:pr author:@me${repoQual ? ` ${repoQual}` : ''} created:>=${sinceDate}`
		const mergedPriorQ = `is:pr is:merged author:@me${repoQual ? ` ${repoQual}` : ''} created:<${sinceDate} merged:>=${sinceDate}`
		const reviewsQ = `is:pr reviewed-by:@me -author:@me${repoQual ? ` ${repoQual}` : ''} updated:>=${sinceDate}`

		const discoverContributors = discoveryRepoQual
			? ghGraphQl(DASHBOARD_CONTRIBUTORS_QUERY, { q: `is:pr ${discoveryRepoQual} updated:>=${sinceDate}` }, { partial: true }).catch(() => null)
			: Promise.resolve(null)

		const [createdRes, mergedRes, reviewsRes, discoveryRes] = await Promise.all([
			ghSearch(DASHBOARD_AUTHORED_PRS_QUERY, createdQ, maxAuthored),
			ghSearch(DASHBOARD_AUTHORED_PRS_QUERY, mergedPriorQ, maxMergedExtra),
			ghSearch(DASHBOARD_REVIEWS_GIVEN_QUERY, reviewsQ, maxReviews),
			discoverContributors
		])
		// When `createdQ` truncated on high-volume users, fetch recently merged PRs created inside the window too.
		const mergedOverflowNodes = createdRes.truncated
			? (
					await ghSearch(
						DASHBOARD_AUTHORED_PRS_QUERY,
						`is:pr is:merged author:@me${repoQual ? ` ${repoQual}` : ''} merged:>=${sinceDate}`,
						maxMergedExtra
					)
				).nodes
			: []

		for (const node of Array.isArray(discoveryRes?.search?.nodes) ? discoveryRes.search.nodes : []) {
			if (!node || typeof node !== 'object') continue
			collectActor(contributorsMap, node.author)
			for (const rev of Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []) collectActor(contributorsMap, rev?.author)
		}

		const prByKey = new Map<string, DashboardPr>()
		for (const node of [...createdRes.nodes, ...mergedRes.nodes, ...mergedOverflowNodes]) {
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
		let exactCounts: Record<string, DashboardExactCounts> | undefined
		if (authoredTruncated && canUseSearchCounts) {
			try {
				const rawCounts = await ghGraphQl(buildExactCountsQuery(repoQual, now, 'author:@me'))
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
			contributors: [...contributorsMap.values()],
			authoredPrs: [...prByKey.values()].sort((a, b) => b.createdAt - a.createdAt),
			authoredTruncated,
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

// ---- Linear historical query (kept well below Linear's 10,000 complexity cap: ~3,660 pts per page) ----

export const DASHBOARD_LINEAR_ISSUES_QUERY = `query($filter: IssueFilter!, $after: String) {
	issues(first: 40, after: $after, filter: $filter) {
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
	const sinceIso = new Date(now - lookbackDays * DAY_MS).toISOString()
	const filter: Record<string, unknown> = teamMode
		? {
				or: [
					{ updatedAt: { gte: sinceIso } },
					{ state: { type: { nin: ['completed', 'canceled'] } } }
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
		const usersPromise: Promise<DashboardLinearUser[]> = teamMode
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
					.catch(() => options.previous?.users ?? [])
			: Promise.resolve(options.previous?.users ?? [])

		const byId = new Map<string, DashboardLinearIssue>()
		let cursor: string | null = null
		let truncated = false
		const maxPages = teamMode ? 6 : 4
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
			error: null,
			...(teamMode ? { teamMode: true } : {}),
			...(users.length ? { users } : {}),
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
				if (projectIds && projectIds.length > 10) truncated = true
				const queries: Record<string, unknown>[] = projectIds ? projectIds.slice(0, 10).map((projectId) => ({ projectId })) : [{ allProjects: true }]
				const maxPages = projectIds ? 3 : 5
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
			previous: options.previous?.github,
			now: nowFn
		}),
		fetchLinearDashboardSnapshot({
			apiKey: options.linearApiKey,
			teamKeys,
			teamMode,
			lookbackDays,
			previous: options.previous?.linear,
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
