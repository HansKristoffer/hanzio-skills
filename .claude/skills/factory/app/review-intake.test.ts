// Which PRs the Intake page lists for review and which start by themselves, read through the fake `gh`
// answering with the search recorded from a real repository (fixtures/record-gh.ts --reviews).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FAKE_GH, tempDir } from './fixtures/harness.ts'
import { pickToStart, readReviewRequests, type ReviewItem, type StartInput } from './review-intake.ts'
import type { ReviewIntake } from './settings.ts'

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
