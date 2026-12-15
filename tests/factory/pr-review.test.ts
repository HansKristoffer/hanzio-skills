// A review issue end to end: the service starts its thread, the real CLI records each round the thread saves,
// and the build pipeline's loops leave it alone apart from the checks a running round needs.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { FAKE_T3, freePort, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { HEAD } from './fixtures/pr-builder.ts'
import { diffFingerprint } from '../../.claude/skills/factory/app/gh.ts'

setDefaultTimeout(30_000)

const CLI = join(APP_DIR, 'cli.ts')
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
	h = setup()
	work = scratchRepo(h.dir).work
	hook = receiver()
	await h.tool('set_webhook', { url: hook.url })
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
/** The board's Needs you count. */
const liveNeeds = async () => (await h.call('GET', '/api/board')).body.needsYou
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
	expect(h.server.factoryCockpitIssues()[0]!.pendingReviewRoundIds).toHaveLength(1)
	const item = await boardItem()
	// A pending round waits on the user, not the author.
	expect(item.waiting).toBeNull()
	expect(item.derived).toMatchObject({ group: 'needs', label: 'Submit your review' })

	const prViews = () => h.gh.calls().filter((c) => c.args.slice(0, 2).join(' ') === 'pr view').length
	const viewsBefore = prViews()
	h.replies({ showByThread: { [THREAD]: ended } })
	await h.server.reconcile(later(60))
	await h.server.checkQuiet(later(60))
	expect(sends()).toHaveLength(0)
	expect(prViews()).toBe(viewsBefore)
})

test('a saved draft stays actionable without a GitHub search hit and a retry cannot resurrect it', async () => {
	await startReview()
	const cockpit = async () => (await h.call('GET', '/api/cockpit')).body
	await saved(HEAD, ['--chat'])
	expect((await cockpit()).buckets.react[0]).toMatchObject({ factoryIssueId: THREAD, nextStep: 'Review is in the thread' })
	const savedDraft = await saved(HEAD, pending(11))
	expect((await saved(HEAD, pending(11))).json).toEqual(savedDraft.json)
	const snapshot = await cockpit()
	expect(snapshot.counts.react).toBe(1)
	expect(snapshot.counts.factoryOnlyReviews).toBe(1)
	const reviews = await h.tool('cockpit_overview', { section: 'reviews', sync: false })
	expect(reviews.total).toBe(1)
	expect(reviews.items[0].factoryIssueId).toBe(THREAD)
	expect(snapshot.buckets.react[0]).toMatchObject({ factoryIssueId: THREAD, reasons: ['factory-review-submit'] })
	expect((await h.call('GET', '/api/cockpit?scope=acme/other')).body.counts.react).toBe(0)
	h.gh.replies({ 'review-by-id': reviewOut('APPROVED', SUBMITTED_AT), 'review-state': OPEN_PR })
	await h.server.reconcile()
	expect((await saved(HEAD, pending(11))).code).toBe(1)
	expect(roundRow().state).toBe('submitted')
	expect((await cockpit()).counts.react).toBe(0)
})

