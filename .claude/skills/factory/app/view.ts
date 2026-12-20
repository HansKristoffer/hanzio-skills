// Derived view models and normalized API shapes shared by the web page and native clients.
import type { DecisionRow, EventRow, FindingRow, PrReviewRow, RoundRow, RunRow } from './db.ts'
import type { Measured } from './evidence.ts'
import { STAGES, type Stage } from './settings.ts'

export type IssueGroup = 'needs' | 'working' | 'waiting' | 'paused' | 'done'
export type StatusTone = 'warn' | 'bad' | 'live' | 'ok' | 'idle'
export type StageCellState = 'running' | 'failed' | 'findings' | 'current' | 'done' | 'skipped' | 'pending'

export type DerivedStage = {
	stage: Stage
	state: StageCellState
	runs: number
	failed: boolean
	openFindings: number
	importantFindings: number
	startedAt: number | null
	endedAt: number | null
}

export type DerivedStatus = {
	group: IssueGroup
	tone: StatusTone
	label: string
	detail: string | null
	since: number | null
	until: number | null
	alarm: string | null
	actionLabel: string
	running: boolean
	attention: boolean
	stages: DerivedStage[]
}

export type IssueBrief = {
	asked: string | null
	planned: string | null
	built: string | null
	plan: string | null
	outline: string[]
	criteria: string[]
	later: { title: string; body?: string; after?: string[] }[]
	claims: { claim: string; evidence: string }[]
	measured: Measured | null
	media: string | null
	tryIt: string | null
	notChecked: string[]
	leftOut: string[]
	decisions: { decision: string; confidence: string }[]
}

export type PublicEvent = {
	id: number
	issueId: string
	runId: string | null
	at: number
	kind: string
	text: string
}

export type PublicRound = {
	n: number
	startedAt: number
	startHead: string
	lastHead: string
	pushes: number
	endedAt: number | null
}

export type WaitingInfo = {
	on: string
	note: string | null
	since: number | null
	until: number | null
	who: string[]
	overdue: boolean
	safetyNet: string
}

const OUTCOME_LABELS: Record<string, string> = {
	shipped: 'Shipped',
	reviewed: 'Reviewed',
	'not-a-bug': 'Not a bug',
	duplicate: 'Duplicate',
	'already-fixed': 'Already fixed',
	dropped: 'Dropped'
}

const cap = (value: string) => (value ? value[0]!.toUpperCase() + value.slice(1) : '')
const plural = (n: number, singular: string, multiple = `${singular}s`) => `${n} ${n === 1 ? singular : multiple}`
const dotted = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ') || null

export function outcomeLabel(outcome: string | null | undefined) {
	if (!outcome) return 'Closed'
	return OUTCOME_LABELS[outcome] ?? cap(outcome.replaceAll('-', ' '))
}

export const publicEvent = (e: EventRow): PublicEvent => ({
	id: e.id,
	issueId: e.issue_id,
	runId: e.run_id,
	at: e.at,
	kind: e.kind,
	text: e.text
})

export const publicRound = (r: RoundRow): PublicRound => ({
	n: r.n,
	startedAt: r.started_at,
	startHead: r.start_head,
	lastHead: r.last_head,
	pushes: r.pushes,
	endedAt: r.ended_at
})

/** A stage's result. The service checked it against the stage's shape (results.ts) when the run reported it, so a
 * reader trusts it; a field added to a shape later is missing from older rows. */
export type StageResult = Record<string, any>

/** The `result` of the newest run of a stage that ended done with outcome `done`. */
export function latestResult(runs: RunRow[], stage: Stage, subject: 'plan' | 'pr' | null = null) {
	for (let i = runs.length - 1; i >= 0; i--) {
		const run = runs[i]!
		if (run.stage !== stage || run.subject !== subject || run.state !== 'done' || !run.result) continue
		const parsed = JSON.parse(run.result) as { outcome: string; result?: StageResult }
		if (parsed.outcome === 'done' && parsed.result) return { run, result: parsed.result }
	}
	return null
}

