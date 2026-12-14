import { afterEach, beforeEach, expect, test } from 'bun:test'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { shiftControl, shiftView } from '../../.claude/skills/factory/app/ninja.ts'
import { messageDigest } from '../../.claude/skills/factory/app/tickets.ts'
import { fakeLinearServer, type FakeLinearIssue } from './fixtures/fake-linear.ts'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { rawPr } from './fixtures/pr-builder.ts'

let h: Harness
let lin: ReturnType<typeof fakeLinearServer>
const issue = (n: number): FakeLinearIssue => ({
	id: 'item-' + n, identifier: 'NINJ-' + n, teamKey: 'NINJ', title: 'Test case ' + n,
	url: 'https://linear.app/kanpla/issue/NINJ-' + n, stateName: 'In Progress', stateType: 'started', assignedToMe: true
})
const start = (n: number) => h.tool('create_issue', { repo: 'acme/api', source: issue(n).url, resolve: true })
const post = (name: string, input: unknown, thread = 'thread-new-1') => h.as(thread)('POST', '/api/issue/' + name, input)
const shift = (view = 'all') => h.tool('ninja_shift', { view, sync: false })
const control = (action: string, token?: string) => h.tool('ninja_control', { action, token })
const sync = () => h.call('POST', '/api/cockpit/refresh', { sources: ['linear'], force: true })
const facts = { revision: 0, symptom: 'Missing meal', finding: 'Reported order replaced', actor: 'Support', next: 'Check the other orders' }

beforeEach(async () => {
	lin = fakeLinearServer({ issues: [1, 2, 3, 4, 5].map(issue) })
	process.env.FACTORY_LINEAR_URL = lin.url
	h = setup({ cockpitManualCooldownMs: 0 })
	h.projects([{ id: 'api', title: 'API', root: scratchRepo(h.dir).work }])
	expect((await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })).status).toBe(200)
	await sync()
})
afterEach(() => {
	h.close()
	lin.stop()
	delete process.env.FACTORY_LINEAR_URL
})

test('verified pickup refuses an ownership race, protected states and a handover even with a warm cache', async () => {
	lin.issues[0]!.assignedToMe = false
	lin.issues[1]!.stateName = 'Investigating'
	lin.issues[2]!.labels = ['shift-handover']
	for (const n of [1, 2, 3]) expect((await start(n)).error).toContain('eligible')
	expect(h.calls().filter((c) => c.args[1] === 'start')).toHaveLength(0)
	expect(lin.mutations()).toEqual([])
})

test('a pause survives restart, duplicates reuse the owner and only routine investigations fill the three slots', async () => {
	expect((await start(1)).issue).toBe('thread-new-1')
	await control('pause')
	h.restart()
	expect((await start(1)).duplicateOf.id).toBe('thread-new-1')
	expect((await start(2)).error).toContain('paused')
	await control('resume')
	await start(2)
	await start(3)
	expect((await start(4)).error).toContain('capacity')
	lin.issues[4]!.priorityLabel = 'Urgent'
	await sync()
	expect((await start(5)).issue).toBe('thread-new-4')
	await post('wait', { on: 'review' })
	expect((await start(4)).issue).toBe('thread-new-5')
	expect((await shift()).rows[0]).toMatchObject({ key: 'NINJ-5', incident: true, group: 'watch' })
}, 15000)

test('a closed resolution can still have a service cutoff, handover row and Support owner', async () => {
	await start(1)
	const cutoff = new Date(Date.now() + 3600000).toISOString()
	expect((await post('situation', { ...facts, cutoff, takenBy: 'Joining' })).body.revision).toBe(1)
	expect((await post('situation', facts)).status).toBe(409)
	expect((await post('close', { outcome: 'resolved', summary: facts.finding })).status).toBe(200)
	lin.issues[0]!.stateName = 'Waiting for reply'
	lin.issues[0]!.dueDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(Date.now())
	lin.issues[0]!.slaBreachesAt = new Date(Date.now() + 3 * 86400000).toISOString()
	await sync()
	const { item } = await h.tool('ninja_shift', { sync: false, ticket: 'ninj-1' })
	expect(item).toMatchObject({ closed: true, title: facts.symptom, deadline: Date.parse(cutoff), actor: 'Support', group: 'watch', next: facts.next })
	expect(item.calendar).toBe('today')
	expect(item.sla).toBeGreaterThan(item.deadline)
	expect((await shift('handover')).draft).toContain('| NINJ-1 | Joining | Waiting for reply · Support')
	expect((await h.call('GET', '/api/cockpit')).body.buckets.pickup.some((r: any) => r.linear?.identifier === 'NINJ-1')).toBe(false)
})

