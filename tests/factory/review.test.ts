// The review loop end to end: the real CLI runs the fake `gh` as the thread would, against the service.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { readPr } from '../../.claude/skills/factory/app/gh.ts'
import { FAKE_T3, git, pushFile, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { HEAD, bot, comment, member, outsider, rawPr, review, thread } from './fixtures/pr-builder.ts'

// Each test runs the CLI several times, a few hundred milliseconds each.
setDefaultTimeout(30_000)

const CLI = join(APP_DIR, 'cli.ts')
let h: Harness
let work: string
const as = (path: string, body: Record<string, unknown> = {}) => h.as('t1')('POST', path, body)
const PR = 'https://github.com/acme/api/pull/7'
const idle = { code: 0, out: JSON.stringify({ thread: { status: 'completed', pendingRequestCount: 0 } }) }
const busy = { code: 0, out: JSON.stringify({ thread: { status: 'running', pendingRequestCount: 0 } }) }

beforeEach(async () => {
	h = setup()
	work = scratchRepo(h.dir).work
	await as('/api/issue/start', { cwd: work, title: 'Exports time out' })
	await as('/api/issue/update', { pr: PR })
})
afterEach(() => h.close())

/** Runs the CLI without blocking: this process also runs the service it talks to. */
async function cli(args: string[], stdin?: string) {
	const proc = Bun.spawn(['bun', CLI, ...args], {
		cwd: work,
		stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			...h.gh.env,
			FACTORY_HOME: h.home,
			FACTORY_PORT: String(h.port),
			FACTORY_T3: FAKE_T3,
			T3CODE_THREAD_ID: 't1'
		}
	})
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	return { code, json: out ? JSON.parse(out) : null, err }
}
const ghCalls = (word: string) => h.gh.calls().filter((c) => c.args.join(' ').includes(word))
const sends = () => h.calls().filter((c) => c.args[1] === 'send')
const issue = async () => (await h.call('GET', '/api/issues/t1')).body

async function storeResults() {
	const implement = (await as('/api/issue/run', { stage: 'implement' })).body.run
	await h.as('c1')('POST', `/api/runs/${implement}/report`, {
		text: 'done',
		done: true,
		result: {
			outcome: 'done',
			result: {
				built: 'Exports of any size now finish',
				prUrl: PR,
				commit: HEAD,
				claims: [{ claim: 'Exports finish', evidence: 'export.test.ts passed' }],
				notChecked: ['Accounts over 1M rows'],
				leftOut: [],
				decisions: [
					{ decision: 'Kept CSV', confidence: 'high' },
					{ decision: 'Batch size 500', confidence: 'low' }
				]
			}
		}
	})
	const reviewRun = (await as('/api/issue/run', { stage: 'review', head: HEAD })).body.run
	await h.as('c2')('POST', `/api/runs/${reviewRun}/report`, {
		text: 'clean',
		done: true,
		result: {
			outcome: 'done',
			result: { commit: HEAD, findings: [], reproductionOnHead: 'passes', testsFailWithoutFix: true, risk: { door: 'two-way', reach: 'module', unrelated: [], focus: ['src/export.ts:40'] }, reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }] }
		}
	})
}

test('pr sync stores 120 threads, 150 reviews and 130 comments read over several pages', async () => {
	const many = rawPr({
		threads: Array.from({ length: 120 }, (_, i) => thread([comment(bot(), `nit ${i}`, 1)], { resolved: true })),
		reviews: Array.from({ length: 150 }, () => review(bot(), 'COMMENTED', 1)),
		comments: Array.from({ length: 130 }, () => comment(outsider(), '+1', 1))
	})
	h.gh.pr(many)
	const read = await readPr(PR)
	expect([read.threads.length, read.reviews.length, read.comments.length]).toEqual([120, 150, 130])
	const res = await cli(['pr', 'sync'])
	expect(res.code).toBe(0)
	expect(res.json.hidden).toBe(130)
	expect((await issue()).items).toHaveLength(400)
})