/** Flat summary extracted from the latest completed research, plan, implement, and review results. */
export function deriveBrief(runs: RunRow[]): IssueBrief {
	const research = latestResult(runs, 'research')?.result
	const plan = latestResult(runs, 'plan')?.result
	const impl = latestResult(runs, 'implement')?.result
	const review = latestResult(runs, 'review', 'pr')?.result
	return {
		asked: research?.asked || null,
		planned: plan?.planned || null,
		built: impl?.built || null,
		plan: plan?.plan || null,
		outline: plan?.outline ?? [],
		criteria: plan?.criteria ?? [],
		later: plan?.later ?? [],
		claims: impl?.claims ?? [],
		measured: impl?.measured ?? null,
		media: impl?.media || null,
		tryIt: impl?.tryIt || null,
		notChecked: [...new Set<string>([...(impl?.notChecked ?? []), ...(review?.notChecked ?? [])])],
		leftOut: impl?.leftOut ?? [],
		decisions: impl?.decisions ?? []
	}
}

export type DeriveStatusInput = {
	state: string
	outcome: string | null
	stage: Stage | 'resolve'
	threadGone: boolean
	supportReply?: boolean
	worker?: { running: boolean; status: string; pendingRequestCount?: number | null }
	undelivered: boolean
	stuck: boolean
	decisions: DecisionRow[]
	waiting: WaitingInfo | null
	runs: RunRow[]
	findings: FindingRow[]
	prChecks: string | null
	/** A review issue's rounds; null for a build issue. */
	review: ReviewStatus | null
}

/** What the board needs of a review issue's rounds. */
export type ReviewStatus = {
	closed?: 'merged' | 'closed'
	warning?: string | null
	/** The round the thread runs now, and since when; null between rounds. */
	running: { n: number; since: number } | null
	/** The latest saved round. */
	last: Pick<PrReviewRow, 'round' | 'state' | 'head' | 'told_head' | 'recommend' | 'blocking' | 'comments' | 'submitted_as' | 'created_at'> & { head_seen?: string | null } | null
	/** Why the service cannot see the pending review on GitHub; null when it can. */
	unseen: string | null
	/** Present when one review thread tracks a multi-PR stack. */
	stack?: {
		total: number
		open: number
		reviewed: number
		pending: number
		chat: number
		blocking: number
		comments: number
		stale: boolean
	}
}

const RECOMMENDS = { approve: 'approve', 'request-changes': 'request changes', comment: 'comment' }
const SUBMITTED = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented' }

