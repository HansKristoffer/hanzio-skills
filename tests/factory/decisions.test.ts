import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { t3Binary } from '../../.claude/skills/factory/app/t3.ts'

let h: Harness

beforeEach(async () => {
	h = setup()
	const { work } = scratchRepo(h.dir)
	await h.as('t1')('POST', '/api/issue/start', { cwd: work, title: 'Pick a colour' })
})
afterEach(() => h.close())

const ask = (body: Record<string, unknown>) =>
	h.as('t1')('POST', '/api/issue/ask', { kind: 'question', recommend: 'Blue', options: ['Blue', 'Green'], ...body })
const answer = (id: string, value: string) => h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: id, answer: value }] })
const sends = () => h.calls().filter((c) => c.args[1] === 'send')

test('answers wait until every blocking question is answered, then go as one message', async () => {
	const first = (await ask({ question: 'Blue or green?' })).body.decision
	const second = (await ask({ question: 'Round or square?', recommend: 'Round' })).body.decision
	const held = await answer(first, 'Green')
	expect(held.body.held).toBe(true)
	expect(sends()).toHaveLength(0)
	await answer(second, 'Square')
	const sent = sends()
	expect(sent).toHaveLength(1)
	expect(sent[0]!.args.slice(0, 3)).toEqual(['thread', 'send', 't1'])
	expect(sent[0]!.stdin).toContain(`${first} ("Blue or green?"): Green`)
	expect(sent[0]!.stdin).toContain(`${second} ("Round or square?"): Square`)
	const board = await h.call('GET', '/api/board')
	expect(board.body.needsYou).toBe(0)
})

test('an open merge decision does not hold the answers to questions', async () => {
	const provisional = (await ask({ question: 'Keep the old field?', recommend: 'Keep it', provisional: true })).body.decision
	expect((await ask({ kind: 'merge', question: 'Merge PR #1?', recommend: 'Merge', options: [], head: 'abc1234' })).status).toBe(200)
	const res = await answer(provisional, 'Drop it')
	expect(res.body.held).toBe(false)
	expect(sends()).toHaveLength(1)
	const first = (await ask({ question: 'Blue or green?' })).body.decision
	const second = (await ask({ question: 'Round or square?', recommend: 'Round' })).body.decision
	await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: first, answer: 'Green' }, { decision: second, answer: 'Square' }] })
	expect(sends()).toHaveLength(2)
	expect(sends()[1]!.stdin).toContain(`${first} ("Blue or green?"): Green`)
	expect(sends()[1]!.stdin).toContain(`${second} ("Round or square?"): Square`)
})

test('a merge answer still waits for the open questions', async () => {
	const question = (await ask({ question: 'Blue or green?' })).body.decision
	const merge = (await ask({ kind: 'merge', question: 'Merge PR #1?', recommend: 'Merge', options: [], head: 'abc1234' })).body.decision
	expect((await answer(merge, 'Do not merge: rename it first')).body.held).toBe(true)
	expect(sends()).toHaveLength(0)
	await answer(question, 'Green')
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('Do not merge: rename it first')
})

test('a provisional answer names what the work went on with', async () => {
	const id = (await ask({ question: 'Keep the old field?', recommend: 'Keep it as an alias', provisional: true })).body.decision
	await answer(id, 'Drop it')
	expect(sends()[0]!.stdin).toContain('Drop it (you went on with: Keep it as an alias)')
})

test('a failed send stays under Needs you and can be sent again', async () => {
	h.replies({ send: { code: 1, out: 'thread not found' } })
	const id = (await ask({ question: 'Blue or green?' })).body.decision
	const res = await answer(id, 'Green')
	expect(res.body.error).toContain('thread not found')
	let board = await h.call('GET', '/api/board')
	expect(board.body.needsYou).toBe(1)
	expect(board.body.issues[0].decisions[0].delivery).toBe('failed')
	h.replies({})
	const retry = await h.call('POST', '/api/issues/t1/deliver', {})
	expect(retry.body.delivered).toBe(1)
	board = await h.call('GET', '/api/board')
	expect(board.body.needsYou).toBe(0)
})

test('an answer that was being sent when the server stopped is offered again', async () => {
	const id = (await ask({ question: 'Blue or green?' })).body.decision
	h.server.db.query(`update decisions set answer = 'Green', answered_via = 'page', delivery = 'sending' where id = $id`).run({ id })
	h.restart()
	const board = await h.call('GET', '/api/board')
	expect(board.body.issues[0].decisions[0].delivery).toBe('failed')
})

test('a second answer is refused', async () => {
	const id = (await ask({ question: 'Blue or green?' })).body.decision
	await answer(id, 'Green')
	expect((await answer(id, 'Blue')).status).toBe(409)
})

