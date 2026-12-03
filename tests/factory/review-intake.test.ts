// Which PRs the Intake page lists for review and which start by themselves, read through the fake `gh`
// answering with the search recorded from a real repository (fixtures/record-gh.ts --reviews).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FAKE_GH, tempDir } from './fixtures/harness.ts'
import { annotateStacks, pickToStart, readReviewRequests, resolveStackForPr, type ReviewItem, type StartInput } from '../../.claude/skills/factory/app/review-intake.ts'
import type { ReviewIntake } from '../../.claude/skills/factory/app/settings.ts'

let dir: string
beforeEach(() => {
	dir = tempDir('review-intake-')
	process.env.FACTORY_GH = FAKE_GH
	process.env.FAKE_GH_REPLY = join(dir, 'reply.json')
	delete process.env.FAKE_GH_LOG
	delete process.env.FAKE_GH_PR
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const recorded = () => JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'gh', 'reviews-search.json'), 'utf8')).teams['team-1']

// A search node shaped as the recording's, for the cases the recording lacks.
const node = (number: number, author: string, requested: string[], isDraft = false) => ({
	number,
	title: `title ${number}`,
	url: `https://github.com/acme/api/pull/${number}`,
	createdAt: '2026-12-01T12:00:00Z',
	updatedAt: '2026-12-01T12:00:00Z',
	isDraft,
	headRefOid: 'd'.repeat(40),
	author: { login: author },
	reviewRequests: { nodes: requested.map((r) => ({ requestedReviewer: r.startsWith('@') ? { login: r.slice(1) } : { slug: r } })) }
})

test('the review list keeps PRs asking the login or a listed team, once each, oldest first, and drops the rest', async () => {
	const search = recorded()
	search.data.search.nodes.push(
		node(20001, 'person-5', ['team-2']),
		node(20002, 'person-5', ['team-1'], true),
		node(20003, 'person-2', ['team-1', '@person-2'])
	)
	// The direct search came back empty when recorded; one reply serves the direct and the team query alike.
	writeFileSync(join(dir, 'reply.json'), JSON.stringify({ 'search-reviews': { out: search } }))

	const items = await readReviewRequests('acme/api', 'person-2', ['team-1'])

	// Every recorded PR asks team-1, and each comes back from both searches.
	expect(items).toHaveLength(26)
	expect(items.map((i) => i.number)).not.toContainAnyValues([20001, 20002, 20003])
	expect(items[0]!.number).toBe(10046)
	expect(items.find((i) => i.number === 11018)!.via).toBe('team:team-1')
	// 11019 asks team-1 as well as the login; the direct request wins.
	expect(items.at(-1)).toEqual({
		key: '11019',
		ref: 'acme/api#11019',
		url: 'https://github.com/acme/api/pull/11019',
		title: 'title ID_1',
		state: 'open',
		labels: [],
		assignees: [],
		author: 'person-1',
		priority: null,
		project: null,
		blockedBy: [],
		createdAt: Date.parse('2026-12-01T11:35:10Z'),
		updatedAt: Date.parse('2026-12-01T11:50:06Z'),
		via: 'direct',
		head: 'ccccccccccccccccccccccccccccccccccccccc2',
		number: 11019,
		requested: [{ team: 'team-1' }, { login: 'person-2' }, { login: 'person-3' }, { login: 'person-4' }]
	})
})

// Only the fields pickToStart reads. The team request is the oldest, so a pick that ignored direct-first would take it.
const item = (number: number, via: ReviewItem['via'], createdAt: number) => ({ number, via, createdAt, url: `https://github.com/acme/api/pull/${number}` }) as ReviewItem
const ITEMS = [item(3, 'direct', 300), item(1, 'team:platform-team', 100), item(2, 'direct', 200)]

const pick = (intake: Partial<ReviewIntake>, rest: Partial<Omit<StartInput, 'intake'>> = {}) =>
	pickToStart({ items: ITEMS, intake: { auto: 'all', teams: ['platform-team'], cap: 5, ...intake }, busy: 0, open: new Set(), skips: [], ...rest }).map(
		(i) => i.number
	)

test('auto-start takes direct requests, then team ones under all, oldest first within each', () => {
	expect(pick({ auto: 'off' })).toEqual([])
	expect(pick({ auto: 'direct' })).toEqual([2, 3])
	expect(pick({ auto: 'all' })).toEqual([2, 3, 1])
})

test('auto-start fills only the slots busy review issues leave and passes over PRs that have an issue', () => {
	expect(pick({ cap: 2 }, { busy: 1 })).toEqual([2])
	expect(pick({ cap: 2 }, { busy: 2 })).toEqual([])
	expect(pick({}, { open: new Set(['https://github.com/acme/api/pull/2']) })).toEqual([3, 1])
})

test('a skip holds a PR back until a review request comes after it', () => {
	expect(pick({}, { skips: [{ pr: 2, at: 1000, lastRequestAt: null }] })).toEqual([3, 1])
	expect(pick({}, { skips: [{ pr: 2, at: 1000, lastRequestAt: 900 }] })).toEqual([3, 1])
	expect(pick({}, { skips: [{ pr: 2, at: 1000, lastRequestAt: 1100 }] })).toEqual([2, 3, 1])
})