/** Single source of truth for issue grouping, status tone, next-step label, CTA label, and stage strip. */
export function deriveStatus(input: DeriveStatusInput): DerivedStatus {
	const { state, outcome, stage, threadGone, undelivered, stuck, decisions, waiting, runs, findings, prChecks, review } = input
	const lastReview = review?.last ?? null
	const pendingReview = review?.stack ? review.stack.pending > 0 : lastReview?.state === 'pending'
	const openDecisions = decisions.filter((d) => d.answer === null && d.superseded_by === null)
	const pendingDelivery = decisions.filter((d) => d.answered_via === 'page' && d.delivery !== 'sent')
	const activeRun = runs.filter((r) => r.state === 'running').at(-1) ?? null
	const hasOpen = (kind: string) => openDecisions.some((d) => d.kind === kind)
	const attention = state === 'open' && (threadGone || undelivered || stuck || prChecks === 'failing' || hasOpen('blocked'))

	let actionLabel = hasOpen('plan')
		? 'Review plan'
		: hasOpen('merge')
			? 'Review & merge'
			: hasOpen('blocked')
				? 'Unblock'
				: openDecisions.length
					? 'Decide'
					: 'Open'

	let group: IssueGroup
	let tone: StatusTone
	let label: string
	let detail: string | null = null
	let since: number | null = null
	let until: number | null = null
	let alarm: string | null = null
	let running = false

	if (state !== 'open') {
		group = 'done'
		tone = outcome === 'shipped' || outcome === 'resolved' ? 'ok' : 'idle'
		label = outcomeLabel(outcome ?? state)
	} else if (review?.warning) {
		group = 'needs'
		tone = 'warn'
		label = review.warning
		detail = dotted(threadGone && 'Thread gone', review.stack?.open ? `${review.stack.open} PRs still open` : null)
	} else if (threadGone) {
		group = 'needs'
		tone = 'bad'
		label = 'Thread gone'
		detail = 'T3 Code cannot find its thread'
	} else if (undelivered) {
		group = 'needs'
		tone = 'bad'
		label = 'Message stuck'
		detail = 'Resume queue in T3 Code'
	} else if (stuck) {
		group = 'needs'
		tone = 'bad'
		label = 'Stuck'
		detail = 'No report after nudge'
	} else if (openDecisions.length) {
		const questions = openDecisions.filter((d) => d.kind === 'question').length
		const what = [
			questions ? plural(questions, 'question') : null,
			hasOpen('plan') ? 'plan to approve' : null,
			hasOpen('merge') ? 'merge to decide' : null,
			hasOpen('blocked') ? 'blocked' : null
		].filter(Boolean)
		group = 'needs'
		tone = hasOpen('blocked') ? 'bad' : 'warn'
		label = cap(what.join(', '))
		if (openDecisions.some((d) => !d.provisional)) {
			detail = 'Paused'
			since = Math.min(...openDecisions.map((d) => d.asked_at))
		} else {
			detail = 'Work goes on, merge waits'
		}
	} else if (pendingDelivery.length) {
		group = 'needs'
		tone = 'warn'
		label = 'Answer not delivered'
	} else if (input.worker?.pendingRequestCount && !pendingReview) {
		group = 'needs'
		tone = 'warn'
		label = 'T3 request'
		actionLabel = 'Open request'
	} else if (input.supportReply) {
		group = 'needs'
		tone = 'warn'
		label = 'Check Support replies'
	} else if (waiting && waiting.on === 'limit') {
		group = 'paused'
		tone = 'idle'
		label = 'Usage limit'
		detail = dotted(waiting.note, 'Resumes automatically')
		until = waiting.until
	} else if (review?.closed || review?.stack?.open === 0) {
		group = 'waiting'
		tone = 'idle'
		label = review.closed ? `PR ${review.closed}` : 'Stack finished'
	} else if (review?.running) {
		// A review issue has no runs: its thread does the round itself.
		group = 'working'
		tone = 'live'
		running = true
		label = review.stack ? `Reviewing stack (${review.stack.reviewed}/${review.stack.open})` : `Review round ${review.running.n} running`
		since = review.running.since
	} else if (review?.stack && review.stack.pending > 0) {
		group = 'needs'
		tone = 'warn'
		const pendingN = review.stack.pending
		label = pendingN === 1 ? 'Submit your review' : `Submit ${pendingN} reviews`
		actionLabel = pendingN === 1 ? 'Submit review' : 'Submit reviews'
		detail = dotted(
			`${review.stack.total} PR stack`,
			`${review.stack.blocking} blocking`,
			plural(review.stack.comments, 'comment'),
			review.stack.chat > 0 ? `${review.stack.chat} in thread` : null
		)
		since = lastReview?.created_at ?? null
		alarm = dotted(review.stack.stale && 'New commits since a pending review', review.unseen)
	} else if (review?.stack && review.stack.chat > 0) {
		group = 'needs'
		tone = 'warn'
		label = review.stack.chat === 1 ? 'Review is in the thread' : `${review.stack.chat} reviews in the thread`
		detail = dotted(`${review.stack.total} PR stack`, 'Your pending draft on GitHub blocked saving it')
		since = lastReview?.created_at ?? null
		alarm = dotted(review.stack.stale && 'New commits since a pending review', review.unseen)
	} else if (!review?.stack && lastReview?.state === 'pending') {
		group = 'needs'
		tone = 'warn'
		label = 'Submit your review'
		actionLabel = 'Submit review'
		detail = dotted(
			`Round ${lastReview.round} recommends ${RECOMMENDS[lastReview.recommend]}`,
			`${lastReview.blocking} blocking`,
			plural(lastReview.comments, 'comment')
		)
		since = lastReview.created_at
		const seen = lastReview.head_seen ?? lastReview.told_head
		alarm = dotted(seen && seen !== lastReview.head && 'New commits since this review', review?.unseen)
	} else if (!review?.stack && lastReview?.state === 'chat') {
		group = 'needs'
		tone = 'warn'
		label = 'Review is in the thread'
		detail = 'Your pending draft on GitHub blocked saving it'
		since = lastReview.created_at
	} else if (waiting && review) {
		// A review issue waits on the PR's author for as long as they take.
		group = 'waiting'
		tone = 'idle'
		label = `Waiting on ${waiting.who.join(', ') || 'the author'}`
		// The note says the author pushed after an approval or a discard, which starts no round by itself.
		detail = dotted(
			review.stack
				? `${review.stack.open} of ${review.stack.total} PRs open in stack`
				: lastReview &&
						`Round ${lastReview.round} ${lastReview.state === 'discarded' ? 'discarded' : lastReview.submitted_as ? SUBMITTED[lastReview.submitted_as] : 'submitted'}`,
			waiting.note
		)
		since = waiting.since
	} else if (waiting) {
		group = 'waiting'
		tone = waiting.overdue ? 'warn' : 'idle'
		label = (waiting.on === 'reply' ? 'Waiting for reply' : `Waiting on ${waiting.on}`) + (waiting.overdue ? ' (overdue)' : '')
		detail = dotted(waiting.who.length ? waiting.who.join(', ') : null, waiting.note)
		since = waiting.since
		until = waiting.until
		alarm = waiting.safetyNet !== 'on' ? `Safety net ${waiting.safetyNet}` : null
	} else if (stage === 'resolve') {
		running = input.worker?.running ?? false
		group = running ? 'working' : 'paused'
		tone = running ? 'live' : input.worker?.status === 'failed' ? 'bad' : 'idle'
		label = running ? 'Resolving ticket' : input.worker ? 'Last turn ' + input.worker.status : 'Worker status unknown'
	} else if (activeRun) {
		group = 'working'
		tone = 'live'
		running = true
		label = `${activeRun.subject === 'plan' ? 'Plan review' : cap(activeRun.stage)} running`
		detail = activeRun.model
		since = activeRun.started_at
	} else {
		group = 'paused'
		tone = 'idle'
		label = runs.length ? 'Between runs' : 'Starting'
	}

	if (stage === 'resolve') return { group, tone, label, detail, since, until, alarm, actionLabel, running, attention, stages: [] }

	const closed = state !== 'open'
	const at = outcome === 'shipped' ? STAGES.length : STAGES.indexOf(stage)
	const prFindings = findings.filter((f) => f.subject === 'pr' && f.severity !== 'pre-existing')
	const openFindingsCount = prFindings.filter((f) => f.outcome === null || f.outcome === 'upheld').length
	const importantFindingsCount = prFindings.filter((f) => f.severity === 'important' && (f.outcome === null || f.outcome === 'upheld')).length

	const stages: DerivedStage[] = STAGES.map((st, n) => {
		// Plan reviews belong to the Plan phase, never the post-Implement PR Review stage.
		const mine = runs.filter((r) => (r.stage === 'review' && r.subject === 'plan' ? 'plan' : r.stage) === st)
		const last = mine.at(-1) ?? null
		const isNow = n === at && !closed
		const isRun = !closed && last?.state === 'running'
		const isFail = last?.state === 'failed' && !isRun
		const isDone = (n < at && mine.length > 0) || (closed && outcome === 'shipped' && mine.length > 0) || mine.some((r) => r.state === 'done')
		const isSkip = n < at && mine.length === 0
		const revOpen = st === 'review' ? openFindingsCount : 0
		const revImportant = st === 'review' ? importantFindingsCount : 0
		let cellState: StageCellState = 'pending'
		if (isRun) cellState = 'running'
		else if (isFail) cellState = 'failed'
		else if (revOpen > 0 && (isNow || isDone)) cellState = 'findings'
		else if (isNow) cellState = 'current'
		else if (isDone) cellState = 'done'
		else if (isSkip) cellState = 'skipped'
		return {
			stage: st,
			state: cellState,
			runs: mine.length,
			failed: last?.state === 'failed',
			openFindings: revOpen,
			importantFindings: revImportant,
			startedAt: last?.started_at ?? null,
			endedAt: last?.ended_at ?? null
		}
	})

	return {
		group,
		tone,
		label,
		detail,
		since,
		until,
		alarm,
		actionLabel,
		running,
		attention,
		stages
	}
}