test('plan, merge and blocked decisions cannot be provisional, and every decision needs a recommendation', async () => {
	expect((await ask({ kind: 'merge', question: 'Merge?', provisional: true })).status).toBe(400)
	expect((await h.as('t1')('POST', '/api/issue/ask', { kind: 'question', question: 'x' })).status).toBe(400)
})

test('the merge is held while any decision has no answer', async () => {
	const id = (await ask({ question: 'Keep the alias?', provisional: true })).body.decision
	expect((await h.as('t1')('POST', '/api/issue/status', {})).body.mergeHeld).toBe(true)
	await h.as('t1')('POST', '/api/issue/answer', { decision: id, text: 'Yes' })
	const status = await h.as('t1')('POST', '/api/issue/status', {})
	expect(status.body.mergeHeld).toBe(false)
	expect(status.body.decisions[0].answeredVia).toBe('thread')
	expect(status.body.decisions[0].answer).toBe('Yes')
})

test('the t3 binary is the running server version, else the one on PATH', () => {
	const saved = { t3: process.env.FACTORY_T3, home: process.env.T3CODE_HOME }
	delete process.env.FACTORY_T3
	try {
		const home = join(h.dir, 't3home')
		process.env.T3CODE_HOME = home
		expect(t3Binary()).toBe('t3')
		const binary = join(home, 'runtime', 'versions', '1.2.3', 't3')
		mkdirSync(join(binary, '..'), { recursive: true })
		writeFileSync(binary, '')
		writeFileSync(join(home, 'runtime', 'service-state.json'), JSON.stringify({ activeVersion: '1.2.3' }))
		expect(t3Binary()).toBe(binary)
		rmSync(binary)
		expect(t3Binary()).toBe('t3')
	} finally {
		process.env.FACTORY_T3 = saved.t3
		if (saved.home === undefined) delete process.env.T3CODE_HOME
		else process.env.T3CODE_HOME = saved.home
	}
})

test('the answer Merge accepts the open provisional questions the head was built on, and the decision says so', async () => {
	const how = (await ask({ question: 'Keep the alias?', recommend: 'Keep it for one release', provisional: true })).body.decision
	const merge = (await ask({ kind: 'merge', question: 'Merge PR 7?', recommend: 'Merge', options: [], head: 'abc1234' })).body.decision
	const asked = (await h.as('t1')('POST', '/api/issue/status', {})).body.decisions.find((d: { id: string }) => d.id === merge)
	expect(asked.body).toContain('Answering Merge also accepts')
	expect(asked.body).toContain('Keep it for one release')
	await answer(merge, 'Merge')
	const status = (await h.as('t1')('POST', '/api/issue/status', {})).body
	expect(status.mergeHeld).toBe(false)
	expect(status.decisions.find((d: { id: string }) => d.id === how).answer).toBe('Keep it for one release')
	const sent = sends().at(-1)!.stdin
	expect(sent).toContain(`${merge} ("Merge PR 7?"): Merge`)
	expect(sent).toContain(`${how} ("Keep the alias?"): Keep it for one release`)
})

const plan = () => ask({ kind: 'plan', question: 'Approve the plan?', recommend: 'Approve', options: ['Approve', 'Change'] })
const decision = async (id: string) =>
	((await h.as('t1')('POST', '/api/issue/status', {})).body.decisions as { id: string; answer: string | null }[]).find((d) => d.id === id)!

test('a plan opens for approval once the questions beside it are answered, and one message carries every answer', async () => {
	const how = (await ask({ question: 'Blue or green?', provisional: true })).body.decision
	const approval = (await plan()).body.decision
	const early = await answer(approval, 'Approve')
	expect(early.status).toBe(409)
	expect(early.body.error).toContain('answer the open question of this issue first')
	await answer(how, 'Blue')
	expect((await decision(approval)).answer).toBeNull()
	expect(sends()).toHaveLength(0)
	await answer(approval, 'Approve')
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain(`${how} ("Blue or green?"): Blue`)
	expect(sends()[0]!.stdin).toContain(`${approval} ("Approve the plan?"): Approve`)
})

test('an answer other than the recommendation sends the plan back to be written on it', async () => {
	const colour = (await ask({ question: 'Blue or green?', provisional: true })).body.decision
	const shape = (await ask({ question: 'Round or square?', recommend: 'Round', provisional: true })).body.decision
	const approval = (await plan()).body.decision
	await answer(shape, 'Square')
	// A question is still open, so the plan waits: the last answer decides whether it stands.
	expect((await decision(approval)).answer).toBeNull()
	await answer(colour, 'Blue')
	expect((await decision(approval)).answer).toBe(`Change: write the plan again on the answers to ${shape}, which differ from what it was built on`)
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain(`${shape} ("Round or square?"): Square`)
	expect(sends()[0]!.stdin).toContain(`${approval} ("Approve the plan?"): Change: write the plan again`)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
})