test('two syncs over the same PR print the same work and change nothing', async () => {
	h.gh.pr(rawPr({ threads: [thread([comment(member('anna'), 'Close the stream', 1)])] }))
	const first = (await await cli(['pr', 'sync'])).json
	const second = (await await cli(['pr', 'sync'])).json
	expect(second.needsAction.map((i: { id: string }) => i.id)).toEqual(first.needsAction.map((i: { id: string }) => i.id))
	expect(second.gate).toEqual(first.gate)
	expect(second.round).toEqual({ n: 1, pushes: 0 })
	const detail = (await h.call('GET', '/api/issues/t1')).body
	expect(detail.round).toMatchObject({ n: 1, pushes: 0, startHead: HEAD, lastHead: HEAD, endedAt: null })
	expect(detail.rounds[0].startedAt).toBeNumber()
	expect(detail.rounds[0].started_at).toBeUndefined()
	expect(first.needsAction[0].isNew).toBe(true)
	expect(second.needsAction[0].isNew).toBe(false)
})

test("the board shows the lines an issue's PR adds and deletes once the PR is read", async () => {
	const size = async () => (await h.call('GET', '/api/board')).body.issues[0].size
	expect(await size()).toBeNull()
	h.gh.pr(rawPr({ view: { additions: 412, deletions: 38, changedFiles: 9 } }))
	await cli(['pr', 'sync'])
	expect(await size()).toEqual({ added: 412, deleted: 38, files: 9 })
})

test('pr ready marks the PR ready without waiting for checks, and adds the reviewer notes to its body', async () => {
	await storeResults()
	h.gh.pr({ ...rawPr({ view: { isDraft: true }, required: [{ name: 'tests', bucket: 'pending' }] }), body: 'Fixes #4\n\nEvidence: tests' })
	const res = await cli(['pr', 'ready'])
	expect(res.code).toBe(0)
	expect(ghCalls('pr ready')).toHaveLength(1)
	const body = ghCalls('pr edit')[0]!.stdin!
	expect(body.startsWith('Fixes #4\n\nEvidence: tests')).toBe(true)
	expect(body.indexOf('(low) Batch size 500')).toBeLessThan(body.indexOf('(high) Kept CSV'))
	expect(body).toContain('- Accounts over 1M rows')
	expect(body).toContain('- src/export.ts:40')
	expect(body).not.toContain('/#/issue/')
})

test('pr ready links the factory page from the body of a private repository', async () => {
	await storeResults()
	h.gh.pr({ ...rawPr({ view: { isDraft: true } }), body: 'Fixes #4' })
	h.gh.replies({ repo: { out: 'true' } })
	expect((await cli(['pr', 'ready'])).code).toBe(0)
	expect(ghCalls('repos/acme/api --jq .private')).toHaveLength(1)
	expect(ghCalls('pr edit')[0]!.stdin!).toContain(`(http://127.0.0.1:${h.port}/#/issue/t1)`)
})

test('pr ready --request waits for green checks, the bots and their items, and leaves the author out', async () => {
	await h.call('PUT', '/api/settings/repo:acme/api', { reviewers: ['anna', 'maintainer', 'acme/backend'], bots: ['greptile-apps[bot]'] })
	await as('/api/issue/start', {})
	h.gh.pr(rawPr({ required: [{ name: 'tests', bucket: 'pending' }] }))
	expect((await await cli(['pr', 'ready', '--request'])).err).toContain('checks are pending')
	h.gh.pr(rawPr())
	expect((await await cli(['pr', 'ready', '--request'])).err).toContain('has not reviewed the head')
	const botThread = thread([comment(bot(), 'Possible null', 1)])
	h.gh.pr(rawPr({ reviews: [review(bot(), 'COMMENTED', 1)], threads: [botThread] }))
	expect((await await cli(['pr', 'ready', '--request'])).err).toContain('bot item(s) need action')
	await cli(['pr', 'ignore', botThread.id, '-'], 'A false positive: the value is checked above')
	const res = await cli(['pr', 'ready', '--request'])
	expect(res.code).toBe(0)
	expect(ghCalls('--add-reviewer')[0]!.args).toContain('anna,acme/backend')
})

test('waiting on a review is not stuck: no nudge, shown as waiting, overdue after the setting', async () => {
	await as('/api/issue/wait', { on: 'review', note: 'anna' })
	h.replies({ showByThread: { t1: idle } })
	await h.server.checkQuiet(Date.now() + 5 * 60 * 60_000)
	expect(sends()).toHaveLength(0)
	let board = (await h.call('GET', '/api/board')).body
	expect(board.issues[0].waiting).toMatchObject({ on: 'review', note: 'anna', overdue: false })
	expect(board.needsYou).toBe(0)
	h.server.db.query(`update issues set waiting_since = $at`).run({ at: Date.now() - 25 * 60 * 60_000 })
	board = (await h.call('GET', '/api/board')).body
	expect(board.issues[0].waiting.overdue).toBe(true)
	await as('/api/issue/report', { text: 'back to work' })
	expect((await h.call('GET', '/api/board')).body.issues[0].waiting).toBeNull()
})

