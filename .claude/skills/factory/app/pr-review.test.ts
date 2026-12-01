// A review issue end to end: the service starts its thread, the real CLI records each round the thread saves,
// and the build pipeline's loops leave it alone apart from the checks a running round needs.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { FAKE_T3, freePort, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { HEAD } from './fixtures/pr-builder.ts'

setDefaultTimeout(30_000)

const CLI = join(import.meta.dir, 'cli.ts')
const PR = 'https://github.com/acme/api/pull/7'
// The fake `t3 thread start` names every thread it starts this.
const THREAD = 'thread-new-1'
const NEXT = 'b'.repeat(40)
const MINUTE = 60_000
const ended = { code: 0, out: JSON.stringify({ thread: { status: 'completed', pendingRequestCount: 0 } }) }
let h: Harness
let work: string
let hook: ReturnType<typeof receiver>

const later = (minutes: number) => Date.now() + minutes * MINUTE
const sends = () => h.calls().filter((c) => c.args[1] === 'send')
const boardItem = async (id = THREAD) => (await h.call('GET', '/api/board')).body.issues.find((i: { id: string }) => i.id === id)
const taken = (url = PR) => ({
	url,
	number: Number(url.split('/').pop()),
	title: 'Add CSV export',
	author: 'someone-else',
	headRef: 'feature-x',
	head: HEAD,
	crossRepository: false,
	canPush: true,
	mine: false
})

/** A webhook receiver that keeps each post's body. */
function receiver() {
	const posts: Record<string, any>[] = []
	const server = Bun.serve({
		port: freePort(),
		hostname: '127.0.0.1',
		async fetch(req) {
			posts.push(await req.json())
			return new Response('ok')
		}
	})
	return { url: `http://127.0.0.1:${server.port}/hook`, posts, stop: () => server.stop(true) }
}

beforeEach(async () => {
	h = setup({ webhookEveryMs: 0 })
	work = scratchRepo(h.dir).work
	hook = receiver()
	await h.call('PUT', '/api/webhook', { url: hook.url })
})
afterEach(() => {
	hook.stop()
	h.close()
})

/** Starts the review the way `factory new --pr <url> --review` does, then takes the PR in as its thread would. */
async function startReview() {
	h.gh.replies({ view: { out: { title: 'Add CSV export', state: 'OPEN', isDraft: false, author: { login: 'someone-else' } } } })
	const started = await h.call('POST', '/api/threads', { cwd: work, pr: PR, review: true })
	expect(started.body.issue).toBe(THREAD)
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken: taken(), review: true })
}

/** Runs the CLI without blocking: this process also runs the service it talks to. */
async function cli(args: string[], thread = THREAD) {
	const proc = Bun.spawn(['bun', CLI, ...args], {
		cwd: work,
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env, ...h.gh.env, FACTORY_HOME: h.home, FACTORY_PORT: String(h.port), FACTORY_T3: FAKE_T3, T3CODE_THREAD_ID: thread }
	})
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	return { code, json: out ? JSON.parse(out) : null, err }
}

const SUBMITTED_AT = '2026-12-01T10:00:00Z'
/** The review GitHub returns by id. */
const reviewOut = (state: string, submittedAt: string | null = null) => ({ out: { state, submitted_at: submittedAt, user: { login: 'factory-user' } } })
const NOT_FOUND = { code: 1, err: 'gh: Not Found (HTTP 404)' }
const OPEN_PR = { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: HEAD, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } }
const roundRow = () =>
	h.server.db.query('select round, state, submitted_as, submitted_at from pr_reviews order by round desc limit 1').get() as Record<string, unknown>
/** The Needs you count the page's live stream carries, as of the latest change. */
const liveNeeds = async () => (await h.call('GET', '/api/changes?after=0')).body.events.at(-1).needsYou
const ghCalls = (path: string) => h.gh.calls().filter((c) => c.args.includes(path))

const saved = (head: string, how: string[], thread = THREAD) =>
	cli(['review', 'saved', '--head', head, '--recommend', 'request-changes', '--blocking', '1', '--comments', '3', ...how], thread)
const pending = (id: number) => ['--review-id', String(id), '--review-url', `${PR}#pullrequestreview-${id}`]

