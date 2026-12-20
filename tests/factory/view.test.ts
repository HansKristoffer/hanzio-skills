import { describe, expect, test } from 'bun:test'
import type { DecisionRow, FindingRow, RunRow } from '../../.claude/skills/factory/app/db.ts'
import { deriveBrief, deriveStatus, type ReviewStatus, type WaitingInfo } from '../../.claude/skills/factory/app/view.ts'

const baseInput = () => ({
	state: 'open',
	outcome: null as string | null,
	stage: 'research' as const,
	threadGone: false,
	undelivered: false,
	stuck: false,
	decisions: [] as DecisionRow[],
	waiting: null,
	runs: [] as RunRow[],
	findings: [] as FindingRow[],
	prChecks: null as string | null,
	review: null as ReviewStatus | null
})

const makeRun = (over: Partial<RunRow>): RunRow => ({
	id: 'r_1',
	issue_id: 't1',
	stage: 'research',
	subject: null,
	state: 'done',
	thread_id: null,
	provider: 'anthropic',
	model: 'claude-sonnet-4-6',
	options: null,
	summary: null,
	head: null,
	result: null,
	started_at: 1000,
	ended_at: 2000,
	...over
})

const makeDecision = (over: Partial<DecisionRow>): DecisionRow => ({
	id: 'd_1',
	issue_id: 't1',
	kind: 'question',
	provisional: 0,
	question: 'Blue or green?',
	body: null,
	recommendation: 'Blue',
	options: '["Blue","Green"]',
	answer: null,
	answered_via: null,
	answered_from: null,
	delivery: null,
	asked_at: 5000,
	answered_at: null,
	head: null,
	round: null,
	superseded_by: null,
	...over
})

describe('deriveStatus', () => {
	test('a Support reply supersedes a wait without hiding outstanding questions or T3 requests', () => {
		const input = { ...baseInput(), stage: 'resolve' as const, supportReply: true,
			waiting: { on: 'reply', since: 500, until: null, who: [], overdue: false, note: 'Check the order', safetyNet: 'on' } as WaitingInfo }
		expect(deriveStatus(input)).toMatchObject({ group: 'needs', label: 'Check Support replies' })
		expect(deriveStatus({ ...input, worker: { running: false, status: 'completed', pendingRequestCount: 1 } }).actionLabel).toBe('Open request')
		expect(deriveStatus({ ...input, decisions: [makeDecision({})] }).label).toBe('1 question')
		expect(deriveStatus({ ...input, state: 'closed' }).group).toBe('done')
	})

	test('classifies open decisions, action labels, and blocking pause time', () => {
		const d = deriveStatus({
			...baseInput(),
			stage: 'plan',
			decisions: [
				makeDecision({ id: 'd_1', kind: 'question', asked_at: 4000 }),
				makeDecision({ id: 'd_2', kind: 'plan', question: 'Approve plan?', asked_at: 6000 })
			]
		})
		expect(d.group).toBe('needs')
		expect(d.tone).toBe('warn')
		expect(d.label).toBe('1 question, plan to approve')
		expect(d.detail).toBe('Paused')
		expect(d.since).toBe(4000)
		expect(d.actionLabel).toBe('Review plan')
		expect(d.attention).toBe(false)
	})

	test('classifies running stage, skipped stages, and open review findings', () => {
		const runs = [
			makeRun({ id: 'r_1', stage: 'research', state: 'done', started_at: 100, ended_at: 200 }),
			makeRun({ id: 'r_2', stage: 'implement', state: 'done', started_at: 300, ended_at: 400 }),
			makeRun({ id: 'r_3', stage: 'review', subject: 'pr', state: 'running', model: 'gpt-6-astra', started_at: 500, ended_at: null })
		]
		const findings: FindingRow[] = [
			{
				id: 'f_1',
				issue_id: 't1',
				run_id: 'r_3',
				subject: 'pr',
				severity: 'important',
				file: 'src/a.ts',
				line: 10,
				title: 'Race condition',
				text: 'Missing lock',
				outcome: null,
				outcome_note: null
			}
		]
		const d = deriveStatus({ ...baseInput(), stage: 'review', runs, findings, prChecks: 'failing' })
		expect(d.group).toBe('working')
		expect(d.tone).toBe('live')
		expect(d.running).toBe(true)
		expect(d.label).toBe('Review running')
		expect(d.detail).toBe('gpt-6-astra')
		expect(d.since).toBe(500)
		expect(d.attention).toBe(true)
		expect(d.stages.map((s) => [s.stage, s.state])).toEqual([
			['research', 'done'],
			['plan', 'skipped'],
			['implement', 'done'],
			['review', 'running'],
			['land', 'pending']
		])
		expect(d.stages[3]!.openFindings).toBe(1)
		expect(d.stages[3]!.importantFindings).toBe(1)
	})

	test('keeps plan review runs and plan findings in the Plan stage, not PR Review', () => {
		const runs = [
			makeRun({ id: 'r_1', stage: 'research', state: 'done', started_at: 100, ended_at: 200 }),
			makeRun({ id: 'r_2', stage: 'plan', state: 'done', started_at: 300, ended_at: 400 }),
			makeRun({ id: 'r_3', stage: 'review', subject: 'plan', state: 'done', started_at: 450, ended_at: 500 }),
			makeRun({ id: 'r_4', stage: 'plan', state: 'done', started_at: 550, ended_at: 600 })
		]
		const findings: FindingRow[] = [
			{
				id: 'f_plan',
				issue_id: 't1',
				run_id: 'r_3',
				subject: 'plan',
				severity: 'important',
				file: null,
				line: null,
				title: 'Fix SQL cutoff',
				text: 'Details',
				outcome: null,
				outcome_note: null,
				outcome_run: null
			}
		]
		const d = deriveStatus({ ...baseInput(), stage: 'plan', runs, findings })
		expect(d.stages.map((s) => [s.stage, s.state, s.runs, s.openFindings])).toEqual([
			['research', 'done', 1, 0],
			['plan', 'current', 3, 0],
			['implement', 'pending', 0, 0],
			['review', 'pending', 0, 0],
			['land', 'pending', 0, 0]
		])
	})

	test('classifies usage limits and waiting on GitHub review', () => {
		const lim = deriveStatus({
			...baseInput(),
			waiting: { on: 'limit', note: 'Provider quota', since: 1000, until: 9000, who: [], overdue: false, safetyNet: 'on' }
		})
		expect(lim.group).toBe('paused')
		expect(lim.label).toBe('Usage limit')
		expect(lim.until).toBe(9000)

		const wait = deriveStatus({
			...baseInput(),
			waiting: { on: 'review', note: null, since: 2000, until: null, who: ['@anna'], overdue: true, safetyNet: 'off: gh error' }
		})
		expect(wait.group).toBe('waiting')
		expect(wait.tone).toBe('warn')
		expect(wait.label).toBe('Waiting on review (overdue)')
		expect(wait.detail).toBe('@anna')
		expect(wait.alarm).toBe('Safety net off: gh error')
	})
})

