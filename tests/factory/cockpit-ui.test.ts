import { describe, expect, test } from 'bun:test'
import { type FakeElement, FakeEvent, type FakeNode, jsonResponse, loadPage } from './fixtures/page.ts'

type El = { tag: string; attrs: Record<string, string>; text: string; content: string; kids: El[] }

/** A rendered element as plain data: its own text nodes (`text`), all its text (`content`), its attributes, and its
 * child elements, with icons left out. */
function tree(node: FakeNode): El {
	const el = node as FakeElement
	return {
		tag: el.localName,
		attrs: Object.fromEntries(el.attrs),
		text: el.childNodes.filter((c) => !('attrs' in c)).map((c) => c.textContent).join(''),
		content: el.textContent,
		kids: el.children.filter((c) => !c.classList.contains('ic')).map(tree)
	}
}

function loadCockpitUi(opts: { hash?: string; embed?: boolean } = {}) {
	const page = loadPage({ search: opts.embed ? '?embed=1' : '' })
	page.window.location.hash = opts.hash ?? '#/'
	return { ctx: page.window, posted: page.posted, page }
}

describe('page.html Cockpit pure helpers and routing', () => {
	test('Ninja lists Slack conversations independently, finds a previous participant and opens the owning case', () => {
		const { ctx } = loadCockpitUi()
		const owner = 'https://app.t3.codes/threads/env/owner'
		const release = 'https://app.t3.codes/threads/env/verify'
		const first = {
			ticket: 'NINJ-40', root: 'thread-40', contact: 'Liv Jensen', others: ['Mila Thomsen'],
			slackUrl: 'https://acme.slack.com/archives/C12345/p1734001234567890', sync: 'connected',
			commentUrl: 'https://linear.app/kanpla/issue/NINJ-40#comment-answer', turn: 'waiting', mine: true, at: Date.now()
		}
		const second = { ...first, ticket: 'NINJ-41', root: 'thread-41', contact: 'Peter Green', others: [], turn: 'review', queued: true,
			slackUrl: 'https://acme.slack.com/archives/C12345/p1734001234567891', mine: false }
		const ticket = { key: 'NINJ-39', title: 'Order not visible', group: 'watch', replyCount: 1,
			factoryIssueId: 'owner', threadId: 'owner', caseOpen: true, factory: 'https://factory.example/owner',
			source: 'https://linear.app/kanpla/issue/NINJ-39', thread: owner,
			conversations: [second, first], threads: [{ link: release, title: 'Deployment' }], facts: { finding: 'Retry confirmed' } }
		const root = ctx.ninjaView({ capacity: { used: 0, limit: 3 }, health: [], rows: [ticket] }) as FakeElement
		const find = (name: string) => {
			const search = root.querySelector('input')!
			search.value = name
			search.dispatchEvent(new FakeEvent('input'))
		}
		const list = root.querySelector('.nj-list')!
		expect(list.querySelector('.nj-group')!.textContent).toBe('Support replies · 1')
		expect(list.querySelector('summary .nj-slack')!.textContent).toContain('New from Peter Green')
		find('mila')
		expect(list.querySelector('summary .nj-slack')!.getAttribute('href')).toBe(first.slackUrl)
		root.querySelector('[data-nj-tab="conversations"]')!.click()
		expect(list.querySelectorAll('.nj-group').map((e) => e.textContent)).toEqual(['New replies · 1', 'Waiting on Support · 1'])
		expect(list.textContent).toContain('T3 delivery pending')
		find('mila')
		expect(list.textContent).toContain('Waiting on Liv Jensen')
		expect(list.textContent).not.toContain('Peter Green')
		expect(list.querySelectorAll('a').map((e) => e.getAttribute('href'))).toEqual([
			'https://linear.app/kanpla/issue/NINJ-40#comment-thread-40', ticket.source, first.commentUrl, first.slackUrl, owner
		])
		const orphan = ctx.conversationLine({ ...second, sync: 'disconnected' }, { ...ticket, ownerMissing: true, thread: release })
		expect(orphan.textContent).toContain('Sync stopped')
		expect(orphan.textContent).toContain('Open case')
		expect(orphan.textContent).not.toContain('Case thread')
		const target = ctx.conversationLine({ ...first, turn: 'reply', to: 'Mila Thomsen' }, ticket)
		expect(target.textContent).toContain('Reply to Mila Thomsen')
		expect(target.textContent).toContain('Also with Liv Jensen')
		const inbound = ctx.conversationLine({ ...first, mine: false, turn: 'reply', to: 'Mila Thomsen' }, ticket)
		expect(inbound.textContent).toContain('Reply to Mila Thomsen')
		expect(inbound.textContent).toContain('Last from Liv Jensen')
		expect(inbound.textContent).not.toContain('Also with Liv Jensen')
		const item = { ticketContext: ticket, factoryPipeline: 'resolve', factoryIssueId: 'owner', factoryThreadLink: owner, reasons: ['support-reply'] }
		expect(ctx.matchesBoardSearch(item, 'liv')).toBe(true)
		expect(ctx.matchesCockpitSearch(item, 'mila')).toBe(true)
		expect(ctx.matchesCockpitSearch(item, 'ninj-41')).toBe(true)
		expect(ctx.needsReply(item)).toBe(true)
		expect(ctx.workIssueAction(item).getAttribute('href')).toBe(owner)
		expect(ctx.caseContext(ticket, { expanded: true }).querySelectorAll('.nj-conversation')).toHaveLength(2)
		const board = ctx.queueRow({ id: 'owner', title: 'Order not visible', pipeline: 'resolve', ticketContext: ticket, needsYou: true,
			threadLink: owner, derived: { group: 'needs', tone: 'warn', label: 'Check Support replies' } })
		expect(board.querySelector('.q-act .primary').getAttribute('href')).toBe(owner)
		expect(board.querySelector('.q-act .primary').textContent).toBe('Open in T3')
	})

	test('Ninja keeps an incident visible, finds held actions and links to the existing decision and thread', () => {
		const { ctx } = loadCockpitUi({ hash: '#/ninja' })
		const ticket = { title: 'Payment <img src=x>', actor: 'Support', next: 'Verify recovery', changed: true, sinceRead: ['Reply'],
			source: 'https://linear.app/kanpla/issue/NINJ-1', factory: 'https://factory.example/1',
			thread: '[Ticket](t3-thread://v2/environment/owner)', changes: [], waits: [], questions: [] }
		const root: FakeElement = ctx.ninjaView({
			capacity: { used: 0, limit: 3 }, health: [{ name: 'linear', stale: true }],
			rows: [
				{ ...ticket, key: 'NINJ-1', title: 'NINJ-1 · Payment <img src=x>', group: 'watch', incident: true, facts: { held: 'Hold escalation' } },
				{ ...ticket, key: 'NINJ-2', group: 'decide', decide: true, facts: {}, next: 'Publish draft?', questions: [{ question: 'Publish draft?' }],
					changes: [{ url: 'https://github.com/acme/api/pull/7', state: 'open', conflict: true, checks: 'passing',
						humanReview: 'Missing human approval', approvals: [], reviewSince: Date.now() - 3600000 }] }
			]
		})
		const list = root.querySelector('.nj-list')!
		expect(list.className).toContain('card')
		expect(root.querySelector('.nj-tabs')!.className).toContain('seg')
		expect(root.textContent).toContain('Linear unavailable')
		expect(root.querySelector('[data-nj-tab="open"]')!.getAttribute('aria-pressed')).toBe('true')
		expect(list.querySelectorAll('.nj-group').map((el) => el.textContent)).toEqual(['Urgent · 1', 'Your call · 1'])
		root.querySelector('[data-nj-tab="watch"]')!.click()
		expect(list.querySelector('.ck-title')!.textContent).toBe('Payment <img src=x>')
		expect(list.textContent).toContain('Verify recovery')
		expect(list.textContent).toContain('Hold escalation')
		expect(list.textContent).not.toContain('Publish draft?')
		expect(list.querySelector('img')).toBeNull()
		expect(list.querySelectorAll('summary a').map((a) => a.getAttribute('href'))).toEqual([
			ticket.source,
			'https://app.t3.codes/threads/environment/owner',
			ticket.factory
		])
		const yourCallBtn = root.querySelector('[data-nj-tab="decide"]')!
		yourCallBtn.click()
		// Filter buttons stay mounted so keyboard focus does not reset to the first tab.
		expect(root.querySelector('[data-nj-tab="decide"]')).toBe(yourCallBtn)
		expect(yourCallBtn.getAttribute('aria-pressed')).toBe('true')
		expect(list.textContent).toContain('Publish draft?')
		expect(list.querySelector('.nj-side a')!.textContent).toBe('Answer in T3')
		expect(list.querySelector('.nj-side a')!.getAttribute('href')).toBe('https://app.t3.codes/threads/environment/owner')
		expect(list.querySelector('.nj-pr-line')!.textContent).toContain('Merge conflict · CI passing · Missing human approval · Waiting')
		expect(list.textContent).not.toContain('Hold escalation')
		const search = root.querySelector('input')!
		search.value = 'escalation'
		search.dispatchEvent(new FakeEvent('input'))
		expect(list.textContent).toContain('NINJ-1')
		expect(list.textContent).not.toContain('NINJ-2')
		search.value = '#7'
		search.dispatchEvent(new FakeEvent('input'))
		expect(list.textContent).toContain('NINJ-2')
		expect(list.textContent).not.toContain('NINJ-1')
	})

	test('a matching PR or chat outside the usual link limit moves into the Ninja summary', () => {
		const { ctx } = loadCockpitUi()
		const owner = 'https://app.t3.codes/threads/env/owner'
		const ticket = {
			key: 'NINJ-14', title: 'Print retry', group: 'waiting', factoryIssueId: 'owner', threadId: 'owner', thread: owner,
			changes: [1, 2, 3, 4].map((n) => ({ url: 'https://github.com/acme/app/pull/' + n, state: 'merged', approvals: [] })),
			threads: ['Check backend', 'Release worker', 'Verify retry'].map((title, i) => ({ title, link: 'https://app.t3.codes/threads/env/' + i }))
		}
		const root = ctx.ninjaView({ capacity: { used: 0, limit: 3 }, health: [], rows: [ticket] }) as FakeElement
		const summary = () => root.querySelector('[data-ticket="NINJ-14"] summary')!
		expect(summary().textContent).toContain('+1 PR')
		expect(summary().textContent).toContain('+2 chats')
		for (const [q, url] of [['#4', ticket.changes[3]!.url], ['verify retry', ticket.threads[2]!.link]]) {
			const search = root.querySelector('input')!
			search.value = q!
			search.dispatchEvent(new FakeEvent('input'))
			expect(summary().querySelectorAll('a').map((a) => a.getAttribute('href'))).toContain(url)
			expect(summary().textContent).toContain('Case thread')
		}
	})

	test('long cases surface the matched PR or chat in each overview and keep all links in the panel', () => {
		const { ctx, page } = loadCockpitUi()
		const urls = [1, 2, 3, 4].map((n) => 'https://github.com/acme/app/pull/' + n)
		urls.push('https://github.com/acme/pos/pull/4')
		const chats = ['First diagnosis', 'Fix', 'Release worker'].map((title, i) => ({
			isLocal: true, running: false, threadId: 'th-' + i, title, link: 'https://app.t3.codes/threads/env/' + i
		}))
		const item = {
			key: 'linear:NINJ-14', title: 'Print retry', bucket: 'waiting', tone: 'idle', repo: 'acme/app', nextStep: 'Check the release',
			reasons: [], prs: [], additionalPrUrls: urls, threads: chats, relatedThreads: chats, unreadUpdates: [], updatedAt: Date.now(),
			factoryIssueId: 'c', factoryPipeline: 'resolve', factoryStage: 'resolve', factoryActionLabel: 'Open case', factoryThreadLink: 'https://app.t3.codes/threads/env/c',
			id: 'c', pipeline: 'resolve', derived: { group: 'waiting', tone: 'idle', label: 'Waiting' }
		}
		const draw = (q: string) => {
			for (const f of ['cockpitFilter', 'cockpitKanbanFilter', 'boardFilter']) page.run(f).query = q
			return [ctx.renderWorkItemRow(item), ctx.renderCompactWorkItemRow(item), ctx.renderKanbanWorkCard(item), ctx.queueRow(item)] as FakeElement[]
		}
		for (const row of draw('#4')) {
			expect(row.textContent).toContain('+2 PRs')
			expect(row.textContent).toContain('app#4')
			expect(row.textContent).toContain('pos#4')
			expect(row.querySelectorAll('a').map((a) => a.getAttribute('href'))).not.toContain(urls[2])
		}
		const rows = draw('release worker')
		for (const row of rows) expect(row.querySelectorAll('a').map((a) => a.getAttribute('href'))).toContain(chats[2]!.link)
		rows[0]!.querySelector('button.chip[aria-haspopup="dialog"]')!.click()
		const full = page.document.querySelector('dialog')!.querySelectorAll('a').map((a) => a.getAttribute('href'))
		for (const url of [...urls, ...chats.map((t) => t.link)]) expect(full).toContain(url)
		expect(ctx.matchesCockpitSearch(item, 'pos#4')).toBe(true)
		expect(ctx.matchesBoardSearch(item, 'pos#4')).toBe(true)
	})

	test('a contact search links the exact child report and Slack thread, keeping T3 and Enter on the case', () => {
		const { ctx, page } = loadCockpitUi()
		const owner = 'https://app.t3.codes/threads/env/owner'
		const conversations = ['Peter Green', 'Liv Jensen'].map((contact, i) => ({
			ticket: 'NINJ-' + (14 + i), contact, turn: 'reply', sync: 'connected', slackUrl: 'https://acme.slack.com/archives/C12345/p173400123456789' + i,
			commentUrl: 'https://linear.app/kanpla/issue/NINJ-' + (14 + i) + '#comment-reply-' + i
		}))
		const item = { key: 'linear:NINJ-14', title: 'Print retry', factoryPipeline: 'resolve', factoryIssueId: 'owner',
			linear: { identifier: 'NINJ-14', url: 'https://linear.app/kanpla/issue/NINJ-14' },
			factoryThreadLink: owner, ticketContext: { conversations }, reasons: ['support-reply'], prs: [],
			threads: [{ title: 'Liv Jensen · Verify release', link: 'https://app.t3.codes/threads/env/release', isLocal: true }] }
		page.run('cockpitState').data = { buckets: { react: [item] } }
		ctx.openCmdPalette('liv jensen')
		const row = page.document.querySelector('.cmd-row')!
		expect(row.textContent).toContain('Reply to Liv Jensen')
		expect(row.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual([conversations[1]!.commentUrl, conversations[1]!.slackUrl, owner])
		const opened: string[] = []
		ctx.openExternalUrl = (url: string) => opened.push(url)
		row.querySelector('button')!.click()
		expect(opened).toEqual([owner])
	})

	test('a palette shortcut opens the matched PR or related chat and the reply stays with the case', () => {
		const { ctx, page } = loadCockpitUi()
		const fix = 'https://github.com/acme/pos/pull/23'
		const release = 'https://app.t3.codes/threads/env/release'
		const owner = 'https://app.t3.codes/threads/env/owner'
		const item = {
			key: 'linear:NINJ-14', title: 'Print retry', factoryPipeline: 'resolve', factoryIssueId: 'owner', factoryThreadLink: owner,
			factoryDecisions: [{ kind: 'question', question: 'Deploy?' }], threads: [{ title: 'Verify release', link: release, isLocal: true }],
			prs: [{ number: 23, url: 'https://github.com/acme/api/pull/23' }], additionalPrUrls: [fix]
		}
		page.run('cockpitState').data = { buckets: { react: [item] } }
		ctx.openCmdPalette('pos#23')
		const row = () => page.document.querySelector('.cmd-row')!
		expect(row().querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual([fix, owner])
		ctx.openCmdPalette('verify release')
		expect(row().querySelector('.has-thread')!.getAttribute('href')).toBe(release)
		expect(row().querySelector('.has-thread')!.textContent).toBe('Related chat')
		const opened: string[] = []
		ctx.openExternalUrl = (url: string) => opened.push(url)
		row().querySelector('button')!.click()
		expect(opened).toEqual([owner])
	})

	test('Ninja distinguishes the case owner, release chat, stale questions and remaining closure work', () => {
		const { ctx } = loadCockpitUi()
		const owner = 'https://app.t3.codes/threads/env/owner'
		const release = 'https://app.t3.codes/threads/env/verify'
		const ticket = {
			key: 'NINJ-12', title: 'Order not visible', group: 'watch', decide: true, stale: true, actor: 'You', next: 'Send a reply?',
			source: 'https://linear.app/kanpla/issue/NINJ-12', factoryIssueId: 'owner', caseOpen: true,
			thread: owner, threadId: 'owner', threads: [{ link: release, title: 'Verify deployment', running: true }],
			questions: [{ question: 'Deploy?', stale: true }, { question: 'Send a reply?', stale: false }], waits: [{ kind: 'deploy' }],
			facts: { finding: '**Confirmed** in logs', held: 'Closing the case', actor: 'Support', next: 'Check the order' }
		}
		const root = ctx.ninjaView({ capacity: { used: 0, limit: 3 }, health: [], rows: [
			ticket, { ...ticket, key: 'NINJ-13', done: true, decide: false, group: 'done' },
			{ ...ticket, key: 'NINJ-14', done: true, group: 'done', caseOpen: false }
		] }) as FakeElement
		const summary = root.querySelector('[data-ticket="NINJ-12"] summary')!
		expect(summary.textContent).toContain('Confirmed in logs')
		expect(summary.textContent).not.toContain('**')
		expect(summary.textContent).toContain('Support · Check the order')
		expect(summary.textContent).toContain('Waiting on · deploy')
		expect(summary.textContent).toContain('On hold · Closing the case')
		expect(summary.querySelector('[data-dec-t3]')!.textContent).toBe('Answer in T3')
		expect(summary.querySelector('[data-dec-t3]')!.getAttribute('href')).toBe(owner)
		expect(summary.querySelector('.ck-live-chip')!.getAttribute('href')).toBe(release)
		const withRequest = ctx.ninjaRow({ ...ticket, requestThreadLink: release })
		expect(withRequest.querySelector('[data-dec-t3]').getAttribute('href')).toBe(owner)
		expect(withRequest.querySelector('summary a.chip.accent').getAttribute('href')).toBe(release)
		const native = ctx.ninjaRow({ ...ticket, decide: false, questions: [], requestThreadLink: release })
		expect(native.querySelector('.nj-side a').textContent).toBe('Open request')
		expect(native.querySelector('.nj-side a').getAttribute('href')).toBe(release)
		expect(native.querySelector('summary .ck-live-chip').getAttribute('href')).toBe(owner)
		expect(root.querySelector('[data-ticket="NINJ-13"] .nj-side a')!.textContent).toBe('Open case')
		expect(root.querySelector('[data-ticket="NINJ-14"]')).toBeNull()
		const closing = ctx.ninjaRow({ ...ticket, done: true, group: 'done' })
		expect(closing.querySelector('[data-dec-t3]')?.getAttribute('href')).toBe(owner)
		expect(closing.querySelector('summary a.chip.accent')?.getAttribute('href')).toBe('#/issue/owner')
		for (const patch of [{ thread: null }, { ownerMissing: true }, { ownerMismatch: true }, { discrepancy: true }, { questions: [ticket.questions[0]] }]) {
			expect(ctx.ninjaRow({ ...ticket, ...patch }).querySelector('[data-dec-t3]')).toBeNull()
		}
	})

	test('cockpitRoute maps hash routes cleanly to Cockpit lenses, Factory board, and Dashboard', () => {
		const { ctx } = loadCockpitUi()
		expect(ctx.cockpitRoute('')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/cockpit')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/kanban')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'kanban' })
		expect(ctx.cockpitRoute('#/reviews')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'reviews' })
		expect(ctx.cockpitRoute('#/standup')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'standup' })
		expect(ctx.cockpitRoute('#/following')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'following' })
		expect(ctx.cockpitRoute('#/board')).toEqual({ page: 'board', id: null, tab: 'overview', lens: 'factory' })
		expect(ctx.cockpitRoute('#/dashboard')).toEqual({ page: 'dashboard', id: null, tab: 'overview', lens: null })
		expect(ctx.cockpitRoute('#/dashboard/reviews')).toEqual({ page: 'dashboard', id: null, tab: 'reviews', lens: null })
		expect(ctx.cockpitRoute('#/dashboard/flow')).toEqual({ page: 'dashboard', id: null, tab: 'flow', lens: null })
		expect(ctx.cockpitRoute('#/dashboard/team')).toEqual({ page: 'dashboard', id: null, tab: 'team', lens: null })
		expect(ctx.cockpitRoute('#/issue/t1/checks')).toEqual({ page: 'issue', id: 't1', tab: 'checks', lens: null })
	})

	test('notifyHostState reports page board on Cockpit lenses and dashboard on #/dashboard', () => {
		const nowEnv = loadCockpitUi({ embed: true, hash: '#/reviews' })
		nowEnv.ctx.notifyHostState()
		expect(nowEnv.posted[0]).toMatchObject({ page: 'board', hash: '#/reviews' })

		const dashEnv = loadCockpitUi({ embed: true, hash: '#/dashboard' })
		dashEnv.ctx.notifyHostState()
		expect(dashEnv.posted[0]).toMatchObject({ page: 'dashboard', hash: '#/dashboard' })
	})

	test('stackPillState, cockpitRowLinks, cockpitReadinessBadge, and cockpitSourceBanners produce accurate UI models', () => {
		const { ctx } = loadCockpitUi()
		expect(ctx.stackPillState({ number: 101, state: 'approved', mergeReadiness: 'ready' })).toEqual({ cls: 'p-ok', tip: 'Open #101 on GitHub · ready to merge' })
		expect(ctx.stackPillState({ number: 102, state: 'review', mergeReadiness: 'partial-approval' })).toEqual({
			cls: 'p-review',
			tip: 'Open #102 on GitHub · partially approved, more reviews required'
		})
		expect(ctx.stackPillState({ number: 103, state: 'draft', mergeReadiness: 'blocked' })).toEqual({ cls: 'p-draft', tip: 'Open #103 on GitHub · draft' })

		expect(ctx.sumPrSizes([
			{ size: { additions: 40, deletions: 10, changedFiles: 3 } },
			{ size: null },
			{ size: { additions: 5, deletions: 1, changedFiles: 2 } }
		])).toEqual({ additions: 45, deletions: 11, changedFiles: 5 })
		expect(ctx.sumPrSizes([{ size: null }])).toBeNull()

		// A row with open PRs leaves its merged base to the "Stacked on" tag; a fully merged row still shows its PRs.
		expect(ctx.rowStackPrs({ prs: [{ number: 1, state: 'review' }, { number: 2, state: 'merged' }] }).map((p: any) => p.number)).toEqual([1])
		expect(ctx.rowStackPrs({ prs: [{ number: 2, state: 'merged' }] }).map((p: any) => p.number)).toEqual([2])

		const links = ctx.cockpitRowLinks({
			linear: { identifier: 'TEAM-42', url: 'https://linear.app/acme/issue/TEAM-42' },
			prs: [{ number: 101, url: 'https://github.com/acme/app/pull/101', state: 'approved', mergeReadiness: 'ready' }],
			threads: [
				{
					isLocal: false,
					environmentLabel: 'Laptop',
					title: 'Admin platform speed optimization and bundle trimming',
					link: 'https://app.t3.codes/threads/mac/t1',
					running: true,
					threadId: 't1'
				}
			],
			factoryIssueId: 'f1',
			factoryStage: 'review'
		})
		expect(links.map((l: any) => [l.kind, l.label])).toEqual([
			['linear', 'TEAM-42'],
			['pr', '#101'],
			['thread', 'Admin platform speed optimizati…'],
			['factory', 'Factory · review']
		])
		// The chip names the thread; its tooltip gives the full title and where it runs.
		expect(links[2].tip).toBe('Open in T3 Code: Admin platform speed optimization and bundle trimming · Laptop · running')

		expect(ctx.cockpitReadinessBadge({ mergeReadyPr: { number: 101, factoryMergeHeld: false, isInMergeQueue: false } })).toEqual({
			text: 'Ready to merge #101',
			tone: 'ok'
		})
		expect(ctx.cockpitReadinessBadge({ mergeReadyPr: { number: 101, factoryMergeHeld: true, isInMergeQueue: false } })).toEqual({
			text: 'Factory gate (#101)',
			tone: 'warn'
		})
		expect(ctx.cockpitReadinessBadge({ prs: [{ mergeReadiness: 'partial-approval' }] })).toEqual({
			text: '1+ approved · more reviews required',
			tone: ''
		})

		expect(ctx.cleanCockpitTitle('feat(admin): store approval status (ENG-2236)', 'ENG-2236')).toBe('feat(admin): store approval status')
		expect(ctx.cleanCockpitTitle('fix(api): guard id [eng-2381]', 'ENG-2381')).toBe('fix(api): guard id')
		expect(ctx.cleanCockpitTitle('feat(admin): relate to (ENG-9999)', 'ENG-2236')).toBe('feat(admin): relate to (ENG-9999)')
		expect(ctx.cleanCockpitTitle('(ENG-2236)', 'ENG-2236')).toBe('(ENG-2236)')
		expect(ctx.cleanCockpitTitle('Data export: choose date', null)).toBe('Data export: choose date')

		const banners = ctx.cockpitSourceBanners({
			github: { ok: false, fetchedAt: 1, error: 'rate limit' },
			linear: { ok: true, connected: true, fetchedAt: 1, error: null, notificationsError: 'timeout' },
			t3: { ok: true, fetchedAt: 1, error: null, environments: [{ label: 'Offline Box', reachable: false }] }
		})
		expect(banners.map((b: any) => b.tone)).toEqual(['bad', 'warn', 'quiet'])
		expect(banners[2].text).toContain('Offline Box')

		// A failed sync that kept the last rows says so; a sync that worked but kept some lists is a warning, not a failure.
		const kept = ctx.cockpitSourceBanners({
			github: { ok: false, stale: true, fetchedAt: 1, error: 'gh: HTTP 502' },
			linear: { ok: true, stale: false, connected: true, fetchedAt: 1, error: 'linked issues kept from the last sync (Linear answered 500: Internal server error)' },
			t3: { ok: true, fetchedAt: 1, error: null, environments: [] }
		})
		expect(kept).toEqual([
			{ tone: 'bad', text: 'GitHub sync issue: gh: HTTP 502 · showing the last sync that worked' },
			{ tone: 'warn', text: 'Linear partly synced: linked issues kept from the last sync (Linear answered 500: Internal server error)' }
		])
	})

	test('stackLayerStatus says an approved layer waits on its base PR, not on review', () => {
		const { ctx } = loadCockpitUi()
		const base = { repo: 'acme/app', number: 101, headRef: 'feat-a', baseRef: 'main', state: 'approved', mergeReadiness: 'ready' }
		const layer = { repo: 'acme/app', number: 102, headRef: 'feat-b', baseRef: 'feat-a', state: 'approved', mergeReadiness: 'waiting-on-base', failingChecks: [] }
		expect(ctx.stackLayerStatus(layer, [base, layer])).toEqual({ text: 'Approved · merge #101 first', tone: 'ok' })
		expect(ctx.stackLayerStatus(layer, [layer])).toEqual({ text: 'Approved · waits on base PR', tone: 'ok' })
		expect(ctx.stackLayerStatus({ ...layer, state: 'review' }, [base, layer])).toEqual({ text: 'In review', tone: '' })
		expect(ctx.stackLayerStatus({ ...layer, checksState: 'failing' }, [base, layer])).toEqual({ text: 'CI failing', tone: 'bad' })
	})

	test('formatCockpitNudge produces direct, linked review nudges and wrap-up updates', () => {
		const { ctx } = loadCockpitUi()

		const reviewMsg = ctx.formatCockpitNudge({
			title: 'Tax stack',
			linear: { identifier: 'TEAM-101', url: 'https://linear.app/acme/issue/TEAM-101' },
			prs: [
				{ number: 101, url: 'https://github.com/acme/api/pull/101', state: 'review' },
				{ number: 102, url: 'https://github.com/acme/api/pull/102', state: 'review' }
			],
			waitingOn: { who: ['alice'] },
			needsWrapUp: null
		})
		expect(reviewMsg).toBe(
			'@alice could you take a look at #101 (https://github.com/acme/api/pull/101), #102 (https://github.com/acme/api/pull/102) (Tax stack) · TEAM-101 (https://linear.app/acme/issue/TEAM-101)?'
		)

		const wrapMsg = ctx.formatCockpitNudge({
			title: 'Tax stack',
			linear: { identifier: 'TEAM-101', url: 'https://linear.app/acme/issue/TEAM-101' },
			prs: [{ number: 101, url: 'https://github.com/acme/api/pull/101', state: 'merged' }],
			needsWrapUp: { mergedAt: 1, linearState: 'In Review', reason: 'Merged #101' }
		})
		expect(wrapMsg).toBe(
			'Shipped Tax stack: merged #101 (https://github.com/acme/api/pull/101) · TEAM-101 (https://linear.app/acme/issue/TEAM-101).'
		)
	})

	test('cockpitOldestSourceAt is the sync time of the oldest connected source', () => {
		const { ctx } = loadCockpitUi()
		expect(ctx.cockpitOldestSourceAt({
			github: { fetchedAt: 2000 },
			linear: { connected: false, fetchedAt: 500 },
			t3: { fetchedAt: 3000 }
		})).toBe(2000)
		expect(ctx.cockpitOldestSourceAt({
			github: { fetchedAt: 2000 },
			linear: { connected: true, fetchedAt: 1200 },
			t3: { fetchedAt: 3000 }
		})).toBe(1200)
		expect(ctx.cockpitOldestSourceAt(null)).toBe(0)
	})

	test('cockpitReactivationPlan refreshes GitHub right away after returning from an outbound GitHub click', () => {
		const { ctx } = loadCockpitUi()
		const now = 1_000_000

		expect(ctx.isGithubExternalUrl('https://github.com/acme/app/pull/11038')).toBe(true)
		expect(ctx.isGithubExternalUrl('https://linear.app/acme/issue/TEAM-1')).toBe(false)
		expect(ctx.isGithubExternalUrl('#/issue/t1')).toBe(false)

		// Returning 17s after clicking a GitHub link with a fresh cache triggers a silent forced GitHub-only refresh.
		expect(ctx.cockpitReactivationPlan({ oldestAge: 17_000, t3Age: 17_000, outboundGithubAt: now - 17_000, now })).toEqual({
			clearOutboundGithub: true,
			refresh: { auto: false, force: true, silent: true, sources: ['github'] }
		})

		// Returning after 35s with an outbound GitHub click refreshes all sources silently without auto-cooldown throttling.
		expect(ctx.cockpitReactivationPlan({ oldestAge: 35_000, t3Age: 35_000, outboundGithubAt: now - 20_000, now })).toEqual({
			clearOutboundGithub: true,
			refresh: { auto: false, force: true, silent: true }
		})

		// Immediate same-click focus bounce (<1.5s) keeps outboundGithubAt intact for the real return.
		expect(ctx.cockpitReactivationPlan({ oldestAge: 5_000, t3Age: 5_000, outboundGithubAt: now - 400, now })).toEqual({
			clearOutboundGithub: false,
			refresh: null
		})

		// Expired outbound click (>10m) clears itself and falls back to normal age rules.
		expect(ctx.cockpitReactivationPlan({ oldestAge: 5_000, t3Age: 5_000, outboundGithubAt: now - 11 * 60_000, now })).toEqual({
			clearOutboundGithub: true,
			refresh: null
		})

		// Normal tab focus without an outbound GitHub click: >=30s full auto, >=20s local T3, <20s noop.
		expect(ctx.cockpitReactivationPlan({ oldestAge: 32_000, t3Age: 10_000, outboundGithubAt: 0, now })).toEqual({
			clearOutboundGithub: false,
			refresh: { auto: true }
		})
		expect(ctx.cockpitReactivationPlan({ oldestAge: 22_000, t3Age: 22_000, outboundGithubAt: 0, now })).toEqual({
			clearOutboundGithub: false,
			refresh: { auto: true, sources: ['t3'], localOnly: true }
		})
		expect(ctx.cockpitReactivationPlan({ oldestAge: 10_000, t3Age: 10_000, outboundGithubAt: 0, now })).toEqual({
			clearOutboundGithub: false,
			refresh: null
		})
	})
})