test('two saved rounds chain their heads, wait on the author, and the build loops then send the issue nothing', async () => {
	await startReview()
	const first = await saved(HEAD, pending(11))
	expect(first.err).toBe('')
	expect(first.json).toEqual({ round: 1, since: null })
	await h.server.webhook.flush()
	expect(hook.posts.map((p) => [p.event, p.summary])).toEqual([['decision', `Review ready to submit: ${PR}`]])

	expect((await saved(NEXT, pending(12))).json).toEqual({ round: 2, since: HEAD })
	const item = await boardItem()
	expect(item.waiting).toMatchObject({ on: 'review', who: ['@someone-else'], overdue: false })
	expect(item.derived).toMatchObject({ group: 'needs', label: 'Submit your review on GitHub' })

	const prViews = () => h.gh.calls().filter((c) => c.args.slice(0, 2).join(' ') === 'pr view').length
	const viewsBefore = prViews()
	h.replies({ showByThread: { [THREAD]: ended } })
	await h.server.reconcile(later(60))
	await h.server.checkQuiet(later(60))
	expect(sends()).toHaveLength(0)
	expect(prViews()).toBe(viewsBefore)
})

test('a running round shows as working until it is saved, and one that goes quiet is nudged, then stuck', async () => {
	await startReview()
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Review round 1 running', running: true })

	h.replies({ showByThread: { [THREAD]: ended } })
	await h.server.checkQuiet(later(21))
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('review round 1')
	expect(sends()[0]!.stdin).toContain('factory review saved')
	await h.server.checkQuiet(later(42))
	expect(sends()).toHaveLength(2)
	expect((await boardItem()).derived.label).toBe('Stuck')

	await saved(HEAD, pending(11))
	expect((await boardItem()).derived.group).toBe('needs')
})

test('a deleted thread is marked gone and the user told, whether its round runs or it waits', async () => {
	const second = 'https://github.com/acme/api/pull/8'
	await h.as('running')('POST', '/api/issue/start', { cwd: work, title: 'Running', taken: taken(), review: true })
	await h.as('waiting')('POST', '/api/issue/start', { cwd: work, title: 'Waiting', taken: taken(second), review: true })
	expect((await saved(HEAD, pending(11), 'waiting')).code).toBe(0)
	expect((await boardItem('running')).derived.group).toBe('working')
	expect((await boardItem('waiting')).derived.group).toBe('needs')

	// The fake `t3` shows no thread it was not told about: both are gone.
	for (let check = 0; check < 3; check++) await h.server.checkQuiet(later(21))
	await h.server.webhook.flush()
	const gone = hook.posts.filter((p) => p.event === 'stuck' && p.reason === 'gone').map((p) => p.issue.id)
	expect(gone.sort()).toEqual(['running', 'waiting'])
	expect((await boardItem('running')).derived.label).toBe('Thread gone')
	expect((await boardItem('waiting')).derived.label).toBe('Thread gone')
})

test('a round given in chat records no review id, and saving it on GitHub later makes that round pending', async () => {
	await startReview()
	expect((await saved(HEAD, ['--chat'])).json).toEqual({ round: 1, since: null })
	const rounds = () => h.server.db.query('select round, state, review_id, login from pr_reviews').all()
	expect(rounds()).toEqual([{ round: 1, state: 'chat', review_id: null, login: 'factory-user' }])
	expect((await saved(HEAD, pending(5))).json).toEqual({ round: 1, since: null })
	expect(rounds()).toEqual([{ round: 1, state: 'pending', review_id: 5, login: 'factory-user' }])
})

test('the service reads a pending round until it is submitted, then records the verdict and time GitHub gives', async () => {
	await startReview()
	await saved(HEAD, pending(11))
	expect(await liveNeeds()).toBe(1)

	h.gh.replies({ 'review-by-id': reviewOut('PENDING') })
	await h.server.reconcile()
	expect(roundRow()).toEqual({ round: 1, state: 'pending', submitted_as: null, submitted_at: null })

	h.gh.replies({ 'review-by-id': reviewOut('CHANGES_REQUESTED', SUBMITTED_AT) })
	await h.server.reconcile()
	expect(roundRow()).toEqual({ round: 1, state: 'submitted', submitted_as: 'CHANGES_REQUESTED', submitted_at: Date.parse(SUBMITTED_AT) })
	expect(ghCalls('repos/acme/api/pulls/7/reviews/11')).toHaveLength(2)
	expect((await boardItem()).derived).toMatchObject({ group: 'waiting', label: 'Waiting on @someone-else' })
	expect(await liveNeeds()).toBe(0)
})

