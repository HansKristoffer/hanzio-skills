import { afterEach, beforeEach, expect, test } from 'bun:test'
import { parseOpenPrNode } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { shiftControl, shiftSlice, shiftView } from '../../.claude/skills/factory/app/ninja.ts'
import { messageDigest } from '../../.claude/skills/factory/app/tickets.ts'
import { fakeLinearServer, type FakeLinearIssue } from './fixtures/fake-linear.ts'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { bot, comment, member, rawPr, review, thread as prThread } from './fixtures/pr-builder.ts'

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
	await post('receipt', { source: 'slack:999.00', digest: messageDigest('Unlinked copy'), result: 'present' })
	const createdAt = new Date(Date.now() + 1_000).toISOString()
	lin.issues[0]!.comments = [{ id: 'copy', createdAt, body: 'Formatted mirror' }, { id: 'unlinked', createdAt, body: 'Unlinked  copy' },
		{ id: 'self', createdAt, body: 'By the viewer', byMe: true }, { id: 'bot', createdAt, body: 'Routine notice', bot: true },
		{ id: 'app', createdAt, body: 'Routine notice', app: true }]
	await h.server.checkSources()
	const sends = () => h.calls().filter((c) => c.args[1] === 'send')
	expect(sends()).toHaveLength(0)
	// A distinct human reply with the same text as an already-mirrored message must still wake the worker.
	lin.issues[0]!.comments.push({ id: 'human-same', createdAt, body: 'Original question', externalName: 'Support', bot: true })
	await h.server.checkSources()
	await h.server.checkSources()
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).not.toContain('Original question')
	await control('seen', (await shift()).token)
	await post('receipt', { ...sample, result: 'present' })
	expect((await shift('changes')).rows).toEqual([])
	await post('receipt', { ...sample, result: 'missing' })
	expect((await post('status', {})).body.ticket.receipts.map((r: any) => r.result)).toEqual(['missing', 'present', 'present', 'present'])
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

const reactCase = async () => (await h.call('GET', '/api/cockpit')).body.buckets.react.find((r: any) => r.linear?.identifier === 'NINJ-1')

test('a stale decision goes back to its owner once without clearing a hold or advancing a scheduled reply check', async () => {
	await start(1)
	await post('situation', { ...facts, held: 'Profile changes', decision: 'Share the recovery steps?' })
	const id = await question('Share the recovery steps?')
	const until = Date.now() + 3_600_000
	await post('wait', { on: 'reply', until: String(until), note: 'Verify recovery' })
	expect((await reactCase()).factoryDecisions).toMatchObject([{ id }])
	await post('situation', { revision: 1, finding: 'Recovery unconfirmed' })
	expect(await reactCase()).toBeUndefined()
	const sends = () => h.calls().filter((c) => c.args[1] === 'send')
	const show = { out: JSON.stringify({ thread: { status: 'completed' } }) }
	h.replies({ show: { out: JSON.stringify({ thread: { status: 'running' } }) } })
	await h.server.checkQuiet()
	expect(sends()).toHaveLength(0)
	h.replies({ show })
	lin.issues[0]!.assignedToMe = false
	await h.server.checkQuiet()
	expect(sends()).toHaveLength(0)
	lin.issues[0]!.assignedToMe = true
	h.replies({ show, send: { code: 1, out: 'T3 Code unavailable' } })
	await h.server.checkQuiet()
	h.replies({ show })
	await h.server.checkQuiet()
	h.restart()
	await h.server.checkQuiet()
	expect(sends()).toHaveLength(2)
	expect(sends()[1]!.stdin).toContain(id)
	expect(sends()[1]!.stdin).not.toContain('Recovery unconfirmed')
	expect((await post('status', {})).body.ticket).toMatchObject({ facts: { held: 'Profile changes' }, waits: [{ kind: 'reply', until, notified: null }] })
	expect((await post('answer', { decision: id, text: 'Send' })).status).toBe(409)
	expect((await post('close', { outcome: 'resolved', summary: 'Done' })).status).toBe(409)
	const replacement = await post('ask', { kind: 'question', replaces: [id], question: 'Verify with Support?', recommend: 'Ask' })
	expect((await reactCase()).factoryDecisions).toMatchObject([{ id: replacement.body.decision }])
})

test('a fresh question stays actionable when another question on the case is stale', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the recovery steps?' })
	const old = await question('Share the recovery steps?')
	await post('situation', { revision: 1, finding: 'Recovery unconfirmed' })
	const fresh = await question('Check with Support?')
	const row = await reactCase()
	expect(row.factoryDecisions.map((q: any) => q.id)).toEqual([fresh])
	expect(row.nextStep).toBe('Check with Support?')
	expect((await post('answer', { decision: old, text: 'Send' })).status).toBe(409)
	expect((await post('answer', { decision: fresh, text: 'Check' })).status).toBe(200)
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
	expect(await reactCase()).toBeUndefined()
})