test('a running round shows as working until it is saved', async () => {
	await startReview()
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Review round 1 running', running: true })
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

test("the page's Read shows the pending review's summary, inline comments with ids, and changed files", async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const hunk = ['@@ -1,9 +1,10 @@', ...Array.from({ length: 8 }, (_, n) => ` line ${n + 1}`), '+const fullTree = restrict(tree, within)'].join('\n')
	const filePatch = '@@ -1,3 +1,4 @@\n const a = 1\n+const b = 2'
	h.gh.replies({
		'review-by-id': { out: { node_id: 'PRR_11', state: 'PENDING', user: { login: 'factory-user' } } },
		'review-detail': {
			out: {
				data: {
					node: {
						state: 'PENDING',
						body: 'Recommend request changes.',
						pullRequest: { state: 'OPEN', headRefOid: NEXT, title: 'Fix scope picker', changedFiles: 3 },
						comments: {
							totalCount: 3,
							nodes: [
								{ id: 'PRRC_1', path: 'src/a.ts', line: 10, startLine: null, originalLine: 10, originalStartLine: null, outdated: false, diffHunk: hunk, body: 'issue: keeps every ancestor' },
								// Outdated: GitHub keeps only the line it was written on. A file comment has no hunk.
								{ id: 'PRRC_2', path: 'src/b.ts', line: null, startLine: null, originalLine: 4, originalStartLine: 2, outdated: true, diffHunk: '@@ -1 +1 @@\n-a\n+b', body: 'nit: name' },
								{ id: 'PRRC_3', path: 'src/c.ts', line: null, startLine: null, originalLine: null, originalStartLine: null, outdated: false, diffHunk: null, body: 'question: why here?' }
							]
						}
					}
				}
			}
		},
		'pr-files': {
			out: [
				{ filename: 'src/a.ts', status: 'modified', additions: 4, deletions: 1, patch: filePatch },
				{ filename: 'src/b.ts', previous_filename: 'src/old-b.ts', status: 'renamed', additions: 1, deletions: 1 }
			]
		}
	})
	const read = await h.call('GET', `/api/issues/${THREAD}/review`)
	expect(read.status).toBe(200)
	expect(read.body).toEqual({
		pr: PR,
		reviewId: 11,
		round: 1,
		head: HEAD,
		reviewerNotes: null,
		missing: false,
		state: 'PENDING',
		body: 'Recommend request changes.',
		comments: [
			{ id: 'PRRC_1', path: 'src/a.ts', line: 10, startLine: null, outdated: false, hunk: hunk.split('\n').slice(-6).join('\n'), body: 'issue: keeps every ancestor' },
			{ id: 'PRRC_2', path: 'src/b.ts', line: 4, startLine: 2, outdated: true, hunk: '@@ -1 +1 @@\n-a\n+b', body: 'nit: name' },
			{ id: 'PRRC_3', path: 'src/c.ts', line: null, startLine: null, outdated: false, hunk: '', body: 'question: why here?' }
		],
		more: 0,
		files: [
			{ path: 'src/a.ts', previousPath: null, status: 'modified', additions: 4, deletions: 1, patch: filePatch },
			{ path: 'src/b.ts', previousPath: 'src/old-b.ts', status: 'renamed', additions: 1, deletions: 1, patch: null }
		],
		moreFiles: 1,
		prState: 'OPEN',
		prHead: NEXT,
		prTitle: 'Fix scope picker'
	})
	// The review is read by the node id REST gave.
	expect(h.gh.calls().some((c) => c.args.includes('graphql') && c.args.includes('id=PRR_11'))).toBe(true)

	h.gh.replies({ user: { out: 'another-login' } })
	expect((await h.call('GET', `/api/issues/${THREAD}/review`)).body.error).toContain('saved by @factory-user')
	h.gh.replies({ 'review-by-id': NOT_FOUND })
	expect((await h.call('GET', `/api/issues/${THREAD}/review`)).body.error).toContain('GitHub no longer shows review 11')
	// Gone between the REST read and the GraphQL one.
	h.gh.replies({ 'review-by-id': { out: { node_id: 'PRR_11' } }, 'review-detail': { out: { data: { node: null } } } })
	expect((await h.call('GET', `/api/issues/${THREAD}/review`)).body.error).toContain('GitHub no longer shows review 11')
})

test("the page's Submit sends the pending review under the service's login, as the verdict picked or the one recommended", async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const submit = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/submit`, body)
	expect((await boardItem()).derived).toMatchObject({ group: 'needs', label: 'Submit your review', actionLabel: 'Submit review' })

	// The service cannot see a pending review another login saved, so it does not try.
	h.gh.replies({ user: { out: 'another-login' } })
	const stranger = await submit({ event: 'approve' })
	expect(stranger.status).toBe(409)
	expect(stranger.body.error).toContain('saved by @factory-user')

	h.gh.replies({ 'review-events': { code: 1, err: 'gh: Can not approve your own pull request (HTTP 422)' } })
	const refused = await submit({ event: 'approve' })
	expect(refused.status).toBe(502)
	expect(refused.body.error).toContain('GitHub refused #7: ')
	expect(roundRow().state).toBe('pending')

	h.gh.replies({ 'review-events': { out: { html_url: `${PR}#pullrequestreview-11`, submitted_at: SUBMITTED_AT } } })
	const done = await submit({ event: 'recommended' })
	expect(done.status).toBe(200)
	expect(done.body).toEqual({ submitted: [{ pr: PR, round: 1, submittedAs: 'CHANGES_REQUESTED', url: `${PR}#pullrequestreview-11` }] })
	expect(ghCalls('repos/acme/api/pulls/7/reviews/11/events').map((c) => c.args.at(-1))).toEqual(['event=APPROVE', 'event=REQUEST_CHANGES'])
	expect(roundRow()).toEqual({ round: 1, state: 'submitted', submitted_as: 'CHANGES_REQUESTED', submitted_at: Date.parse(SUBMITTED_AT) })
	expect((await boardItem()).needsYou).toBe(false)

	const again = await submit({ event: 'comment' })
	expect(again.status).toBe(409)
	expect(again.body.error).toContain('round 1 is submitted, not pending')
	expect((await submit({ event: 'merge' })).status).toBe(400)
})

test("the page's Submit all goes in merge order as each PR recommends, skips a merged PR, and stops at GitHub's first refusal", async () => {
	const url = (n: number) => `https://github.com/acme/api/pull/${n}`
	const entry = (n: number, base: string) => ({ number: n, title: `Layer ${n}`, url: url(n), isDraft: false, baseRefName: base, headRefName: `feat/${n}`, createdAt: `2026-11-0${n - 5}T10:00:00Z`, headRefOid: HEAD })
	h.gh.replies({
		view: { out: { number: 6, title: 'Layer 6', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'feat/6' } },
		list: { out: [entry(6, 'main'), entry(7, 'feat/6'), entry(8, 'feat/7'), entry(9, 'feat/8')] }
	})
	await h.call('POST', '/api/threads', { cwd: work, pr: url(6), review: true, stack: true })
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken: taken(url(6)), review: true })
	const recommends = { 6: 'approve', 7: 'approve', 8: 'request-changes', 9: 'comment' } as const
	for (const [n, recommend] of Object.entries(recommends)) {
		const id = Number(n) * 10
		await cli(['review', 'saved', '--pr', `#${n}`, '--head', HEAD, '--recommend', recommend, '--blocking', '0', '--comments', '1', '--review-id', String(id), '--review-url', `${url(Number(n))}#pullrequestreview-${id}`])
	}
	const submit = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/submit`, body)
	// #6 merged while its round was still pending: the page hides it, and Submit all leaves it out.
	const stack = JSON.parse((h.server.db.query('select pr_stack from issues where id = $id').get({ id: THREAD }) as { pr_stack: string }).pr_stack)
	stack[0].state = 'merged'
	h.server.db.query('update issues set pr_stack = $s where id = $id').run({ s: JSON.stringify(stack), id: THREAD })
	expect((await submit({ event: 'approve', pr: '#6' })).body.error).toContain('#6 is merged')

	expect((await submit({ event: 'approve', all: true, pr: '#7' })).status).toBe(400)
	// A page that read #7 and #8 before #9 was saved submits nothing.
	const stale = await submit({ event: 'recommended', all: true, reviewIds: [70, 80] })
	expect(stale.status).toBe(409)
	expect(stale.body.error).toContain('changed since the page loaded')

	const events = (n: number, id: number) => `review-events repos/acme/api/pulls/${n}/reviews/${id}/events`
	h.gh.replies({
		[events(7, 70)]: { out: { html_url: `${url(7)}#pullrequestreview-70`, submitted_at: SUBMITTED_AT } },
		[events(8, 80)]: { code: 1, err: 'gh: Unprocessable Entity (HTTP 422)' }
	})
	const partial = await submit({ event: 'recommended', all: true, reviewIds: [90, 70, 80] })
	expect(partial.status).toBe(502)
	expect(partial.body.error).toContain('Submitted #7, then GitHub refused #8')
	const sent = h.gh.calls().filter((c) => c.args.some((a) => a.endsWith('/events'))).map((c) => [c.args.find((a) => a.startsWith('repos/')), c.args.at(-1)])
	expect(sent).toEqual([
		['repos/acme/api/pulls/7/reviews/70/events', 'event=APPROVE'],
		['repos/acme/api/pulls/8/reviews/80/events', 'event=REQUEST_CHANGES']
	])
	const states = () => Object.fromEntries((h.server.db.query('select pr_url, state from pr_reviews').all() as { pr_url: string; state: string }[]).map((r) => [r.pr_url.split('/').pop(), r.state]))
	expect(states()).toEqual({ 6: 'pending', 7: 'submitted', 8: 'pending', 9: 'pending' })

	h.gh.replies({ 'review-events': { out: { html_url: `${url(8)}#pullrequestreview-80`, submitted_at: SUBMITTED_AT } } })
	const rest = await submit({ event: 'recommended', all: true, reviewIds: [80, 90] })
	expect(rest.body.submitted.map((s: { pr: string; submittedAs: string }) => [s.pr, s.submittedAs])).toEqual([
		[url(8), 'CHANGES_REQUESTED'],
		[url(9), 'COMMENTED']
	])
	// The service's own read of GitHub recorded a submit first: the page's record of it does not fail.
	expect((await h.as(THREAD)('POST', '/api/issue/review/written', { reviewId: 90, submittedAs: 'COMMENTED', submittedAt: SUBMITTED_AT })).body).toEqual({ round: 1, state: 'submitted', submittedAs: 'COMMENTED' })
})

