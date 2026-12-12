// The next review round by itself: each poll reads the PR's review state, and the service wakes the thread once per
// re-request or settled push, tells it once about a head that moved under a pending round, and closes the issue
// when the PR is merged or closed.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { FAKE_T3, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { HEAD } from './fixtures/pr-builder.ts'

setDefaultTimeout(30_000)

const CLI = join(APP_DIR, 'cli.ts')
const PR = 'https://github.com/acme/api/pull/7'
// The fake `t3 thread start` names every thread it starts this.
const THREAD = 'thread-new-1'
const NEXT = 'b'.repeat(40)
const THIRD = 'c'.repeat(40)
const MINUTE = 60_000
const RUN_NEXT = 'Run factory review status, then run the next round as references/review-pipeline.md says.'
const ended = { code: 0, out: JSON.stringify({ thread: { status: 'completed', pendingRequestCount: 0 } }) }
// GitHub's times are in the past, so a round saved now starts after them.
const SUBMITTED_AT = new Date(Date.now() - 60 * MINUTE).toISOString()
const ASKED_AT = new Date(Date.parse(SUBMITTED_AT) + 1000).toISOString()
let h: Harness
let work: string

beforeEach(() => {
	h = setup()
	work = scratchRepo(h.dir).work
})
afterEach(() => h.close())

const sends = () => h.calls().filter((c) => c.args[1] === 'send')
const sent = () => sends().map((c) => c.stdin)
const compares = () => h.gh.calls().filter((c) => c.args.some((a) => a.includes('/compare/')))
const roundRow = () =>
	h.server.db.query('select round, state, woke_for, told_head from pr_reviews order by round desc limit 1').get() as Record<string, unknown>
const issueRow = () =>
	h.server.db.query('select state, outcome, round_started_at from issues where id = $id').get({ id: THREAD }) as Record<string, unknown>
const boardItem = async () => (await h.call('GET', '/api/board')).body.issues.find((i: { id: string }) => i.id === THREAD)

type RawReviewer = { login: string } | { slug: string }
const ME: RawReviewer = { login: 'factory-user' }
const TEAM: RawReviewer = { slug: 'platform-team' }

/** The PR as `reviewState` reads it: who is asked now, and when each request was made. */
function prState({ state = 'OPEN', head = HEAD, asked = [] as RawReviewer[] } = {}) {
	const nodes = asked.map((requestedReviewer) => ({ requestedReviewer }))
	const events = asked.map((requestedReviewer) => ({ createdAt: ASKED_AT, requestedReviewer }))
	return { out: { data: { repository: { pullRequest: { state, headRefOid: head, reviewRequests: { nodes }, timelineItems: { nodes: events } } } } } }
}

async function cli(args: string[]) {
	const proc = Bun.spawn(['bun', CLI, ...args], {
		cwd: work,
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env, ...h.gh.env, FACTORY_HOME: h.home, FACTORY_PORT: String(h.port), FACTORY_T3: FAKE_T3, T3CODE_THREAD_ID: THREAD }
	})
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	if (code !== 0) throw new Error(err)
	return JSON.parse(out)
}

/** Starts the review, saves round 1 as a pending review on HEAD, and leaves it pending or as GitHub submitted it. */
async function roundOne(verdict: 'PENDING' | 'APPROVED' | 'CHANGES_REQUESTED', now = Date.now()) {
	h.gh.replies({ view: { out: { title: 'Add CSV export', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } } })
	await h.call('POST', '/api/threads', { cwd: work, pr: PR, review: true })
	const taken = { url: PR, number: 7, title: 'Add CSV export', author: 'someone-else', headRef: 'feature-x', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	const how = ['--review-id', '11', '--review-url', `${PR}#pullrequestreview-11`]
	await cli(['review', 'saved', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '1', '--comments', '3', ...how])
	const submittedAt = verdict === 'PENDING' ? null : SUBMITTED_AT
	h.gh.replies({ 'review-by-id': { out: { state: verdict, submitted_at: submittedAt, user: ME } }, 'review-state': prState() })
	await h.server.reconcile(now)
	expect(roundRow().state).toBe(verdict === 'PENDING' ? 'pending' : 'submitted')
	expect(sends()).toHaveLength(0)
}

test('a re-request wakes the thread once and starts round 2', async () => {
	await roundOne('CHANGES_REQUESTED')
	h.gh.replies({ 'review-state': prState({ asked: [ME] }) })
	await h.server.reconcile()
	expect(sent()).toEqual([`Factory: @someone-else asked for your review again on ${PR}. ${RUN_NEXT}`])
	expect(roundRow().woke_for).toBe(`request:${ASKED_AT}`)
	expect(issueRow().round_started_at).not.toBeNull()
	expect((await boardItem()).derived.label).toBe('Review round 2 running')

	await h.server.reconcile()
	expect(sends()).toHaveLength(1)
})

test('a team request wakes the thread only once the project lists the team', async () => {
	await roundOne('APPROVED')
	h.gh.replies({ 'review-state': prState({ asked: [TEAM] }) })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)

	expect((await h.call('PUT', '/api/settings/repo:acme/api', { reviewPipeline: { intake: { teams: ['platform-team'] } } })).status).toBe(200)
	await h.server.reconcile()
	expect(sent()).toEqual([`Factory: @someone-else asked for your review again on ${PR}. ${RUN_NEXT}`])
})