test('Merged state keeps active incident, recovery wait, handover row and verification wake, while Duplicate is terminal', async () => {
	lin.issues[0]!.priorityLabel = 'Urgent'
	await sync()
	await start(1)
	await start(2)
	const until = Date.now() + 60_000
	await post('wait', { on: 'reply', until: String(until), note: 'Verify production recovery' })
	await post('close', { outcome: 'duplicate', summary: 'Duplicate ticket' }, 'thread-new-2')
	lin.issues[0]!.stateName = 'Merged'
	lin.issues[0]!.stateType = 'completed'
	lin.issues[1]!.stateName = 'Duplicate'
	lin.issues[1]!.stateType = 'canceled'
	await sync()
	const view = await shift()
	expect(view.rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ done: false, incident: true, group: 'watch', ownerMismatch: false })
	expect(view.rows.find((r: any) => r.key === 'NINJ-1').waits).toHaveLength(1)
	expect(view.rows.find((r: any) => r.key === 'NINJ-2')).toMatchObject({ done: true, group: 'done' })
	expect((await shift('handover')).draft).toContain('| NINJ-1 |')
	expect((await shift('handover')).draft).not.toContain('| NINJ-2 |')
	await h.server.checkQuiet(until + 1)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
})

test('independent PR and Support questions stay answerable, relinking PR or changing evidence invalidates stale approvals', async () => {
	await start(1)
	await post('update', { pr: 'https://github.com/acme/api/pull/7' })
	const head = 'a'.repeat(40)
	await post('pr/snapshot', { raw: rawPr({ view: { url: 'https://github.com/acme/api/pull/7', isDraft: true, headRefOid: head } }) })
	await post('situation', { ...facts, decision: 'Publish PR 7?' })
	const qPr = await post('ask', { kind: 'question', head, question: 'Publish PR 7?', recommend: 'Publish' })
	await post('situation', { revision: 1, decision: 'Tell Support about workaround?' })
	const qSup = await post('ask', { kind: 'question', question: 'Tell Support about workaround?', recommend: 'Send' })
	// Both questions remain fresh and can be answered independently through MCP without holding behind the other.
	const rowBefore = (await shift()).rows.find((r: any) => r.key === 'NINJ-1')
	expect(rowBefore.questions.map((q: any) => q.stale)).toEqual([false, false])
	const supAns = await h.call('POST', '/api/issues/thread-new-1/answers', { answers: [{ decision: qSup.body.decision, answer: 'Send' }] })
	expect(supAns.status).toBe(200)
	expect(supAns.body.delivered).toBe(1)
	// Relinking to PR 9 invalidates the PR 7 question on both shift view and answer path.
	await post('update', { pr: 'https://github.com/acme/api/pull/9' })
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1').questions[0].stale).toBe(true)
	expect((await h.call('POST', '/api/issues/thread-new-1/answers', { answers: [{ decision: qPr.body.decision, answer: 'Publish' }] })).status).toBe(409)
})

test('changing evidence while an answer is held discards the stale queued approval in deliver', async () => {
	await start(1)
	await post('situation', { ...facts })
	const q1 = await post('ask', { kind: 'question', question: 'Tell Support the fix worked?', recommend: 'Send' })
	const q2 = await post('ask', { kind: 'blocked', question: 'Confirm rollout window?', recommend: 'Morning' })
	// Answering q1 while a blocking decision is open holds q1.
	const held = await h.call('POST', '/api/issues/thread-new-1/answers', { answers: [{ decision: q1.body.decision, answer: 'Send' }] })
	expect(held.status).toBe(200)
	expect(held.body.held).toBe(true)
	// Changing finding invalidates the queued q1 answer; superseding and answering q2 must NOT deliver q1.
	await post('situation', { revision: 1, finding: 'Simulation only, not verified in production' })
	const q3 = await post('ask', { kind: 'blocked', replaces: [q2.body.decision], question: 'Wait for live proof?', recommend: 'Wait' })
	const res = await h.call('POST', '/api/issues/thread-new-1/answers', { answers: [{ decision: q3.body.decision, answer: 'Wait' }] })
	expect(res.status).toBe(200)
	const sent = h.calls().filter((c) => c.args[1] === 'send').map((c) => c.stdin).join('\n')
	expect(sent).toContain(q3.body.decision)
	expect(sent).not.toContain(q1.body.decision)
})

test('reassignment conflict stays visible, verified priority updates slots, holds keep slots, and board limits block pickup', async () => {
	// Reassignment race on NINJ-1 stays visible even without a Factory case and after Linear refresh.
	lin.issues[0]!.assignedToMe = false
	lin.issues[0]!.assigneeName = 'Alex'
	expect((await start(1)).error).toContain('eligible')
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ ownerMismatch: true, owner: 'Alex', group: 'watch' })
	await sync()
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ ownerMismatch: true, owner: 'Alex', group: 'watch' })

	// Cached Urgent changed to live Medium before pickup counts immediately against the 3-slot routine limit.
	lin.issues[1]!.priorityLabel = 'Urgent'
	await sync()
	lin.issues[1]!.priorityLabel = 'Medium'
	await start(2)
	// Holding outbound messages leaves the investigation counted.
	await post('situation', { ...facts, held: 'Hold outbound messages' }, 'thread-new-1')
	await start(3)
	await start(4)
	expect((await start(5)).error).toContain('capacity')

	// A shared provider limit on a normal build issue blocks Ninja pickups too.
	await post('wait', { on: 'review' }, 'thread-new-1')
	const build = await h.tool('create_issue', { repo: 'acme/api', title: 'Normal build' })
	await post('wait', { on: 'limit', until: new Date(Date.now() + 3_600_000).toISOString(), note: 'Provider quota' }, build.issue)
	expect((await shift()).capacity).toMatchObject({ available: 0 })
	expect((await shift()).capacity.limitedUntil).toBeGreaterThan(Date.now())
	expect((await start(5)).error).toContain('provider limit')
}, 15000)

