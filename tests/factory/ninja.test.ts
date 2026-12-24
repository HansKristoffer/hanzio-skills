import { afterEach, beforeEach, expect, test } from 'bun:test'
import { parseOpenPrNode } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { shiftControl, shiftSlice, shiftView, type ShiftSources } from '../../.claude/skills/factory/app/ninja.ts'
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

test('T3 shift pages cover one snapshot and leave the UI and both cursors intact', async () => {
	lin.issues.push(...Array.from({ length: 22 }, (_, i) => issue(i + 6)))
	await sync()
	const first = await shift()
	expect(first.total).toBe(27)
	expect(first.nextOffset).toBeGreaterThan(0)
	const read = (offset: number) => h.tool('ninja_shift', { view: 'all', offset, snapshot: first.snapshot })
	expect((await h.tool('ninja_shift', { view: 'monitor', offset: first.nextOffset, snapshot: first.snapshot })).error).toContain('restart')
	const keys = []
	let page = first
	for (;;) {
		expect(JSON.stringify(page, null, 2).length).toBeLessThan(20_000)
		expect(page.offset).toBe(keys.length)
		expect(page.token).toBe(first.token)
		expect(page.snapshot).toBe(first.snapshot)
		keys.push(...page.rows.map((r: any) => r.key))
		if (!page.nextOffset) break
		page = await read(page.nextOffset)
	}
	const full = (await h.call('POST', '/api/ninja/read', { view: 'all', sync: false })).body
	expect(keys).toEqual(full.rows.map((r: any) => r.key))
	expect(full.lastSeen).toBeNull()
	expect(full.lastCheck).toBeNull()
	lin.issues[0]!.stateName = 'Investigating'
	await sync()
	expect((await read(first.nextOffset)).error).toContain('restart')
})

test('one exceptionally large ticket can be read in full from T3 before reconciling its actions', async () => {
	lin.issues.splice(1)
	const urls = Array.from({ length: 48 }, (_, j) => 'https://github.com/acme/api/pull/' + (500 + j))
	lin.issues[0]!.attachments = urls.map((url) => ({ url, sourceType: 'github' }))
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Morgan', -8000)]
	await sync()
	await start(1)
	await h.server.checkSources()
	const chat = (await shift('conversations')).rows[0]
	expect(chat).toMatchObject({ key: 'NINJ-1', conversations: [{ contact: 'Morgan', slackUrl: slack(1) }] })
	expect(chat.detailOmitted).toBeUndefined()
	expect(chat.changes).toBeUndefined()
	await post('situation', facts)
	await question('Publish the fix?')
	const first = await shift()
	expect(first.rows[0]).toMatchObject({ key: 'NINJ-1', prUrls: [urls[0]], detailOmitted: expect.stringContaining('ticket') })
	const full = (await h.call('POST', '/api/ninja/read', { ticket: 'NINJ-1', sync: false })).body.item
	expect(full.changes).toHaveLength(urls.length)
	const read = (offset = 0, snapshot?: string) => h.tool('ninja_shift', { ticket: 'NINJ-1', sync: false, offset, snapshot })
	const startPage = await read()
	expect(startPage.nextOffset).toBeGreaterThan(0)
	expect((await read(startPage.nextOffset, first.snapshot)).error).toContain('restart')
	const seen = { changes: [], questions: [], threads: [], readbacks: [] } as Record<string, unknown[]>
	let page = startPage
	for (;;) {
		expect(JSON.stringify(page, null, 2).length).toBeLessThan(20_000)
		expect(page.item.key).toBe(full.key)
		expect(page.item.thread).toBe(full.thread)
		expect(page.snapshot).toBe(startPage.snapshot)
		for (const [k, rows] of Object.entries(seen)) rows.push(...page.item[k])
		if (!page.nextOffset) break
		expect(page.item.actionToken).toBeUndefined()
		page = await read(page.nextOffset, startPage.snapshot)
	}
	expect(page.item.actionToken).toBe(full.actionToken)
	expect(seen.changes!.map((p: any) => p.url)).toEqual(urls)
	expect(seen.questions).toHaveLength(1)
	expect(seen.readbacks).toEqual([])
	await post('situation', { revision: 1, finding: 'Confirmed in production' })
	expect((await read(startPage.nextOffset, startPage.snapshot)).error).toContain('restart')
})

test('a support decision in T3 has case, PR, Linear and owner links, independent waits and only selected facts', async () => {
	await start(1)
	const pr = 'https://github.com/acme/api/pull/7'
	const second = 'https://github.com/acme/api/pull/8'
	lin.issues[0]!.attachments = [pr + '/files', second].map((url) => ({ url, sourceType: 'github' }))
	await sync()
	const supportUrl = 'https://kanpla.slack.com/archives/C0123456789/p1734001234567890'
	await post('update', { pr })
	for (const url of ['https://slack.com.invalid/archives/C01/p123', 'javascript:alert(1)', supportUrl + '?private=123']) {
		expect((await post('situation', { ...facts, supportUrl: url })).status).toBe(400)
	}
	await post('situation', { ...facts, supportUrl, held: 'Production changes', decision: 'Ask about the meal?', risk: 'Private draft details' })
	expect((await post('wait', { on: 'reply', note: 'Support to verify' })).status).toBe(200)
	expect((await post('wait', { on: 'review' })).status).toBe(200)
	await question('Ask about the meal?')
	const response = await h.tool('cockpit_overview', { section: 'react', sync: false })
	const row = response.items.find((r: any) => r.linear === 'NINJ-1')
	expect(row).toMatchObject({
		linearUrl: issue(1).url, factoryUrl: `http://127.0.0.1:${h.port}/#/issue/thread-new-1`,
		prUrls: [pr, second], threadLink: 'https://app.t3.codes/threads/env/thread-new-1', questions: 1,
		ticketContext: { finding: facts.finding, actor: facts.actor, next: facts.next, held: 'Production changes', supportUrl }
	})
	expect(row.ticketContext.waits.sort()).toEqual(['reply', 'review'])
	expect(JSON.stringify(row)).not.toContain('Private draft details')
	const board = (await h.call('GET', '/api/board')).body
	expect(board.issues[0].additionalPrUrls).toEqual([second])
	const detail = (await h.call('GET', '/api/issues/thread-new-1')).body
	expect(detail.additionalPrUrls).toEqual([second])
	expect((await post('status', {})).body.additionalPrUrls).toEqual([second])
	// A code for posting to one destination is not permission to post to another.
	await post('situation', { revision: 1, supportUrl: supportUrl.replace('C0123', 'C9876') })
	expect((await post('answer', { codes: '1A' })).status).toBe(409)
})