test('the safety net wakes an idle thread with work three times, 30 minutes apart, then asks the user', async () => {
	h.gh.pr(rawPr({ threads: [thread([comment(member('anna'), 'Close the stream', 1)])] }))
	await as('/api/issue/wait', { on: 'review' })
	h.replies({ showByThread: { t1: idle } })
	const at = (minutes: number) => Date.now() + minutes * 60_000
	await h.server.reconcile(at(0))
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('review item(s) need action')
	await h.server.reconcile(at(10))
	expect(sends()).toHaveLength(1)
	await h.server.reconcile(at(31))
	await h.server.reconcile(at(62))
	await h.server.reconcile(at(93))
	expect(sends()).toHaveLength(3)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(1)
	await cli(['pr', 'sync'])
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
})

test('the safety net sends nothing while nothing needs the thread, or while it works', async () => {
	h.gh.pr(rawPr({ required: [{ name: 'tests', bucket: 'pending' }] }))
	await as('/api/issue/wait', { on: 'checks' })
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
	h.gh.pr(rawPr())
	h.replies({ showByThread: { t1: busy } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()[0]!.stdin).toContain('the checks pass')
})

test('a PR merged or closed while T3 no longer has the thread closes the issue', async () => {
	h.gh.pr(rawPr({ view: { state: 'MERGED', mergedBy: { login: 'anna' } } }))
	await as('/api/issue/wait', { on: 'merge' })
	await h.server.reconcile()
	const merged = (await issue()).issue
	expect([merged.state, merged.outcome, merged.deploy]).toEqual(['shipped', 'shipped', 'unverified'])
	expect(merged.summary).toContain('@anna')

	await h.as('t2')('POST', '/api/issue/start', { cwd: work, title: 'Second' })
	await h.as('t2')('POST', '/api/issue/update', { pr: 'https://github.com/acme/api/pull/8' })
	await h.as('t2')('POST', '/api/issue/wait', { on: 'review' })
	h.gh.pr(rawPr({ view: { state: 'CLOSED' } }))
	await h.server.reconcile()
	expect((await h.call('GET', '/api/issues/t2')).body.issue.outcome).toBe('dropped')
})

test("when the service's gh cannot read the PR, the safety net says it is off and sends nothing", async () => {
	h.gh.replies({ view: { code: 1, out: 'HTTP 404: Not Found' } })
	await as('/api/issue/wait', { on: 'review' })
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
	expect((await issue()).waiting.safetyNet).toContain('off')
})

test('reply --fixed posts the commit with the note and the marker, resolves, and records; a foreign commit is refused', async () => {
	const ask = thread([comment(member('anna'), 'Close the stream', 1)])
	h.gh.pr(rawPr({ threads: [ask] }))
	await cli(['pr', 'sync'])
	h.gh.replies({ compare: { out: 'diverged' } })
	const refused = await cli(['pr', 'reply', ask.id, '--fixed', 'deadbeef'])
	expect(refused.err).toContain('is not in the PR')
	expect(ghCalls('addPullRequestReviewThreadReply')).toHaveLength(0)
	h.gh.replies({})
	const res = await cli(['pr', 'reply', ask.id, '--fixed', 'abc1234', '-'], 'Closed the stream in finally.')
	expect(res.code).toBe(0)
	const body = ghCalls('addPullRequestReviewThreadReply')[0]!.args.find((a) => a.startsWith('body='))!
	expect(body).not.toContain('[!NOTE]')
	expect(body).toContain('Fixed in [`abc1234`](https://github.com/acme/api/commit/abc1234). Closed the stream in finally.')
	expect(body).toMatch(/<sub>\*Via .+ on behalf of factory-user\*<\/sub>\n\n<!-- factory:t1 -->/)
	expect(body.indexOf('<sub>*Via ')).toBeGreaterThan(body.indexOf('Closed the stream in finally.'))
	expect(ghCalls('resolveReviewThread')).toHaveLength(1)
	const item = (await issue()).items[0]
	expect(item).toMatchObject({ handled: 'fixed', handledCommit: 'abc1234', state: 'resolved', needsAction: false })
})

test("declining a person's conversation leaves it open; a bot's is resolved; ignore writes nothing", async () => {
	const person = thread([comment(member('anna'), 'Rename it', 1)])
	const botty = thread([comment(bot(), 'Maybe null', 1)])
	h.gh.pr(rawPr({ threads: [person, botty] }))
	await cli(['pr', 'sync'])
	await cli(['pr', 'reply', person.id, '--declined', '-'], '`total` is the domain term')
	expect(ghCalls('resolveReviewThread')).toHaveLength(0)
	await cli(['pr', 'reply', botty.id, '--declined', '-'], 'Checked on line 3')
	expect(ghCalls('resolveReviewThread')).toHaveLength(1)
	const writes = h.gh.calls().length
	const extra = thread([comment(bot(), 'Style', 1)])
	h.gh.pr(rawPr({ threads: [person, botty, extra] }))
	await cli(['pr', 'sync'])
	await cli(['pr', 'ignore', extra.id])
	expect(h.gh.calls().slice(writes).every((c) => !c.args.join(' ').match(/mutation|pr comment|pr edit/))).toBe(true)
	const gate = (await await cli(['gate'])).json
	expect(gate.blockers.map((b: { code: string }) => b.code)).toContain('threads')
})

test('round posts one summary, asks again who requested changes, and leaves nothing to act on', async () => {
	const ask = thread([comment(member('anna'), 'Close the stream', 1)])
	h.gh.pr(rawPr({ threads: [ask], reviews: [review(member('anna'), 'CHANGES_REQUESTED', 2, 'See the thread')] }))
	const synced = (await await cli(['pr', 'sync'])).json
	expect(synced.needsAction).toHaveLength(2)
	await cli(['pr', 'reply', ask.id, '--fixed', 'abc1234'])
	const reviewItem = synced.needsAction.find((i: { kind: string }) => i.kind === 'review').id
	await cli(['pr', 'reply', reviewItem, '--answered', '-'], 'Done in the thread')
	const res = await cli(['pr', 'round', '-'], 'Round 1: closed the stream.')
	expect(res.code).toBe(0)
	const roundComment = ghCalls('pr comment').find((c) => c.stdin?.includes('Round 1'))
	expect(roundComment?.stdin).toMatch(/^Round 1: closed the stream\.\n\n<sub>\*Via .+ on behalf of factory-user\*<\/sub>\n\n<!-- factory:t1 -->$/)
	expect(ghCalls('requested_reviewers')[0]!.args).toContain('reviewers[]=anna')
	const after = (await await cli(['pr', 'sync'])).json
	expect(after.needsAction).toEqual([])
	expect(after.round).toBeNull()
})

test('round asks again a reviewer who only commented, once each of their conversations has our reply', async () => {
	const fixed = thread([comment(member('anna'), 'Close the stream', 1)])
	const declined = thread([comment(member('anna'), 'Rename it', 2)])
	h.gh.pr(rawPr({ threads: [fixed, declined], reviews: [review(member('anna'), 'COMMENTED', 2, 'Just a few comments')] }))
	await cli(['pr', 'sync'])
	await cli(['pr', 'reply', fixed.id, '--fixed', 'abc1234'])
	await cli(['pr', 'reply', declined.id, '--declined', '-'], '`total` is the domain term')
	const res = await cli(['pr', 'round', '-'], 'Round 1: closed the stream.')
	expect(res.code).toBe(0)
	expect(ghCalls('requested_reviewers').map((c) => c.args)).toEqual([expect.arrayContaining(['reviewers[]=anna'])])
})

test('round does not ask again a reviewer whose conversation has no reply yet', async () => {
	const fixed = thread([comment(member('anna'), 'Close the stream', 1)])
	const open = thread([comment(member('anna'), 'Rename it', 2)])
	h.gh.pr(rawPr({ threads: [fixed, open], reviews: [review(member('anna'), 'COMMENTED', 2)] }))
	await cli(['pr', 'sync'])
	await cli(['pr', 'reply', fixed.id, '--fixed', 'abc1234'])
	expect((await cli(['pr', 'round', '-'], 'Round 1: closed the stream.')).code).toBe(0)
	expect(ghCalls('requested_reviewers')).toEqual([])
})

test('a fourth push in a round blocks the gate and round, until the user says go on', async () => {
	const ask = thread([comment(member('anna'), 'Close the stream', 1)])
	for (const head of [HEAD, 'b1', 'b2', 'b3', 'b4'].map((h) => h.padEnd(40, '0'))) {
		h.gh.pr(rawPr({ threads: [ask], view: { headRefOid: head } }))
		await cli(['pr', 'sync'])
	}
	expect((await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toContain('round-budget')
	expect((await await cli(['pr', 'round', '-'], 'summary')).err).toContain('round refused')
	const asked = await as('/api/issue/ask', { kind: 'blocked', round: true, question: 'Go on with round 1?', recommend: 'Go on' })
	expect((await issue()).decisions[0].options).toEqual(['Go on', 'Stop'])
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: asked.body.decision, answer: 'Go on' }] })
	expect((await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).not.toContain('round-budget')
})