test('closed resolution observes Support replies, allows situation updates, opens original case in Now, and hides aged-out closures from handover', async () => {
	await start(1)
	await post('situation', facts)
	await post('close', { outcome: 'resolved', summary: facts.finding })
	lin.issues[0]!.stateName = 'Waiting for reply'
	await sync()

	// Owner can update service cutoff on the closed case without 409.
	const cutoff = new Date(Date.now() + 3_600_000).toISOString()
	expect((await post('situation', { revision: 1, cutoff })).status).toBe(200)

	// Cockpit Now links the closed case with a short label instead of offering Start T3.
	const ck = (await h.call('GET', '/api/cockpit')).body
	const waitRow = ck.buckets.waiting.find((r: any) => r.linear?.identifier === 'NINJ-1')
	expect(waitRow).toMatchObject({ factoryIssueId: 'thread-new-1', factoryActionLabel: 'Open case' })

	// Genuine Support reply on the closed case updates source_seen and surfaces in monitor without waking the closed worker.
	await control('checked', (await shift()).token)
	lin.issues[0]!.comments = [{ id: 'c1', createdAt: new Date(Date.now() + 2_000).toISOString(), body: 'Parent confirmed', externalName: 'Support', bot: true }]
	await h.server.checkSources()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(0)
	expect((await shift('monitor')).rows).toMatchObject([{ key: 'NINJ-1', changeSummary: expect.arrayContaining(['Reply']) }])

	// A canceled ticket removed from Linear does not reappear in open handover.
	await start(2)
	await post('close', { outcome: 'dropped', summary: 'Canceled' }, 'thread-new-2')
	lin.issues.splice(1, 1)
	await sync()
	expect((await shift('handover')).draft).not.toContain('| NINJ-2 |')
})

test('Linear outage keeps last-known facts without false reassignments, second due wait fires, and PR feedback null/0 stays quiet', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Approve hotfix?' })
	const t1 = Date.now() + 60_000
	const t2 = Date.now() + 120_000
	await post('wait', { on: 'reply', until: String(t1), note: 'First check' })
	await post('wait', { on: 'review', until: String(t2), note: 'Second check' })
	await control('checked', (await shift()).token)

	// Linear outage does NOT flip ownerMismatch or hide the pending decision.
	const db = openDatabase(h.home)
	try {
		const goodLinear = {
			ok: true, connected: true, fetchedAt: Date.now(), error: null, notificationsError: null,
			viewerId: 'v1', viewer: 'Me', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }],
			issues: [{ id: 'item-1', identifier: 'NINJ-1', teamKey: 'NINJ', title: 'Test case 1', url: issue(1).url,
				stateName: 'In Progress', stateType: 'started' as const, priority: null, project: null, labels: [],
				assigneeName: 'Me', assignedToMe: true, updatedAt: Date.now(), completedAt: null, linkedPrUrls: [], blockedBy: [] }],
			notifications: []
		}
		const base = shiftView(db, { linear: goodLinear, github: null, t3: null }, () => '', Date.now())
		shiftControl(db, base, 'checked', base.token)
		const failedLinear = { ...goodLinear, ok: false, error: 'HTTP 502' }
		const duringOutage = shiftView(db, { linear: failedLinear, github: null, t3: null }, () => '', Date.now())
		expect(duringOutage.rows[0]).toMatchObject({ ownerMismatch: false, decide: true, sinceCheck: [] })
		expect(duringOutage.alerts).toMatchObject([{ name: 'linear', stale: true }])

		// Failed first T3 read reports lastSync: null, never 0s ago.
		const failedT3 = { ok: false, fetchedAt: Date.now(), error: 'disconnected', environments: [], threads: [] }
		const withFailedT3 = shiftView(db, { linear: goodLinear, github: null, t3: failedT3 }, () => '', Date.now())
		expect(withFailedT3.health.find((s) => s.name === 't3')).toMatchObject({ lastSync: null, stale: true })

		// Second wait transitioning to due still notifies monitor after first was acknowledged.
		const atT1 = shiftView(db, { linear: goodLinear, github: null, t3: null }, () => '', t1 + 1_000)
		expect(atT1.rows[0]!.sinceCheck).toContain('Waits')
		shiftControl(db, atT1, 'checked', atT1.token)
		const atT2 = shiftView(db, { linear: goodLinear, github: null, t3: null }, () => '', t2 + 1_000)
		expect(atT2.rows[0]!.sinceCheck).toContain('Waits')

		// Canonical PR URL matching catches newer head across Acme/acme capitalization and keeps feedback 0 vs null quiet.
		await post('update', { pr: 'https://github.com/acme/api/pull/7' })
		const headA = 'a'.repeat(40)
		await post('pr/snapshot', { raw: rawPr({ view: { url: 'https://github.com/acme/api/pull/7', isDraft: true, headRefOid: headA } }) })
		const qCap = await post('ask', { kind: 'question', head: headA, question: 'Publish?', recommend: 'Yes' })
		const nowMs = Date.now() + 5_000
		const ghSameHead = {
			ok: true, fetchedAt: nowMs, error: null, login: 'me', rateRemaining: 1000, reviewsTruncated: false,
			openPrs: [{ repo: 'Acme/api', number: 7, title: 'Fix', url: 'https://github.com/Acme/api/pull/7', state: 'open' as const,
				isDraft: true, headOid: headA, headRef: 'fix', baseRef: 'main', checksState: 'passing' as const, failingChecks: [],
				approvedBy: [], requestedReviewers: [], reviewDecision: null, unresolvedHumanThreads: 0, linearIds: ['NINJ-1'],
				updatedAt: nowMs, createdAt: nowMs, author: 'me', hasConflict: false, mergeStateStatus: 'CLEAN', mergeReadiness: 'blocked' as const,
				mergeBlockedReason: null, isInMergeQueue: false, dismissedApprovals: [], latestOpenThread: null, size: null, stale: false }],
			mergedPrs: [], reviewHits: []
		}
		const s1 = shiftView(db, { linear: goodLinear, github: ghSameHead as any, t3: null }, () => '', nowMs)
		shiftControl(db, s1, 'checked', s1.token)
		// Worker syncs the same head later (no unresolvedHumanThreads field in PrState) -> zero false PR change.
		await post('pr/snapshot', { raw: rawPr({ view: { url: 'https://github.com/acme/api/pull/7', isDraft: true, headRefOid: headA } }) })
		const s2 = shiftView(db, { linear: goodLinear, github: ghSameHead as any, t3: null }, () => '', Date.now() + 10_000)
		expect(s2.rows[0]!.sinceCheck).not.toContain('PR')
		// Newer head on Acme/api (different capitalization) invalidates the question on acme/api.
		const ghNewerHead = { ...ghSameHead, fetchedAt: Date.now() + 20_000, openPrs: [{ ...ghSameHead.openPrs[0]!, headOid: 'b'.repeat(40) }] }
		const s3 = shiftView(db, { linear: goodLinear, github: ghNewerHead as any, t3: null }, () => '', Date.now() + 20_000)
		expect(s3.rows[0]!.questions.find((q: any) => q.id === qCap.body.decision)?.stale).toBe(true)
	} finally { db.close() }
})

