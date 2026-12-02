// The next review round by itself: each poll reads the PR's review state, and the service wakes the thread once per
// re-request or settled push, tells it once about a head that moved under a pending round and redoes that round once
// the head stands unless someone edited it, and closes the issue when the PR is merged or closed.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { FAKE_T3, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { HEAD } from './fixtures/pr-builder.ts'

setDefaultTimeout(30_000)

const CLI = join(import.meta.dir, 'cli.ts')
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
	h = setup({ webhookEveryMs: 0 })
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

test('a head that moves under a pending round is told once per head, and starts no round while the service cannot tell whether it was edited', async () => {
	await roundOne('PENDING')
	const pendingMessage = (head: string) =>
		`Factory: the head of ${PR} moved to ${head.slice(0, 7)} while round 1 is still pending. Tell the user once; start no round.`
	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ head: NEXT, asked: [ME] }) })
	await h.server.reconcile()
	await h.server.reconcile(Date.now() + 31 * MINUTE)
	expect(sent()).toEqual([pendingMessage(NEXT)])

	h.gh.replies({ 'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: ME } }, 'review-state': prState({ head: THIRD }) })
	await h.server.reconcile()
	expect(sent()).toEqual([pendingMessage(NEXT), pendingMessage(THIRD)])
	expect(roundRow().told_head).toBe(THIRD)
	expect(issueRow().round_started_at).toBeNull()
})

/** The pending review as GitHub returns it by id and over GraphQL, holding `body` and one inline comment of
 * `totalCount` on GitHub. */
const PENDING_BY_ID = { out: { node_id: 'PRR_11', state: 'PENDING', submitted_at: null, user: ME } }
function pendingDetail(body: string, totalCount = 1) {
	const comment = { id: 'PRRC_1', path: 'a.txt', line: 1, startLine: null, originalLine: 1, originalStartLine: null, outdated: false, diffHunk: '@@ -1 +1 @@', body: 'Rename this.' }
	const node = { state: 'PENDING', body, pullRequest: { state: 'OPEN', headRefOid: HEAD, title: 'Add CSV export', changedFiles: 1 }, comments: { totalCount, nodes: [comment] } }
	return { out: { data: { node } } }
}
const diffOf = (line: string) => ({ out: `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+${line}\n` })
const deletes = () => h.gh.calls().filter((c) => c.args.includes('DELETE'))