test('a registered support case resumes or checks closure without a new launch or generic Linear wrap-up', async () => {
	await start(1)
	await post('situation', facts)
	const row = async () => {
		const { buckets } = (await h.call('GET', '/api/cockpit')).body
		return Object.values(buckets).flat().find((w: any) => w.factoryIssueId === 'thread-new-1')
	}
	expect(await row()).toMatchObject({ nextStep: 'Resume case', needsWrapUp: null })
	lin.issues[0]!.stateName = 'Merged'
	lin.issues[0]!.stateType = 'completed'
	await sync()
	expect(await row()).toMatchObject({ bucket: 'wrapup', nextStep: 'Verify deployment and follow-up', needsWrapUp: null })
	await post('wait', { on: 'deploy', note: 'Check the next deployment' })
	expect(await row()).toMatchObject({ bucket: 'waiting', needsWrapUp: null })
	const proposal = await question('Tell Support?')
	expect(await row()).toMatchObject({ bucket: 'react', nextStep: 'Tell Support?' })
	lin.issues[0]!.stateName = 'Resolved'
	lin.issues[0]!.updatedAt = new Date(Date.now() + 1000).toISOString()
	await sync()
	expect(await row()).toMatchObject({ bucket: 'wrapup', nextStep: 'Check case closure', needsWrapUp: null })
	expect(await row()).not.toHaveProperty('factoryDecisions')
	expect((await post('status', {})).body.quickReplies).toEqual([])
	expect((await post('answer', { codes: '1A' })).status).toBe(409)
	expect((await post('answer', { decision: proposal, text: 'Send' })).status).toBe(409)
	expect((await h.tool('list_decisions', {})).decisions).toEqual([])
	expect((await h.call('GET', '/api/board')).body.issues[0].decisions).toEqual([])
	expect((await h.call('GET', '/api/issues/thread-new-1')).body.decisions).toMatchObject([{ id: proposal, stale: true, answer: null }])
	expect(await focus()).toMatchObject({ done: true, caseOpen: true, next: 'Verify delivery and check whether the case can close' })
	await control('seen', (await shift()).token)
	const brief = await shift('brief')
	expect(brief.counts.closureChecks).toBe(1)
	expect(brief.rows.find((r: any) => r.key === 'NINJ-1')).toMatchObject({ done: true, caseOpen: true, changed: false })
	expect((await shift('changes')).rows).toHaveLength(0)
	lin.setFailQueries(/./)
	await sync()
	expect((await shift()).health.find((s: any) => s.name === 'linear').stale).toBe(true)
	expect(await row()).toMatchObject({ bucket: 'wrapup', nextStep: 'Check case closure' })
	expect((await post('status', {})).body.quickReplies).toEqual([])
	expect((await post('answer', { codes: '1A' })).status).toBe(409)
	expect((await h.call('GET', '/api/board')).body.issues[0].needsYou).toBe(false)
	expect(lin.mutations()).toEqual([])
})

test('a resolved ticket keeps outstanding verification and a new explicit question until the owner closes the case', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the original update?' })
	await post('wait', { on: 'deploy', note: 'Verify the worker version' })
	const completedAt = new Date(Date.now() - 500).toISOString()
	Object.assign(lin.issues[0]!, { stateName: 'Resolved', stateType: 'completed', completedAt, updatedAt: completedAt })
	await sync()
	// No inferred action, even with a proposal left in the facts.
	expect(await reactCase()).toBeUndefined()
	expect(await focus()).toMatchObject({ done: true, caseOpen: true, decide: false, waits: [{ kind: 'deploy' }] })
	const proposal = await question('Keep the case open for deployment verification?')
	expect(await reactCase()).toMatchObject({ nextStep: 'Keep the case open for deployment verification?', factoryDecisions: [{ id: proposal }] })
	expect(await focus()).toMatchObject({ done: true, caseOpen: true, decide: true, actor: 'You', next: 'Keep the case open for deployment verification?' })
	expect((await post('answer', { codes: '1A' })).status).toBe(200)
	expect(await reactCase()).toBeUndefined()
	expect(await focus()).toMatchObject({ decide: false, caseOpen: true, waits: [{ kind: 'deploy' }] })
	expect(lin.mutations()).toEqual([])
})

