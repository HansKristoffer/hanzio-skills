// Stage results are checked against one definition and kept; the review's findings become a ledger
// whose context the service writes, so a review never sees the implementer's claims.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildBrief } from '../../.claude/skills/factory/app/brief.ts'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { RESULT_SHAPES, check, describe, outcomeShape, type ResultKind, type Shape } from '../../.claude/skills/factory/app/results.ts'
import { defaults } from '../../.claude/skills/factory/app/settings.ts'

/** A value of the shape, with every optional key filled. */
function example(shape: Shape): unknown {
	switch (shape.t) {
		case 'string':
			return '…'
		case 'number':
			return 1
		case 'boolean':
			return true
		case 'enum':
			return shape.values[0]
		case 'list':
			return [example(shape.of)]
		case 'object':
			return Object.fromEntries(Object.entries(shape.fields).map(([key, value]) => [key, example(value)]))
		case 'either':
			return example(shape.of[0]!)
	}
}

let h: Harness
let work: string
const as = (path: string, body: Record<string, unknown> = {}) => h.as('t1')('POST', path, body)

beforeEach(async () => {
	h = setup()
	work = scratchRepo(h.dir).work
	await as('/api/issue/start', { cwd: work, title: 'Exports time out' })
})
afterEach(() => h.close())

const done = (result: unknown) => ({ outcome: 'done', result })
async function runWith(stage: string, result: unknown, extra: Record<string, unknown> = {}) {
	const run = (await as('/api/issue/run', { stage, ...extra })).body.run as string
	const res = await h.as('child')('POST', `/api/runs/${run}/report`, { text: 'done', done: true, result })
	return { run, res }
}

const research = { asked: 'Exports of large accounts time out', kind: 'bug', size: 'S', route: 'implement', reproduction: { command: 'bun test x', base: 'ba5e123', observed: '1 fail' }, checks: [] }
const implement = (findings?: unknown[]) => ({
	built: 'Exports of any size now finish',
	prUrl: 'https://github.com/acme/api/pull/7',
	commit: 'abc1234',
	claims: [{ claim: 'Exports stream', evidence: 'IMPLEMENTER-CLAIM-TEXT' }],
	notChecked: [],
	leftOut: [],
	decisions: [],
	...(findings && { findings })
})
const review = (findings: unknown[], extra: Record<string, unknown> = {}) => ({
	commit: 'abc1234',
	findings,
	reproductionOnHead: 'passes',
	testsFailWithoutFix: true,
	risk: { door: 'two-way', reach: 'module', unrelated: [], focus: ['src/export.ts'] },
	reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }],
	...extra
})
const important = { file: 'src/export.ts', line: 12, severity: 'important', text: 'The stream is never closed' }

test('a direct build still needs proof, and a bug needs a reproduction or a concrete gap', async () => {
	for (const reproduction of [undefined, { notPossible: ' ' }, { ...research.reproduction, observed: '' }]) {
		expect((await runWith('research', done({ ...research, reproduction }))).res.body.error).toContain('reproduction')
	}
	expect((await runWith('research', done({ ...research, route: 'review' }))).res.body.error).toContain('existing PR')
	expect((await runWith('research', done({ asked: 'Let users export invoices', kind: 'feature', size: 'S', route: 'implement', checks: [] }))).res.status).toBe(200)
	expect((await runWith('implement', done({ ...implement(), claims: [] }))).res.body.error).toContain('claims')
	expect((await runWith('implement', done(implement()))).res.status).toBe(200)
})