test('unchanged bot review thread and already-seen failing check do not repeatedly wake a worker waiting on Support', async () => {
	await start(1)
	const prUrl = 'https://github.com/acme/api/pull/7'
	await post('update', { pr: prUrl })
	const head = 'c'.repeat(40)
	const passingWithBot = rawPr({
		view: { url: prUrl, headRefOid: head },
		threads: [prThread([comment(bot('coderabbitai'), 'Bot nit', 5)])]
	})
	h.gh.pr(passingWithBot)
	h.replies({ show: { out: JSON.stringify({ thread: { status: 'completed' } }) } })
	await post('wait', { on: 'reply', until: String(Date.now() + 3_600_000), note: 'Support to confirm' })
	// Passing PR with an unchanged bot thread while waiting only on Support causes zero wakes.
	await h.server.reconcile()
	await h.server.reconcile()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(0)
	// Failing check wakes once, then after worker syncs and reports, repeated reconciles stay quiet.
	const failingPr = rawPr({
		required: [{ name: 'tests', bucket: 'fail' }],
		view: { url: prUrl, headRefOid: head, statusCheckRollup: [{ __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE' }] },
		threads: [prThread([comment(bot('coderabbitai'), 'Bot nit', 5)])]
	})
	h.gh.pr(failingPr)
	await h.server.reconcile()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
	await post('pr/snapshot', { raw: failingPr })
	await post('report', { text: 'Checked CI, still waiting on Support' })
	await h.server.reconcile()
	await h.server.reconcile()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
	// Wait on Support remains intact.
	expect((await post('status', {})).body.ticket.waits).toMatchObject([{ kind: 'reply', note: 'Support to confirm' }])
})

test('waiting, blocking decisions and closing instruct threads to settle, and shiftSlice flags unsettled idle threads in settleable', async () => {
	await start(1)
	const waitRes = await post('wait', { on: 'reply', until: String(Date.now() + 3_600_000), note: 'Support to reply' })
	expect(waitRes.body).toMatchObject({ ok: true, settle: true, settleNote: expect.stringContaining('t3_thread_organize') })
	const askRes = await post('ask', { kind: 'question', question: 'Send reply?', recommend: 'Send' })
	expect(askRes.body).toMatchObject({ settle: true, settleNote: expect.stringContaining('t3_thread_organize') })

	const db = openDatabase(h.home)
	try {
		const mkT3 = (settled: boolean, running = false, status = 'completed') => ({
			ok: true, fetchedAt: Date.now(), error: null, environments: [],
			threads: [{
				environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'thread-new-1',
				title: 'Resolve NINJ-1', repo: 'acme/api', branch: 'fix', link: 'https://app.t3.codes/threads/env/thread-new-1',
				status, running, settled, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0,
				blockedOnThreadWait: false, pullRequests: [], updatedAt: Date.now()
			}]
		})
		const goodLinear = {
			ok: true, connected: true, fetchedAt: Date.now(), error: null, notificationsError: null,
			viewerId: 'v1', viewer: 'Me', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }],
			issues: [{ id: 'item-1', identifier: 'NINJ-1', teamKey: 'NINJ', title: 'Test case 1', url: issue(1).url,
				stateName: 'In Progress', stateType: 'started' as const, priority: null, project: null, labels: [],
				assigneeName: 'Me', assignedToMe: true, updatedAt: Date.now(), completedAt: null, linkedPrUrls: [], blockedBy: [] }],
			notifications: []
		}
		// Unsettled idle thread waiting on a decision -> listed in settleable.
		const idle = shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, false, 'completed') as any }, () => '', Date.now())
		expect(idle.rows[0]).toMatchObject({ canSettle: true, threadSettled: false })
		// Running, failed/stalled, or already settled -> not settleable.
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, true, 'running') as any }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, false, 'failed') as any }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(true, false, 'completed') as any }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
	} finally { db.close() }

	const closeRes = await post('close', { outcome: 'dropped', summary: 'Done' })
	expect(closeRes.body).toMatchObject({ ok: true, settle: true, settleNote: expect.stringContaining('t3_thread_organize') })
})