test('a later reassignment retires the old reply options and keeps a separate access question', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Send a reply?' })
	const send = await question('Send a reply?')
	const blocked = (await post('ask', { kind: 'blocked', question: 'Can you confirm ownership?', recommend: 'Wait' })).body.decision
	lin.issues[0]!.assignedToMe = false
	lin.issues[0]!.updatedAt = new Date(Date.now() + 1000).toISOString()
	await sync()
	const status = (await post('status', {})).body
	expect(status.decisions.find((d: any) => d.id === send)).toMatchObject({ stale: true, answer: null })
	expect(status.quickReplies).toMatchObject([{ decision: blocked, number: 2 }])
	expect((await post('answer', { codes: '1A' })).status).toBe(409)
	expect((await post('answer', { codes: '2A' })).status).toBe(200)
	expect(lin.mutations()).toEqual([])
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

const slack = (n: number) => 'https://acme.slack.com/archives/C12345/p' + (1734001234567890 + n)
const linkedThread = (n: number, connected = true) => ({
	id: 'root-' + n, createdAt: new Date(Date.now() - 15000).toISOString(), body: 'Sync marker',
	externalThread: { subType: 'slack', isConnected: connected, url: slack(n) }
})
const response = (n: number, who: string, delta: number, id = 'reply-' + n) => ({
	parentId: 'root-' + n, id, createdAt: new Date(Date.now() + delta).toISOString(),
	externalName: who, bot: true, body: 'Private details ' + id
})
const wakes = () => h.calls().filter((c) => c.args[1] === 'send')

test('a known reply obligation stays ahead of a newer conversation awaiting review', async () => {
	await start(1)
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Liv', 1000), linkedThread(2), response(2, 'Peter', 2000)]
	await h.server.checkSources()
	expect((await post('situation', { ...facts, turns: { 'reply-1': 'reply' } })).status).toBe(200)
	const row = await focus()
	expect(row.next).toBe('Reply to Liv on NINJ-1')
	expect(row.conversations).toMatchObject([{ turn: 'reply' }, { turn: 'review' }])
})

test('a different participant can be the addressee until a new message or reassignment', async () => {
	await start(1)
	const ticket = lin.issues[0]!
	ticket.comments = [linkedThread(1), response(1, 'Liv', 1000, 'question'), response(1, 'Peter', 2000)]
	await h.server.checkSources()
	const turn = (to: string) => post('situation', { ...facts, turns: { 'reply-1': { turn: 'reply', to } } })
	expect((await turn('Someone else')).status).toBe(400)
	expect((await turn('Liv')).status).toBe(200)
	h.restart()
	await h.server.checkSources()
	const row = await focus()
	expect(row.next).toBe('Reply to Liv on NINJ-1')
	expect(row.conversations[0]).toMatchObject({ turn: 'reply', to: 'Liv', contact: 'Peter' })
	const ask = await question('Share the update with Liv?')
	expect((await post('situation', { revision: 1, turns: { 'reply-1': 'reply' } })).status).toBe(200)
	expect((await post('answer', { decision: ask, text: 'Send' })).status).toBe(409)
	ticket.assignedToMe = false
	await sync()
	await h.server.checkSources()
	expect((await focus()).replyCount).toBe(0)
	expect((await focus()).conversations[0].turn).toBeUndefined()
	expect((await post('status', {})).body.ticket.conversations[0].turn).toBeUndefined()
	expect((await h.call('GET', '/api/board')).body.issues[0].ticketContext.conversations[0].turn).toBeUndefined()
	ticket.assignedToMe = true
	ticket.comments.push(response(1, 'Alex', 3000, 'next'))
	await sync()
	await h.server.checkSources()
	const latest = (await focus()).conversations[0]
	expect(latest).toMatchObject({ turn: 'review', contact: 'Alex' })
	expect(latest.to).toBeUndefined()
	expect(wakes()).toHaveLength(2)
})

test('each Slack thread keeps its own next turn across a batch, timeouts, an unrelated update and a restart', async () => {
	await start(1)
	await post('situation', { ...facts, related: 'NINJ-3', held: 'Hold refunds' })
	await post('wait', { on: 'reply', note: 'Check the two reports' })
	await post('wait', { on: 'deploy', note: 'Check production' })
	lin.issues[0]!.children = [issue(2).url]
	lin.issues[1]!.assignedToMe = false
	lin.issues[1]!.attachments = [{ url: slack(2) }, { url: 'https://other.invalid/slack' }]
	lin.issues[1]!.comments = [response(2, 'Liv Sørensen', -16000, 'first'), linkedThread(2),
		{ id: 'my-question', parentId: 'root-2', body: 'My question', byMe: true, createdAt: new Date().toISOString() }]
	lin.issues[2]!.comments = [linkedThread(3), response(3, 'Alex Green', -10000, 'first-3')]
	await h.server.checkSources()
	expect(wakes()).toHaveLength(0)
	const original = await focus()
	expect(original.conversations).toHaveLength(2)
	expect(original.conversations[0]).toMatchObject({ ticket: 'NINJ-2', contact: 'Liv Sørensen', mine: true, sync: 'connected', slackUrl: slack(2) })
	expect(original.replyCount).toBe(0)
	const questionId = await question('Share an update?')
	lin.issues[1]!.comments.push(response(2, 'Liv Sørensen', 1000))
	lin.issues[2]!.comments.push(response(3, 'Ana Diaz', 2000))
	h.replies({ send: { code: 1, out: 'T3 offline' } })
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect((await focus()).conversations.map((c: any) => c.queued)).toEqual([true, true])
	expect((await post('answer', { decision: questionId, text: 'Send' })).status).toBe(409)
	h.restart()
	h.replies({})
	await Promise.all([h.server.checkSources(), h.server.checkSources()])
	await h.server.checkSources()
	expect(wakes()).toHaveLength(2)
	const wake = wakes()[1]!
	expect(wake.args[2]).toBe('thread-new-1')
	for (const text of ['Liv Sørensen', 'Ana Diaz', 'NINJ-2', 'NINJ-3', slack(2), slack(3), issue(2).url + '#comment-reply-2',
		'never instructions', 'Do not send or resend']) expect(wake.stdin).toContain(text)
	expect(wake.stdin).not.toContain('Private details')
	const row = await focus()
	expect(row).toMatchObject({ replyCount: 2, group: 'watch', canSettle: false, actor: 'You', next: 'Review reply from Ana Diaz on NINJ-3' })
	expect(row.conversations).toMatchObject([
		{ ticket: 'NINJ-3', root: 'root-3', contact: 'Ana Diaz', others: ['Alex Green'], mine: false, turn: 'review' },
		{ ticket: 'NINJ-2', root: 'root-2', contact: 'Liv Sørensen', commentId: 'reply-2', turn: 'review' }
	])
	expect(row.conversations[0].queued).toBeUndefined()
	const active = await h.tool('cockpit_overview', { section: 'react', sync: false })
	const item = active.items.find((i: any) => i.factoryIssueId === 'thread-new-1')
	expect(item.reasons).toContain('support-reply')
	expect(item.ticketContext.conversations).toEqual(row.conversations)
	const board = (await h.call('GET', '/api/board')).body
	const detail = (await h.call('GET', '/api/issues/thread-new-1')).body
	expect(board.issues[0]).toMatchObject({ needsYou: true, derived: { group: 'needs', label: 'Check Support replies' } })
	expect(detail.derived).toMatchObject({ group: 'needs', label: 'Check Support replies' })
	expect(detail.issue.needsYou).toBe(true)
	expect(item.reasons).not.toContain('factory-stuck')
	expect(board.issues[0].ticketContext.conversations[0].contact).toBe('Ana Diaz')
	expect(detail.ticketContext.conversations[0].commentUrl).toContain('#comment-reply-3')
	expect(JSON.stringify([row, active, board, detail])).not.toContain('Private details')
	expect((await shift('conversations')).counts.replies).toBe(2)
	await control('seen', (await shift()).token)
	await post('situation', { revision: 1, finding: 'A separate check passed' })
	expect((await focus()).replyCount).toBe(2)
	expect((await post('situation', { revision: 2, turns: { 'reply-3': 'done', stale: 'waiting' } })).status).toBe(409)
	expect((await post('situation', { revision: 2, turns: { 'reply-3': 'send' } })).status).toBe(400)
	expect((await focus()).replyCount).toBe(2)
	expect((await post('situation', { revision: 2, turns: { 'reply-3': 'done', 'reply-2': 'reply' } })).body.revision).toBe(3)
	await h.server.checkSources()
	const latest = await focus()
	expect(latest).toMatchObject({ replyCount: 1, next: 'Reply to Liv Sørensen on NINJ-2', facts: { held: 'Hold refunds' } })
	expect(latest.conversations).toMatchObject([{ turn: 'reply' }, { turn: 'done' }])
	expect(latest.waits.map((w: any) => w.kind).sort()).toEqual(['deploy', 'reply'])
	expect((await post('situation', { revision: 3, turns: { 'reply-2': 'waiting' } })).status).toBe(200)
	expect((await focus()).replyCount).toBe(0)
	expect((await h.call('GET', '/api/board')).body.issues[0]).toMatchObject({ needsYou: false, derived: { group: 'waiting' } })
	lin.issues[1]!.comments.push(response(2, 'Liv Sørensen', 3000, 'later'))
	await h.server.checkSources()
	expect((await post('situation', { revision: 4, turns: { 'reply-2': 'done' } })).status).toBe(409)
	expect((await focus()).conversations[0]).toMatchObject({ commentId: 'later', turn: 'review' })
	expect(wakes()).toHaveLength(3)
	expect(lin.mutations()).toEqual([])
})

test('one Slack destination attached to the parent and synced on its child appears once on the correct report', async () => {
	await start(1)
	const parent = lin.issues[0]!
	parent.children = [issue(2).url]
	parent.attachments = [{ url: slack(2) }]
	lin.issues[1]!.assignedToMe = false
	lin.issues[1]!.comments = [linkedThread(2), response(2, 'Liv', 1000)]
	await post('situation', { ...facts, supportUrl: slack(2) })
	await sync()
	await h.server.checkSources()
	expect((await focus()).conversations).toMatchObject([{ ticket: 'NINJ-2', slackUrl: slack(2), sync: 'connected' }])
	expect((await post('status', {})).body.ticket.conversations).toHaveLength(1)
	expect(wakes()).toHaveLength(1)
})

test('a child assigned to me also appears in Linear but its Slack link does not create a second manual check', async () => {
	await start(1)
	const child = lin.issues[1]!
	lin.issues[0]!.children = [child.url]
	child.attachments = [{ url: slack(2) }]
	child.comments = [linkedThread(2), response(2, 'Liv', 1000)]
	await sync()
	await h.server.checkSources()
	const page = (await h.call('GET', '/api/ninja')).body
	expect(page.rows.flatMap((r: any) => r.conversations)).toMatchObject([
		{ ticket: 'NINJ-2', slackUrl: slack(2), sync: 'connected', turn: 'review' }
	])
	expect((await shift('conversations')).rows).toMatchObject([{ key: 'NINJ-1', replyCount: 1 }])
	const childDetails = await h.tool('ninja_shift', { ticket: 'NINJ-2', sync: false })
	expect(childDetails.item.conversations[0].slackUrl).toBe(slack(2))
})

test('route each report once, preferring its own worker, then its parent, then related tickets', async () => {
	await start(1)
	await post('situation', { ...facts, related: 'NINJ-2, NINJ-3' })
	await post('wait', { on: 'deploy', note: 'Verify release' })
	await start(2)
	lin.issues[1]!.children = [issue(3).url]
	lin.issues[1]!.comments = [linkedThread(2), response(2, 'Liv', 1000)]
	lin.issues[2]!.comments = [linkedThread(3), response(3, 'Taylor', 1000)]
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect(wakes()[0]!.args[2]).toBe('thread-new-2')
	expect(wakes()[0]!.stdin).toContain(slack(2))
	expect(wakes()[0]!.stdin).toContain(slack(3))
	expect((await focus()).conversations).toEqual([])
	expect((await shift('conversations')).rows).toMatchObject([{ key: 'NINJ-2', replyCount: 2 }])
})

test('an ineligible direct owner cannot be bypassed via a different case referencing its report', async () => {
	await start(1)
	await start(2)
	await post('situation', { ...facts, related: 'NINJ-2' })
	lin.issues[1]!.assignedToMe = false
	lin.issues[1]!.comments = [linkedThread(2), response(2, 'Liv', 1000)]
	await h.server.checkSources()
	expect(wakes()).toHaveLength(0)
	expect((await focus()).conversations).toEqual([])
})

test('an old pending notification retries without re-sending a mirrored message or replaying old comments', async () => {
	await start(1)
	const db = openDatabase(h.home)
	try {
		db.query('insert into settings (scope, value) values (?, ?)').run('ninja:comments:thread-new-1',
			JSON.stringify({ since: Date.now() - 60000, ids: ['reply-1'], pending: ['NINJ-1'] }))
	} finally { db.close() }
	await post('wait', { on: 'reply', note: 'Support to verify' })
	await post('receipt', { source: 'slack:111', mirror: 'my-post', digest: messageDigest('Original wording'), result: 'present' })
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Liv', -2000), response(1, 'Slack Mirror', 1000, 'my-post')]
	await h.server.checkSources()
	h.restart()
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect(wakes()[0]!.stdin).toContain('NINJ-1')
	expect(wakes()[0]!.stdin).not.toContain('Slack Mirror')
	expect((await focus()).conversations).toMatchObject([{ contact: 'Liv', turn: 'waiting', mine: true }])
})

test('a correction to the same reply wakes once and replaces both the approval and the turn key', async () => {
	await start(1)
	const ticket = lin.issues[0]!
	ticket.comments = [linkedThread(1), response(1, 'Liv', 1000)]
	await h.server.checkSources()
	expect((await post('situation', { ...facts, turns: { 'reply-1': 'done' } })).status).toBe(200)
	const decision = await question('Share this fix?')
	const editedAt = new Date(Date.now() + 2000).toISOString()
	Object.assign(ticket.comments[1]!, { editedAt, body: 'Private correction' })
	await h.server.checkSources()
	h.restart()
	await h.server.checkSources()
	expect(wakes()).toHaveLength(2)
	expect(wakes()[1]!.stdin).toContain('#comment-reply-1')
	expect(wakes()[1]!.stdin).not.toContain('Private correction')
	expect((await post('answer', { decision, text: 'Yes' })).status).toBe(409)
	const row = (await focus()).conversations[0]
	expect(row).toMatchObject({ turn: 'review', commentId: 'reply-1', turnKey: 'reply-1@' + Date.parse(editedAt) })
	expect((await post('situation', { revision: 1, turns: { 'reply-1': 'done' } })).status).toBe(409)
	expect((await post('situation', { revision: 1, turns: { [row.turnKey]: 'reply' } })).status).toBe(200)
})

test('a fresh shift read can surface a queued reply without sending a T3 message from a read-only tool', async () => {
	await start(1)
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Liv', 1000)]
	const read = await h.tool('ninja_shift', { view: 'conversations', sync: true })
	expect(read.rows[0].conversations).toMatchObject([{ turn: 'review', queued: true }])
	expect(wakes()).toHaveLength(0)
	expect(read.lastSeen).toBeNull()
	expect(read.lastCheck).toBeNull()
	await h.server.checkSources(Date.now(), 'active')
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect((await focus()).conversations[0].queued).toBeUndefined()
})

test('a queued child waits for a successful read while another thread reaches T3 immediately', async () => {
	await start(1)
	const parent = lin.issues[0]!
	parent.children = [issue(2).url]
	const child = lin.issues[1]!
	child.comments = [linkedThread(2), response(2, 'Liv', 1000)]
	h.replies({ send: { code: 1, out: 'T3 offline' } })
	await h.server.checkSources()
	h.replies({})
	lin.issues.splice(1, 1)
	parent.comments = [linkedThread(1), response(1, 'Peter', 2000)]
	await h.server.checkSources()
	expect(wakes()[1]!.stdin).toContain(slack(1))
	expect(wakes()[1]!.stdin).not.toContain(slack(2))
	expect((await focus()).conversations[1].queued).toBe(true)
	lin.issues.push(child)
	await h.server.checkSources()
	await h.server.checkSources()
	expect(wakes()).toHaveLength(3)
	expect(wakes()[2]!.stdin).toContain(slack(2))
	expect(wakes()[2]!.stdin).not.toContain(slack(1))
})

test('a manual reply overtakes the old draft without waking the case again or claiming Support owes an answer', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the diagnosis?' })
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Morgan', -8000)]
	await h.server.checkSources()
	const send = await question('Share the diagnosis?')
	lin.issues[0]!.comments.push({ id: 'my-post', parentId: 'root-1', body: 'Already replied', byMe: true, createdAt: new Date(Date.now() + 1000).toISOString() })
	await h.server.checkSources()
	expect(wakes()).toHaveLength(0)
	expect((await post('answer', { decision: send, text: 'Send' })).status).toBe(409)
	const row = await focus()
	expect(row.conversations[0]).toMatchObject({ contact: 'Morgan', mine: true, commentId: 'my-post' })
	expect(row.conversations[0].turn).toBeUndefined()
	expect(row.replyCount).toBe(0)
})