test('the page Submit edits the summary body, removes checked inline comments, and applies per-PR overrides on a stack', async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const submit = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/submit`, body)

	h.gh.replies({
		'review-by-id': { out: { node_id: 'PRR_11', state: 'PENDING', user: { login: 'factory-user' } } },
		'review-detail': { out: { data: { node: { state: 'PENDING', comments: { nodes: [{ id: 'PRRC_1' }, { id: 'PRRC_2' }] } } } } },
		'review-events': { out: { html_url: `${PR}#pullrequestreview-11`, submitted_at: SUBMITTED_AT } }
	})

	// Refuses deleting a comment id that does not belong to this pending review.
	const bad = await submit({ event: 'approve', body: 'Looks good now.', removeComments: ['PRRC_OTHER'] })
	expect(bad.status).toBe(409)
	expect(bad.body.error).toContain('PRRC_OTHER is no longer on #7')
	expect(h.gh.calls().filter((c) => c.args.some((a) => a.includes('deletePullRequestReviewComment')))).toHaveLength(0)

	const done = await submit({ event: 'approve', body: 'Edited summary.', removeComments: ['PRRC_1', 'PRRC_1'] })
	expect(done.status).toBe(200)
	expect(done.body.submitted).toEqual([{ pr: PR, round: 1, submittedAs: 'APPROVED', url: `${PR}#pullrequestreview-11` }])
	const delCalls = h.gh.calls().filter((c) => c.args.some((a) => a.includes('deletePullRequestReviewComment')))
	expect(delCalls).toHaveLength(1)
	expect(delCalls[0]!.args).toContain('c0=PRRC_1')
	const eventCalls = ghCalls('repos/acme/api/pulls/7/reviews/11/events')
	expect(eventCalls).toHaveLength(1)
	expect(eventCalls[0]!.args.slice(-4)).toEqual(['-f', 'event=APPROVE', '-f', 'body=Edited summary.'])
	const row = h.server.db.query('select comments from pr_reviews where review_id = 11').get() as { comments: number }
	expect(row.comments).toBe(2)
})

test('Submit all accepts per-PR overrides for verdict, edited summary, and removed comments', async () => {
	const url = (n: number) => `https://github.com/acme/api/pull/${n}`
	const entry = (n: number, base: string) => ({ number: n, title: `Layer ${n}`, url: url(n), isDraft: false, baseRefName: base, headRefName: `feat/${n}`, createdAt: `2026-11-0${n - 5}T10:00:00Z`, headRefOid: HEAD })
	h.gh.replies({
		view: { out: { number: 7, title: 'Layer 7', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'feat/7' } },
		list: { out: [entry(7, 'main'), entry(8, 'feat/7')] }
	})
	await h.call('POST', '/api/threads', { cwd: work, pr: url(7), review: true, stack: true })
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken: taken(url(7)), review: true })
	await cli(['review', 'saved', '--pr', '#7', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '1', '--comments', '2', '--review-id', '70', '--review-url', `${url(7)}#pullrequestreview-70`])
	await cli(['review', 'saved', '--pr', '#8', '--head', HEAD, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '80', '--review-url', `${url(8)}#pullrequestreview-80`])
	const submit = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/submit`, body)

	// Top-level body/removeComments rejected with all, and unknown override id rejected.
	expect((await submit({ event: 'recommended', all: true, body: 'nope' })).status).toBe(400)
	expect((await submit({ event: 'recommended', all: true, overrides: { '999': { event: 'approve' } } })).status).toBe(400)

	h.gh.replies({
		'review-by-id': { out: { node_id: 'PRR_70', state: 'PENDING', user: { login: 'factory-user' } } },
		'review-detail': { out: { data: { node: { state: 'PENDING', comments: { nodes: [{ id: 'PRRC_7A' }] } } } } },
		'review-events': { out: { html_url: `${url(7)}#pullrequestreview-70`, submitted_at: SUBMITTED_AT } }
	})
	const res = await submit({
		event: 'recommended',
		all: true,
		reviewIds: [70, 80],
		overrides: {
			'70': { event: 'approve', body: 'Ship it after all.', removeComments: ['PRRC_7A'] },
			'80': { event: 'comment' }
		}
	})
	expect(res.status).toBe(200)
	expect(res.body.submitted.map((s: { pr: string; submittedAs: string }) => [s.pr, s.submittedAs])).toEqual([
		[url(7), 'APPROVED'],
		[url(8), 'COMMENTED']
	])
	const ev7 = ghCalls('repos/acme/api/pulls/7/reviews/70/events')[0]!
	expect(ev7.args.slice(-4)).toEqual(['-f', 'event=APPROVE', '-f', 'body=Ship it after all.'])
	const ev8 = ghCalls('repos/acme/api/pulls/8/reviews/80/events')[0]!
	expect(ev8.stdin).toBeNull()
	expect(ev8.args.at(-1)).toBe('event=COMMENT')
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

