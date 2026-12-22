// Pure engineering statistics engine for the Factory Dashboard (#/dashboard).
// Zero I/O or SQLite calls: computes all KPIs, funnels, dwell times, review outcomes,
// velocity series, and issue-type distributions deterministically from cached snapshots.
import { randomBytes } from 'node:crypto'
import type { Pipeline } from './db.ts'
import { prUrlKey } from './cockpit.ts'
import { extractLinearIds, type GitHubCockpitSnapshot, type LinearCockpitSnapshot } from './cockpit-sources.ts'
import { sameLogin } from './settings.ts'
import type { T3CockpitSnapshot } from './t3mcp.ts'
import { isLongLivedBranch, type LinearStateType, type ReviewState } from './source-helpers.ts'
import {
	botLoginsForScope,
	scopeRepos,
	scoreExcludedReposForScope,
	teamsForScope,
	workspaceForScope,
	type ScopeSpec,
	type Workspace
} from './workspaces.ts'

export const DASHBOARD_WINDOWS = [7, 14, 30, 90] as const
export type DashboardWindowDays = (typeof DASHBOARD_WINDOWS)[number]
/** One week of scores moves more than the gap between neighbouring developers, so the default window is a month. */
export const DASHBOARD_DEFAULT_DAYS: DashboardWindowDays = 30
export const DASHBOARD_SNAPSHOT_VERSION = 9

export type DashboardDeveloperMode = 'me' | 'all' | 'selected'

export type DashboardDeveloperFilter = {
	mode: DashboardDeveloperMode
	selected: string[]
	selectedTeams?: string[]
}

export type DashboardTeamRef = {
	id: string
	name: string
	workspaceId?: string
	workspaceName?: string
}

export type DashboardDeveloperGroup = {
	id: string
	name: string
	logins: string[]
	workspaceId?: string
	workspaceName?: string
}

export type DashboardContributor = {
	login: string
	name: string | null
}

export type DashboardLinearUser = {
	id: string
	name: string
	displayName: string
	email: string | null
	isMe: boolean
}

export type DashboardDeveloper = {
	login: string
	name: string | null
	isMe: boolean
	teams: DashboardTeamRef[]
	prsCreated: number
	prsMerged: number
	mergedAdditions: number
	mergedDeletions: number
	mergedLines: number
	reviewsDone: number
}

export type DashboardDeveloperOpenPrStatus = 'draft' | 'needs-review' | 'changes-requested' | 'approved'

export type DashboardReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'

export type DashboardDeveloperOpenPr = {
	repo: string
	number: number
	url: string
	title: string
	isDraft: boolean
	status: DashboardDeveloperOpenPrStatus
	approvalCount?: number
	reviewDecision?: DashboardReviewDecision | null
	additions: number
	deletions: number
	changedFiles: number
	commitCount: number | null
	createdAt: number
	updatedAt: number
	lastCommitAt: number | null
	lastActivityAt: number
	ageMs: number
	stale: boolean
	/** Stale because requested reviewers have not answered, so the next move is not the author's. */
	awaitingReview: boolean
}

export type DashboardDeveloperMergedPr = {
	repo: string
	number: number
	url: string
	title: string
	additions: number
	deletions: number
	changedFiles: number
	commitCount: number | null
	createdAt: number
	mergedAt: number
	leadTimeMs: number | null
	reviewTimeMs: number | null
	firstPass: boolean | null
	commentCount: number
}

export type DashboardScorePillar = {
	key: 'delivery' | 'reviews' | 'quality' | 'speed'
	label: string
	weight: number
	score: number
	points: number
	smoothed: boolean
	/** False when the window holds no evidence for this pillar. Its weight then goes to the other pillars. */
	scored: boolean
	detail: string
}

export type DashboardDeveloperScore = {
	total: number
	/**
	 * Score in the immediately preceding equal-length window. `null` when lookback lacks 2x coverage or is truncated,
	 * or when either window had low activity, because time away is not a drop in performance.
	 */
	prevTotal: number | null
	/** Point change vs `prevTotal` (`total - prevTotal`), or `null` when `prevTotal` is unavailable. */
	delta: number | null
	provisional: boolean
	/** Active on at most 40% of the window's workdays: time off or work outside GitHub. */
	lowActivity: boolean
	pillars: DashboardScorePillar[]
}

export type DashboardDeveloperComparison = DashboardDeveloper & {
	mergeRatePct: number | null
	reviewRounds: number
	issuesCompleted: number
	medianLeadTimeMs: number | null
	medianReviewTimeMs: number | null
	medianDraftTimeMs: number | null
	medianPrLines: number | null
	firstPassApprovedPct: number | null
	avgCommentsPerPr: number | null
	blockingCommentsPerPr: number | null
	medianReviewResponseMs: number | null
	reviewCommentsTotal: number
	reviewCommentsActedOn: number
	reviewCommentsSettled: number
	reviewCommentsActedOnPct: number | null
	reviewCommentsIgnored: number
	additions: number
	deletions: number
	createdAdditions: number
	createdDeletions: number
	inReviewAdditions: number
	inReviewDeletions: number
	activeDays: number
	activeWindowDays: number
	openDraftPrs: number
	openReviewPrs: number
	openChangesRequestedPrs: number
	openApprovedPrs: number
	openAdditions: number
	openDeletions: number
	openLines: number
	openCommitCount: number
	openLastActivityAt: number | null
	oldestOpenPrAgeMs: number | null
	staleOpenPrs: number
	openPrs: DashboardDeveloperOpenPr[]
	mergedPrs?: DashboardDeveloperMergedPr[]
	score: DashboardDeveloperScore
}

export type DashboardDeveloperVelocity = {
	login: string
	name: string | null
	isMe: boolean
	prsCreated: number[]
	prsMerged: number[]
	mergedLines: number[]
	reviewsDone: number[]
	issuesCompleted: number[]
	/** Rolling developer score (0-100) at each bucket end using `scoreWindowDays`. */
	scores?: number[]
	/** Rolling window length (days) used to compute each point in `scores`. */
	scoreWindowDays?: DashboardWindowDays
}

export type DashboardTeamComparison = {
	id: string
	name: string
	workspaceId?: string
	workspaceName?: string
	logins: string[]
	memberCount: number
	activeMembers: number
	avgScore: number | null
	avgScoreDelta: number | null
	prsCreated: number
	prsMerged: number
	prsMergedPerMember: number
	mergedAdditions: number
	mergedDeletions: number
	mergedLines: number
	mergedLinesPerMember: number
	mergeRatePct: number | null
	reviewsDone: number
	reviewsPerMember: number
	reviewRounds: number
	issuesCompleted: number
	medianLeadTimeMs: number | null
	medianReviewTimeMs: number | null
	medianDraftTimeMs: number | null
	medianPrLines: number | null
	firstPassApprovedPct: number | null
	avgCommentsPerPr: number | null
	medianReviewResponseMs: number | null
	reviewCommentsTotal: number
	reviewCommentsActedOn: number
	reviewCommentsSettled: number
	reviewCommentsActedOnPct: number | null
	reviewCommentsIgnored: number
	openDraftPrs: number
	openReviewPrs: number
	staleOpenPrs: number
}

export type DashboardTeamVelocity = {
	id: string
	name: string
	workspaceId?: string
	workspaceName?: string
	memberCount: number
	prsCreated: number[]
	prsMerged: number[]
	mergedLines: number[]
	reviewsDone: number[]
	issuesCompleted: number[]
	/** Average rolling score (0-100) across active team members at each bucket end. */
	avgScore?: number[]
	/** Rolling window length (days) used to compute each point in `avgScore`. */
	scoreWindowDays?: DashboardWindowDays
}

const DAY_MS = 24 * 60 * 60 * 1000

export type DashboardReviewCommentType =
	| 'issue'
	| 'suggestion'
	| 'question'
	| 'nitpick'
	| 'chore'
	| 'thought'
	| 'praise'
	| 'note'
	| 'comment'

export type DashboardReviewComment = {
	at: number
	/** Reviewer who wrote the comment. */
	author?: string
	type: DashboardReviewCommentType
	blocking: boolean
	reviewState: ReviewState | null
	resolved: boolean
}

export type DashboardPrReview = {
	at: number
	author: string
	state: ReviewState
	/** False when a COMMENTED review was only a bare thread reply or trivial summary; omitted/true otherwise. */
	substantive?: boolean
}

export type DashboardPr = {
	repo: string
	defaultBranch: string
	number: number
	url: string
	title: string
	author?: string
	authorName?: string | null
	state: 'open' | 'merged' | 'closed'
	isDraft: boolean
	reviewDecision?: DashboardReviewDecision | null
	baseRef: string
	headRef: string
	createdAt: number
	updatedAt: number
	mergedAt: number | null
	closedAt: number | null
	additions: number
	deletions: number
	changedFiles: number
	commitCount?: number
	lastCommitAt?: number | null
	commitDates?: number[]
	readyForReviewAt: number | null
	firstReviewRequestedAt: number | null
	firstHumanReviewAt: number | null
	hasActiveReviewRequest: boolean
	humanReviewCount: number
	humanReviews?: DashboardPrReview[]
	reviewComments?: DashboardReviewComment[]
	linearIds: string[]
}

export type DashboardReviewEntry = {
	at: number
	state: ReviewState
	/** False when a COMMENTED review was only a bare thread reply or trivial summary; omitted/true otherwise. */
	substantive?: boolean
}

/** One inline comment thread a reviewer started on someone else's PR. */
export type DashboardGivenThread = {
	at: number
	resolved: boolean
	/** The commented lines changed after the comment. */
	outdated: boolean
	/** The PR author answered in the thread. */
	authorReplied: boolean
}

/**
 * What happened to inline review threads a reviewer started on others' PRs.
 * resolved: thread marked resolved. addressed: left open, but the lines changed or the author replied.
 * ignored: PR merged with the thread open, untouched and unanswered. awaiting: PR still open. closedPr: PR closed unmerged.
 */
export type DashboardGivenCommentOutcomes = {
	total: number
	resolved: number
	addressed: number
	ignored: number
	awaiting: number
	closedPr: number
	/** (resolved + addressed) out of settled threads (resolved + addressed + ignored). */
	actedOnPct: number | null
	ignoredPct: number | null
}

export function givenCommentOutcomes(items: { thread: DashboardGivenThread; prState: DashboardReviewGiven['prState'] }[]): DashboardGivenCommentOutcomes {
	let resolved = 0
	let addressed = 0
	let ignored = 0
	let awaiting = 0
	let closedPr = 0
	for (const { thread, prState } of items) {
		if (thread.resolved) resolved++
		else if (thread.outdated || thread.authorReplied) addressed++
		else if (prState === 'merged') ignored++
		else if (prState === 'open') awaiting++
		else closedPr++
	}
	const settled = resolved + addressed + ignored
	return {
		total: items.length,
		resolved,
		addressed,
		ignored,
		awaiting,
		closedPr,
		actedOnPct: pct(resolved + addressed, settled),
		ignoredPct: pct(ignored, settled)
	}
}

export type DashboardReviewGiven = {
	repo: string
	number: number
	url: string
	title: string
	author: string
	reviewer?: string
	reviewerName?: string | null
	prState: 'open' | 'merged' | 'closed'
	prCreatedAt: number
	prReadyAt: number | null
	/** Earliest timestamp this specific reviewer was explicitly requested on the PR, when available. */
	requestedAt?: number | null
	myReviews: DashboardReviewEntry[]
	threads?: DashboardGivenThread[]
}

export type DashboardLinearLabel = {
	name: string
	group: string | null
}

export type DashboardLinearHistory = {
	at: number
	toStateName: string | null
	toStateType: string | null
	assignedToMe: boolean
	toAssigneeId?: string | null
	toAssigneeName?: string | null
}

export type DashboardLinearIssue = {
	id: string
	identifier: string
	teamKey: string
	title: string
	url: string
	stateName: string
	stateType: LinearStateType
	labels: DashboardLinearLabel[]
	assignedToMe: boolean
	createdByMe: boolean
	assigneeId?: string | null
	assigneeName?: string | null
	assigneeEmail?: string | null
	creatorId?: string | null
	creatorName?: string | null
	creatorEmail?: string | null
	linkedPrUrls: string[]
	createdAt: number
	updatedAt: number
	startedAt: number | null
	completedAt: number | null
	history: DashboardLinearHistory[]
}

export type DashboardT3Thread = {
	environmentId: string
	threadId: string
	repo: string | null
	title: string
	branch: string | null
	createdBy: 'user' | 'agent' | null
	creationSource: string | null
	settled: boolean
	settledAt: number | null
	createdAt: number
	updatedAt: number
	pullRequestCount: number
	pullRequests: { repository: string; number: number; url: string; state: string }[]
}

export type DashboardFactoryIssue = {
	id: string
	repo: string
	title: string
	kind: 'bug' | 'feature' | null
	pipeline: Pipeline
	state: 'open' | 'shipped' | 'closed'
	outcome: string | null
	deploy: string | null
	prUrl: string | null
	prStackUrls: string[]
	createdAt: number
	updatedAt: number
	closedAt: number | null
	firstRunAt: number | null
	firstReviewRunAt: number | null
	reviewRounds: number
	mergedBy: 'factory' | 'person' | null
}

export type DashboardExactCounts = {
	created: number
	merged: number
	closed: number
	draft: number
	mergedInWindow: number
}

export type DashboardSnapshot = {
	schemaVersion?: number
	scopeKey: string
	fetchedAt: number
	lookbackDays: number
	github: {
		ok: boolean
		fetchedAt: number | null
		fullSyncedAt?: number | null
		reposKey?: string
		lookbackDays?: number
		error: string | null
		login: string | null
		teamMode?: boolean
		contributors?: DashboardContributor[]
		authoredPrs: DashboardPr[]
		authoredTruncated: boolean
		reviewsGiven: DashboardReviewGiven[]
		reviewsTruncated: boolean
		exactCounts?: Record<string, DashboardExactCounts>
	}
	linear: {
		ok: boolean
		connected: boolean
		fetchedAt: number | null
		fullSyncedAt?: number | null
		teamsKey?: string
		lookbackDays?: number
		error: string | null
		teamMode?: boolean
		users?: DashboardLinearUser[]
		teams: string[]
		issues: DashboardLinearIssue[]
		truncated: boolean
	}
	t3: {
		ok: boolean
		fetchedAt: number | null
		error: string | null
		threads: DashboardT3Thread[]
		truncated: boolean
	}
}

export type DashboardSankeyTone = 'assigned' | 'ideas' | 'work' | 'review' | 'open' | 'merged' | 'closed'

export type DashboardSankeyNode = {
	id: string
	label: string
	column: number
	value: number
	pct: number
	tone: DashboardSankeyTone
	timeMs?: number | null
	timeLabel?: string | null
	timeIncludesOngoing?: boolean
}

export type DashboardSankeyLink = {
	source: string
	target: string
	value: number
}

export type DashboardSankeyGraph = {
	total: number
	nodes: DashboardSankeyNode[]
	links: DashboardSankeyLink[]
}

export type WorkFlowStepTime = {
	key: 'entry' | 'started' | 'review'
	label: string
	tone: DashboardSankeyTone
	timeMs: number | null
	timeSharePct: number
	timeIncludesOngoing: boolean
}

export type WorkFlowCohortStats = {
	total: number
	assignedCount: number
	ideasCount: number
	endToEndMedianMs: number | null
	sankey: DashboardSankeyGraph
	stepTimes: WorkFlowStepTime[]
}

export type IssueTypeSlice = {
	key: string
	label: string
	count: number
	pct: number
	colorToken: string
}

export type VelocityPoint = {
	startAt: number
	endAt: number
	label: string
	prsCreated: number
	prsMerged: number
	reviewsDone: number
	additions: number
	deletions: number
}

export type CodeChangePoint = {
	startAt: number
	endAt: number
	label: string
	additions: number
	deletions: number
	net: number
}

export type CodeChangeStageStats = {
	prCount: number
	additions: number
	deletions: number
	netLines: number
	totalLines: number
	prevAdditions: number | null
	prevDeletions: number | null
	prevNetLines: number | null
	changedFiles: number
	avgAdditionsPerPr: number | null
	avgDeletionsPerPr: number | null
	deletionRatioPct: number | null
	points: CodeChangePoint[]
}

export type DashboardStatsResponse = {
	scope: ScopeSpec
	days: DashboardWindowDays
	generatedAt: number
	warm: boolean
	refreshing: boolean
	developerFilter: {
		mode: DashboardDeveloperMode
		selected: string[]
		selectedTeams?: string[]
		viewer: string | null
	}
	developers: DashboardDeveloper[]
	developerGroups: DashboardDeveloperGroup[]
	developerBreakdown: DashboardDeveloperComparison[]
	developerVelocity: DashboardDeveloperVelocity[]
	teamBreakdown: DashboardTeamComparison[]
	teamVelocity: DashboardTeamVelocity[]
	sources: {
		github: { ok: boolean; fetchedAt: number | null; error: string | null }
		linear: { ok: boolean; connected: boolean; fetchedAt: number | null; error: string | null }
		t3: { ok: boolean; fetchedAt: number | null; error: string | null }
	}
	kpis: {
		prsMerged: {
			value: number
			delta: number | null
			mergeRatePct: number | null
			resolvedMergeRatePct: number | null
			avgPrsPerIssue: number | null
		}
		issuesCompleted: {
			value: number
			delta: number | null
			openInFlow: number
			medianCycleMs: number | null
		}
		reviewsDone: {
			value: number
			delta: number | null
			mergedCount: number
			mergedPct: number | null
			rounds: number
		}
		ideasCreated: {
			value: number
			delta: number | null
			inRefinement: number
			mergedCount: number
			mergedPct: number | null
		}
		prLeadTime: {
			medianMs: number | null
			prevMedianMs: number | null
			medianReviewMs: number | null
			avgAdditions: number | null
			avgDeletions: number | null
		}
	}
	velocity: {
		granularity: 'day' | 'week'
		points: VelocityPoint[]
		totals: {
			prsCreated: number
			prsMerged: number
			reviewsDone: number
			additions: number
			deletions: number
			avgMergedPerWeek: number
			peakLabel: string | null
			peakMerged: number
		}
	}
	issuesFunnel: {
		source: 'linear' | 'factory' | 'github' | 'mixed'
		total: number
		canceled: number
		endToEndMedianMs: number | null
		sankey: DashboardSankeyGraph
		cohorts: {
			all: WorkFlowCohortStats
			assigned: WorkFlowCohortStats
			ideas: WorkFlowCohortStats
		}
	}
	prFunnel: {
		created: number
		reachedReview: number
		merged: number
		closedUnmerged: number
		mergeRatePct: number | null
		resolvedMergeRatePct: number | null
		stackedPrs: number
		stackedPct: number | null
		distinctIssues: number
		avgPrsPerIssue: number | null
		draftToReviewMedianMs: number | null
		reviewToMergeMedianMs: number | null
		openToMergeMedianMs: number | null
		note: string | null
		sankey: DashboardSankeyGraph
	}
	ideasFunnel: {
		created: number
		refinement: number
		review: number
		merged: number
		droppedOrSettled: number
		overallMergePct: number | null
		origins: { localThreads: number; draftPrStacks: number; linearIdeas: number }
		sankey: DashboardSankeyGraph
	}
	reviews: {
		prsReviewed: number
		totalRounds: number
		merged: number
		open: number
		closed: number
		mergedPct: number | null
		verdicts: { approved: number; changesRequested: number; commented: number }
		medianResponseMs: number | null
		factoryAssisted: number
		comments: DashboardGivenCommentOutcomes & {
			prevActedOnPct: number | null
			/** Threads on PRs a Factory review run worked; null outside the "me" view or when there are none. */
			factoryAssisted: DashboardGivenCommentOutcomes | null
		}
	}
	prFeedback: {
		reviewedPrs: number
		totalComments: number
		blockingComments: number
		nonBlockingComments: number
		blockingCommentPct: number | null
		resolvedComments: number
		resolvedPct: number | null
		avgCommentsPerPr: number | null
		prevAvgCommentsPerPr: number | null
		medianCommentsPerPr: number | null
		avgBlockingPerPr: number | null
		firstPassApproved: number
		firstPassApprovedPct: number | null
		prevFirstPassApprovedPct: number | null
		cleanApproved: number
		approvedWithComments: number
		neededRevision: number
		hadBlocking: number
		hadBlockingPct: number | null
		commentsPerPrBuckets: { key: '0' | '1-2' | '3-5' | '6+'; label: string; count: number; pct: number }[]
		types: {
			type: DashboardReviewCommentType
			label: string
			count: number
			blockingCount: number
			nonBlockingCount: number
			pct: number
			colorToken: string
		}[]
	}
	issueTypes: {
		assigned: { total: number; slices: IssueTypeSlice[] }
		workedOn: { total: number; slices: IssueTypeSlice[] }
	}
	prSizes: {
		total: number
		medianLines: number | null
		smallPct: number | null
		buckets: { key: 'xs' | 's' | 'm' | 'l' | 'xl'; label: string; range: string; count: number; pct: number }[]
	}
	codeChanges: CodeChangeStageStats & {
		granularity: 'day' | 'week'
		stages: {
			created: CodeChangeStageStats
			inReview: CodeChangeStageStats
			merged: CodeChangeStageStats
		}
	}
	factory: {
		totalClosed: number
		shipped: number
		open: number
		autoMerged: number
		humanMerged: number
		verifiedDeploys: number
		avgReviewRounds: number | null
	}
	repoBreakdown: { repo: string; prsCreated: number; prsMerged: number; reviewsDone: number }[]
}

export function normalizeDashboardDays(raw: unknown): DashboardWindowDays {
	const n = Number(raw)
	if (n === 7 || n === 14 || n === 30 || n === 90) return n
	return DASHBOARD_DEFAULT_DAYS
}

const GITHUB_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i
const DEV_GROUP_ID_RE = /^dg_[0-9a-f]{8}$/
const DEV_GROUP_NAME_MAX = 48
const DEV_GROUPS_MAX = 40

export class DeveloperGroupValidationError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'DeveloperGroupValidationError'
	}
}

function cleanGroupLogins(raw: unknown): string[] {
	if (!Array.isArray(raw)) throw new DeveloperGroupValidationError('logins must be a list of GitHub usernames')
	const seen = new Set<string>()
	for (const item of raw) {
		if (typeof item !== 'string') throw new DeveloperGroupValidationError('each login must be a string')
		const login = item.trim().replace(/^@+/, '').toLowerCase()
		if (!login || !GITHUB_LOGIN_RE.test(login)) throw new DeveloperGroupValidationError(`invalid GitHub username: ${item}`)
		seen.add(login)
	}
	const list = [...seen].sort()
	if (list.length === 0) throw new DeveloperGroupValidationError('select at least one developer')
	return list
}

function cleanGroupName(raw: unknown): string {
	if (typeof raw !== 'string') throw new DeveloperGroupValidationError('name is required')
	const name = raw.replace(/\s+/g, ' ').trim()
	if (!name) throw new DeveloperGroupValidationError('name is required')
	if (name.length > DEV_GROUP_NAME_MAX) throw new DeveloperGroupValidationError(`name must be at most ${DEV_GROUP_NAME_MAX} characters`)
	return name
}

/** Leniently normalizes saved developer groups read from SQLite settings. */
export function normalizeDeveloperGroups(raw: unknown): DashboardDeveloperGroup[] {
	if (!Array.isArray(raw)) return []
	const out: DashboardDeveloperGroup[] = []
	const seenIds = new Set<string>()
	const seenNames = new Set<string>()
	for (const item of raw) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) continue
		const rec = item as Record<string, unknown>
		const id = typeof rec.id === 'string' && DEV_GROUP_ID_RE.test(rec.id) ? rec.id : null
		if (!id || seenIds.has(id)) continue
		try {
			const name = cleanGroupName(rec.name)
			const nameKey = name.toLowerCase()
			if (seenNames.has(nameKey)) continue
			const logins = cleanGroupLogins(rec.logins)
			seenIds.add(id)
			seenNames.add(nameKey)
			out.push({ id, name, logins })
		} catch {
			// Skip malformed stored group entries cleanly.
		}
		if (out.length >= DEV_GROUPS_MAX) break
	}
	return out
}

export function validateNewDeveloperGroup(raw: unknown, existing: DashboardDeveloperGroup[]): DashboardDeveloperGroup {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DeveloperGroupValidationError('group must be a JSON object')
	if (existing.length >= DEV_GROUPS_MAX) throw new DeveloperGroupValidationError(`at most ${DEV_GROUPS_MAX} saved lists are allowed`)
	const rec = raw as Record<string, unknown>
	const name = cleanGroupName(rec.name)
	if (existing.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
		throw new DeveloperGroupValidationError(`a list named "${name}" already exists`)
	}
	const logins = cleanGroupLogins(rec.logins)
	let id = `dg_${randomBytes(4).toString('hex')}`
	while (existing.some((g) => g.id === id)) id = `dg_${randomBytes(4).toString('hex')}`
	return { id, name, logins }
}

export function validateDeveloperGroupPatch(
	raw: unknown,
	current: DashboardDeveloperGroup,
	existing: DashboardDeveloperGroup[]
): DashboardDeveloperGroup {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DeveloperGroupValidationError('group patch must be a JSON object')
	const rec = raw as Record<string, unknown>
	const name = rec.name !== undefined ? cleanGroupName(rec.name) : current.name
	if (existing.some((g) => g.id !== current.id && g.name.toLowerCase() === name.toLowerCase())) {
		throw new DeveloperGroupValidationError(`a list named "${name}" already exists`)
	}
	const logins = rec.logins !== undefined ? cleanGroupLogins(rec.logins) : current.logins
	return { id: current.id, name, logins }
}

/** Resolves teams owned by workspaces covering `scope`, merged with any standalone legacy groups (deduped by id). */
export function resolveScopedTeams(
	scope: ScopeSpec,
	workspaces: Workspace[],
	extraGroups?: DashboardDeveloperGroup[]
): DashboardDeveloperGroup[] {
	const out: DashboardDeveloperGroup[] = []
	const seen = new Set<string>()
	for (const tm of teamsForScope(scope, workspaces)) {
		if (seen.has(tm.id)) continue
		seen.add(tm.id)
		out.push(tm)
	}
	for (const grp of extraGroups ?? []) {
		if (seen.has(grp.id)) continue
		seen.add(grp.id)
		out.push(grp)
	}
	return out
}