test('after a push the gate wants a risk check and a review or approval of the new head', async () => {
	await storeResults()
	h.gh.pr(rawPr())
	await as('/api/issue/risk', { head: HEAD, none: true })
	expect((await await cli(['gate'])).json).toEqual({ ready: true, head: HEAD, blockers: [] })
	const pushed = 'f'.repeat(40)
	h.gh.pr(rawPr({ view: { headRefOid: pushed } }))
	const codes = (await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)
	expect(codes).toEqual(['internal-review', 'risk-unchecked'])
	await as('/api/issue/risk', { head: pushed, none: true })
	h.gh.pr(rawPr({ view: { headRefOid: pushed }, reviews: [review(member('anna'), 'APPROVED', 3, '', pushed)] }))
	expect((await await cli(['gate'])).json.ready).toBe(true)
})

test('the Cockpit cannot merge a newer commit with a ready Factory gate for the previous head', async () => {
	await storeResults()
	h.gh.pr(rawPr())
	await as('/api/issue/risk', { head: HEAD, none: true })
	expect((await cli(['gate'])).json.ready).toBe(true)
	h.gh.replies({ user: { out: 'me' } })
	const refused = await h.call('POST', '/api/cockpit/pr/merge', { repo: 'acme/api', number: 7, method: 'squash', headOid: 'd'.repeat(40) })
	expect(refused.status, JSON.stringify(refused.body)).toBe(403)
	expect(refused.body.error).toContain('Factory has not checked this PR head')
	expect(ghCalls('merge-async')).toHaveLength(0)
})