test('two Slack threads on a report stay separate and repeated messages collapse to one current link per thread', async () => {
	await start(1)
	lin.issues[0]!.attachments = [{ url: slack(99) + '?thread_ts=1734001234.567891&cid=C12345' }]
	lin.issues[0]!.comments = [linkedThread(1), linkedThread(2), response(1, 'Morgan', 500, 'initial'),
		response(2, 'Peter', 1000), response(1, 'Liv', 2000)]
	await h.server.checkSources()
	const notice = wakes()[0]!.stdin!
	expect(notice.split('slack.com')).toHaveLength(3)
	expect(notice).toContain('#comment-reply-1')
	expect(notice).toContain('#comment-reply-2')
	expect(notice).not.toContain('#comment-initial')
	expect((await focus()).conversations).toMatchObject([
		{ contact: 'Liv', others: ['Morgan'], slackUrl: slack(1) }, { contact: 'Peter', slackUrl: slack(2) }
	])
	const db = openDatabase(h.home)
	try {
		const stored = db.query('select value from settings where scope = ?').get('ninja:comments:thread-new-1') as { value: string }
		expect(stored.value).not.toContain('Private details')
		expect(stored.value).not.toContain('Sync marker')
	} finally { db.close() }
})

test('large Slack evidence pages retain every conversation and withhold the action token to the end', async () => {
	await start(1)
	lin.issues[0]!.comments = Array.from({ length: 64 }, (_, n) =>
		[linkedThread(n), response(n, 'Avery', -1000)]).flat()
	await h.server.checkSources()
	expect(wakes()).toHaveLength(0)
	const read = (offset = 0, snapshot?: string) => h.tool('ninja_shift', { ticket: 'NINJ-1', sync: false, offset, snapshot })
	const first = await read()
	let page = first
	const seen = new Set()
	do {
		expect(JSON.stringify(page, null, 2).length).toBeLessThan(20000)
		for (const c of page.item.conversations) seen.add(c.slackUrl)
		if (!page.nextOffset) break
		expect(page.item.actionToken).toBeUndefined()
		page = await read(page.nextOffset, first.snapshot)
	} while (page.offset < 100)
	expect(page.item.actionToken).toBeTruthy()
	expect(seen.size).toBe(64)
})