/** Parses `""` / `"me"` -> current user, `"all"` / `"global"` -> all developers, `"team:<id|name>"` / `"group:<id|name>"` (one or more, comma-separated) -> teams, `"alice,bob"` -> selected developers. */
export function parseDashboardDevs(
	raw: string | null | undefined,
	viewerLogin?: string | null,
	groups?: DashboardDeveloperGroup[]
): DashboardDeveloperFilter {
	const value = typeof raw === 'string' ? raw.trim() : ''
	if (!value) return { mode: 'me', selected: [] }
	const lower = value.toLowerCase()
	if (lower === 'me' || lower === '@me') return { mode: 'me', selected: [] }
	if (lower === 'all' || lower === 'global' || lower === '*') return { mode: 'all', selected: [] }
	const seen = new Set<string>()
	const seenTeams = new Set<string>()
	const orderedTeams: string[] = []
	for (const part of value.split(',')) {
		const trimmed = part.trim()
		if (!trimmed) continue
		const partLower = trimmed.toLowerCase()
		if ((partLower.startsWith('team:') || partLower.startsWith('group:')) && groups?.length) {
			const prefixLen = partLower.startsWith('team:') ? 5 : 6
			const target = trimmed.slice(prefixLen).trim().toLowerCase()
			if (!target) continue
			const hit = groups.find((g) => g.id.toLowerCase() === target || g.name.toLowerCase() === target)
			if (hit && hit.logins.length > 0) {
				if (!seenTeams.has(hit.id)) {
					seenTeams.add(hit.id)
					orderedTeams.push(hit.id)
				}
				for (const login of hit.logins) {
					const clean = login.trim().toLowerCase()
					if (clean) seen.add(clean)
				}
			}
			continue
		}
		let tok = trimmed.replace(/^@+/, '')
		if (!tok) continue
		if (tok.toLowerCase() === 'me') {
			if (!viewerLogin) continue
			tok = viewerLogin.trim()
		}
		if (!GITHUB_LOGIN_RE.test(tok)) continue
		seen.add(tok.toLowerCase())
	}
	const selected = [...seen].sort()
	if (selected.length === 0) return { mode: 'me', selected: [] }
	if (orderedTeams.length === 0 && selected.length === 1 && viewerLogin && sameLogin(selected[0], viewerLogin)) {
		return { mode: 'me', selected: [] }
	}
	return orderedTeams.length > 0 ? { mode: 'selected', selected, selectedTeams: orderedTeams } : { mode: 'selected', selected }
}

export function formatDashboardDevs(filter: DashboardDeveloperFilter): string {
	if (filter.mode === 'me') return 'me'
	if (filter.mode === 'all') return 'all'
	const logins = [...filter.selected].map((s) => s.toLowerCase()).sort().join(',')
	if (filter.selectedTeams && filter.selectedTeams.length > 0) {
		const teams = [...new Set(filter.selectedTeams)].sort().join(',')
		return `teams:${teams}|${logins}`
	}
	return logins || 'me'
}

function normalizeIdentity(raw: string | null | undefined): string {
	if (!raw) return ''
	return raw
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, '')
}

/**
 * Matches GitHub developer logins to Linear user IDs using three signals in priority order:
 * 1. Signed-in viewer (`viewerLogin` <-> Linear `isMe`)
 * 2. Direct PR-to-Linear linkage (PR author <-> assigned Linear user on linked tickets)
 * 3. Normalized login / name / email local-part matching
 */
export function resolveLinearUserIds(input: {
	viewerLogin: string | null
	contributors: DashboardContributor[]
	prs: DashboardPr[]
	linearIssues: DashboardLinearIssue[]
	linearUsers: DashboardLinearUser[]
}): Map<string, Set<string>> {
	const byLogin = new Map<string, Set<string>>()
	const addMatch = (login: string, userId: string) => {
		const key = login.toLowerCase()
		let set = byLogin.get(key)
		if (!set) {
			set = new Set()
			byLogin.set(key, set)
		}
		set.add(userId)
	}

	// Build unified Linear user catalog from explicit users list plus issue assignees/creators.
	const usersById = new Map<string, DashboardLinearUser>()
	for (const u of input.linearUsers) {
		if (u.id) usersById.set(u.id, u)
	}
	for (const li of input.linearIssues) {
		if (li.assigneeId && !usersById.has(li.assigneeId)) {
			usersById.set(li.assigneeId, {
				id: li.assigneeId,
				name: li.assigneeName ?? '',
				displayName: li.assigneeName ?? '',
				email: li.assigneeEmail ?? null,
				isMe: li.assignedToMe
			})
		}
		if (li.creatorId && !usersById.has(li.creatorId)) {
			usersById.set(li.creatorId, {
				id: li.creatorId,
				name: li.creatorName ?? '',
				displayName: li.creatorName ?? '',
				email: li.creatorEmail ?? null,
				isMe: li.createdByMe
			})
		}
	}

	// 1. Viewer exact match.
	if (input.viewerLogin) {
		for (const u of usersById.values()) {
			if (u.isMe) addMatch(input.viewerLogin, u.id)
		}
	}

	// 2. Behavioral PR -> Linear linkage votes (PR author <-> Linear issue assignee).
	const prByUrl = new Map<string, DashboardPr>()
	const prsByLinId = new Map<string, DashboardPr[]>()
	for (const p of input.prs) {
		if (!p.author) continue
		prByUrl.set(prUrlKey(p.url), p)
		for (const id of p.linearIds) {
			const up = id.toUpperCase()
			const list = prsByLinId.get(up) ?? []
			list.push(p)
			prsByLinId.set(up, list)
		}
	}
	const votes = new Map<string, Map<string, number>>()
	const bumpVote = (login: string, userId: string) => {
		const lk = login.toLowerCase()
		let m = votes.get(lk)
		if (!m) {
			m = new Map()
			votes.set(lk, m)
		}
		m.set(userId, (m.get(userId) ?? 0) + 1)
	}
	for (const li of input.linearIssues) {
		if (!li.assigneeId) continue
		const seenPrs = new Set<string>()
		const linked: DashboardPr[] = []
		for (const u of li.linkedPrUrls) {
			const p = prByUrl.get(prUrlKey(u))
			if (p && !seenPrs.has(`${p.repo}#${p.number}`)) {
				seenPrs.add(`${p.repo}#${p.number}`)
				linked.push(p)
			}
		}
		for (const p of prsByLinId.get(li.identifier.toUpperCase()) ?? []) {
			if (!seenPrs.has(`${p.repo}#${p.number}`)) {
				seenPrs.add(`${p.repo}#${p.number}`)
				linked.push(p)
			}
		}
		for (const p of linked) {
			if (p.author) bumpVote(p.author, li.assigneeId)
		}
	}
	// Resolve best owner per Linear userId so one shared ticket doesn't cross-link two devs.
	const bestLoginForUser = new Map<string, { login: string; count: number }>()
	for (const [login, userVotes] of votes) {
		for (const [userId, count] of userVotes) {
			const cur = bestLoginForUser.get(userId)
			if (!cur || count > cur.count) bestLoginForUser.set(userId, { login, count })
		}
	}
	for (const [userId, winner] of bestLoginForUser) {
		addMatch(winner.login, userId)
	}

	// 3. Name / displayName / email local-part matching for remaining developers.
	const allUsers = [...usersById.values()]
	const contribMap = new Map<string, DashboardContributor>()
	for (const c of input.contributors) {
		if (c.login) {
			const lk = c.login.toLowerCase()
			const prev = contribMap.get(lk)
			if (!prev || (!prev.name && c.name)) contribMap.set(lk, c)
		}
	}
	for (const p of input.prs) {
		if (p.author) {
			const lk = p.author.toLowerCase()
			const prev = contribMap.get(lk)
			if (!prev || (!prev.name && p.authorName)) contribMap.set(lk, { login: p.author, name: p.authorName ?? null })
		}
	}

	for (const [lk, contrib] of contribMap) {
		if (byLogin.has(lk)) continue
		const loginNorm = normalizeIdentity(contrib.login)
		const nameNorm = normalizeIdentity(contrib.name)
		const exactHits: string[] = []
		for (const u of allUsers) {
			const uName = normalizeIdentity(u.name)
			const uDisplay = normalizeIdentity(u.displayName)
			const uEmailLocal = normalizeIdentity(u.email ? u.email.split('@')[0] : '')
			const hit =
				(loginNorm.length >= 3 && (loginNorm === uDisplay || loginNorm === uEmailLocal || loginNorm === uName)) ||
				(nameNorm.length >= 3 && (nameNorm === uName || nameNorm === uDisplay))
			if (hit) exactHits.push(u.id)
		}
		if (exactHits.length === 1) {
			addMatch(lk, exactHits[0]!)
		}
	}

	return byLogin
}

export function median(values: number[]): number | null {
	const valid = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b)
	if (!valid.length) return null
	const mid = Math.floor(valid.length / 2)
	return valid.length % 2 === 1 ? valid[mid]! : Math.round((valid[mid - 1]! + valid[mid]!) / 2)
}

function pct(part: number, total: number): number | null {
	if (total <= 0) return null
	return Math.round((part / total) * 100)
}

/** Strips decorative emojis and surrounding symbols from a label name while keeping readable text. */
function cleanLabelName(raw: string): string {
	return raw
		.replace(/\(\?\)/g, '')
		.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu, '')
		.replace(/\s+/g, ' ')
		.trim()
}

type TypeMeta = { key: string; label: string; colorToken: string }

const CANONICAL_TYPES: Record<string, TypeMeta> = {
	feature: { key: 'feature', label: 'Feature', colorToken: 'var(--series-3)' },
	bug: { key: 'bug', label: 'Bug', colorToken: 'var(--bad)' },
	refactor: { key: 'refactor', label: 'Refactor', colorToken: 'var(--series-5)' },
	chore: { key: 'chore', label: 'Chore', colorToken: 'var(--series-4)' },
	performance: { key: 'performance', label: 'Performance', colorToken: 'var(--series-1)' },
	docs: { key: 'docs', label: 'Docs', colorToken: '#0ea5e9' },
	design: { key: 'design', label: 'Design', colorToken: 'var(--series-2)' },
	research: { key: 'research', label: 'Research', colorToken: 'var(--accent)' },
	test: { key: 'test', label: 'Tests', colorToken: '#14b8a6' },
	untyped: { key: 'untyped', label: 'Untyped', colorToken: 'var(--fg-subtle)' }
}

const EXTRA_COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--accent)']

function matchTypeKeyword(cleaned: string): TypeMeta | null {
	const low = cleaned.toLowerCase()
	if (!low) return null
	if (/^(feat|feature|feature request|enhancement|story)\b/.test(low)) return CANONICAL_TYPES.feature!
	if (/^(bug|fix|hotfix|incident|defect|regression|p0|p1|issue)\b/.test(low)) return CANONICAL_TYPES.bug!
	if (/^(refactor|cleanup|tech[- ]?debt)\b/.test(low)) return CANONICAL_TYPES.refactor!
	if (/^(chore|devops|infra|ci|build|deps|maintenance|internal|setup)\b/.test(low)) return CANONICAL_TYPES.chore!
	if (/^(perf|performance|optimization|optimize|speed)\b/.test(low)) return CANONICAL_TYPES.performance!
	if (/^(docs|doc|documentation)\b/.test(low)) return CANONICAL_TYPES.docs!
	if (/^(design|ui|ux|style|improvement)\b/.test(low)) return CANONICAL_TYPES.design!
	if (/^(research|spike|discovery|investigation|question|product)\b/.test(low)) return CANONICAL_TYPES.research!
	if (/^(test|tests|testing|qa)\b/.test(low)) return CANONICAL_TYPES.test!
	return null
}

function classifyFromCommitTitle(title: string | null | undefined): TypeMeta | null {
	if (!title) return null
	const m = title.trim().match(/^([a-z]+)(?:\([^)]+\))?!?:/i)
	if (!m) return null
	return matchTypeKeyword(m[1]!)
}

/**
 * Classifies an issue or PR into a clean type bucket:
 * 1. Linear label in an "Issue Type" label group
 * 2. Linear label in a "Type" label group or matching a known type keyword
 * 3. Factory `kind` (`bug` | `feature`)
 * 4. Conventional commit prefix on linked PR or issue title (`feat:`, `fix:`, `refactor:`, `perf:`, `chore:`, `docs:`)
 * 5. Fallback `Untyped`
 */
export function classifyIssueType(input: {
	labels?: DashboardLinearLabel[]
	factoryKind?: 'bug' | 'feature' | null
	titles?: (string | null | undefined)[]
}): TypeMeta {
	const labels = input.labels ?? []
	// 1. Explicit "Issue Type" label group (highest authority in Linear).
	for (const l of labels) {
		if (l.group && /issue\s*type/i.test(l.group)) {
			const cleaned = cleanLabelName(l.name)
			const mapped = matchTypeKeyword(cleaned)
			if (mapped) return mapped
			if (cleaned) {
				const key = cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '-')
				const label = cleaned[0]!.toUpperCase() + cleaned.slice(1)
				const idx = [...key].reduce((h, c) => h + c.charCodeAt(0), 0) % EXTRA_COLORS.length
				return { key, label, colorToken: EXTRA_COLORS[idx]! }
			}
		}
	}
	// 2. Known keyword on any label (preferring non-"Deployable apps" labels, then "Type" group).
	for (const l of labels) {
		if (l.group && /deployable|app|till|playbook|incident/i.test(l.group)) continue
		const mapped = matchTypeKeyword(cleanLabelName(l.name))
		if (mapped && (!l.group || !/^type$/i.test(l.group))) return mapped
	}
	for (const l of labels) {
		if (l.group && /^type$/i.test(l.group)) {
			const mapped = matchTypeKeyword(cleanLabelName(l.name))
			if (mapped) return mapped
		}
	}
	// 3. Factory issue kind.
	if (input.factoryKind === 'bug') return CANONICAL_TYPES.bug!
	if (input.factoryKind === 'feature') return CANONICAL_TYPES.feature!
	// 4. Conventional commit prefix on PR / issue titles.
	for (const t of input.titles ?? []) {
		const mapped = classifyFromCommitTitle(t)
		if (mapped) return mapped
	}
	return CANONICAL_TYPES.untyped!
}

type ReviewCommentTypeMeta = {
	type: DashboardReviewCommentType
	label: string
	colorToken: string
	order: number
}

export const REVIEW_COMMENT_TYPE_META: Record<DashboardReviewCommentType, ReviewCommentTypeMeta> = {
	issue: { type: 'issue', label: 'Issue', colorToken: 'var(--bad)', order: 0 },
	chore: { type: 'chore', label: 'Chore', colorToken: 'var(--warn-dot)', order: 1 },
	suggestion: { type: 'suggestion', label: 'Suggestion', colorToken: 'var(--series-1)', order: 2 },
	question: { type: 'question', label: 'Question', colorToken: 'var(--series-5)', order: 3 },
	nitpick: { type: 'nitpick', label: 'Nitpick', colorToken: 'var(--series-4)', order: 4 },
	thought: { type: 'thought', label: 'Thought', colorToken: 'var(--accent)', order: 5 },
	note: { type: 'note', label: 'Note', colorToken: '#0ea5e9', order: 6 },
	praise: { type: 'praise', label: 'Praise', colorToken: 'var(--ok)', order: 7 },
	comment: { type: 'comment', label: 'General comment', colorToken: 'var(--fg-subtle)', order: 8 }
}

const NON_BLOCKING_DECORATION_RE = /\b(?:non[- ]?blocking|not[- ]?blocking|if[- ]?minor|optional|minor)\b/i
const BLOCKING_DECORATION_RE = /\b(?:blocking|blocker|must[- ]?fix|required)\b/i
const NEVER_BLOCKING_TYPES = new Set<DashboardReviewCommentType>(['nitpick', 'thought', 'praise', 'note'])
const TRIVIAL_REVIEW_SUMMARY_RE = /^(?:lgtm|looks?\s+(?:good|great)(?:\s+to\s+me)?|nice(?:\s+(?:work|job|pr))?|good\s+(?:work|job)|great\s+(?:work|job)|thanks?(?:\s+you)?|ship\s+it|\+1|ok(?:ay)?|done|resolved|ack)$/i

function mapCommentLabel(rawLabel: string): { type: DashboardReviewCommentType; explicitBlocking?: boolean } | null {
	const key = rawLabel.toLowerCase().replace(/\s+/g, ' ').trim()
	if (!key) return null
	if (key === 'blocker' || key === 'blocking') return { type: 'issue', explicitBlocking: true }
	if (key === 'non-blocking' || key === 'nonblocking' || key === 'non blocking' || key === 'optional') {
		return { type: 'comment', explicitBlocking: false }
	}
	if (/^(?:issue|bug|problem|error|fix|defect|must|required)$/.test(key)) return { type: 'issue' }
	if (/^(?:suggestion|suggest|proposal|idea)$/.test(key)) return { type: 'suggestion' }
	if (/^(?:question|q|clarification|ask)$/.test(key)) return { type: 'question' }
	if (/^(?:nit|nitpick|minor|polish|style|typo|tiny)$/.test(key)) return { type: 'nitpick' }
	if (/^(?:chore|todo|task|follow-?up)$/.test(key)) return { type: 'chore' }
	if (/^(?:thought|thinking|fyi|meta)$/.test(key)) return { type: 'thought' }
	if (/^(?:praise|kudos|lgtm|nice|applause)$/.test(key)) return { type: 'praise' }
	if (/^(?:note|info|context)$/.test(key)) return { type: 'note' }
	return null
}

function extractCommentHeaderLine(body: string): string {
	const stripped = body.replace(/<!--[\s\S]*?-->/g, '')
	const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
	if (!lines.length) return ''
	// Prefer the first non-blockquote line when reviewers quote code before their Conventional Comment header.
	const firstNonQuote = lines.find((l) => !l.startsWith('>'))
	return (firstNonQuote ?? lines[0]!).slice(0, 220)
}