/** Round 1 saved as a pending review the service read at save time, so it can tell later whether anyone edited it. */
async function pendingRoundOne({ comments = 1 } = {}) {
	h.gh.replies({ view: { out: { title: 'Add CSV export', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } } })
	await h.call('POST', '/api/threads', { cwd: work, pr: PR, review: true })
	const taken = { url: PR, number: 7, title: 'Add CSV export', author: 'someone-else', headRef: 'feature-x', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	h.gh.replies({ 'review-by-id': PENDING_BY_ID, 'review-detail': pendingDetail('Two things to fix.', comments), diff: diffOf('b') })
	await cli(['review', 'saved', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '1', '--comments', '2', '--review-id', '11', '--review-url', `${PR}#pullrequestreview-11`])
	const row = h.server.db.query('select review_hash, diff_hash from pr_reviews').get() as { review_hash: string | null; diff_hash: string | null }
	expect(row.review_hash).toBeString()
	expect(row.diff_hash).toBeString()
}

/** The author pushes NEXT: the first poll sees it, the later ones come after it stood for the settle time. The thread
 * is there and idle, since the service redoes a round only for a thread that can run it. */
async function pushAndSettle(replies: Record<string, unknown>, t0 = Date.now()) {
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({ 'review-by-id': PENDING_BY_ID, 'review-detail': pendingDetail('Two things to fix.'), 'review-state': prState({ head: NEXT }), ...replies })
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	await h.server.reconcile(t0 + 62 * MINUTE)
}
const roundSends = () => sends().filter((c) => c.stdin.includes('discarded round'))
const events = async () => (await h.call('GET', `/api/issues/${THREAD}`)).body.events.map((e: { text: string }) => e.text) as string[]

test('new commits that stand for 30 minutes under an untouched pending round discard it and start the next round once', async () => {
	await pendingRoundOne()
	await pushAndSettle({ diff: diffOf('c'), 'review-compare': { out: [1] } })
	expect(deletes().map((c) => c.args.find((a) => a.startsWith('repos/')))).toEqual(['repos/acme/api/pulls/7/reviews/11'])
	expect(roundRow()).toMatchObject({ round: 1, state: 'discarded' })
	expect(issueRow().round_started_at).toBeNumber()
	expect(sent().at(-1)).toBe(
		`Factory: New commits on ${PR} while round 1 was pending, quiet for 30 minutes. The service discarded round 1's pending review, which nobody had edited, to redo it on the new head. ${RUN_NEXT}`
	)
	expect(roundSends()).toHaveLength(1)
	// Saving the round and checking it for edits read only the review, never the PR's file diffs.
	expect(h.gh.calls().filter((c) => c.args.some((a) => a.includes('/files')))).toHaveLength(0)
})

test('a pending round edited on GitHub after it was saved is kept on the old head', async () => {
	await pendingRoundOne()
	await pushAndSettle({ 'review-detail': pendingDetail('Two things to fix. Also see my note.'), diff: diffOf('c'), 'review-compare': { out: [1] } })
	expect(deletes()).toHaveLength(0)
	expect(roundRow()).toMatchObject({ state: 'pending', woke_for: `kept:${NEXT}` })
	expect(issueRow().round_started_at).toBeNull()
	expect(await events()).toContain("Kept round 1's pending review on the old head: it was edited on GitHub after the thread saved it. Redo on the page replaces it")

	// Submitting the kept round on the old head still counts the push, as it would have before the service looked.
	h.gh.replies({ 'review-by-id': { out: { state: 'CHANGES_REQUESTED', submitted_at: SUBMITTED_AT, user: ME } }, 'review-state': prState({ head: NEXT }), 'review-compare': { out: [1] }, diff: diffOf('c') })
	await h.server.reconcile(Date.now() + 93 * MINUTE)
	expect(roundRow().state).toBe('submitted')
	await h.server.reconcile(Date.now() + 94 * MINUTE)
	expect(sent().at(-1)).toBe(`Factory: New commits on ${PR} since round 1, quiet for 30 minutes. ${RUN_NEXT}`)
})

test('a pending review with more inline comments than the service reads is kept', async () => {
	await pendingRoundOne({ comments: 150 })
	await pushAndSettle({ 'review-detail': pendingDetail('Two things to fix.', 150), diff: diffOf('c'), 'review-compare': { out: [1] } })
	expect(deletes()).toHaveLength(0)
	expect(roundRow()).toMatchObject({ state: 'pending', woke_for: `kept:${NEXT}` })
})

test('a GitHub read that fails marks nothing, so a later poll still redoes the round', async () => {
	await pendingRoundOne()
	await pushAndSettle({ 'review-detail': { code: 1, err: 'HTTP 502: Bad Gateway' }, diff: diffOf('c'), 'review-compare': { out: [1] } })
	expect(deletes()).toHaveLength(0)
	expect(roundRow()).toMatchObject({ state: 'pending', woke_for: null })
	expect((await events()).some((e) => e.startsWith('Kept round'))).toBe(false)

	h.gh.replies({ 'review-by-id': PENDING_BY_ID, 'review-detail': pendingDetail('Two things to fix.'), 'review-state': prState({ head: NEXT }), diff: diffOf('c'), 'review-compare': { out: [1] } })
	await h.server.reconcile(Date.now() + 93 * MINUTE)
	expect(deletes()).toHaveLength(1)
	expect(roundRow().state).toBe('discarded')
})

test('a thread T3 Code no longer shows keeps its pending round', async () => {
	await pendingRoundOne()
	h.gh.replies({ 'review-by-id': PENDING_BY_ID, 'review-detail': pendingDetail('Two things to fix.'), 'review-state': prState({ head: NEXT }), diff: diffOf('c'), 'review-compare': { out: [1] } })
	const t0 = Date.now()
	await h.server.reconcile(t0)
	await h.server.reconcile(t0 + 31 * MINUTE)
	expect(deletes()).toHaveLength(0)
	expect(roundRow()).toMatchObject({ state: 'pending', woke_for: null })
})

test('a restack that leaves the diff unchanged keeps the pending round', async () => {
	await pendingRoundOne()
	await pushAndSettle({ diff: diffOf('b') })
	expect(deletes()).toHaveLength(0)
	expect(roundRow()).toMatchObject({ state: 'pending', woke_for: `head:${NEXT}` })
	expect(sends()).toHaveLength(1)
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
