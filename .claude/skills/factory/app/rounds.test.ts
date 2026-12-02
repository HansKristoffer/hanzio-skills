import { describe, expect, test } from 'bun:test'
import type { PrReviewRow } from './db.ts'
import type { ReviewState } from './gh.ts'
import { newCommitsSinceReview, nextStep, SETTLE_MS, type RoundInput } from './rounds.ts'

const T = Date.parse('2026-11-30T10:00:00Z')
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

const round = (over: Partial<PrReviewRow> = {}): PrReviewRow => ({
	id: 'r1',
	issue_id: 'i1',
	round: 1,
	head: 'aaa',
	since: null,
	review_id: 1,
	review_url: null,
	login: 'kim',
	recommend: 'comment',
	blocking: 0,
	comments: 2,
	state: 'submitted',
	submitted_as: 'CHANGES_REQUESTED',
	created_at: T - 60 * MIN,
	submitted_at: T,
	head_seen: null,
	head_seen_at: null,
	told_head: null,
	woke_for: null,
	...over
})

const open = (over: Partial<ReviewState> = {}): ReviewState => ({ state: 'OPEN', head: 'aaa', requested: [], requests: [], ...over })

const step = (input: Partial<RoundInput>) => nextStep({ last: round(), pr: open(), login: 'kim', teams: [], now: T, ...input })

// The service writes each step's patch back to the round before the next poll.
function poll(last: PrReviewRow, pr: ReviewState, now: number) {
	const result = step({ last, pr, now })
	return { result, last: { ...last, ...result.patch } }
}

describe('a re-request', () => {
	const at = iso(T + 1000)
	const kim = { login: 'kim' }
	const asked = open({ requested: [kim], requests: [{ at, reviewer: kim }] })

	test('wakes the thread once for a request newer than the submitted review, matching the login in any case', () => {
		expect(step({ pr: asked, login: 'Kim' })).toEqual({ action: 'wake-request', at, reviewer: kim, patch: { woke_for: `request:${at}` } })
		expect(step({ pr: asked, last: round({ woke_for: `request:${at}` }) }).action).toBe('none')
	})

	test.each([
		['the login is no longer requested', open({ requests: asked.requests })],
		['the request is older than the review', open({ requested: [kim], requests: [{ at: iso(T - 1000), reviewer: kim }] })],
		['someone else was asked', open({ requested: [{ login: 'lee' }], requests: [{ at, reviewer: { login: 'lee' } }] })]
	])('starts nothing when %s', (_, pr) => {
		expect(step({ pr }).action).toBe('none')
	})

	test('wakes for the newest of several requests', () => {
		const later = iso(T + 5000)
		const pr = open({ requested: [kim], requests: [{ at, reviewer: kim }, { at: later, reviewer: kim }] })
		expect(step({ pr, last: round({ woke_for: `request:${at}` }) })).toMatchObject({ action: 'wake-request', at: later })
	})

	test('counts a request to a team only when the project lists it', () => {
		const team = { team: 'platform-team' }
		const pr = open({ requested: [team], requests: [{ at, reviewer: team }] })
		expect(step({ pr, teams: ['platform-team'] })).toMatchObject({ action: 'wake-request', reviewer: team })
		expect(step({ pr, teams: ['web-team'] }).action).toBe('none')
	})
})

describe('a settled push after changes requested', () => {
	test('starts a check once the new head has stood for 30 minutes', () => {
		const pushed = open({ head: 'bbb' })

		const first = poll(round(), pushed, T)
		expect(first.result).toEqual({ action: 'none', patch: { head_seen: 'bbb', head_seen_at: T } })

		const early = poll(first.last, pushed, T + 29 * MIN)
		expect(early.result).toEqual({ action: 'none', patch: {} })

		const settled = poll(early.last, pushed, T + 31 * MIN)
		expect(settled.result).toEqual({ action: 'check-push', since: 'aaa', head: 'bbb', patch: {} })

		// The caller records the head after checking it, and the same head is never checked again.
		expect(step({ last: { ...settled.last, woke_for: 'head:bbb' }, pr: pushed, now: T + 60 * MIN }).action).toBe('none')
	})

	test('restarts the 30 minutes on a further push', () => {
		const first = poll(round(), open({ head: 'bbb' }), T)
		const again = poll(first.last, open({ head: 'ccc' }), T + 20 * MIN)
		expect(again.result.patch).toEqual({ head_seen: 'ccc', head_seen_at: T + 20 * MIN })

		expect(poll(again.last, open({ head: 'ccc' }), T + 31 * MIN).result.action).toBe('none')
		expect(poll(again.last, open({ head: 'ccc' }), T + 20 * MIN + SETTLE_MS).result).toMatchObject({ action: 'check-push', head: 'ccc' })
	})
})