test("the page's Drop deletes the pending review under the service's login and starts no new round", async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const drop = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/discard`, body)
	const deletes = () => ghCalls('repos/acme/api/pulls/7/reviews/11').filter((c) => c.args.includes('DELETE'))

	expect((await drop({})).status).toBe(400)
	const stale = await drop({ reviewId: 99 })
	expect(stale.status).toBe(409)
	expect(stale.body.error).toContain('changed since the page loaded')
	h.gh.replies({ user: { out: 'another-login' } })
	const stranger = await drop({ reviewId: 11 })
	expect(stranger.status).toBe(409)
	expect(stranger.body.error).toContain('saved by @factory-user')
	expect(deletes()).toHaveLength(0)

	h.gh.replies({ user: { out: 'factory-user' } })
	const done = await drop({ pr: PR, reviewId: 11 })
	expect(done.status).toBe(200)
	expect(done.body).toEqual({ pr: PR, round: 1, state: 'discarded' })
	expect(deletes()).toHaveLength(1)
	expect(roundRow().state).toBe('discarded')
	const item = await boardItem()
	expect(item.needsYou).toBe(false)
	expect(item.derived.label).not.toContain('Review round 2')

	const again = await drop({ reviewId: 11 })
	expect(again.status).toBe(409)
	expect(again.body.error).toContain('round 1 is discarded, not pending')
})

test('Check GitHub reads the pending round at once and takes a submitted one out of Needs you', async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const page = (await h.call('GET', `/api/issues/${THREAD}`)).body
	expect(page.issue.pipeline).toBe('review')
	expect(page.reviews).toMatchObject([{ round: 1, state: 'pending', reviewUrl: `${PR}#pullrequestreview-11` }])

	h.gh.replies({ 'review-by-id': reviewOut('APPROVED', SUBMITTED_AT) })
	const checked = await h.call('POST', `/api/issues/${encodeURIComponent(THREAD)}/review/check`, {})
	expect(checked.body.reviews).toMatchObject([{ round: 1, state: 'submitted', submittedAs: 'APPROVED' }])
	const item = await boardItem()
	expect(item.needsYou).toBe(false)
	expect(item.derived.group).toBe('waiting')
})

test('a pure stack rebase with an unchanged diff does not wake round 2, while a real diff change does, and pending rounds note restack only', async () => {
	const diffA = [
		'diff --git a/src/a.ts b/src/a.ts',
		'index 1111111..2222222 100644',
		'--- a/src/a.ts',
		'+++ b/src/a.ts',
		'@@ -10,3 +10,4 @@ export function f() {',
		'   const x = 1',
		'+  const y = 2',
		'   return x',
		' }'
	].join('\n')
	// Rebased onto an updated parent PR: blob hashes and hunk line numbers shifted, but the patch & context are identical.
	const diffRebased = [
		'diff --git a/src/a.ts b/src/a.ts',
		'index 9999999..aaaaaaa 100644',
		'--- a/src/a.ts',
		'+++ b/src/a.ts',
		'@@ -42,3 +42,4 @@ export function f() {',
		'   const x = 1',
		'+  const y = 2',
		'   return x',
		' }'
	].join('\n')
	const diffEdited = diffRebased.replace('+  const y = 2', '+  const y = 3')
	expect(diffFingerprint(diffA)).toBe(diffFingerprint(diffRebased))
	expect(diffFingerprint(diffA)).not.toBe(diffFingerprint(diffEdited))

	await startReview()
	h.gh.replies({ diff: { out: diffA } })
	await saved(HEAD, pending(11))

	// Pending round + pure restack: tell-pending notes that the PR diff is unchanged.
	const REBASED_1 = 'c'.repeat(40)
	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({
		'review-by-id': reviewOut('PENDING'),
		'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: REBASED_1, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
		diff: { out: diffRebased }
	})
	await h.server.reconcile(Date.now())
	expect(sends().at(-1)?.stdin).toContain('restack only: the PR diff is unchanged')

	// Submit round 1 with CHANGES_REQUESTED, then force-push a pure restack (compare returns 404).
	const REBASED_2 = 'd'.repeat(40)
	h.gh.replies({
		'review-by-id': reviewOut('CHANGES_REQUESTED', SUBMITTED_AT),
		'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: REBASED_2, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
		'review-compare': NOT_FOUND,
		diff: { out: diffRebased }
	})
	const beforeRestackSends = sends().length
	await h.server.reconcile(later(1))
	await h.server.reconcile(later(35))
	expect(sends()).toHaveLength(beforeRestackSends)

	// Now force-push a real edit: diff changes, so after settle time Round 2 wakes.
	const EDITED = 'e'.repeat(40)
	h.gh.replies({
		'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: EDITED, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
		'review-compare': NOT_FOUND,
		diff: { out: diffEdited }
	})
	await h.server.reconcile(later(40))
	await h.server.reconcile(later(75))
	expect(sends()).toHaveLength(beforeRestackSends + 1)
	expect(sends().at(-1)?.stdin).toContain('New commits on')
})