describe('deriveStatus of a review issue', () => {
	const HEAD = 'a'.repeat(40)
	const round = (over: Partial<NonNullable<ReviewStatus['last']>>): NonNullable<ReviewStatus['last']> => ({
		round: 1,
		state: 'pending',
		head: HEAD,
		told_head: null,
		recommend: 'request-changes',
		blocking: 1,
		comments: 3,
		submitted_as: null,
		created_at: 3000,
		...over
	})
	// What `review saved` leaves: waiting on the PR's author, and long past any overdue limit.
	const onAuthor: WaitingInfo = { on: 'review', note: null, since: 3000, until: null, who: ['@someone-else'], overdue: false, safetyNet: 'on' }
	const status = (last: ReviewStatus['last']) => deriveStatus({ ...baseInput(), waiting: onAuthor, review: { running: null, last, unseen: null } })

	test('a native request needs a reply even during a run, while a saved GitHub draft keeps its submission action', () => {
		const worker = { running: true, status: 'running', pendingRequestCount: 1 }
		const input = { ...baseInput(), worker, waiting: onAuthor }
		const request = { group: 'needs', label: 'T3 request', actionLabel: 'Open request' }
		expect(deriveStatus({ ...input, stage: 'resolve' })).toMatchObject(request)
		expect(deriveStatus({ ...input, review: { running: { n: 1, since: 5000 }, last: null, unseen: null } })).toMatchObject(request)
		expect(deriveStatus({ ...input, review: { running: null, last: round({}), unseen: null } })).toMatchObject({
			group: 'needs', label: 'Submit your review', actionLabel: 'Submit review'
		})
		expect(deriveStatus({ ...input, state: 'closed' }).group).toBe('done')
	})

	test('a pending round asks the user to submit it, with what it recommends', () => {
		expect(status(round({}))).toMatchObject({
			group: 'needs',
			tone: 'warn',
			label: 'Submit your review',
			detail: 'Round 1 recommends request changes · 1 blocking · 3 comments',
			alarm: null
		})
	})

	test('a pending round flags a head that moved after it', () => {
		expect(status(round({ told_head: 'b'.repeat(40) })).alarm).toBe('New commits since this review')
		expect(status(round({ told_head: HEAD })).alarm).toBeNull()
	})

	test('a chat round waits on the user, not the author', () => {
		expect(status(round({ state: 'chat' }))).toMatchObject({
			group: 'needs',
			label: 'Review is in the thread',
			detail: 'Your pending draft on GitHub blocked saving it'
		})
	})

	test('a submitted or discarded round waits on the author by name', () => {
		expect(status(round({ state: 'submitted', submitted_as: 'CHANGES_REQUESTED' }))).toMatchObject({
			group: 'waiting',
			tone: 'idle',
			label: 'Waiting on @someone-else',
			detail: 'Round 1 requested changes'
		})
		expect(status(round({ state: 'discarded' })).detail).toBe('Round 1 discarded')
	})

	test('a waiting round shows that the author pushed since the review', () => {
		const pushed = { ...onAuthor, note: 'New commits since your review' }
		const d = deriveStatus({ ...baseInput(), waiting: pushed, review: { running: null, last: round({ state: 'submitted', submitted_as: 'APPROVED' }), unseen: null } })
		expect(d.detail).toBe('Round 1 approved · New commits since your review')
	})

	test('a stack review reports stack progress while running, aggregate pending reviews, and author wait once submitted', () => {
		const running = deriveStatus({
			...baseInput(),
			review: { running: { n: 1, since: 3000 }, last: round({}), unseen: null, stack: { total: 4, open: 4, reviewed: 2, pending: 2, chat: 0, blocking: 1, comments: 4, stale: false } }
		})
		expect(running).toMatchObject({ group: 'working', label: 'Reviewing stack (2/4)', since: 3000 })

		const pending = deriveStatus({
			...baseInput(),
			waiting: onAuthor,
			review: { running: null, last: round({}), unseen: null, stack: { total: 4, open: 3, reviewed: 3, pending: 2, chat: 0, blocking: 1, comments: 5, stale: true } }
		})
		expect(pending).toMatchObject({
			group: 'needs',
			tone: 'warn',
			label: 'Submit 2 reviews',
			detail: '4 PR stack · 1 blocking · 5 comments',
			alarm: 'New commits since a pending review'
		})

		const waiting = deriveStatus({
			...baseInput(),
			waiting: onAuthor,
			review: { running: null, last: round({ state: 'submitted', submitted_as: 'APPROVED' }), unseen: null, stack: { total: 3, open: 2, reviewed: 2, pending: 0, chat: 0, blocking: 0, comments: 0, stale: false } }
		})
		expect(waiting).toMatchObject({
			group: 'waiting',
			tone: 'idle',
			label: 'Waiting on @someone-else',
			detail: '2 of 3 PRs open in stack'
		})
	})
})