test('declining a blocking finding on the same head needs a clean re-review, and a mismatched historic result cannot cover it', async () => {
	const judge = async (findings: unknown[]) => {
		const run = (await as('/api/issue/run', { stage: 'review', head: HEAD })).body.run
		const result = { commit: HEAD, findings, reproductionOnHead: 'none', testsFailWithoutFix: true,
			risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] }, reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }] }
		const res = await h.as('judge')('POST', `/api/runs/${run}/report`, { text: 'reviewed', done: true, result: { outcome: 'done', result } })
		expect(res.status).toBe(200)
		return { run, ids: res.body.findings }
	}
	h.gh.pr(rawPr())
	await as('/api/issue/risk', { head: HEAD, none: true })
	const first = await judge([{ file: 'src/a.ts', line: 1, severity: 'important', text: 'Missing guard' }])
	await as('/api/issue/finding', { id: first.ids[0], outcome: 'declined', note: 'Already guarded by the caller' })
	expect((await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toContain('internal-review')
	const clean = await judge([])
	expect((await cli(['gate'])).json.ready).toBe(true)
	h.server.db.query("update runs set result = json_set(result, '$.result.commit', ?) where id = ?").run('e'.repeat(40), clean.run)
	expect((await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toContain('internal-review')
})

test('a merge decision clears ask only when answered Merge on the current head; never cannot be loosened', async () => {
	await storeResults()
	h.gh.pr(rawPr())
	await as('/api/issue/risk', { head: HEAD, none: true })
	await as('/api/issue/update', { merge: 'ask' })
	const ask = (head: string) => as('/api/issue/ask', { kind: 'merge', head, question: 'Merge?', recommend: 'Merge' })
	expect((await as('/api/issue/ask', { kind: 'merge', head: HEAD, question: 'Merge?', recommend: 'Merge', options: ['Yes'] })).status).toBe(400)
	const no = (await ask(HEAD)).body.decision
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: no, answer: 'Do not merge' }] })
	expect((await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toEqual(['merge-setting'])
	const old = (await ask('0'.repeat(40))).body.decision
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: old, answer: 'Merge' }] })
	expect((await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toEqual(['merge-setting'])
	const yes = (await ask(HEAD)).body.decision
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: yes, answer: 'Merge' }] })
	expect((await await cli(['gate'])).json.ready).toBe(true)
	await as('/api/issue/update', { merge: 'never' })
	expect((await as('/api/issue/update', { merge: 'ask' })).status).toBe(400)
	expect((await await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toEqual(['merge-setting'])
})

