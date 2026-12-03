import { afterEach, describe, expect, test } from 'bun:test'
import { matchNoteForAliases, notesByAliasOf, NOTE_MAX, type CockpitResponse, type StandupResponse, type StoredNoteRecord } from '../../.claude/skills/factory/app/cockpit.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'

const PR_ALIAS = 'pr:acme/app#101'
const LINEAR_ALIAS = 'linear:TEAM-42'

function noteRows(home: string) {
	const db = openDatabase(home)
	try {
		return db.query('select alias_key, group_id, body, updated_by from cockpit_notes order by alias_key').all() as {
			alias_key: string
			group_id: string
			body: string
			updated_by: string
		}[]
	} finally {
		db.close()
	}
}

describe('cockpit notes: matching', () => {
	const row = (aliasKey: string, groupId: string, body: string, updatedAt: number): StoredNoteRecord => ({ aliasKey, groupId, body, updatedAt, updatedBy: 'you' })

	test('a piece of work shows the newest note stored under any of its aliases', () => {
		const notes = notesByAliasOf([row('thread:env:t1', 'g1', 'older, from the thread', 10), row(LINEAR_ALIAS, 'g2', 'newer, from the ticket', 20)])
		expect(matchNoteForAliases(['thread:env:t1', LINEAR_ALIAS, PR_ALIAS], notes)).toEqual({ body: 'newer, from the ticket', updatedAt: 20, updatedBy: 'you' })
		expect(matchNoteForAliases(['thread:env:t1'], notes)?.body).toBe('older, from the thread')
		expect(matchNoteForAliases([PR_ALIAS], notes)).toBeNull()
	})
})

describe('cockpit notes: on the page', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = null
		lin = null
		t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	function replyPr(harness: Harness) {
		const empty = { pageInfo: { hasNextPage: false }, nodes: [] }
		harness.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4700, resetAt: '2026-12-03T00:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									number: 101,
									url: 'https://github.com/acme/app/pull/101',
									title: 'TEAM-42 checkout fix',
									body: '',
									isDraft: false,
									baseRefName: 'main',
									headRefName: 'feat/team-42',
									headRefOid: 'a'.repeat(40),
									createdAt: '2026-12-02T08:00:00Z',
									updatedAt: '2026-12-02T10:00:00Z',
									reviewDecision: 'REVIEW_REQUIRED',
									mergeStateStatus: 'BLOCKED',
									mergeable: 'MERGEABLE',
									isInMergeQueue: false,
									viewerCanUpdateBranch: false,
									autoMergeRequest: null,
									repository: {
										nameWithOwner: 'acme/app',
										defaultBranchRef: { name: 'main' },
										squashMergeAllowed: true,
										mergeCommitAllowed: false,
										rebaseMergeAllowed: false,
										viewerDefaultMergeMethod: 'SQUASH',
										deleteBranchOnMerge: true
									},
									commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
									reviewRequests: { nodes: [] },
									latestOpinionatedReviews: { nodes: [] },
									reviews: { nodes: [] },
									reviewThreads: { nodes: [] }
								}
							]
						}
					}
				}
			},
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4699 }, search: empty } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4698 }, search: empty } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4697 }, search: empty } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4696 }, search: { issueCount: 0, nodes: [] } } } }
		})
	}

	async function withOnePr() {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Checkout fix',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			]
		})
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		replyPr(h)
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		return h
	}

	const workItem = async (harness: Harness) => {
		const data = (await harness.call('GET', '/api/cockpit')).body as CockpitResponse
		const all = [...data.buckets.react, ...data.buckets.wrapup, ...data.buckets.motion, ...data.buckets.waiting, ...data.buckets.pickup]
		return all.find((w) => w.key === LINEAR_ALIAS)!
	}

	test('a note shows on the row and in Standup, is replaced whole, and is removed by an empty one', async () => {
		const harness = await withOnePr()
		const item = await workItem(harness)
		expect(item.note).toBeNull()
		expect(item.aliases).toEqual(expect.arrayContaining([LINEAR_ALIAS, PR_ALIAS]))

		const saved = await harness.call('POST', '/api/cockpit/note', { aliases: item.aliases, body: '  Ask Anna which plan the trial starts on.\r\nBefore Friday.  ' })
		expect(saved.status).toBe(200)
		expect(saved.body.note).toMatchObject({ body: 'Ask Anna which plan the trial starts on.\nBefore Friday.', updatedBy: 'you' })
		expect(saved.body.replaced).toBeNull()
		expect((await workItem(harness)).note?.body).toBe('Ask Anna which plan the trial starts on.\nBefore Friday.')

		const standup = (await harness.call('GET', '/api/cockpit/standup?window=24h')).body as StandupResponse
		const allStandup = [
			...standup.sections.blocked,
			...standup.sections.shipped,
			...standup.sections.progressed,
			...standup.sections.upNextWork,
			...standup.sections.carriedOver
		]
		const row = allStandup.find((r) => r.key === LINEAR_ALIAS)!
		expect(row.note?.body).toBe('Ask Anna which plan the trial starts on.\nBefore Friday.')
		expect(row.aliases).toEqual(item.aliases)

		// Saved from a row that only knows the PR: the note keeps the aliases it had, as one group.
		const replaced = await harness.call('POST', '/api/cockpit/note', { aliases: [PR_ALIAS], body: 'Anna said the Team plan.' })
		expect(replaced.body.replaced).toBe('Ask Anna which plan the trial starts on.\nBefore Friday.')
		const rows = noteRows(harness.home)
		expect(rows.map((r) => r.alias_key)).toEqual(expect.arrayContaining([LINEAR_ALIAS, PR_ALIAS]))
		expect(new Set(rows.map((r) => r.group_id)).size).toBe(1)
		expect(new Set(rows.map((r) => r.body))).toEqual(new Set(['Anna said the Team plan.']))

		const removed = await harness.call('POST', '/api/cockpit/note', { aliases: [LINEAR_ALIAS], body: '' })
		expect(removed.body.note).toBeNull()
		expect(noteRows(harness.home)).toEqual([])
		expect((await workItem(harness)).note).toBeNull()
	})

	test('a note over the limit, or without a piece of work, is refused', async () => {
		const harness = await withOnePr()
		const long = await harness.call('POST', '/api/cockpit/note', { aliases: [LINEAR_ALIAS], body: 'x'.repeat(NOTE_MAX + 1) })
		expect(long.status).toBe(400)
		expect(long.body.error).toContain(`at most ${NOTE_MAX} characters`)
		expect((await harness.call('POST', '/api/cockpit/note', { aliases: [LINEAR_ALIAS], body: 'x'.repeat(NOTE_MAX) })).status).toBe(200)
		expect((await harness.call('POST', '/api/cockpit/note', { aliases: [], body: 'x' })).status).toBe(400)
		expect((await harness.call('POST', '/api/cockpit/note', { body: 'x' })).status).toBe(400)
		expect((await harness.call('POST', '/api/cockpit/note', { issue: 'no-such-thread', body: 'x' })).status).toBe(404)
	})

	test('after a sync a note is filed under the aliases its work has gained', async () => {
		const harness = await withOnePr()
		// Written when the work was only a ticket.
		await harness.call('POST', '/api/cockpit/note', { aliases: [LINEAR_ALIAS], body: 'Waiting for the design.' })
		expect(noteRows(harness.home).map((r) => r.alias_key)).toEqual([LINEAR_ALIAS])

		await harness.call('POST', '/api/cockpit/refresh', { force: true })
		const rows = noteRows(harness.home)
		expect(rows.map((r) => r.alias_key)).toEqual(expect.arrayContaining([LINEAR_ALIAS, PR_ALIAS]))
		expect(new Set(rows.map((r) => r.group_id)).size).toBe(1)
	})
})