const stacked = (number: number, baseRef: string, headRef: string, via: ReviewItem['via'], createdAt: number) =>
	({ number, baseRef, headRef, via, createdAt, url: `https://github.com/acme/api/pull/${number}` }) as ReviewItem

test('annotateStacks groups chained PRs bottom-up even when upper layers are older, and breaks cycles safely', () => {
	// Mirrors #10965 -> #10050 -> #10966 -> #10782 where upper layers (#10050, #10782) have older timestamps/numbers.
	const raw = [
		stacked(10050, 'b1', 'b2', 'direct', 100),
		stacked(10782, 'b3', 'b4', 'direct', 200),
		stacked(10965, 'main', 'b1', 'direct', 300),
		stacked(10966, 'b2', 'b3', 'direct', 400),
		stacked(10500, 'main', 'solo', 'direct', 150)
	]
	const out = annotateStacks(raw)
	expect(out.map((i) => i.number)).toEqual([10965, 10050, 10966, 10782, 10500])
	expect(out[0]!.stack).toEqual({ root: 10965, index: 1, total: 4, parent: null, prs: [10965, 10050, 10966, 10782] })
	expect(out[1]!.stack).toEqual({ root: 10965, index: 2, total: 4, parent: 10965, prs: [10965, 10050, 10966, 10782] })
	expect(out[3]!.stack).toEqual({ root: 10965, index: 4, total: 4, parent: 10966, prs: [10965, 10050, 10966, 10782] })
	expect(out[4]!.stack).toBeUndefined()

	// A cycle between two branches terminates cleanly without dropping either PR.
	const cyclic = annotateStacks([stacked(1, 'b2', 'b1', 'direct', 100), stacked(2, 'b1', 'b2', 'direct', 200)])
	expect(cyclic.map((i) => i.number)).toEqual([1, 2])
})

test('pickToStart starts stacked PRs bottom-up, promotes eligible ancestors of direct PRs, and does not deadlock on skipped parents', () => {
	const stack = [
		stacked(10050, 'b1', 'b2', 'direct', 100),
		stacked(10965, 'main', 'b1', 'team:platform-team', 300),
		stacked(10966, 'b2', 'b3', 'team:platform-team', 400),
		stacked(20000, 'main', 'other', 'direct', 250)
	]
	const run = (intake: Partial<ReviewIntake>, rest: Partial<Omit<StartInput, 'intake' | 'items'>> = {}) =>
		pickToStart({ items: stack, intake: { auto: 'all', teams: ['platform-team'], cap: 5, ...intake }, busy: 0, open: new Set(), skips: [], ...rest }).map(
			(i) => i.number
		)

	// Under `all`: #10965 (parent of direct #10050) is promoted ahead of #10050; #20000 (direct) beats team-only child #10966.
	expect(run({ auto: 'all', cap: 5 })).toEqual([10965, 10050, 20000, 10966])
	expect(run({ auto: 'all', cap: 2 })).toEqual([10965, 10050])
	// Under `direct`: team-only parent #10965 is ineligible, so direct #10050 still starts without deadlocking.
	expect(run({ auto: 'direct', cap: 5 })).toEqual([10050, 20000])
	// Skipping parent #10965 lets #10050 start normally.
	expect(run({ auto: 'all', cap: 2 }, { skips: [{ pr: 10965, at: 1000, lastRequestAt: null }] })).toEqual([10050, 20000])
})

test('resolveStackForPr finds the full bottom-up stack from any PR in the chain, excluding unrelated PRs by the same author', () => {
	const pr = (number: number, baseRef: string, headRef: string, createdAt: number, isDraft = false) => ({
		number,
		title: `PR ${number}`,
		url: `https://github.com/acme/api/pull/${number}`,
		isDraft,
		baseRef,
		headRef,
		createdAt,
		head: 'a'.repeat(40)
	})
	const authorPrs = [
		pr(10050, 'b1', 'b2', 100),
		pr(10782, 'b3', 'b4', 200),
		pr(10965, 'main', 'b1', 300),
		pr(10966, 'b2', 'b3', 400),
		pr(99999, 'main', 'unrelated', 50)
	]
	// Starting from the base PR (#10965) OR a middle/top PR (#10050, #10782) resolves the exact same bottom-up chain.
	for (const anchor of [10965, 10050, 10782]) {
		const chain = resolveStackForPr(anchor, authorPrs)
		expect(chain.map((p) => p.number)).toEqual([10965, 10050, 10966, 10782])
		expect(chain[0]!.stack).toEqual({ root: 10965, index: 1, total: 4, parent: null, prs: [10965, 10050, 10966, 10782] })
		expect(chain[3]!.stack).toEqual({ root: 10965, index: 4, total: 4, parent: 10966, prs: [10965, 10050, 10966, 10782] })
	}
	// An unrelated standalone PR resolves to itself with no stack metadata.
	const solo = resolveStackForPr(99999, authorPrs)
	expect(solo.map((p) => p.number)).toEqual([99999])
	expect(solo[0]!.stack).toBeUndefined()
})