test('the coordinator can recover a verified pickup after dispatch fails without reclaiming or starting twice', async () => {
	const todo = { ...issue(6), assignedToMe: false, stateName: 'Todo', stateType: 'unstarted' as const }
	lin.issues.push(todo)
	await sync()
	expect((await start(6)).error).toContain('ineligible')
	expect(h.calls().filter((c) => c.args[1] === 'start')).toHaveLength(0)
	// The coordinator uses the connected tracker. Factory itself only verifies the readback.
	Object.assign(todo, issue(6))
	h.replies({ start: { code: 1, out: 'T3 Code is not running' } })
	expect((await start(6)).error).toBeTruthy()
	h.restart()
	const lookup = await h.tool('ninja_shift', { ticket: 'NINJ-6', sync: false })
	expect(lookup.item).toMatchObject({ group: 'watch', linear: 'In Progress', next: expect.stringContaining('Assigned, no worker') })
	h.replies({})
	const recovered = await start(6)
	expect(recovered.issue).toBeTruthy()
	expect((await start(6)).duplicateOf.id).toBe(recovered.issue)
	const starts = h.calls().filter((c) => c.args[1] === 'start')
	expect(starts).toHaveLength(2)
	expect(starts[1]!.stdin).toContain('Never reclaim')
	expect(lin.mutations()).toEqual([])
})

test('child and linked replies reach the owner once, invalidate the old question and leave independent waits intact', async () => {
	await start(1)
	lin.issues[0]!.children = [issue(2).url]
	lin.issues[1]!.assignedToMe = false
	lin.issues[2]!.assignedToMe = false
	await post('situation', { ...facts, related: 'NINJ-3', held: 'Profile changes', decision: 'Share the diagnosis?' })
	await post('wait', { on: 'review', note: 'Reviewer needed' })
	const question = await post('ask', { kind: 'question', question: 'Share the diagnosis?', recommend: 'Wait' })
	await control('checked', (await shift()).token)
	const createdAt = new Date(Date.now() + 2000).toISOString()
	const answer = { id: 'correction', createdAt, body: 'Private corrected symptom', externalName: 'Support', bot: true }
	lin.issues[1]!.comments = [answer]
	await h.server.checkSources()
	const sends = () => h.calls().filter((c) => c.args[1] === 'send')
	expect(sends()).toHaveLength(1)
	expect(sends()[0]!.stdin).toContain('NINJ-2')
	expect(sends()[0]!.stdin).not.toContain(answer.body)
	expect((await post('answer', { decision: question.body.decision, text: 'Send' })).status).toBe(409)
	expect((await shift('monitor')).rows).toMatchObject([{ key: 'NINJ-1', stale: true, decide: false, held: 'Profile changes' }])
	expect((await post('status', {})).body.ticket.waits).toMatchObject([{ kind: 'review' }])
	await control('checked', (await shift()).token)
	h.restart()
	lin.issues[0]!.comments = [answer]
	await h.server.checkSources()
	h.replies({ show: { out: JSON.stringify({ thread: { status: 'completed' } }) } })
	await h.server.checkQuiet()
	expect(sends()).toHaveLength(1)
	expect((await shift('monitor')).rows).toEqual([])
	lin.issues[2]!.comments = [{ ...answer, id: 'clarification', createdAt: new Date(Date.now() + 500).toISOString() }]
	await h.server.checkSources()
	expect(sends()).toHaveLength(2)
	expect(sends()[1]!.stdin).toContain('NINJ-3')
	await post('situation', { revision: 1, finding: 'Retry outstanding', next: 'Confirm retry', decision: null })
	await post('wait', { on: 'reply', until: String(Date.now() + 60_000), note: 'Confirm retry' })
	lin.issues[1]!.comments.push({ ...answer, id: 'ack', body: 'Thanks' }, { ...answer, id: 'partial', body: 'Asked a colleague' })
	await h.server.checkSources()
	expect(sends()).toHaveLength(3)
	const { ticket } = (await post('status', {})).body
	expect(ticket.waits.map((w: { kind: string }) => w.kind).sort()).toEqual(['reply', 'review'])
	expect(ticket.facts).toMatchObject({ actor: 'Support', next: 'Confirm retry', held: 'Profile changes' })
	lin.issues[0]!.assignedToMe = false
	lin.issues[1]!.comments.push({ ...answer, id: 'after-handover' })
	await h.server.checkSources()
	expect(sends()).toHaveLength(3)
})

test('an outstanding service cutoff stays visible after Linear resolves and disappears when cleared', async () => {
	await start(1)
	await post('situation', { ...facts, cutoff: new Date(Date.now() - 1000).toISOString() })
	await post('close', { outcome: 'resolved', summary: facts.finding })
	lin.issues[0]!.stateName = 'Resolved'
	lin.issues[0]!.stateType = 'completed'
	lin.issues[0]!.completedAt = new Date().toISOString()
	await sync()
	await control('seen', (await shift()).token)
	expect((await shift('brief')).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ closed: true, group: 'watch', deadlineStatus: 'due' })
	expect((await shift('handover')).draft).toContain('| NINJ-1 |')
	await post('situation', { revision: 1, cutoff: null })
	expect((await shift('handover')).draft).not.toContain('| NINJ-1 |')
})