test('a push after changes were requested wakes the thread once it has stood for 30 minutes', async () => {
	const t0 = Date.now()
	await roundOne('CHANGES_REQUESTED', t0)
	h.gh.replies({ 'review-state': prState({ head: NEXT }), 'review-compare': { out: [1, 1] } })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 29 * MINUTE)
	expect(sends()).toHaveLength(0)

	await h.server.reconcile(t0 + 31 * MINUTE)
	expect(sent()).toEqual([`Factory: New commits on ${PR} since round 1, quiet for 30 minutes. ${RUN_NEXT}`])
	expect(roundRow().woke_for).toBe(`head:${NEXT}`)
	expect(issueRow().round_started_at).toBe(t0 + 31 * MINUTE)
})

test('a push of merge commits only wakes nothing and is not compared again', async () => {
	const t0 = Date.now()
	await roundOne('CHANGES_REQUESTED', t0)
	h.gh.replies({ 'review-state': prState({ head: NEXT }), 'review-compare': { out: [2] } })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	await h.server.reconcile(t0 + 40 * MINUTE)
	expect(sends()).toHaveLength(0)
	expect(compares()).toHaveLength(1)
	expect(roundRow().woke_for).toBe(`head:${NEXT}`)
})

test('after an approval a push wakes nothing, and the waiting detail shows the new commits', async () => {
	const t0 = Date.now()
	await roundOne('APPROVED', t0)
	h.gh.replies({ 'review-state': prState({ head: NEXT }) })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	expect(sends()).toHaveLength(0)
	expect(compares()).toHaveLength(0)
	expect((await boardItem()).waiting.note).toBe('New commits since your review')
})

test('a head that moves under a pending round is told once per head, and starts no round', async () => {
	await roundOne('PENDING')
	const pendingMessage = (head: string) =>
		`Factory: the head of ${PR} moved to ${head.slice(0, 7)} while round 1 is still pending. Tell the user once; start no round until they submit or discard it.`
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ head: NEXT, asked: [ME] }) })
	await h.server.reconcile()
	await h.server.reconcile(Date.now() + 31 * MINUTE)
	expect(sent()).toEqual([pendingMessage(NEXT)])

	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ head: THIRD }) })
	await h.server.reconcile()
	expect(sent()).toEqual([pendingMessage(NEXT), pendingMessage(THIRD)])
	expect(roundRow().told_head).toBe(THIRD)
	expect(issueRow().round_started_at).toBeNull()
	const row = async () => (await h.call('GET', '/api/cockpit')).body.buckets.react[0]
	expect((await row()).nextStep).toContain('New commits')
	expect((await row()).reasons).not.toContain('factory-review-submit')
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ head: HEAD }) })
	await h.server.reconcile()
	expect((await row()).reasons).toContain('factory-review-submit')
	expect((await boardItem()).derived.alarm).toBeNull()
})

test('a merged PR tells the thread once, and with the thread gone the issue closes as reviewed', async () => {
	await roundOne('APPROVED')
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-state': prState({ state: 'MERGED' }) })
	await h.server.reconcile()
	await h.server.reconcile()
	expect(sent()).toEqual([`Factory: ${PR} was merged. Run factory review status, then close the issue as references/review-pipeline.md says.`])
	expect(issueRow().state).toBe('open')

	// The fake `t3` shows no thread it was not told about.
	h.replies({})
	await h.server.reconcile()
	expect(issueRow()).toMatchObject({ state: 'closed', outcome: 'reviewed' })
	expect(sends()).toHaveLength(1)
})