function cleanHeaderPrefix(line: string): string {
	return line
		.replace(/^[\s>#*\-•]+/, '')
		.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
		.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu, '')
		.replace(/[*_`]+/g, '')
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * Classifies a human PR review comment into a Conventional Comments type and whether it blocks approval.
 * Untrusted text is analyzed with deterministic pattern matching only.
 */
export function classifyReviewComment(
	body: string,
	reviewState: DashboardReviewComment['reviewState'] = null
): { type: DashboardReviewCommentType; blocking: boolean; explicitLabel: boolean } {
	const cleaned = cleanHeaderPrefix(extractCommentHeaderLine(body))
	let type: DashboardReviewCommentType = 'comment'
	let explicitBlocking: boolean | undefined
	let explicitLabel = false

	const colonMatch = cleaned.match(/^([a-z][a-z -]{0,20}?)(?:\s*\(([^)]{1,80})\))?\s*:/i)
	if (colonMatch) {
		const mapped = mapCommentLabel(colonMatch[1]!)
		if (mapped) {
			type = mapped.type
			explicitBlocking = mapped.explicitBlocking
			explicitLabel = true
			const dec = colonMatch[2] ?? ''
			if (dec) {
				if (NON_BLOCKING_DECORATION_RE.test(dec)) explicitBlocking = false
				else if (BLOCKING_DECORATION_RE.test(dec)) explicitBlocking = true
			}
		}
	} else {
		const bracketMatch = cleaned.match(/^\[([a-z][a-z -]{0,20}?)\](?:\s*[:\-])?\s+/i)
		if (bracketMatch) {
			const mapped = mapCommentLabel(bracketMatch[1]!)
			if (mapped) {
				type = mapped.type
				explicitBlocking = mapped.explicitBlocking
				explicitLabel = true
			}
		}
	}

	let blocking: boolean
	if (explicitBlocking !== undefined) {
		blocking = explicitBlocking
	} else if (NEVER_BLOCKING_TYPES.has(type)) {
		blocking = false
	} else if (reviewState === 'CHANGES_REQUESTED') {
		blocking = true
	} else if (reviewState === 'APPROVED') {
		blocking = false
	} else if (type === 'issue' || type === 'chore') {
		blocking = true
	} else {
		blocking = false
	}

	return { type, blocking, explicitLabel }
}

/** True when a top-level review summary (with 0 inline comments) carries substantive feedback worth counting. */
export function isSubstantiveReviewSummary(
	body: string,
	state: ReviewState
): boolean {
	if (state === 'APPROVED' || state === 'DISMISSED') return false
	const cleaned = cleanHeaderPrefix(extractCommentHeaderLine(body))
	if (!cleaned) return false
	if (state === 'CHANGES_REQUESTED') return true
	const parsed = classifyReviewComment(body, state)
	if (parsed.explicitLabel) return true
	const alphaOnly = cleaned.replace(/[^a-z0-9+ ]+/gi, ' ').replace(/\s+/g, ' ').trim()
	if (!alphaOnly || TRIVIAL_REVIEW_SUMMARY_RE.test(alphaOnly)) return false
	return true
}

/**
 * Resolves which Linear team keys belong to the active scope:
 * - `all`: null (all teams included)
 * - `workspace`: workspace.linearTeams (if non-empty), else inferred from PRs in workspace repos
 * - `repo`: teams from any workspace listing that repo + intake mappings for that repo + teams referenced by PRs in that repo
 */
export function inferScopeLinearTeams(input: {
	scope: ScopeSpec
	workspaces: Workspace[]
	intakeRepoTeams?: Map<string, string[]>
	scopedPrs: DashboardPr[]
	allTeamKeys: string[]
}): Set<string> | null {
	if (input.scope.kind === 'all') return null
	const teams = new Set<string>()
	if (input.scope.kind === 'workspace') {
		const ws = workspaceForScope(input.scope, input.workspaces)
		for (const k of ws?.linearTeams ?? []) teams.add(k.toUpperCase())
		for (const repo of ws?.repos ?? []) {
			for (const k of input.intakeRepoTeams?.get(repo.toLowerCase()) ?? []) teams.add(k.toUpperCase())
		}
	} else {
		const targets =
			input.scope.kind === 'repos'
				? input.scope.repos.map((r) => r.toLowerCase())
				: [input.scope.repo.toLowerCase()]
		for (const target of targets) {
			for (const ws of input.workspaces) {
				if (ws.repos.some((r) => r.toLowerCase() === target)) {
					for (const k of ws.linearTeams) teams.add(k.toUpperCase())
				}
			}
			for (const k of input.intakeRepoTeams?.get(target) ?? []) teams.add(k.toUpperCase())
		}
	}
	for (const pr of input.scopedPrs) {
		const ids = pr.linearIds.length ? pr.linearIds : extractLinearIds(`${pr.title} ${pr.headRef}`, input.allTeamKeys)
		for (const id of ids) {
			const team = id.split('-')[0]?.toUpperCase()
			if (team) teams.add(team)
		}
	}
	return teams
}

/** Earliest timestamp a PR entered review, or null if it has never left draft / been requested / reviewed. */
export function prReviewEnteredAt(pr: DashboardPr): number | null {
	const candidates = [pr.readyForReviewAt, pr.firstReviewRequestedAt, pr.firstHumanReviewAt].filter(
		(t): t is number => typeof t === 'number' && t > 0
	)
	if (candidates.length) return Math.min(...candidates)
	if (!pr.isDraft && (pr.state === 'open' || pr.state === 'merged')) return pr.createdAt
	if (pr.state === 'merged') return pr.createdAt
	return null
}

export function prReachedReview(pr: DashboardPr): boolean {
	if (pr.state === 'merged') return true
	if (!pr.isDraft && pr.state === 'open') return true
	if (pr.readyForReviewAt || pr.firstReviewRequestedAt || pr.firstHumanReviewAt) return true
	if (pr.hasActiveReviewRequest || pr.humanReviewCount > 0) return true
	return false
}

/** Based on a feature branch, whether or not its base PR is in the window. */
const isStackedPr = (pr: DashboardPr) => !!pr.baseRef && pr.baseRef !== pr.defaultBranch && !isLongLivedBranch(pr.baseRef)

function buildTypeSlices(counts: Map<string, { meta: TypeMeta; count: number }>): { total: number; slices: IssueTypeSlice[] } {
	const entries = [...counts.values()].filter((e) => e.count > 0)
	const total = entries.reduce((sum, e) => sum + e.count, 0)
	entries.sort((a, b) => {
		if (a.meta.key === 'untyped' && b.meta.key !== 'untyped') return 1
		if (b.meta.key === 'untyped' && a.meta.key !== 'untyped') return -1
		return b.count - a.count || a.meta.label.localeCompare(b.meta.label)
	})
	return {
		total,
		slices: entries.map((e) => ({
			key: e.meta.key,
			label: e.meta.label,
			count: e.count,
			pct: total > 0 ? Math.round((e.count / total) * 100) : 0,
			colorToken: e.meta.colorToken
		}))
	}
}

function addTypeCount(map: Map<string, { meta: TypeMeta; count: number }>, meta: TypeMeta) {
	const prev = map.get(meta.key)
	if (prev) prev.count++
	else map.set(meta.key, { meta, count: 1 })
}

/** Synthesizes a warm-fallback DashboardSnapshot from existing Cockpit caches while the 90d dashboard sync runs. */
export function fallbackSnapshotFromCockpit(input: {
	scopeKey: string
	github: GitHubCockpitSnapshot | null
	linear: LinearCockpitSnapshot | null
	t3: T3CockpitSnapshot | null
}): DashboardSnapshot {
	const viewer = input.github?.login ?? undefined
	const authoredPrs: DashboardPr[] = [
		...(input.github?.openPrs ?? []).map((p) => ({
			repo: p.repo,
			defaultBranch: p.defaultBranch,
			number: p.number,
			url: p.url,
			title: p.title,
			...(viewer ? { author: viewer } : {}),
			state: 'open' as const,
			isDraft: p.isDraft,
			...(p.reviewDecision ? { reviewDecision: p.reviewDecision } : {}),
			baseRef: p.baseRef,
			headRef: p.headRef,
			createdAt: p.createdAt,
			updatedAt: p.updatedAt,
			mergedAt: null,
			closedAt: null,
			additions: p.size?.additions ?? 0,
			deletions: p.size?.deletions ?? 0,
			changedFiles: p.size?.changedFiles ?? 0,
			readyForReviewAt: p.isDraft ? null : p.createdAt,
			firstReviewRequestedAt: p.requestedReviewers.length > 0 ? p.createdAt : null,
			firstHumanReviewAt: p.approvedBy[0]?.at ?? p.approvalComments[0]?.at ?? null,
			hasActiveReviewRequest: p.requestedReviewers.length > 0,
			humanReviewCount: p.approvedBy.length + p.changesRequestedBy.length,
			humanReviews: [
				...p.approvedBy.map((a) => ({ at: a.at, author: a.login, state: 'APPROVED' as const })),
				...p.changesRequestedBy.map((login) => ({ at: p.updatedAt, author: login, state: 'CHANGES_REQUESTED' as const }))
			],
			reviewComments: [],
			linearIds: p.linearIds
		})),
		...(input.github?.mergedPrs ?? []).map((p) => ({
			repo: p.repo,
			defaultBranch: p.defaultBranch,
			number: p.number,
			url: p.url,
			title: p.title,
			...(viewer ? { author: viewer } : {}),
			state: 'merged' as const,
			isDraft: false,
			baseRef: p.baseRef,
			headRef: p.headRef,
			createdAt: p.createdAt,
			updatedAt: p.updatedAt,
			mergedAt: p.mergedAt ?? p.updatedAt,
			closedAt: p.mergedAt ?? p.updatedAt,
			additions: p.size?.additions ?? 0,
			deletions: p.size?.deletions ?? 0,
			changedFiles: p.size?.changedFiles ?? 0,
			readyForReviewAt: p.createdAt,
			firstReviewRequestedAt: null,
			firstHumanReviewAt: null,
			hasActiveReviewRequest: false,
			humanReviewCount: 0,
			linearIds: p.linearIds
		}))
	]

	const reviewsGiven: DashboardReviewGiven[] = (input.github?.reviewsGiven ?? []).map((r) => ({
		repo: r.repo,
		number: r.number,
		url: r.url,
		title: r.title,
		author: r.author ?? '',
		...(viewer ? { reviewer: viewer } : {}),
		prState: 'open',
		prCreatedAt: r.at,
		prReadyAt: null,
		myReviews: [{ at: r.at, state: r.state ?? 'COMMENTED' }]
	}))

	const linearIssues: DashboardLinearIssue[] = (input.linear?.issues ?? []).map((i) => ({
		id: i.id,
		identifier: i.identifier,
		teamKey: i.teamKey,
		title: i.title,
		url: i.url,
		stateName: i.stateName,
		stateType: i.stateType,
		labels: i.labels.map((name) => ({ name, group: null })),
		assignedToMe: i.assignedToMe,
		createdByMe: false,
		linkedPrUrls: i.linkedPrUrls,
		createdAt: i.updatedAt,
		updatedAt: i.updatedAt,
		startedAt: i.stateType === 'started' || i.stateType === 'completed' ? i.updatedAt : null,
		completedAt: i.stateType === 'completed' ? (i.completedAt ?? i.updatedAt) : null,
		history: []
	}))

	const t3Threads: DashboardT3Thread[] = (input.t3?.threads ?? []).map((t) => ({
		environmentId: t.environmentId,
		threadId: t.threadId,
		repo: t.repo,
		title: t.title,
		branch: t.branch,
		createdBy: null,
		creationSource: null,
		settled: t.settled,
		settledAt: t.settled ? t.updatedAt : null,
		createdAt: t.createdAt,
		updatedAt: t.updatedAt,
		pullRequestCount: t.pullRequests.length,
		pullRequests: t.pullRequests.map((p) => ({ repository: p.repository, number: p.number, url: p.url, state: p.state }))
	}))

	return {
		scopeKey: input.scopeKey,
		fetchedAt: Math.max(input.github?.fetchedAt ?? 0, input.linear?.fetchedAt ?? 0, input.t3?.fetchedAt ?? 0),
		lookbackDays: 3,
		github: {
			ok: input.github ? input.github.ok : false,
			fetchedAt: input.github?.fetchedAt ?? null,
			error: input.github?.error ?? null,
			login: input.github?.login ?? null,
			authoredPrs,
			authoredTruncated: false,
			reviewsGiven,
			reviewsTruncated: false
		},
		linear: {
			ok: input.linear ? input.linear.ok : true,
			connected: input.linear ? input.linear.connected : false,
			fetchedAt: input.linear?.fetchedAt ?? null,
			error: input.linear?.error ?? null,
			teams: (input.linear?.teams ?? []).map((t) => t.key),
			issues: linearIssues,
			truncated: false
		},
		t3: {
			ok: input.t3 ? input.t3.ok : false,
			fetchedAt: input.t3?.fetchedAt ?? null,
			error: input.t3?.error ?? null,
			threads: t3Threads,
			truncated: false
		}
	}
}

export type ComputeDashboardStatsInput = {
	scope: ScopeSpec
	days: DashboardWindowDays
	devFilter?: DashboardDeveloperFilter
	knownContributors?: DashboardContributor[]
	teamSnapshot?: DashboardSnapshot | null
	developerGroups?: DashboardDeveloperGroup[]
	workspaces: Workspace[]
	intakeRepoTeams?: Map<string, string[]>
	snapshot: DashboardSnapshot
	factoryIssues: DashboardFactoryIssue[]
	factoryReviewedPrUrls: Set<string>
	warm: boolean
	refreshing: boolean
	now?: number
}

function isRefineOrBacklogState(name: string, type: string): boolean {
	return /refine/i.test(name) || type === 'backlog' || type === 'unstarted' || type === 'triage'
}

function isReviewStateName(name: string): boolean {
	return /review/i.test(name)
}

function isMergedStateName(name: string): boolean {
	return /merged|released|shipped|deployed/i.test(name)
}

function shortDayLabel(ms: number): string {
	const d = new Date(ms)
	return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

const HOUR_MS = 60 * 60 * 1000
const utcDayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

function fmtDurationShort(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return '-'
	const mins = Math.round(ms / 60_000)
	if (mins < 60) return `${Math.max(1, mins)}m`
	const hrs = Math.floor(mins / 60)
	const remMins = mins % 60
	if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
	const days = Math.floor(hrs / 24)
	const remHrs = hrs % 24
	return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`
}

function fmtLinesShort(n: number): string {
	const v = Math.abs(Math.round(n))
	if (v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}k`
	return String(v)
}

function expectedWorkdaysInWindow(days: DashboardWindowDays): number {
	if (days <= 7) return 5
	if (days <= 14) return 10
	if (days <= 30) return 22
	return 65
}

/** Each reviewer's standing verdict at `at`, as GitHub counts them: COMMENTED leaves an earlier verdict standing, DISMISSED clears it. */
function standingVerdicts(pr: DashboardPr, at: number): ReviewState[] {
	const latest = new Map<string, { at: number; state: ReviewState }>()
	for (const rev of pr.humanReviews ?? []) {
		if (rev.at > at || rev.state === 'COMMENTED') continue
		const key = rev.author.toLowerCase()
		const prev = latest.get(key)
		if (!prev || rev.at >= prev.at) latest.set(key, { at: rev.at, state: rev.state })
	}
	return [...latest.values()].map((v) => v.state)
}

function classifyOpenPr(pr: DashboardPr, now: number): DashboardDeveloperOpenPr {
	const lastCommitAt = pr.lastCommitAt ?? null
	const lastActivityAt = Math.max(lastCommitAt ?? 0, pr.updatedAt || 0, pr.createdAt || 0)
	const ageMs = Math.max(0, now - pr.createdAt)
	const idleMs = Math.max(0, now - lastActivityAt)

	let status: DashboardDeveloperOpenPrStatus = 'draft'
	let stale = false
	let awaitingReview = false
	let approvalCount = 0
	const decision = pr.reviewDecision ?? null
	if (pr.isDraft) {
		status = 'draft'
		stale = idleMs > 7 * DAY_MS
	} else {
		const states = standingVerdicts(pr, now)
		approvalCount = states.filter((s) => s === 'APPROVED').length
		if (decision === 'CHANGES_REQUESTED' || states.includes('CHANGES_REQUESTED')) {
			status = 'changes-requested'
			stale = idleMs > 4 * DAY_MS
		} else if (decision === 'APPROVED' || (!decision && approvalCount > 0)) {
			// Respect GitHub's reviewDecision when present so a 1/2-approved PR (REVIEW_REQUIRED) is not shown as Approved.
			status = 'approved'
			stale = idleMs > 3 * DAY_MS
		} else {
			status = 'needs-review'
			const revEnteredAt = prReviewEnteredAt(pr) ?? pr.createdAt
			const waitingMs = Math.max(0, now - revEnteredAt)
			stale = waitingMs > 4 * DAY_MS && idleMs > 3 * DAY_MS
			awaitingReview = stale && pr.hasActiveReviewRequest
		}
	}

	return {
		repo: pr.repo,
		number: pr.number,
		url: pr.url,
		title: pr.title,
		isDraft: pr.isDraft,
		status,
		approvalCount,
		...(decision ? { reviewDecision: decision } : {}),
		additions: pr.additions,
		deletions: pr.deletions,
		changedFiles: pr.changedFiles,
		commitCount: pr.commitCount ?? null,
		createdAt: pr.createdAt,
		updatedAt: pr.updatedAt,
		lastCommitAt,
		lastActivityAt,
		ageMs,
		stale,
		awaitingReview
	}
}

export type ReviewerStrictness = {
	/** Percentage points of first-pass approval lost to reviewers who object more often than a typical reviewer. */
	firstPassPct: number
	commentsPerPr: number
	blockingPerPr: number
}

export type DeveloperScoreInput = {
	days: DashboardWindowDays
	prsMerged: number
	/** Distinct shipped work units (collapsed by Linear issue ID or stack root); defaults to `prsMerged`. */
	mergedWorkUnits?: number
	mergedLines: number
	/** Sum of per-PR capped diff lines (`min(lines, 1000)`) across merged PRs; defaults to capped `mergedLines`. */
	mergedScopedLines?: number
	/** Non-draft PRs closed unmerged after entering review (excludes draft & stale cleanups). */
	closedUnmergedPrs: number
	activeDays: number
	activeWindowDays: number
	activeOpenPrs: number
	/** Distinct active non-stale open work units; defaults to `activeOpenPrs`. */
	activeOpenWorkUnits?: number
	openDraftPrs: number
	openReviewPrs: number
	openLines: number
	/** Sum of per-PR capped diff lines across active non-stale open PRs. */
	activeOpenScopedLines?: number
	staleOpenPrs: number
	/** Stale PRs whose requested reviewers have not answered; part of `staleOpenPrs`, but not held against the author. */
	staleAwaitingReviewPrs?: number
	reviewsDone: number
	medianReviewResponseMs: number | null
	/** Weekday-adjusted median review response time (preferring explicit request time and excluding >24h unrequested queue rescues); defaults to `medianReviewResponseMs`. */
	medianScoreReviewResponseMs?: number | null
	reviewCommentsActedOnPct: number | null
	/** Count of inline review comments resolved or addressed; derived from `reviewCommentsActedOnPct` & `reviewCommentsSettled` when omitted. */
	reviewCommentsActedOn?: number
	reviewCommentsSettled: number
	reviewCommentsTotal: number
	reviewedPrs: number
	/** Merged PRs with zero human reviews when the workspace requires review to merge; defaults to 0. */
	unreviewedMergedPrs?: number
	firstPassApprovedPct: number | null
	avgCommentsPerPr: number | null
	blockingCommentsPerPr: number | null
	/** What this developer's reviewers ask for beyond a typical reviewer; taken out of first-pass and rework. */
	reviewerStrictness?: ReviewerStrictness
	medianPrLines: number | null
	leadTimeSamples: number
	medianLeadTimeMs: number | null
	medianReviewTimeMs: number | null
	/** Weekday-adjusted median review-to-merge time (excluding draft time and weekends); defaults to `medianReviewTimeMs ?? medianLeadTimeMs`. */
	medianScoreReviewTimeMs?: number | null
	medianDraftTimeMs: number | null
}

/** At or below this share of the window's workdays, a score says more about time away than about the work. */
const LOW_ACTIVITY_SHARE = 0.4

/** Max diff lines credited from any single PR so large generated/refactor diffs cannot dominate Delivery. */
const PR_SCOPE_LINE_CAP = 1000

/**
 * Elapsed duration in milliseconds excluding UTC weekends (Saturday 00:00 through Monday 00:00 UTC).
 * Eliminates Friday-evening-to-Monday-morning distortion on review response and review-to-merge times.
 */
export function businessDurationMs(startMs: number, endMs: number): number {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0
	const weekMs = 7 * DAY_MS
	const fullWeeks = Math.floor((endMs - startMs) / weekMs)
	let total = fullWeeks * 5 * DAY_MS
	let cur = startMs + fullWeeks * weekMs
	while (cur < endMs) {
		const dayStart = Math.floor(cur / DAY_MS) * DAY_MS
		const nextDay = dayStart + DAY_MS
		const segEnd = Math.min(endMs, nextDay)
		const dow = new Date(dayStart).getUTCDay()
		if (dow !== 0 && dow !== 6) total += segEnd - cur
		cur = segEnd
	}
	return total
}

/** Smooth asymptotic saturation curve (Hill function): 0 -> 0, halfPoint -> 50, approaches 100 without hard-clipping top performers. */
function satHill(val: number, halfPoint: number, p = 1.2): number {
	if (val <= 0 || halfPoint <= 0) return 0
	const vp = Math.pow(val, p)
	const hp = Math.pow(halfPoint, p)
	return (100 * vp) / (vp + hp)
}

/** Empirical-Bayes smoothing of a 0..100 rate toward `prior` when sample count `n` is small. */
function smoothRate(raw: number | null, n: number, prior: number, priorWeight: number): { value: number; smoothed: boolean } {
	if (raw === null || n <= 0) return { value: prior, smoothed: true }
	return {
		value: (raw * n + prior * priorWeight) / (n + priorWeight),
		smoothed: n < Math.max(3, priorWeight)
	}
}

/**
 * Transparent 4-pillar developer score (0-100) using asymptotic window-scaled curves,
 * work-unit-led Delivery (minimal raw-LOC weight + window-scaled WIP), depth-weighted Review leverage,
 * strong Quality signal, weekday review-time Flow & hygiene, and role-balanced Delivery/Review weighting.
 * Quality and Flow need a merged PR. Without one they are left out and their weight goes to the other two pillars.
 */
export function computeDeveloperScore(input: DeveloperScoreInput): DashboardDeveloperScore {
	const wScale = input.days / 14
	const clamp100 = (n: number) => Math.max(0, Math.min(100, Math.round(n)))
	const openTotal = input.openDraftPrs + input.openReviewPrs
	const workUnits = input.mergedWorkUnits ?? input.prsMerged
	const activeOpenWorkUnits = input.activeOpenWorkUnits ?? input.activeOpenPrs
	const lowActivity = input.activeDays <= input.activeWindowDays * LOW_ACTIVITY_SHARE
	const scopedLines =
		input.mergedScopedLines ?? (input.prsMerged > 0 ? Math.min(input.mergedLines, input.prsMerged * PR_SCOPE_LINE_CAP) : 0)
	const activeOpenScopedLines =
		input.activeOpenScopedLines ?? (input.activeOpenPrs > 0 ? Math.min(input.openLines, input.activeOpenPrs * PR_SCOPE_LINE_CAP) : 0)

	// ---- 1. Delivery & WIP (35% base) ----
	// Driven primarily by distinct shipped work units (70%) so concise, surgical fixes are not penalized,
	// with a light complexity floor from per-PR capped diff lines (15%) and active cadence (15%).
	// WIP credit scales with the window so short windows cannot be padded by open backlogs.
	const unitHalf = Math.max(2.5, 6.5 * wScale)
	const maxWipUnits = Math.min(2.5, Math.max(0.75, 1.5 * wScale))
	const wipUnits = Math.min(maxWipUnits, activeOpenWorkUnits * 0.35)
	const unitScore = satHill(workUnits + wipUnits, unitHalf, 1.2)
	const linesHalf = Math.max(800, 2000 * wScale)
	const maxWipLines = Math.min(2000, Math.round(1000 * wScale))
	const effectiveLines = scopedLines + Math.min(activeOpenScopedLines, maxWipLines) * 0.3
	const linesScore = satHill(effectiveLines, linesHalf, 1.15)
	const activeDaysScore = Math.min(100, (input.activeDays / Math.max(1, input.activeWindowDays * 0.8)) * 100)
	const deliveryScore = clamp100(0.7 * unitScore + 0.15 * linesScore + 0.15 * activeDaysScore)
	const deliveryParts: string[] = []
	if (input.prsMerged > 0) {
		deliveryParts.push(
			workUnits !== input.prsMerged
				? `${input.prsMerged} merged (${workUnits} ${workUnits === 1 ? 'work unit' : 'work units'})`
				: `${input.prsMerged} merged`
		)
	}
	if (scopedLines > 0) {
		deliveryParts.push(
			scopedLines < input.mergedLines ? `${fmtLinesShort(scopedLines)} scoped lines` : `${fmtLinesShort(scopedLines)} lines`
		)
	}
	if (openTotal > 0) {
		const wipLabel = input.openLines > 0 ? `${openTotal} in flight (+${fmtLinesShort(input.openLines)})` : `${openTotal} in flight`
		deliveryParts.push(wipLabel)
	}
	if (input.activeDays > 0) {
		deliveryParts.push(
			input.activeDays > input.activeWindowDays ? `${input.activeDays}d active` : `${input.activeDays}/${input.activeWindowDays}d active`
		)
	}
	const deliveryDetail = deliveryParts.length ? deliveryParts.join(' · ') : 'No PRs or commits in window'

	// ---- 2. Review Leverage (25% base, up to 35% for review-heavy weeks) ----
	// Balances review volume (42%), substantive acted-on comment depth (25%), acted-on rate (20%),
	// and weekday response time (13%). Zero-comment approvals get a low fallback (25) so rubber-stamping
	// cannot rival thorough peer review.
	let reviewsScore = 0
	let reviewsSmoothed = false
	let reviewsDetail = 'No peer reviews in window'
	if (input.reviewsDone > 0) {
		const revVolScore = satHill(input.reviewsDone, Math.max(5, 12 * wScale), 1.2)
		const actedOnCount =
			input.reviewCommentsActedOn ??
			(input.reviewCommentsActedOnPct !== null && input.reviewCommentsSettled > 0
				? Math.round((input.reviewCommentsActedOnPct / 100) * input.reviewCommentsSettled)
				: 0)
		const depthScore = satHill(actedOnCount, Math.max(4, 14 * wScale), 1.15)
		const respMs = input.medianScoreReviewResponseMs !== undefined ? input.medianScoreReviewResponseMs : input.medianReviewResponseMs
		let respScore = 65
		if (respMs !== null) {
			const hrs = respMs / HOUR_MS
			respScore = Math.max(25, Math.min(100, 100 - 11 * Math.log2(Math.max(1, hrs / 4))))
		} else {
			reviewsSmoothed = true
		}
		const acted =
			input.reviewCommentsSettled > 0
				? smoothRate(input.reviewCommentsActedOnPct, input.reviewCommentsSettled, 60, 3)
				: { value: 25, smoothed: true }
		if (acted.smoothed) reviewsSmoothed = true
		reviewsScore = clamp100(0.42 * revVolScore + 0.25 * depthScore + 0.2 * acted.value + 0.13 * respScore)
		const revParts = [`${input.reviewsDone} ${input.reviewsDone === 1 ? 'review' : 'reviews'}`]
		if (respMs !== null) revParts.push(`${fmtDurationShort(respMs)} resp`)
		if (input.reviewCommentsActedOnPct !== null && input.reviewCommentsTotal > 0) {
			revParts.push(`${input.reviewCommentsActedOnPct}% acted on (${input.reviewCommentsTotal} cmt)`)
		} else if (input.reviewCommentsTotal === 0) {
			revParts.push('no inline comments')
		}
		reviewsDetail = revParts.join(' · ')
	}

	// ---- 3. Quality & Readiness (25%) ----
	// Driven directly by first-pass approval (68%) and low rework (32%), with a penalty only for
	// oversized PRs (>600 median lines) or unreviewed merges when review is expected. Both rates are read against
	// how strict the PR's reviewers usually are, and small samples lean on a neutral prior.
	const hasMerged = input.prsMerged > 0
	const notScoredDetail =
		input.staleOpenPrs > 0
			? `Not scored: nothing merged · ${input.staleOpenPrs} stale of ${openTotal} open`
			: openTotal > 0
				? `Not scored: nothing merged · ${openTotal} in flight`
				: 'Not scored: nothing merged'
	let qualityScore = 0
	let qualitySmoothed = false
	let qualityDetail = notScoredDetail
	if (hasMerged) {
		const unreviewedMerged = input.unreviewedMergedPrs ?? 0
		const strictness = input.reviewerStrictness ?? { firstPassPct: 0, commentsPerPr: 0, blockingPerPr: 0 }
		const fairFirstPassPct =
			input.firstPassApprovedPct !== null ? Math.min(100, input.firstPassApprovedPct + strictness.firstPassPct) : null
		const fp = smoothRate(fairFirstPassPct, input.reviewedPrs, 58, 2)
		const rawRework =
			input.avgCommentsPerPr !== null
				? Math.max(
						10,
						100 -
							Math.max(0, input.avgCommentsPerPr - strictness.commentsPerPr) * 12 -
							Math.max(0, (input.blockingCommentsPerPr ?? 0) - strictness.blockingPerPr) * 18
					)
				: null
		const rework = smoothRate(rawRework, input.reviewedPrs, 60, 2)
		const sizePenalty =
			input.medianPrLines !== null && input.medianPrLines > 600
				? Math.min(20, ((input.medianPrLines - 600) / 1200) * 20)
				: 0
		const unrevPenalty = unreviewedMerged > 0 ? Math.min(12, (unreviewedMerged / input.prsMerged) * 12) : 0
		qualityScore = clamp100(0.68 * fp.value + 0.32 * rework.value - sizePenalty - unrevPenalty)
		qualitySmoothed = fp.smoothed
		const qParts: string[] = []
		if (input.firstPassApprovedPct !== null && input.reviewedPrs > 0) {
			qParts.push(`${input.firstPassApprovedPct}% first-pass (${input.reviewedPrs} PR${input.reviewedPrs === 1 ? '' : 's'})`)
			const credit = Math.round(fairFirstPassPct! - input.firstPassApprovedPct)
			if (credit > 0) qParts.push(`+${credit} for strict reviewers`)
		}
		if (input.avgCommentsPerPr !== null) qParts.push(`${input.avgCommentsPerPr} cmt/PR`)
		if (input.medianPrLines !== null) qParts.push(`med ${fmtLinesShort(input.medianPrLines)} lines`)
		if (unreviewedMerged > 0) qParts.push(`${unreviewedMerged} unreviewed`)
		qualityDetail = qParts.length ? qParts.join(' · ') : 'Small sample baseline'
	}

	// ---- 4. Flow & Hygiene (15%) ----
	// Scores review-to-merge time (excluding draft time and weekends) so early drafts are never penalized.
	// Only post-review non-stale closures count against merge rate, while stale PRs and excessive open review
	// queues carry meaningful hygiene penalties so cleaning up stale PRs always improves the score.
	// A stale PR whose requested reviewers have not answered is theirs to move, so it costs the author nothing.
	let speedScore = 0
	let speedSmoothed = false
	let speedDetail = notScoredDetail
	if (hasMerged) {
		const settledMergePct = Math.round((input.prsMerged / (input.prsMerged + input.closedUnmergedPrs)) * 100)
		const staleAwaitingReview = Math.min(input.staleOpenPrs, input.staleAwaitingReviewPrs ?? 0)
		const staleOnAuthor = input.staleOpenPrs - staleAwaitingReview
		const staleRatio = openTotal > 0 ? staleOnAuthor / openTotal : 0
		const stalePenalty = Math.min(70, staleOnAuthor * 6 + staleRatio * 35)
		const wipOverload = Math.min(20, Math.max(0, input.openReviewPrs - 10) * 1.2 + Math.max(0, input.openDraftPrs - 25) * 0.3)
		// Stacked PRs count as the one piece of work they are, so splitting a change does not add evidence.
		const flowSample = Math.min(input.prsMerged, Math.max(1, workUnits))
		const mergeRate = smoothRate(settledMergePct, flowSample + input.closedUnmergedPrs, 65, 2)
		const flowHealth = Math.max(10, mergeRate.value - stalePenalty - wipOverload)
		const reviewTimeForScore = input.medianScoreReviewTimeMs ?? input.medianReviewTimeMs ?? input.medianLeadTimeMs
		const rawLead =
			input.leadTimeSamples > 0 && reviewTimeForScore !== null
				? Math.max(20, Math.min(100, 100 - 12 * Math.log2(Math.max(1, reviewTimeForScore / HOUR_MS / 24))))
				: null
		const lead = smoothRate(rawLead, Math.min(input.leadTimeSamples, flowSample), 65, 2)
		speedScore = clamp100(0.45 * lead.value + 0.55 * flowHealth)
		speedSmoothed = lead.smoothed
		const sParts: string[] = []
		if (rawLead !== null) {
			sParts.push(
				input.medianLeadTimeMs !== null && input.medianDraftTimeMs !== null
					? `${fmtDurationShort(reviewTimeForScore)} rev (${fmtDurationShort(input.medianLeadTimeMs)} total · ${fmtDurationShort(input.medianDraftTimeMs)} draft)`
					: `${fmtDurationShort(reviewTimeForScore)} rev`
			)
		}
		sParts.push(`${settledMergePct}% merged`)
		if (input.staleOpenPrs > 0) {
			sParts.push(`${input.staleOpenPrs} stale${staleAwaitingReview > 0 ? ` (${staleAwaitingReview} waiting on review)` : ''}`)
		}
		if (wipOverload >= 3) sParts.push(`${openTotal} open`)
		speedDetail = sParts.join(' · ')
	}

	// Role-balanced weighting: when a developer carries heavy peer-review volume during a low-delivery week
	// (deliveryScore < 65), smoothly shift up to 10 percentage points from Delivery -> Reviews (35/25 -> 25/35)
	// so staff/reviewer weeks stay fair without compressing normal delivery separation or creating cliffs.
	let wDelivery = 0.35
	let wReviews = 0.25
	if (input.reviewsDone >= Math.max(6, 12 * wScale) && deliveryScore < 65 && reviewsScore > deliveryScore + 15) {
		const gapShift = ((reviewsScore - deliveryScore - 15) / 25) * 0.1
		const lowDeliveryShift = ((65 - deliveryScore) / 35) * 0.1
		const shift = Number(Math.min(0.1, gapShift, lowDeliveryShift).toFixed(3))
		wDelivery = Number((wDelivery - shift).toFixed(3))
		wReviews = Number((wReviews + shift).toFixed(3))
	}
	if (!hasMerged) {
		wDelivery = Number((wDelivery / (wDelivery + wReviews)).toFixed(3))
		wReviews = Number((1 - wDelivery).toFixed(3))
	}
	const wQuality = hasMerged ? 0.25 : 0
	const wSpeed = hasMerged ? 0.15 : 0

	const rawPillars: Omit<DashboardScorePillar, 'points'>[] = [
		{ key: 'delivery', label: 'Delivery & WIP', weight: wDelivery, score: deliveryScore, smoothed: false, scored: true, detail: deliveryDetail },
		{ key: 'reviews', label: 'Review leverage', weight: wReviews, score: reviewsScore, smoothed: reviewsSmoothed, scored: true, detail: reviewsDetail },
		{ key: 'quality', label: 'Quality', weight: wQuality, score: qualityScore, smoothed: qualitySmoothed, scored: hasMerged, detail: qualityDetail },
		{ key: 'speed', label: 'Flow & hygiene', weight: wSpeed, score: speedScore, smoothed: speedSmoothed, scored: hasMerged, detail: speedDetail }
	]
	const pillars: DashboardScorePillar[] = rawPillars.map((p) => ({
		...p,
		points: Number((p.score * p.weight).toFixed(1))
	}))
	const sumPoints = Number(pillars.reduce((sum, p) => sum + p.points, 0).toFixed(1))
	const total = clamp100(sumPoints)
	const provisional = workUnits + activeOpenWorkUnits + input.reviewsDone < 3
	return { total, prevTotal: null, delta: null, provisional, lowActivity, pillars }
}

/** Pure end-to-end statistics computation for the Factory Dashboard. */
export function computeDashboardStats(input: ComputeDashboardStatsInput): DashboardStatsResponse {
	const now = input.now ?? Date.now()
	const days = input.days
	const windowMs = days * DAY_MS
	const startAt = now - windowMs
	const prevStartAt = startAt - windowMs
	const hasPrevCoverage = input.warm && input.snapshot.lookbackDays >= days * 2
	const scopeReposSet = scopeRepos(input.scope, input.workspaces)
	const excludedReposSet = scoreExcludedReposForScope(input.scope, input.workspaces)
	const extraBotLogins = botLoginsForScope(input.scope, input.workspaces)
	const isBotLogin = (login: string | null | undefined): boolean => {
		const clean = login?.trim().toLowerCase()
		return !clean || clean.endsWith('[bot]') || extraBotLogins.has(clean)
	}
	const repoInScope = (repo: string | null | undefined) => {
		const low = repo?.toLowerCase()
		if (low && excludedReposSet.has(low)) return false
		if (!scopeReposSet) return true
		return !!low && scopeReposSet.has(low)
	}

	const allTeamKeys = [
		...new Set([
			...input.snapshot.linear.teams,
			...input.workspaces.flatMap((w) => w.linearTeams),
			...input.snapshot.linear.issues.map((i) => i.teamKey)
		])
	].map((k) => k.toUpperCase())

	const devFilter: DashboardDeveloperFilter = input.devFilter ?? { mode: 'me', selected: [] }
	const viewerLogin = input.snapshot.github.login ?? null
	const selectedSet = new Set(devFilter.selected.map((s) => s.toLowerCase()))
	const isMeMode = devFilter.mode === 'me'
	const includesViewer = isMeMode || (devFilter.mode === 'selected' && !!viewerLogin && selectedSet.has(viewerLogin.toLowerCase()))
	const isTeamSnap = input.snapshot.github.teamMode === true
	const activeWs = workspaceForScope(input.scope, input.workspaces)
	const enforceReviewOnQuality = activeWs ? activeWs.requireReviewToMerge : isTeamSnap && !isMeMode

	const prAuthorOf = (p: DashboardPr): string | null => {
		if (p.author && p.author.trim()) return p.author.trim()
		return isTeamSnap ? null : viewerLogin
	}
	const reviewerOf = (r: DashboardReviewGiven): string | null => {
		if (r.reviewer && r.reviewer.trim()) return r.reviewer.trim()
		return isTeamSnap ? null : viewerLogin
	}
	const matchesLogin = (login: string | null | undefined): boolean => {
		if (devFilter.mode === 'all') return true
		if (isMeMode) return !login || !viewerLogin || sameLogin(login, viewerLogin)
		return !!login && selectedSet.has(login.toLowerCase())
	}

	// ---- Scope PRs, Reviews, T3 threads, Factory issues, and Linear issues ----
	const allScopePrs = input.snapshot.github.authoredPrs
		.filter((p) => repoInScope(p.repo) && (!p.author || !isBotLogin(p.author)))
		.map((p) => ({
			...p,
			repo: p.repo.toLowerCase(),
			linearIds: p.linearIds.length ? p.linearIds : extractLinearIds(`${p.title} ${p.headRef}`, allTeamKeys)
		}))

	const allScopeReviews = input.snapshot.github.reviewsGiven
		.filter((r) => repoInScope(r.repo) && (!r.reviewer || !isBotLogin(r.reviewer)) && (!r.author || !isBotLogin(r.author)))
		.map((r) => ({ ...r, repo: r.repo.toLowerCase() }))

	const scopedPrs = allScopePrs.filter((p) => matchesLogin(prAuthorOf(p)))
	const scopedReviews = allScopeReviews.filter((r) => matchesLogin(reviewerOf(r)))

	// T3 threads and local Factory DB runs belong only to the local user's machine.
	const scopedThreads = isMeMode ? input.snapshot.t3.threads.filter((t) => repoInScope(t.repo)) : []
	const scopedFactoryAll = isMeMode ? input.factoryIssues.filter((fi) => repoInScope(fi.repo)) : []
	const scopedFactoryBuild = scopedFactoryAll.filter((fi) => fi.pipeline === 'build')
	const factoryReviewThreadIds = new Set(scopedFactoryAll.filter((fi) => fi.pipeline === 'review').map((fi) => fi.id))

	// Build developer roster for the switcher dropdown (everyone active in this scope).
	// When viewing `me` with a cached team snapshot available, compute roster metrics from the team snapshot
	// so teammates' merged PR counts, lines, and reviews stay visible and sortable in the dropdown.
	const rosterPrs =
		isMeMode && input.teamSnapshot?.github.teamMode
			? input.teamSnapshot.github.authoredPrs.filter((p) => repoInScope(p.repo) && (!p.author || !isBotLogin(p.author)))
			: allScopePrs
	const rosterReviews =
		isMeMode && input.teamSnapshot?.github.teamMode
			? input.teamSnapshot.github.reviewsGiven.filter((r) => repoInScope(r.repo) && (!r.reviewer || !isBotLogin(r.reviewer)) && (!r.author || !isBotLogin(r.author)))
			: allScopeReviews
	const rosterIsTeam = isTeamSnap || Boolean(isMeMode && input.teamSnapshot?.github.teamMode)
	const rosterPrAuthorOf = (p: DashboardPr): string | null => (p.author?.trim() ? p.author.trim() : rosterIsTeam ? null : viewerLogin)
	const rosterReviewerOf = (r: DashboardReviewGiven): string | null => (r.reviewer?.trim() ? r.reviewer.trim() : rosterIsTeam ? null : viewerLogin)

	const developerGroups = resolveScopedTeams(input.scope, input.workspaces, input.developerGroups)
	const teamsByLogin = new Map<string, DashboardTeamRef[]>()
	for (const group of developerGroups) {
		const ref: DashboardTeamRef = {
			id: group.id,
			name: group.name,
			...(group.workspaceId ? { workspaceId: group.workspaceId } : {}),
			...(group.workspaceName ? { workspaceName: group.workspaceName } : {})
		}
		for (const rawLogin of group.logins) {
			const key = rawLogin.trim().toLowerCase()
			if (!key) continue
			const list = teamsByLogin.get(key)
			if (list) list.push(ref)
			else teamsByLogin.set(key, [ref])
		}
	}

	const rosterMap = new Map<string, DashboardDeveloper>()
	const ensureRoster = (rawLogin: string | null | undefined, name?: string | null) => {
		const login = rawLogin?.trim()
		if (!login || isBotLogin(login)) return null
		const key = login.toLowerCase()
		let entry = rosterMap.get(key)
		if (!entry) {
			entry = {
				login,
				name: name?.trim() || null,
				isMe: !!viewerLogin && sameLogin(login, viewerLogin),
				teams: teamsByLogin.get(key) ?? [],
				prsCreated: 0,
				prsMerged: 0,
				mergedAdditions: 0,
				mergedDeletions: 0,
				mergedLines: 0,
				reviewsDone: 0
			}
			rosterMap.set(key, entry)
		} else if (!entry.name && name?.trim()) {
			entry.name = name.trim()
		}
		return entry
	}
	if (viewerLogin) ensureRoster(viewerLogin)
	for (const c of input.snapshot.github.contributors ?? []) ensureRoster(c.login, c.name)
	for (const c of input.knownContributors ?? []) ensureRoster(c.login, c.name)
	for (const p of rosterPrs) {
		const author = rosterPrAuthorOf(p)
		const row = ensureRoster(author, p.authorName)
		if (row) {
			if (p.createdAt >= startAt && p.createdAt <= now) row.prsCreated++
			if (p.state === 'merged' && (p.mergedAt ?? p.updatedAt) >= startAt && (p.mergedAt ?? p.updatedAt) <= now) {
				row.prsMerged++
				row.mergedAdditions += p.additions
				row.mergedDeletions += p.deletions
				row.mergedLines += p.additions + p.deletions
			}
		}
		for (const rev of p.humanReviews ?? []) ensureRoster(rev.author)
	}
	for (const r of rosterReviews) {
		const reviewer = rosterReviewerOf(r)
		const row = ensureRoster(reviewer, r.reviewerName)
		if (row && r.myReviews.some((e) => e.substantive !== false && e.at >= startAt && e.at <= now)) row.reviewsDone++
		if (r.author) ensureRoster(r.author)
	}
	for (const sel of devFilter.selected) ensureRoster(sel)

	const developers = [...rosterMap.values()].sort((a, b) => {
		return (
			b.prsMerged - a.prsMerged ||
			b.mergedLines - a.mergedLines ||
			b.reviewsDone - a.reviewsDone ||
			(a.isMe !== b.isMe ? (a.isMe ? -1 : 1) : 0) ||
			a.login.localeCompare(b.login)
		)
	})

	const scopeLinearTeams = inferScopeLinearTeams({
		scope: input.scope,
		workspaces: input.workspaces,
		intakeRepoTeams: input.intakeRepoTeams,
		scopedPrs: allScopePrs,
		allTeamKeys
	})

	const scopedPrUrlSet = new Set(scopedPrs.map((p) => prUrlKey(p.url)))
	const prByUrl = new Map<string, DashboardPr>()
	const prsByLinearId = new Map<string, DashboardPr[]>()
	// The scoped PRs by `repo:headRef`, the key a stacked PR's base or a thread's branch names.
	const prByRepoHead = new Map<string, DashboardPr>()
	for (const p of scopedPrs) {
		prByUrl.set(prUrlKey(p.url), p)
		if (p.headRef) prByRepoHead.set(`${p.repo}:${p.headRef}`, p)
		for (const id of p.linearIds) {
			const up = id.toUpperCase()
			const list = prsByLinearId.get(up) ?? []
			list.push(p)
			prsByLinearId.set(up, list)
		}
	}

	const scopedLinearIssues = input.snapshot.linear.issues.filter((li) => {
		if (!scopeLinearTeams) return true
		if (scopeLinearTeams.has(li.teamKey.toUpperCase())) return true
		if (li.linkedPrUrls.some((u) => scopedPrUrlSet.has(prUrlKey(u)))) return true
		if (prsByLinearId.has(li.identifier.toUpperCase())) return true
		return false
	})

	const linearById = new Map<string, DashboardLinearIssue>()
	const linearByPrUrl = new Map<string, DashboardLinearIssue>()
	const linearIdsByPrUrl = new Map<string, Set<string>>()
	const recordLinearPrLink = (url: string, identifier: string) => {
		const key = prUrlKey(url)
		const up = identifier.toUpperCase()
		let set = linearIdsByPrUrl.get(key)
		if (!set) {
			set = new Set()
			linearIdsByPrUrl.set(key, set)
		}
		set.add(up)
	}
	for (const li of scopedLinearIssues) {
		linearById.set(li.identifier.toUpperCase(), li)
		for (const u of li.linkedPrUrls) {
			linearByPrUrl.set(prUrlKey(u), li)
			recordLinearPrLink(u, li.identifier)
		}
		for (const p of prsByLinearId.get(li.identifier.toUpperCase()) ?? []) {
			if (!linearByPrUrl.has(prUrlKey(p.url))) linearByPrUrl.set(prUrlKey(p.url), li)
			recordLinearPrLink(p.url, li.identifier)
		}
	}

	const linearIdsByLogin = resolveLinearUserIds({
		viewerLogin,
		contributors: developers.map((d) => ({ login: d.login, name: d.name })),
		prs: allScopePrs,
		linearIssues: scopedLinearIssues,
		linearUsers: input.snapshot.linear.users ?? []
	})
	const selectedLinearIds = new Set<string>()
	if (devFilter.mode === 'selected') {
		for (const login of devFilter.selected) {
			for (const id of linearIdsByLogin.get(login.toLowerCase()) ?? []) selectedLinearIds.add(id)
		}
	}
	const isAssignedToFilter = (li: DashboardLinearIssue): boolean => {
		if (isMeMode) return li.assignedToMe
		if (devFilter.mode === 'all') return Boolean(li.assigneeId || li.assigneeName || li.assignedToMe)
		return (includesViewer && li.assignedToMe) || (!!li.assigneeId && selectedLinearIds.has(li.assigneeId))
	}
	const isCreatedByFilter = (li: DashboardLinearIssue): boolean => {
		if (isMeMode) return li.createdByMe
		if (devFilter.mode === 'all') {
			// In Global view, a Linear ticket is a self-started idea when its creator also owns it (or it has no assignee yet).
			if (li.creatorId && li.assigneeId) return li.creatorId === li.assigneeId
			if (li.creatorId && !li.assigneeId) return true
			return li.createdByMe && (!li.assigneeId || li.assignedToMe)
		}
		return (includesViewer && li.createdByMe) || (!!li.creatorId && selectedLinearIds.has(li.creatorId))
	}
	const historyAssignedToFilter = (h: DashboardLinearHistory): boolean => {
		if (isMeMode) return h.assignedToMe
		if (devFilter.mode === 'all') return Boolean(h.toAssigneeId || h.toAssigneeName || h.assignedToMe)
		return (includesViewer && h.assignedToMe) || (!!h.toAssigneeId && selectedLinearIds.has(h.toAssigneeId))
	}

	// ---- 1. PR Lifecycle Funnel & Throughput ----
	const prsCreatedInWin = scopedPrs.filter((p) => p.createdAt >= startAt && p.createdAt <= now)
	const prsMergedInWin = scopedPrs.filter((p) => p.state === 'merged' && (p.mergedAt ?? p.updatedAt) >= startAt && (p.mergedAt ?? p.updatedAt) <= now)
	const prsMergedPrev = scopedPrs.filter((p) => p.state === 'merged' && (p.mergedAt ?? p.updatedAt) >= prevStartAt && (p.mergedAt ?? p.updatedAt) < startAt)

	const exact = input.snapshot.github.exactCounts?.[String(days)]
	const canUseExactCounts = (isMeMode && !isTeamSnap) || (devFilter.mode === 'all' && isTeamSnap)
	const useExactPrCounts = canUseExactCounts && input.snapshot.github.authoredTruncated && !!exact

	const prCreatedCount = useExactPrCounts ? exact!.created : prsCreatedInWin.length
	const prMergedCohort = useExactPrCounts ? exact!.merged : prsCreatedInWin.filter((p) => p.state === 'merged').length
	const prClosedCohort = useExactPrCounts ? exact!.closed : prsCreatedInWin.filter((p) => p.state === 'closed').length
	const prReachedReviewRaw = prsCreatedInWin.filter(prReachedReview).length
	const prReachedReviewCohort = useExactPrCounts
		? Math.max(prMergedCohort, prCreatedCount - exact!.draft)
		: prReachedReviewRaw

	const stackedInWin = prsCreatedInWin.filter((p) => isStackedPr(p)).length

	// Count distinct work issues represented by created PRs (grouped by primary Linear ID or stack root).
	// Index all scoped PRs (not just current-window created PRs) so cross-window and previous-period stacks collapse accurately.
	const prIssueKeys = new Set<string>()
	const stackRootKey = (p: DashboardPr): string => {
		const seen = new Set<number>([p.number])
		let cur = p
		while (cur.baseRef && cur.baseRef !== cur.defaultBranch) {
			const parent = prByRepoHead.get(`${cur.repo}:${cur.baseRef}`)
			if (!parent || seen.has(parent.number)) break
			seen.add(parent.number)
			cur = parent
		}
		return `pr:${cur.repo}#${cur.number}`
	}
	/** The one piece of work a PR belongs to. A PR that links several issues is still one PR of work. */
	const prWorkUnitKey = (p: DashboardPr): string => {
		const id = p.linearIds[0] ?? [...(linearIdsByPrUrl.get(prUrlKey(p.url)) ?? [])].sort()[0]
		return id ? `linear:${id.toUpperCase()}` : stackRootKey(p)
	}
	for (const p of prsCreatedInWin) {
		const lin = linearByPrUrl.get(prUrlKey(p.url))
		const key = lin ? `linear:${lin.identifier}` : p.linearIds[0] ? `linear:${p.linearIds[0].toUpperCase()}` : stackRootKey(p)
		prIssueKeys.add(key)
	}
	const distinctIssuesFromPrs = prIssueKeys.size
	const avgPrsPerIssue = distinctIssuesFromPrs > 0 && prsCreatedInWin.length > 0 ? Number((prsCreatedInWin.length / distinctIssuesFromPrs).toFixed(1)) : null

	const draftToReviewDurations: number[] = []
	const reviewToMergeDurations: number[] = []
	const openToMergeDurations: number[] = []
	const prevOpenToMergeDurations: number[] = []

	for (const p of prsCreatedInWin) {
		if (p.readyForReviewAt && p.readyForReviewAt > p.createdAt) {
			draftToReviewDurations.push(p.readyForReviewAt - p.createdAt)
		}
	}
	for (const p of prsMergedInWin) {
		const mergedAt = p.mergedAt ?? p.updatedAt
		if (mergedAt >= p.createdAt) openToMergeDurations.push(mergedAt - p.createdAt)
		const revAt = prReviewEnteredAt(p)
		if (revAt && mergedAt >= revAt) reviewToMergeDurations.push(mergedAt - revAt)
	}
	for (const p of prsMergedPrev) {
		const mergedAt = p.mergedAt ?? p.updatedAt
		if (mergedAt >= p.createdAt) prevOpenToMergeDurations.push(mergedAt - p.createdAt)
	}

	const prsMergedThroughput = useExactPrCounts ? exact!.mergedInWindow : prsMergedInWin.length
	const avgAdditions = prsMergedInWin.length ? Math.round(prsMergedInWin.reduce((s, p) => s + p.additions, 0) / prsMergedInWin.length) : null
	const avgDeletions = prsMergedInWin.length ? Math.round(prsMergedInWin.reduce((s, p) => s + p.deletions, 0) / prsMergedInWin.length) : null

	// ---- 2. Reviews Done & Merged ----
	type ScopedReviewInWindow = {
		pr: DashboardReviewGiven
		roundsInWin: DashboardReviewEntry[]
		latestVerdict: DashboardReviewEntry['state']
		firstReviewAt: number
	}
	const reviewsInWin: ScopedReviewInWindow[] = []
	const reviewsInPrev: DashboardReviewGiven[] = []
	for (const r of scopedReviews) {
		const substantiveEntries = r.myReviews.filter((e) => e.substantive !== false)
		const inWin = substantiveEntries.filter((e) => e.at >= startAt && e.at <= now)
		if (inWin.length) {
			const sorted = [...inWin].sort((a, b) => a.at - b.at)
			// Latest non-dismissed verdict if present, else latest review state.
			const latestNonDismissed = [...sorted].reverse().find((e) => e.state !== 'DISMISSED') ?? sorted.at(-1)!
			reviewsInWin.push({
				pr: r,
				roundsInWin: sorted,
				latestVerdict: latestNonDismissed.state,
				firstReviewAt: sorted[0]!.at
			})
		}
		if (substantiveEntries.some((e) => e.at >= prevStartAt && e.at < startAt)) {
			reviewsInPrev.push(r)
		}
	}

	const reviewsMerged = reviewsInWin.filter((r) => r.pr.prState === 'merged').length
	const reviewsOpen = reviewsInWin.filter((r) => r.pr.prState === 'open').length
	const reviewsClosed = reviewsInWin.filter((r) => r.pr.prState === 'closed').length
	const totalReviewRounds = reviewsInWin.reduce((sum, r) => sum + r.roundsInWin.length, 0)
	const verdictApproved = reviewsInWin.filter((r) => r.latestVerdict === 'APPROVED').length
	const verdictChanges = reviewsInWin.filter((r) => r.latestVerdict === 'CHANGES_REQUESTED').length
	const verdictCommented = reviewsInWin.filter((r) => r.latestVerdict !== 'APPROVED' && r.latestVerdict !== 'CHANGES_REQUESTED').length
	/**
	 * Measures review response time without penalizing backlog rescuers:
	 * - When explicitly requested (`requestedAt`), clock starts at the request timestamp.
	 * - Otherwise, unrequested jump-ins on PRs already waiting >24 business hours are queue rescues, not slow responses.
	 * - A follow-up review after the reviewer already answered has no response time of its own.
	 */
	const measureReviewResponse = (r: DashboardReviewGiven, firstReviewAt: number): { wallMs: number; businessMs: number } | null => {
		const askedAt = r.requestedAt ?? 0
		if (r.myReviews.some((e) => e.substantive !== false && e.at < firstReviewAt && e.at >= askedAt)) return null
		if (typeof r.requestedAt === 'number' && r.requestedAt > 0 && firstReviewAt >= r.requestedAt) {
			const wallMs = firstReviewAt - r.requestedAt
			if (wallMs > 30 * DAY_MS) return null
			return { wallMs, businessMs: businessDurationMs(r.requestedAt, firstReviewAt) }
		}
		const baseline = r.prReadyAt ?? r.prCreatedAt
		if (baseline <= 0 || firstReviewAt < baseline) return null
		const wallMs = firstReviewAt - baseline
		if (wallMs > 30 * DAY_MS) return null
		const businessMs = businessDurationMs(baseline, firstReviewAt)
		if (businessMs > 24 * HOUR_MS) return null
		return { wallMs, businessMs }
	}
	const reviewResponseTimes: number[] = []
	let reviewFactoryAssisted = 0
	for (const r of reviewsInWin) {
		if (isMeMode && input.factoryReviewedPrUrls.has(prUrlKey(r.pr.url))) reviewFactoryAssisted++
		const resp = measureReviewResponse(r.pr, r.firstReviewAt)
		if (resp !== null) reviewResponseTimes.push(resp.wallMs)
	}

	type GivenThreadItem = { thread: DashboardGivenThread; prState: DashboardReviewGiven['prState']; factory: boolean }
	const givenThreadsNow: GivenThreadItem[] = []
	const givenThreadsPrev: GivenThreadItem[] = []
	for (const r of scopedReviews) {
		const factory = isMeMode && input.factoryReviewedPrUrls.has(prUrlKey(r.url))
		for (const thread of r.threads ?? []) {
			if (thread.at >= startAt && thread.at <= now) givenThreadsNow.push({ thread, prState: r.prState, factory })
			else if (thread.at >= prevStartAt && thread.at < startAt) givenThreadsPrev.push({ thread, prState: r.prState, factory })
		}
	}
	const givenFactoryThreads = givenThreadsNow.filter((t) => t.factory)
	const givenComments: DashboardStatsResponse['reviews']['comments'] = {
		...givenCommentOutcomes(givenThreadsNow),
		prevActedOnPct:
			hasPrevCoverage && !input.snapshot.github.reviewsTruncated && givenThreadsPrev.length > 0
				? givenCommentOutcomes(givenThreadsPrev).actedOnPct
				: null,
		factoryAssisted: givenFactoryThreads.length > 0 ? givenCommentOutcomes(givenFactoryThreads) : null
	}

	// ---- 3. Issues Funnel (Assigned -> Started -> Review -> Merged) + Step Times ----
	type FunnelItem = {
		id: string
		assignedAt: number
		startedAt: number | null
		reviewAt: number | null
		mergedAt: number | null
		canceled: boolean
		reachedStarted: boolean
		reachedReview: boolean
		reachedMerged: boolean
		typeMeta: TypeMeta
		assignedToMe: boolean
		workedOn: boolean
		isSelfIdea: boolean
	}

	const funnelItems: FunnelItem[] = []
	let issuesCompletedPrev = 0
	let issuesFunnelSource: DashboardStatsResponse['issuesFunnel']['source'] = 'github'

	const hasLinearInScope = input.snapshot.linear.connected && scopedLinearIssues.length > 0
	if (hasLinearInScope) {
		issuesFunnelSource = scopedFactoryBuild.length > 0 ? 'mixed' : 'linear'
		for (const li of scopedLinearIssues) {
			const linkedPrs = [
				...new Map(
					[
						...li.linkedPrUrls.map((u) => prByUrl.get(prUrlKey(u))).filter((p): p is DashboardPr => !!p),
						...(prsByLinearId.get(li.identifier.toUpperCase()) ?? [])
					].map((p) => [`${p.repo}#${p.number}`, p])
				).values()
			]

			const histSorted = [...li.history].sort((a, b) => a.at - b.at)
			const assignedHist = histSorted.find(historyAssignedToFilter)
			const assignedAt = assignedHist?.at ?? li.createdAt

			const startedCandidates = [
				li.startedAt,
				histSorted.find((h) => h.toStateType === 'started' || h.toStateType === 'completed')?.at ?? null,
				...linkedPrs.map((p) => p.createdAt)
			].filter((t): t is number => typeof t === 'number' && t > 0)
			const startedAt = startedCandidates.length ? Math.min(...startedCandidates) : null

			const reviewCandidates = [
				histSorted.find((h) => h.toStateName && isReviewStateName(h.toStateName))?.at ?? null,
				...linkedPrs.map(prReviewEnteredAt)
			].filter((t): t is number => typeof t === 'number' && t > 0)
			const reviewAt = reviewCandidates.length ? Math.min(...reviewCandidates) : null

			const nonClosedPrs = linkedPrs.filter((p) => p.state !== 'closed')
			const allPrsMerged = nonClosedPrs.length > 0 && nonClosedPrs.every((p) => p.state === 'merged')
			const latestPrMergedAt = allPrsMerged
				? Math.max(...nonClosedPrs.map((p) => p.mergedAt ?? p.updatedAt))
				: null
			const mergedHistAt = histSorted.find((h) => h.toStateName && isMergedStateName(h.toStateName))?.at ?? null
			const isMergedOrDone =
				li.stateType === 'completed' || isMergedStateName(li.stateName) || allPrsMerged
			const mergedAt = isMergedOrDone
				? (latestPrMergedAt ?? mergedHistAt ?? li.completedAt ?? li.updatedAt)
				: null

			const isCanceled = li.stateType === 'canceled'
			const reachedMerged = isMergedOrDone && !isCanceled
			const reachedReview =
				reachedMerged ||
				isReviewStateName(li.stateName) ||
				reviewAt !== null ||
				linkedPrs.some(prReachedReview)
			const reachedStarted =
				reachedReview ||
				li.stateType === 'started' ||
				startedAt !== null ||
				linkedPrs.length > 0

			const activeInWindow =
				(assignedAt >= startAt && assignedAt <= now) ||
				(startedAt !== null && startedAt >= startAt && startedAt <= now) ||
				(reviewAt !== null && reviewAt >= startAt && reviewAt <= now) ||
				(mergedAt !== null && mergedAt >= startAt && mergedAt <= now) ||
				(li.updatedAt >= startAt && li.updatedAt <= now)

			const assignedMatch = isAssignedToFilter(li)
			const createdMatch = isCreatedByFilter(li)
			if (!assignedMatch && !assignedHist && linkedPrs.length === 0) continue

			if (reachedMerged && mergedAt !== null && mergedAt >= prevStartAt && mergedAt < startAt) {
				issuesCompletedPrev++
			}
			if (!activeInWindow) continue

			const typeMeta = classifyIssueType({
				labels: li.labels,
				titles: [li.title, ...linkedPrs.map((p) => p.title)]
			})
			funnelItems.push({
				id: `linear:${li.identifier}`,
				assignedAt,
				startedAt,
				reviewAt,
				mergedAt,
				canceled: isCanceled,
				reachedStarted,
				reachedReview,
				reachedMerged,
				typeMeta,
				assignedToMe: assignedMatch || !!assignedHist,
				workedOn: reachedStarted || linkedPrs.length > 0,
				isSelfIdea: createdMatch
			})
		}
	}

	// Add Factory build issues that aren't already represented by a Linear issue.
	const existingLinearIds = new Set(funnelItems.map((f) => f.id))
	const factoryBuildInWin = scopedFactoryBuild.filter(
		(fi) =>
			(fi.createdAt >= startAt && fi.createdAt <= now) ||
			(fi.closedAt !== null && fi.closedAt >= startAt && fi.closedAt <= now) ||
			fi.state === 'open'
	)
	for (const fi of scopedFactoryBuild) {
		const pr = fi.prUrl ? prByUrl.get(prUrlKey(fi.prUrl)) ?? null : null
		const completedAt = fi.outcome === 'shipped' ? (pr?.mergedAt ?? fi.closedAt) : pr?.state === 'merged' ? pr.mergedAt : null
		if (completedAt && completedAt >= prevStartAt && completedAt < startAt) {
			const ids = extractLinearIds(fi.title, allTeamKeys)
			const linkedLin = fi.prUrl ? linearByPrUrl.get(prUrlKey(fi.prUrl)) : undefined
			if ((!ids[0] || !linearById.has(ids[0])) && !linkedLin) issuesCompletedPrev++
		}
	}
	if (!hasLinearInScope && factoryBuildInWin.length > 0) issuesFunnelSource = 'factory'
	for (const fi of factoryBuildInWin) {
		const linIds = extractLinearIds(fi.title, allTeamKeys)
		const linkedLin = fi.prUrl ? linearByPrUrl.get(prUrlKey(fi.prUrl)) : undefined
		if ((linIds[0] && existingLinearIds.has(`linear:${linIds[0]}`)) || (linkedLin && existingLinearIds.has(`linear:${linkedLin.identifier}`))) {
			continue
		}
		const pr = fi.prUrl ? prByUrl.get(prUrlKey(fi.prUrl)) ?? null : null
		const reachedMerged = fi.outcome === 'shipped' || pr?.state === 'merged'
		const canceled = fi.state !== 'open' && !reachedMerged
		const startedAt = fi.firstRunAt ?? pr?.createdAt ?? null
		const reviewAt = fi.firstReviewRunAt ?? (pr ? prReviewEnteredAt(pr) : null)
		const mergedAt = reachedMerged ? (pr?.mergedAt ?? fi.closedAt ?? fi.updatedAt) : null
		const reachedReview = reachedMerged || reviewAt !== null || (pr ? prReachedReview(pr) : false)
		const reachedStarted = reachedReview || startedAt !== null
		funnelItems.push({
			id: `factory:${fi.id}`,
			assignedAt: fi.createdAt,
			startedAt,
			reviewAt,
			mergedAt,
			canceled,
			reachedStarted,
			reachedReview,
			reachedMerged,
			typeMeta: classifyIssueType({ factoryKind: fi.kind, titles: [fi.title, pr?.title] }),
			assignedToMe: true,
			workedOn: reachedStarted,
			isSelfIdea: false
		})
	}

	// Fallback when neither Linear nor Factory build issues exist in scope: group authored PR stacks as issues.
	if (funnelItems.length === 0 && prsCreatedInWin.length > 0) {
		issuesFunnelSource = 'github'
		const byGroup = new Map<string, DashboardPr[]>()
		for (const p of prsCreatedInWin) {
			const k = p.linearIds[0] ? `linear:${p.linearIds[0].toUpperCase()}` : stackRootKey(p)
			const list = byGroup.get(k) ?? []
			list.push(p)
			byGroup.set(k, list)
		}
		for (const [k, group] of byGroup) {
			const createdAt = Math.min(...group.map((p) => p.createdAt))
			const revTimes = group.map(prReviewEnteredAt).filter((t): t is number => t !== null)
			const reviewAt = revTimes.length ? Math.min(...revTimes) : null
			const nonClosed = group.filter((p) => p.state !== 'closed')
			const allMerged = nonClosed.length > 0 && nonClosed.every((p) => p.state === 'merged')
			const allClosed = nonClosed.length === 0
			const mergedAt = allMerged ? Math.max(...nonClosed.map((p) => p.mergedAt ?? p.updatedAt)) : null
			funnelItems.push({
				id: k,
				assignedAt: createdAt,
				startedAt: createdAt,
				reviewAt,
				mergedAt,
				canceled: allClosed,
				reachedStarted: true,
				reachedReview: allMerged || reviewAt !== null || group.some(prReachedReview),
				reachedMerged: allMerged,
				typeMeta: classifyIssueType({ titles: group.map((p) => p.title) }),
				assignedToMe: true,
				workedOn: true,
				isSelfIdea: false
			})
		}
		// Previous window GitHub fallback completed count.
		const prevGroups = new Set<string>()
		for (const p of prsMergedPrev) {
			prevGroups.add(p.linearIds[0] ? `linear:${p.linearIds[0].toUpperCase()}` : `pr:${p.repo}#${p.number}`)
		}
		issuesCompletedPrev = prevGroups.size
	}

	const activeFunnelItems = funnelItems.filter((f) => !f.canceled)
	const canceledFunnelCount = funnelItems.length - activeFunnelItems.length
	const fAssigned = activeFunnelItems.length

	// Dwell times for each step: completed transitions first; if none completed yet for a step, use ongoing dwell times.
	const calcStepTime = (
		transitionSamples: number[],
		ongoingSamples: number[]
	): { ms: number | null; samples: number; ongoing: boolean } => {
		if (transitionSamples.length > 0) {
			return { ms: median(transitionSamples), samples: transitionSamples.length, ongoing: false }
		}
		if (ongoingSamples.length > 0) {
			return { ms: median(ongoingSamples), samples: ongoingSamples.length, ongoing: true }
		}
		return { ms: null, samples: 0, ongoing: false }
	}

	// Assigned (or started) to merged, for issues merged so far.
	const tCycleCompleted: number[] = []
	for (const f of activeFunnelItems) {
		if (f.reachedMerged && f.mergedAt !== null) {
			const base = f.startedAt ?? f.assignedAt
			if (f.mergedAt >= base) tCycleCompleted.push(f.mergedAt - base)
		}
	}
	const endToEndMedianMs = median(tCycleCompleted)

	const issuesCompletedInWin = activeFunnelItems.filter(
		(f) => f.reachedMerged && f.mergedAt !== null && f.mergedAt >= startAt && f.mergedAt <= now
	).length
	const issuesOpenInFlow = activeFunnelItems.filter((f) => !f.reachedMerged).length

	// ---- 4. Ideas Funnel (Local thread -> Refinement -> Review PR -> Merged) ----
	type IdeaRecord = {
		key: string
		origin: 'local-thread' | 'draft-pr-stack' | 'linear-idea'
		createdAt: number
		refinementAt: number | null
		reviewAt: number | null
		mergedAt: number | null
		reachedRefinement: boolean
		reachedReview: boolean
		reachedMerged: boolean
		dropped: boolean
	}

	const ideasByKey = new Map<string, IdeaRecord>()
	const ideaClaimedPrs = new Set<string>()
	const ideaClaimedLinear = new Set<string>()

	// Build a helper to test if a Linear issue was created by someone else (not an idea originated by the selected developer(s)).
	const isExternalLinearTicket = (id: string): boolean => {
		const li = linearById.get(id.toUpperCase())
		if (li) return !isCreatedByFilter(li)
		// When Linear isn't connected or issue wasn't fetched as created-by-me, a Linear ID on a thread implies a tracked ticket unless createdByMe.
		return input.snapshot.linear.connected
	}

	const countIdeasInRange = (rangeStart: number, rangeEnd: number, collectRecords: boolean, endExclusive = false) => {
		const localMap = collectRecords ? ideasByKey : new Map<string, IdeaRecord>()
		const claimedPrs = collectRecords ? ideaClaimedPrs : new Set<string>()
		const claimedLinear = collectRecords ? ideaClaimedLinear : new Set<string>()

		const mergeIntoIdea = (key: string, rec: IdeaRecord) => {
			const prev = localMap.get(key)
			if (!prev) {
				localMap.set(key, rec)
				return
			}
			prev.createdAt = Math.min(prev.createdAt, rec.createdAt)
			if (rec.refinementAt !== null) prev.refinementAt = prev.refinementAt === null ? rec.refinementAt : Math.min(prev.refinementAt, rec.refinementAt)
			if (rec.reviewAt !== null) prev.reviewAt = prev.reviewAt === null ? rec.reviewAt : Math.min(prev.reviewAt, rec.reviewAt)
			if (rec.mergedAt !== null) prev.mergedAt = prev.mergedAt === null ? rec.mergedAt : Math.min(prev.mergedAt, rec.mergedAt)
			prev.reachedRefinement ||= rec.reachedRefinement
			prev.reachedReview ||= rec.reachedReview
			prev.reachedMerged ||= rec.reachedMerged
			prev.dropped = prev.dropped && rec.dropped
		}

		// Helper to match a settled T3 thread (whose `pullRequests` array may be empty once PRs close/merge,
		// while `pullRequestCount > 0`) to its real GitHub PR in the same repo by time proximity and title overlap.
		const titleWords = (s: string) =>
			new Set(
				s
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, ' ')
					.split(' ')
					.filter((w) => w.length >= 4)
			)
		const prsByRepo = new Map<string, { pr: DashboardPr; key: string; words: Set<string> }[]>()
		for (const p of scopedPrs) {
			const bucket = prsByRepo.get(p.repo)
			const item = { pr: p, key: `${p.repo}#${p.number}`, words: titleWords(p.title) }
			if (bucket) bucket.push(item)
			else prsByRepo.set(p.repo, [item])
		}
		const matchPrByHeuristic = (th: DashboardT3Thread): DashboardPr | null => {
			if (!th.repo || th.pullRequestCount <= 0) return null
			const candidates = prsByRepo.get(th.repo.toLowerCase())
			if (!candidates?.length) return null
			const tWords = titleWords(th.title)
			const winStart = th.createdAt - 5 * 60_000
			const winEnd = Math.max(th.settledAt ?? 0, th.updatedAt) + 30 * 60_000
			let best: { pr: DashboardPr; score: number } | null = null
			for (const entry of candidates) {
				const p = entry.pr
				if (claimedPrs.has(entry.key)) continue
				if (p.createdAt < winStart || p.createdAt > winEnd) continue
				let overlap = 0
				for (const w of tWords) if (entry.words.has(w)) overlap++
				// Prefer title overlap, else closest creation time after thread creation.
				const timeDelta = Math.abs(p.createdAt - th.createdAt)
				const score = overlap * 1000 - timeDelta / 60_000
				if (!best || score > best.score) best = { pr: p, score }
			}
			return best?.pr ?? null
		}

		const inRange = (ts: number) => (ts >= rangeStart && (endExclusive ? ts < rangeEnd : ts <= rangeEnd))

		// 4a. User-created T3 Code local threads (excluding Factory review threads & external assigned Linear tickets).
		for (const th of scopedThreads) {
			if (!inRange(th.createdAt)) continue
			if (factoryReviewThreadIds.has(th.threadId)) continue
			if (th.createdBy === 'agent' || th.creationSource === 'mcp') continue

			const matchedPrs: DashboardPr[] = []
			for (const tpr of th.pullRequests) {
				const hit = prByUrl.get(prUrlKey(tpr.url))
				if (hit) matchedPrs.push(hit)
			}
			if (th.repo && th.branch) {
				const hit = prByRepoHead.get(`${th.repo.toLowerCase()}:${th.branch}`)
				if (hit && !matchedPrs.some((x) => x.url === hit.url)) matchedPrs.push(hit)
			}
			if (matchedPrs.length === 0 && th.pullRequestCount > 0) {
				const hit = matchPrByHeuristic(th)
				if (hit) matchedPrs.push(hit)
			}

			const linearIds = [
				...extractLinearIds(`${th.title} ${th.branch ?? ''}`, allTeamKeys),
				...matchedPrs.flatMap((p) => p.linearIds)
			]
			const primaryLinId = linearIds[0]?.toUpperCase() ?? null
			if (primaryLinId && isExternalLinearTicket(primaryLinId)) continue

			const lin = primaryLinId ? (linearById.get(primaryLinId) ?? null) : null
			for (const p of matchedPrs) claimedPrs.add(`${p.repo}#${p.number}`)
			if (lin) claimedLinear.add(lin.identifier.toUpperCase())

			const hasAnyPr = matchedPrs.length > 0 || th.pullRequestCount > 0 || th.pullRequests.length > 0
			const prMerged = matchedPrs.some((p) => p.state === 'merged') || th.pullRequests.some((p) => p.state === 'merged')
			const prReviewed = prMerged || matchedPrs.some(prReachedReview)
			const linMerged = !!lin && (lin.stateType === 'completed' || isMergedStateName(lin.stateName))
			const linReviewed = linMerged || (!!lin && isReviewStateName(lin.stateName))
			const linRefined = !!lin && (linReviewed || isRefineOrBacklogState(lin.stateName, lin.stateType) || lin.stateType === 'started')

			const reachedMerged = prMerged || linMerged
			const reachedReview = reachedMerged || prReviewed || linReviewed
			const reachedRefinement = reachedReview || hasAnyPr || linRefined

			const linReviewAt = lin?.history.find((h) => h.toStateName && isReviewStateName(h.toStateName))?.at ?? null
			const linMergedAt =
				lin?.history.find((h) => h.toStateName && isMergedStateName(h.toStateName))?.at ?? lin?.completedAt ?? null
			const refCandidates = [...matchedPrs.map((p) => p.createdAt), lin?.createdAt].filter((t): t is number => typeof t === 'number' && t > 0)
			const revCandidates = [...matchedPrs.map(prReviewEnteredAt), linReviewAt].filter((t): t is number => typeof t === 'number' && t > 0)
			const mrgCandidates = [...matchedPrs.map((p) => p.mergedAt), linMergedAt].filter((t): t is number => typeof t === 'number' && t > 0)

			const allPrsClosedUnmerged = matchedPrs.length > 0 && matchedPrs.every((p) => p.state === 'closed')
			const settledWithoutPr = th.settled && !reachedRefinement
			const key = lin
				? `idea:linear:${lin.identifier}`
				: matchedPrs[0]
					? `idea:${stackRootKey(matchedPrs[0])}`
					: `idea:thread:${th.environmentId}:${th.threadId}`

			mergeIntoIdea(key, {
				key,
				origin: 'local-thread',
				createdAt: th.createdAt,
				refinementAt: refCandidates.length ? Math.min(...refCandidates) : null,
				reviewAt: revCandidates.length ? Math.min(...revCandidates) : null,
				mergedAt: mrgCandidates.length ? Math.min(...mrgCandidates) : null,
				reachedRefinement,
				reachedReview,
				reachedMerged,
				dropped: !reachedMerged && (settledWithoutPr || allPrsClosedUnmerged || lin?.stateType === 'canceled')
			})
		}

		// 4b. Unclaimed PR stacks authored by viewer that have no external Linear ticket (e.g. draft explorations or stacks from offline machines).
		const unclaimedByStack = new Map<string, DashboardPr[]>()
		for (const p of scopedPrs) {
			if (!inRange(p.createdAt)) continue
			if (claimedPrs.has(`${p.repo}#${p.number}`)) continue
			const lin = linearByPrUrl.get(prUrlKey(p.url)) ?? (p.linearIds[0] ? linearById.get(p.linearIds[0].toUpperCase()) : undefined)
			if (lin && !isCreatedByFilter(lin)) continue
			if (!lin && p.linearIds.length > 0 && input.snapshot.linear.connected) continue
			// In non-Linear repos, only PRs that started as draft (or have no Factory issue) without a thread count as standalone ideas when no T3 threads are present,
			// OR any no-Linear PR stack in Linear-connected workspaces (like PostHog / perf stacks).
			const isIdeaPr = input.snapshot.linear.connected ? true : p.isDraft || p.readyForReviewAt !== null
			if (!isIdeaPr) continue
			const key = lin ? `idea:linear:${lin.identifier}` : `idea:${stackRootKey(p)}`
			const list = unclaimedByStack.get(key) ?? []
			list.push(p)
			unclaimedByStack.set(key, list)
		}
		for (const [key, group] of unclaimedByStack) {
			const createdAt = Math.min(...group.map((p) => p.createdAt))
			const reachedMerged = group.some((p) => p.state === 'merged')
			const reachedReview = reachedMerged || group.some(prReachedReview)
			const revTimes = group.map(prReviewEnteredAt).filter((t): t is number => t !== null)
			const mrgTimes = group.map((p) => p.mergedAt).filter((t): t is number => t !== null)
			const allClosed = group.every((p) => p.state === 'closed')
			mergeIntoIdea(key, {
				key,
				origin: 'draft-pr-stack',
				createdAt,
				refinementAt: createdAt,
				reviewAt: revTimes.length ? Math.min(...revTimes) : null,
				mergedAt: mrgTimes.length ? Math.min(...mrgTimes) : null,
				reachedRefinement: true,
				reachedReview,
				reachedMerged,
				dropped: allClosed
			})
		}

		// 4c. Self-created Linear issues (e.g. Refine tickets) not already matched above.
		for (const li of scopedLinearIssues) {
			if (!isCreatedByFilter(li)) continue
			if (!inRange(li.createdAt)) continue
			if (claimedLinear.has(li.identifier.toUpperCase())) continue
			const linkedById = prsByLinearId.get(li.identifier.toUpperCase()) ?? []
			const linkedMap = new Map(linkedById.map((p) => [prUrlKey(p.url), p]))
			for (const u of li.linkedPrUrls) {
				const hit = prByUrl.get(prUrlKey(u))
				if (hit) linkedMap.set(prUrlKey(hit.url), hit)
			}
			const linkedPrs = [...linkedMap.values()]
			const linReviewAt = li.history.find((h) => h.toStateName && isReviewStateName(h.toStateName))?.at ?? null
			const reachedMerged = li.stateType === 'completed' || isMergedStateName(li.stateName) || linkedPrs.some((p) => p.state === 'merged')
			const reachedReview = reachedMerged || isReviewStateName(li.stateName) || linReviewAt !== null || linkedPrs.some(prReachedReview)
			const reachedRefinement = reachedReview || isRefineOrBacklogState(li.stateName, li.stateType) || li.stateType === 'started' || linkedPrs.length > 0
			const revTimes = [...linkedPrs.map(prReviewEnteredAt), linReviewAt].filter((t): t is number => typeof t === 'number' && t > 0)
			const mrgTimes = [li.completedAt, ...linkedPrs.map((p) => p.mergedAt)].filter((t): t is number => typeof t === 'number' && t > 0)
			mergeIntoIdea(`idea:linear:${li.identifier}`, {
				key: `idea:linear:${li.identifier}`,
				origin: 'linear-idea',
				createdAt: li.createdAt,
				refinementAt: li.createdAt,
				reviewAt: revTimes.length ? Math.min(...revTimes) : null,
				mergedAt: mrgTimes.length ? Math.min(...mrgTimes) : null,
				reachedRefinement,
				reachedReview,
				reachedMerged,
				dropped: li.stateType === 'canceled'
			})
		}

		return localMap
	}

	const ideasMap = countIdeasInRange(startAt, now, true, false)
	const prevIdeasCount =
		hasPrevCoverage &&
		!input.snapshot.github.authoredTruncated &&
		!input.snapshot.linear.truncated &&
		!input.snapshot.t3.truncated
			? countIdeasInRange(prevStartAt, startAt, false, true).size
			: null
	const ideaList = [...ideasMap.values()]
	const ideaCreated = ideaList.length
	const ideaRefinement = ideaList.filter((x) => x.reachedRefinement).length
	const ideaReview = ideaList.filter((x) => x.reachedReview).length
	const ideaMerged = ideaList.filter((x) => x.reachedMerged).length
	const ideaDropped = ideaList.filter((x) => x.dropped).length

	const ideaLocalToRef: number[] = []
	const ideaRefToRev: number[] = []
	const ideaRevToMrg: number[] = []
	for (const x of ideaList) {
		if (x.origin === 'local-thread' && x.reachedRefinement && x.refinementAt !== null && x.refinementAt >= x.createdAt) {
			ideaLocalToRef.push(x.refinementAt - x.createdAt)
		}
		if (x.reachedReview && x.refinementAt !== null && x.reviewAt !== null && x.reviewAt >= x.refinementAt) {
			ideaRefToRev.push(x.reviewAt - x.refinementAt)
		}
		if (x.reachedMerged && x.reviewAt !== null && x.mergedAt !== null && x.mergedAt >= x.reviewAt) {
			ideaRevToMrg.push(x.mergedAt - x.reviewAt)
		}
	}
	const ideaStep1 = median(ideaLocalToRef)
	const ideaStep2 = median(ideaRefToRev)
	const ideaStep3 = median(ideaRevToMrg)

	// ---- 4b. Sankey Flow Graphs (exact per-item conservation for Issues+Ideas, PRs, and Ideas) ----
	const buildSankey = (
		total: number,
		nodeDefs: Omit<DashboardSankeyNode, 'pct'>[],
		linkMap: Map<string, number>
	): DashboardSankeyGraph => {
		if (total <= 0) return { total: 0, nodes: [], links: [] }
		const nodes: DashboardSankeyNode[] = nodeDefs
			.filter((n) => n.value > 0)
			.map((n) => ({ ...n, pct: Math.round((n.value / total) * 100) }))
		const activeIds = new Set(nodes.map((n) => n.id))
		const links: DashboardSankeyLink[] = []
		for (const [key, value] of linkMap) {
			if (value <= 0) continue
			const [source, target] = key.split('->')
			if (source && target && activeIds.has(source) && activeIds.has(target)) {
				links.push({ source, target, value })
			}
		}
		return { total, nodes, links }
	}
	const bumpLink = (map: Map<string, number>, from: string, to: string, n = 1) => {
		if (n <= 0) return
		const k = `${from}->${to}`
		map.set(k, (map.get(k) ?? 0) + n)
	}
	/**
	 * Walks each item from its entry node through the stages it reached, in order, and ends it in merged (only after
	 * the last stage), closed or open. Counts every node and link, so the graph conserves items.
	 */
	const walkFlow = (items: { entry: string; reached: boolean[]; merged: boolean; closed: boolean }[], stages: string[]) => {
		const counts = new Map<string, number>()
		const links = new Map<string, number>()
		const visit = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1)
		for (const item of items) {
			let at = item.entry
			visit(at)
			const depth = stages.findIndex((_, i) => !item.reached[i])
			for (const stage of stages.slice(0, depth === -1 ? stages.length : depth)) {
				bumpLink(links, at, stage)
				visit((at = stage))
			}
			const end = depth === -1 && item.merged ? 'merged' : item.closed ? 'closed' : 'open'
			bumpLink(links, at, end)
			visit(end)
		}
		return { count: (id: string) => counts.get(id) ?? 0, links }
	}

	// Unified Issues + Ideas Sankey: Column 0 splits into Assigned (external/assigned issues) and Ideas (self-started).
	const funnelItemByUpperId = new Map<string, FunnelItem>()
	for (const f of funnelItems) funnelItemByUpperId.set(f.id.toUpperCase(), f)
	type UnifiedWorkFlow = {
		origin: 'assigned' | 'ideas'
		entryAt: number
		startedAt: number | null
		reviewAt: number | null
		mergedAt: number | null
		trackEntryDwell: boolean
		reachedStarted: boolean
		reachedReview: boolean
		reachedMerged: boolean
		closed: boolean
	}
	const unifiedFlows: UnifiedWorkFlow[] = []
	const matchedIdeaKeys = new Set<string>()
	for (const rec of ideaList) {
		const baseKey = rec.key.replace(/^idea:/, '').toUpperCase()
		if (funnelItemByUpperId.has(baseKey)) matchedIdeaKeys.add(baseKey)
	}
	for (const f of funnelItems) {
		const isIdeaOrigin = f.isSelfIdea || matchedIdeaKeys.has(f.id.toUpperCase())
		unifiedFlows.push({
			origin: isIdeaOrigin ? 'ideas' : 'assigned',
			entryAt: f.assignedAt,
			startedAt: f.startedAt,
			reviewAt: f.reviewAt,
			mergedAt: f.mergedAt,
			trackEntryDwell: true,
			reachedStarted: f.reachedStarted,
			reachedReview: f.reachedReview,
			reachedMerged: f.reachedMerged,
			closed: f.canceled && !f.reachedMerged
		})
	}
	for (const rec of ideaList) {
		const baseKey = rec.key.replace(/^idea:/, '').toUpperCase()
		if (funnelItemByUpperId.has(baseKey)) continue
		unifiedFlows.push({
			origin: 'ideas',
			entryAt: rec.createdAt,
			startedAt: rec.refinementAt,
			reviewAt: rec.reviewAt,
			mergedAt: rec.mergedAt,
			trackEntryDwell: rec.origin === 'local-thread',
			reachedStarted: rec.reachedRefinement,
			reachedReview: rec.reachedReview,
			reachedMerged: rec.reachedMerged,
			closed: rec.dropped && !rec.reachedMerged
		})
	}

	const buildWorkFlowCohort = (
		items: UnifiedWorkFlow[],
		mode: 'all' | 'assigned' | 'ideas',
		overrides?: { assignedWait?: { ms: number | null; ongoing: boolean }; ideasWait?: { ms: number | null; ongoing: boolean } }
	): WorkFlowCohortStats => {
		const flow = walkFlow(
			items.map((w) => ({ entry: w.origin, reached: [w.reachedStarted, w.reachedReview], merged: w.reachedMerged, closed: w.closed })),
			['started', 'review']
		)
		const entryTrans: number[] = []
		const entryOngoing: number[] = []
		const workTrans: number[] = []
		const workOngoing: number[] = []
		const revTrans: number[] = []
		const revOngoing: number[] = []
		const cycleSamples: number[] = []

		// Dwell times: a step's completed transitions, or how long the items still in it have waited.
		for (const w of items) {
			if (!w.reachedStarted) {
				if (!w.closed && w.trackEntryDwell && now >= w.entryAt) entryOngoing.push(now - w.entryAt)
			} else {
				if (w.trackEntryDwell && w.startedAt !== null && w.startedAt >= w.entryAt) {
					entryTrans.push(w.startedAt - w.entryAt)
				}
				if (!w.reachedReview) {
					if (!w.closed && w.startedAt !== null && now >= w.startedAt) workOngoing.push(now - w.startedAt)
				} else {
					if (w.startedAt !== null && w.reviewAt !== null && w.reviewAt >= w.startedAt) {
						workTrans.push(w.reviewAt - w.startedAt)
					}
					if (w.reachedMerged) {
						if (w.reviewAt !== null && w.mergedAt !== null && w.mergedAt >= w.reviewAt) {
							revTrans.push(w.mergedAt - w.reviewAt)
						}
						const base = w.startedAt ?? w.entryAt
						if (w.mergedAt !== null && w.mergedAt >= base) cycleSamples.push(w.mergedAt - base)
					} else if (!w.closed && w.reviewAt !== null && now >= w.reviewAt) {
						revOngoing.push(now - w.reviewAt)
					}
				}
			}
		}

		const entryStep = calcStepTime(entryTrans, entryOngoing)
		const workStep = calcStepTime(workTrans, workOngoing)
		const revStep = calcStepTime(revTrans, revOngoing)
		const cycleMs = median(cycleSamples)
		const sumMs = (entryStep.ms ?? 0) + (workStep.ms ?? 0) + (revStep.ms ?? 0)
		const share = (ms: number | null) => (ms !== null && sumMs > 0 ? Math.round((ms / sumMs) * 100) : 0)

		const assignedWait = overrides?.assignedWait ?? entryStep
		const ideasWait = overrides?.ideasWait ?? entryStep

		const sankey = buildSankey(
			items.length,
			[
				{ id: 'assigned', label: 'Assigned', column: 0, value: flow.count('assigned'), tone: 'assigned', timeMs: assignedWait.ms, timeLabel: 'wait', timeIncludesOngoing: assignedWait.ongoing },
				{ id: 'ideas', label: 'Ideas', column: 0, value: flow.count('ideas'), tone: 'ideas', timeMs: ideasWait.ms, timeLabel: 'to start', timeIncludesOngoing: ideasWait.ongoing },
				{ id: 'started', label: 'Started work', column: 1, value: flow.count('started'), tone: 'work', timeMs: workStep.ms, timeLabel: 'active', timeIncludesOngoing: workStep.ongoing },
				{ id: 'review', label: 'In review', column: 2, value: flow.count('review'), tone: 'review', timeMs: revStep.ms, timeLabel: 'in review', timeIncludesOngoing: revStep.ongoing },
				{ id: 'open', label: 'Open', column: 3, value: flow.count('open'), tone: 'open' },
				{ id: 'merged', label: 'Completed', column: 3, value: flow.count('merged'), tone: 'merged', timeMs: cycleMs, timeLabel: 'cycle' },
				{ id: 'closed', label: 'Closed', column: 3, value: flow.count('closed'), tone: 'closed' }
			],
			flow.links
		)

		const stepTimes: WorkFlowStepTime[] = [
			{
				key: 'entry',
				label: mode === 'ideas' ? 'Ideas' : mode === 'assigned' ? 'Assigned' : 'Wait to start',
				tone: mode === 'ideas' ? 'ideas' : 'assigned',
				timeMs: entryStep.ms,
				timeSharePct: share(entryStep.ms),
				timeIncludesOngoing: entryStep.ongoing
			},
			{
				key: 'started',
				label: 'Started work',
				tone: 'work',
				timeMs: workStep.ms,
				timeSharePct: share(workStep.ms),
				timeIncludesOngoing: workStep.ongoing
			},
			{
				key: 'review',
				label: 'In review',
				tone: 'review',
				timeMs: revStep.ms,
				timeSharePct: share(revStep.ms),
				timeIncludesOngoing: revStep.ongoing
			}
		]

		return {
			total: items.length,
			assignedCount: flow.count('assigned'),
			ideasCount: flow.count('ideas'),
			endToEndMedianMs: cycleMs,
			sankey,
			stepTimes
		}
	}

	const assignedCohort = buildWorkFlowCohort(
		unifiedFlows.filter((w) => w.origin === 'assigned'),
		'assigned'
	)
	const ideasCohort = buildWorkFlowCohort(
		unifiedFlows.filter((w) => w.origin === 'ideas'),
		'ideas'
	)
	const allCohort = buildWorkFlowCohort(unifiedFlows, 'all', {
		assignedWait: { ms: assignedCohort.stepTimes[0]!.timeMs, ongoing: assignedCohort.stepTimes[0]!.timeIncludesOngoing },
		ideasWait: { ms: ideasCohort.stepTimes[0]!.timeMs, ongoing: ideasCohort.stepTimes[0]!.timeIncludesOngoing }
	})
	const issuesSankey = allCohort.sankey

	// PR Funnel Sankey: PRs created -> Reached review -> Open / Merged / Closed unmerged.
	const prDraftMedian = median(draftToReviewDurations)
	const prReviewMedian = median(reviewToMergeDurations)
	let prLinks = new Map<string, number>()
	const prSankeyCounts = { created: 0, review: 0, open: 0, merged: 0, closed: 0 }
	if (!useExactPrCounts) {
		const flow = walkFlow(
			prsCreatedInWin.map((p) => ({ entry: 'created', reached: [prReachedReview(p)], merged: p.state === 'merged', closed: p.state === 'closed' })),
			['review']
		)
		for (const id of ['created', 'review', 'open', 'merged', 'closed'] as const) prSankeyCounts[id] = flow.count(id)
		prLinks = flow.links
	} else {
		// The searches were cut short: lay the exact counts out as a flow.
		const openTotal = Math.max(0, prCreatedCount - prMergedCohort - prClosedCohort)
		const notReviewed = Math.max(0, prCreatedCount - prReachedReviewCohort)
		const createdToOpen = Math.min(notReviewed, openTotal)
		const createdToClosed = Math.max(0, notReviewed - createdToOpen)
		const reviewToMerged = Math.min(prReachedReviewCohort, prMergedCohort)
		const reviewToClosed = Math.min(Math.max(0, prReachedReviewCohort - reviewToMerged), Math.max(0, prClosedCohort - createdToClosed))
		const reviewToOpen = Math.max(0, prReachedReviewCohort - reviewToMerged - reviewToClosed)
		prSankeyCounts.created = prCreatedCount
		prSankeyCounts.review = prReachedReviewCohort
		prSankeyCounts.open = createdToOpen + reviewToOpen
		prSankeyCounts.merged = reviewToMerged
		prSankeyCounts.closed = createdToClosed + reviewToClosed
		bumpLink(prLinks, 'created', 'open', createdToOpen)
		bumpLink(prLinks, 'created', 'review', prReachedReviewCohort)
		bumpLink(prLinks, 'created', 'closed', createdToClosed)
		bumpLink(prLinks, 'review', 'open', reviewToOpen)
		bumpLink(prLinks, 'review', 'merged', reviewToMerged)
		bumpLink(prLinks, 'review', 'closed', reviewToClosed)
	}
	const prSankey = buildSankey(
		prSankeyCounts.created,
		[
			{ id: 'created', label: 'PRs created', column: 0, value: prSankeyCounts.created, tone: 'work' },
			{ id: 'review', label: 'Reached review', column: 1, value: prSankeyCounts.review, tone: 'review', timeMs: prDraftMedian, timeLabel: 'draft' },
			{ id: 'open', label: 'Open', column: 2, value: prSankeyCounts.open, tone: 'open' },
			{ id: 'merged', label: 'Merged', column: 2, value: prSankeyCounts.merged, tone: 'merged', timeMs: prReviewMedian, timeLabel: 'review' },
			{ id: 'closed', label: 'Closed', column: 2, value: prSankeyCounts.closed, tone: 'closed' }
		],
		prLinks
	)

	// Ideas Funnel Sankey: Local thread -> Refinement -> Review PR -> Active / Merged / Settled.
	const ideaFlow = walkFlow(
		ideaList.map((x) => ({ entry: 'local_thread', reached: [x.reachedRefinement, x.reachedReview], merged: x.reachedMerged, closed: x.dropped })),
		['refinement', 'review_pr']
	)
	const ideasSankey = buildSankey(
		ideaList.length,
		[
			{ id: 'local_thread', label: 'Local thread', column: 0, value: ideaFlow.count('local_thread'), tone: 'ideas', timeMs: ideaStep1, timeLabel: 'to refine' },
			{ id: 'refinement', label: 'Refinement', column: 1, value: ideaFlow.count('refinement'), tone: 'work', timeMs: ideaStep2, timeLabel: 'to review' },
			{ id: 'review_pr', label: 'Review PR', column: 2, value: ideaFlow.count('review_pr'), tone: 'review', timeMs: ideaStep3, timeLabel: 'to merge' },
			{ id: 'open', label: 'Active', column: 3, value: ideaFlow.count('open'), tone: 'open' },
			{ id: 'merged', label: 'Merged', column: 3, value: ideaFlow.count('merged'), tone: 'merged' },
			{ id: 'closed', label: 'Settled', column: 3, value: ideaFlow.count('closed'), tone: 'closed' }
		],
		ideaFlow.links
	)

	// ---- 5. Issue Types Pie Chart (Assigned vs Worked On) ----
	const assignedTypes = new Map<string, { meta: TypeMeta; count: number }>()
	const workedOnTypes = new Map<string, { meta: TypeMeta; count: number }>()

	for (const f of activeFunnelItems) {
		if (f.assignedToMe) addTypeCount(assignedTypes, f.typeMeta)
		if (f.workedOn) addTypeCount(workedOnTypes, f.typeMeta)
	}
	// Also include standalone worked-on PR stacks in the window that weren't in funnelItems (e.g. idea stacks like PostHog / perf).
	const accountedLinearOrPr = new Set(activeFunnelItems.map((f) => f.id))
	const extraWorkGroups = new Map<string, DashboardPr[]>()
	for (const p of prsCreatedInWin) {
		const lin = linearByPrUrl.get(prUrlKey(p.url))
		const key = lin ? `linear:${lin.identifier}` : p.linearIds[0] ? `linear:${p.linearIds[0].toUpperCase()}` : stackRootKey(p)
		if (accountedLinearOrPr.has(key)) continue
		const list = extraWorkGroups.get(key) ?? []
		list.push(p)
		extraWorkGroups.set(key, list)
	}
	for (const group of extraWorkGroups.values()) {
		addTypeCount(workedOnTypes, classifyIssueType({ titles: group.map((p) => p.title) }))
	}

	// ---- 6. Velocity Series (daily for <=30d, weekly for 90d) ----
	const granularity: 'day' | 'week' = days > 30 ? 'week' : 'day'
	const bucketMs = granularity === 'week' ? 7 * DAY_MS : DAY_MS
	const numBuckets = granularity === 'week' ? Math.ceil(days / 7) : days
	const endDayUtc = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) + DAY_MS
	const seriesStart = endDayUtc - numBuckets * bucketMs

	const velocityPoints: VelocityPoint[] = Array.from({ length: numBuckets }, (_, idx) => {
		const bStart = seriesStart + idx * bucketMs
		const bEnd = bStart + bucketMs
		return {
			startAt: bStart,
			endAt: bEnd,
			label: shortDayLabel(bStart),
			prsCreated: 0,
			prsMerged: 0,
			reviewsDone: 0,
			additions: 0,
			deletions: 0
		}
	})
	const bucketIdx = (ts: number) => {
		if (ts < startAt || ts >= endDayUtc) return -1
		if (ts < seriesStart) return 0
		return Math.min(numBuckets - 1, Math.floor((ts - seriesStart) / bucketMs))
	}
	for (const p of prsCreatedInWin) {
		const i = bucketIdx(p.createdAt)
		if (i >= 0) velocityPoints[i]!.prsCreated++
	}
	for (const p of prsMergedInWin) {
		const i = bucketIdx(p.mergedAt ?? p.updatedAt)
		if (i >= 0) {
			velocityPoints[i]!.prsMerged++
			velocityPoints[i]!.additions += p.additions
			velocityPoints[i]!.deletions += p.deletions
		}
	}
	for (const r of reviewsInWin) {
		const i = bucketIdx(r.firstReviewAt)
		if (i >= 0) velocityPoints[i]!.reviewsDone++
	}

	let peakMerged = 0
	let peakLabel: string | null = null
	for (const pt of velocityPoints) {
		if (pt.prsMerged > peakMerged) {
			peakMerged = pt.prsMerged
			peakLabel = pt.label
		}
	}

	// ---- 7. PR Size Distribution ----
	const sizePool = prsCreatedInWin.length ? prsCreatedInWin : prsMergedInWin
	const prLineTotals = sizePool.map((p) => p.additions + p.deletions).filter((n) => n >= 0)
	const sizeDefs = [
		{ key: 'xs' as const, label: 'XS', range: '< 50', min: 0, max: 50 },
		{ key: 's' as const, label: 'S', range: '50-200', min: 50, max: 200 },
		{ key: 'm' as const, label: 'M', range: '200-500', min: 200, max: 500 },
		{ key: 'l' as const, label: 'L', range: '500-1k', min: 500, max: 1000 },
		{ key: 'xl' as const, label: 'XL', range: '1k+', min: 1000, max: Infinity }
	]
	const sizeBuckets = sizeDefs.map((b) => {
		const n = prLineTotals.filter((x) => x >= b.min && x < b.max).length
		return { key: b.key, label: b.label, range: b.range, count: n, pct: pct(n, prLineTotals.length) ?? 0 }
	})
	const smallCount = prLineTotals.filter((x) => x <= 400).length

	// ---- 8. Factory Pipeline Summary ----
	const factoryClosedInWin = scopedFactoryBuild.filter(
		(fi) => fi.state !== 'open' && (fi.closedAt ?? fi.updatedAt) >= startAt && (fi.closedAt ?? fi.updatedAt) <= now
	)
	const factoryShipped = factoryClosedInWin.filter((fi) => fi.outcome === 'shipped')
	const factoryOpenCount = scopedFactoryBuild.filter((fi) => fi.state === 'open').length
	const factoryAvgRounds = factoryShipped.length
		? Number((factoryShipped.reduce((s, fi) => s + fi.reviewRounds, 0) / factoryShipped.length).toFixed(1))
		: null

	// ---- 9. Per-Repo Breakdown (useful when viewing All repos or multi-repo workspace) ----
	const byRepo = new Map<string, { repo: string; prsCreated: number; prsMerged: number; reviewsDone: number }>()
	const ensureRepo = (repo: string) => {
		let row = byRepo.get(repo)
		if (!row) {
			row = { repo, prsCreated: 0, prsMerged: 0, reviewsDone: 0 }
			byRepo.set(repo, row)
		}
		return row
	}
	for (const p of prsCreatedInWin) ensureRepo(p.repo).prsCreated++
	for (const p of prsMergedInWin) ensureRepo(p.repo).prsMerged++
	for (const r of reviewsInWin) ensureRepo(r.pr.repo).reviewsDone++
	const repoBreakdown = [...byRepo.values()]
		.sort((a, b) => b.prsMerged + b.prsCreated + b.reviewsDone - (a.prsMerged + a.prsCreated + a.reviewsDone))
		.slice(0, 6)

	// ---- 9b. Review Feedback Received on Authored PRs ----
	const prFeedbackTimestamp = (p: DashboardPr): number | null => {
		const revs = p.humanReviews ?? []
		const comms = p.reviewComments ?? []
		if (revs.length === 0 && comms.length === 0) return null
		let latest = 0
		for (const r of revs) if (r.at > latest) latest = r.at
		for (const c of comms) if (c.at > latest) latest = c.at
		return latest > 0 ? latest : (p.firstHumanReviewAt ?? p.mergedAt ?? p.updatedAt)
	}

	const NON_BLOCKING_PRE_APPROVAL_TYPES = new Set<DashboardReviewCommentType>(['question', 'nitpick', 'praise', 'thought', 'note'])
	type PrFeedbackOutcome = 'clean' | 'approved-with-comments' | 'blocking' | 'revision'
	/** How a PR's first review went, and which reviewers (lowercased) kept it from passing. */
	const readPrFeedback = (p: DashboardPr): { outcome: PrFeedbackOutcome; objectors: Set<string> } | null => {
		const objectors = new Set<string>()
		const revs = [...(p.humanReviews ?? [])].sort((a, b) => a.at - b.at)
		const comms = p.reviewComments ?? []
		if (revs.length === 0 && comms.length === 0) return null
		const changeRequests = revs.filter((r) => r.state === 'CHANGES_REQUESTED')
		const blockingComments = comms.filter((c) => c.blocking)
		if (changeRequests.length > 0 || blockingComments.length > 0) {
			for (const { author } of [...changeRequests, ...blockingComments]) if (author) objectors.add(author.toLowerCase())
			return { outcome: 'blocking', objectors }
		}

		const firstApprovedByAuthor = new Map<string, number>()
		let firstApprovedAt: number | null = null
		for (const r of revs) {
			if (r.state !== 'APPROVED') continue
			if (firstApprovedAt === null || r.at < firstApprovedAt) firstApprovedAt = r.at
			const authorKey = r.author.toLowerCase()
			if (authorKey && !firstApprovedByAuthor.has(authorKey)) firstApprovedByAuthor.set(authorKey, r.at)
		}

		const preApprovalCommentRevs =
			firstApprovedAt !== null
				? revs.filter((r) => {
						if (r.state !== 'COMMENTED' || r.substantive === false) return false
						if (r.at < firstApprovedAt!) return true
						const authorApprovedAt = firstApprovedByAuthor.get(r.author.toLowerCase())
						return authorApprovedAt !== undefined && r.at < authorApprovedAt
					})
				: []
		const preApprovalComments =
			firstApprovedAt !== null
				? comms.filter((c) => c.reviewState === 'COMMENTED' && (c.at < firstApprovedAt! || preApprovalCommentRevs.some((r) => Math.abs(c.at - r.at) <= 120_000)))
				: []
		const onlyNonBlockingPreApproval =
			preApprovalComments.length > 0 &&
			preApprovalComments.every((c) => !c.blocking && NON_BLOCKING_PRE_APPROVAL_TYPES.has(c.type))
		const hadPreApprovalCommentRound = preApprovalCommentRevs.length > 0 && !onlyNonBlockingPreApproval

		if (firstApprovedAt !== null && !hadPreApprovalCommentRound) {
			return { outcome: comms.length === 0 ? 'clean' : 'approved-with-comments', objectors }
		}
		const objections = firstApprovedAt !== null ? preApprovalCommentRevs : [...revs.filter((r) => r.substantive !== false), ...comms]
		for (const { author } of objections) if (author) objectors.add(author.toLowerCase())
		return { outcome: 'revision', objectors }
	}
	const classifyPrFeedbackOutcome = (p: DashboardPr): PrFeedbackOutcome | null => readPrFeedback(p)?.outcome ?? null

	// Reviewers differ in how much they ask for. Each one's record on other authors' PRs, over the whole snapshot, says
	// how their reviews usually go. An author whose reviewers are stricter than typical gets the difference back; one
	// with lenient reviewers loses nothing.
	type ReviewerRecord = [prs: number, objected: number, comments: number, blocking: number]
	const reviewerRecords = new Map<string, ReviewerRecord>()
	const recordOf = (key: string): ReviewerRecord => reviewerRecords.get(key) ?? [0, 0, 0, 0]
	const EVERYONE = ''
	const reviewersOf = (p: DashboardPr): Set<string> => {
		const reviews = (p.humanReviews ?? []).filter((r) => r.substantive !== false)
		const logins = [...reviews, ...(p.reviewComments ?? [])].map((r) => r.author?.toLowerCase())
		return new Set(logins.filter((l): l is string => !isBotLogin(l)))
	}
	for (const p of rosterPrs) {
		const feedback = readPrFeedback(p)
		const author = prAuthorOf(p)?.toLowerCase()
		if (!feedback || !author) continue
		for (const reviewer of reviewersOf(p)) {
			const comments = (p.reviewComments ?? []).filter((c) => c.author?.toLowerCase() === reviewer)
			const add = [1, feedback.objectors.has(reviewer) ? 1 : 0, comments.length, comments.filter((c) => c.blocking).length]
			for (const key of [EVERYONE, reviewer, `${reviewer}\n${author}`]) {
				reviewerRecords.set(key, recordOf(key).map((v, i) => v + add[i]!) as ReviewerRecord)
			}
		}
	}
	/** PRs of typical behaviour mixed into each record, so a handful of reviews cannot label someone strict. */
	const TYPICAL_PRS = 5
	const reviewerStrictness = (prs: DashboardPr[]): ReviewerStrictness => {
		const [reviewed, ...sums] = recordOf(EVERYONE)
		const typical = sums.map((v) => v / Math.max(1, reviewed))
		let [passLost, comments, blocking] = [0, 0, 0]
		for (const p of prs) {
			let [typicalPass, expectedPass] = [1, 1]
			for (const reviewer of reviewersOf(p)) {
				const all = recordOf(reviewer)
				const own = recordOf(`${reviewer}\n${prAuthorOf(p)?.toLowerCase()}`)
				const usual = typical.map((t, i) => (all[i + 1]! - own[i + 1]! + t * TYPICAL_PRS) / (all[0] - own[0] + TYPICAL_PRS))
				typicalPass *= 1 - typical[0]!
				expectedPass *= 1 - usual[0]!
				comments += usual[1]! - typical[1]!
				blocking += usual[2]! - typical[2]!
			}
			passLost += typicalPass - expectedPass
		}
		const perPr = (sum: number) => Math.max(0, sum / Math.max(1, prs.length))
		return { firstPassPct: perPr(passLost * 100), commentsPerPr: perPr(comments), blockingPerPr: perPr(blocking) }
	}

	const evaluatePrFeedbackWindow = (prs: DashboardPr[]) => {
		let totalComments = 0
		let blockingComments = 0
		let resolvedComments = 0
		let cleanApproved = 0
		let approvedWithComments = 0
		let neededRevision = 0
		let hadBlocking = 0
		const perPrCounts: number[] = []
		const typeMap = new Map<DashboardReviewCommentType, { count: number; blockingCount: number }>()

		for (const p of prs) {
			const comms = p.reviewComments ?? []
			const prBlockingComments = comms.filter((c) => c.blocking).length
			const outcome = classifyPrFeedbackOutcome(p)

			if (outcome === 'blocking') {
				hadBlocking++
			} else if (outcome === 'clean') {
				cleanApproved++
			} else if (outcome === 'approved-with-comments') {
				approvedWithComments++
			} else {
				neededRevision++
			}

			perPrCounts.push(comms.length)
			totalComments += comms.length
			blockingComments += prBlockingComments
			for (const c of comms) {
				if (c.resolved) resolvedComments++
				const prev = typeMap.get(c.type)
				if (prev) {
					prev.count++
					if (c.blocking) prev.blockingCount++
				} else {
					typeMap.set(c.type, { count: 1, blockingCount: c.blocking ? 1 : 0 })
				}
			}
		}

		const reviewedPrs = prs.length
		const firstPassApproved = cleanApproved + approvedWithComments
		const nonBlockingComments = totalComments - blockingComments
		const avgCommentsPerPr = reviewedPrs > 0 ? Number((totalComments / reviewedPrs).toFixed(1)) : null
		const avgBlockingPerPr = reviewedPrs > 0 ? Number((blockingComments / reviewedPrs).toFixed(1)) : null
		const sortedCounts = [...perPrCounts].sort((a, b) => a - b)
		const midIdx = Math.floor(sortedCounts.length / 2)
		const medianCommentsPerPr =
			sortedCounts.length === 0
				? null
				: sortedCounts.length % 2 === 1
					? sortedCounts[midIdx]!
					: Number(((sortedCounts[midIdx - 1]! + sortedCounts[midIdx]!) / 2).toFixed(1))
		const bucketDefs = [
			{ key: '0' as const, label: '0', min: 0, max: 1 },
			{ key: '1-2' as const, label: '1-2', min: 1, max: 3 },
			{ key: '3-5' as const, label: '3-5', min: 3, max: 6 },
			{ key: '6+' as const, label: '6+', min: 6, max: Infinity }
		]
		const commentsPerPrBuckets = bucketDefs.map((b) => {
			const n = perPrCounts.filter((x) => x >= b.min && x < b.max).length
			return { key: b.key, label: b.label, count: n, pct: pct(n, reviewedPrs) ?? 0 }
		})
		const types = [...typeMap.entries()]
			.map(([type, stat]) => {
				const meta = REVIEW_COMMENT_TYPE_META[type]
				return {
					type,
					label: meta.label,
					count: stat.count,
					blockingCount: stat.blockingCount,
					nonBlockingCount: stat.count - stat.blockingCount,
					pct: pct(stat.count, totalComments) ?? 0,
					colorToken: meta.colorToken,
					order: meta.order
				}
			})
			.sort((a, b) => b.count - a.count || b.blockingCount - a.blockingCount || a.order - b.order)
			.map(({ order: _order, ...rest }) => rest)

		return {
			reviewedPrs,
			totalComments,
			blockingComments,
			nonBlockingComments,
			blockingCommentPct: pct(blockingComments, totalComments),
			resolvedComments,
			resolvedPct: pct(resolvedComments, totalComments),
			avgCommentsPerPr,
			medianCommentsPerPr,
			avgBlockingPerPr,
			firstPassApproved,
			firstPassApprovedPct: pct(firstPassApproved, reviewedPrs),
			cleanApproved,
			approvedWithComments,
			neededRevision,
			hadBlocking,
			hadBlockingPct: pct(hadBlocking, reviewedPrs),
			commentsPerPrBuckets,
			types
		}
	}

	const feedbackPrsInWin: DashboardPr[] = []
	const feedbackPrsPrev: DashboardPr[] = []
	for (const p of scopedPrs) {
		const ts = prFeedbackTimestamp(p)
		if (ts === null) continue
		if (ts >= startAt && ts <= now) feedbackPrsInWin.push(p)
		else if (ts >= prevStartAt && ts < startAt) feedbackPrsPrev.push(p)
	}
	const prFeedbackNow = evaluatePrFeedbackWindow(feedbackPrsInWin)
	const prFeedbackPrev =
		hasPrevCoverage && !input.snapshot.github.authoredTruncated && feedbackPrsPrev.length > 0
			? evaluatePrFeedbackWindow(feedbackPrsPrev)
			: null

	// ---- 9c. Per-Developer Comparison & Velocity Series (for multi-developer / Global views) ----
	const loginByLinearId = new Map<string, string>()
	for (const [loginKey, ids] of linearIdsByLogin) {
		for (const uid of ids) if (!loginByLinearId.has(uid)) loginByLinearId.set(uid, loginKey)
	}
	type DevAccum = {
		login: string
		name: string | null
		isMe: boolean
		prsCreated: number
		createdMerged: number
		closedUnmerged: number
		prsMerged: number
		unreviewedMergedPrs: number
		mergedWorkUnitKeys: Set<string>
		mergedScopedLines: number
		activeOpenWorkUnitKeys: Set<string>
		activeOpenScopedLines: number
		reviewsDone: number
		reviewRounds: number
		issuesCompleted: number
		leadTimes: number[]
		reviewTimes: number[]
		scoreReviewTimes: number[]
		draftTimes: number[]
		mergedPrLines: number[]
		createdPrLines: number[]
		feedbackPrs: DashboardPr[]
		reviewResponseTimes: number[]
		scoreReviewResponseTimes: number[]
		givenThreads: { thread: DashboardGivenThread; prState: DashboardReviewGiven['prState'] }[]
		openPrs: DashboardDeveloperOpenPr[]
		mergedPrs: DashboardDeveloperMergedPr[]
		activeDayKeys: Set<string>
		additions: number
		deletions: number
		createdAdditions: number
		createdDeletions: number
		inReviewAdditions: number
		inReviewDeletions: number
		velCreated: number[]
		velMerged: number[]
		velMergedLines: number[]
		velReviews: number[]
		velIssues: number[]
	}
	/** Only non-draft PRs closed unmerged shortly after entering review count as churn; closing drafts or stale PRs is hygiene cleanup. */
	const isPostReviewAbandonment = (p: DashboardPr, closedAt: number): boolean => {
		if (p.isDraft || !prReachedReview(p)) return false
		const revEnteredAt = prReviewEnteredAt(p) ?? p.createdAt
		let lastAct = Math.max(p.createdAt, revEnteredAt, p.lastCommitAt ?? 0)
		for (const rev of p.humanReviews ?? []) {
			if (rev.at <= closedAt && rev.at > lastAct) lastAct = rev.at
		}
		const idleBeforeClose = Math.max(0, closedAt - lastAct)
		const waitBeforeClose = Math.max(0, closedAt - revEnteredAt)
		return idleBeforeClose <= 4 * DAY_MS && waitBeforeClose <= 7 * DAY_MS
	}
	const isUnreviewedPr = (p: DashboardPr): boolean =>
		p.humanReviewCount === 0 && (p.humanReviews?.length ?? 0) === 0 && (p.reviewComments?.length ?? 0) === 0
	const byDev = new Map<string, DevAccum>()
	const markActiveDay = (acc: DevAccum, ts: number | null | undefined) => {
		if (!ts || ts < startAt || ts > now) return
		acc.activeDayKeys.add(utcDayKey(ts))
	}
	const markPrCommitDays = (acc: DevAccum, p: DashboardPr) => {
		markActiveDay(acc, p.lastCommitAt)
		for (const ts of p.commitDates ?? []) markActiveDay(acc, ts)
	}
	const ensureDevAccum = (rawLogin: string | null | undefined, name?: string | null): DevAccum | null => {
		const login = rawLogin?.trim()
		if (!login || isBotLogin(login)) return null
		const key = login.toLowerCase()
		let acc = byDev.get(key)
		if (!acc) {
			const rosterHit = rosterMap.get(key)
			acc = {
				login: rosterHit?.login ?? login,
				name: rosterHit?.name ?? (name?.trim() || null),
				isMe: !!viewerLogin && sameLogin(login, viewerLogin),
				prsCreated: 0,
				createdMerged: 0,
				closedUnmerged: 0,
				prsMerged: 0,
				unreviewedMergedPrs: 0,
				mergedWorkUnitKeys: new Set(),
				mergedScopedLines: 0,
				activeOpenWorkUnitKeys: new Set(),
				activeOpenScopedLines: 0,
				reviewsDone: 0,
				reviewRounds: 0,
				issuesCompleted: 0,
				leadTimes: [],
				reviewTimes: [],
				scoreReviewTimes: [],
				draftTimes: [],
				mergedPrLines: [],
				createdPrLines: [],
				feedbackPrs: [],
				reviewResponseTimes: [],
				scoreReviewResponseTimes: [],
				givenThreads: [],
				openPrs: [],
				mergedPrs: [],
				activeDayKeys: new Set(),
				additions: 0,
				deletions: 0,
				createdAdditions: 0,
				createdDeletions: 0,
				inReviewAdditions: 0,
				inReviewDeletions: 0,
				velCreated: Array(numBuckets).fill(0),
				velMerged: Array(numBuckets).fill(0),
				velMergedLines: Array(numBuckets).fill(0),
				velReviews: Array(numBuckets).fill(0),
				velIssues: Array(numBuckets).fill(0)
			}
			byDev.set(key, acc)
		}
		return acc
	}
	// Seed explicitly selected developers so comparisons still show someone with 0 activity in window.
	if (devFilter.mode === 'selected') {
		for (const sel of devFilter.selected) ensureDevAccum(sel)
	}
	const prsCreatedPrev = scopedPrs.filter((p) => p.createdAt >= prevStartAt && p.createdAt < startAt)
	const prsInReviewInWin = scopedPrs.filter((p) => {
		const revAt = prReviewEnteredAt(p)
		return revAt !== null && revAt >= startAt && revAt <= now
	})
	const prsInReviewPrev = scopedPrs.filter((p) => {
		const revAt = prReviewEnteredAt(p)
		return revAt !== null && revAt >= prevStartAt && revAt < startAt
	})

	for (const p of prsCreatedInWin) {
		const acc = ensureDevAccum(prAuthorOf(p), p.authorName)
		if (!acc) continue
		acc.prsCreated++
		acc.createdPrLines.push(p.additions + p.deletions)
		acc.createdAdditions += p.additions
		acc.createdDeletions += p.deletions
		if (p.state === 'merged') acc.createdMerged++
		markActiveDay(acc, p.createdAt)
		markPrCommitDays(acc, p)
		const idx = bucketIdx(p.createdAt)
		if (idx >= 0) acc.velCreated[idx]!++
	}
	for (const p of prsInReviewInWin) {
		const acc = ensureDevAccum(prAuthorOf(p), p.authorName)
		if (!acc) continue
		acc.inReviewAdditions += p.additions
		acc.inReviewDeletions += p.deletions
		markActiveDay(acc, prReviewEnteredAt(p))
	}
	for (const p of prsMergedInWin) {
		const acc = ensureDevAccum(prAuthorOf(p), p.authorName)
		if (!acc) continue
		acc.prsMerged++
		if (isUnreviewedPr(p)) acc.unreviewedMergedPrs++
		acc.mergedPrLines.push(p.additions + p.deletions)
		acc.mergedWorkUnitKeys.add(prWorkUnitKey(p))
		acc.mergedScopedLines += Math.min(p.additions + p.deletions, PR_SCOPE_LINE_CAP)
		acc.additions += p.additions
		acc.deletions += p.deletions
		const mergedAt = p.mergedAt ?? p.updatedAt
		markActiveDay(acc, mergedAt)
		markPrCommitDays(acc, p)
		if (mergedAt >= p.createdAt) acc.leadTimes.push(mergedAt - p.createdAt)
		const revAt = prReviewEnteredAt(p)
		if (revAt && mergedAt >= revAt) {
			acc.reviewTimes.push(mergedAt - revAt)
			acc.scoreReviewTimes.push(businessDurationMs(revAt, mergedAt))
		}
		if (p.readyForReviewAt && p.readyForReviewAt > p.createdAt) acc.draftTimes.push(p.readyForReviewAt - p.createdAt)
		const fbOutcome = classifyPrFeedbackOutcome(p)
		acc.mergedPrs.push({
			repo: p.repo,
			number: p.number,
			url: p.url,
			title: p.title,
			additions: p.additions,
			deletions: p.deletions,
			changedFiles: p.changedFiles,
			commitCount: p.commitCount ?? null,
			createdAt: p.createdAt,
			mergedAt,
			leadTimeMs: mergedAt >= p.createdAt ? mergedAt - p.createdAt : null,
			reviewTimeMs: revAt && mergedAt >= revAt ? mergedAt - revAt : null,
			firstPass: fbOutcome === null ? null : fbOutcome === 'clean' || fbOutcome === 'approved-with-comments',
			commentCount: p.reviewComments?.length ?? 0
		})
		const idx = bucketIdx(mergedAt)
		if (idx >= 0) {
			acc.velMerged[idx]!++
			acc.velMergedLines[idx]! += p.additions + p.deletions
		}
	}
	// Track fresh post-review closed-unmerged PRs in window (excluding draft & stale cleanups).
	for (const p of scopedPrs) {
		if (p.state !== 'closed') continue
		const closedAt = p.closedAt ?? p.updatedAt
		if (closedAt >= startAt && closedAt <= now && isPostReviewAbandonment(p, closedAt)) {
			const acc = ensureDevAccum(prAuthorOf(p), p.authorName)
			if (acc) acc.closedUnmerged++
		}
	}
	for (const p of feedbackPrsInWin) {
		const acc = ensureDevAccum(prAuthorOf(p), p.authorName)
		if (acc) acc.feedbackPrs.push(p)
	}
	for (const r of reviewsInWin) {
		const acc = ensureDevAccum(reviewerOf(r.pr), r.pr.reviewerName)
		if (!acc) continue
		acc.reviewsDone++
		acc.reviewRounds += r.roundsInWin.length
		for (const round of r.roundsInWin) markActiveDay(acc, round.at)
		const resp = measureReviewResponse(r.pr, r.firstReviewAt)
		if (resp !== null) {
			acc.reviewResponseTimes.push(resp.wallMs)
			acc.scoreReviewResponseTimes.push(resp.businessMs)
		}
		const idx = bucketIdx(r.firstReviewAt)
		if (idx >= 0) acc.velReviews[idx]!++
	}
	for (const r of scopedReviews) {
		const inWinThreads = (r.threads ?? []).filter((t) => t.at >= startAt && t.at <= now)
		if (!inWinThreads.length) continue
		const acc = ensureDevAccum(reviewerOf(r), r.reviewerName)
		if (!acc) continue
		for (const thread of inWinThreads) {
			acc.givenThreads.push({ thread, prState: r.prState })
			markActiveDay(acc, thread.at)
		}
	}
	// Attribute completed issues in window to developers via Linear user mapping or linked PR author.
	for (const f of activeFunnelItems) {
		if (!f.reachedMerged || f.mergedAt === null || f.mergedAt < startAt || f.mergedAt > now) continue
		let ownerLogin: string | null = null
		if (f.id.startsWith('linear:')) {
			const lin = linearById.get(f.id.slice(7).toUpperCase())
			if (lin) {
				if (lin.assigneeId && loginByLinearId.has(lin.assigneeId)) ownerLogin = loginByLinearId.get(lin.assigneeId)!
				else if (lin.assignedToMe && viewerLogin) ownerLogin = viewerLogin
				else {
					const linked = [
						...lin.linkedPrUrls.map((u) => prByUrl.get(prUrlKey(u))).filter((p): p is DashboardPr => !!p),
						...(prsByLinearId.get(lin.identifier.toUpperCase()) ?? [])
					]
					ownerLogin = linked[0] ? prAuthorOf(linked[0]) : null
				}
			}
		} else if (f.id.startsWith('pr:')) {
			const hit = scopedPrs.find((p) => `pr:${p.repo}#${p.number}` === f.id)
			if (hit) ownerLogin = prAuthorOf(hit)
		} else if (isMeMode && viewerLogin) {
			ownerLogin = viewerLogin
		}
		const acc = ensureDevAccum(ownerLogin)
		if (acc) {
			acc.issuesCompleted++
			markActiveDay(acc, f.mergedAt)
			const idx = bucketIdx(f.mergedAt)
			if (idx >= 0) acc.velIssues[idx]!++
		}
	}
	// Attach all currently open PRs (draft + in review) in two passes after every other activity source populates `byDev`,
	// so iteration order and review-only developers never drop older/stale open PRs.
	const openPrEntries: { pr: DashboardPr; authorKey: string; openInfo: DashboardDeveloperOpenPr }[] = []
	for (const p of scopedPrs) {
		if (p.state !== 'open') continue
		const author = prAuthorOf(p)
		if (!author) continue
		const openInfo = classifyOpenPr(p, now)
		const authorKey = author.toLowerCase()
		openPrEntries.push({ pr: p, authorKey, openInfo })
		const hasCommitInWin = (p.commitDates ?? []).some((ts) => ts >= startAt && ts <= now)
		const touchedRecently = p.createdAt >= startAt || openInfo.lastActivityAt >= startAt || hasCommitInWin
		if (touchedRecently) ensureDevAccum(author, p.authorName)
	}
	for (const { pr, authorKey, openInfo } of openPrEntries) {
		const acc = byDev.get(authorKey)
		if (!acc) continue
		acc.openPrs.push(openInfo)
		if (!openInfo.stale && (openInfo.createdAt >= startAt || openInfo.lastActivityAt >= startAt)) {
			acc.activeOpenWorkUnitKeys.add(prWorkUnitKey(pr))
			acc.activeOpenScopedLines += Math.min(openInfo.additions + openInfo.deletions, PR_SCOPE_LINE_CAP)
		}
		markPrCommitDays(acc, pr)
		if (!pr.lastCommitAt && !(pr.commitDates && pr.commitDates.length)) markActiveDay(acc, pr.updatedAt)
	}

	const activeWindowDays = expectedWorkdaysInWindow(days)
	const canComparePrevScore = hasPrevCoverage && !input.snapshot.github.authoredTruncated && !input.snapshot.github.reviewsTruncated
	type WindowDevAccum = {
		prsMerged: number
		unreviewedMergedPrs: number
		mergedWorkUnitKeys: Set<string>
		mergedLines: number
		mergedScopedLines: number
		closedUnmerged: number
		activeDayKeys: Set<string>
		activeOpenPrs: number
		activeOpenWorkUnitKeys: Set<string>
		activeOpenScopedLines: number
		openDraftPrs: number
		openReviewPrs: number
		openLines: number
		staleOpenPrs: number
		staleAwaitingReviewPrs: number
		reviewsDone: number
		reviewResponseTimes: number[]
		scoreReviewResponseTimes: number[]
		givenThreads: { thread: DashboardGivenThread; prState: DashboardReviewGiven['prState'] }[]
		feedbackPrs: DashboardPr[]
		mergedPrLines: number[]
		createdPrLines: number[]
		leadTimes: number[]
		reviewTimes: number[]
		scoreReviewTimes: number[]
		draftTimes: number[]
	}
	const prFeedbackTsByPr = new Map<DashboardPr, number | null>()
	for (const p of scopedPrs) prFeedbackTsByPr.set(p, prFeedbackTimestamp(p))

	/**
	 * Reconstructs every active developer's 0-100 score for an arbitrary historical window `[winStart, winEnd]`
	 * (reused for previous-period score deltas and per-bucket score evolution trends).
	 */
	const scoreDevelopersForWindow = (
		winStart: number,
		winEnd: number,
		scoreDays: DashboardWindowDays,
		endInclusive: boolean
	): Map<string, DashboardDeveloperScore> => {
		const scores = new Map<string, DashboardDeveloperScore>()
		if (byDev.size === 0) return scores
		const inWin = (ts: number) => ts >= winStart && (endInclusive ? ts <= winEnd : ts < winEnd)
		const beforeEnd = (ts: number) => (endInclusive ? ts <= winEnd : ts < winEnd)
		const afterEnd = (ts: number) => (endInclusive ? ts > winEnd : ts >= winEnd)
		const winExpectedDays = expectedWorkdaysInWindow(scoreDays)
		const winByDev = new Map<string, WindowDevAccum>()
		const getAcc = (rawLogin: string | null | undefined): WindowDevAccum | null => {
			const key = rawLogin?.trim().toLowerCase()
			if (!key || !byDev.has(key)) return null
			let pa = winByDev.get(key)
			if (!pa) {
				pa = {
					prsMerged: 0,
					unreviewedMergedPrs: 0,
					mergedWorkUnitKeys: new Set(),
					mergedLines: 0,
					mergedScopedLines: 0,
					closedUnmerged: 0,
					activeDayKeys: new Set(),
					activeOpenPrs: 0,
					activeOpenWorkUnitKeys: new Set(),
					activeOpenScopedLines: 0,
					openDraftPrs: 0,
					openReviewPrs: 0,
					openLines: 0,
					staleOpenPrs: 0,
					staleAwaitingReviewPrs: 0,
					reviewsDone: 0,
					reviewResponseTimes: [],
					scoreReviewResponseTimes: [],
					givenThreads: [],
					feedbackPrs: [],
					mergedPrLines: [],
					createdPrLines: [],
					leadTimes: [],
					reviewTimes: [],
					scoreReviewTimes: [],
					draftTimes: []
				}
				winByDev.set(key, pa)
			}
			return pa
		}
		const markWinDay = (pa: WindowDevAccum, ts: number | null | undefined) => {
			if (!ts || !inWin(ts)) return
			pa.activeDayKeys.add(utcDayKey(ts))
		}
		const markWinCommits = (pa: WindowDevAccum, p: DashboardPr) => {
			markWinDay(pa, p.lastCommitAt)
			for (const ts of p.commitDates ?? []) markWinDay(pa, ts)
		}
		for (const p of scopedPrs) {
			const pa = getAcc(prAuthorOf(p))
			if (!pa) continue
			const lines = p.additions + p.deletions
			if (inWin(p.createdAt)) {
				pa.createdPrLines.push(lines)
				markWinDay(pa, p.createdAt)
				markWinCommits(pa, p)
			}
			if (p.state === 'merged') {
				const mergedAt = p.mergedAt ?? p.updatedAt
				if (inWin(mergedAt)) {
					pa.prsMerged++
					if (isUnreviewedPr(p)) pa.unreviewedMergedPrs++
					pa.mergedPrLines.push(lines)
					pa.mergedWorkUnitKeys.add(prWorkUnitKey(p))
					pa.mergedLines += lines
					pa.mergedScopedLines += Math.min(lines, PR_SCOPE_LINE_CAP)
					markWinDay(pa, mergedAt)
					markWinCommits(pa, p)
					if (mergedAt >= p.createdAt) pa.leadTimes.push(mergedAt - p.createdAt)
					const revAt = prReviewEnteredAt(p)
					if (revAt && mergedAt >= revAt) {
						pa.reviewTimes.push(mergedAt - revAt)
						pa.scoreReviewTimes.push(businessDurationMs(revAt, mergedAt))
					}
					if (p.readyForReviewAt && p.readyForReviewAt > p.createdAt) pa.draftTimes.push(p.readyForReviewAt - p.createdAt)
				}
			} else if (p.state === 'closed') {
				const closedAt = p.closedAt ?? p.updatedAt
				if (inWin(closedAt) && isPostReviewAbandonment(p, closedAt)) pa.closedUnmerged++
			}
			const fbTs = prFeedbackTsByPr.get(p) ?? null
			if (fbTs !== null && inWin(fbTs)) pa.feedbackPrs.push(p)

			// Reconstruct PRs that were open at the window end boundary (`winEnd`).
			const openAtBoundary =
				beforeEnd(p.createdAt) &&
				(p.state === 'open' ||
					(p.state === 'merged' && afterEnd(p.mergedAt ?? p.updatedAt)) ||
					(p.state === 'closed' && afterEnd(p.closedAt ?? p.updatedAt)))
			if (!openAtBoundary) continue
			const isDraftAtBoundary = p.isDraft || (p.readyForReviewAt !== null && p.readyForReviewAt !== undefined && p.readyForReviewAt > winEnd)
			if (isDraftAtBoundary) pa.openDraftPrs++
			else pa.openReviewPrs++
			pa.openLines += lines
			let lastAct = p.createdAt
			if (p.lastCommitAt && beforeEnd(p.lastCommitAt) && p.lastCommitAt > lastAct) lastAct = p.lastCommitAt
			for (const ts of p.commitDates ?? []) {
				if (beforeEnd(ts) && ts > lastAct) lastAct = ts
			}
			if (p.readyForReviewAt && beforeEnd(p.readyForReviewAt) && p.readyForReviewAt > lastAct) lastAct = p.readyForReviewAt
			for (const rev of p.humanReviews ?? []) {
				if (beforeEnd(rev.at) && rev.at > lastAct) lastAct = rev.at
			}
			const idleMs = Math.max(0, winEnd - lastAct)
			let staleAtBoundary = false
			if (isDraftAtBoundary) {
				staleAtBoundary = idleMs > 7 * DAY_MS
			} else {
				const revEnteredAt = prReviewEnteredAt(p) ?? p.createdAt
				const waitingMs = Math.max(0, winEnd - revEnteredAt)
				staleAtBoundary = waitingMs > 4 * DAY_MS && idleMs > 3 * DAY_MS
			}
			if (staleAtBoundary) {
				pa.staleOpenPrs++
				const requested =
					p.state === 'open' ? p.hasActiveReviewRequest : p.firstReviewRequestedAt !== null && beforeEnd(p.firstReviewRequestedAt)
				const verdicts = standingVerdicts(p, winEnd)
				if (!isDraftAtBoundary && requested && !verdicts.includes('CHANGES_REQUESTED') && !verdicts.includes('APPROVED')) {
					pa.staleAwaitingReviewPrs++
				}
			} else if (p.createdAt >= winStart || lastAct >= winStart) {
				pa.activeOpenPrs++
				pa.activeOpenWorkUnitKeys.add(prWorkUnitKey(p))
				pa.activeOpenScopedLines += Math.min(lines, PR_SCOPE_LINE_CAP)
			}
			markWinCommits(pa, p)
		}
		for (const r of scopedReviews) {
			const pa = getAcc(reviewerOf(r))
			if (!pa) continue
			const inRangeRevs = r.myReviews.filter((e) => e.substantive !== false && inWin(e.at))
			if (inRangeRevs.length) {
				pa.reviewsDone++
				let firstAt = inRangeRevs[0]!.at
				for (const e of inRangeRevs) {
					if (e.at < firstAt) firstAt = e.at
					markWinDay(pa, e.at)
				}
				const resp = measureReviewResponse(r, firstAt)
				if (resp !== null) {
					pa.reviewResponseTimes.push(resp.wallMs)
					pa.scoreReviewResponseTimes.push(resp.businessMs)
				}
			}
			for (const thread of r.threads ?? []) {
				if (inWin(thread.at)) {
					pa.givenThreads.push({ thread, prState: r.prState })
					markWinDay(pa, thread.at)
				}
			}
		}
		for (const [key, pa] of winByDev) {
			const pfb = pa.feedbackPrs.length > 0 ? evaluatePrFeedbackWindow(pa.feedbackPrs) : null
			const pGiven = givenCommentOutcomes(pa.givenThreads)
			scores.set(
				key,
				computeDeveloperScore({
					days: scoreDays,
					prsMerged: pa.prsMerged,
					mergedWorkUnits: pa.mergedWorkUnitKeys.size,
					mergedLines: pa.mergedLines,
					mergedScopedLines: pa.mergedScopedLines,
					closedUnmergedPrs: pa.closedUnmerged,
					activeDays: pa.activeDayKeys.size,
					activeWindowDays: winExpectedDays,
					activeOpenPrs: pa.activeOpenPrs,
					activeOpenWorkUnits: pa.activeOpenWorkUnitKeys.size,
					openDraftPrs: pa.openDraftPrs,
					openReviewPrs: pa.openReviewPrs,
					openLines: pa.openLines,
					activeOpenScopedLines: pa.activeOpenScopedLines,
					staleOpenPrs: pa.staleOpenPrs,
					staleAwaitingReviewPrs: pa.staleAwaitingReviewPrs,
					reviewsDone: pa.reviewsDone,
					medianReviewResponseMs: median(pa.reviewResponseTimes),
					medianScoreReviewResponseMs: median(pa.scoreReviewResponseTimes),
					reviewCommentsActedOnPct: pGiven.actedOnPct,
					reviewCommentsActedOn: pGiven.resolved + pGiven.addressed,
					reviewCommentsSettled: pGiven.resolved + pGiven.addressed + pGiven.ignored,
					reviewCommentsTotal: pGiven.total,
					reviewedPrs: pfb?.reviewedPrs ?? 0,
					unreviewedMergedPrs: enforceReviewOnQuality ? pa.unreviewedMergedPrs : 0,
					firstPassApprovedPct: pfb?.firstPassApprovedPct ?? null,
					avgCommentsPerPr: pfb?.avgCommentsPerPr ?? null,
					blockingCommentsPerPr: pfb?.avgBlockingPerPr ?? null,
					reviewerStrictness: reviewerStrictness(pa.feedbackPrs),
					medianPrLines: median(pa.mergedPrLines.length ? pa.mergedPrLines : pa.createdPrLines),
					leadTimeSamples: pa.leadTimes.length,
					medianLeadTimeMs: median(pa.leadTimes),
					medianReviewTimeMs: median(pa.reviewTimes),
					medianScoreReviewTimeMs: median(pa.scoreReviewTimes),
					medianDraftTimeMs: median(pa.draftTimes)
				})
			)
		}
		return scores
	}

	const prevScoreMap = canComparePrevScore && byDev.size > 0 ? scoreDevelopersForWindow(prevStartAt, startAt, days, false) : null

	const builtDevelopers: { acc: DevAccum; row: DashboardDeveloperComparison }[] = [...byDev.values()].map((acc) => {
		const fb = acc.feedbackPrs.length > 0 ? evaluatePrFeedbackWindow(acc.feedbackPrs) : null
		const given = givenCommentOutcomes(acc.givenThreads)
		const openPrsSorted = [...acc.openPrs].sort((a, b) => b.lastActivityAt - a.lastActivityAt)
		const openDraftPrs = openPrsSorted.filter((p) => p.isDraft).length
		const openReviewPrs = openPrsSorted.filter((p) => !p.isDraft).length
		const openChangesRequestedPrs = openPrsSorted.filter((p) => p.status === 'changes-requested').length
		const openApprovedPrs = openPrsSorted.filter((p) => p.status === 'approved').length
		const openAdditions = openPrsSorted.reduce((s, p) => s + p.additions, 0)
		const openDeletions = openPrsSorted.reduce((s, p) => s + p.deletions, 0)
		const openLines = openAdditions + openDeletions
		const openCommitCount = openPrsSorted.reduce((s, p) => s + (p.commitCount ?? 0), 0)
		const openLastActivityAt = openPrsSorted.length > 0 ? openPrsSorted[0]!.lastActivityAt : null
		const oldestOpenPrAgeMs = openPrsSorted.length > 0 ? Math.max(...openPrsSorted.map((p) => p.ageMs)) : null
		const staleOpenPrs = openPrsSorted.filter((p) => p.stale).length
		const activeOpenPrs = openPrsSorted.filter((p) => !p.stale && (p.createdAt >= startAt || p.lastActivityAt >= startAt)).length
		const activeDays = acc.activeDayKeys.size
		const medianLeadTimeMs = median(acc.leadTimes)
		const medianReviewTimeMs = median(acc.reviewTimes)
		const medianScoreReviewTimeMs = median(acc.scoreReviewTimes)
		const medianDraftTimeMs = median(acc.draftTimes)
		const medianPrLines = median(acc.mergedPrLines.length ? acc.mergedPrLines : acc.createdPrLines)
		const medianReviewResponseMs = median(acc.reviewResponseTimes)
		const medianScoreReviewResponseMs = median(acc.scoreReviewResponseTimes)
		const mergedLines = acc.additions + acc.deletions
		const score = computeDeveloperScore({
			days,
			prsMerged: acc.prsMerged,
			mergedWorkUnits: acc.mergedWorkUnitKeys.size,
			mergedLines,
			mergedScopedLines: acc.mergedScopedLines,
			closedUnmergedPrs: acc.closedUnmerged,
			activeDays,
			activeWindowDays,
			activeOpenPrs,
			activeOpenWorkUnits: acc.activeOpenWorkUnitKeys.size,
			openDraftPrs,
			openReviewPrs,
			openLines,
			activeOpenScopedLines: acc.activeOpenScopedLines,
			staleOpenPrs,
			staleAwaitingReviewPrs: openPrsSorted.filter((p) => p.awaitingReview).length,
			reviewsDone: acc.reviewsDone,
			medianReviewResponseMs,
			medianScoreReviewResponseMs,
			reviewCommentsActedOnPct: given.actedOnPct,
			reviewCommentsActedOn: given.resolved + given.addressed,
			reviewCommentsSettled: given.resolved + given.addressed + given.ignored,
			reviewCommentsTotal: given.total,
			reviewedPrs: fb?.reviewedPrs ?? 0,
			unreviewedMergedPrs: enforceReviewOnQuality ? acc.unreviewedMergedPrs : 0,
			firstPassApprovedPct: fb?.firstPassApprovedPct ?? null,
			avgCommentsPerPr: fb?.avgCommentsPerPr ?? null,
			blockingCommentsPerPr: fb?.avgBlockingPerPr ?? null,
			reviewerStrictness: reviewerStrictness(acc.feedbackPrs),
			medianPrLines,
			leadTimeSamples: acc.leadTimes.length,
			medianLeadTimeMs,
			medianReviewTimeMs,
			medianScoreReviewTimeMs,
			medianDraftTimeMs
		})
		// No previous score means no activity at all in that window.
		const prevScore = prevScoreMap?.get(acc.login.toLowerCase())
		if (prevScore && !prevScore.lowActivity && !score.lowActivity) {
			score.prevTotal = prevScore.total
			score.delta = score.total - prevScore.total
		}
		return {
			acc,
			row: {
				login: acc.login,
				name: acc.name,
				isMe: acc.isMe,
				teams: teamsByLogin.get(acc.login.toLowerCase()) ?? [],
				prsCreated: acc.prsCreated,
				prsMerged: acc.prsMerged,
				mergedAdditions: acc.additions,
				mergedDeletions: acc.deletions,
				mergedLines,
				mergeRatePct: pct(acc.createdMerged, acc.prsCreated),
				reviewsDone: acc.reviewsDone,
				reviewRounds: acc.reviewRounds,
				issuesCompleted: acc.issuesCompleted,
				medianLeadTimeMs,
				medianReviewTimeMs,
				medianDraftTimeMs,
				medianPrLines,
				firstPassApprovedPct: fb?.firstPassApprovedPct ?? null,
				avgCommentsPerPr: fb?.avgCommentsPerPr ?? null,
				blockingCommentsPerPr: fb?.avgBlockingPerPr ?? null,
				medianReviewResponseMs,
				reviewCommentsTotal: given.total,
				reviewCommentsActedOn: given.resolved + given.addressed,
				reviewCommentsSettled: given.resolved + given.addressed + given.ignored,
				reviewCommentsActedOnPct: given.actedOnPct,
				reviewCommentsIgnored: given.ignored,
				additions: acc.additions,
				deletions: acc.deletions,
				createdAdditions: acc.createdAdditions,
				createdDeletions: acc.createdDeletions,
				inReviewAdditions: acc.inReviewAdditions,
				inReviewDeletions: acc.inReviewDeletions,
				activeDays,
				activeWindowDays,
				openDraftPrs,
				openReviewPrs,
				openChangesRequestedPrs,
				openApprovedPrs,
				openAdditions,
				openDeletions,
				openLines,
				openCommitCount,
				openLastActivityAt,
				oldestOpenPrAgeMs,
				staleOpenPrs,
				openPrs: openPrsSorted.slice(0, 12),
				mergedPrs: [...acc.mergedPrs].sort((a, b) => b.mergedAt - a.mergedAt || b.number - a.number).slice(0, 30),
				score
			}
		}
	})

	builtDevelopers.sort(
		(a, b) =>
			b.row.score.total - a.row.score.total ||
			b.row.prsMerged + b.row.reviewsDone - (a.row.prsMerged + a.row.reviewsDone) ||
			a.row.login.localeCompare(b.row.login)
	)
	const developerBreakdown: DashboardDeveloperComparison[] = builtDevelopers.map((x) => x.row)
	const sortedDevAccums = builtDevelopers.map((x) => x.acc)

	// Per-bucket rolling developer score evolution (7d/14d/30d use a full `days`-long rolling window so the final point
	// matches the Scorecard score; 90d uses 7d weekly windows so every week has full coverage inside the 90d snapshot).
	const trendScoreWindowDays: DashboardWindowDays = days === 90 ? 7 : input.snapshot.lookbackDays >= days * 2 ? days : 7
	const currentScoreByLogin = new Map(developerBreakdown.map((d) => [d.login.toLowerCase(), d.score.total]))
	const devScoresByBucket: Map<string, number>[] = []
	if (sortedDevAccums.length > 1 && velocityPoints.length > 0) {
		const trendWinMs = trendScoreWindowDays * DAY_MS
		for (let i = 0; i < velocityPoints.length; i++) {
			if (i === velocityPoints.length - 1 && trendScoreWindowDays === days) {
				devScoresByBucket.push(currentScoreByLogin)
			} else {
				const bEnd = Math.min(now, velocityPoints[i]!.endAt)
				const bStart = bEnd - trendWinMs
				const scores = scoreDevelopersForWindow(bStart, bEnd, trendScoreWindowDays, true)
				devScoresByBucket.push(new Map([...scores].map(([login, score]) => [login, score.total])))
			}
		}
	}

	const developerVelocity: DashboardDeveloperVelocity[] =
		sortedDevAccums.length > 1
			? sortedDevAccums.map((acc) => {
					const key = acc.login.toLowerCase()
					return {
						login: acc.login,
						name: acc.name,
						isMe: acc.isMe,
						prsCreated: acc.velCreated,
						prsMerged: acc.velMerged,
						mergedLines: acc.velMergedLines,
						reviewsDone: acc.velReviews,
						issuesCompleted: acc.velIssues,
						scores: devScoresByBucket.map((m) => m.get(key) ?? 0),
						scoreWindowDays: trendScoreWindowDays
					}
				})
			: []

	// ---- 9d. Multi-Team Comparison & Velocity Series ----
	// Compare teams when 2+ teams are explicitly selected, or in Global mode when 2+ configured teams have members in scope.
	const selectedTeamIdSet = new Set(devFilter.selectedTeams ?? [])
	const comparedTeams: DashboardDeveloperGroup[] =
		selectedTeamIdSet.size >= 2
			? developerGroups.filter((g) => selectedTeamIdSet.has(g.id))
			: devFilter.mode === 'all' && developerGroups.length >= 2
				? (() => {
						const present = developerGroups.filter((g) =>
							g.logins.some((login) => {
								const key = login.toLowerCase()
								return byDev.has(key) || rosterMap.has(key)
							})
						)
						return present.length >= 2 ? present : []
					})()
				: []

	const builtByLogin = new Map(builtDevelopers.map((x) => [x.row.login.toLowerCase(), x]))
	const bucketCount = velocityPoints.length
	const builtTeams: { row: DashboardTeamComparison; vel: DashboardTeamVelocity }[] = comparedTeams.map((team) => {
		const memberKeys = [...new Set(team.logins.map((l) => l.toLowerCase()))]
		const memberCount = memberKeys.length
		const denom = Math.max(1, memberCount)
		let activeMembers = 0
		let scoreSum = 0
		let scoreCount = 0
		let deltaSum = 0
		let deltaCount = 0
		let prsCreated = 0
		let createdMerged = 0
		let prsMerged = 0
		let mergedAdditions = 0
		let mergedDeletions = 0
		let reviewsDone = 0
		let reviewRounds = 0
		let issuesCompleted = 0
		let openDraftPrs = 0
		let openReviewPrs = 0
		let staleOpenPrs = 0
		const leadTimes: number[] = []
		const reviewTimes: number[] = []
		const draftTimes: number[] = []
		const prLines: number[] = []
		const feedbackPrs: DashboardPr[] = []
		const reviewResponseTimes: number[] = []
		const givenThreads: { thread: DashboardGivenThread; prState: DashboardReviewGiven['prState'] }[] = []
		const velCreated = new Array<number>(bucketCount).fill(0)
		const velMerged = new Array<number>(bucketCount).fill(0)
		const velMergedLines = new Array<number>(bucketCount).fill(0)
		const velReviews = new Array<number>(bucketCount).fill(0)
		const velIssues = new Array<number>(bucketCount).fill(0)

		for (const key of memberKeys) {
			const hit = builtByLogin.get(key)
			if (!hit) continue
			const { acc, row } = hit
			const hasActivity =
				acc.prsCreated > 0 ||
				acc.prsMerged > 0 ||
				acc.reviewsDone > 0 ||
				acc.issuesCompleted > 0 ||
				row.openDraftPrs > 0 ||
				row.openReviewPrs > 0 ||
				acc.activeDayKeys.size > 0
			if (hasActivity) {
				activeMembers++
				scoreSum += row.score.total
				scoreCount++
				if (typeof row.score.delta === 'number') {
					deltaSum += row.score.delta
					deltaCount++
				}
			}
			prsCreated += acc.prsCreated
			createdMerged += acc.createdMerged
			prsMerged += acc.prsMerged
			mergedAdditions += acc.additions
			mergedDeletions += acc.deletions
			reviewsDone += acc.reviewsDone
			reviewRounds += acc.reviewRounds
			issuesCompleted += acc.issuesCompleted
			openDraftPrs += row.openDraftPrs
			openReviewPrs += row.openReviewPrs
			staleOpenPrs += row.staleOpenPrs
			for (const t of acc.leadTimes) leadTimes.push(t)
			for (const t of acc.reviewTimes) reviewTimes.push(t)
			for (const t of acc.draftTimes) draftTimes.push(t)
			for (const l of acc.mergedPrLines.length ? acc.mergedPrLines : acc.createdPrLines) prLines.push(l)
			for (const p of acc.feedbackPrs) feedbackPrs.push(p)
			for (const t of acc.reviewResponseTimes) reviewResponseTimes.push(t)
			for (const th of acc.givenThreads) givenThreads.push(th)
			for (let i = 0; i < bucketCount; i++) {
				velCreated[i] = (velCreated[i] ?? 0) + (acc.velCreated[i] ?? 0)
				velMerged[i] = (velMerged[i] ?? 0) + (acc.velMerged[i] ?? 0)
				velMergedLines[i] = (velMergedLines[i] ?? 0) + (acc.velMergedLines[i] ?? 0)
				velReviews[i] = (velReviews[i] ?? 0) + (acc.velReviews[i] ?? 0)
				velIssues[i] = (velIssues[i] ?? 0) + (acc.velIssues[i] ?? 0)
			}
		}

		const mergedLines = mergedAdditions + mergedDeletions
		const fb = feedbackPrs.length > 0 ? evaluatePrFeedbackWindow(feedbackPrs) : null
		const given = givenCommentOutcomes(givenThreads)

		const teamAvgScoreSeries = devScoresByBucket.map((bucketMap) => {
			let sum = 0
			let cnt = 0
			for (const key of memberKeys) {
				const sc = bucketMap.get(key) ?? 0
				if (sc > 0) {
					sum += sc
					cnt++
				}
			}
			return cnt > 0 ? Math.round(sum / cnt) : 0
		})

		return {
			row: {
				id: team.id,
				name: team.name,
				...(team.workspaceId ? { workspaceId: team.workspaceId } : {}),
				...(team.workspaceName ? { workspaceName: team.workspaceName } : {}),
				logins: team.logins,
				memberCount,
				activeMembers,
				avgScore: scoreCount > 0 ? Math.round(scoreSum / scoreCount) : null,
				avgScoreDelta: deltaCount > 0 ? Math.round(deltaSum / deltaCount) : null,
				prsCreated,
				prsMerged,
				prsMergedPerMember: Math.round((prsMerged / denom) * 10) / 10,
				mergedAdditions,
				mergedDeletions,
				mergedLines,
				mergedLinesPerMember: Math.round(mergedLines / denom),
				mergeRatePct: pct(createdMerged, prsCreated),
				reviewsDone,
				reviewsPerMember: Math.round((reviewsDone / denom) * 10) / 10,
				reviewRounds,
				issuesCompleted,
				medianLeadTimeMs: median(leadTimes),
				medianReviewTimeMs: median(reviewTimes),
				medianDraftTimeMs: median(draftTimes),
				medianPrLines: median(prLines),
				firstPassApprovedPct: fb?.firstPassApprovedPct ?? null,
				avgCommentsPerPr: fb?.avgCommentsPerPr ?? null,
				medianReviewResponseMs: median(reviewResponseTimes),
				reviewCommentsTotal: given.total,
				reviewCommentsActedOn: given.resolved + given.addressed,
				reviewCommentsSettled: given.resolved + given.addressed + given.ignored,
				reviewCommentsActedOnPct: given.actedOnPct,
				reviewCommentsIgnored: given.ignored,
				openDraftPrs,
				openReviewPrs,
				staleOpenPrs
			},
			vel: {
				id: team.id,
				name: team.name,
				...(team.workspaceId ? { workspaceId: team.workspaceId } : {}),
				...(team.workspaceName ? { workspaceName: team.workspaceName } : {}),
				memberCount,
				prsCreated: velCreated,
				prsMerged: velMerged,
				mergedLines: velMergedLines,
				reviewsDone: velReviews,
				issuesCompleted: velIssues,
				...(teamAvgScoreSeries.length ? { avgScore: teamAvgScoreSeries, scoreWindowDays: trendScoreWindowDays } : {})
			}
		}
	})

	builtTeams.sort(
		(a, b) =>
			b.row.prsMerged - a.row.prsMerged ||
			(b.row.avgScore ?? -1) - (a.row.avgScore ?? -1) ||
			b.row.reviewsDone - a.row.reviewsDone ||
			a.row.name.localeCompare(b.row.name)
	)
	const teamBreakdown: DashboardTeamComparison[] = builtTeams.map((x) => x.row)
	const teamVelocity: DashboardTeamVelocity[] = builtTeams.map((x) => x.vel)

	// ---- 10. Assemble KPIs with previous-period deltas ----
	const prevPrsMerged = hasPrevCoverage && !input.snapshot.github.authoredTruncated ? prsMergedPrev.length : null
	const prevIssuesCompleted = hasPrevCoverage && !input.snapshot.linear.truncated ? issuesCompletedPrev : null
	const prevReviewsDone = hasPrevCoverage && !input.snapshot.github.reviewsTruncated ? reviewsInPrev.length : null
	const prevLeadMedian = hasPrevCoverage && !input.snapshot.github.authoredTruncated ? median(prevOpenToMergeDurations) : null
	const canComparePrevLines = hasPrevCoverage && !input.snapshot.github.authoredTruncated
	const buildCodeChangeStage = (
		inWin: DashboardPr[],
		prevWin: DashboardPr[],
		tsOf: (p: DashboardPr) => number
	): CodeChangeStageStats => {
		const additions = inWin.reduce((s, p) => s + p.additions, 0)
		const deletions = inWin.reduce((s, p) => s + p.deletions, 0)
		const changedFiles = inWin.reduce((s, p) => s + p.changedFiles, 0)
		const prevAdditions = canComparePrevLines ? prevWin.reduce((s, p) => s + p.additions, 0) : null
		const prevDeletions = canComparePrevLines ? prevWin.reduce((s, p) => s + p.deletions, 0) : null
		const points: CodeChangePoint[] = velocityPoints.map((pt) => ({
			startAt: pt.startAt,
			endAt: pt.endAt,
			label: pt.label,
			additions: 0,
			deletions: 0,
			net: 0
		}))
		for (const p of inWin) {
			const i = bucketIdx(tsOf(p))
			if (i >= 0) {
				points[i]!.additions += p.additions
				points[i]!.deletions += p.deletions
				points[i]!.net = points[i]!.additions - points[i]!.deletions
			}
		}
		return {
			prCount: inWin.length,
			additions,
			deletions,
			netLines: additions - deletions,
			totalLines: additions + deletions,
			prevAdditions,
			prevDeletions,
			prevNetLines: prevAdditions !== null && prevDeletions !== null ? prevAdditions - prevDeletions : null,
			changedFiles,
			avgAdditionsPerPr: inWin.length ? Math.round(additions / inWin.length) : null,
			avgDeletionsPerPr: inWin.length ? Math.round(deletions / inWin.length) : null,
			deletionRatioPct: pct(deletions, additions + deletions),
			points
		}
	}
	const codeChangesCreated = buildCodeChangeStage(prsCreatedInWin, prsCreatedPrev, (p) => p.createdAt)
	const codeChangesInReview = buildCodeChangeStage(prsInReviewInWin, prsInReviewPrev, (p) => prReviewEnteredAt(p) ?? p.createdAt)
	const codeChangesMerged = buildCodeChangeStage(prsMergedInWin, prsMergedPrev, (p) => p.mergedAt ?? p.updatedAt)

	return {
		scope: input.scope,
		days,
		generatedAt: now,
		warm: input.warm,
		refreshing: input.refreshing,
		developerFilter: {
			mode: devFilter.mode,
			selected: devFilter.selected,
			...(devFilter.selectedTeams?.length ? { selectedTeams: devFilter.selectedTeams } : {}),
			viewer: viewerLogin
		},
		developers,
		developerGroups,
		developerBreakdown,
		developerVelocity,
		teamBreakdown,
		teamVelocity,
		sources: {
			github: {
				ok: input.snapshot.github.ok,
				fetchedAt: input.snapshot.github.fetchedAt,
				error: input.snapshot.github.error
			},
			linear: {
				ok: input.snapshot.linear.ok,
				connected: input.snapshot.linear.connected,
				fetchedAt: input.snapshot.linear.fetchedAt,
				error: input.snapshot.linear.error
			},
			t3: {
				ok: input.snapshot.t3.ok,
				fetchedAt: input.snapshot.t3.fetchedAt,
				error: input.snapshot.t3.error
			}
		},
		kpis: {
			prsMerged: {
				value: prsMergedThroughput,
				delta: prevPrsMerged !== null ? prsMergedThroughput - prevPrsMerged : null,
				mergeRatePct: pct(prMergedCohort, prCreatedCount),
				resolvedMergeRatePct: pct(prMergedCohort, prMergedCohort + prClosedCohort),
				avgPrsPerIssue
			},
			issuesCompleted: {
				value: issuesCompletedInWin,
				delta: prevIssuesCompleted !== null ? issuesCompletedInWin - prevIssuesCompleted : null,
				openInFlow: issuesOpenInFlow,
				medianCycleMs: endToEndMedianMs
			},
			reviewsDone: {
				value: reviewsInWin.length,
				delta: prevReviewsDone !== null ? reviewsInWin.length - prevReviewsDone : null,
				mergedCount: reviewsMerged,
				mergedPct: pct(reviewsMerged, reviewsInWin.length),
				rounds: totalReviewRounds
			},
			ideasCreated: {
				value: ideaCreated,
				delta: prevIdeasCount !== null ? ideaCreated - prevIdeasCount : null,
				inRefinement: ideaRefinement,
				mergedCount: ideaMerged,
				mergedPct: pct(ideaMerged, ideaCreated)
			},
			prLeadTime: {
				medianMs: median(openToMergeDurations),
				prevMedianMs: prevLeadMedian,
				medianReviewMs: median(reviewToMergeDurations),
				avgAdditions,
				avgDeletions
			}
		},
		velocity: {
			granularity,
			points: velocityPoints,
			totals: {
				prsCreated: prCreatedCount,
				prsMerged: prsMergedThroughput,
				reviewsDone: reviewsInWin.length,
				additions: prsMergedInWin.reduce((s, p) => s + p.additions, 0),
				deletions: prsMergedInWin.reduce((s, p) => s + p.deletions, 0),
				avgMergedPerWeek: Number(((prsMergedThroughput / days) * 7).toFixed(1)),
				peakLabel,
				peakMerged
			}
		},
		issuesFunnel: {
			source: issuesFunnelSource,
			total: fAssigned,
			canceled: canceledFunnelCount,
			endToEndMedianMs,
			sankey: issuesSankey,
			cohorts: {
				all: allCohort,
				assigned: assignedCohort,
				ideas: ideasCohort
			}
		},
		prFunnel: {
			created: prCreatedCount,
			reachedReview: prReachedReviewCohort,
			merged: prMergedCohort,
			closedUnmerged: prClosedCohort,
			mergeRatePct: pct(prMergedCohort, prCreatedCount),
			resolvedMergeRatePct: pct(prMergedCohort, prMergedCohort + prClosedCohort),
			stackedPrs: stackedInWin,
			stackedPct: pct(stackedInWin, prsCreatedInWin.length),
			distinctIssues: distinctIssuesFromPrs,
			avgPrsPerIssue,
			draftToReviewMedianMs: prDraftMedian,
			reviewToMergeMedianMs: prReviewMedian,
			openToMergeMedianMs: median(openToMergeDurations),
			note: useExactPrCounts
				? `Exact GitHub totals shown; timing and stacking reflect the latest ${prsCreatedInWin.length} PRs`
				: null,
			sankey: prSankey
		},
		ideasFunnel: {
			created: ideaCreated,
			refinement: ideaRefinement,
			review: ideaReview,
			merged: ideaMerged,
			droppedOrSettled: ideaDropped,
			overallMergePct: pct(ideaMerged, ideaCreated),
			origins: {
				localThreads: ideaList.filter((x) => x.origin === 'local-thread').length,
				draftPrStacks: ideaList.filter((x) => x.origin === 'draft-pr-stack').length,
				linearIdeas: ideaList.filter((x) => x.origin === 'linear-idea').length
			},
			sankey: ideasSankey
		},
		reviews: {
			prsReviewed: reviewsInWin.length,
			totalRounds: totalReviewRounds,
			merged: reviewsMerged,
			open: reviewsOpen,
			closed: reviewsClosed,
			mergedPct: pct(reviewsMerged, reviewsInWin.length),
			verdicts: {
				approved: verdictApproved,
				changesRequested: verdictChanges,
				commented: verdictCommented
			},
			medianResponseMs: median(reviewResponseTimes),
			factoryAssisted: reviewFactoryAssisted,
			comments: givenComments
		},
		prFeedback: {
			...prFeedbackNow,
			prevAvgCommentsPerPr: prFeedbackPrev?.avgCommentsPerPr ?? null,
			prevFirstPassApprovedPct: prFeedbackPrev?.firstPassApprovedPct ?? null
		},
		issueTypes: {
			assigned: buildTypeSlices(assignedTypes),
			workedOn: buildTypeSlices(workedOnTypes)
		},
		prSizes: {
			total: prLineTotals.length,
			medianLines: median(prLineTotals),
			smallPct: pct(smallCount, prLineTotals.length),
			buckets: sizeBuckets
		},
		codeChanges: {
			...codeChangesMerged,
			granularity,
			stages: {
				created: codeChangesCreated,
				inReview: codeChangesInReview,
				merged: codeChangesMerged
			}
		},
		factory: {
			totalClosed: factoryClosedInWin.length,
			shipped: factoryShipped.length,
			open: factoryOpenCount,
			autoMerged: factoryShipped.filter((fi) => fi.mergedBy === 'factory').length,
			humanMerged: factoryShipped.filter((fi) => fi.mergedBy === 'person').length,
			verifiedDeploys: factoryShipped.filter((fi) => fi.deploy === 'verified').length,
			avgReviewRounds: factoryAvgRounds,
		},
		repoBreakdown
	}
}