test('review preview separates conflicts and CI, then omits requested or completed reviews', async () => {
	await start(1)
	const url = 'https://github.com/acme/api/pull/7'
	await post('update', { pr: url })
	await post('wait', { on: 'review' })
	const preview = () => h.tool('ninja_shift', { ticket: 'NINJ-1', reviewer: 'Peer', sync: false })
	const snapshot = async (view: Record<string, unknown>, reviews: ReturnType<typeof review>[] = []) => {
		expect((await post('pr/snapshot', { raw: rawPr({ view, reviews }) })).status).toBe(200)
		return preview()
	}
	const conflict = await snapshot({ mergeable: 'CONFLICTING' })
	expect(conflict.item.changes[0]).toMatchObject({ checks: 'passing', conflict: true, humanReview: 'Missing human approval' })
	expect(conflict.reviewRequests).toEqual([])
	expect((await snapshot({ isDraft: true })).reviewRequests).toEqual([])
	await post('pr/snapshot', { raw: rawPr({ required: [{ name: 'tests', bucket: 'fail' }] }) })
	const failing = await preview()
	expect(failing.item.changes[0]).toMatchObject({ checks: 'failing', conflict: false })
	expect(failing.reviewRequests).toEqual([])
	const ready = await snapshot({})
	expect(ready.reviewRequests).toEqual([{ url, ticket: 'NINJ-1', reviewer: 'Peer', head: ready.item.changes[0].head }])
	expect(ready.item.changes[0].reviewSince).toBeGreaterThan(0)
	const cockpit = (await h.call('GET', '/api/ninja')).body
	expect(cockpit.rows.find((r: any) => r.key === 'NINJ-1').changes).toEqual(ready.item.changes)
	expect((await snapshot({ reviewRequests: [{ login: 'peer' }] })).reviewRequests).toEqual([])
	expect((await preview()).reviewRequests).toEqual([])
	expect((await snapshot({}, [review(member('peer'), 'COMMENTED', 1)])).reviewRequests).toEqual([])
	const approved = await snapshot({}, [review(member('peer'), 'APPROVED', 1)])
	expect(approved.reviewRequests).toEqual([])
	expect(approved.item.changes[0]).toMatchObject({ humanReview: 'Approved', reviewSince: null })
	expect(h.gh.calls()).toEqual([])
})

test('a shift preview skips incomplete review histories and only proposes the remaining stack layers after a partial request', async () => {
	await start(1)
	const db = openDatabase(h.home)
	try {
		const now = Date.now()
		const preview = (requested: number[]) => {
			const openPrs = Array.from({ length: 12 }, (_, i) => parseOpenPrNode({
				number: i + 1, title: 'NINJ-1 fix', url: 'https://github.com/acme/api/pull/' + (i + 1),
				headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE',
				reviewRequests: { nodes: requested.includes(i + 1) ? [{ requestedReviewer: { login: 'Peer' } }] : [] },
				reviews: { nodes: [], pageInfo: { hasPreviousPage: i === 0 } }
			}, 'me', ['NINJ']))
			const shift = shiftView(db, {
				linear: { ok: true, connected: true, fetchedAt: now - 60_000, error: null, notificationsError: null,
					viewerId: 'v1', viewer: 'me', teams: [], issues: [], notifications: [] },
				github: { ok: true, fetchedAt: now, error: null, login: 'me', rateRemaining: 1000, reviewsTruncated: false,
					openPrs, mergedPrs: [], reviewHits: [], mentions: [], reviewsGiven: [] }, t3: null
			}, () => '', now)
			return shiftSlice(shift, 'all', undefined, 'peer').reviewRequests!.map((r) => r.url)
		}
		expect(preview([])).toHaveLength(11)
		expect(preview([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])).toEqual(['https://github.com/acme/api/pull/12'])
		expect(preview([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])).toEqual([])
	} finally { db.close() }
})

test('replies invalidate earlier proposals and questions even within one millisecond', async () => {
	await start(1)
	const clock = Date.now
	const now = clock()
	const createdAt = new Date(now + 1000).toISOString()
	const row = async () => (await shift('brief')).rows.find((r: any) => r.key === 'NINJ-1')
	try {
		Date.now = () => now
		await post('situation', { ...facts, decision: 'Share the diagnosis?' })
		lin.issues[0]!.comments = [{ id: 'help', createdAt, body: 'Which IDs?' }]
		await h.server.checkSources()
		expect(await row()).toMatchObject({ stale: true, decide: false })
		await post('situation', { revision: 1, decision: 'Share the IDs?' })
		expect(await row()).toMatchObject({ stale: false, decide: true })
		const question = await post('ask', { kind: 'question', question: 'Share the IDs?', recommend: 'Wait' })
		expect(question.status).toBe(200)
		expect(await row()).toMatchObject({ stale: false, decide: true })
		lin.issues[0]!.comments.push({ id: 'more', createdAt, body: 'Already resolved' })
		await h.server.checkSources()
		expect((await post('answer', { decision: question.body.decision, text: 'Send' })).status).toBe(409)
	} finally {
		Date.now = clock
	}
})