describe('page.html Cockpit row actions', () => {
	const loadRowUi = () => loadCockpitUi().ctx
	const rowDefaults = { snooze: null, missingLinear: null, waitingOn: null, linear: null, factoryIssueId: null, note: null }
	function rowActions(item: Record<string, unknown>): El[] {
		const top = (loadRowUi().buildCockpitRowActions as (item: unknown, btn: unknown) => FakeNode[])({ ...rowDefaults, ...item }, null)
		// Look inside the icon tray too.
		return top.filter(Boolean).map(tree).flatMap((el) => [el, ...el.kids])
	}

	const draftPr = { number: 106, state: 'draft', headRef: 't3/idea', url: 'https://github.com/acme/app/pull/106' }
	const thread = { threadId: 'th-1', title: 'Idea', isLocal: true, running: false, link: 'https://app.t3.codes/threads/local/th-1' }

	test('a Pick up row whose PR already has a thread opens that thread instead of starting one', () => {
		const actions = rowActions({ key: 'pr:acme/app#106', bucket: 'pickup', prs: [draftPr], threads: [thread] })
		const primary = actions.find((a) => a.attrs['data-primary-act'])!
		expect(primary.text).toBe('Open T3')
		expect(primary.attrs.href).toBe(thread.link)
		expect(actions.some((a) => a.text.includes('Start T3') || String(a.attrs['aria-label'] ?? '').startsWith('Start T3'))).toBe(false)
		expect(actions.some((a) => a.attrs.href === thread.link && !a.attrs['data-primary-act'])).toBe(false)
	})

	test('a Pick up row with no thread still offers Start T3', () => {
		const actions = rowActions({ key: 'pr:acme/app#106', bucket: 'pickup', prs: [draftPr], threads: [] })
		expect(actions.find((a) => a.attrs['data-primary-act'])!.text).toBe('Start T3')
	})

	test('Start factory offers the local threads of a row with no factory issue, and the PR on the thread\'s own branch', () => {
		const ui = loadRowUi()
		const remote = { ...thread, threadId: 'th-r', isLocal: false }
		expect(ui.cockpitHandoverThreads({ threads: [remote, thread], factoryIssueId: null }).map((t: { threadId: string }) => t.threadId)).toEqual(['th-1'])
		expect(ui.cockpitHandoverThreads({ threads: [thread], factoryIssueId: 'th-1' })).toEqual([])

		const base = { number: 10, state: 'open', repo: 'acme/app', headRef: 't3/base', url: 'https://github.com/acme/app/pull/10' }
		const top = { number: 11, state: 'draft', repo: 'acme/app', headRef: 't3/idea', url: 'https://github.com/acme/app/pull/11' }
		const web = { number: 3, state: 'open', repo: 'acme/web', headRef: 't3/idea', url: 'https://github.com/acme/web/pull/3' }
		const on = (branch: string | null) => ({ ...thread, repo: 'acme/app', branch })
		expect(ui.cockpitHandoverPr({ prs: [base, top, web] }, on('t3/idea'))?.number).toBe(11)
		// A thread stacked on the row's only PR, on a branch with no PR yet, is not that PR's.
		expect(ui.cockpitHandoverPr({ prs: [base] }, on('t3/next'))).toBeNull()
		expect(ui.cockpitHandoverPr({ prs: [base] }, on(null))?.number).toBe(10)
		expect(ui.cockpitHandoverPrs({ prs: [base, web] }, on('t3/idea')).map((p: { number: number }) => p.number)).toEqual([10])
	})

	test('a full row with a local thread and no factory issue lists Start factory in its menu', () => {
		const ui = loadRowUi()
		let menu: { label: string }[] = []
		ui.renderRowOverflowMenu = (_key: string, more: { label: string }[]) => { menu = more; return null }
		ui.buildCockpitRowActions({ ...rowDefaults, key: 'pr:acme/app#106', bucket: 'pickup', prs: [draftPr], threads: [thread] }, null)
		expect(menu.map((m) => m.label)).toContain('Start factory...')
		ui.buildCockpitRowActions({ ...rowDefaults, key: 'pr:acme/app#106', bucket: 'pickup', prs: [draftPr], threads: [thread], factoryIssueId: 'th-1' }, null)
		expect(menu.map((m) => m.label)).not.toContain('Start factory...')
	})

	test('the Now filter finds a followed thread by its title, repository, number or Linear identifier', () => {
		const { ctx } = loadCockpitUi()
		const linear = { alias: 'linear:TEAM-12', repo: null, number: null, title: 'Retention policy', author: 'ben' }
		const pr = { alias: 'pr:acme/decisions#62', repo: 'acme/decisions', number: 62, title: 'Data handling', author: 'ana' }
		expect(ctx.followingMatchesFilter(linear, 'team-12')).toBe(true)
		expect(ctx.followingMatchesFilter(linear, 'retention')).toBe(true)
		expect(ctx.followingMatchesFilter(pr, 'acme/decisions')).toBe(true)
		expect(ctx.followingMatchesFilter(pr, '#62')).toBe(true)
		expect(ctx.followingMatchesFilter(pr, 'team-12')).toBe(false)
		expect(ctx.followingMatchesFilter(pr, '')).toBe(true)
	})

	test('followingRowModel shows one fact, the newest words, and opens where the news is', () => {
		const { ctx } = loadCockpitUi()
		const f = {
			alias: 'pr:acme/decisions#7',
			repo: 'acme/decisions',
			number: 7,
			title: 'Decision record: <script>alert(1)</script>',
			url: 'https://github.com/acme/decisions/pull/7',
			state: 'merged',
			headline: 'ana replied to you',
			direct: true,
			unseenCount: 2,
			lastActivityAt: 1,
			unseen: [
				{ id: 'e1', kind: 'merged', who: 'ana', at: 3, excerpt: '', url: 'https://github.com/acme/decisions/pull/7' },
				{ id: 'c1', kind: 'reply', who: 'ana', at: 2, excerpt: 'Good point, changed it.', url: 'https://github.com/acme/decisions/pull/7#discussion_r1' }
			]
		}
		const m = ctx.followingRowModel(f)
		expect(m).toMatchObject({ ref: 'acme/decisions#7', stateLabel: 'Merged', headline: 'ana replied to you', excerpt: 'Good point, changed it.', direct: true, count: 2 })
		// Text, not markup: the renderer puts it in a text node.
		expect(m.title).toBe('Decision record: <script>alert(1)</script>')
		expect(m.openUrl).toBe('https://github.com/acme/decisions/pull/7')
		expect(ctx.followingRowModel({ ...f, state: 'open', unseen: [], unseenCount: 0 })).toMatchObject({ stateLabel: '', excerpt: '', openUrl: f.url, count: 0 })
	})

	test('the icon tray holds only snooze and more: the thread and note moved to the row tags', () => {
		const actions = rowActions({ key: 'pr:acme/app#106', bucket: 'react', prs: [draftPr], threads: [] })
		expect(actions.some((a) => String(a.attrs['aria-label'] ?? '').includes('T3 thread'))).toBe(false)
	})

	test('a work row tags its threads, or Start T3 thread when it has none and the primary button does not start one', () => {
		const ui = loadRowUi()
		const [start] = (ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [] }) as FakeNode[]).map(tree)
		expect(start.text).toBe('Start T3 thread')
		expect(start.attrs.class).toContain('ck-act-chip')
		expect(start.attrs['data-tip']).toBe('Start T3 thread on branch t3/idea')
		const [open, ...rest] = (ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [thread] }) as FakeNode[]).map(tree)
		expect(open.attrs.href).toBe(thread.link)
		expect(open.attrs.class).toContain('ck-live-chip')
		expect(open.text).toBe('Idea')
		expect(rest).toEqual([])
		expect(ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [] }, { allowStart: false })).toEqual([])
	})

	test('a review row tags its PR thread when there is one, otherwise Start T3 thread', () => {
		const ui = loadRowUi()
		const open = tree(ui.renderReviewThreadChip({ key: 'r', prs: [{ ...draftPr, threadLink: thread.link }] }))
		expect(open.attrs.href).toBe(thread.link)
		expect(open.attrs.class).toContain('ck-live-chip')
		expect(open.text).toBe('T3 thread')
		const start = tree(ui.renderReviewThreadChip({ key: 'r', prs: [draftPr] }))
		expect(start.text).toBe('Start T3 thread')
		expect(start.attrs.class).toContain('ck-act-chip')
	})

	test('buildCockpitRowActions keeps the action column free of extra Factory lead buttons', () => {
		const actions = rowActions({
			key: 'pr:acme/app#106',
			bucket: 'react',
			factoryIssueId: 'f-1',
			mergeReadyPr: { number: 106, factoryMergeHeld: false },
			prs: [draftPr],
			threads: []
		})
		expect(actions.some((a) => a.text === 'Show factory')).toBe(false)
		expect(actions.find((a) => a.attrs['data-primary-act'])!.text).toBe('Merge #106')
	})

	test('renderPrStack spells out 2-3 PR stacks and collapses middle layers into dot links at 4+ PRs', () => {
		const ui = loadRowUi()
		const mkPr = (n: number, state = 'review') => ({ repo: 'acme/shop', number: n, state, url: `https://github.com/acme/shop/pull/${n}` })

		const singleHiddenRepo = tree(ui.renderPrStack([mkPr(11057)], null, { showRepo: false }))
		expect(singleHiddenRepo.kids[0].text).toBe('#11057')
		const singleShownRepo = tree(ui.renderPrStack([mkPr(11057)], null, { showRepo: true }))
		expect(singleShownRepo.kids[0].text).toBe('shop#11057')

		const three = tree(ui.renderPrStack([mkPr(1, 'approved'), mkPr(2), mkPr(3)], 'k3'))
		const threePrLinks = three.kids.filter((k) => k.tag === 'a')
		expect(threePrLinks.map((a) => a.text)).toEqual(['#1', '#2', '#3'])

		const four = tree(ui.renderPrStack([mkPr(10988, 'approved'), mkPr(10990, 'approved'), mkPr(10991), mkPr(10992)], 'k4'))
		const fourPrLinks = four.kids.filter((k) => k.tag === 'a')
		expect(fourPrLinks.map((a) => a.text)).toEqual(['#10988', '', '', '#10992'])
		expect(fourPrLinks[1].attrs.class).toContain('dot-only')
		expect(fourPrLinks[1].attrs['data-tip']).toContain('#10990')
		expect(fourPrLinks[2].attrs.href).toBe('https://github.com/acme/shop/pull/10991')

		const compactThree = tree(ui.renderPrStack([mkPr(1), mkPr(2), mkPr(3)], null, { compact: true }))
		expect(compactThree.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#1', '', '#3'])

		const compactSeven = tree(ui.renderPrStack([11045, 11046, 11047, 11048, 11049, 11050, 11066].map((n) => mkPr(n)), null, { compact: true }))
		expect(compactSeven.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#11045', '#11066'])
		const moreBadge = compactSeven.kids.find((k) => k.attrs.class === 'ck-stack-more')!
		expect(moreBadge.text).toBe('+5')
		expect(moreBadge.attrs['data-tip']).toContain('5 more PRs')

		const desktopSix = tree(ui.renderPrStack([1, 2, 3, 4, 5, 6].map((n) => mkPr(n)), 'k6'))
		expect(desktopSix.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#1', '#6'])
		expect(desktopSix.kids.find((k) => k.attrs.class === 'ck-stack-more')!.text).toBe('+4')
	})

	test('renderLinearId, renderSizeCol, and renderCockpitSubhead format inline tickets, diff columns, and sub-headers', () => {
		const ui = loadRowUi()
		const linked = tree(ui.renderLinearId('ENG-2041', 'https://linear.app/acme/issue/ENG-2041'))
		expect(linked.tag).toBe('a')
		expect(linked.text).toBe('ENG-2041')
		expect(ui.renderLinearId(null, null)).toBeNull()

		const quick = tree(ui.renderSizeCol({ additions: 22, deletions: 3, changedFiles: 1 }, { showQuick: true }))
		expect(quick.kids[0].kids.map((k) => k.text)).toEqual(['+22', '-3'])
		expect(quick.kids[1].text).toBe('1f · Quick')
		expect(quick.kids[1].attrs.class).toContain('quick')

		const large = tree(ui.renderSizeCol({ additions: 718, deletions: 193, changedFiles: 31 }, { showQuick: true }))
		expect(large.kids[1].text).toBe('31 files')
		expect(large.kids[1].attrs.class).not.toContain('quick')

		const withAge = tree(ui.renderSizeCol({ additions: 3478, deletions: 66, changedFiles: 62 }, { ageNode: '47m ago' }))
		expect(withAge.kids[1].text).toBe('62f · 47m ago')
		const ageOnly = tree(ui.renderSizeCol(null, { ageNode: '10m ago' }))
		expect(ageOnly.kids[0].text).toBe('10m ago')

		const firstHead = tree(ui.renderCockpitSubhead({ label: 'Ready to merge', count: 2, statusLabel: 'Status' }))
		expect(firstHead.kids.map((k) => k.text)).toContain('Diff')
		expect(firstHead.kids.map((k) => k.text)).toContain('Status')

		const nextHead = tree(ui.renderCockpitSubhead({ label: 'Reviews', count: 6, showCols: false }))
		expect(nextHead.kids.map((k) => k.text)).not.toContain('Diff')
		expect(nextHead.kids.map((k) => k.text)).not.toContain('Status')
	})

	test('Standup rows render inline Linear ID, non-duplicated window fact, amber ask callout with Copy nudge, and verdict-only reviewed rows', () => {
		const ctx = loadCockpitUi().ctx
		const collect = (node: El | null): El[] => (node ? [node, ...node.kids.flatMap(collect)] : [])
		const workRow = tree(ctx.renderStandupWorkRow({
			key: 'linear:ENG-1447',
			aliases: ['linear:ENG-1447'],
			repo: 'acme/shop',
			title: 'Move an order back out of Ready for invoicing (ENG-1447)',
			stateLabel: 'In review',
			tone: 'warn',
			ageLabel: null,
			activityAt: Date.now() - 3 * 3600_000,
			activityLabel: 'Opened',
			movedInWindow: true,
			mergedInWindowCount: 0,
			did: 'Opened #11005 (2 in stack)',
			decided: null,
			next: 'Waiting on review',
			nextSub: 'team:pos · 26h',
			asks: [{ who: 'team:pos', question: 'Review #11004 to unblock stack (26h)', nudgeText: '@pos could you review #11004?' }],
			ownPrerequisites: [],
			linear: { identifier: 'ENG-1447', url: 'https://linear.app/acme/issue/ENG-1447', stateName: 'In Review' },
			prs: [
				{ repo: 'acme/shop', number: 11004, url: 'https://github.com/acme/shop/pull/11004', state: 'review', mergeReadiness: 'blocked' },
				{ repo: 'acme/shop', number: 11005, url: 'https://github.com/acme/shop/pull/11005', state: 'review', mergeReadiness: 'waiting-on-base' }
			],
			size: { additions: 284, deletions: 41, changedFiles: 6 },
			thread: null,
			factoryIssueId: null,
			factoryStage: null,
			note: null
		}))

		const all = collect(workRow)
		expect(workRow.attrs.class).toContain('ck-su-row')
		expect(workRow.attrs.class).toContain('t-warn')
		// Linear ID prefix + duplicate suffix stripped from title.
		expect(all.some((e) => e.attrs.class === 'ck-id-link' && e.text === 'ENG-1447')).toBe(true)
		expect(all.find((e) => String(e.attrs.class ?? '').split(' ').includes('ck-title'))!.text).toBe('Move an order back out of Ready for invoicing')
		// Fact strips repeated leading verb ("Opened 3h ago: #11005 (2 in stack)", never "Opened 3h ago: Opened #11005").
		const fact = all.find((e) => e.attrs.class === 'ck-su-fact')!
		expect(fact.text).toBe('#11005 (2 in stack)')
		expect(fact.kids[0]!.content).toBe('Opened 3h ago: ')
		// Ask uses amber .ck-su-ask (never green .ck-note) with Copy nudge button.
		const ask = all.find((e) => e.attrs.class === 'ck-su-ask')!
		expect(ask).toBeDefined()
		expect(all.some((e) => e.attrs.class === 'ck-note')).toBe(false)
		expect(collect(ask).some((e) => e.tag === 'button' && e.text === 'Copy nudge')).toBe(true)
		// Stack drawer toggle is wired on multi-PR standup rows.
		expect(all.some((e) => String(e.attrs.class ?? '').includes('ck-stack-toggle') && e.text.includes('2 PRs'))).toBe(true)

		// Reviewed row shows verdict once in the right column, never duplicated as a left tag.
		const revRow = tree(ctx.renderStandupReviewGivenRow({
			repo: 'acme/shop',
			number: 11088,
			title: 'fix(invoicing): skip zero credit notes',
			url: 'https://github.com/acme/shop/pull/11088',
			at: Date.now() - 3600_000,
			author: 'anders',
			state: 'APPROVED'
		}))
		const revAll = collect(revRow)
		expect(revAll.filter((e) => e.text === 'Approved')).toHaveLength(1)
		expect(revAll.some((e) => e.text === '@anders')).toBe(true)
	})
})

describe('Cockpit rows', () => {
	const pr = (n: number, extra: Record<string, unknown> = {}) => ({ repo: 'acme/app', number: n, url: `https://github.com/acme/app/pull/${n}`, state: 'review', ...extra })
	const review = (extra: Record<string, unknown> = {}) => ({
		key: 'pr:acme/app#7', repo: 'acme/app', title: 'Fix login', author: 'ana', origin: 'own-team', via: 'team:web', checksState: 'pending',
		humanApprovals: [], prs: [pr(7)], oldestCreatedAt: Date.now() - 3_600_000, factoryIssueId: null, factoryReviewState: null,
		snooze: null, skipped: false, wokeFromSnooze: null, linearId: null, linearUrl: null, additions: 3, deletions: 1, changedFiles: 1, note: null, ...extra
	})
	const text = (el: FakeElement, sel: string) => el.querySelector(sel)?.textContent ?? null

	test('the team card and review queue label a delegated pick as optional', () => {
		const ui = loadCockpitUi().ctx
		const item = review({ delegatedTo: ['bo'] })
		expect(ui.renderTopTeamPickRow(item).textContent).toContain('Optional · web')
		expect(ui.renderReviewRow(item, { queue: true }).textContent).toContain('Optional')
	})

	test('a review row says its CI state with one tone in Now and in Reviews, and Reviews adds where the request came from', () => {
		const ui = loadCockpitUi().ctx
		const now = ui.renderReviewRow(review()) as FakeElement
		const queue = ui.renderReviewRow(review(), { queue: true, showOrigin: true }) as FakeElement
		for (const row of [now, queue]) {
			expect(row.querySelector('.ck-next-h')!.className).toBe('ck-next-h warn')
			expect(text(row, '.ck-next-h')).toBe('CI pending · 0 appr')
			expect(text(row, '.ck-next-sub')).toStartWith('Team web · ')
			expect(row.getAttribute('data-review-key')).toBe('pr:acme/app#7')
			expect(row.querySelector('[data-primary-act]')!.textContent).toBe('Start review')
		}
		expect(text(now, '.ck-title-alerts')).toBeNull()
		expect(text(queue, '.ck-title-alerts')).toBe('Own team')
		const failing = ui.renderReviewRow(review({ checksState: 'failing', factoryIssueId: 'i_7', factoryReviewState: 'pending' }), { queue: true }) as FakeElement
		expect(failing.querySelector('.ck-next-h')!.className).toBe('ck-next-h bad')
		expect(failing.className).toContain('t-ok')
		expect(failing.querySelector('[data-primary-act]')!.textContent).toBe('Submit review')
	})

	test('a work row shows its status, why it waits, its alerts and its note', () => {
		const ui = loadCockpitUi().ctx
		const row = ui.renderWorkItemRow({
			key: 'pr:acme/app#9', bucket: 'react', tone: 'bad', title: 'Ship search', nextStep: 'Fix CI', reasons: ['ci-failing'], repo: 'acme/app',
			updatedAt: Date.now() - 60_000, prs: [pr(9, { checksState: 'failing' })], threads: [], linear: { identifier: 'ENG-9', url: 'https://linear.app/acme/issue/ENG-9' },
			waitingOn: { reason: 'Waiting on CI', who: [] }, unreadUpdates: [], snooze: null, missingLinear: null, factoryIssueId: null, note: { body: 'Ask Bo first', updatedAt: 1, updatedBy: 'you' }
		}) as FakeElement
		expect(row.className).toBe('ck-row t-bad')
		expect(text(row, '.ck-next-h')).toBe('Fix CI')
		expect(text(row, '.ck-next-sub')).toBe('Waiting on CI')
		expect(text(row, '.ck-title-alerts')).toBe('CI failing')
		expect(text(row, '.ck-id-link')).toBe('ENG-9')
		expect(row.textContent).toContain('Ask Bo first')
		expect(row.getAttribute('data-work-key')).toBe('pr:acme/app#9')
	})
})

describe('snooze popover', () => {
	test('preset hints land where the service resolves them: tomorrow is the next day, next week the coming Monday', () => {
		const { ctx } = loadCockpitUi()
		const hints = (iso: string) => ctx.snoozePresetHints(new Date(iso))
		const weekday = (iso: string) => new Date(iso).toLocaleDateString([], { weekday: 'short' })
		// Thursday 3 Dec 2026, local time.
		expect(hints('2026-12-03T22:00:00').tomorrow).toBe(`${weekday('2026-12-04T12:00:00')} 09:00`)
		expect(hints('2026-12-03T22:00:00')['next-week']).toContain(weekday('2026-12-07T12:00:00'))
		expect(hints('2026-12-03T22:00:00')['next-week']).toContain('7')
		// On a Monday, next week is seven days out, never today.
		expect(hints('2026-12-07T08:00:00')['next-week']).toContain('14')
		// On a Sunday, it is the next day.
		expect(hints('2026-12-06T20:00:00')['next-week']).toContain('7')
		expect(hints('2026-12-03T22:00:00')['until-activity']).toBe('No timer')
	})
})

// On 2026-12-03 the review rows went back and forth after a submit: every live event starts a read, and the page
// showed whichever answered last.
describe('loadCockpit', () => {
	test('a read that answers after a newer one is dropped', async () => {
		const answers: ((body: unknown) => void)[] = []
		const draws: unknown[] = []
		const page = loadPage({
			fetch: (url) => (url.startsWith('/api/cockpit?') ? new Promise((resolve) => answers.push((body) => resolve(jsonResponse(body)))) : new Promise(() => {}))
		})
		page.window.location.hash = '#/'
		const ctx = page.window
		const cockpitState = page.run('cockpitState')
		ctx.cockpitContentSignature = (d: { rows: string }) => d.rows
		ctx.cockpitOldestSourceAgeMs = () => 0
		ctx.drawCockpit = () => draws.push(cockpitState.data.rows)
		ctx.drawSidebar = () => {}
		cockpitState.data = { rows: 'old' }
		cockpitState.contentKey = 'old'
		const older = ctx.loadCockpit({ force: true })
		const newer = ctx.loadCockpit({ force: true })
		answers[1]!({ rows: 'after submit' })
		await newer
		answers[0]!({ rows: 'before submit' })
		await older
		expect(cockpitState.data).toEqual({ rows: 'after submit' })
		expect(draws).toEqual(['after submit'])
	})
})

describe('Cockpit actions', () => {
	test('an action shows its change at once, and a failure puts the rows back and says why', async () => {
		const page = loadPage()
		page.window.location.hash = '#/'
		page.window.drawCockpit = () => {}
		const followed = { alias: 'pr:acme/app#1', unseenCount: 1, direct: false }
		const cockpitState = page.run('cockpitState')
		cockpitState.data = { counts: { following: 1, followingDirect: 0 }, buckets: {}, following: [followed], inbox: [], reviewQueue: [], snoozed: [] }
		page.window.api = async () => { throw new Error('GitHub answered 502') }
		const done = page.window.unfollowThread(followed.alias)
		expect(cockpitState.data.following).toEqual([])
		expect(cockpitState.data.counts.following).toBe(0)
		await done
		expect(cockpitState.data.following).toEqual([followed])
		expect(cockpitState.data.counts.following).toBe(1)
		expect(page.toasts).toEqual(['GitHub answered 502'])
	})

	test('a dialog keeps the error of a failed submit, and a submit that works toasts, closes and reads the Cockpit again', async () => {
		const page = loadPage()
		page.window.location.hash = '#/'
		page.window.drawCockpit = () => {}
		const sent: unknown[] = []
		let answer: () => Promise<unknown> = async () => { throw new Error('thread is gone') }
		page.window.api = async (_method: string, _path: string, body: unknown) => { sent.push(body); return answer() }
		const item = { key: 'k', title: 'Fix login', threads: [{ threadId: 'th-1', title: 'Login', isLocal: true }] }
		page.window.openCockpitSteerModal(item)
		const dialog = () => page.document.body.querySelector('dialog')!
		const send = () => dialog().querySelectorAll('button').find((b) => b.textContent === 'Send')!
		send().click()
		expect(dialog().querySelector('.error')!.textContent).toBe('Enter a message to send')
		expect(sent).toEqual([])

		const text = dialog().querySelector('textarea')!
		text.value = 'Rebase first'
		text.dispatchEvent(new FakeEvent('input'))
		send().click()
		await new Promise((r) => setTimeout(r, 0))
		expect(dialog().open).toBe(true)
		expect(dialog().querySelector('.error')!.textContent).toBe('thread is gone')

		answer = async () => ({})
		send().click()
		await new Promise((r) => setTimeout(r, 0))
		expect(sent).toEqual([{ threadId: 'th-1', message: 'Rebase first' }, { threadId: 'th-1', message: 'Rebase first' }])
		expect(dialog().open).toBe(false)
		expect(page.toasts).toEqual(['Sent note to T3 thread'])
		expect(page.fetches.some((u) => u.startsWith('/api/cockpit?'))).toBe(true)
	})
})

describe('Cockpit Kanban overview lens', () => {
	function makeKanbanFixture() {
		const now = Date.now()
		const work = (overrides: Record<string, unknown>) => ({
			key: 'work:1',
			aliases: ['work:1'],
			kind: 'work',
			repo: 'acme/app',
			title: 'Default title',
			bucket: 'react',
			tone: 'ok',
			reasons: [],
			nextStep: 'Review',
			waitingOn: null,
			missingLinear: null,
			needsWrapUp: null,
			snooze: null,
			wokeFromSnooze: null,
			unreadUpdates: [],
			openComment: null,
			mergeReadyPr: null,
			updateBranchPr: null,
			rebasePr: null,
			linear: null,
			prs: [],
			threads: [],
			factoryIssueId: null,
			factoryStage: null,
			factoryActionLabel: null,
			note: null,
			stackedOn: null,
			splitRows: [],
			updatedAt: now - 60_000,
			...overrides
		})
		return {
			scope: { kind: 'all' },
			generatedAt: now,
			cold: false,
			refreshing: false,
			counts: {
				react: 2,
				motion: 1,
				waiting: 1,
				pickup: 1,
				wrapup: 18,
				snoozed: 1,
				unreadInbox: 0,
				missingLinear: 1,
				directReviews: 2,
				ownTeamReviews: 1,
				crossTeamReviews: 0,
				untaggedReviews: 0,
				teamReviews: 3,
				following: 1,
				followingDirect: 0
			},
			buckets: {
				react: [
					work({
						key: 'linear:ENG-10',
						title: 'Ship checkout polish (ENG-10)',
						bucket: 'react',
						tone: 'ok',
						reasons: ['ready-to-merge'],
						nextStep: 'Merge #101',
						linear: { identifier: 'ENG-10', url: 'https://linear.app/acme/issue/ENG-10', stateName: 'In Review' },
						mergeReadyPr: { repo: 'acme/app', number: 101, url: 'https://github.com/acme/app/pull/101', isInMergeQueue: false, factoryMergeHeld: false },
						prs: [{ repo: 'acme/app', number: 101, url: 'https://github.com/acme/app/pull/101', title: 'Ship checkout polish', state: 'approved', mergeReadiness: 'ready', size: { additions: 42, deletions: 8, changedFiles: 3 } }]
					}),
					work({
						key: 'pr:acme/api#102',
						repo: 'acme/api',
						title: 'Fix webhook retry',
						bucket: 'react',
						tone: 'bad',
						reasons: ['ci-failing'],
						missingLinear: 'required',
						nextStep: 'Fix failing CI',
						prs: [{ repo: 'acme/api', number: 102, url: 'https://github.com/acme/api/pull/102', title: 'Fix webhook retry', state: 'fix', checksState: 'failing', size: { additions: 12, deletions: 4, changedFiles: 1 } }]
					})
				],
				motion: [
					work({ key: 'linear:ENG-11', title: 'Run migration agent', bucket: 'motion', tone: 'live', nextStep: 'Agent running' })
				],
				waiting: [
					work({ key: 'linear:ENG-12', title: 'Await API review', bucket: 'waiting', tone: '', waitingOn: { who: ['alice'], reason: 'Waiting on alice' }, nextStep: 'Waiting on review' })
				],
				pickup: [
					work({ key: 'linear:ENG-13', title: 'Add keyboard shortcut help', bucket: 'pickup', tone: '', linear: { identifier: 'ENG-13', url: 'https://linear.app/acme/issue/ENG-13', stateName: 'Todo' }, nextStep: 'Start work' })
				],
				wrapup: Array.from({ length: 18 }, (_, i) => work({
					key: `linear:ENG-${200 + i}`,
					title: `Merged follow-up ${i + 1}`,
					bucket: 'wrapup',
					tone: 'ok',
					needsWrapUp: { mergedAt: now - 3_600_000, linearState: 'In Review', reason: `Merged #${300 + i}` },
					nextStep: 'Close Linear ticket'
				}))
			},
			snoozed: [
				work({ key: 'linear:ENG-99', title: 'Snoozed cleanup', bucket: 'waiting', tone: '', snooze: { groupId: 'g1', presetLabel: 'Tomorrow', note: '' } })
			],
			reviewQueue: [
				{
					key: 'rev:acme/app#201',
					repo: 'acme/app',
					title: 'Refactor auth middleware',
					author: 'maja',
					origin: 'direct',
					via: 'direct',
					linearId: 'ENG-50',
					linearUrl: 'https://linear.app/acme/issue/ENG-50',
					prs: [{ repo: 'acme/app', number: 201, url: 'https://github.com/acme/app/pull/201', state: 'review' }],
					checksState: 'passing',
					humanApprovals: [],
					additions: 55,
					deletions: 10,
					changedFiles: 4,
					oldestCreatedAt: now - 120_000,
					factoryIssueId: null,
					factoryReviewState: null,
					skipped: false,
					snooze: null
				},
				{
					key: 'rev:acme/app#202',
					repo: 'acme/app',
					title: 'Running factory review',
					author: 'oskar',
					origin: 'direct',
					via: 'direct',
					prs: [{ repo: 'acme/app', number: 202, url: 'https://github.com/acme/app/pull/202', state: 'review' }],
					checksState: 'passing',
					humanApprovals: [],
					additions: 20,
					deletions: 5,
					changedFiles: 2,
					oldestCreatedAt: now - 180_000,
					factoryIssueId: 'fac-r1',
					factoryReviewState: 'running',
					skipped: false,
					snooze: null
				},
				{
					key: 'rev:acme/app#203',
					repo: 'acme/app',
					title: 'Team review pick',
					author: 'lina',
					origin: 'own-team',
					via: 'team:core',
					prs: [{ repo: 'acme/app', number: 203, url: 'https://github.com/acme/app/pull/203', state: 'review' }],
					checksState: 'passing',
					humanApprovals: [],
					additions: 30,
					deletions: 6,
					changedFiles: 2,
					oldestCreatedAt: now - 240_000,
					factoryIssueId: null,
					factoryReviewState: null,
					skipped: false,
					snooze: null
				}
			],
			following: [
				{ alias: 'pr:acme/app#500', kind: 'pr', repo: 'acme/app', number: 500, title: 'Followed thread', url: 'https://github.com/acme/app/pull/500', unseenCount: 1, unseen: [], direct: false, lastActivityAt: now - 60_000 }
			],
			inbox: [],
			sources: {
				github: { ok: true, fetchedAt: now, error: null },
				linear: { ok: true, connected: true, fetchedAt: now, error: null },
				t3: { ok: true, fetchedAt: now, error: null, environments: [] }
			}
		}
	}

	test('reused Now and Kanban rows keep the Slack link on the matching conversation as search changes', () => {
		const { ctx, page } = loadCockpitUi()
		const data = makeKanbanFixture()
		const conversations = ['Peter Green', 'Liv Jensen'].map((contact, i) => ({
			ticket: 'NINJ-14', contact, turn: i ? 'review' : 'reply', sync: 'connected',
			slackUrl: 'https://acme.slack.com/archives/C12345/p173400123456789' + i
		}))
		const ticketContext = { conversations, actor: 'Support', next: 'Check the order', waits: ['reply', 'deploy'] }
		Object.assign(data.buckets.react[1]!, { ticketContext, factoryPipeline: 'resolve', factoryIssueId: 'owner' })
		for (const [q, index] of [['', 0], ['liv', 1], ['peter', 0], ['jensen', 1], ['', 0]] as const) {
			page.run('cockpitFilter').query = q
			page.run('cockpitKanbanFilter').query = q
			ctx.patchCockpitNowResults(data)
			ctx.patchCockpitKanbanBoard(data)
			for (const root of [ctx.ensureCockpitNowShell().resultsEl, ctx.ensureCockpitKanbanShell().boardEl]) {
				expect(root.querySelector('.nj-slack').getAttribute('href')).toBe(conversations[index]!.slackUrl)
				expect(root.textContent).toContain('+1 Slack thread')
				expect(root.textContent).toContain('Waiting on · deployment')
				expect(root.textContent).not.toContain('Check the order')
			}
		}
		expect(ctx.caseContext(ticketContext, { expanded: true }).textContent).toContain('Previous request · Check the order')
	})

	test('J and K move between primary actions while title buttons open details with the keyboard', () => {
		const { ctx, page } = loadCockpitUi()
		const rows = makeKanbanFixture().buckets.react.map((item) => ctx.renderWorkItemRow(item) as FakeElement)
		page.document.getElementById('main')!.replaceChildren(...rows)
		const key = (key: string) => ctx.dispatchEvent(new FakeEvent('keydown', { key }))
		for (const [command, index] of [['j', 0], ['j', 1], ['k', 0]] as const) {
			key(command)
			expect(page.document.activeElement === rows[index]!.querySelector('[data-primary-act]')).toBe(true)
		}
		const title = rows[0]!.querySelector('button.ck-title')!
		title.focus()
		// Native activation opens the sheet. No synthetic click on Merge.
		expect(key('Enter')).toBe(true)
		title.click()
		expect(page.document.querySelector('dialog')!.open).toBe(true)
	})

	test('an open card loses stale check links and shows fresh results without reopening', () => {
		const { ctx, page } = loadCockpitUi({ hash: '#/kanban' })
		const data = makeKanbanFixture()
		const row = data.buckets.react[1]!
		const check = { name: 'Webhook tests', url: 'https://example.com/run', requirement: 'required', result: 'failed' }
		const pr = { number: 102, repo: row.repo, state: 'fix', checksState: 'failing', ci: { checks: [check] } }
		const current = { ...row, prs: [pr] }
		ctx.openCockpitCardSheet(current)
		const sheet = page.document.querySelector('dialog')!
		expect(sheet.textContent).toContain(check.name)
		const refresh = (item: unknown) => ctx.setCockpitData({ ...data, buckets: { ...data.buckets, react: [item] } }, { live: true })
		refresh({ ...row, nextStep: 'Verify CI', prs: [{ ...pr, stale: true, ci: undefined, failingChecks: [check.name] }] })
		expect(sheet.textContent).not.toContain(check.name)
		expect(sheet.textContent).toContain('GitHub data out of date')
		refresh(current)
		expect(sheet.textContent).toContain(check.name)
	})

	test('cockpitKanbanModel groups buckets, routes reviews into React/Running/Pick up, and filters cleanly', () => {
		const { ctx } = loadCockpitUi()
		const data = makeKanbanFixture()

		const all = ctx.cockpitKanbanModel(data, {})
		expect(all.showRepo).toBe(true)
		expect(all.columns.map((c: any) => [c.id, c.count])).toEqual([
			['react', 3], // 2 work + 1 non-running direct review
			['motion', 2], // 1 work + 1 running direct review
			['waiting', 1],
			['pickup', 2], // 1 work + 1 team review pick
			['wrapup', 18]
		])
		expect(all.columns[0].readyCount).toBe(1)
		expect(all.counts.mergeReady).toBe(1)
		expect(all.counts.ciComments).toBe(1)
		expect(all.counts.directReviews).toBe(2)
		expect(all.following.length).toBe(1)

		const mergeOnly = ctx.cockpitKanbanModel(data, { quick: 'merge' })
		expect(mergeOnly.columns.map((c: any) => [c.id, c.count])).toEqual([
			['react', 1],
			['motion', 0],
			['waiting', 0],
			['pickup', 0],
			['wrapup', 0]
		])

		const reviewsOnly = ctx.cockpitKanbanModel(data, { quick: 'reviews' })
		expect(reviewsOnly.columns.map((c: any) => [c.id, c.count])).toEqual([
			['react', 1],
			['motion', 1],
			['waiting', 0],
			['pickup', 1],
			['wrapup', 0]
		])

		const withSnoozed = ctx.cockpitKanbanModel(data, { showSnoozed: true })
		expect(withSnoozed.columns.map((c: any) => c.id)).toEqual(['react', 'motion', 'waiting', 'pickup', 'wrapup', 'snoozed'])
		expect(withSnoozed.columns[5].count).toBe(1)

		const queried = ctx.cockpitKanbanModel(data, { query: 'webhook' })
		expect(queried.totalVisible).toBe(1)
		expect(queried.columns[0].work[0].key).toBe('pr:acme/api#102')
	})

	test('Needs input isolates actionable questions and T3 requests in both Now views', () => {
		const { ctx, page } = loadCockpitUi()
		const data = makeKanbanFixture()
		const work = (key: string, extra: object) => ({ key, ...extra })
		const question = { kind: 'question', question: 'Ask Support?' }
		const ask = work('ask', { factoryDecisions: [question] })
		const request = work('request', { reasons: ['t3-pending-request'] })
		const react = [...data.buckets.react, ask, request, work('merge', { factoryDecisions: [{ kind: 'merge' }] }),
			work('answered', { factoryDecisions: [{ ...question, answer: 'Yes' }] }), work('old', { factoryDecisions: [{ ...question, stale: true }] })]
		const model = ctx.cockpitKanbanModel({ ...data, buckets: { ...data.buckets, react }, snoozed: [ask] }, { quick: 'input' })
		expect(model.totalVisible).toBe(2)
		expect(model.counts.input).toBe(2)
		expect(react.filter((w) => ctx.matchesWorkFilter(w, 'input', ''))).toEqual([ask, request])
		expect(model.columns[0].work).toEqual([ask, request])
		const state = page.run('cockpitState')
		state.data = data
		state.scope = ''
		const list = page.run('cockpitFilter')
		const board = page.run('cockpitKanbanFilter')
		list.quick = 'input'
		list.query = 'webhook'
		ctx.setCockpitNowView('kanban')
		expect(board).toMatchObject({ quick: 'input', query: 'webhook' })
		board.quick = ''
		ctx.setCockpitNowView('list')
		expect(list).toMatchObject({ quick: '', query: 'webhook' })
	})

	test('legacy actor paragraphs leave space for the next action on compact cards', () => {
		const { ctx } = loadCockpitUi()
		const facts = { actor: 'Support in ' + 'the original investigation '.repeat(12), next: 'Check the retry' }
		const compact = ctx.caseContext(facts).textContent
		expect(compact).toContain('Support · Check the retry')
		expect(compact).not.toContain('original investigation')
		expect(ctx.caseContext(facts, { expanded: true }).textContent).toContain('original investigation')
	})

	test('Now view toggle switches between List and Kanban, keeps the same top lenses, and persists across reloads', () => {
		const { ctx, page } = loadCockpitUi({ hash: '#/' })
		const cockpitState = page.run('cockpitState')
		cockpitState.data = makeKanbanFixture()
		cockpitState.scope = ''

		ctx.drawCockpit()
		const main = page.document.getElementById('main')!
		expect(main.querySelector('[data-ck-lens="now"]')).toBeTruthy()
		expect(main.classList.contains('ck-wide')).toBe(false)
		// Kanban stays a view within Now.
		const lensBtns = main.querySelectorAll('[data-ck-lens-btn]').map((b: any) => b.getAttribute('data-ck-lens-btn'))
		expect(lensBtns).toEqual(['now', 'reviews', 'following', 'standup', 'ninja', 'factory'])

		// Toggle from List -> Kanban inside Now.
		main.querySelector('[data-ck-view-btn="kanban"]')!.click()
		expect(page.window.localStorage.getItem('factory-cockpit-now-view')).toBe('kanban')
		expect(main.classList.contains('ck-wide')).toBe(true)
		expect(main.querySelector('[data-ck-lens="kanban"]')).toBeTruthy()
		expect(main.querySelector('[data-ck-lens-btn="now"]')!.classList.contains('on')).toBe(true)
		expect(main.querySelectorAll('[data-kb-col]').length).toBe(5)

		// Wrap up has 18 items, capped at 15 with a Show more button for the remaining 3.
		const wrapCol = main.querySelector('[data-kb-col="wrapup"]')!
		expect(wrapCol.querySelectorAll('.ck-kb-card').length).toBe(15)
		const moreBtn = wrapCol.querySelector('.ck-kb-more')!
		expect(moreBtn.textContent).toContain('Show 3 more (3 remaining)')
		moreBtn.click()
		expect(main.querySelector('[data-kb-col="wrapup"]')!.querySelectorAll('.ck-kb-card').length).toBe(18)

		// Collapsing a column turns it into a slim rail and clicking it expands it again.
		const waitCol = main.querySelector('[data-kb-col="waiting"]')!
		waitCol.querySelector('.ck-kb-col-fold')!.click()
		const rail = main.querySelector('[data-kb-col="waiting"]')!
		expect(rail.classList.contains('is-collapsed')).toBe(true)
		rail.click()
		expect(main.querySelector('[data-kb-col="waiting"]')!.classList.contains('is-collapsed')).toBe(false)

		// Density toggle switches between full and compact.
		ctx.setKanbanDensity('compact')
		expect(main.querySelector('[data-ck-lens="kanban"]')!.dataset.kbDensity).toBe('compact')

		// Clicking a card opens the detail side sheet with its title.
		const firstCard = main.querySelector('[data-kb-col="react"] .ck-kb-card')!
		firstCard.click()
		const dialog = page.document.body.querySelector('dialog')!
		expect(dialog.open).toBe(true)
		expect(dialog.textContent).toContain('Ship checkout polish')
		dialog.close()

		// A fresh page boot with saved localStorage opens Now directly in Kanban view.
		const reloaded = loadPage({ hash: '#/', storage: { 'factory-cockpit-now-view': 'kanban' } })
		reloaded.run('cockpitState').data = makeKanbanFixture()
		reloaded.window.drawCockpit()
		expect(reloaded.document.getElementById('main')!.classList.contains('ck-wide')).toBe(true)
		expect(reloaded.document.getElementById('main')!.querySelector('[data-ck-lens="kanban"]')).toBeTruthy()

		// Toggling back to List updates localStorage and removes the wide layout class.
		main.querySelector('[data-ck-view-btn="list"]')!.click()
		expect(page.window.localStorage.getItem('factory-cockpit-now-view')).toBe('list')
		expect(main.classList.contains('ck-wide')).toBe(false)
		expect(main.querySelector('[data-ck-lens="now"]')).toBeTruthy()
	})
})

describe('Cockpit overview clarity and PA bridge', () => {
	test('stripInlineMarkdown cleans comment excerpts and actionableStackPr picks the failing or commented PR', () => {
		const { ctx } = loadCockpitUi()
		expect(ctx.stripInlineMarkdown('**issue (non-blocking):** This sends TanStack\'s `routeId` via [docs](https://example.com)')).toBe(
			"issue (non-blocking): This sends TanStack's routeId via docs"
		)
		const prs = [
			{ number: 11079, state: 'approved', size: { additions: 4000, deletions: 200, changedFiles: 50 } },
			{ number: 11080, state: 'review', size: { additions: 45, deletions: 12, changedFiles: 3 } }
		]
		expect(ctx.actionableStackPr({ openComment: { prNumber: 11080 } }, prs)!.number).toBe(11080)
		expect(ctx.actionableStackPr({}, [{ number: 1, state: 'review', size: { additions: 10, deletions: 2, changedFiles: 1 } }])).toBeNull()
	})

	test('missing case owner opens the full case and keeps the alert, comment and related T3 chat visible', () => {
		const { ctx, page } = loadCockpitUi()
		const item = {
			key: 'linear:NINJ-420', bucket: 'react', tone: 'warn', urgent: true, title: 'POS terminals stuck', nextStep: 'Escalate?',
			reasons: ['factory-decision', 'unresolved-comments'], repo: 'acme/pos', updatedAt: Date.now() - 60_000,
			prs: [
				{ number: 1259, state: 'approved', url: 'https://github.com/acme/pos/pull/1259', size: { additions: 900, deletions: 50, changedFiles: 12 } },
				{ number: 1260, state: 'review', url: 'https://github.com/acme/pos/pull/1260', size: { additions: 30, deletions: 5, changedFiles: 2 } }
			],
			threads: [{ isLocal: false, threadId: 'f-420', link: 'https://app.t3.codes/threads/other/f-420', running: true, title: 'Release notes' }],
			linear: { identifier: 'NINJ-420', url: 'https://linear.app/acme/issue/NINJ-420' },
			openComment: { prNumber: 1260, who: 'Frederik', excerpt: '**Check** `routeId` first', url: 'https://github.com/acme/pos/pull/1260#r1' },
			waitingOn: null, unreadUpdates: [], snooze: null, missingLinear: null, note: null,
			factoryIssueId: 'f-420', factoryStage: 'resolve', factoryActionLabel: 'Open case',
			factoryDecisions: [{ id: 'd-420', kind: 'question', question: 'Escalate to vendor?', recommendation: 'Escalate now', options: ['Escalate now', 'Wait'], provisional: false }]
		}
		const row = ctx.renderWorkItemRow(item) as FakeElement
		expect(row.querySelector('.ck-title-alerts')!.textContent).toContain('Urgent')
		expect(row.querySelector('.ck-next-h')!.textContent).toContain('1 question waiting')
		expect(row.textContent).not.toContain('Escalate now')
		expect(row.textContent).toContain('Release notes')
		expect(row.textContent).toContain('Check routeId first')
		// Shows focused PR #1260 diff (+30 -5 / #1260 · 2f) rather than summed 930 lines.
		expect(row.querySelector('.ck-size-nums')!.textContent).toBe('+30-5')
		expect(row.querySelector('.ck-size-sub')!.textContent).toBe('#1260 · 2f')

		for (const el of [row, ctx.renderKanbanWorkCard(item)]) {
			expect(el.querySelector('[data-primary-act]')!.getAttribute('href')).toBe('#/issue/f-420')
			expect(el.querySelector('[data-dec-t3]')).toBeNull()
		}
		ctx.openCockpitCardSheet(item)
		expect(page.document.body.querySelector('dialog [data-primary-act]')!.getAttribute('href')).toBe('#/issue/f-420')
		expect(page.document.body.querySelector('dialog')!.textContent).not.toContain('Quick answer')
	})

	test('Now splits older/parked React rows behind a toggle and Ask PA pins + sends brief to coordinator thread', async () => {
		const page = loadPage({ hash: '#/' })
		const ctx = page.window
		const calls: unknown[] = []
		ctx.api = async (method: string, path: string, body: unknown) => { calls.push({ method, path, body }); return { ok: true } }
		const now = Date.now()
		const mkWork = (overrides: Record<string, unknown>) => ({
			key: 'work:1', aliases: ['work:1'], kind: 'work', repo: 'acme/app', title: 'Item', bucket: 'react', tone: 'warn',
			reasons: ['ci-failing'], nextStep: 'Fix CI', waitingOn: null, missingLinear: null, needsWrapUp: null, snooze: null,
			wokeFromSnooze: null, unreadUpdates: [], openComment: null, mergeReadyPr: null, updateBranchPr: null, rebasePr: null,
			linear: null, prs: [], threads: [], factoryIssueId: null, factoryStage: null, factoryActionLabel: null, note: null,
			stackedOn: null, splitRows: [], updatedAt: now - 60_000, ...overrides
		})
		const fixture = {
			scope: { kind: 'all' }, generatedAt: now, cold: false, refreshing: false,
			counts: { react: 2, motion: 0, waiting: 0, pickup: 0, wrapup: 0, snoozed: 0, unreadInbox: 0, missingLinear: 0, directReviews: 0, ownTeamReviews: 0, crossTeamReviews: 0, untaggedReviews: 0, teamReviews: 0, following: 0, followingDirect: 0 },
			buckets: {
				react: [
					mkWork({ key: 'fresh-1', title: 'Fresh urgent ticket', urgent: true }),
					mkWork({ key: 'old-1', title: '7d old conflict stack', staleReact: true, updatedAt: now - 7 * 24 * 3600_000 })
				],
				motion: [], waiting: [], pickup: [], wrapup: []
			},
			snoozed: [], inbox: [], reviewQueue: [], following: [], unconfiguredReviewRepos: [], mentions: [], workspaces: [],
			coordinator: { threadId: 'th-pa', title: 'PA', link: 't3-thread://local/th-pa', running: false, configured: false },
			localThreads: [{ threadId: 'th-pa', title: 'PA', link: 't3-thread://local/th-pa' }],
			sources: { github: { ok: true, fetchedAt: now }, linear: { ok: true, connected: true, fetchedAt: now }, t3: { ok: true, fetchedAt: now, environments: [] } }
		}
		page.run('cockpitState').data = fixture
		ctx.drawCockpit()
		const main = page.document.getElementById('main')!
		expect(main.textContent).toContain('Fresh urgent ticket')
		expect(main.textContent).not.toContain('7d old conflict stack')
		const olderBtn = main.querySelector('.ck-older-toggle')!
		expect(olderBtn.textContent).toContain('Older / parked')
		olderBtn.click()
		expect(main.textContent).toContain('7d old conflict stack')

		// Header Ask PA button opens modal, saves coordinatorThreadId and sends the formatted brief.
		main.querySelector('[data-ck-pa]')!.click()
		const dialog = page.document.body.querySelector('dialog')!
		expect(dialog.open).toBe(true)
		expect(dialog.querySelector('textarea')!.value).toContain('[URGENT] Fresh urgent ticket')
		dialog.querySelectorAll('button').find((b) => b.textContent === 'Send brief')!.click()
		await new Promise((r) => setTimeout(r, 0))
		expect(calls).toEqual([
			{ method: 'PUT', path: '/api/cockpit/config', body: { coordinatorThreadId: 'th-pa' } },
			{ method: 'POST', path: '/api/cockpit/thread/send', body: { threadId: 'th-pa', message: expect.stringContaining('[URGENT] Fresh urgent ticket') } }
		])
	})
})

test('CI details disclose layers and safe evidence links without interpreting provider text', () => {
	const { ctx } = loadCockpitUi()
	const check = { name: 'App E2E', url: 'https://github.com/acme/app/actions/runs/10', requirement: 'required', result: 'failed' }
	const limit = { name: 'Vercel', url: 'javascript:alert(1)', requirement: 'optional', result: 'quota', description: '<img src=x> Rate limited' }
	const ci = { findings: [{ ...check, first: 10, layers: 2 }, { ...limit, first: 10, layers: 1 }], more: 0 }
	const el: FakeElement = ctx.ciDetails({ key: 'work', ci, prs: [{ number: 10, ci: { checks: [check, limit] } }] })
	expect(el.textContent).toContain('App E2E · #10 · 2 layers')
	expect(el.textContent).toContain('Preview quota')
	expect(el.querySelector('a')).toBeNull()
	el.open = true
	el.dispatchEvent(new FakeEvent('toggle'))
	expect(el.textContent).toContain('first on #10')
	expect(el.textContent).toContain('optional · preview quota · <img src=x> Rate limited')
	expect(el.querySelector('img')).toBeNull()
	expect(el.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual([check.url, check.url])
})

test('CI refresh never transfers Enter to a row action and stale drawers omit cached failures', () => {
	const { ctx, page } = loadCockpitUi()
	const host = page.document.createElement('div')
	const check = { name: 'Build', requirement: 'required', result: 'failed', first: 1, layers: 1 }
	const ci = { findings: [check], more: 0 }
	const render = () => {
		const title = page.document.createElement('div')
		title.setAttribute('data-row-open', '1')
		return ctx.cockpitRow({ title, body: [ctx.ciDetails({ key: 'row', ci, prs: [] })] })
	}
	const update = (sig: string) => ctx.reconcileKeyedRows(host, [{ key: 'row', sig, render }])
	update('first')
	host.querySelector('summary')!.focus()
	update('second')
	expect(page.document.activeElement === host.querySelector('summary')).toBe(true)
	const p = { repo: 'acme/app', stale: true, state: 'fix', failingChecks: ['Cached failure'], headRef: 'topic' }
	const stack = ctx.renderStackLayers({ prs: [{ ...p, number: 1 }, { ...p, number: 2 }] })
	expect(stack.textContent).not.toContain('Cached failure')
})

test('Kanban keeps the primary step and labels waiting and incomplete checks', () => {
	const { ctx } = loadCockpitUi()
	const nextStep = 'Address requested changes'
	expect(ctx.kanbanWorkStatus({ ci: { next: 'Inspect #118 · Test' }, reasons: ['changes-requested', 'ci-failing'], nextStep }).text).toBe(nextStep)
	const quota = { state: 'fix', checksState: 'failing', ci: { checks: [{ result: 'quota' }] } }
	expect(ctx.stackPillState(quota).cls).toBe('p-warn')
	expect(ctx.stackPillState({ ...quota, hasConflict: true }).cls).toBe('p-fix')
	expect(ctx.stackPillState({ ci: { incomplete: 'Partial check list' } }).cls).toBe('p-warn')
})

test('a required preview quota and optional test stay a warning together', () => {
	const { ctx } = loadCockpitUi()
	const checks = [{ result: 'quota', requirement: 'required' }, { result: 'failed', requirement: 'optional' }]
	expect(ctx.stackLayerStatus({ checksState: 'failing', ci: { checks } })).toEqual({ text: 'Preview quota · optional failure', tone: 'warn' })
})

describe('T3-first overview hub and connector links', () => {
	test('normalizeThreadUrl, linearIdFromUrl and out normalize legacy/markdown T3 links across surfaces', () => {
		const { ctx, page } = loadCockpitUi()
		expect(ctx.normalizeThreadUrl('[NINJ-483](t3-thread://v2/env-1/th-483)')).toBe('https://app.t3.codes/threads/env-1/th-483')
		expect(ctx.normalizeThreadUrl('t3-thread://env-1/mcp%3A21a9')).toBe('https://app.t3.codes/threads/env-1/mcp%3A21a9')
		expect(ctx.linearIdFromUrl('https://linear.app/kanpla/issue/NINJ-483/payment-error')).toBe('NINJ-483')
		expect(ctx.linearIdFromUrl('https://github.com/acme/api/pull/7')).toBeNull()
		const threadBtn = page.run('out')('[Title](t3-thread://v2/env-1/th-1)', 'T3 Thread', 'thread', 'btn sm') as FakeElement
		expect(threadBtn.getAttribute('href')).toBe('https://app.t3.codes/threads/env-1/th-1')
	})

	test('a pending decision outranks merge and links to the owner even when a related release thread is running', () => {
		const { ctx, page } = loadCockpitUi()
		let menu: { label: string }[] = []
		ctx.renderRowOverflowMenu = (_key: string, more: { label: string }[]) => { menu = more; return null }
		const item = {
			key: 'factory:f-483', bucket: 'react', tone: 'warn', title: 'Investigate payment timeout', nextStep: 'Send update?',
			reasons: ['factory-decision'], repo: 'acme/pos', updatedAt: Date.now() - 60_000,
			prs: [], threads: [{ isLocal: true, running: true, threadId: 'verify', title: 'Verify release', link: 'https://app.t3.codes/threads/env-1/verify' }], linear: null,
			mergeReadyPr: { number: 42, isInMergeQueue: false },
			ticketContext: { finding: '**Payment** arrived', actor: 'Support', next: 'Check the invoice', held: 'Refunds',
				supportUrl: 'https://kanpla.slack.com/archives/C0123456789/p1734001234567890' },
			sourceLinear: { identifier: 'NINJ-483', url: 'https://linear.app/acme/issue/NINJ-483' },
			additionalPrUrls: ['https://github.com/acme/pos/pull/42', 'https://github.com/acme/pos/pull/43'],
			factoryIssueId: 'f-483', factoryStage: 'resolve', factoryActionLabel: 'Open case',
			factoryThreadLink: 't3-thread://v2/env-1/f-483',
			factoryDecisions: [
				{ id: 'd-1', kind: 'question', question: 'Send support reply?', recommendation: 'Send now', options: ['Send now', 'Wait'], provisional: false },
				{ id: 'd-2', kind: 'question', question: 'Close Linear after?', recommendation: 'Keep open', options: ['Keep open', 'Close'], provisional: false }
			],
			waitingOn: null, unreadUpdates: [], snooze: null, missingLinear: null, note: null
		}
		const row = ctx.renderWorkItemRow(item) as FakeElement
		expect(row.querySelector('.ck-id-link')!.textContent).toBe('NINJ-483')
		const title = row.querySelector('button.ck-title')!
		expect(title.getAttribute('aria-haspopup')).toBe('dialog')
		title.click()
		expect(page.document.querySelector('dialog')!.textContent).toContain('Send support reply?')
		for (const el of [row, ctx.renderKanbanWorkCard(item), page.document.querySelector('dialog')!]) {
			const primary = el.querySelector('[data-primary-act]')!
			expect(primary.textContent).toContain('Answer 2 in T3')
			expect(primary.getAttribute('href')).toBe('https://app.t3.codes/threads/env-1/f-483')
			expect(el.textContent).toContain('2 questions waiting')
			expect(el.textContent).toContain('Payment arrived')
			expect(el.textContent).toContain('On hold · Refunds')
			expect(el.textContent).not.toContain('Send now')
			const links = el.querySelectorAll('a').map((a: FakeElement) => a.getAttribute('href'))
			for (const url of [item.ticketContext.supportUrl, ...item.additionalPrUrls, item.threads[0]!.link]) expect(links).toContain(url)
		}
		for (const search of ['#43', 'verify release', 'check the invoice', 'refunds']) expect(ctx.matchesCockpitSearch(item, search)).toBe(true)
		const compact = ctx.renderCompactWorkItemRow({ ...item, bucket: 'pickup', mergeReadyPr: null, reasons: [], factoryDecisions: [] }) as FakeElement
		expect(compact.querySelector('[data-primary-act]')!.textContent).toBe('Open case')
		expect(compact.textContent).not.toContain('Unstarted')
		expect(compact.textContent).toContain('Payment arrived')
		expect(ctx.formatPaBrief(null, item)).toContain(item.additionalPrUrls[1])
		const revised = { ...item, factoryDecisions: item.factoryDecisions.slice(1), ticketContext: { ...item.ticketContext, finding: 'Delivery confirmed' } }
		page.run('cockpitState').data = { buckets: { react: [revised], waiting: [], motion: [], wrapup: [], pickup: [] } }
		ctx.refreshOpenCard()
		const sheet = page.document.querySelector('dialog')!
		expect(sheet.textContent).toContain('Delivery confirmed')
		expect(sheet.textContent).not.toContain('Send support reply?')
		expect(sheet.querySelector('[data-primary-act]')!.textContent).toContain('Answer in T3')
		expect(menu.map((m) => m.label)).not.toContain('Quick answer in Factory...')
		expect(ctx.caseThreadUrl({ ...item, factoryThreadLink: null, factoryIssueId: 'verify' })).toBe(item.threads[0]!.link)
		expect(ctx.caseThreadUrl({ ...item, factoryThreadGone: true })).toBe('')
		expect(ctx.formatReviewSummary({ count: 1, recommend: 'request-changes', blocking: 1 })).toBe('Draft ready · Request changes · 1 blocking')
	})

	test('review rows, Kanban review cards, and Review Drawer keep Submit review in Factory while linking straight to T3', () => {
		const { ctx, page } = loadCockpitUi()
		const rev = {
			key: 'pr:acme/app#42', repo: 'acme/app', title: 'Add caching (ENG-42)', author: 'maja',
			origin: 'direct', via: 'direct', checksState: 'passing', humanApprovals: [],
			prs: [{ repo: 'acme/app', number: 42, url: 'https://github.com/acme/app/pull/42', state: 'review' }],
			oldestCreatedAt: Date.now() - 3600_000, linearId: 'ENG-42', linearUrl: 'https://linear.app/acme/issue/ENG-42',
			additions: 40, deletions: 10, changedFiles: 3, snooze: null, skipped: false, wokeFromSnooze: null, note: null,
			factoryIssueId: 'rev-42', factoryReviewState: 'pending',
			threadId: 'rev-42', threadLink: 'https://app.t3.codes/threads/local/rev-42', threadRunning: false, threadIsLocal: true,
			factoryReviewSummary: { count: 1, blocking: 0, comments: 2, recommend: 'approve' }
		}
		const row = ctx.renderReviewRow(rev, { queue: true }) as FakeElement
		expect(row.querySelector('.ck-live-chip')!.getAttribute('href')).toBe('https://app.t3.codes/threads/local/rev-42')
		expect(row.querySelector('[data-primary-act]')!.textContent).toBe('Submit review')
		expect(row.querySelector('.ck-note')!.textContent).toContain('Draft ready · Approve · 2 comments')
		expect(row.querySelector('.ck-note a')!.getAttribute('href')).toBe('https://app.t3.codes/threads/local/rev-42')

		const card = ctx.renderKanbanReviewCard(rev) as FakeElement
		expect(card.querySelector('[data-primary-act]')!.textContent).toBe('Submit')
		expect(card.querySelector('.ck-kb-status')!.textContent).toContain('Draft ready · Approve · 2 comments')

		ctx.api = async () => ({ reviewId: 10, round: 1, state: 'PENDING', prState: 'OPEN', head: 'aaaaaaa', prHead: 'aaaaaaa', body: 'Looks good', comments: [], files: [] })
		ctx.openReviewSheet(
			{ id: 'rev-42', source: 'https://linear.app/acme/issue/ENG-42', threadLink: 't3-thread://v2/local/rev-42', prUrl: 'https://github.com/acme/app/pull/42' },
			[{ name: '#42', number: 42, title: 'Add caching', r: { reviewId: 10, round: 1, prUrl: 'https://github.com/acme/app/pull/42', reviewUrl: 'https://github.com/acme/app/pull/42#r', recommend: 'approve', state: 'pending' } }],
			{ multi: false, submit: async () => ({ ok: true }) }
		)
		const headLinks = page.document.body.querySelector('.rv-sheet .rv-sheet-head')!.querySelectorAll('a').map((a) => [a.textContent, a.getAttribute('href')])
		expect(headLinks).toEqual([
			['Open in T3', 'https://app.t3.codes/threads/local/rev-42'],
			['ENG-42', 'https://linear.app/acme/issue/ENG-42'],
			['Case', '#/issue/rev-42'],
			['On GitHub', 'https://github.com/acme/app/pull/42#r']
		])
	})

	test('Factory Board queueRow keeps PR, Linear, and T3 links visible on Needs you rows', () => {
		const { ctx } = loadCockpitUi()
		const item = {
			id: 'f-1', repo: 'acme/app', title: 'Fix billing retry', pipeline: 'resolve', stage: 'resolve',
			source: 'https://linear.app/acme/issue/NINJ-501', prUrl: 'https://github.com/acme/app/pull/88',
			additionalPrUrls: ['https://github.com/acme/app/pull/89'], relatedThreads: [{ title: 'Release', link: 't3-thread://v2/local/release' }],
			ticketContext: { finding: 'Confirmed two retries', held: 'Refunding the second charge' },
			threadLink: 't3-thread://v2/local/f-1', needsYou: true, updatedAt: Date.now() - 10_000,
			decisions: [{ id: 'd1', kind: 'question', question: 'Ship hotfix?', answer: null, supersededBy: null }],
			derived: { tone: 'warn', group: 'needs', label: 'Decision needed', actionLabel: 'Answer' }
		}
		const row = ctx.queueRow(item) as FakeElement
		const hrefs = row.querySelectorAll('a').map((a) => a.getAttribute('href'))
		expect(hrefs).toContain('https://linear.app/acme/issue/NINJ-501')
		expect(hrefs).toContain('https://github.com/acme/app/pull/88')
		expect(hrefs).toContain('https://github.com/acme/app/pull/89')
		expect(hrefs).toContain('https://app.t3.codes/threads/local/release')
		expect(hrefs).toContain('https://app.t3.codes/threads/local/f-1')
		expect(row.querySelector('.q-act .primary')!.textContent).toContain('Answer in T3')
		expect(hrefs.filter((url) => url === item.prUrl)).toHaveLength(1)
		expect(row.textContent).toContain('Confirmed two retries')
		for (const q of ['#89', 'release', 'confirmed', 'refunding', 'ninj-501']) expect(ctx.matchesBoardSearch(item, q)).toBe(true)
		expect(ctx.matchesBoardSearch(item, '#90')).toBe(false)
		const request = ctx.queueRow({
			...item, decisions: [], requestThreadLink: 't3-thread://v2/local/f-1',
			derived: { ...item.derived, label: 'T3 request', actionLabel: 'Open request' }
		}) as FakeElement
		const primary = request.querySelector('.q-act .primary')!
		expect(primary.textContent).toBe('Open request')
		expect(primary.getAttribute('href')).toBe('https://app.t3.codes/threads/local/f-1')
		expect(request.querySelectorAll('a').filter((a) => a.getAttribute('href') === primary.getAttribute('href'))).toHaveLength(1)
		for (const patch of [{ threadGone: true }, { decisions: [{ ...item.decisions[0], kind: 'merge' }] },
			{ decisions: [{ ...item.decisions[0], answer: 'Yes', answeredVia: 'page', delivery: 'failed' }] }]) {
			const fallback = ctx.queueRow({ ...item, ...patch }) as FakeElement
			expect(fallback.querySelector('[data-dec-t3]')).toBeNull()
			expect(fallback.querySelector('.q-act .primary')!.getAttribute('href')).toBe('#/issue/f-1')
		}
	})
})