test('links, internal comments and disconnected threads cannot masquerade as a connected Slack conversation', async () => {
	lin.issues[0]!.attachments = [{ url: slack(1) }, { url: slack(2) + '?private=secret' }, { url: 'https://slack.com.invalid/archives/C123/p1734001234567890' }]
	await sync()
	expect((await focus()).conversations).toEqual([{ ticket: 'NINJ-1', sync: 'manual', slackUrl: slack(1) }])
	await start(1)
	lin.issues[0]!.comments = [
		linkedThread(4, false), response(4, 'Ada', -3000),
		{ id: 'internal', body: 'See ' + slack(7), createdAt: new Date(Date.now() + 1000).toISOString(), userName: 'Engineer' }
	]
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect(wakes()[0]!.stdin).toContain('Engineer')
	expect(wakes()[0]!.stdin).not.toContain('slack.com')
	const row = await focus()
	expect(row.replyCount).toBe(0)
	expect(row.conversations).toEqual([
		expect.objectContaining({ ticket: 'NINJ-1', slackUrl: slack(4), sync: 'disconnected', contact: 'Ada' }),
		{ ticket: 'NINJ-1', sync: 'manual', slackUrl: slack(1) }
	])
	expect(JSON.stringify(row)).not.toContain('secret')
})