test('a sync by the thread ends a wait for checks that have passed, so the service wakes it for them no more', async () => {
	h.gh.pr(rawPr())
	await as('/api/issue/wait', { on: 'checks' })
	await cli(['pr', 'sync'])
	expect((await as('/api/issue/status', {})).body.waiting).toBeNull()
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
})

test('a pull request in a repository with no workflow reads as checks absent, and reviewers can be requested', async () => {
	h.gh.pr(rawPr({ required: [], workflows: 0, view: { statusCheckRollup: [] } }))
	const synced = (await cli(['pr', 'sync'])).json
	expect(synced.pr.checks.state).toBe('absent')
	expect(synced.gate.blockers.map((b: { code: string }) => b.code)).not.toContain('checks')
	expect((await cli(['pr', 'ready', '--request'])).code).toBe(0)
})

test('a PR a person merged while the issue waited on a decision, not on GitHub, is told to the thread', async () => {
	await as('/api/issue/ask', { kind: 'blocked', question: 'The review model refused the run. How to go on?', recommend: 'Wait' })
	h.gh.pr(rawPr({ required: [{ name: 'tests', bucket: 'fail' }] }))
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
	h.gh.pr(rawPr({ view: { state: 'MERGED', mergedBy: { login: 'anna' } } }))
	await h.server.reconcile()
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('the PR was merged')
})

test('a merged PR whose thread syncs after each wake is told once, not on every pass', async () => {
	h.gh.pr(rawPr({ view: { state: 'MERGED', mergedBy: { login: 'anna' } } }))
	h.replies({ showByThread: { t1: idle } })
	for (let pass = 0; pass < 4; pass++) {
		await h.server.reconcile()
		await cli(['pr', 'sync'])
	}
	expect(sends()).toHaveLength(1)
})

test('a PR someone else merged while the thread waited on checks is told to it once', async () => {
	h.gh.pr(rawPr({ required: [{ name: 'tests', bucket: 'pending' }] }))
	await as('/api/issue/wait', { on: 'checks' })
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
	h.gh.pr(rawPr({ view: { state: 'MERGED', mergedBy: { login: 'anna' } } }))
	for (let pass = 0; pass < 3; pass++) {
		await h.server.reconcile()
		await cli(['pr', 'sync'])
	}
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('the PR was merged')
})

test('a thread that merged its PR and waits on the deploy is not told of the merge, during the wait or after it', async () => {
	h.gh.pr(rawPr({ view: { state: 'MERGED', mergedBy: { login: 'factory' } } }))
	await as('/api/issue/wait', { on: 'deploy', until: new Date(Date.now() + 3_600_000).toISOString() })
	h.replies({ showByThread: { t1: idle } })
	await h.server.reconcile()
	await as('/api/issue/wait', { clear: true })
	await h.server.reconcile()
	expect(sends()).toHaveLength(0)
})

test('a PR closed, reopened and closed again is told to the thread both times', async () => {
	h.replies({ showByThread: { t1: idle } })
	for (const state of ['CLOSED', 'OPEN', 'CLOSED']) {
		h.gh.pr(rawPr({ view: { state } }))
		await h.server.reconcile()
		await cli(['pr', 'sync'])
	}
	expect(sends().map((s) => s.stdin).filter((text) => text?.includes('the PR was closed'))).toHaveLength(2)
})

test('a recorded nit fix commit keeps internalCovered true without a second review round', async () => {
	const implement = (await as('/api/issue/run', { stage: 'implement' })).body.run
	await h.as('c1')('POST', `/api/runs/${implement}/report`, {
		text: 'done',
		done: true,
		result: { outcome: 'done', result: { built: 'Fixed', prUrl: PR, commit: HEAD, claims: [{ claim: 'Exports finish', evidence: 'export.test.ts passed' }], notChecked: [], leftOut: [], decisions: [] } }
	})
	const rev = (await as('/api/issue/run', { stage: 'review', head: HEAD })).body.run
	const revRes = await h.as('c2')('POST', `/api/runs/${rev}/report`, {
		text: 'one nit',
		done: true,
		result: {
			outcome: 'done',
			result: {
				commit: HEAD,
				findings: [{ file: 'src/a.ts', line: 1, severity: 'nit', text: 'Rename x' }],
				reproductionOnHead: 'none',
				testsFailWithoutFix: true,
				risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] },
				reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }]
			}
		}
	})
	const nitId = revRes.body.findings[0] as string
	const nitCommit = 'e'.repeat(40)
	await as('/api/issue/finding', { id: nitId, outcome: 'fixed', note: nitCommit })
	await as('/api/issue/risk', { head: nitCommit, none: true })
	h.gh.pr(rawPr({ view: { headRefOid: nitCommit } }))
	expect((await cli(['gate'])).json.ready).toBe(true)
})