test('a feature plan can be shipped in dependency order and its criteria reach implementation and blind review', async () => {
	await runWith('research', done({ asked: 'Let users export invoices', kind: 'feature', size: 'M', route: 'plan', checks: [] }))
	const plan = {
		planned: 'Export invoices', outline: ['Stream CSV'], plan: 'Use the shared exporter.',
		criteria: ['CSV includes every invoice', 'Cancel closes the stream'], proof: 'Run the export tests', undecided: [],
		later: [{ title: 'Print', body: 'Print the PDF', after: ['PDF'] }, { title: 'PDF', body: 'Render invoices' }]
	}
	for (const bad of [{ criteria: [] }, { proof: ' ' }, { later: [plan.later[0]] },
		{ later: [plan.later[0], { ...plan.later[1], after: ['Print'] }] }]) {
		expect((await runWith('plan', done({ ...plan, ...bad }))).res.status).toBe(400)
	}
	expect((await runWith('plan', done(plan))).res.status).toBe(200)
	const run = (await as('/api/issue/run', { stage: 'implement' })).body
	expect(run.brief).toContain('Cancel closes the stream')
	const report = (result: unknown) => as(`/api/runs/${run.run}/report`, { text: 'built', done: true, result: done(result) })
	const claims = [...implement().claims, { claim: 'Cancel closes the stream', evidence: 'cancel.test.ts passed' }]
	expect((await report(implement())).body.error).toContain('claims')
	expect((await report({ ...implement(), claims, commit: ' ' })).body.error).toContain('commit')
	expect((await report({ ...implement(), claims, prUrl: 'https://github.com/acme/other/pull/7' })).body.error).toContain('prUrl')
	expect((await report({ ...implement(), claims })).status).toBe(200)
	const brief = (await as('/api/issue/run', { stage: 'review' })).body.brief
	expect(brief).toContain('Cancel closes the stream')
	expect(brief).not.toContain('IMPLEMENTER-CLAIM-TEXT')
	const ask = plan.criteria.map((requirement) => ({ requirement, status: 'met', where: 'export.test.ts' }))
	expect((await runWith('review', done(review([], { ask: [ask[0], ask[0]] })))).res.body.error).toContain('Cancel closes the stream')
	expect((await runWith('review', done(review([], { ask })))).res.status).toBe(200)
	expect((await runWith('implement', done({ ...implement(), claims, prUrl: 'https://github.com/acme/api/pull/9' }))).res.status).toBe(400)
	expect((await as('/api/issue/status')).body.issue.prUrl).toBe(implement().prUrl)
})

test('a blind review can only sign off its assigned commit and must surface failed proof as important', async () => {
	await runWith('research', done(research))
	const head = 'abc1234'.padEnd(40, 'a')
	const { run } = (await as('/api/issue/run', { stage: 'review', head })).body
	const report = (extra: Record<string, unknown>, findings: unknown[] = []) =>
		as(`/api/runs/${run}/report`, { text: 'reviewed', done: true, result: done(review(findings, extra)) })
	for (const bad of [
		{ commit: 'abc1234'.padEnd(40, 'b') }, { reviewers: [] }, { reproductionOnHead: 'none' },
		{ reproductionOnHead: 'fails' }, { testsFailWithoutFix: false }, { ask: [{ requirement: 'Exports finish', status: 'missing' }] }
	]) expect((await report(bad)).status).toBe(400)
	expect((await as('/api/issue/status')).body.runs.at(-1).state).toBe('running')
	expect((await report({ commit: head, reproductionOnHead: 'fails' }, [important])).status).toBe(200)
})

test('each open PR finding takes one outcome, while pre-existing issues stay out of the fix round', async () => {
	await runWith('implement', done(implement()))
	const { res } = await runWith('review', done(review([important, { ...important, severity: 'pre-existing', text: 'Old leak' }])))
	const [bug, old] = res.body.findings
	const fix = { id: bug, outcome: 'fixed', commit: 'def5678' }
	const { run, brief } = (await as('/api/issue/run', { stage: 'implement' })).body
	expect(brief).toContain(bug)
	expect(brief).not.toContain(old)
	const report = (findings: unknown[]) => as(`/api/runs/${run}/report`, { text: 'built', done: true, result: done(implement(findings)) })
	for (const invalid of [[], [fix, fix], [fix, { ...fix, id: old }]]) expect((await report(invalid)).status).toBe(400)
	expect((await report([fix])).status).toBe(200)
	expect((await runWith('implement', done(implement([fix])))).res.status).toBe(400)
	const rechecked = await runWith('review', done(review([], { upheld: [bug], reproductionOnHead: 'fails' })))
	expect(rechecked.res.status).toBe(200)
	expect((await as('/api/issue/run', { stage: 'implement' })).body.brief).toContain(bug)
})