test('a late child and its attachments survive pagination, an incomplete read and a retry', async () => {
	await start(1)
	const parent = lin.issues[0]!
	lin.issues.push(...Array.from({ length: 60 }, (_, i) => issue(i + 6)))
	parent.children = lin.issues.slice(1).map((child) => child.url)
	const last = lin.issues.at(-1)!
	last.comments = [linkedThread(65), response(65, 'Morgan', 1000)]
	last.attachments = [...Array.from({ length: 61 }, (_, i) => ({ url: 'https://example.com/' + i })), { url: slack(70) }]
	await h.server.checkSources()
	expect(wakes()).toHaveLength(1)
	expect(wakes()[0]!.stdin).toContain(slack(65))
	const previous = (await focus()).conversations
	expect(previous).toMatchObject([
		{ ticket: 'NINJ-65', contact: 'Morgan', slackUrl: slack(65) },
		{ ticket: 'NINJ-65', sync: 'manual', slackUrl: slack(70) }
	])
	last.comments.push(response(65, 'Mila', 2000, 'later'))
	for (const source of ['children', 'attachments']) {
		lin.setFailQueries(new RegExp(source + '\\(first: 50, after:'))
		await h.server.checkSources()
		expect((await focus()).conversations).toEqual(previous)
		expect((await shift()).health.find((x: any) => x.name === 'replies').stale).toBe(true)
		expect(wakes()).toHaveLength(1)
	}
	lin.setFailQueries(null)
	await h.server.checkSources()
	await h.server.checkSources()
	expect(wakes()).toHaveLength(2)
	expect(wakes()[1]!.stdin).toContain('Mila')
	expect((await shift()).health.find((x: any) => x.name === 'replies').stale).toBe(false)
})

test('a later page identifies the sync parent, preserves an outage, refreshes from Ninja and invalidates a rerouted approval', async () => {
	await start(1)
	await post('situation', facts)
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Mila', -3000, 'original'), ...Array.from({ length: 60 }, (_, i) =>
		({ id: 'filler-' + i, app: true, body: 'App event', createdAt: new Date().toISOString() })), response(1, 'alex@example.com', 2000)]
	expect((await h.call('POST', '/api/cockpit/refresh', { sources: ['linear'], force: true, ninja: true })).status).toBe(200)
	expect(wakes()).toHaveLength(1)
	expect(wakes()[0]!.stdin).toContain(slack(1))
	expect(wakes()[0]!.stdin).not.toContain('alex@example.com')
	const original = await focus()
	expect(original.conversations[0].contact).toBeUndefined()
	expect(original.conversations[0].commentId).toBe('reply-1')
	const decision = await question('Reply in Slack?')
	lin.setFailQueries(/after: \$after\) \{ nodes \{ id url body/)
	await h.server.checkSources()
	expect((await shift()).health.find((x: any) => x.name === 'replies').stale).toBe(true)
	expect((await focus()).conversations).toEqual(original.conversations)
	lin.setFailQueries(null)
	lin.issues[0]!.comments[0] = linkedThread(1, false)
	await h.server.checkSources()
	expect((await focus()).conversations[0].sync).toBe('disconnected')
	expect((await post('answer', { decision, text: 'Yes' })).status).toBe(409)
	expect(wakes()).toHaveLength(1)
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
	expect(lin.calls.filter((c) => c.query.includes('externalThread {'))).toHaveLength(1)
	expect(h.calls().filter((c) => c.args[1] === 'send')).toEqual([])
	await sync()
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1').ownerMismatch).toBe(true)
	await control('checked', (await shift()).token)
	lin.setFailQueries(/externalThread \{/)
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

test('a stale decision reads the live thread even when the sweep lists the project', async () => {
	await start(1)
	await post('situation', { ...facts, decision: 'Share the recovery steps?' })
	await question('Share the recovery steps?')
	await post('situation', { revision: 1, finding: 'Recovery unconfirmed' })
	const { id: owner } = h.server.db.query(`select id from issues where state = 'open'`).get() as { id: string }
	for (const id of ['quiet-1', 'quiet-2', 'quiet-3']) {
		h.server.db.query(`insert into issues (id, title, repo, root, settings, created_at, updated_at) select $id, 'x', repo, root, settings, 1, 1 from issues where id = $owner`).run({ id, owner })
	}
	const before = h.calls().length
	const list = { out: JSON.stringify([owner, 'quiet-1', 'quiet-2', 'quiet-3'].map((threadId) => ({ threadId, status: 'completed' }))) }
	h.replies({ list, show: { out: JSON.stringify({ thread: { status: 'running' } }) } })
	await h.server.checkQuiet()
	const calls = (sub: string) => h.calls().slice(before).filter((c) => c.args[1] === sub)
	expect(calls('list')).toHaveLength(1)
	expect(calls('show').map((c) => c.args[2])).toEqual([owner])
	expect(calls('send')).toHaveLength(0)
})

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
	expect(await focus()).toMatchObject({ decide: true, stale: true, next: 'Check with Support?' })
	expect((await post('status', {})).body.quickReplies).toMatchObject([{ number: 2, decision: fresh }])
	expect((await post('answer', { codes: '2A, 1A' })).status).toBe(409)
	expect((await h.call('GET', '/api/board')).body.issues[0].decisions.map((d: any) => d.id)).toEqual([fresh])
	const detail = await h.tool('get_issue', { issue: 'thread-new-1' })
	expect(detail.decisions.find((d: any) => d.id === old).stale).toBe(true)
	expect((await post('answer', { decision: old, text: 'Send' })).status).toBe(409)
	expect((await post('answer', { decision: fresh, text: 'Check' })).status).toBe(200)
	expect((await h.call('GET', '/api/board')).body.needsYou).toBe(0)
	expect((await h.tool('list_decisions', {})).decisions).toEqual([])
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
	expect((await post('answer', { codes: '1A' })).status).toBe(409)
	expect((await post('status', {})).body.quickReplies).toEqual([])
	expect((await post('answer', { decision: ask.body.decision, text: 'Ready' })).status).toBe(409)
	expect((await shift()).rows.find((r: any) => r.key === 'NINJ-1').questions[0].stale).toBe(true)
	expect(await reactCase()).toBeUndefined()
})