describe('deriveBrief', () => {
	test('flattens latest done results across research, plan, and implement', () => {
		const brief = deriveBrief([
			makeRun({ stage: 'research', result: JSON.stringify({ outcome: 'done', result: { asked: 'Fix timeout' } }) }),
			makeRun({
				stage: 'plan',
				result: JSON.stringify({
					outcome: 'done',
					result: { planned: 'Use cursor pagination', plan: '# Full plan', outline: ['Step 1'], criteria: ['Fast'], later: [{ title: 'UI polish', body: 'Refine loading state' }] }
				})
			}),
			makeRun({
				stage: 'implement',
				result: JSON.stringify({
					outcome: 'done',
					result: {
						built: 'Switched to cursor pagination',
						claims: [{ claim: 'Tests pass', evidence: 'bun test: 42 passed' }],
						tryIt: 'Run bun test',
						notChecked: ['Safari'],
						leftOut: ['Export CSV'],
						decisions: [{ decision: 'Page size 50', confidence: 'low' }]
					}
				})
			})
		])
		expect(brief.asked).toBe('Fix timeout')
		expect(brief.planned).toBe('Use cursor pagination')
		expect(brief.built).toBe('Switched to cursor pagination')
		expect(brief.plan).toBe('# Full plan')
		expect(brief.outline).toEqual(['Step 1'])
		expect(brief.criteria).toEqual(['Fast'])
		expect(brief.later).toEqual([{ title: 'UI polish', body: 'Refine loading state' }])
		expect(brief.claims).toEqual([{ claim: 'Tests pass', evidence: 'bun test: 42 passed' }])
		expect(brief.tryIt).toBe('Run bun test')
		expect(brief.notChecked).toEqual(['Safari'])
		expect(brief.leftOut).toEqual(['Export CSV'])
		expect(brief.decisions).toEqual([{ decision: 'Page size 50', confidence: 'low' }])
	})
})