test('a PR merged while a pending round holds blocking findings warns the user instead of silently closing', async () => {
	await roundOne('PENDING')
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ state: 'MERGED' }) })
	await h.server.reconcile()
	expect(sent()).toEqual([
		`Factory: ${PR} was merged while round 1 still had 1 unsubmitted blocking finding. Tell the user what blocking issue landed unposted, ask whether to post a follow-up comment on the merged PR or close the issue, and leave this thread active (do not settle) until they decide.`
	])
	expect(issueRow().state).toBe('open')
	const cockpit = (await h.call('GET', '/api/cockpit')).body
	expect(cockpit.buckets.react[0].nextStep).toContain('unsubmitted')
	expect(cockpit.buckets.react[0].factoryActionLabel).toBe('View review')
	expect((await boardItem()).derived.label).toContain('unsubmitted')
	expect((await cli(['review', 'status'])).waitsFor).toContain('unsubmitted')
	expect(cockpit.buckets.react[0].reasons).not.toContain('factory-review-submit')
	const { followups } = await cli(['review', 'status'])
	expect(followups[0].number).toBe(7)
	expect(await cli(['review', 'handled', followups[0].roundId])).toEqual({ ok: true })
	expect((await cli(['review', 'status'])).waitsFor).toContain('close the review issue')
	expect((await h.call('GET', '/api/cockpit')).body.counts.react).toBe(0)
})

test('a draft GitHub removed on merge still alerts the user about unsubmitted blockers', async () => {
	await roundOne('PENDING')
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-by-id': { code: 1, err: 'gh: Not Found (HTTP 404)' }, 'review-state': prState({ state: 'MERGED' }) })
	await h.server.reconcile()
	expect((await boardItem()).derived.label).toContain('unsubmitted')
	expect((await h.call('GET', '/api/cockpit')).body.buckets.react[0]?.nextStep).toContain('unsubmitted')
})

test('a merged review stays visible when its thread is unreachable and retries the warning without offering submit', async () => {
	await roundOne('PENDING')
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', user: ME } }, 'review-state': prState({ state: 'MERGED' }) })
	await h.server.reconcile()
	expect(issueRow().state).toBe('open')
	expect((await boardItem()).derived.label).toContain('unsubmitted')
	expect(h.server.factoryCockpitIssues()[0]!.pendingReviewRoundIds).toEqual([])
	h.replies({ showByThread: { [THREAD]: ended }, send: { code: 1, out: 'Offline' } })
	await h.server.reconcile()
	expect((await cli(['review', 'status'])).rounds[0].closedAs).toBe('merged')
	h.replies({ showByThread: { [THREAD]: ended } })
	await h.server.reconcile()
	await h.server.reconcile()
	expect(sends()).toHaveLength(2)
	expect(sent().at(-1)).toContain('unsubmitted')
})

test('a PR closed without merge while pending with blocking findings sends the normal close wake', async () => {
	await roundOne('PENDING')
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ state: 'CLOSED' }) })
	await h.server.reconcile()
	expect((await cli(['review', 'status'])).rounds[0].closedAs).toBe('closed')
	expect((await boardItem()).derived.label).toBe('PR closed')
	expect((await h.call('GET', '/api/cockpit')).body.counts.react).toBe(0)
	expect(sent()).toEqual([`Factory: ${PR} was closed. Run factory review status, then close the issue as references/review-pipeline.md says.`])
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', user: ME } }, 'review-state': prState() })
	await h.server.reconcile()
	expect((await boardItem()).derived.label).toBe('Submit your review')
})

test('a message that fails to send records no wake, so the next poll sends it again', async () => {
	await roundOne('CHANGES_REQUESTED')
	h.replies({ send: { code: 1, out: 'T3 Code is not running' } })
	h.gh.replies({ 'review-state': prState({ asked: [ME] }) })
	await h.server.reconcile()
	expect(sends()).toHaveLength(1)
	expect(roundRow().woke_for).toBeNull()
	expect(issueRow().round_started_at).toBeNull()

	h.replies({})
	await h.server.reconcile()
	expect(sends()).toHaveLength(2)
	expect(roundRow().woke_for).toBe(`request:${ASKED_AT}`)
	expect(issueRow().round_started_at).not.toBeNull()
})