test('a failed reply wake retries once without repeating the change or dropping a held action', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the diagnosis?', held: 'Profile changes' })
	h.replies({ send: { code: 1, out: 'T3 Code is not running' } })
	lin.issues[0]!.comments = [{ id: 'help', createdAt: new Date(Date.now() + 1000).toISOString(), body: 'Which IDs?' }]
	await h.server.checkSources()
	expect(await reactCase()).toBeUndefined()
	h.replies({ show: { out: JSON.stringify({ thread: { status: 'completed' } }) } })
	await h.server.checkQuiet()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
	expect((await shift('brief')).rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ stale: true, decide: false, held: 'Profile changes' })
	await control('checked', (await shift()).token)
	h.replies({})
	h.restart()
	await h.server.checkSources()
	await h.server.checkSources()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(2)
	expect((await shift('monitor')).rows).toEqual([])
})

const focus = async () => (await h.tool('ninja_shift', { ticket: 'NINJ-1', sync: false })).item
const question = async (label: string) => (await post('ask', { kind: 'question', question: label, recommend: 'Ask first' })).body.decision
const reconcile = (data: Record<string, unknown>) => h.tool('ninja_reconcile', { ticket: 'NINJ-1', ...data })

test('a verified coordinator send retires the old draft, preserves unrelated work and never dispatches an answer', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Open a separate fix?', held: 'Hold production writes' })
	const fix = await question('Open a separate fix?')
	await post('situation', { revision: 1, decision: 'Send the longer draft?', recommendation: 'Send' })
	const send = await question('Send the longer draft?')
	await post('wait', { on: 'review' })
	const digest = messageDigest('Can you check the IDs?')
	const action = {
		kind: 'message', token: (await focus()).actionToken, source: 'slack:1', mirror: 'linear:2', approval: 'user:3',
		digest, readback: digest, summary: 'Asked for a private check', retire: [send], actor: 'Support',
		next: 'Confirm the IDs', replyUntil: new Date(Date.now() + 900000).toISOString()
	}
	expect((await reconcile({ ...action, readback: messageDigest('Different wording') })).error).toContain('differs')
	expect((await reconcile(action))).toMatchObject({ duplicate: false, retired: [send] })
	h.restart()
	const cli = Bun.spawn(['bun', import.meta.dir + '/../../.claude/skills/factory/app/cli.ts', 'ninja', 'reconcile', '-'], {
		env: { ...process.env, FACTORY_HOME: h.home, FACTORY_PORT: String(h.port), T3CODE_THREAD_ID: '' },
		stdin: new Blob([JSON.stringify({ ...action, ticket: 'NINJ-1', digest: undefined, readback: undefined,
			approvedText: 'Can you check the IDs?', postedText: 'Can you  check the IDs?' })]), stdout: 'pipe'
	})
	expect(await cli.exited).toBe(0)
	expect(await new Response(cli.stdout).json()).toMatchObject({ duplicate: true })
	expect((await reconcile({ ...action, retire: [fix] })).error).toContain('Conflicting')
	const row = await focus()
	expect(row.questions).toEqual([expect.objectContaining({ id: fix, stale: false })])
	expect(row.facts).toMatchObject({ actor: 'Support', next: action.next, held: 'Hold production writes' })
	expect(row).toMatchObject({ decide: true, next: 'Open a separate fix?' })
	expect(row.waits.map((w: any) => w.kind).sort()).toEqual(['reply', 'review'])
	expect(row.readbacks).toEqual([expect.objectContaining({ digest, result: 'present', mirror: 'linear:2', approval: 'user:3' })])
	expect(row.discrepancy).toBe(false)
	const status = (await post('status', {})).body
	expect(status.ticket.reports).toHaveLength(1)
	expect(JSON.stringify(status)).not.toContain('Can you check the IDs?')
	expect((await post('answer', { decision: send, text: 'Send' })).status).toBe(409)
	await post('situation', { revision: status.ticket.revision, finding: 'New evidence' })
	expect((await post('answer', { decision: fix, text: 'Open' })).status).toBe(409)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(0)
	expect(lin.mutations()).toEqual([])
})

test('verified deployment removes obsolete Cockpit prompts together and only completes the selected wait', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Deploy both functions?' })
	const deploy = await question('Deploy both functions?')
	const oldDraft = await question('Announce the pending deployment?')
	const action = {
		kind: 'deploy', source: 'print:v28', token: (await focus()).actionToken, retire: [deploy, oldDraft],
		summary: 'Both functions active', actor: 'Support', next: 'Check the next PDF', completedWait: 'deploy',
		replyUntil: new Date(Date.now() + 900000).toISOString()
	}
	await post('wait', { on: 'deploy' })
	expect((await reconcile(action)).error).toContain('changed')
	action.token = (await focus()).actionToken
	expect((await reconcile({ ...action, replyUntil: 'yesterday' })).error).toContain('time')
	expect((await focus()).questions).toHaveLength(2)
	expect((await focus()).waits[0].kind).toBe('deploy')
	expect(await reconcile(action)).toMatchObject({ retired: [deploy, oldDraft] })
	const cockpit = await h.tool('cockpit_overview', { sync: false })
	expect(cockpit.buckets.react.some((r: any) => r.key === 'linear:NINJ-1')).toBe(false)
	expect(cockpit.buckets.waiting.find((r: any) => r.key === 'linear:NINJ-1')).toMatchObject({ nextStep: expect.stringContaining(action.next) })
	expect((await focus()).questions).toEqual([])
	expect((await focus()).waits.map((w: any) => w.kind)).toEqual(['reply'])
})

