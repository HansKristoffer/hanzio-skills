// Pure engineering statistics engine for the Factory Dashboard (#/dashboard).
// Zero I/O or SQLite calls: computes all KPIs, funnels, dwell times, review outcomes,
// velocity series, and issue-type distributions deterministically from cached snapshots.
import { prUrlKey } from './cockpit.ts'
import { extractLinearIds, type GitHubCockpitSnapshot, type LinearCockpitSnapshot } from './cockpit-sources.ts'
import type { T3CockpitSnapshot } from './t3mcp.ts'
import { scopeRepos, workspaceForScope, type ScopeSpec, type Workspace } from './workspaces.ts'

export const DASHBOARD_WINDOWS = [7, 14, 30, 90] as const
export type DashboardWindowDays = (typeof DASHBOARD_WINDOWS)[number]
export const DASHBOARD_SNAPSHOT_VERSION = 2

const DAY_MS = 24 * 60 * 60 * 1000
const RELEASE_BRANCH_RE = /^(main|master|develop|dev|staging|production|prod|release\/.+|hotfix\/.+)$/i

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
	type: DashboardReviewCommentType
	blocking: boolean
	reviewState: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | null
	resolved: boolean
}

export type DashboardPrReview = {
	at: number
	author: string
	state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
}

export type DashboardPr = {
	repo: string
	defaultBranch: string
	number: number
	url: string
	title: string
	state: 'open' | 'merged' | 'closed'
	isDraft: boolean
	baseRef: string
	headRef: string
	createdAt: number
	updatedAt: number
	mergedAt: number | null
	closedAt: number | null
	additions: number
	deletions: number
	changedFiles: number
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
	state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
}

export type DashboardReviewGiven = {
	repo: string
	number: number
	url: string
	title: string
	author: string
	prState: 'open' | 'merged' | 'closed'
	prCreatedAt: number
	prReadyAt: number | null
	prMergedAt: number | null
	myReviews: DashboardReviewEntry[]
}

export type DashboardLinearLabel = {
	name: string
	color: string | null
	group: string | null
}

export type DashboardLinearHistory = {
	at: number
	fromStateName: string | null
	fromStateType: string | null
	toStateName: string | null
	toStateType: string | null
	assignedToMe: boolean
}

export type DashboardLinearIssue = {
	id: string
	identifier: string
	teamKey: string
	title: string
	url: string
	stateName: string
	stateType: 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
	priority: string | null
	labels: DashboardLinearLabel[]
	assignedToMe: boolean
	createdByMe: boolean
	linkedPrUrls: string[]
	createdAt: number
	updatedAt: number
	startedAt: number | null
	completedAt: number | null
	canceledAt: number | null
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
	openPullRequestCount: number
	pullRequests: { repository: string; number: number; url: string; state: string }[]
}