test('reporting and completing a PR check leave the independently scheduled reply intact across restart', async () => {
	await start(1)
	const until = Date.now() + 60_000
	await post('wait', { on: 'reply', until: String(until), note: 'Support to verify' })
	const before = (await post('status', {})).body.ticket.waits[0]
	await post('update', { pr: 'https://github.com/acme/api/pull/7' })
	await post('wait', { on: 'checks' })
	await post('report', { text: 'PR updated' })
	h.restart()
	expect((await post('wait', { clear: true })).status).toBe(409)
	expect((await post('pr/snapshot', { raw: rawPr() })).status).toBe(200)
	expect((await post('status', {})).body.ticket.waits).toEqual([before])
	await h.server.checkQuiet(until + 1)
	await h.server.checkQuiet(until + 2)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
	expect((await post('status', {})).body.ticket.waits[0]).toMatchObject({ since: before.since, notified: until + 1 })
})

test('human and monitor checkpoints advance independently, reject races and ignore routine reports', async () => {
	await start(1)
	const { token } = await shift()
	await control('checked', token)
	expect((await shift('monitor')).rows).toHaveLength(0)
	expect((await shift('changes')).rows.length).toBeGreaterThan(0)
	await control('seen', token)
	await post('report', { text: 'No change' })
	expect((await shift('changes')).rows).toEqual([])
	await post('situation', facts)
	expect((await control('seen', token)).error).toContain('changed')
	h.restart()
	expect((await shift('changes')).rows).toMatchObject([{ key: 'NINJ-1', changeSummary: expect.arrayContaining(['Finding', 'Next step']) }])
	await control('seen', (await shift()).token)
	expect((await shift('monitor')).rows).toHaveLength(1)
	expect((await shift('changes')).rows).toEqual([])
})

test('a Slack mirror and an own reply never wake the worker, a real answer wakes once, and later absence is visible', async () => {
	await start(1)
	const sample = { source: 'slack:123.45', mirror: 'copy', digest: messageDigest('Original question') }
	await post('receipt', { ...sample, result: 'present' })
	const createdAt = new Date(Date.now() + 1_000).toISOString()
	lin.issues[0]!.comments = [{ id: 'copy', createdAt, body: 'Formatted mirror' }, { id: 'other', createdAt, body: 'Original  question' },
		{ id: 'self', createdAt, body: 'By the viewer', byMe: true }, { id: 'bot', createdAt, body: 'Routine notice', bot: true },
		{ id: 'app', createdAt, body: 'Routine notice', app: true }]
	await h.server.checkSources()
	const sends = () => h.calls().filter((c) => c.args[1] === 'send')
	expect(sends()).toHaveLength(0)
	lin.issues[0]!.comments.push({ id: 'answer', createdAt, body: 'Reply contents', externalName: 'Support', bot: true })
	await h.server.checkSources()
	await h.server.checkSources()
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).not.toContain('Reply contents')
	await control('seen', (await shift()).token)
	await post('receipt', { ...sample, result: 'present' })
	expect((await shift('changes')).rows).toEqual([])
	await post('receipt', { ...sample, result: 'missing' })
	expect((await post('status', {})).body.ticket.receipts.map((r: any) => r.result)).toEqual(['missing', 'present', 'present'])
	expect((await shift()).rows[0]).toMatchObject({ key: 'NINJ-1', discrepancy: true, group: 'watch' })
})