test('closure requires a verified terminal state and cannot retire a block or a different case’s question', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Send reminder?' })
	const reminder = await question('Send reminder?')
	const block = (await post('ask', { kind: 'blocked', question: 'Can you provide access?', recommend: 'Wait' })).body.decision
	await start(2)
	const other = (await post('ask', { kind: 'question', question: 'Send reminder?', recommend: 'Wait' }, 'thread-new-2')).body.decision
	const action = {
		kind: 'closure', source: 'linear:resolved', summary: 'Recovery confirmed', actor: 'Ninja', next: 'Review pending access',
		token: (await focus()).actionToken, retire: [reminder]
	}
	expect((await reconcile(action)).error).toContain('terminal')
	lin.issues[0]!.stateName = 'Resolved'
	lin.issues[0]!.stateType = 'completed'
	await sync()
	action.token = (await focus()).actionToken
	expect((await reconcile({ ...action, retire: [reminder, other] })).error).toContain('another issue')
	expect((await reconcile({ ...action, retire: [block] })).error).toContain('blocking')
	expect(await reconcile(action)).toMatchObject({ retired: [reminder] })
	expect((await focus()).questions.map((q: any) => q.id)).toEqual([block])
	expect((await focus()).closed).toBe(false)
	expect(lin.mutations()).toEqual([])
})

test('a connected Linear ticket can park on reply without --until and still wake on a real reply', async () => {
	await start(1)
	const waited = await post('wait', { on: 'reply', note: 'Support to confirm customer retry' })
	expect(waited.status).toBe(200)
	expect(waited.body.waiting).toMatchObject({ on: 'reply', until: null, note: 'Support to confirm customer retry' })
	const row = await focus()
	expect(row).toMatchObject({ active: false, due: false, checkAt: null, group: 'waiting' })
	await h.server.checkQuiet(Date.now() + 86_400_000)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(0)
	lin.issues[0]!.comments = [{ id: 'reply-1', createdAt: new Date(Date.now() + 1_000).toISOString(), body: 'Customer confirmed it works now' }]
	await h.server.checkSources()
	expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(1)
	expect(h.calls().filter((c) => c.args[1] === 'send')[0]!.stdin).toContain('NINJ-1')
})

test('Ninja links direct T3 threads (ignoring 3+ ticket coordinators), moves Resolved cases to done without ownerMismatch, and keeps calm impact out of Watch', async () => {
	await start(1)
	await post('situation', { ...facts, impact: 'One customer invoice rounded by 1 øre; no live outage.' })
	const db = openDatabase(h.home)
	try {
		const now = Date.now()
		const linear = {
			ok: true, connected: true, fetchedAt: now, error: null, notificationsError: null,
			viewerId: 'v1', viewer: 'Me', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }],
			issues: [
				{ id: 'item-1', identifier: 'NINJ-1', teamKey: 'NINJ', title: 'Resolved ticket with open case', url: issue(1).url,
					stateName: 'Resolved', stateType: 'completed' as const, priority: null, project: null, labels: [],
					assigneeName: 'Someone Else', assignedToMe: false, updatedAt: now, completedAt: now, linkedPrUrls: [], blockedBy: [] },
				{ id: 'item-2', identifier: 'NINJ-2', teamKey: 'NINJ', title: 'Direct T3 thread ticket', url: issue(2).url,
					stateName: 'In Progress', stateType: 'started' as const, priority: 'Medium', project: null, labels: [],
					assigneeName: 'Me', assignedToMe: true, updatedAt: now, completedAt: null, linkedPrUrls: [], blockedBy: [] }
			],
			notifications: []
		}
		const t3 = {
			ok: true, fetchedAt: now, error: null,
			environments: [{ id: 'local', label: 'Local', local: true, reachable: true, error: null }],
			threads: [
				{ environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'th-direct-2', title: '485',
					repo: 'acme/api', branch: null, link: 'https://app.t3.codes/threads/local/th-direct-2', status: 'running', running: true,
					settled: false, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
					pullRequests: [], linearUrls: [issue(2).url], updatedAt: now },
				{ environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'th-coord', title: 'Coordinator NINJ-1 NINJ-2 NINJ-3',
					repo: 'acme/api', branch: null, link: 'https://app.t3.codes/threads/local/th-coord', status: 'idle', running: false,
					settled: false, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
					pullRequests: [], updatedAt: now }
			]
		}
		const view = shiftView(db, { linear, github: null, t3 }, (id) => `http://127.0.0.1:4440/#/issue/${id}`, now)
		const row1 = view.rows.find((r) => r.key === 'NINJ-1')!
		expect(row1).toMatchObject({ group: 'done', done: true, ownerMismatch: false, caseOpen: true, factoryIssueId: 'thread-new-1' })
		const row2 = view.rows.find((r) => r.key === 'NINJ-2')!
		expect(row2).toMatchObject({ ownerMismatch: false, running: true, group: 'working', next: 'Investigation in progress' })
		expect(row2.threads.map((t) => t.threadId)).toEqual(['th-direct-2'])
		expect(row2.thread).toBe('https://app.t3.codes/threads/local/th-direct-2')
	} finally {
		db.close()
	}
})