export type DashboardFactoryIssue = {
	id: string
	repo: string
	title: string
	kind: 'bug' | 'feature' | null
	pipeline: 'build' | 'review'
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
		error: string | null
		login: string | null
		authoredPrs: DashboardPr[]
		authoredTruncated: boolean
		authoredTotalCount: number | null
		reviewsGiven: DashboardReviewGiven[]
		reviewsTruncated: boolean
		exactCounts?: Record<string, DashboardExactCounts>
	}
	linear: {
		ok: boolean
		connected: boolean
		fetchedAt: number | null
		error: string | null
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

export type FunnelStageStat = {
	key: string
	label: string
	count: number
	pctOfStart: number
	stepConversionPct: number | null
	currentlyHere: number
	timeMs: number | null
	timeSamples: number
	timeIncludesOngoing: boolean
	timeSharePct: number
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
	issuesCompleted: number
}

export type DashboardStatsResponse = {
	scope: ScopeSpec
	days: DashboardWindowDays
	generatedAt: number
	warm: boolean
	refreshing: boolean
	sources: {
		github: { ok: boolean; stale: boolean; fetchedAt: number | null; error: string | null; truncated: boolean }
		linear: { ok: boolean; stale: boolean; connected: boolean; fetchedAt: number | null; error: string | null; truncated: boolean }
		t3: { ok: boolean; stale: boolean; fetchedAt: number | null; error: string | null; truncated: boolean }
	}
	kpis: {
		prsMerged: {
			value: number
			prev: number | null
			delta: number | null
			mergeRatePct: number | null
			resolvedMergeRatePct: number | null
			avgPrsPerIssue: number | null
		}
		issuesCompleted: {
			value: number
			prev: number | null
			delta: number | null
			openInFlow: number
			medianCycleMs: number | null
		}
		reviewsDone: {
			value: number
			prev: number | null
			delta: number | null
			mergedCount: number
			mergedPct: number | null
			rounds: number
		}
		ideasCreated: {
			value: number
			prev: number | null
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
			issuesCompleted: number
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
		stages: FunnelStageStat[]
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
		openDraft: number
		openReview: number
		mergeRatePct: number | null
		resolvedMergeRatePct: number | null
		reviewRatePct: number | null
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
		stages: FunnelStageStat[]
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
	factory: {
		totalClosed: number
		shipped: number
		open: number
		autoMerged: number
		humanMerged: number
		verifiedDeploys: number
		avgReviewRounds: number | null
		medianCycleMs: number | null
		outcomes: { outcome: string; count: number }[]
	}
	repoBreakdown: { repo: string; prsCreated: number; prsMerged: number; reviewsDone: number }[]
}

export function normalizeDashboardDays(raw: unknown): DashboardWindowDays {
	const n = Number(raw)
	if (n === 7 || n === 14 || n === 30 || n === 90) return n
	return 14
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
	state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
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
		const target = input.scope.repo.toLowerCase()
		for (const ws of input.workspaces) {
			if (ws.repos.some((r) => r.toLowerCase() === target)) {
				for (const k of ws.linearTeams) teams.add(k.toUpperCase())
			}
		}
		for (const k of input.intakeRepoTeams?.get(target) ?? []) teams.add(k.toUpperCase())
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

function isStackedPr(pr: DashboardPr, authoredHeadsByRepo: Map<string, Set<string>>): boolean {
	if (!pr.baseRef || pr.baseRef === pr.defaultBranch) return false
	if (RELEASE_BRANCH_RE.test(pr.baseRef)) return false
	const heads = authoredHeadsByRepo.get(pr.repo)
	if (heads?.has(pr.baseRef)) return true
	// Targeting a non-default feature branch is also a stacked PR even if the base PR aged out of the window.
	return true
}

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
	const authoredPrs: DashboardPr[] = [
		...(input.github?.openPrs ?? []).map((p) => ({
			repo: p.repo,
			defaultBranch: p.defaultBranch,
			number: p.number,
			url: p.url,
			title: p.title,
			state: 'open' as const,
			isDraft: p.isDraft,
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
		prState: 'open',
		prCreatedAt: r.at,
		prReadyAt: null,
		prMergedAt: null,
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
		priority: i.priority,
		labels: i.labels.map((name) => ({ name, color: null, group: null })),
		assignedToMe: i.assignedToMe,
		createdByMe: false,
		linkedPrUrls: i.linkedPrUrls,
		createdAt: i.updatedAt,
		updatedAt: i.updatedAt,
		startedAt: i.stateType === 'started' || i.stateType === 'completed' ? i.updatedAt : null,
		completedAt: i.stateType === 'completed' ? (i.completedAt ?? i.updatedAt) : null,
		canceledAt: i.stateType === 'canceled' ? i.updatedAt : null,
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
		openPullRequestCount: t.pullRequests.filter((p) => p.state === 'open').length,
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
			authoredTotalCount: null,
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

/** Pure end-to-end statistics computation for the Factory Dashboard. */
export function computeDashboardStats(input: ComputeDashboardStatsInput): DashboardStatsResponse {
	const now = input.now ?? Date.now()
	const days = input.days
	const windowMs = days * DAY_MS
	const startAt = now - windowMs
	const prevStartAt = startAt - windowMs
	const hasPrevCoverage = input.warm && input.snapshot.lookbackDays >= days * 2
	const scopeReposSet = scopeRepos(input.scope, input.workspaces)
	const repoInScope = (repo: string | null | undefined) => {
		if (!scopeReposSet) return true
		return !!repo && scopeReposSet.has(repo.toLowerCase())
	}

	const allTeamKeys = [
		...new Set([
			...input.snapshot.linear.teams,
			...input.workspaces.flatMap((w) => w.linearTeams),
			...input.snapshot.linear.issues.map((i) => i.teamKey)
		])
	].map((k) => k.toUpperCase())

	// ---- Scope PRs, Reviews, T3 threads, Factory issues, and Linear issues ----
	const scopedPrs = input.snapshot.github.authoredPrs
		.filter((p) => repoInScope(p.repo))
		.map((p) => ({
			...p,
			repo: p.repo.toLowerCase(),
			linearIds: p.linearIds.length ? p.linearIds : extractLinearIds(`${p.title} ${p.headRef}`, allTeamKeys)
		}))

	const scopedReviews = input.snapshot.github.reviewsGiven
		.filter((r) => repoInScope(r.repo))
		.map((r) => ({ ...r, repo: r.repo.toLowerCase() }))

	const scopedThreads = input.snapshot.t3.threads.filter((t) => repoInScope(t.repo))
	const scopedFactoryAll = input.factoryIssues.filter((fi) => repoInScope(fi.repo))
	const scopedFactoryBuild = scopedFactoryAll.filter((fi) => fi.pipeline === 'build')
	const factoryReviewThreadIds = new Set(scopedFactoryAll.filter((fi) => fi.pipeline === 'review').map((fi) => fi.id))

	const scopeLinearTeams = inferScopeLinearTeams({
		scope: input.scope,
		workspaces: input.workspaces,
		intakeRepoTeams: input.intakeRepoTeams,
		scopedPrs,
		allTeamKeys
	})

	const scopedPrUrlSet = new Set(scopedPrs.map((p) => prUrlKey(p.url)))
	const prByUrl = new Map<string, DashboardPr>()
	const prsByLinearId = new Map<string, DashboardPr[]>()
	const authoredHeadsByRepo = new Map<string, Set<string>>()
	for (const p of scopedPrs) {
		prByUrl.set(prUrlKey(p.url), p)
		let heads = authoredHeadsByRepo.get(p.repo)
		if (!heads) {
			heads = new Set()
			authoredHeadsByRepo.set(p.repo, heads)
		}
		if (p.headRef) heads.add(p.headRef)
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
	for (const li of scopedLinearIssues) {
		linearById.set(li.identifier.toUpperCase(), li)
		for (const u of li.linkedPrUrls) linearByPrUrl.set(prUrlKey(u), li)
		for (const p of prsByLinearId.get(li.identifier.toUpperCase()) ?? []) {
			if (!linearByPrUrl.has(prUrlKey(p.url))) linearByPrUrl.set(prUrlKey(p.url), li)
		}
	}

	// ---- 1. PR Lifecycle Funnel & Throughput ----
	const prsCreatedInWin = scopedPrs.filter((p) => p.createdAt >= startAt && p.createdAt <= now)
	const prsMergedInWin = scopedPrs.filter((p) => p.state === 'merged' && (p.mergedAt ?? p.updatedAt) >= startAt && (p.mergedAt ?? p.updatedAt) <= now)
	const prsMergedPrev = scopedPrs.filter((p) => p.state === 'merged' && (p.mergedAt ?? p.updatedAt) >= prevStartAt && (p.mergedAt ?? p.updatedAt) < startAt)

	const exact = input.snapshot.github.exactCounts?.[String(days)]
	const useExactPrCounts = input.snapshot.github.authoredTruncated && !!exact

	const prCreatedCount = useExactPrCounts ? exact!.created : prsCreatedInWin.length
	const prMergedCohort = useExactPrCounts ? exact!.merged : prsCreatedInWin.filter((p) => p.state === 'merged').length
	const prClosedCohort = useExactPrCounts ? exact!.closed : prsCreatedInWin.filter((p) => p.state === 'closed').length
	const prOpenTotalCohort = Math.max(0, prCreatedCount - prMergedCohort - prClosedCohort)
	const prOpenDraftCohort = useExactPrCounts
		? Math.min(prOpenTotalCohort, exact!.draft)
		: prsCreatedInWin.filter((p) => p.state === 'open' && p.isDraft).length
	const prOpenReviewCohort = useExactPrCounts
		? Math.max(0, prOpenTotalCohort - prOpenDraftCohort)
		: prsCreatedInWin.filter((p) => p.state === 'open' && !p.isDraft).length
	const prReachedReviewRaw = prsCreatedInWin.filter(prReachedReview).length
	const prReachedReviewCohort = useExactPrCounts
		? Math.max(prMergedCohort, prCreatedCount - exact!.draft)
		: prReachedReviewRaw

	const stackedInWin = prsCreatedInWin.filter((p) => isStackedPr(p, authoredHeadsByRepo)).length

	// Count distinct work issues represented by created PRs (grouped by primary Linear ID or stack root).
	// Index all scoped PRs (not just current-window created PRs) so cross-window and previous-period stacks collapse accurately.
	const prIssueKeys = new Set<string>()
	const allPrByRepoHead = new Map<string, DashboardPr>()
	for (const p of scopedPrs) {
		if (p.headRef) allPrByRepoHead.set(`${p.repo}:${p.headRef}`, p)
	}
	const stackRootKey = (p: DashboardPr): string => {
		const seen = new Set<number>([p.number])
		let cur = p
		while (cur.baseRef && cur.baseRef !== cur.defaultBranch) {
			const parent = allPrByRepoHead.get(`${cur.repo}:${cur.baseRef}`)
			if (!parent || seen.has(parent.number)) break
			seen.add(parent.number)
			cur = parent
		}
		return `pr:${cur.repo}#${cur.number}`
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
		const inWin = r.myReviews.filter((e) => e.at >= startAt && e.at <= now)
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
		if (r.myReviews.some((e) => e.at >= prevStartAt && e.at < startAt)) {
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
	const reviewResponseTimes: number[] = []
	let reviewFactoryAssisted = 0
	for (const r of reviewsInWin) {
		if (input.factoryReviewedPrUrls.has(prUrlKey(r.pr.url))) reviewFactoryAssisted++
		const baseline = r.pr.prReadyAt ?? r.pr.prCreatedAt
		if (baseline > 0 && r.firstReviewAt >= baseline && r.firstReviewAt - baseline <= 30 * DAY_MS) {
			reviewResponseTimes.push(r.firstReviewAt - baseline)
		}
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
			const assignedHist = histSorted.find((h) => h.assignedToMe)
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

			if (reachedMerged && mergedAt !== null && mergedAt >= prevStartAt && mergedAt < startAt) {
				issuesCompletedPrev++
			}
			if (!activeInWindow) continue
			if (!li.assignedToMe && !assignedHist && linkedPrs.length === 0) continue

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
				assignedToMe: li.assignedToMe || !!assignedHist,
				workedOn: reachedStarted || linkedPrs.length > 0,
				isSelfIdea: li.createdByMe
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
	const fStarted = activeFunnelItems.filter((f) => f.reachedStarted).length
	const fReview = activeFunnelItems.filter((f) => f.reachedReview).length
	const fMerged = activeFunnelItems.filter((f) => f.reachedMerged).length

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

	const tAssignedTrans: number[] = []
	const tAssignedOngoing: number[] = []
	const tWorkTrans: number[] = []
	const tWorkOngoing: number[] = []
	const tReviewTrans: number[] = []
	const tReviewOngoing: number[] = []
	const tCycleCompleted: number[] = []

	for (const f of activeFunnelItems) {
		if (f.reachedStarted) {
			if (f.startedAt !== null && f.startedAt >= f.assignedAt) {
				tAssignedTrans.push(f.startedAt - f.assignedAt)
			}
		} else if (now >= f.assignedAt) {
			tAssignedOngoing.push(now - f.assignedAt)
		}

		if (f.reachedStarted) {
			if (f.reachedReview) {
				if (f.startedAt !== null && f.reviewAt !== null && f.reviewAt >= f.startedAt) {
					tWorkTrans.push(f.reviewAt - f.startedAt)
				}
			} else if (f.startedAt !== null && now >= f.startedAt) {
				tWorkOngoing.push(now - f.startedAt)
			}
		}

		if (f.reachedReview) {
			if (f.reachedMerged) {
				if (f.reviewAt !== null && f.mergedAt !== null && f.mergedAt >= f.reviewAt) {
					tReviewTrans.push(f.mergedAt - f.reviewAt)
				}
			} else if (f.reviewAt !== null && now >= f.reviewAt) {
				tReviewOngoing.push(now - f.reviewAt)
			}
		}

		if (f.reachedMerged && f.mergedAt !== null) {
			const base = f.startedAt ?? f.assignedAt
			if (f.mergedAt >= base) tCycleCompleted.push(f.mergedAt - base)
		}
	}

	const stepAssigned = calcStepTime(tAssignedTrans, tAssignedOngoing)
	const stepWork = calcStepTime(tWorkTrans, tWorkOngoing)
	const stepReview = calcStepTime(tReviewTrans, tReviewOngoing)
	const endToEndMedianMs = median(tCycleCompleted)
	const sumStepMs = (stepAssigned.ms ?? 0) + (stepWork.ms ?? 0) + (stepReview.ms ?? 0)
	const timeShare = (ms: number | null) => (ms !== null && sumStepMs > 0 ? Math.round((ms / sumStepMs) * 100) : 0)

	const issuesFunnelStages: FunnelStageStat[] = [
		{
			key: 'assigned',
			label: 'Assigned',
			count: fAssigned,
			pctOfStart: fAssigned > 0 ? 100 : 0,
			stepConversionPct: null,
			currentlyHere: activeFunnelItems.filter((f) => !f.reachedStarted).length,
			timeMs: stepAssigned.ms,
			timeSamples: stepAssigned.samples,
			timeIncludesOngoing: stepAssigned.ongoing,
			timeSharePct: timeShare(stepAssigned.ms)
		},
		{
			key: 'started',
			label: 'Started work',
			count: fStarted,
			pctOfStart: pct(fStarted, fAssigned) ?? 0,
			stepConversionPct: pct(fStarted, fAssigned),
			currentlyHere: activeFunnelItems.filter((f) => f.reachedStarted && !f.reachedReview).length,
			timeMs: stepWork.ms,
			timeSamples: stepWork.samples,
			timeIncludesOngoing: stepWork.ongoing,
			timeSharePct: timeShare(stepWork.ms)
		},
		{
			key: 'review',
			label: 'In review',
			count: fReview,
			pctOfStart: pct(fReview, fAssigned) ?? 0,
			stepConversionPct: pct(fReview, fStarted),
			currentlyHere: activeFunnelItems.filter((f) => f.reachedReview && !f.reachedMerged).length,
			timeMs: stepReview.ms,
			timeSamples: stepReview.samples,
			timeIncludesOngoing: stepReview.ongoing,
			timeSharePct: timeShare(stepReview.ms)
		},
		{
			key: 'merged',
			label: 'Merged',
			count: fMerged,
			pctOfStart: pct(fMerged, fAssigned) ?? 0,
			stepConversionPct: pct(fMerged, fReview),
			currentlyHere: fMerged,
			timeMs: endToEndMedianMs,
			timeSamples: tCycleCompleted.length,
			timeIncludesOngoing: false,
			timeSharePct: 0
		}
	]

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
	const prByRepoBranch = new Map<string, DashboardPr>()
	for (const p of scopedPrs) {
		if (p.headRef) prByRepoBranch.set(`${p.repo}:${p.headRef}`, p)
	}

	// Build a helper to test if a Linear issue was created by someone else (not an idea originated by viewer).
	const isExternalLinearTicket = (id: string): boolean => {
		const li = linearById.get(id.toUpperCase())
		if (li) return !li.createdByMe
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
				const hit = prByRepoBranch.get(`${th.repo.toLowerCase()}:${th.branch}`)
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
			if (lin && !lin.createdByMe) continue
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
			if (!li.createdByMe) continue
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
	const prevIdeasCount = hasPrevCoverage ? countIdeasInRange(prevStartAt, startAt, false, true).size : null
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
	const ideaSumMs = (ideaStep1 ?? 0) + (ideaStep2 ?? 0) + (ideaStep3 ?? 0)

	const ideasStages: FunnelStageStat[] = [
		{
			key: 'local_thread',
			label: 'Local thread',
			count: ideaCreated,
			pctOfStart: ideaCreated > 0 ? 100 : 0,
			stepConversionPct: null,
			currentlyHere: ideaList.filter((x) => !x.reachedRefinement && !x.dropped).length,
			timeMs: ideaStep1,
			timeSamples: ideaLocalToRef.length,
			timeIncludesOngoing: false,
			timeSharePct: ideaStep1 !== null && ideaSumMs > 0 ? Math.round((ideaStep1 / ideaSumMs) * 100) : 0
		},
		{
			key: 'refinement',
			label: 'Refinement',
			count: ideaRefinement,
			pctOfStart: pct(ideaRefinement, ideaCreated) ?? 0,
			stepConversionPct: pct(ideaRefinement, ideaCreated),
			currentlyHere: ideaList.filter((x) => x.reachedRefinement && !x.reachedReview && !x.dropped).length,
			timeMs: ideaStep2,
			timeSamples: ideaRefToRev.length,
			timeIncludesOngoing: false,
			timeSharePct: ideaStep2 !== null && ideaSumMs > 0 ? Math.round((ideaStep2 / ideaSumMs) * 100) : 0
		},
		{
			key: 'review_pr',
			label: 'Review PR',
			count: ideaReview,
			pctOfStart: pct(ideaReview, ideaCreated) ?? 0,
			stepConversionPct: pct(ideaReview, ideaRefinement),
			currentlyHere: ideaList.filter((x) => x.reachedReview && !x.reachedMerged && !x.dropped).length,
			timeMs: ideaStep3,
			timeSamples: ideaRevToMrg.length,
			timeIncludesOngoing: false,
			timeSharePct: ideaStep3 !== null && ideaSumMs > 0 ? Math.round((ideaStep3 / ideaSumMs) * 100) : 0
		},
		{
			key: 'merged',
			label: 'Merged',
			count: ideaMerged,
			pctOfStart: pct(ideaMerged, ideaCreated) ?? 0,
			stepConversionPct: pct(ideaMerged, ideaReview),
			currentlyHere: ideaMerged,
			timeMs: null,
			timeSamples: 0,
			timeIncludesOngoing: false,
			timeSharePct: 0
		}
	]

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
		const counts = { assigned: 0, ideas: 0, started: 0, review: 0, open: 0, merged: 0, closed: 0 }
		const links = new Map<string, number>()
		const entryTrans: number[] = []
		const entryOngoing: number[] = []
		const workTrans: number[] = []
		const workOngoing: number[] = []
		const revTrans: number[] = []
		const revOngoing: number[] = []
		const cycleSamples: number[] = []

		for (const w of items) {
			counts[w.origin]++
			if (!w.reachedStarted) {
				const dst = w.closed ? 'closed' : 'open'
				bumpLink(links, w.origin, dst)
				counts[dst]++
				if (!w.closed && w.trackEntryDwell && now >= w.entryAt) entryOngoing.push(now - w.entryAt)
			} else {
				bumpLink(links, w.origin, 'started')
				counts.started++
				if (w.trackEntryDwell && w.startedAt !== null && w.startedAt >= w.entryAt) {
					entryTrans.push(w.startedAt - w.entryAt)
				}
				if (!w.reachedReview) {
					const dst = w.closed ? 'closed' : 'open'
					bumpLink(links, 'started', dst)
					counts[dst]++
					if (!w.closed && w.startedAt !== null && now >= w.startedAt) workOngoing.push(now - w.startedAt)
				} else {
					bumpLink(links, 'started', 'review')
					counts.review++
					if (w.startedAt !== null && w.reviewAt !== null && w.reviewAt >= w.startedAt) {
						workTrans.push(w.reviewAt - w.startedAt)
					}
					const dst = w.reachedMerged ? 'merged' : w.closed ? 'closed' : 'open'
					bumpLink(links, 'review', dst)
					counts[dst]++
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
				{ id: 'assigned', label: 'Assigned', column: 0, value: counts.assigned, tone: 'assigned', timeMs: assignedWait.ms, timeLabel: 'wait', timeIncludesOngoing: assignedWait.ongoing },
				{ id: 'ideas', label: 'Ideas', column: 0, value: counts.ideas, tone: 'ideas', timeMs: ideasWait.ms, timeLabel: 'to start', timeIncludesOngoing: ideasWait.ongoing },
				{ id: 'started', label: 'Started work', column: 1, value: counts.started, tone: 'work', timeMs: workStep.ms, timeLabel: 'active', timeIncludesOngoing: workStep.ongoing },
				{ id: 'review', label: 'In review', column: 2, value: counts.review, tone: 'review', timeMs: revStep.ms, timeLabel: 'in review', timeIncludesOngoing: revStep.ongoing },
				{ id: 'open', label: 'Open', column: 3, value: counts.open, tone: 'open' },
				{ id: 'merged', label: 'Merged', column: 3, value: counts.merged, tone: 'merged', timeMs: cycleMs, timeLabel: 'cycle' },
				{ id: 'closed', label: 'Closed', column: 3, value: counts.closed, tone: 'closed' }
			],
			links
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
			assignedCount: counts.assigned,
			ideasCount: counts.ideas,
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
	const prLinks = new Map<string, number>()
	const prSankeyCounts = { created: 0, review: 0, open: 0, merged: 0, closed: 0 }
	if (!useExactPrCounts) {
		for (const p of prsCreatedInWin) {
			prSankeyCounts.created++
			if (!prReachedReview(p)) {
				const dst = p.state === 'closed' ? 'closed' : 'open'
				bumpLink(prLinks, 'created', dst)
				prSankeyCounts[dst]++
			} else {
				bumpLink(prLinks, 'created', 'review')
				prSankeyCounts.review++
				const dst = p.state === 'merged' ? 'merged' : p.state === 'closed' ? 'closed' : 'open'
				bumpLink(prLinks, 'review', dst)
				prSankeyCounts[dst]++
			}
		}
	} else {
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
	const idLinks = new Map<string, number>()
	const idCounts = { local_thread: 0, refinement: 0, review_pr: 0, open: 0, merged: 0, closed: 0 }
	for (const x of ideaList) {
		idCounts.local_thread++
		if (!x.reachedRefinement) {
			const dst = x.dropped ? 'closed' : 'open'
			bumpLink(idLinks, 'local_thread', dst)
			idCounts[dst]++
		} else {
			bumpLink(idLinks, 'local_thread', 'refinement')
			idCounts.refinement++
			if (!x.reachedReview) {
				const dst = x.dropped ? 'closed' : 'open'
				bumpLink(idLinks, 'refinement', dst)
				idCounts[dst]++
			} else {
				bumpLink(idLinks, 'refinement', 'review_pr')
				idCounts.review_pr++
				const dst = x.reachedMerged ? 'merged' : x.dropped ? 'closed' : 'open'
				bumpLink(idLinks, 'review_pr', dst)
				idCounts[dst]++
			}
		}
	}
	const ideasSankey = buildSankey(
		idCounts.local_thread,
		[
			{ id: 'local_thread', label: 'Local thread', column: 0, value: idCounts.local_thread, tone: 'ideas', timeMs: ideaStep1, timeLabel: 'to refine' },
			{ id: 'refinement', label: 'Refinement', column: 1, value: idCounts.refinement, tone: 'work', timeMs: ideaStep2, timeLabel: 'to review' },
			{ id: 'review_pr', label: 'Review PR', column: 2, value: idCounts.review_pr, tone: 'review', timeMs: ideaStep3, timeLabel: 'to merge' },
			{ id: 'open', label: 'Active', column: 3, value: idCounts.open, tone: 'open' },
			{ id: 'merged', label: 'Merged', column: 3, value: idCounts.merged, tone: 'merged' },
			{ id: 'closed', label: 'Settled', column: 3, value: idCounts.closed, tone: 'closed' }
		],
		idLinks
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
			issuesCompleted: 0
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
		if (i >= 0) velocityPoints[i]!.prsMerged++
	}
	for (const r of reviewsInWin) {
		const i = bucketIdx(r.firstReviewAt)
		if (i >= 0) velocityPoints[i]!.reviewsDone++
	}
	for (const f of activeFunnelItems) {
		if (!f.reachedMerged || !f.mergedAt || f.mergedAt < startAt || f.mergedAt > now) continue
		const i = bucketIdx(f.mergedAt)
		if (i >= 0) velocityPoints[i]!.issuesCompleted++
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
	const factoryOutcomes = ['shipped', 'not-a-bug', 'already-fixed', 'duplicate', 'dropped']
		.map((outcome) => ({ outcome, count: factoryClosedInWin.filter((fi) => fi.outcome === outcome).length }))
		.filter((o) => o.count > 0)
	const factoryCycleMs = median(
		factoryShipped.map((fi) => (fi.closedAt ?? fi.updatedAt) - fi.createdAt).filter((d) => d >= 0)
	)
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
			const revs = [...(p.humanReviews ?? [])].sort((a, b) => a.at - b.at)
			const comms = p.reviewComments ?? []
			const prBlockingComments = comms.filter((c) => c.blocking).length
			const hasChangesRequested = revs.some((r) => r.state === 'CHANGES_REQUESTED')
			const prHadBlocking = hasChangesRequested || prBlockingComments > 0

			const firstApprovedByAuthor = new Map<string, number>()
			let firstApprovedAt: number | null = null
			for (const r of revs) {
				if (r.state !== 'APPROVED') continue
				if (firstApprovedAt === null || r.at < firstApprovedAt) firstApprovedAt = r.at
				const authorKey = r.author.toLowerCase()
				if (authorKey && !firstApprovedByAuthor.has(authorKey)) firstApprovedByAuthor.set(authorKey, r.at)
			}

			const hadPreApprovalCommentRound =
				firstApprovedAt !== null &&
				revs.some((r) => {
					if (r.state !== 'COMMENTED') return false
					if (r.at < firstApprovedAt!) return true
					const authorApprovedAt = firstApprovedByAuthor.get(r.author.toLowerCase())
					return authorApprovedAt !== undefined && r.at < authorApprovedAt
				})

			if (prHadBlocking) {
				hadBlocking++
			} else if (firstApprovedAt !== null && !hadPreApprovalCommentRound) {
				if (comms.length === 0) cleanApproved++
				else approvedWithComments++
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

	// ---- 10. Assemble KPIs with previous-period deltas ----
	const prevPrsMerged = hasPrevCoverage && !useExactPrCounts ? prsMergedPrev.length : null
	const prevIssuesCompleted = hasPrevCoverage ? issuesCompletedPrev : null
	const prevReviewsDone = hasPrevCoverage && !input.snapshot.github.reviewsTruncated ? reviewsInPrev.length : null
	const prevLeadMedian = hasPrevCoverage ? median(prevOpenToMergeDurations) : null

	return {
		scope: input.scope,
		days,
		generatedAt: now,
		warm: input.warm,
		refreshing: input.refreshing,
		sources: {
			github: {
				ok: input.snapshot.github.ok,
				stale: !input.snapshot.github.ok && (input.snapshot.github.authoredPrs.length > 0 || input.snapshot.github.reviewsGiven.length > 0),
				fetchedAt: input.snapshot.github.fetchedAt,
				error: input.snapshot.github.error,
				truncated: input.snapshot.github.authoredTruncated || input.snapshot.github.reviewsTruncated
			},
			linear: {
				ok: input.snapshot.linear.ok,
				stale: !input.snapshot.linear.ok && input.snapshot.linear.issues.length > 0,
				connected: input.snapshot.linear.connected,
				fetchedAt: input.snapshot.linear.fetchedAt,
				error: input.snapshot.linear.error,
				truncated: input.snapshot.linear.truncated
			},
			t3: {
				ok: input.snapshot.t3.ok,
				stale: !input.snapshot.t3.ok && input.snapshot.t3.threads.length > 0,
				fetchedAt: input.snapshot.t3.fetchedAt,
				error: input.snapshot.t3.error,
				truncated: input.snapshot.t3.truncated
			}
		},
		kpis: {
			prsMerged: {
				value: prsMergedThroughput,
				prev: prevPrsMerged,
				delta: prevPrsMerged !== null ? prsMergedThroughput - prevPrsMerged : null,
				mergeRatePct: pct(prMergedCohort, prCreatedCount),
				resolvedMergeRatePct: pct(prMergedCohort, prMergedCohort + prClosedCohort),
				avgPrsPerIssue
			},
			issuesCompleted: {
				value: issuesCompletedInWin,
				prev: prevIssuesCompleted,
				delta: prevIssuesCompleted !== null ? issuesCompletedInWin - prevIssuesCompleted : null,
				openInFlow: issuesOpenInFlow,
				medianCycleMs: endToEndMedianMs
			},
			reviewsDone: {
				value: reviewsInWin.length,
				prev: prevReviewsDone,
				delta: prevReviewsDone !== null ? reviewsInWin.length - prevReviewsDone : null,
				mergedCount: reviewsMerged,
				mergedPct: pct(reviewsMerged, reviewsInWin.length),
				rounds: totalReviewRounds
			},
			ideasCreated: {
				value: ideaCreated,
				prev: prevIdeasCount,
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
				issuesCompleted: issuesCompletedInWin,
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
			stages: issuesFunnelStages,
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
			openDraft: prOpenDraftCohort,
			openReview: prOpenReviewCohort,
			mergeRatePct: pct(prMergedCohort, prCreatedCount),
			resolvedMergeRatePct: pct(prMergedCohort, prMergedCohort + prClosedCohort),
			reviewRatePct: pct(prReachedReviewCohort, prCreatedCount),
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
			stages: ideasStages,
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
			factoryAssisted: reviewFactoryAssisted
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
		factory: {
			totalClosed: factoryClosedInWin.length,
			shipped: factoryShipped.length,
			open: factoryOpenCount,
			autoMerged: factoryShipped.filter((fi) => fi.mergedBy === 'factory').length,
			humanMerged: factoryShipped.filter((fi) => fi.mergedBy === 'person').length,
			verifiedDeploys: factoryShipped.filter((fi) => fi.deploy === 'verified').length,
			avgReviewRounds: factoryAvgRounds,
			medianCycleMs: factoryCycleMs,
			outcomes: factoryOutcomes
		},
		repoBreakdown
	}
}