test('monitoring a held incident keeps an independent decision and warns as the cutoff approaches, then again at the cutoff', async () => {
	await start(1)
	const now = Date.now()
	const cutoff = new Date(now + 3600000).toISOString()
	await post('situation', { ...facts, cutoff, incident: 'Active', coverage: 'Unknown', held: 'Escalation' })
	await post('ask', { kind: 'question', question: 'Escalate?', recommend: 'Wait' })
	expect((await shift()).rows[0]).toMatchObject({ group: 'watch', incident: true, decide: false })
	await post('situation', { revision: 1, decision: 'Share the verified recovery steps?' })
	expect((await shift()).rows[0]).toMatchObject({ group: 'watch', incident: true, decide: true, next: 'Share the verified recovery steps?' })
	const db = openDatabase(h.home)
	try {
		const check = (minutes: number) => shiftView(db, { linear: null, github: null, t3: null }, () => '', now + minutes * 60_000)
		const first = check(0)
		shiftControl(db, first, 'checked', first.token)
		expect(check(20).rows[0]!.sinceCheck).toEqual([])
		const soon = check(31)
		expect(soon.rows[0]).toMatchObject({ sinceCheck: ['Deadline'], deadlineStatus: 'within 30 min' })
		shiftControl(db, soon, 'checked', soon.token)
		expect(check(60).rows[0]).toMatchObject({ sinceCheck: ['Deadline'], deadlineStatus: 'due' })
	} finally { db.close() }
})

test('a batch read skips a reassigned ticket and reports a reply outage only once until it recovers', async () => {
	await start(1)
	await start(2)
	lin.issues[0]!.assignedToMe = false
	lin.issues[0]!.comments = [{ id: 'someone', createdAt: new Date(Date.now() + 1_000).toISOString(), body: 'New comment' }]
	const until = Date.now() + 60_000
	await post('wait', { on: 'reply', until: String(until), note: 'Verify the outcome' })
	await h.server.checkQuiet(until + 1)
	await h.server.checkSources()
	expect(lin.calls.filter((c) => c.query.includes('comments(last: 50)'))).toHaveLength(1)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toEqual([])
	await sync()
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1').ownerMismatch).toBe(true)
	await control('checked', (await shift()).token)
	lin.setFailQueries(/comments\(last:/)
	await h.server.checkSources()
	const outage = await shift('monitor')
	expect(outage.alerts).toMatchObject([{ name: 'replies', stale: true }])
	await control('checked', outage.token)
	await h.server.checkSources()
	expect((await shift('monitor')).alerts).toEqual([])
	lin.setFailQueries(null)
	await h.server.checkSources()
	expect((await shift('monitor')).alerts).toMatchObject([{ name: 'replies', stale: false }])
})

test('changing the proposal invalidates an unanswered decision even without a PR', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the recovery steps?' })
	const ask = await post('ask', { kind: 'question', question: 'Share the recovery steps?', recommend: 'Send' })
	await post('situation', { revision: 1, decision: 'Ask for another retry?' })
	expect((await post('answer', { decision: ask.body.decision, text: 'Send' })).status).toBe(409)
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ decide: false, stale: true, group: 'watch' })
})

test('a draft waiting on review is a user decision, and changing its head invalidates the question', async () => {
	await start(1)
	await post('update', { pr: 'https://github.com/acme/api/pull/7' })
	const head = 'a'.repeat(40)
	const snapshot = (sha: string) => post('pr/snapshot', { raw: rawPr({ view: { isDraft: true, headRefOid: sha } }) })
	await snapshot(head)
	await post('wait', { on: 'review' })
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ actor: 'You', decide: true, group: 'decide' })
	const ask = await post('ask', { kind: 'question', head, question: 'Mark this draft ready for review?', recommend: 'Keep in draft' })
	expect(ask.status).toBe(200)
	await snapshot('b'.repeat(40))
	expect((await post('answer', { decision: ask.body.decision, text: 'Ready' })).status).toBe(409)
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1').questions[0].stale).toBe(true)
})