test('fixing an important finding alongside a nit in one commit does not bypass the second review round', async () => {
	const impl1 = (await as('/api/issue/run', { stage: 'implement' })).body.run
	await h.as('c1')('POST', `/api/runs/${impl1}/report`, {
		text: 'done',
		done: true,
		result: { outcome: 'done', result: { built: 'Fixed', prUrl: PR, commit: HEAD, claims: [{ claim: 'Exports finish', evidence: 'export.test.ts passed' }], notChecked: [], leftOut: [], decisions: [] } }
	})
	const rev = (await as('/api/issue/run', { stage: 'review', head: HEAD })).body.run
	const revRes = await h.as('c2')('POST', `/api/runs/${rev}/report`, {
		text: 'one important and one nit',
		done: true,
		result: {
			outcome: 'done',
			result: {
				commit: HEAD,
				findings: [
					{ file: 'src/a.ts', line: 10, severity: 'important', text: 'Null crash' },
					{ file: 'src/a.ts', line: 1, severity: 'nit', text: 'Rename x' }
				],
				reproductionOnHead: 'none',
				testsFailWithoutFix: true,
				risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] },
				reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }]
			}
		}
	})
	const [impId, nitId] = revRes.body.findings as [string, string]
	const fixCommit = 'd'.repeat(40)
	const impl2 = (await as('/api/issue/run', { stage: 'implement' })).body.run
	await h.as('c3')('POST', `/api/runs/${impl2}/report`, {
		text: 'fixed both',
		done: true,
		result: {
			outcome: 'done',
			result: {
				built: 'Fixed both',
				prUrl: PR,
				commit: fixCommit,
				claims: [{ claim: 'Exports finish', evidence: 'export.test.ts passed' }],
				notChecked: [],
				leftOut: [],
				decisions: [],
				findings: [
					{ id: impId, outcome: 'fixed', commit: fixCommit },
					{ id: nitId, outcome: 'fixed', commit: fixCommit }
				]
			}
		}
	})
	await as('/api/issue/risk', { head: fixCommit, none: true })
	h.gh.pr(rawPr({ view: { headRefOid: fixCommit } }))
	const gate = (await cli(['gate'])).json
	expect(gate.ready).toBe(false)
	expect(gate.blockers.map((b: { code: string }) => b.code)).toContain('internal-review')
})

test('autoShip clears ask and planned risk when clean with nothing unrelated, never clearing merge never or unrelated changes', async () => {
	await storeResults()
	await as('/api/issue/update', { merge: 'ask' })
	await as('/api/issue/risk', { head: HEAD, rule: 'a migration' })
	const planDec = (await as('/api/issue/ask', { kind: 'plan', question: 'Approve?', recommend: 'Approve', options: ['Approve', 'Change'] })).body.decision
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: planDec, answer: 'Approve' }], autoShip: true })
	h.gh.pr(rawPr())
	expect((await cli(['gate'])).json.ready).toBe(true)

	// Unrelated changes reported by review still pause for merge approval even with autoShip on.
	const rev2 = (await as('/api/issue/run', { stage: 'review', head: HEAD })).body.run
	await h.as('c3')('POST', `/api/runs/${rev2}/report`, {
		text: 'unrelated',
		done: true,
		result: {
			outcome: 'done',
			result: {
				commit: HEAD,
				findings: [],
				reproductionOnHead: 'passes',
				testsFailWithoutFix: true,
				risk: { door: 'two-way', reach: 'module', unrelated: ['Edited README unasked'], focus: [] },
				reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }]
			}
		}
	})
	const blocked = (await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)
	expect(blocked).toContain('risk')
	expect(blocked).toContain('merge-setting')

	// merge: never is never overridden by autoShip.
	await as('/api/issue/update', { merge: 'never' })
	expect((await cli(['gate'])).json.blockers.map((b: { code: string }) => b.code)).toContain('merge-setting')
})