describe('cockpit notes: the factory thread of an issue', () => {
	let h: Harness | null = null
	afterEach(() => {
		h?.close()
		h = null
	})

	test('a thread reads and replaces the note of its issue, and the page and the status show it', async () => {
		h = setup()
		const work = scratchRepo(h.dir).work
		const t1 = h.as('t1')
		await t1('POST', '/api/issue/start', { cwd: work, title: 'Exports time out' })

		expect((await t1('POST', '/api/issue/note', {})).body).toEqual({ note: null })

		// The user writes it on the issue's page.
		const fromPage = await h.call('POST', '/api/cockpit/note', { issue: 't1', body: 'Ask Ben which accounts time out.' })
		expect(fromPage.body.note).toMatchObject({ body: 'Ask Ben which accounts time out.', updatedBy: 'you' })
		expect((await t1('POST', '/api/issue/note', {})).body.note).toMatchObject({ body: 'Ask Ben which accounts time out.', updatedBy: 'you' })
		expect((await t1('POST', '/api/issue/status', {})).body.note.body).toBe('Ask Ben which accounts time out.')
		expect((await h.call('GET', '/api/issues/t1')).body.note.body).toBe('Ask Ben which accounts time out.')

		// The thread replaces it, and is told what it replaced.
		const fromThread = await t1('POST', '/api/issue/note', { text: 'Ben: only accounts over 50k rows. Fix is in review.' })
		expect(fromThread.status).toBe(200)
		expect(fromThread.body.replaced).toBe('Ask Ben which accounts time out.')
		expect(fromThread.body.note).toMatchObject({ body: 'Ben: only accounts over 50k rows. Fix is in review.', updatedBy: 'thread' })

		// The issue's timeline keeps both, so a replaced note can still be read.
		const events = ((await h.call('GET', '/api/issues/t1')).body.events as { kind: string; text: string }[]).filter((e) => e.kind === 'note').map((e) => e.text)
		expect(events).toEqual(['Note: Ask Ben which accounts time out.', 'Note by the thread: Ben: only accounts over 50k rows. Fix is in review.'])

		// The Cockpit row of the issue shows the same note.
		const cockpit = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const all = [...cockpit.buckets.react, ...cockpit.buckets.wrapup, ...cockpit.buckets.motion, ...cockpit.buckets.waiting, ...cockpit.buckets.pickup]
		expect(all.find((w) => w.factoryIssueId === 't1')?.note).toMatchObject({ updatedBy: 'thread' })

		expect((await t1('POST', '/api/issue/note', { text: 'x'.repeat(NOTE_MAX + 1) })).status).toBe(400)
		expect((await t1('POST', '/api/issue/note', { text: '' })).body.note).toBeNull()
		expect((await t1('POST', '/api/issue/note', {})).body).toEqual({ note: null })

		// Another thread has no issue, so no note to read.
		expect((await h.as('t2')('POST', '/api/issue/note', {})).status).toBe(404)
	})
})