test('every stage takes a valid result, and refuses a wrong key naming its path while the run stays open', async () => {
	for (const kind of Object.keys(RESULT_SHAPES) as ResultKind[]) {
		expect(check(done(example(RESULT_SHAPES[kind])), outcomeShape(kind))).toBeNull()
	}
	const run = (await as('/api/issue/run', { stage: 'research' })).body.run
	const bad = await h.as('child')('POST', `/api/runs/${run}/report`, { text: 'x', done: true, result: done({ ...research, sise: 'S' }) })
	expect(bad.status).toBe(400)
	expect(bad.body.error).toContain('result.result.sise: unknown key')
	const missing = await h.as('child')('POST', `/api/runs/${run}/report`, { text: 'x', done: true })
	expect(missing.body.error).toContain('needs --result-file')
	let runs = (await as('/api/issue/status')).body.runs
	expect(runs[0].state).toBe('running')
	const ok = await h.as('child')('POST', `/api/runs/${run}/report`, { text: 'x', done: true, result: done(research) })
	expect(ok.status).toBe(200)
	runs = (await as('/api/issue/status')).body.runs
	expect(runs[0].result.result.route).toBe('implement')
})

test('research can finish on its recommendation and carry the question, which reaches the implementer', async () => {
	const question = { question: 'Web only, or the app too?', recommendation: 'Web only', options: ['Both'], oneWay: false }
	const { res } = await runWith('research', done({ ...research, undecided: [question] }))
	expect(res.status).toBe(200)
	expect((await as('/api/issue/run', { stage: 'implement' })).body.brief).toContain('Web only, or the app too?')
})

