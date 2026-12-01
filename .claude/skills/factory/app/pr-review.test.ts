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
	expect(item.derived).toMatchObject({ group: 'waiting', label: 'Waiting on review', detail: '@someone-else' })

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
	expect((await boardItem()).derived.group).toBe('waiting')
})

test('a deleted thread is marked gone and the user told, whether its round runs or it waits', async () => {
	const second = 'https://github.com/acme/api/pull/8'
	await h.as('running')('POST', '/api/issue/start', { cwd: work, title: 'Running', taken: taken(), review: true })
	await h.as('waiting')('POST', '/api/issue/start', { cwd: work, title: 'Waiting', taken: taken(second), review: true })
	expect((await saved(HEAD, pending(11), 'waiting')).code).toBe(0)
	expect((await boardItem('running')).derived.group).toBe('working')
	expect((await boardItem('waiting')).derived.group).toBe('waiting')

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