test('the answer Do not merge leaves the open questions open', async () => {
	const how = (await ask({ question: 'Keep the alias?', provisional: true })).body.decision
	const merge = (await ask({ kind: 'merge', question: 'Merge PR 7?', recommend: 'Merge', options: [], head: 'abc1234' })).body.decision
	await answer(merge, 'Do not merge')
	const status = (await h.as('t1')('POST', '/api/issue/status', {})).body
	expect(status.decisions.find((d: { id: string }) => d.id === how).answer).toBeNull()
	expect(status.mergeHeld).toBe(true)
})

test('replaces supersedes an open question so it leaves Needs you and no longer blocks plan approval', async () => {
	const oldQ = (await ask({ question: 'Use public bucket?', recommend: 'Public bucket', provisional: true })).body.decision
	const newQ = (await ask({ question: 'Use private bucket?', recommend: 'Private bucket', replaces: [oldQ] })).body.decision
	expect((await answer(oldQ, 'Public bucket')).status).toBe(409)
	const board = (await h.call('GET', '/api/board')).body
	expect(board.issues[0].decisions.map((d: { id: string }) => d.id)).toEqual([newQ])
	const approval = (await plan()).body.decision
	await answer(newQ, 'Private bucket')
	const approved = await answer(approval, 'Approve')
	expect(approved.status).toBe(200)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
})

test('a plan decision attaches the latest stored plan automatically when body is omitted', async () => {
	const run = (await h.as('t1')('POST', '/api/issue/run', { stage: 'plan' })).body.run
	await h.as('planner')('POST', `/api/runs/${run}/report`, {
		text: 'planned',
		done: true,
		result: {
			outcome: 'done',
			result: {
				planned: 'Add green theme.',
				outline: ['Adds green button'],
				plan: '# Full Plan\n\nDetailed steps here.',
				criteria: ['bun test passes'],
				proof: 'unit test',
				undecided: [],
				later: []
			}
		}
	})
	const approval = (await plan()).body.decision
	const detail = (await h.call('GET', '/api/issues/t1')).body
	expect(detail.decisions.find((d: { id: string }) => d.id === approval).body).toContain('# Full Plan')
})

test('batch answers submit questions and plan approval atomically in one message, with optional autoShip', async () => {
	const q1 = (await ask({ question: 'Blue or green?', recommend: 'Blue', provisional: true })).body.decision
	const q2 = (await ask({ question: 'Round or square?', recommend: 'Round' })).body.decision
	const approval = (await plan()).body.decision
	// Leaving an open question out of a batch that approves the plan is refused without mutating anything.
	const partial = await h.call('POST', '/api/issues/t1/answers', {
		answers: [{ decision: q1, answer: 'Blue' }, { decision: approval, answer: 'Approve' }]
	})
	expect(partial.status).toBe(409)
	expect((await decision(q1)).answer).toBeNull()

	const ok = await h.call('POST', '/api/issues/t1/answers', {
		answers: [
			{ decision: q1, answer: 'Blue' },
			{ decision: q2, answer: 'Round' },
			{ decision: approval, answer: 'Approve' }
		],
		autoShip: true
	})
	expect(ok.status).toBe(200)
	expect(ok.body.autoShip).toBe(true)
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain(`${q1} ("Blue or green?"): Blue`)
	expect(sends()[0]!.stdin).toContain(`${q2} ("Round or square?"): Round`)
	expect(sends()[0]!.stdin).toContain(`${approval} ("Approve the plan?"): Approve`)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
})

test('issueAsk returns lettered quick-reply choices and T3 thread answer settles open decisions', async () => {
	const asked = await ask({ question: 'Which rollout path?', recommend: 'Canary first', options: ['Full rollout', 'Wait until Monday'] })
	expect(asked.status).toBe(200)
	expect(asked.body.choices).toEqual([
		{ code: 'A', label: 'Canary first', recommended: true },
		{ code: 'B', label: 'Full rollout', recommended: false },
		{ code: 'C', label: 'Wait until Monday', recommended: false }
	])
	expect(asked.body.settle).toBe(true)
	expect(asked.body.settleNote).toContain('1A (Recommended)')
	const answered = await h.as('t1')('POST', '/api/issue/answer', { decision: asked.body.decision, text: 'Full rollout' })
	expect(answered.status).toBe(200)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
})

const reply = (codes: string) => h.as('t1')('POST', '/api/issue/answer', { codes })
const choices = async () => (await h.as('t1')('POST', '/api/issue/status', {})).body.quickReplies