test('a review GitHub no longer shows is discarded only when the service reads it as the login that saved it', async () => {
	await startReview()
	await saved(HEAD, pending(11))

	h.gh.replies({ 'review-by-id': NOT_FOUND, user: { out: 'another-login' } })
	await h.server.reconcile()
	expect(roundRow().state).toBe('pending')
	const item = await boardItem()
	expect(item.derived.group).toBe('needs')
	expect(item.derived.alarm).toBe("Can't see round 1's pending review on GitHub: @factory-user saved it, and the service reads GitHub as @another-login")

	h.gh.replies({ 'review-by-id': NOT_FOUND, 'review-state': OPEN_PR })
	await h.server.reconcile()
	expect(roundRow().state).toBe('discarded')
	expect((await boardItem()).derived).toMatchObject({ group: 'waiting', alarm: null })
})

test('review submit sends the pending review as the event the user named, once', async () => {
	await startReview()
	await saved(HEAD, pending(11))

	h.gh.replies({ user: { out: 'another-login' } })
	const stranger = await cli(['review', 'submit', 'approve'])
	expect(stranger.code).toBe(1)
	expect(stranger.err).toContain('saved by @factory-user')

	h.gh.replies({ 'review-events': { out: { html_url: `${PR}#pullrequestreview-11`, submitted_at: SUBMITTED_AT } } })
	const done = await cli(['review', 'submit', 'approve'])
	expect(done.err).toBe('')
	expect(done.json).toMatchObject({ round: 1, state: 'submitted', submittedAs: 'APPROVED' })
	const events = ghCalls('repos/acme/api/pulls/7/reviews/11/events')
	expect(events.map((c) => c.args.at(-1))).toEqual(['event=APPROVE'])
	expect(roundRow()).toEqual({ round: 1, state: 'submitted', submitted_as: 'APPROVED', submitted_at: Date.parse(SUBMITTED_AT) })

	const again = await cli(['review', 'submit', 'approve'])
	expect(again.err).toContain('round 1 is submitted, not pending')
	expect(ghCalls('repos/acme/api/pulls/7/reviews/11/events')).toHaveLength(1)
	expect((await cli(['review', 'status'])).json).toMatchObject({
		rounds: [{ round: 1, state: 'submitted', submittedAs: 'APPROVED' }],
		waitsFor: '@someone-else: a new review request starts round 2'
	})
})

test('review discard deletes the pending review and runs the next round at once', async () => {
	await startReview()
	await saved(HEAD, pending(11))

	const done = await cli(['review', 'discard'])
	expect(done.err).toBe('')
	expect(done.json).toEqual({ round: 1, state: 'discarded', next: 2 })
	const deletes = ghCalls('repos/acme/api/pulls/7/reviews/11').filter((c) => c.args.includes('DELETE'))
	expect(deletes).toHaveLength(1)
	expect(roundRow().state).toBe('discarded')
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Review round 2 running' })

	const again = await cli(['review', 'discard'])
	expect(again.err).toContain('round 1 is discarded, not pending')
	expect((await cli(['review', 'submit', 'comment'])).err).toContain('round 1 is discarded, not pending')
})

test('Check GitHub reads the pending round at once and takes a submitted one out of Needs you', async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const page = (await h.call('GET', `/api/issues/${THREAD}`)).body
	expect(page.issue.pipeline).toBe('review')
	expect(page.reviews).toMatchObject([{ round: 1, state: 'pending', reviewUrl: `${PR}#pullrequestreview-11` }])

	h.gh.replies({ 'review-by-id': reviewOut('APPROVED', SUBMITTED_AT) })
	const checked = await h.call('POST', '/api/issue/review/check', { id: THREAD })
	expect(checked.body.reviews).toMatchObject([{ round: 1, state: 'submitted', submittedAs: 'APPROVED' }])
	const item = await boardItem()
	expect(item.needsYou).toBe(false)
	expect(item.derived.group).toBe('waiting')
})