test('merge approval survives a clean, conflict-free base merge with no overlapping files, and invalidates on overlap or new code', async () => {
	const repo = scratchRepo(join(h.dir, 'merge-survival'))
	const w = repo.work
	await h.as('t-merge')('POST', '/api/issue/start', { cwd: w, title: 'Clean merge survival' })
	await h.as('t-merge')('POST', '/api/issue/update', { pr: PR, merge: 'ask' })

	// Create a PR branch touching only feature.txt.
	git(w, 'checkout', '-q', '-b', 'factory/clean-merge', 'origin/main')
	writeFileSync(join(w, 'feature.txt'), 'v1\n')
	git(w, 'add', 'feature.txt')
	git(w, 'commit', '-q', '-m', 'add feature')
	const h1 = git(w, 'rev-parse', 'HEAD')

	const rev = (await h.as('t-merge')('POST', '/api/issue/run', { stage: 'review', head: h1 })).body.run
	await h.as('c-m')('POST', `/api/runs/${rev}/report`, {
		text: 'clean',
		done: true,
		result: {
			outcome: 'done',
			result: { commit: h1, findings: [], reproductionOnHead: 'none', testsFailWithoutFix: true, risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] }, reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }] }
		}
	})
	await h.as('t-merge')('POST', '/api/issue/risk', { head: h1, none: true })
	const ask = (await h.as('t-merge')('POST', '/api/issue/ask', { kind: 'merge', head: h1, question: 'Merge?', recommend: 'Merge' })).body.decision
	await h.call('POST', '/api/issues/t-merge/answers', { answers: [{ decision: ask, answer: 'Merge' }] })

	const syncHead = async (head: string) => {
		h.gh.pr(rawPr({ view: { headRefOid: head, baseRefName: 'main' } }))
		const proc = Bun.spawn(['bun', CLI, 'gate'], {
			cwd: w,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			env: { ...process.env, ...h.gh.env, FACTORY_HOME: h.home, FACTORY_PORT: String(h.port), FACTORY_T3: FAKE_T3, T3CODE_THREAD_ID: 't-merge' }
		})
		const out = await new Response(proc.stdout).text()
		await proc.exited
		return JSON.parse(out) as { ready: boolean; blockers: { code: string }[] }
	}

	expect((await syncHead(h1)).ready).toBe(true)

	// Main advances on an unrelated file; a clean merge keeps approval, review coverage and risk valid.
	pushFile(repo.other, 'unrelated.txt', 'from main\n')
	git(w, 'fetch', '--quiet', 'origin', 'main')
	git(w, 'merge', '--no-edit', '-q', 'origin/main')
	const cleanMergeHead = git(w, 'rev-parse', 'HEAD')
	expect((await syncHead(cleanMergeHead)).ready).toBe(true)

	// A new feature/fix commit invalidates merge approval, internal review and risk.
	writeFileSync(join(w, 'feature.txt'), 'v2\n')
	git(w, 'add', 'feature.txt')
	git(w, 'commit', '-q', '-m', 'more code')
	const extraCodeHead = git(w, 'rev-parse', 'HEAD')
	const afterCode = await syncHead(extraCodeHead)
	expect(afterCode.ready).toBe(false)
	expect(afterCode.blockers.map((b) => b.code)).toContain('merge-setting')

	// Reset back to h1 and test an overlapping file changed on both main and the PR (even if auto-merged cleanly).
	git(w, 'reset', '--hard', '-q', h1)
	pushFile(repo.other, 'a.txt', 'a from main\n')
	writeFileSync(join(w, 'a.txt'), 'a\nfrom pr\n')
	git(w, 'add', 'a.txt')
	git(w, 'commit', '-q', '-m', 'touch a.txt')
	const hWithA = git(w, 'rev-parse', 'HEAD')
	await h.as('t-merge')('POST', '/api/issue/risk', { head: hWithA, none: true })
	const ask2 = (await h.as('t-merge')('POST', '/api/issue/ask', { kind: 'merge', head: hWithA, question: 'Merge v2?', recommend: 'Merge' })).body.decision
	await h.call('POST', '/api/issues/t-merge/answers', { answers: [{ decision: ask2, answer: 'Merge' }] })
	expect((await syncHead(hWithA)).ready).toBe(true)

	git(w, 'fetch', '--quiet', 'origin', 'main')
	git(w, 'merge', '--no-edit', '-q', '-X', 'ours', 'origin/main')
	const overlapHead = git(w, 'rev-parse', 'HEAD')
	const afterOverlap = await syncHead(overlapHead)
	expect(afterOverlap.ready).toBe(false)
	expect(afterOverlap.blockers.map((b) => b.code)).toContain('merge-setting')
})