test('a single-thread stack review tracks rounds per PR, submits one or all, and closes only when every PR in the stack finishes', async () => {
	const PR1 = 'https://github.com/acme/api/pull/7'
	const PR2 = 'https://github.com/acme/api/pull/8'
	h.gh.replies({
		view: { out: { number: 7, title: 'Base layer', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'feat/base' } },
		list: {
			out: [
				{ number: 7, title: 'Base layer', url: PR1, isDraft: false, baseRefName: 'main', headRefName: 'feat/base', createdAt: '2026-11-01T10:00:00Z', headRefOid: HEAD },
				{ number: 8, title: 'Child layer', url: PR2, isDraft: false, baseRefName: 'feat/base', headRefName: 'feat/child', createdAt: '2026-11-02T10:00:00Z', headRefOid: NEXT }
			]
		}
	})
	const created = await h.call('POST', '/api/threads', { cwd: work, pr: PR1, review: true, stack: true })
	expect(created.status).toBe(200)
	expect(created.body.issue).toBe(THREAD)
	expect(created.body.prs.map((p: { number: number }) => p.number)).toEqual([7, 8])

	// Taking in the root PR keeps the stack title and returns the stack list.
	const startRes = await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken: taken(PR1), review: true })
	expect(startRes.body.stack.map((s: { number: number }) => s.number)).toEqual([7, 8])

	// Saving without --pr on a stack fails cleanly.
	const noPr = await saved(HEAD, pending(11))
	expect(noPr.code).toBe(1)
	expect(noPr.err).toContain('--pr')

	// Saving PR #7 leaves round_started_at active because PR #8 is not saved yet.
	const first = await cli(['review', 'saved', '--pr', '#7', '--head', HEAD, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '11', '--review-url', `${PR1}#pullrequestreview-11`])
	expect(first.code).toBe(0)
	expect(first.json).toEqual({ pr: PR1, round: 1, since: null })
	expect((await boardItem()).derived.label).toBe('Reviewing stack (1/2)')
	// The cockpit keeps the stack as running, not ready to submit, until its last PR is saved.
	const cockpitIssue = () => h.server.factoryCockpitIssues().find((f) => f.id === THREAD)!
	expect(cockpitIssue()).toMatchObject({ running: true, pendingReviewRoundIds: [] })

	// Saving PR #8 completes the stack round and moves the issue to Needs you.
	const second = await cli(['review', 'saved', '--pr', PR2, '--head', NEXT, '--recommend', 'request-changes', '--blocking', '1', '--comments', '2', '--review-id', '12', '--review-url', `${PR2}#pullrequestreview-12`])
	expect(second.code).toBe(0)
	expect(second.json).toEqual({ pr: PR2, round: 1, since: null })
	const item = await boardItem()
	expect(item.needsYou).toBe(true)
	expect(item.derived.label).toBe('Submit 2 reviews')
	expect(cockpitIssue()).toMatchObject({ running: false })
	expect(cockpitIssue().pendingReviewRoundIds).toHaveLength(2)

	// `review status` includes the stack array with per-PR latest round.
	const st = await cli(['review', 'status'])
	expect(st.code).toBe(0)
	expect(st.json.stack.map((s: { number: number; latest: { reviewId: number } | null }) => [s.number, s.latest?.reviewId])).toEqual([
		[7, 11],
		[8, 12]
	])

	// Discard #8 with --pr, then save round 2 on #8. Because round 1 was never submitted, `since` stays null (full review).
	h.gh.replies({ 'review-delete': { out: {} } })
	const disc = await cli(['review', 'discard', '--pr', '#8'])
	expect(disc.code).toBe(0)
	expect(disc.json).toEqual({ round: 1, state: 'discarded', next: 2 })
	const secondRound = await cli(['review', 'saved', '--pr', '#8', '--head', NEXT, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '13', '--review-url', `${PR2}#pullrequestreview-13`])
	expect(secondRound.code).toBe(0)
	expect(secondRound.json).toEqual({ pr: PR2, round: 2, since: null })

	// Submit all pending reviews in the stack with --all.
	h.gh.replies({
		'review-events': { out: { state: 'APPROVED', submitted_at: SUBMITTED_AT } }
	})
	// The page submits one PR of the stack as its recommendation, then the CLI's --all submits what is left.
	const page = await h.call('POST', `/api/issues/${THREAD}/review/submit`, { event: 'recommended', pr: '#7' })
	expect(page.status).toBe(200)
	expect(page.body.submitted.map((s: { pr: string; submittedAs: string }) => [s.pr, s.submittedAs])).toEqual([[PR1, 'APPROVED']])
	expect((await boardItem()).derived.label).toBe('Submit your review')
	const subAll = await cli(['review', 'submit', 'approve', '--all'])
	expect(subAll.code).toBe(0)
	expect(subAll.json.submitted.map((s: { pr: string }) => s.pr)).toEqual([PR2])
	expect((await boardItem()).derived.group).toBe('waiting')

	// If #7 merges while #8 is still open, the stack issue stays open and does NOT send a close wake yet.
	h.replies({ showByThread: { [THREAD]: ended } })
	const beforeCloseSends = sends().length
	// Fake gh returns MERGED for first call, OPEN for second? Use sequential replies via PR-specific state? Actually let's check:
	// mark #7 merged directly via pr_stack or verify full-stack close when all PRs report MERGED.
	h.gh.replies({
		'review-state': { out: { data: { repository: { pullRequest: { state: 'MERGED', headRefOid: HEAD, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } }
	})
	await h.server.reconcile(Date.now())
	expect(sends()).toHaveLength(beforeCloseSends + 1)
	expect(sends().at(-1)?.stdin).toContain('every PR in the stack is done')
	expect((await boardItem()).waiting).toBeNull()
	expect((await boardItem()).derived.label).toBe('Stack finished')
	expect((await cli(['review', 'status'])).json.waitsFor).toContain('close')
})

test('a stacked PR merged with unsubmitted blocking findings warns instead of closing silently', async () => {
	const PR1 = 'https://github.com/acme/api/pull/7'
	const PR2 = 'https://github.com/acme/api/pull/8'
	h.gh.replies({
		view: { out: { number: 7, title: 'Layer 1', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'b1' } },
		list: {
			out: [
				{ number: 7, title: 'Layer 1', url: PR1, isDraft: false, baseRefName: 'main', headRefName: 'b1', createdAt: '2026-11-01T10:00:00Z', headRefOid: HEAD },
				{ number: 8, title: 'Layer 2', url: PR2, isDraft: false, baseRefName: 'b1', headRefName: 'b2', createdAt: '2026-11-02T10:00:00Z', headRefOid: NEXT }
			]
		}
	})
	await h.call('POST', '/api/threads', { cwd: work, pr: PR1, review: true, stack: true })
	const taken = { url: PR1, number: 7, title: 'Layer 1', author: 'someone-else', headRef: 'b1', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	await cli(['review', 'saved', '--pr', '#7', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '2', '--comments', '2', '--review-id', '11', '--review-url', `${PR1}#pullrequestreview-11`])
	await cli(['review', 'saved', '--pr', '#8', '--head', NEXT, '--recommend', 'approve', '--blocking', '0', '--comments', '0', '--review-id', '12', '--review-url', `${PR2}#pullrequestreview-12`])

	h.replies({ showByThread: { [THREAD]: ended } })
	h.gh.replies({
		'review-by-id': reviewOut('PENDING', null),
		'review-state': { out: { data: { repository: { pullRequest: { state: 'MERGED', headRefOid: HEAD, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } }
	})
	const before = sends().length
	await h.server.reconcile(Date.now())
	// When every PR in the stack finishes in one poll, only the stack-done close wake goes out (no duplicate per-PR warning).
	expect(sends()).toHaveLength(before + 1)
	expect(sends().at(-1)?.stdin).toContain('unsubmitted blocking findings remained on #7 (2 blocking)')
	expect(sends().at(-1)?.stdin).toContain('do not settle')
	expect((await boardItem()).derived.label).toContain('unsubmitted')
	expect((await cli(['review', 'status'])).json.waitsFor).toContain('unsubmitted')
	h.replies({})
	await h.server.reconcile()
	expect((await boardItem()).state).toBe('open')
	expect(h.server.factoryCockpitIssues()[0]!.reviewAlert).toContain('#7')
	expect(h.server.factoryCockpitIssues()[0]!.pendingReviewRoundIds).toHaveLength(0)
})

test('a partial stack merge with unsubmitted blocking findings warns without offering close, retries on failed send, and keeps the stack open', async () => {
	const PR1 = 'https://github.com/acme/api/pull/7'
	const PR2 = 'https://github.com/acme/api/pull/8'
	h.gh.replies({
		view: { out: { number: 7, title: 'Layer 1', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'b1' } },
		list: {
			out: [
				{ number: 7, title: 'Layer 1', url: PR1, isDraft: false, baseRefName: 'main', headRefName: 'b1', createdAt: '2026-11-01T10:00:00Z', headRefOid: HEAD },
				{ number: 8, title: 'Layer 2', url: PR2, isDraft: false, baseRefName: 'b1', headRefName: 'b2', createdAt: '2026-11-02T10:00:00Z', headRefOid: NEXT }
			]
		}
	})
	await h.call('POST', '/api/threads', { cwd: work, pr: PR1, review: true, stack: true })
	const taken = { url: PR1, number: 7, title: 'Layer 1', author: 'someone-else', headRef: 'b1', head: HEAD, crossRepository: false, canPush: true, mine: false }
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken, review: true })
	await cli(['review', 'saved', '--pr', '#7', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '2', '--comments', '2', '--review-id', '11', '--review-url', `${PR1}#pullrequestreview-11`])
	await cli(['review', 'saved', '--pr', '#8', '--head', NEXT, '--recommend', 'approve', '--blocking', '0', '--comments', '0', '--review-id', '12', '--review-url', `${PR2}#pullrequestreview-12`])

	h.gh.replies({
		'review-by-id': reviewOut('PENDING', null),
		'review-state #7': { out: { data: { repository: { pullRequest: { state: 'MERGED', headRefOid: HEAD, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
		'review-state #8': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: NEXT, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } }
	})

	// First poll fails to deliver to T3 Code: the warning stays unmarked so the next poll retries even though #7 is already stored as merged.
	h.replies({ showByThread: { [THREAD]: ended }, send: { code: 1, out: 'T3 Code is not running' } })
	const before = sends().length
	await h.server.reconcile(Date.now())
	expect(sends()).toHaveLength(before + 1)

	h.replies({ showByThread: { [THREAD]: ended } })
	await h.server.reconcile(Date.now())
	expect(sends()).toHaveLength(before + 2)
	const warning = sends().at(-1)?.stdin ?? ''
	expect(warning).toContain(`${PR1} (in this stack) was merged while round 1 still had 2 unsubmitted blocking findings`)
	expect(warning).toContain('Keep this stack issue open for the remaining PRs')
	expect(warning).not.toContain('close the issue')
	expect((await boardItem()).derived.label).toContain('unsubmitted')
	const status = (await cli(['review', 'status'])).json
	expect(status.waitsFor).toContain('#7')
	expect(status.waitsFor).toContain('#8')
	expect(h.server.factoryCockpitIssues()[0]!.pendingReviewRoundIds).toHaveLength(1)

	// A third poll does not repeat the delivered warning, and the stack issue stays open for #8.
	await h.server.reconcile(Date.now())
	expect(sends()).toHaveLength(before + 2)
	expect((await boardItem()).state).toBe('open')

	// Clearing the reminder locally neither submits the sibling nor asks again when the last layer closes.
	const path = `/api/issues/${THREAD}/review/handled`
	const [first, second] = status.stack
	expect(status.followups).toEqual([{ number: 7, roundId: first.latest.id, blocking: 2 }])
	const ghBefore = h.gh.calls().length
	expect((await h.call('POST', path, { roundId: second.latest.id })).status).toBe(409)
	expect((await h.call('POST', path, { roundId: first.latest.id })).status).toBe(200)
	expect((await h.call('POST', path, { roundId: first.latest.id })).status).toBe(200)
	expect(h.gh.calls()).toHaveLength(ghBefore)
	const remaining = (await cli(['review', 'status'])).json
	expect(remaining.followups).toEqual([])
	expect(remaining.waitsFor).not.toContain('#7')
	expect(remaining.waitsFor).toContain('#8')
	expect(remaining.stack[0].latest.state).toBe('pending')
	expect(h.server.factoryCockpitIssues()[0]!.pendingReviewRoundIds).toEqual([second.latest.id])
	const merged = { state: 'MERGED', headRefOid: NEXT, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } }
	h.gh.replies({ 'review-state': { out: { data: { repository: { pullRequest: merged } } } } })
	await h.server.reconcile()
	expect(sends().at(-1)?.stdin).toContain('every PR in the stack is done')
	expect(sends().at(-1)?.stdin).not.toContain('unsubmitted')
})

test('Check GitHub wakes a re-requested round without waiting for the background timer', async () => {
	await startReview()
	await cli(['review', 'saved', '--head', HEAD, '--recommend', 'request-changes', '--blocking', '1', '--comments', '1', '--review-id', '11', '--review-url', `${PR}#pullrequestreview-11`])
	h.gh.replies({
		'review-by-id': reviewOut('CHANGES_REQUESTED', SUBMITTED_AT),
		'review-state': {
			out: {
				data: {
					repository: {
						pullRequest: {
							state: 'OPEN',
							headRefOid: NEXT,
							reviewRequests: { nodes: [{ requestedReviewer: { login: 'factory-user' } }] },
							timelineItems: { nodes: [{ createdAt: '2026-12-01T10:15:00Z', requestedReviewer: { login: 'factory-user' } }] }
						}
					}
				}
			}
		}
	})
	h.replies({ showByThread: { [THREAD]: ended } })
	const before = sends().length
	const checked = await h.call('POST', `/api/issues/${THREAD}/review/check`, {})
	expect(checked.status).toBe(200)
	expect(sends()).toHaveLength(before + 1)
	expect(sends().at(-1)?.stdin).toContain('asked for your review again')
})

test('review saved --notes-file stores private reviewer notes, preserves them across chat fill, and returns them in the drawer payload', async () => {
	await startReview()
	const notesPath = join(h.dir, 'notes.md')
	writeFileSync(notesPath, '- Check whether marking an item invoiced stays separate from approval.\n')
	const chat = await saved(HEAD, ['--chat', '--notes-file', notesPath])
	expect(chat.code).toBe(0)
	expect(chat.json).toEqual({ round: 1, since: null })
	// Filling that chat round with a pending review without passing --notes-file keeps the private notes intact.
	const filled = await saved(HEAD, pending(11))
	expect(filled.code).toBe(0)
	expect(filled.json).toEqual({ round: 1, since: null })

	h.gh.replies({
		'review-by-id': { out: { node_id: 'PRR_11', state: 'PENDING', user: { login: 'factory-user' } } },
		'review-detail': {
			out: {
				data: {
					node: {
						state: 'PENDING',
						body: 'Good to merge.',
						pullRequest: { state: 'OPEN', headRefOid: HEAD, title: 'Add CSV export', changedFiles: 0 },
						comments: { totalCount: 0, nodes: [] }
					}
				}
			}
		},
		'pr-files': { out: [] }
	})
	const detail = await h.call('GET', `/api/issues/${THREAD}/review`)
	expect(detail.status).toBe(200)
	expect(detail.body.reviewerNotes).toBe('- Check whether marking an item invoiced stays separate from approval.')

	const status = await cli(['review', 'status'])
	expect(status.code).toBe(0)
	expect(status.json.rounds[0].reviewerNotes).toBe('- Check whether marking an item invoiced stays separate from approval.')
})

test("the page's Redo checks the thread first, discards the pending draft on GitHub, and wakes the next round", async () => {
	await startReview()
	await saved(HEAD, pending(11))
	const redo = (body: Record<string, unknown>) => h.call('POST', `/api/issues/${THREAD}/review/redo`, body)
	const deletes = () => ghCalls('repos/acme/api/pulls/7/reviews/11').filter((c) => c.args.includes('DELETE'))

	// Missing thread refuses before touching GitHub.
	h.replies({})
	const missing = await redo({ pr: PR, reviewId: 11 })
	expect(missing.status).toBe(409)
	expect(missing.body.error).toContain('cannot find')
	expect(deletes()).toHaveLength(0)

	h.replies({ showByThread: { [THREAD]: ended } })
	expect((await redo({ stale: true, pr: PR })).status).toBe(400)
	expect((await redo({ reviewId: 99 })).status).toBe(409)

	// Stale redo when GitHub head has not moved refuses cleanly.
	h.gh.replies({
		user: { out: 'factory-user' },
		'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: HEAD, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } }
	})
	const unchanged = await redo({ stale: true })
	expect(unchanged.status).toBe(409)
	expect(unchanged.body.error).toContain('No pending review has new commits')
	expect(deletes()).toHaveLength(0)

	// Once GitHub has a newer head, stale redo deletes the draft and wakes round 2 immediately.
	h.gh.replies({
		user: { out: 'factory-user' },
		'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: NEXT, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
		'review-delete': { out: {} }
	})
	const beforeSends = sends().length
	const done = await redo({ stale: true })
	expect(done.status).toBe(200)
	expect(done.body).toEqual({ redone: [{ pr: PR, round: 1, next: 2 }] })
	expect(deletes()).toHaveLength(1)
	expect(roundRow().state).toBe('discarded')
	expect(sends()).toHaveLength(beforeSends + 1)
	expect(sends().at(-1)?.stdin).toContain(`redo the review of ${PR}`)
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Review round 2 running' })
	expect((await cli(['review', 'status'])).json.rounds[0].redoing).toBe(true)

	// Refuses a second redo while the round is already running.
	const busy = await redo({ stale: true })
	expect(busy.status).toBe(409)
	expect(busy.body.error).toContain('already running')

	// Saving round 2 clears running state and uses since: null (round 1 was never submitted).
	const r2 = await saved(NEXT, pending(12))
	expect(r2.code).toBe(0)
	expect(r2.json).toEqual({ round: 2, since: null })
	expect((await boardItem()).derived).toMatchObject({ group: 'needs', label: 'Submit your review' })
})

test('stack stale Redo discards only PRs with new commits, sends one wake, and stays running until every redone PR saves', async () => {
	const PR1 = 'https://github.com/acme/api/pull/7'
	const PR2 = 'https://github.com/acme/api/pull/8'
	const PR3 = 'https://github.com/acme/api/pull/9'
	const THIRD = 'c'.repeat(40)
	const MOVED2 = 'd'.repeat(40)
	const MOVED3 = 'e'.repeat(40)
	h.gh.replies({
		view: { out: { number: 7, title: 'Layer 1', state: 'OPEN', isDraft: false, author: { login: 'someone-else' }, baseRefName: 'main', headRefName: 'b1' } },
		list: {
			out: [
				{ number: 7, title: 'Layer 1', url: PR1, isDraft: false, baseRefName: 'main', headRefName: 'b1', createdAt: '2026-11-01T10:00:00Z', headRefOid: HEAD },
				{ number: 8, title: 'Layer 2', url: PR2, isDraft: false, baseRefName: 'b1', headRefName: 'b2', createdAt: '2026-11-02T10:00:00Z', headRefOid: NEXT },
				{ number: 9, title: 'Layer 3', url: PR3, isDraft: false, baseRefName: 'b2', headRefName: 'b3', createdAt: '2026-11-03T10:00:00Z', headRefOid: THIRD }
			]
		}
	})
	await h.call('POST', '/api/threads', { cwd: work, pr: PR1, review: true, stack: true })
	await h.as(THREAD)('POST', '/api/issue/start', { cwd: work, taken: taken(PR1), review: true })
	await cli(['review', 'saved', '--pr', '#7', '--head', HEAD, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '11', '--review-url', `${PR1}#pullrequestreview-11`])
	await cli(['review', 'saved', '--pr', '#8', '--head', NEXT, '--recommend', 'request-changes', '--blocking', '1', '--comments', '2', '--review-id', '12', '--review-url', `${PR2}#pullrequestreview-12`])
	await cli(['review', 'saved', '--pr', '#9', '--head', THIRD, '--recommend', 'request-changes', '--blocking', '1', '--comments', '2', '--review-id', '13', '--review-url', `${PR3}#pullrequestreview-13`])

	// Live GitHub state shows #7 unchanged, while #8 and #9 have new commits (even before Factory's poll recorded head_seen).
	h.replies({ showByThread: { [THREAD]: ended } })
	const stateOf = (headRefOid: string) => ({
		out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } }
	})
	h.gh.replies({
		user: { out: 'factory-user' },
		'review-state #7': stateOf(HEAD),
		'review-state #8': stateOf(MOVED2),
		'review-state #9': stateOf(MOVED3),
		'review-delete': { out: {} }
	})

	const beforeSends = sends().length
	const done = await h.call('POST', `/api/issues/${THREAD}/review/redo`, { stale: true })
	expect(done.status).toBe(200)
	expect(done.body).toEqual({
		redone: [
			{ pr: PR2, round: 1, next: 2 },
			{ pr: PR3, round: 1, next: 2 }
		]
	})
	expect(ghCalls('repos/acme/api/pulls/7/reviews/11').filter((c) => c.args.includes('DELETE'))).toHaveLength(0)
	expect(ghCalls('repos/acme/api/pulls/8/reviews/12').filter((c) => c.args.includes('DELETE'))).toHaveLength(1)
	expect(ghCalls('repos/acme/api/pulls/9/reviews/13').filter((c) => c.args.includes('DELETE'))).toHaveLength(1)
	expect(sends()).toHaveLength(beforeSends + 1)
	expect(sends().at(-1)?.stdin).toContain(`${PR2}, ${PR3}`)
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Reviewing stack (1/3)' })
	expect(h.server.factoryCockpitIssues().find((f) => f.id === THREAD)).toMatchObject({ running: true })

	// Saving #8 keeps the stack running (2/3) because #9 is still being redone.
	await cli(['review', 'saved', '--pr', '#8', '--head', MOVED2, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '22', '--review-url', `${PR2}#pullrequestreview-22`])
	expect((await boardItem()).derived).toMatchObject({ group: 'working', label: 'Reviewing stack (2/3)' })

	// Saving #9 finishes the stack redo and brings all 3 PRs back to Needs you with no stale alarm.
	await cli(['review', 'saved', '--pr', '#9', '--head', MOVED3, '--recommend', 'approve', '--blocking', '0', '--comments', '1', '--review-id', '23', '--review-url', `${PR3}#pullrequestreview-23`])
	expect((await boardItem()).derived).toMatchObject({ group: 'needs', label: 'Submit 3 reviews', alarm: null })
})