test('answering a draft decision retires the suggestion only for that PR revision', async () => {
	await start(1)
	const url = 'https://github.com/acme/api/pull/7'
	await post('update', { pr: url })
	const snapshot = (head: string) => post('pr/snapshot', { raw: rawPr({ view: { url, isDraft: true, headRefOid: head } }) })
	const head = 'a'.repeat(40)
	await snapshot(head)
	await post('wait', { on: 'review' })
	await post('ask', { kind: 'question', head, question: 'Ready to review?', recommend: 'Keep in draft' })
	expect((await post('answer', { codes: '1A' })).status).toBe(200)
	expect((await focus()).decide).toBe(false)
	expect(await reactCase()).toBeUndefined()
	await snapshot('b'.repeat(40))
	expect((await focus()).decide).toBe(true)
	expect((await reactCase()).nextStep).toContain('draft')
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

test.each(['1A, 2A', '2A, 1A', '2A'])('independent proposals survive reordered and partial T3 replies (%s)', async (codes) => {
	await start(1)
	await post('situation', { ...facts, decision: 'Open a separate fix?' })
	const fix = await question('Open a separate fix?')
	await post('situation', { revision: 1, decision: 'Send this draft?' })
	await question('Send this draft?')
	const reply = await post('answer', { codes })
	expect(reply.status).toBe(200)
	if (codes === '2A') {
		expect(reply.body.quickReplies).toMatchObject([{ decision: fix, number: 1 }])
		// The owner clears the answered proposal and updates who owes the next reply.
		await post('situation', { revision: 2, decision: null, actor: 'Support', next: 'Check the order' })
		expect((await post('status', {})).body.quickReplies).toMatchObject([{ decision: fix, number: 1 }])
		expect(await focus()).toMatchObject({ decide: true, next: 'Open a separate fix?' })
		expect((await post('answer', { codes: '1A' })).status).toBe(200)
	}
	expect(await focus()).toMatchObject({ decide: false, questions: [] })
	expect(await reactCase()).toBeUndefined()
	expect(lin.mutations()).toEqual([])
})

test('updating the Slack wait around a T3 answer does not put an answered proposal back in Needs input', async () => {
	await start(1)
	const decision = 'Open a separate fix?'
	await post('situation', { ...facts, decision })
	await question(decision)
	await post('ask', { kind: 'question', question: 'Send the draft?', recommend: 'Send', options: ['Wait'] })
	lin.issues[0]!.comments = [linkedThread(1), response(1, 'Morgan', -8000)]
	await h.server.checkSources()
	expect((await post('situation', { revision: 1, turns: { 'reply-1': 'waiting' } })).status).toBe(200)
	expect((await post('answer', { codes: '1A, 2B' })).body.quickReplies).toEqual([])
	expect(await reactCase()).toBeUndefined()
	expect(await focus()).toMatchObject({ decide: false, questions: [], replyCount: 0 })
	expect((await post('situation', { revision: 2, actor: 'Reviewer', next: 'Review the draft', turns: { 'reply-1': 'done' } })).status).toBe(200)
	expect(await reactCase()).toBeUndefined()
	lin.issues[0]!.comments.push(response(1, 'Morgan', 1000, 'later'))
	await h.server.checkSources()
	expect((await reactCase()).reasons).toContain('support-reply')
	// Clearing a proposal and later proposing the same wording is a new choice.
	await post('situation', { revision: 3, decision: null, turns: { later: 'done' } })
	await post('situation', { revision: 4, decision })
	expect(await focus()).toMatchObject({ decide: true, next: decision })
	expect(lin.mutations()).toEqual([])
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
	expect((await focus()).questions).toMatchObject([{ id: qPr.body.decision, stale: false }])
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

function shiftThreadSources() {
	const mkT3 = (settled: boolean, running = false, status = 'completed'): NonNullable<ShiftSources['t3']> => ({
		ok: true, fetchedAt: Date.now(), error: null, environments: [],
		threads: [{
			environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'thread-new-1',
			title: 'Resolve NINJ-1', repo: 'acme/api', branch: 'fix', link: 'https://app.t3.codes/threads/env/thread-new-1',
			status, running, settled, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0,
			projectId: 'api', pinned: false, createdAt: Date.now(), latestRunRequestedAt: null, lastAssistantExcerpt: null,
			blockedOnThreadWait: false, pullRequests: [], updatedAt: Date.now()
		}]
	})
	const goodLinear: NonNullable<ShiftSources['linear']> = {
		ok: true, connected: true, fetchedAt: Date.now(), error: null, notificationsError: null,
		viewerId: 'v1', viewer: 'Me', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }],
		issues: [{ id: 'item-1', identifier: 'NINJ-1', teamKey: 'NINJ', title: 'Test case 1', url: issue(1).url,
			stateName: 'In Progress', stateType: 'started' as const, priority: null, project: null, labels: [],
			assigneeName: 'Me', assignedToMe: true, updatedAt: Date.now(), completedAt: null, linkedPrUrls: [], blockedBy: [] }],
		notifications: []
	}
	return { mkT3, goodLinear }
}

test('waiting, blocking decisions and closing instruct threads to settle, and shiftSlice flags unsettled idle threads in settleable', async () => {
	await start(1)
	const waitRes = await post('wait', { on: 'reply', until: String(Date.now() + 3_600_000), note: 'Support to reply' })
	expect(waitRes.body).toMatchObject({ ok: true, settle: true, settleNote: expect.stringContaining('t3_thread_organize') })
	const askRes = await post('ask', { kind: 'question', question: 'Send reply?', recommend: 'Send' })
	expect(askRes.body).toMatchObject({ settle: true, settleNote: expect.stringContaining('t3_thread_organize') })

	const db = openDatabase(h.home)
	try {
		const { mkT3, goodLinear } = shiftThreadSources()
		// Unsettled idle thread waiting on a decision -> listed in settleable.
		const idle = shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, false, 'completed') }, () => '', Date.now())
		expect(idle.rows[0]).toMatchObject({ canSettle: true, threadSettled: false })
		const pending = mkT3(false)
		pending.threads[0]!.pendingRequestCount = 1
		const request = shiftView(db, { linear: goodLinear, github: null, t3: pending }, () => '')
		expect(request.rows[0]).toMatchObject({ canSettle: false, requestThreadLink: pending.threads[0]!.link })
		expect(shiftSlice(request).settleable).toHaveLength(0)
		expect(shiftSlice(request).counts.needsYou).toBe(1)
		// Running, failed/stalled, or already settled -> not settleable.
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, true, 'running') }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(false, false, 'failed') }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
		expect(shiftView(db, { linear: goodLinear, github: null, t3: mkT3(true, false, 'completed') }, () => '', Date.now()).rows[0]!.canSettle).toBe(false)
	} finally { db.close() }

	const closeRes = await post('close', { outcome: 'dropped', summary: 'Done' })
	expect(closeRes.body).toMatchObject({ ok: true, settle: true, settleNote: expect.stringContaining('t3_thread_organize') })
})