test("research gets a folder for the item's files, and every later stage gets what it read there", async () => {
	const researching = (await as('/api/issue/run', { stage: 'research' })).body
	const folder = researching.brief.match(/### The item's folder\n\n`([^`]+)`/)?.[1] as string
	expect(folder).toStartWith(h.dir)
	expect(existsSync(folder)).toBe(true)
	const item = {
		read: 'Kim added that it fails only for accounts with more than 10,000 rows; one screenshot of the timeout.',
		files: [{ path: `${folder}/files/01.png`, from: 'the issue body', shows: 'The export dialog stuck at 99% with a 504 toast' }],
		missing: 'The Sentry link needs a sign-in.'
	}
	const res = await h.as('child')('POST', `/api/runs/${researching.run}/report`, { text: 'done', done: true, result: done({ ...research, item }) })
	expect(res.status).toBe(200)

	const implementing = (await as('/api/issue/run', { stage: 'implement' })).body.brief as string
	expect(implementing).toContain(`Its files are in \`${folder}\``)
	expect(implementing.split('stuck at 99%').length).toBe(2)
	await runWith('implement', done(implement()))
	const reviewing = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body.brief as string
	expect(reviewing).toContain('### The item the issue came from')
	expect(reviewing).toContain('The export dialog stuck at 99% with a 504 toast')
	expect(reviewing).toContain(`Its files are in \`${folder}\``)
})

test("a restart clears the item folders of issues the service no longer has, and keeps the rest", async () => {
	const kept = (await as('/api/issue/run', { stage: 'research' })).body.brief.match(/### The item's folder\n\n`([^`]+)`/)?.[1] as string
	const gone = join(h.home, 'items', 'thread-pruned')
	mkdirSync(gone, { recursive: true })
	h.restart()
	expect(existsSync(kept)).toBe(true)
	expect(existsSync(gone)).toBe(false)
})

test('a stage after a research that read no item gets no item section', async () => {
	await runWith('research', done(research))
	expect((await as('/api/issue/run', { stage: 'implement' })).body.brief).not.toContain('The item the issue came from')
})

test('a stop outcome is checked against its own shape', () => {
	const shape = outcomeShape('research')
	expect(check({ outcome: 'blocked', missing: 'API key', tried: ['env'] }, shape)).toBeNull()
	expect(check({ outcome: 'blocked', missing: 'API key' }, shape)).toBe('result.tried: is missing')
	expect(check({ outcome: 'gave-up' }, shape)).toContain("result.outcome: \"gave-up\" is not one of 'done'")
})

test("the brief shows the shape the service checks, and the shape's own example passes", () => {
	for (const stage of ['research', 'plan', 'implement', 'review'] as const) {
		const brief = buildBrief({ stage, runId: 'r_1', settings: defaults, issue: { title: 't', source: null, body: null } })
		const kind = stage
		expect(brief).toContain(describe(RESULT_SHAPES[kind]))
		expect(check(done(example(RESULT_SHAPES[kind])), outcomeShape(kind))).toBeNull()
	}
})

test('status says when a run ended without a result', async () => {
	const run = (await as('/api/issue/run', { stage: 'research' })).body.run
	await as(`/api/runs/${run}/report`, { text: 'child died', failed: true })
	const runs = (await as('/api/issue/status')).body.runs
	expect(runs[0].result).toBeNull()
	expect(runs[0].resultMissing).toBe('ended without a result')
})

test('a review run takes no context from the orchestrator', async () => {
	const res = await as('/api/issue/run', { stage: 'review', context: 'The implementer says it is fine' })
	expect(res.status).toBe(400)
	expect(res.body.error).toContain('no --context-file')
})

test("review findings get ids; the next review lists them with their outcome and none of the implementer's claims", async () => {
	await runWith('research', done(research))
	await runWith('implement', done(implement()))
	const first = await runWith('review', done(review([important, { ...important, severity: 'nit', text: 'Rename x' }])))
	const [bug, nit] = first.res.body.findings as string[]
	expect(bug).toMatch(/^f_/)

	const fix = (await as('/api/issue/run', { stage: 'implement' })).body
	expect(fix.brief).toContain(bug)
	expect(fix.brief).toContain("Research's result")
	await h.as('child2')('POST', `/api/runs/${fix.run}/report`, {
		text: 'fixed',
		done: true,
		result: done(implement([{ id: bug, outcome: 'fixed', commit: 'def5678' }, { id: nit, outcome: 'declined', reason: 'x is the domain term' }]))
	})

	const second = (await as('/api/issue/run', { stage: 'review', on: 'pr', head: 'def5678' })).body.brief as string
	expect(second).toContain(`${bug} (important, src/export.ts:12)`)
	expect(second).toContain('[fixed in def5678]')
	expect(second).toContain('[declined: x is the domain term]')
	expect(second).toContain('git diff abc1234..def5678')
	expect(second).toContain("### Research's reproduction, red on the base")
	expect(second).toContain('"command": "bun test x"')
	expect(second).not.toContain('IMPLEMENTER-CLAIM-TEXT')
})

test('a review brief names its reviewers by size, the ask from stored results, and the running app', async () => {
	await runWith('research', done({ ...research, size: 'M' }))
	await runWith('implement', done(implement()))
	await as('/api/issue/preview', { state: 'up', urls: [{ name: 'web', url: 'http://localhost:3100' }], head: 'abc1234' })
	const runM = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body
	const brief = runM.brief as string
	expect(runM.target.model).toBe('claude-opus-5-5')
	expect(brief).toContain('Size M: two-model blind review.')
	expect(brief).toContain('Reviewer 1 (you, in this worktree): `claude-opus-5-5` on `claudeAgent`')
	expect(brief).toContain('- `gpt-6-astra` on `codex`')
	expect(brief).toContain('- Base branch: main')
	expect(brief).toContain('"asked": "Exports of large accounts time out"')
	expect(brief).toContain('App: web http://localhost:3100, running abc1234.')
	expect(brief).not.toContain('IMPLEMENTER-CLAIM-TEXT')

	// Size S runs as a single-model blind review by default, with a second provider listed only for deep-risk escalation.
	await runWith('research', done({ ...research, size: 'S' }))
	const runS = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body
	expect(runS.target.model).toBe('claude-opus-5-5')
	expect(runS.brief).toContain('Size S: single-model blind review.')
	expect(runS.brief).toContain("start no subagent reviewer unless the diff triggers the `review` skill's Deep criteria")
	expect(runS.brief).toContain('release or independently deployed consumer')
	expect(runS.brief).toContain('Deep-risk escalation Reviewer 2')
	expect(runS.brief).toContain('- `gpt-6-astra` on `codex`')

	// Size S with a third provider lists remaining other-provider models under escalation spares and excludes Reviewer 1's provider.
	await h.call('PUT', '/api/settings/global', {
		stages: {
			review: {
				...defaults.stages.review,
				fallback: [
					{ provider: 'antigravity', model: 'gemini-4-neon' },
					{ provider: 'antigravity', model: 'gemini-4-carbon' },
					{ provider: 'claudeAgent', model: 'claude-sonnet-5-5' }
				]
			}
		}
	})
	await as('/api/issue/start', {})
	const runSSpare = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body.brief as string
	expect(runSSpare).toContain('You are Reviewer 1, on `gemini-4-neon` on `antigravity`')
	expect(runSSpare).toContain('Deep-risk escalation Reviewer 2')
	expect(runSSpare).toContain('- `claude-sonnet-5-5` on `claudeAgent`')
	expect(runSSpare).toContain('Spares, in order, if the escalation Reviewer 2 hits a usage limit or will not start:')
	expect(runSSpare).toContain('- `gpt-6-astra` on `codex`')
	expect(runSSpare).not.toContain('gemini-4-carbon')

	// Size S with a single configured provider explains why no escalation reviewer is listed and omits spares.
	const singleRes = await h.call('PUT', '/api/settings/global', {
		stages: {
			plan: defaults.stages.plan,
			review: defaults.stages.plan
		}
	})
	expect(singleRes.status).toBe(200)
	await as('/api/issue/start', {})
	const runSSingle = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body.brief as string
	expect(runSSingle).toContain('Deep-risk escalation Reviewer 2: none (the settings offer no second provider)')
	expect(runSSingle).not.toContain('Spares, in order')
	await h.call('PUT', '/api/settings/global', { stages: { plan: defaults.stages.plan, review: defaults.stages.review } })
	await as('/api/issue/start', {})

	const { res } = await runWith(
		'review',
		done(review([], { reviewers: [{ provider: 'codex', model: 'gpt-6-astra', stoodInFor: 'claude-opus-5-5' }], ask: [{ requirement: 'Exports finish', status: 'met' }], notChecked: ['Browser: no app was running'] })),
		{ head: 'abc1234' }
	)
	expect(res.status).toBe(200)
	// review.notChecked surfaces in both PR reviewer notes and the issue brief.
	await as('/api/issue/update', { pr: 'https://github.com/acme/api/pull/7' })
	const notes = (await as('/api/issue/pr/plan', { action: 'notes' })).body.sections as string
	expect(notes).toContain('- Browser: no app was running')
	const detail = (await h.call('GET', '/api/issues/t1')).body
	expect(detail.brief.notChecked).toContain('Browser: no app was running')

	const later = (await as('/api/issue/run', { stage: 'review', head: 'def5678' })).body.brief as string
	expect(later).toContain('running abc1234, not the head under review')
})

test('a later implement round is given the earlier result to return whole, without its finding outcomes', async () => {
	const first = (await as('/api/issue/run', { stage: 'implement' })).body
	expect(first.brief).not.toContain('Your result of the earlier round')
	await h.as('child')('POST', `/api/runs/${first.run}/report`, { text: 'done', done: true, result: done(implement()) })
	const [bug] = (await runWith('review', done(review([important])))).res.body.findings as string[]
	await runWith('implement', done(implement([{ id: bug, outcome: 'fixed', commit: 'def5678' }])))
	const brief = (await as('/api/issue/run', { stage: 'implement' })).body.brief as string
	const earlier = brief.split('### Your result of the earlier round')[1]!.split('\n### ')[0]!
	expect(earlier).toContain('IMPLEMENTER-CLAIM-TEXT')
	expect(earlier).toContain('Exports of any size now finish')
	expect(earlier).not.toContain('"findings"')
})

test("the risk of the PR is the widest any review round found, with every round's focus, on the page and in the PR's body", async () => {
	await runWith('implement', done(implement()))
	await as('/api/issue/update', { pr: 'https://github.com/acme/api/pull/7' })
	await runWith('review', done(review([], { risk: { door: 'one-way', reach: 'data', unrelated: [], focus: ['The migration drops a column'] } })))
	// The second round reads only the new commits, so its own verdict is narrower.
	await runWith('review', done(review([], { commit: 'def5678', risk: { door: 'two-way', reach: 'local', unrelated: [], focus: ['src/export.ts:12'] } })), { head: 'def5678' })
	expect((await as('/api/issue/status')).body.reviewRisk).toEqual({
		door: 'one-way',
		reach: 'data',
		focus: ['The migration drops a column', 'src/export.ts:12'],
		unrelated: []
	})
	const notes = (await as('/api/issue/pr/plan', { action: 'notes' })).body.sections as string
	expect(notes).toContain('### Where to look first\n\n- The migration drops a column\n- src/export.ts:12')
})

test('a review brief carries no reproduction when research could not make one', async () => {
	await runWith('research', done({ ...research, reproduction: { notPossible: 'Only on the customer tenant' } }))
	await runWith('implement', done(implement()))
	const brief = (await as('/api/issue/run', { stage: 'review', head: 'abc1234' })).body.brief as string
	expect(brief).not.toContain("Research's reproduction")
	expect(brief).not.toContain('Only on the customer tenant')
})

test('a declined finding the next review upholds is open again for the next implement run', async () => {
	await runWith('implement', done(implement()))
	const [bug] = (await runWith('review', done(review([important])))).res.body.findings as string[]
	await runWith('implement', done(implement([{ id: bug, outcome: 'declined', reason: 'Closed by the caller' }])))
	await runWith('review', done(review([], { upheld: [bug] })), { head: 'abc1234' })
	const findings = (await as('/api/issue/status')).body.findings as { id: string; outcome: string }[]
	expect(findings.find((f) => f.id === bug)?.outcome).toBe('upheld')
	expect((await as('/api/issue/run', { stage: 'implement' })).body.brief).toContain(bug)
	const unknown = await runWith('review', done(review([], { upheld: ['f_nope'] })), { head: 'x' })
	expect(unknown.res.body.error).toContain('f_nope is not a finding of this issue')
})

test('the orchestrator records its own outcome for a finding', async () => {
	await runWith('implement', done(implement()))
	const [bug] = (await runWith('review', done(review([{ ...important, severity: 'pre-existing', title: 'Old leak' }])))).res.body.findings
	const res = await as('/api/issue/finding', { id: bug, outcome: 'filed', note: 'https://github.com/acme/api/issues/9' })
	expect(res.status).toBe(200)
	const findings = (await as('/api/issue/status')).body.findings
	expect(findings[0]).toMatchObject({ outcome: 'filed', outcomeNote: 'https://github.com/acme/api/issues/9' })
})

test('the issue warns when review and implement run on one provider', async () => {
	expect((await as('/api/issue/status')).body.warnings).toEqual([])
	await h.call('PUT', '/api/settings/global', { stages: { implement: defaults.stages.plan, review: defaults.stages.plan } })
	await as('/api/issue/start', {})
	expect((await as('/api/issue/status')).body.warnings[0]).toContain('both run on claudeAgent')
})

test("a run that ended early leaves its progress lines to the next run of the stage, and an implement brief has the user's answers", async () => {
	const first = (await as('/api/issue/run', { stage: 'review' })).body.run as string
	await h.as('child')('POST', `/api/runs/${first}/report`, { text: 'Finding (important) src/export.ts:12: the stream is never closed' })
	await as(`/api/runs/${first}/report`, { text: 'The provider refused the run', failed: true })
	const again = (await as('/api/issue/run', { stage: 'review' })).body.brief as string
	expect(again).toContain('An earlier run of this stage ended without a result')
	expect(again).toContain('src/export.ts:12: the stream is never closed')

	const open = (await as('/api/issue/ask', { kind: 'question', provisional: true, question: 'Web only, or the app too?', recommend: 'Web only' })).body.decision
	expect((await as('/api/issue/run', { stage: 'implement' })).body.brief).toContain('Not answered yet. Build on the recommendation: Web only')
	await as('/api/issue/answer', { decision: open, text: 'Both' })
	const brief = (await as('/api/issue/run', { stage: 'implement' })).body.brief as string
	expect(brief).toContain('Answered: Both')
	expect((await as('/api/issue/run', { stage: 'review' })).body.brief).not.toContain('Questions asked of the user')
})

test('a feature research result may omit reproduction, and compact status trims superseded runs and plan markdown', async () => {
	const featureResearch = { asked: 'Add dark mode toggle', kind: 'feature', size: 'M', route: 'plan', checks: [] }
	expect((await runWith('research', done(featureResearch))).res.status).toBe(200)
	const planPayload = (body: string) => ({
		planned: 'Adds a theme toggle.',
		outline: ['Toggle in header'],
		plan: body,
		criteria: ['Toggle persists'],
		proof: 'screenshot',
		undecided: [],
		later: []
	})
	await runWith('plan', done(planPayload('first draft '.repeat(50))))
	await runWith('plan', done(planPayload('final plan '.repeat(100))))

	const compact = (await as('/api/issue/status', {})).body.runs as { stage: string; result: Record<string, any> }[]
	const planRuns = compact.filter((r) => r.stage === 'plan')
	expect(planRuns[0]!.result).toEqual({ outcome: 'done', superseded: true })
	expect(planRuns[1]!.result.result.plan).toBeUndefined()
	expect(planRuns[1]!.result.result.planChars).toBe('final plan '.repeat(100).length)
	expect(planRuns[1]!.result.result.outline).toEqual(['Toggle in header'])

	const full = (await as('/api/issue/status', { full: true })).body.runs as { stage: string; result: Record<string, any> }[]
	expect(full.filter((r) => r.stage === 'plan')[1]!.result.result.plan).toContain('final plan')
})

test('a revised plan closes earlier open plan findings, a follow-up plan review can uphold one, and board findings ignore plan findings', async () => {
	const planPayload = (body: string) => ({
		planned: 'Adds battery fallback.',
		outline: ['Use previous session drain'],
		plan: body,
		criteria: ['Matches existing 30-day query'],
		proof: 'unit test',
		undecided: [],
		later: []
	})
	await runWith('plan', done(planPayload('v1')))
	const rev = await runWith('review', done({ findings: [{ severity: 'important', title: 'Preserve raw 30-day cutoff', text: 'Filter before truncating.' }] }), { on: 'plan' })
	const [planFinding] = rev.res.body.findings as string[]

	// Plan findings never leak into the board's PR finding counts, and stage stays 'plan' during plan review.
	const boardBefore = (await h.call('GET', '/api/board')).body.issues[0]
	expect(boardBefore.stage).toBe('plan')
	expect(boardBefore.findings).toEqual({ total: 0, open: 0, important: 0 })

	// Completing the revised plan marks prior open plan findings as fixed.
	await runWith('plan', done(planPayload('v2')))
	let findings = (await as('/api/issue/status')).body.findings as { id: string; outcome: string | null; outcomeNote: string | null }[]
	expect(findings.find((f) => f.id === planFinding)).toMatchObject({ outcome: 'fixed', outcomeNote: 'Addressed in revised plan' })

	// A follow-up plan review can still uphold a fixed plan finding if the fix was insufficient.
	await runWith('review', done({ findings: [], upheld: [planFinding] }), { on: 'plan' })
	findings = (await as('/api/issue/status')).body.findings as { id: string; outcome: string | null; outcomeNote: string | null }[]
	expect(findings.find((f) => f.id === planFinding)?.outcome).toBe('upheld')
})

test('superseded runs do not poison fallback or board failing counts, and wait --on limit clears waiting_on', async () => {
	// Start review twice without completing the first -> first is marked Superseded.
	await as('/api/issue/run', { stage: 'review', head: 'abc1234' })
	await as('/api/issue/run', { stage: 'review', head: 'abc1234' })
	const board = (await h.call('GET', '/api/board')).body
	expect(board.failing.issues).toBe(0)
	expect(board.failing.runs).toBe(0)

	// Setting wait --on limit after wait --on checks clears waiting_on so limited sees it.
	await as('/api/issue/wait', { on: 'checks', note: 'CI' })
	const until = new Date(Date.now() + 3_600_000).toISOString()
	const waited = (await as('/api/issue/wait', { on: 'limit', until, note: 'codex limit' })).body
	expect(waited.waiting.on).toBe('limit')
	const afterLimit = (await h.call('GET', '/api/board')).body
	expect(afterLimit.limited).toHaveLength(1)
	expect(afterLimit.limited[0].note).toBe('codex limit')
})

test('implement findings require commit on fixed and reason on declined, and blind review omits itemSection for a taken-in PR', async () => {
	const [bug] = (await runWith('review', done(review([important])))).res.body.findings as string[]
	const badFix = await runWith('implement', done(implement([{ id: bug, outcome: 'fixed' }])))
	expect(badFix.res.status).toBe(400)
	expect(badFix.res.body.error).toContain('fixed finding needs the commit')
	const badDecline = await runWith('implement', done(implement([{ id: bug, outcome: 'declined' }])))
	expect(badDecline.res.status).toBe(400)
	expect(badDecline.res.body.error).toContain('declined finding needs a reason')

	// Taken-in PR whose source IS the PR URL keeps itemSection out of blind PR review.
	const prUrl = 'https://github.com/acme/api/pull/99'
	await h.as('t-taken')('POST', '/api/issue/start', {
		cwd: work,
		title: 'Taken PR',
		source: prUrl,
		taken: { url: prUrl, number: 99, title: 'Taken PR', author: 'other', headRef: 'feat/x', head: 'abc1234', crossRepository: false, canPush: true, mine: false }
	})
	const rev = (await h.as('t-taken')('POST', '/api/issue/run', { stage: 'review', head: 'abc1234' })).body.brief as string
	expect(rev).not.toContain('### The item the issue came from')
	expect(rev).toContain('The PR was opened outside the factory.')
})

test('stage results auto-sync issue kind and prUrl, substitute {{run}}, and scope stop outcomes', async () => {
	await runWith('research', done({ ...research, kind: 'feature', size: 'S' }))
	const implRun = await as('/api/issue/run', { stage: 'implement' })
	expect(implRun.body.brief).toContain(`evidence add --run ${implRun.body.run}`)
	expect(implRun.body.brief).not.toContain('<your run id>')
	await h.as('child')('POST', `/api/runs/${implRun.body.run}/report`, { text: 'built', done: true, result: done(implement()) })
	const status = (await as('/api/issue/status')).body
	expect(status.issue.kind).toBe('feature')
	expect(status.issue.prUrl).toBe('https://github.com/acme/api/pull/7')
	// Review stage refuses research-only outcomes such as not-a-bug / duplicate.
	expect(check({ outcome: 'not-a-bug', reason: 'nope' }, outcomeShape('review'))).not.toBeNull()
	expect(check({ outcome: 'not-a-bug', reason: 'nope' }, outcomeShape('research'))).toBeNull()
})
