// Review intake in the service: which projects it polls for review requests, what a poll starts under each
// project's `reviewPipeline.intake`, the busy cap, Skip, and the machine-only intake setting. A poll runs through
// the Intake page's Refresh, which is the 10-minute loop's own pass.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { pushFile, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import type { ReviewIntake } from '../../.claude/skills/factory/app/settings.ts'

setDefaultTimeout(30_000)

const REPO = 'acme/api'
const ME = 'factory-user'
const TEAM = 'platform-team'
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`
let h: Harness
let repo: ReturnType<typeof scratchRepo>

beforeEach(() => {
	h = setup()
	repo = scratchRepo(h.dir)
	// A T3 Code project on the checkout, and no factory issue in it yet.
	h.projects([{ id: 'p1', title: 'api', root: repo.work }])
})
afterEach(() => h.close())

/** A search hit as GitHub's GraphQL search returns it, asking the login (`@`) or a team. Lower numbers are older. */
const hit = (
	number: number,
	asks: string,
	branches?: { baseRefName: string; headRefName: string },
	reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'
) => ({
	number,
	title: `PR ${number}`,
	url: prUrl(number),
	createdAt: new Date(Date.UTC(2026, 10, 1, number % 100)).toISOString(),
	updatedAt: '2026-12-01T12:00:00Z',
	isDraft: false,
	headRefOid: 'd'.repeat(40),
	...branches,
	...(reviewDecision && { reviewDecision }),
	author: { login: 'someone-else' },
	reviewRequests: { nodes: [{ requestedReviewer: asks === '@' ? { login: ME } : { slug: asks } }] }
})

/** GitHub as the poll reads it: one answer serves the direct search and the team search, and `requestedAt` is when
 * the login was last asked on every PR. */
function github(hits: ReturnType<typeof hit>[], requestedAt = Date.now() - 60 * 60 * 1000) {
	const asked = { requestedReviewer: { login: ME } }
	h.gh.replies({
		'search-reviews': { out: { data: { search: { nodes: hits } } } },
		'review-state': {
			out: {
				data: {
					repository: {
						pullRequest: {
							state: 'OPEN',
							headRefOid: 'd'.repeat(40),
							reviewRequests: { nodes: [asked] },
							timelineItems: { nodes: [{ createdAt: new Date(requestedAt).toISOString(), ...asked }] }
						}
					}
				}
			}
		},
		view: { out: { title: 'from gh', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } }
	})
}

const TWO_DIRECT_ONE_TEAM = [hit(11, '@'), hit(12, '@'), hit(13, TEAM)]

const setIntake = (intake: Partial<ReviewIntake>) => h.call('PUT', `/api/settings/repo:${REPO}`, { reviewPipeline: { intake: { teams: [TEAM], ...intake } } })
const poll = () => h.call('GET', '/api/intake/reviews?refresh=1')
/** The PRs the service started review threads for, in start order. */
const started = () =>
	h
		.calls()
		.filter((c) => c.args[1] === 'start')
		.map((c) => Number(c.stdin!.match(/^PR: \S+\/pull\/(\d+)$/m)![1]))
const searches = () => h.gh.calls().filter((c) => c.args.some((a) => a.includes('search(')))

/** An open review issue on a PR outside the search, busy (a round runs) or waiting on its author (round 1 submitted). */
function reviewIssue(busy: boolean) {
	const now = Date.now()
	h.server.db
		.query(
			`insert into issues (id, title, repo, root, source, pr_url, settings, pipeline, round_started_at, created_at, updated_at)
			values ('review-1', 'Earlier review', $repo, $root, $pr, $pr, '{}', 'review', $started, $now, $now)`
		)
		.run({ repo: REPO, root: repo.work, pr: prUrl(50), started: busy ? now : null, now })
	if (busy) return
	h.server.db
		.query(
			`insert into pr_reviews (id, issue_id, pr_url, round, head, login, recommend, blocking, comments, state, submitted_as, created_at)
			values ('round-1', 'review-1', $pr, 1, $head, $me, 'comment', 0, 1, 'submitted', 'COMMENTED', $now)`
		)
		.run({ pr: prUrl(50), head: 'e'.repeat(40), me: ME, now })
}

test('a project without review intake is never polled', async () => {
	github(TWO_DIRECT_ONE_TEAM)
	const view = await poll()
	expect(view.body.projects).toEqual([])
	expect(searches()).toHaveLength(0)
})

test('a poll starts what auto allows, and off still lists every request', async () => {
	github(TWO_DIRECT_ONE_TEAM)
	await setIntake({ auto: 'off' })
	const view = await poll()
	expect(started()).toEqual([])
	expect(view.body.projects[0].items.map((i: { number: number; via: string; issue: unknown; skipped: boolean }) => [i.number, i.via, i.issue, i.skipped])).toEqual([
		[11, 'direct', null, false],
		[12, 'direct', null, false],
		[13, `team:${TEAM}`, null, false]
	])

	await setIntake({ auto: 'direct' })
	await poll()
	expect(started()).toEqual([11, 12])
})

test('auto all starts team requests after the direct ones', async () => {
	github(TWO_DIRECT_ONE_TEAM)
	await setIntake({ auto: 'all' })
	await poll()
	expect(started()).toEqual([11, 12, 13])
})

test('auto all skips team-requested PRs already approved on GitHub, while keeping them listed and starting approved direct requests', async () => {
	github([hit(11, TEAM, undefined, 'APPROVED'), hit(12, TEAM, undefined, 'REVIEW_REQUIRED'), hit(13, '@', undefined, 'APPROVED')])
	await setIntake({ auto: 'all', cap: 3 })
	const view = await poll()
	expect(started()).toEqual([13, 12])
	expect(view.body.projects[0].items.map((i: { number: number; reviewDecision?: string }) => [i.number, i.reviewDecision])).toEqual([
		[11, 'APPROVED'],
		[12, 'REVIEW_REQUIRED'],
		[13, 'APPROVED']
	])
})

// The team request is the oldest, so a cap that ignored direct-first would start it.
const CAP_HITS = [hit(11, TEAM), hit(12, '@'), hit(13, TEAM)]

test('a busy review issue holds one of the cap slots', async () => {
	github(CAP_HITS)
	reviewIssue(true)
	await setIntake({ auto: 'all', cap: 2 })
	await poll()
	expect(started()).toEqual([12])

	// The review it started runs its round now, so both slots are held.
	await poll()
	expect(started()).toEqual([12])
})

test('a review issue that waits on its author frees its slot', async () => {
	github(CAP_HITS)
	reviewIssue(false)
	await setIntake({ auto: 'all', cap: 2 })
	await poll()
	expect(started()).toEqual([12, 11])
})

test('a skipped PR waits until a newer review request lifts the skip', async () => {
	github(TWO_DIRECT_ONE_TEAM)
	await setIntake({ auto: 'direct' })
	expect((await h.call('POST', '/api/intake/reviews/skip', { repo: REPO, pr: 11, skip: true })).body).toEqual({ ok: true })
	const view = await poll()
	expect(started()).toEqual([12])
	expect(view.body.projects[0].items.find((i: { number: number }) => i.number === 11).skipped).toBe(true)

	h.replies({ start: { out: JSON.stringify({ threadId: 'thread-new-2' }) } })
	github(TWO_DIRECT_ONE_TEAM, Date.now() + 60_000)
	const lifted = await poll()
	expect(started()).toEqual([12, 11])
	expect(lifted.body.projects[0].items.find((i: { number: number }) => i.number === 11).skipped).toBe(false)
})

test('Unskip lifts a skip at once', async () => {
	github(TWO_DIRECT_ONE_TEAM)
	await setIntake({ auto: 'direct' })
	await h.call('POST', '/api/intake/reviews/skip', { repo: REPO, pr: 11, skip: true })
	await poll()
	expect(started()).toEqual([12])

	h.replies({ start: { out: JSON.stringify({ threadId: 'thread-new-2' }) } })
	await h.call('POST', '/api/intake/reviews/skip', { repo: REPO, pr: 11, skip: false })
	await poll()
	expect(started()).toEqual([12, 11])
})

test('Start begins a review issue in a T3 Code project the factory has not worked in', async () => {
	github([])
	const res = await h.call('POST', '/api/intake/reviews/start', { repo: REPO, pr: prUrl(7) })
	expect(res.status).toBe(200)
	expect(res.body.issue).toBe('thread-new-1')
	const row = h.server.db.query('select repo, root, pipeline, merge_cap from issues where id = $id').get({ id: 'thread-new-1' })
	expect(row).toEqual({ repo: REPO, root: repo.work, pipeline: 'review', merge_cap: 'never' })
})

test('the machine intake applies to a project kept in its repository file, and never to all projects', async () => {
	pushFile(repo.other, 'factory.config.yaml', 'merge: ask\n')
	await h.call('PUT', `/api/settings/repo:${REPO}`, { store: 'file' })
	await setIntake({ auto: 'direct', cap: 2 })
	const resolved = (await h.call('POST', '/api/settings/resolve', { cwd: repo.work })).body
	expect(resolved.store).toBe('file')
	expect(resolved.settings.merge).toBe('ask')
	expect(resolved.settings.reviewPipeline.intake).toEqual({ auto: 'direct', teams: [TEAM], cap: 2 })
	expect(resolved.sources['reviewPipeline.intake']).toBe('repo')

	const global = await h.call('PUT', '/api/settings/global', { reviewPipeline: { intake: { auto: 'direct' } } })
	expect(global.status).toBe(400)
	expect(global.body.error).toContain('kept on this machine only')
})

test('a PR whose earlier review issue was closed takes no auto-start slot', async () => {
	const now = Date.now()
	h.server.db
		.query(
			`insert into issues (id, title, repo, root, source, pr_url, settings, pipeline, state, outcome, created_at, updated_at, closed_at)
			values ('dropped-1', 'Dropped review', $repo, $root, $pr, $pr, '{}', 'review', 'closed', 'dropped', $now, $now, $now)`
		)
		.run({ repo: REPO, root: repo.work, pr: prUrl(11), now })
	github([hit(11, '@'), hit(12, '@')])
	await setIntake({ auto: 'direct', cap: 1 })
	await poll()
	expect(started()).toEqual([12])
})

test('the YAML offered for factory.config.yaml leaves out the machine-only intake', async () => {
	await h.call('PUT', `/api/settings/repo:${REPO}`, { reviewPipeline: { note: 'Check the deploy list', intake: { auto: 'direct' } } })
	const { yaml } = (await h.call('GET', '/api/settings')).body.repos[REPO]
	expect(yaml).toContain('Check the deploy list')
	expect(yaml).not.toContain('intake')
})

test('changing the intake teams reads the project again on the next Intake view', async () => {
	github([hit(11, '@')])
	await setIntake({ auto: 'off' })
	await h.call('GET', '/api/intake/reviews')
	const before = searches().length
	await setIntake({ auto: 'off', teams: [TEAM, 'other-team'] })
	await h.call('GET', '/api/intake/reviews')
	expect(searches().length).toBeGreaterThan(before)
})

test('stacked PRs start as a single stack thread bottom-up even when the child PR is older, taking one cap slot', async () => {
	// PR 10 is older, but stacked on PR 20's branch.
	github([
		hit(10, '@', { baseRefName: 'feat/base', headRefName: 'feat/child' }),
		hit(20, '@', { baseRefName: 'main', headRefName: 'feat/base' })
	])
	await setIntake({ auto: 'direct', cap: 1 })
	const view = await poll()
	expect(
		view.body.projects[0].items.map((i: { number: number; issue?: { id: string } | null; stack?: { index: number; total: number; parent: number | null } }) => [
			i.number,
			i.stack?.index,
			i.stack?.total,
			i.stack?.parent,
			i.issue?.id ?? null
		])
	).toEqual([
		[20, 1, 2, null, 'thread-new-1'],
		[10, 2, 2, 20, 'thread-new-1']
	])
	// One thread covers both PRs in the stack.
	expect(started()).toEqual([20])
	const prompt = h.calls().find((c) => c.args[1] === 'start')!.stdin!
	expect(prompt).toContain('review all 2 stacked pull requests in this single thread')
	expect(prompt).toContain('#20')
	expect(prompt).toContain('#10')
	const row = h.server.db.query('select pr_stack from issues where id = $id').get({ id: 'thread-new-1' }) as { pr_stack: string }
	expect(JSON.parse(row.pr_stack).map((s: { number: number }) => s.number)).toEqual([20, 10])
})

test('starting a Cockpit stack stays inside the selected layers when a direct request is adjacent', async () => {
	const layers = [1, 2, 3].map((n) => ({ ...hit(n, TEAM, { baseRefName: n === 1 ? 'main' : 'b' + (n - 1), headRefName: 'b' + n }), state: 'OPEN' }))
	h.gh.replies({ view: { out: layers[1] }, list: { out: layers } })
	const res = await h.call('POST', '/api/intake/reviews/start', { repo: REPO, pr: prUrl(2), stack: true, allowedPrs: [2, 3] })
	expect(res.status).toBe(200)
	const row = h.server.db.query('select pr_stack from issues where id = $id').get({ id: res.body.issue }) as { pr_stack: string }
	expect(JSON.parse(row.pr_stack).map((s: { number: number }) => s.number)).toEqual([2, 3])
})

test('POST /api/threads with review and stack creates one thread for all ready PRs, skips drafts, and deduplicates any PR in the stack', async () => {
	const stackPr = (number: number, baseRefName: string, headRefName: string, isDraft = false) => ({
		number,
		title: `Layer ${number}`,
		url: prUrl(number),
		isDraft,
		baseRefName,
		headRefName,
		createdAt: `2026-11-0${number % 9}T10:00:00Z`,
		headRefOid: 'a'.repeat(40)
	})
	h.gh.replies({
		view: { out: { number: 10965, title: 'Layer 10965', state: 'OPEN', isDraft: false, author: { login: 'igor' }, baseRefName: 'main', headRefName: 'b1' } },
		list: {
			out: [
				stackPr(10050, 'b1', 'b2'),
				stackPr(10965, 'main', 'b1'),
				stackPr(10966, 'b2', 'b3', true),
				stackPr(10782, 'b3', 'b4'),
				stackPr(99999, 'main', 'unrelated')
			]
		}
	})

	// Paste just the base PR (#10965) with stack: true -> ONE thread covering #10965, #10050, #10782 (skipping draft #10966).
	const res = await h.call('POST', '/api/threads', { repo: REPO, pr: prUrl(10965), review: true, stack: true })
	expect(res.status).toBe(200)
	expect(res.body.stack).toBe(true)
	expect(res.body.issue).toBe('thread-new-1')
	expect(res.body.prs.map((p: { number: number }) => p.number)).toEqual([10965, 10050, 10782])
	expect(res.body.skippedDrafts).toEqual([10966])
	expect(started()).toEqual([10965])
	const prompts = h.calls().filter((c) => c.args[1] === 'start').map((c) => c.stdin!)
	expect(prompts).toHaveLength(1)
	expect(prompts[0]).toContain('review all 3 stacked pull requests in this single thread')
	expect(prompts[0]).toContain('1. #10965')
	expect(prompts[0]).toContain('2. #10050')
	expect(prompts[0]).toContain('3. #10782')

	// Pasting a sibling PR (#10050) from the same stack deduplicates to the existing stack thread.
	h.gh.replies({
		view: { out: { number: 10050, title: 'Layer 10050', state: 'OPEN', isDraft: false, author: { login: 'igor' }, baseRefName: 'b1', headRefName: 'b2' } }
	})
	const dup = await h.call('POST', '/api/threads', { repo: REPO, pr: prUrl(10050), review: true })
	expect(dup.status).toBe(200)
	expect(dup.body.duplicateOf?.id).toBe('thread-new-1')
	expect(started()).toEqual([10965])
})