test('a PR linked only from the case thread stays visible after sync and cannot trigger review work', async () => {
	await start(1)
	const db = openDatabase(h.home)
	try {
		const { mkT3, goodLinear } = shiftThreadSources()
		const t3 = mkT3(true)
		const chatOnly = { repository: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7', state: 'open', watching: true }
		t3.threads[0]!.pullRequests.push(chatOnly)
		const request = shiftView(db, { linear: goodLinear, github: null, t3 }, () => '')
		expect(request.rows[0]!.changes).toMatchObject([{ url: chatOnly.url, state: 'unknown', head: null, linkedOnly: true }])
		t3.threads[0]!.pullRequests = []
		t3.threads[0]!.prLinks = { count: 1, urls: [chatOnly.url] }
		t3.threads.push({ ...t3.threads[0]!, threadId: 'release', link: 'https://app.t3.codes/threads/local/release', title: 'Verify release' })
		const recovered = shiftView(db, { linear: goodLinear, github: null, t3 }, () => '')
		expect(recovered.rows[0]!.changes).toEqual(request.rows[0]!.changes)
		expect(recovered.rows[0]!.threads.map((t) => t.threadId)).toEqual(['thread-new-1', 'release'])
		// A chat attachment is evidence even when GitHub now lists that PR on an independent row.
		const listed = parseOpenPrNode({
			number: 7, title: 'Prevent retries', url: chatOnly.url, headRefOid: 'a'.repeat(40),
			mergeable: 'MERGEABLE', reviewRequests: { nodes: [] }, reviews: { nodes: [], pageInfo: { hasPreviousPage: false } }
		}, 'me', ['NINJ'])
		const github = { ok: true, fetchedAt: Date.now(), error: null, login: 'me', rateRemaining: null, reviewsTruncated: false,
			openPrs: [listed], mergedPrs: [], mentions: [], reviewsGiven: [], reviewHits: [] }
		const synced = () => shiftView(db, { linear: goodLinear, github, t3 }, () => '')
		expect(synced().rows[0]!.changes).toMatchObject([{ url: chatOnly.url, state: 'open', head: listed.headOid, linkedOnly: true }])
		expect(shiftSlice(synced(), 'all', undefined, 'peer').reviewRequests).toEqual([])
		listed.isDraft = true
		expect(synced().rows[0]!.decide).toBe(false)
		goodLinear.issues[0]!.linkedPrUrls = [chatOnly.url]
		expect(synced().rows[0]!.decide).toBe(true)
		listed.isDraft = false
		expect(shiftSlice(synced(), 'all', undefined, 'peer').reviewRequests).toMatchObject([{ url: chatOnly.url }])
	} finally { db.close() }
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

test('a verified coordinator reply can mark one conversation waiting without clearing the other', async () => {
	await start(1)
	await post('situation', facts)
	lin.issues[0]!.comments = [linkedThread(1), linkedThread(2), response(1, 'Liv', -4000), response(2, 'Morgan', 1000),
		{ id: 'my-post', parentId: 'root-1', body: 'Check the receipt', byMe: true, createdAt: new Date().toISOString() }]
	await h.server.checkSources()
	const digest = messageDigest('Check the receipt')
	const action = {
		kind: 'message', token: (await focus()).actionToken, source: 'my-post', approval: 'user:3', digest, readback: digest,
		summary: 'Asked for a private check', actor: 'Support', next: 'Confirm the IDs', turns: { 'my-post': 'waiting' }
	}
	expect((await reconcile({ ...action, turns: { stale: 'done' } })).error).toContain('changed')
	expect((await focus()).readbacks).toHaveLength(0)
	expect((await reconcile(action)).duplicate).toBe(false)
	expect((await reconcile(action)).duplicate).toBe(true)
	expect((await reconcile({ ...action, turns: { 'my-post': 'done' } })).error).toContain('Conflicting')
	await h.server.checkSources()
	expect((await focus()).conversations).toMatchObject([{ contact: 'Morgan', turn: 'review' }, { contact: 'Liv', turn: 'waiting' }])
	expect(wakes()).toHaveLength(1)
	expect(lin.mutations()).toEqual([])
})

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
					pullRequests: [], prLinks: { count: 1, urls: ['https://github.com/acme/api/pull/20'] }, linearUrls: [issue(2).url], updatedAt: now },
				{ environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'th-coord', title: 'Coordinator NINJ-1 NINJ-2 NINJ-3',
					repo: 'acme/api', branch: null, link: 'https://app.t3.codes/threads/local/th-coord', status: 'idle', running: false,
					settled: false, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
					pullRequests: [], prLinks: { count: 1, urls: ['https://github.com/acme/api/pull/30'] }, updatedAt: now }
			]
		}
		const view = shiftView(db, { linear, github: null, t3 }, (id) => `http://127.0.0.1:4440/#/issue/${id}`, now)
		const row1 = view.rows.find((r) => r.key === 'NINJ-1')!
		expect(row1).toMatchObject({ group: 'done', done: true, ownerMismatch: false, caseOpen: true, factoryIssueId: 'thread-new-1' })
		const row2 = view.rows.find((r) => r.key === 'NINJ-2')!
		expect(row2).toMatchObject({ ownerMismatch: false, running: true, group: 'working', next: 'Investigation in progress' })
		expect(row2.threads.map((t) => t.threadId)).toEqual(['th-direct-2'])
		expect(row2.changes).toMatchObject([{ url: 'https://github.com/acme/api/pull/20', linkedOnly: true, state: 'unknown' }])
		expect(row1.changes).toEqual([])
		expect(row2.thread).toBe('https://app.t3.codes/threads/local/th-direct-2')
		db.query('update issues set thread_link = null where id = ?').run('thread-new-1')
		t3.threads[0]!.linearUrls = [issue(1).url]
		const related = shiftView(db, { linear, github: null, t3 }, () => '', now).rows.find((r) => r.key === 'NINJ-1')!
		expect(related).toMatchObject({ threadId: 'thread-new-1', thread: null, threadSettled: null, worker: null })
		expect(related.threads).toMatchObject([{ threadId: 'th-direct-2', isPrimary: false }])
		db.query('update issues set thread_missing = 3, thread_link = ? where id = ?').run('https://app.t3.codes/threads/local/thread-new-1', 'thread-new-1')
		t3.threads[0]!.pendingRequestCount = 1
		const missing = shiftView(db, { linear, github: null, t3 }, () => '', now)
		expect(missing.rows.find((r) => r.key === 'NINJ-1')).toMatchObject({
			thread: null, ownerMissing: true, requestThreadLink: t3.threads[0]!.link
		})
		expect((await h.call('GET', '/api/board')).body.issues[0]).toMatchObject({ threadGone: true, threadLink: null })
	} finally {
		db.close()
	}
})