describe('what a verdict lets start the next round', () => {
	const settled = open({ head: 'bbb' })
	const seen = { head_seen: 'bbb', head_seen_at: T - SETTLE_MS }
	const kim = { login: 'kim' }
	const reasked = (after: number) => open({ head: 'bbb', requested: [kim], requests: [{ at: iso(after + 1000), reviewer: kim }] })

	test.each([
		['approved', round({ ...seen, submitted_as: 'APPROVED' })],
		['discarded', round({ ...seen, state: 'discarded', review_id: null, submitted_as: null, submitted_at: null })]
	])('after %s, only a re-request starts it, and the page shows the new commits', (_, last) => {
		expect(step({ last, pr: settled }).action).toBe('none')
		expect(newCommitsSinceReview(last, 'bbb')).toBe(true)
		expect(step({ last, pr: reasked(last.submitted_at ?? last.created_at) }).action).toBe('wake-request')
	})

	test.each([
		['commented', round({ ...seen, submitted_as: 'COMMENTED' })],
		['chat', round({ ...seen, state: 'chat', review_id: null, submitted_as: null, submitted_at: null })]
	])('after %s, both a push and a re-request start it', (_, last) => {
		expect(step({ last, pr: settled }).action).toBe('check-push')
		expect(newCommitsSinceReview(last, 'bbb')).toBe(false)
		expect(step({ last, pr: reasked(last.submitted_at ?? last.created_at) }).action).toBe('wake-request')
	})

	test('a discarded round counts requests from when it began', () => {
		const last = round({ state: 'discarded', review_id: null, submitted_as: null, submitted_at: null, created_at: T })
		expect(step({ last, pr: reasked(T - 2000) }).action).toBe('none')
	})

	test('shows no new commits while the head stands where the review left it', () => {
		expect(newCommitsSinceReview(round({ submitted_as: 'APPROVED' }), 'aaa')).toBe(false)
	})
})

describe('a pending round', () => {
	const kim = { login: 'kim' }
	const pending = round({ state: 'pending', submitted_as: null, submitted_at: null })
	// A request waiting alongside the push shows the pending round never wakes the thread.
	const pushed = (head: string) => open({ head, requested: [kim], requests: [{ at: iso(T), reviewer: kim }] })

	test('tells the thread once per new head, then asks for a redo once the head stands for the settle time', () => {
		const told = poll(pending, pushed('bbb'), T)
		expect(told.result).toEqual({ action: 'tell-pending', head: 'bbb', patch: { head_seen: 'bbb', head_seen_at: T, told_head: 'bbb' } })

		expect(poll(told.last, pushed('bbb'), T + SETTLE_MS - 1).result.action).toBe('none')
		expect(poll(told.last, pushed('bbb'), T + SETTLE_MS).result).toEqual({ action: 'redo-pending', since: 'aaa', head: 'bbb', patch: {} })
		// The caller marks the head it acted on, so the redo is asked for once.
		expect(poll({ ...told.last, woke_for: 'head:bbb' }, pushed('bbb'), T + 2 * SETTLE_MS).result.action).toBe('none')
		expect(poll({ ...told.last, woke_for: 'kept:bbb' }, pushed('bbb'), T + 2 * SETTLE_MS).result.action).toBe('none')
		expect(poll(told.last, pushed('ccc'), T + 2 * SETTLE_MS).result).toMatchObject({ action: 'tell-pending', head: 'ccc' })
	})

	test('a further push restarts the settle time before a redo', () => {
		const first = poll(pending, pushed('bbb'), T)
		const second = poll(first.last, pushed('ccc'), T + SETTLE_MS - 1)
		expect(second.result).toMatchObject({ action: 'tell-pending', head: 'ccc' })
		expect(poll(second.last, pushed('ccc'), T + SETTLE_MS + 1).result.action).toBe('none')
		expect(poll(second.last, pushed('ccc'), T + 2 * SETTLE_MS - 1).result.action).toBe('redo-pending')
	})

	test('stays quiet while the head has not moved', () => {
		expect(step({ last: pending, pr: pushed('aaa') })).toEqual({ action: 'none', patch: {} })
	})
})

test.each([
	['MERGED', 'merged'],
	['CLOSED', 'closed']
] as const)('a %s pull request closes the issue', (state, as) => {
	expect(step({ pr: open({ state, head: 'bbb' }) })).toEqual({ action: 'close', as, patch: {} })
})