test('a report from the thread between rounds keeps the issue waiting on the author', async () => {
	await roundOne('CHANGES_REQUESTED')
	await h.as(THREAD)('POST', '/api/issue/report', { text: 'Told the user the review went in' })
	const item = await boardItem()
	expect(item.derived).toMatchObject({ group: 'waiting', label: 'Waiting on @someone-else' })
	expect((await cli(['review', 'status'])).waitsFor).toStartWith('@someone-else:')
})

test('a round woken after a chat round is saved as a new round, not into the chat round', async () => {
	const t0 = Date.now()
	h.gh.replies({ view: { out: { title: 'Add CSV export', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } } })
	await h.call('POST', '/api/threads', { cwd: work, pr: PR, review: true })
	const taken = { url: PR, number: 7, title: 'Add CSV export', author: 'someone-else', headRef: 'feature-x', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	await cli(['review', 'saved', '--head', HEAD, '--recommend', 'comment', '--blocking', '0', '--comments', '2', '--chat'])
	h.gh.replies({ 'review-state': prState({ head: NEXT }), 'review-compare': { out: [1] } })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	expect(issueRow().round_started_at).toBe(t0 + 31 * MINUTE)

	const saved = await cli(['review', 'saved', '--head', NEXT, '--recommend', 'approve', '--blocking', '0', '--comments', '0', '--review-id', '12', '--review-url', `${PR}#pullrequestreview-12`])
	expect(saved).toEqual({ round: 2, since: HEAD })
	expect(roundRow()).toMatchObject({ round: 2, state: 'pending' })
})

test('a PR merged before round 1 is saved still closes the issue', async () => {
	h.gh.replies({ view: { out: { title: 'Add CSV export', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } } })
	await h.call('POST', '/api/threads', { cwd: work, pr: PR, review: true })
	const taken = { url: PR, number: 7, title: 'Add CSV export', author: 'someone-else', headRef: 'feature-x', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-state': prState({ state: 'MERGED' }) })
	await h.server.reconcile()
	await h.server.reconcile()
	expect(sent()).toEqual([`Factory: ${PR} was merged. Run factory review status, then close the issue as references/review-pipeline.md says.`])

	h.replies({})
	await h.server.reconcile()
	expect(issueRow()).toMatchObject({ state: 'closed', outcome: 'reviewed' })
})

test('a round redone after a discard is not woken again by a re-request while it runs', async () => {
	await roundOne('PENDING')
	h.gh.replies({ 'review-delete': { out: '' } })
	await cli(['review', 'discard'])
	expect(issueRow().round_started_at).not.toBeNull()

	h.gh.replies({ 'review-state': prState({ asked: [ME] }) })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
})

test('a force push that leaves GitHub without the old head counts as new commits', async () => {
	const t0 = Date.now()
	await roundOne('CHANGES_REQUESTED', t0)
	h.gh.replies({ 'review-state': prState({ head: NEXT }), 'review-compare': { code: 1, err: 'HTTP 404: Not Found' } })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	expect(sent()).toEqual([`Factory: New commits on ${PR} since round 1, quiet for 30 minutes. ${RUN_NEXT}`])
})

test("the page's dev environment ask sends a review issue to the review pipeline's steps", async () => {
	await roundOne('PENDING')
	h.replies({ show: ended })
	const asked = await h.call('POST', `/api/issues/${THREAD}/preview`, { action: 'start' })
	expect(asked.status).toBe(200)
	expect(asked.body.preview.state).toBe('requested')
	expect(sent()).toHaveLength(1)
	expect(sent()[0]).toContain('review-pipeline.md` **The dev environment**')
	expect(sent()[0]).toContain('factory preview up')
	expect(roundRow().state).toBe('pending')
	expect(issueRow().round_started_at).toBeNull()

	await h.as(THREAD)('POST', '/api/issue/preview', { state: 'up', urls: [{ name: 'web', url: 'http://localhost:5173' }], head: HEAD })
	expect((await h.call('POST', `/api/issues/${THREAD}/preview`, { action: 'stop' })).status).toBe(200)
	expect(sent()[1]).toContain('factory preview down')
	expect(sent()[1]).toContain('review-pipeline.md` **The dev environment**')
})