test('T3 numbers survive partial answers, replacement, a restart and an earlier timestamp', async () => {
	const one = (await ask({ question: 'Open the draft?' })).body.decision
	const two = (await ask({ question: 'Send the draft?', recommend: 'Wait', options: ['Send', 'Wait', 'Send'] })).body.decision
	expect(await choices()).toMatchObject([
		{ number: 1, decision: one, choices: [{ code: '1A' }, { code: '1B' }] },
		{ number: 2, decision: two, choices: [{ code: '2A', label: 'Wait', recommended: true }, { code: '2B', label: 'Send' }] }
	])
	expect((await reply('1b')).body.quickReplies).toMatchObject([{ number: 2, decision: two }])
	const replaced = await ask({ question: 'Share the revision?', replaces: [two] })
	const three = replaced.body.decision
	h.server.db.query('update decisions set asked_at = 1 where id = ?').run(three)
	h.restart()
	expect(await choices()).toEqual(replaced.body.quickReplies)
	expect(await choices()).toMatchObject([{ number: 3, decision: three }])
	for (const prev of ['1A', '2A', '3A, 2B']) expect((await reply(prev)).status).toBe(409)
	expect((await decision(three)).answer).toBeNull()
	expect((await reply('3B')).body.quickReplies).toEqual([])
	expect((await decision(three)).answer).toBe('Green')
})

test('T3 rejects a whole ambiguous or invalid reply and never offers merge as a code', async () => {
	const one = (await ask({ question: 'Which colour?' })).body.decision
	const two = (await ask({ question: 'Which shape?', recommend: 'Round', options: ['Square'] })).body.decision
	const { decision: merge, settleNote } = (await ask({ kind: 'merge', question: 'Merge this?', recommend: 'Merge', options: [], head: 'abc1234' })).body
	expect(settleNote).toContain('Factory merge gate')
	expect(settleNote).not.toContain('quickReplies')
	expect(await choices()).toHaveLength(2)
	for (const codes of ['1A, 3A', '1A, 2X', '1A 1B', '1A, 2B except the last bit', '1A,,2B', '', 'A']) {
		expect((await reply(codes)).status).toBeGreaterThanOrEqual(400)
		expect((await decision(one)).answer).toBeNull()
		expect((await decision(two)).answer).toBeNull()
	}
	expect((await reply(' 2b, 1A ')).body.answered).toEqual([two, one])
	expect((await decision(one)).answer).toBe('Blue')
	expect((await decision(two)).answer).toBe('Square')
	expect((await decision(merge)).answer).toBeNull()
	expect(sends()).toHaveLength(0)
})

test('blank actions cannot be chosen or silently turn into the recommended action', async () => {
	expect((await ask({ question: 'Choose?', recommend: '  ' })).status).toBe(400)
	expect((await ask({ question: 'Choose?', options: ['  '] })).status).toBe(400)
	const { decision: id } = (await ask({ question: 'Choose?', recommend: ' Blue ', options: ['Green  ', ' Blue'] })).body
	expect(await choices()).toMatchObject([{ choices: [{ code: '1A', label: 'Blue' }, { code: '1B', label: 'Green' }] }])
	expect((await answer(id, '   ')).status).toBe(400)
	expect((await h.as('t1')('POST', '/api/issue/answer', { decision: id, text: '\n' })).status).toBe(400)
	expect((await reply('1A')).status).toBe(200)
	expect((await decision(id)).answer).toBe('Blue')
})

test('more than 26 choices still have distinct, usable letters', async () => {
	const options = Array.from({ length: 26 }, (_, n) => 'Colour ' + n)
	const { decision: id, quickReplies } = (await ask({ question: 'Which colour?', options })).body
	expect(quickReplies[0].choices.at(-1)).toMatchObject({ code: '1AA', label: 'Colour 25' })
	expect((await reply('1aa')).status).toBe(200)
	expect((await decision(id)).answer).toBe('Colour 25')
})

test('a T3 plan answer cannot skip an open question or approve a plan that just changed', async () => {
	await ask({ question: 'Which colour?', provisional: true })
	const approval = (await plan()).body.decision
	expect((await reply('2A')).status).toBe(409)
	expect((await decision(approval)).answer).toBeNull()
	const result = await reply('2A 1B')
	expect(result.status).toBe(200)
	expect(result.body.planRevisionRequired).toBe(approval)
	expect((await decision(approval)).answer).toContain('Change: write the plan again')
})

test('batch answers with a differing choice send the plan back to revise and do not enable autoShip', async () => {
	const q1 = (await ask({ question: 'Blue or green?', recommend: 'Blue', provisional: true })).body.decision
	const approval = (await plan()).body.decision
	const res = await h.call('POST', '/api/issues/t1/answers', {
		answers: [
			{ decision: q1, answer: 'Green' },
			{ decision: approval, answer: 'Change: also add border' }
		],
		autoShip: true
	})
	expect(res.status).toBe(200)
	expect(res.body.autoShip).toBe(false)
	expect((await decision(approval)).answer).toContain(`Change: write the plan again on the answers to ${q1}`)
	expect((await decision(approval)).answer).toContain('Additional notes: also add border')
})
