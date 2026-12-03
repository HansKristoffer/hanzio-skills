import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'

const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')

function slice(from: string, to: string) {
	const start = html.indexOf(from)
	const end = html.indexOf(to, start)
	expect(start).toBeGreaterThan(-1)
	expect(end).toBeGreaterThan(start)
	return html.slice(start, end)
}

function loadCockpitUi(opts: { hash?: string; embed?: boolean; repoScope?: string } = {}) {
	const posted: unknown[] = []
	const ctx: Record<string, unknown> = {
		EMBED: opts.embed ?? false,
		repoScope: opts.repoScope ?? '',
		sseConnected: true,
		currentIssueData: null,
		board: { open: 2, needsYou: 1, needsByRepo: {} },
		location: { hash: opts.hash ?? '#/' },
		knownRepoList: () => ['acme/app'],
		postParent: (msg: unknown) => posted.push(msg)
	}
	const code = [
		slice('// ---- Cockpit pure helpers ----', '// ---- End Cockpit pure helpers ----'),
		'function route() { return cockpitRoute(location.hash) }',
		slice('function notifyHostState() {', 'let lastBoardJson =')
	].join('\n\n')
	vm.runInNewContext(code, ctx)
	return { ctx: ctx as Record<string, any>, posted }
}

describe('page.html Cockpit pure helpers and routing', () => {
	test('cockpitRoute maps hash routes cleanly to Cockpit lenses, Factory board, and Dashboard', () => {
		const { ctx } = loadCockpitUi()
		expect(ctx.cockpitRoute('')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/cockpit')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'now' })
		expect(ctx.cockpitRoute('#/reviews')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'reviews' })
		expect(ctx.cockpitRoute('#/standup')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'standup' })
		expect(ctx.cockpitRoute('#/following')).toEqual({ page: 'cockpit', id: null, tab: 'overview', lens: 'following' })
		expect(ctx.cockpitRoute('#/board')).toEqual({ page: 'board', id: null, tab: 'overview', lens: 'factory' })
		expect(ctx.cockpitRoute('#/dashboard')).toEqual({ page: 'dashboard', id: null, tab: 'overview', lens: null })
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

		expect(ctx.cleanCockpitTitle('feat(admin): store approval status (ADMIN-2236)', 'ADMIN-2236')).toBe('feat(admin): store approval status')
		expect(ctx.cleanCockpitTitle('fix(api): guard id [admin-2381]', 'ADMIN-2381')).toBe('fix(api): guard id')
		expect(ctx.cleanCockpitTitle('feat(admin): relate to (ADMIN-9999)', 'ADMIN-2236')).toBe('feat(admin): relate to (ADMIN-9999)')
		expect(ctx.cleanCockpitTitle('(ADMIN-2236)', 'ADMIN-2236')).toBe('(ADMIN-2236)')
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
		const ctx = vm.createContext({})
		vm.runInContext(slice('function stackLayerStatus(p, prs = []) {', '\nfunction renderPrDiff('), ctx)
		const base = { repo: 'acme/app', number: 101, headRef: 'feat-a', baseRef: 'main', state: 'approved', mergeReadiness: 'ready' }
		const layer = { repo: 'acme/app', number: 102, headRef: 'feat-b', baseRef: 'feat-a', state: 'approved', mergeReadiness: 'waiting-on-base', failingChecks: [] }
		expect(ctx.stackLayerStatus(layer, [base, layer])).toEqual({ text: 'Approved · merge #101 first', tone: 'ok' })
		expect(ctx.stackLayerStatus(layer, [layer])).toEqual({ text: 'Approved · waits on base PR', tone: 'ok' })
		expect(ctx.stackLayerStatus({ ...layer, state: 'review' }, [base, layer])).toEqual({ text: 'In review', tone: '' })
		expect(ctx.stackLayerStatus({ ...layer, checksState: 'failing' }, [base, layer])).toEqual({ text: 'CI failing', tone: 'bad' })
	})

	test('formatCockpitNudge produces direct, linked review nudges and wrap-up updates', () => {
		const start = html.indexOf('function formatCockpitNudge(')
		const end = html.indexOf('\nfunction openCreateLinkLinearModal(')
		expect(start).toBeGreaterThan(-1)
		expect(end).toBeGreaterThan(start)
		const ctx = vm.createContext({})
		vm.runInContext(html.slice(start, end), ctx)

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

	test('cockpitOldestSourceAt and cockpitContentSignature track real source staleness and ignore generatedAt ticks', () => {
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

		const base = {
			scope: '',
			cold: false,
			refreshing: false,
			generatedAt: 1000,
			counts: { react: 1, wrapup: 0, motion: 0, waiting: 0, pickup: 0, snoozed: 0, teamReviews: 0, directReviews: 0, ownTeamReviews: 0, crossTeamReviews: 0, untaggedReviews: 0, missingLinear: 0 },
			sources: { github: { ok: true, fetchedAt: 900, error: null }, linear: { connected: false, ok: true, fetchedAt: null, error: null }, t3: { ok: true, fetchedAt: 950, error: null, environments: [] } },
			buckets: {
				react: [{ key: 'pr:acme/app#1', bucket: 'react', tone: 'ok', title: 'Ship it', nextStep: 'Merge', updatedAt: 800, reasons: ['ready-to-merge'], prs: [{ number: 1, state: 'approved', mergeReadiness: 'ready' }], threads: [] }],
				wrapup: [],
				motion: [],
				waiting: [],
				pickup: []
			},
			snoozed: [],
			reviewQueue: [],
			inbox: []
		}
		const sameContentLaterTick = { ...base, generatedAt: 99999 }
		expect(ctx.cockpitContentSignature(base)).toBe(ctx.cockpitContentSignature(sameContentLaterTick))

		const withUpdatedThread = {
			...base,
			buckets: {
				...base.buckets,
				react: [{ ...base.buckets.react[0], threads: [{ threadId: 't1', running: true, link: 'https://app.t3.codes/threads/e/t1' }] }]
			}
		}
		expect(ctx.cockpitContentSignature(base)).not.toBe(ctx.cockpitContentSignature(withUpdatedThread))

		const revBase = {
			key: 'rev:acme/app#7',
			origin: 'direct',
			title: 'Review me',
			author: 'alice',
			checksState: 'passing',
			humanApprovals: [],
			prs: [{ number: 7, state: 'review' }],
			note: null
		}
		const withReview = { ...base, reviewQueue: [revBase] }
		const withReviewNote = { ...base, reviewQueue: [{ ...revBase, note: { body: 'Check migration', updatedAt: 5000, updatedBy: 'you' } }] }
		expect(ctx.cockpitContentSignature(withReview)).not.toBe(ctx.cockpitContentSignature(withReviewNote))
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
	type El = { tag: string; attrs: Record<string, unknown>; text: string; kids: El[] }
	function loadRowUi() {
		const ctx: Record<string, unknown> = {
			h: (tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) => {
				const el: El & { classList: { add: () => void }; setAttribute: (k: string, v: string) => void; getAttribute: (k: string) => unknown } = {
					tag,
					attrs: { ...attrs },
					text: children.flat().filter((c) => typeof c === 'string').join(''),
					kids: children.flat().filter((c): c is El => !!c && typeof c === 'object'),
					classList: { add: () => {} },
					setAttribute: (k: string, v: string) => { el.attrs[k] = v },
					getAttribute: (k: string) => el.attrs[k]
				}
				return el
			},
			icon: () => null,
			isUrl: (u: unknown) => typeof u === 'string' && /^https?:\/\//i.test(u),
			repoShort: (r: string) => (r ? r.split('/').pop() : ''),
			cockpitBusyKeys: new Set(),
			cockpitState: { expandedStacks: new Set() },
			buildCockpitSnoozeButton: () => null,
			quickStartCockpitT3: () => {},
			renderRowOverflowMenu: () => null
		}
		const code = [
			slice('// ---- Cockpit pure helpers ----', '// ---- End Cockpit pure helpers ----'),
			html.match(/const isThreadUrl = .*\n/)![0],
			slice('function cockpitOpenableThreads(item) {', 'function resolveCockpitRepo('),
			slice("// The row's T3 thread button:", 'function closeCockpitPopovers('),
			slice("/** A row's actions:", '/** Secondary link to the factory issue'),
			slice("/** Secondary link to the factory issue", 'function renderRowOverflowMenu('),
			slice("/** A work item row's thread tags:", 'function buildCockpitRowActions(item, openIssueBtn) {'),
			slice('function buildCockpitRowActions(item, openIssueBtn) {', 'async function unsnoozeCockpitItem('),
			slice('function buildCockpitLaunchAction(item) {', 'function openCockpitSteerModal('),
			slice('// Inline Linear ticket prefix', 'function stackLayerStatus(')
		].join('\n\n')
		vm.runInNewContext(code, ctx)
		return ctx as Record<string, any>
	}
	const rowDefaults = { snooze: null, missingLinear: null, waitingOn: null, linear: null, factoryIssueId: null, note: null }
	function rowActions(item: Record<string, unknown>): El[] {
		const top = (loadRowUi().buildCockpitRowActions as (item: unknown, btn: unknown) => El[])({ ...rowDefaults, ...item }, null)
		// Look inside the icon tray too.
		return top.flatMap((el) => [el, ...el.kids])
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
		expect(ctx.followingSig(f)).not.toBe(ctx.followingSig({ ...f, unseenCount: 0 }))
		// A redraw follows the Following list.
		const base = { counts: {}, sources: {}, buckets: {}, reviewQueue: [], following: [f] }
		expect(ctx.cockpitContentSignature(base)).not.toBe(ctx.cockpitContentSignature({ ...base, following: [] }))
	})

	test('the icon tray holds only snooze and more: the thread and note moved to the row tags', () => {
		const actions = rowActions({ key: 'pr:acme/app#106', bucket: 'react', prs: [draftPr], threads: [] })
		expect(actions.some((a) => String(a.attrs['aria-label'] ?? '').includes('T3 thread'))).toBe(false)
	})

	test('a work row tags its threads, or Start T3 thread when it has none and the primary button does not start one', () => {
		const ui = loadRowUi()
		const [start] = ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [] }) as El[]
		expect(start.text).toBe('Start T3 thread')
		expect(start.attrs.class).toContain('ck-act-chip')
		expect(start.attrs['data-tip']).toBe('Start T3 thread on branch t3/idea')
		const [open, ...rest] = ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [thread] }) as El[]
		expect(open.attrs.href).toBe(thread.link)
		expect(open.attrs.class).toContain('ck-live-chip')
		expect(open.text).toBe('Idea')
		expect(rest).toEqual([])
		expect(ui.renderWorkThreadChips({ ...rowDefaults, key: 'k', prs: [draftPr], threads: [] }, { allowStart: false })).toEqual([])
	})

	test('a review row tags its PR thread when there is one, otherwise Start T3 thread', () => {
		const ui = loadRowUi()
		const open = ui.renderReviewThreadChip({ key: 'r', prs: [{ ...draftPr, threadLink: thread.link }] }) as El
		expect(open.attrs.href).toBe(thread.link)
		expect(open.attrs.class).toContain('ck-live-chip')
		expect(open.text).toBe('T3 thread')
		const start = ui.renderReviewThreadChip({ key: 'r', prs: [draftPr] }) as El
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
		const mkPr = (n: number, state = 'review') => ({ repo: 'acme/kanpla', number: n, state, url: `https://github.com/acme/kanpla/pull/${n}` })

		const singleHiddenRepo = ui.renderPrStack([mkPr(11057)], null, { showRepo: false }) as El
		expect(singleHiddenRepo.kids[0].text).toBe('#11057')
		const singleShownRepo = ui.renderPrStack([mkPr(11057)], null, { showRepo: true }) as El
		expect(singleShownRepo.kids[0].text).toBe('kanpla#11057')

		const three = ui.renderPrStack([mkPr(1, 'approved'), mkPr(2), mkPr(3)], 'k3') as El
		const threePrLinks = three.kids.filter((k) => k.tag === 'a')
		expect(threePrLinks.map((a) => a.text)).toEqual(['#1', '#2', '#3'])

		const four = ui.renderPrStack([mkPr(10988, 'approved'), mkPr(10990, 'approved'), mkPr(10991), mkPr(10992)], 'k4') as El
		const fourPrLinks = four.kids.filter((k) => k.tag === 'a')
		expect(fourPrLinks.map((a) => a.text)).toEqual(['#10988', '', '', '#10992'])
		expect(fourPrLinks[1].attrs.class).toContain('dot-only')
		expect(fourPrLinks[1].attrs['data-tip']).toContain('#10990')
		expect(fourPrLinks[2].attrs.href).toBe('https://github.com/acme/kanpla/pull/10991')

		const compactThree = ui.renderPrStack([mkPr(1), mkPr(2), mkPr(3)], null, { compact: true }) as El
		expect(compactThree.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#1', '', '#3'])

		const compactSeven = ui.renderPrStack([11045, 11046, 11047, 11048, 11049, 11050, 11066].map((n) => mkPr(n)), null, { compact: true }) as El
		expect(compactSeven.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#11045', '#11066'])
		const moreBadge = compactSeven.kids.find((k) => k.attrs.class === 'ck-stack-more')!
		expect(moreBadge.text).toBe('+5')
		expect(moreBadge.attrs['data-tip']).toContain('5 more PRs')

		const desktopSix = ui.renderPrStack([1, 2, 3, 4, 5, 6].map((n) => mkPr(n)), 'k6') as El
		expect(desktopSix.kids.filter((k) => k.tag === 'a').map((a) => a.text)).toEqual(['#1', '#6'])
		expect(desktopSix.kids.find((k) => k.attrs.class === 'ck-stack-more')!.text).toBe('+4')
	})

	test('renderLinearId, renderSizeCol, and renderCockpitSubhead format inline tickets, diff columns, and sub-headers', () => {
		const ui = loadRowUi()
		const linked = ui.renderLinearId('ADMIN-2041', 'https://linear.app/acme/issue/ADMIN-2041') as El
		expect(linked.tag).toBe('a')
		expect(linked.text).toBe('ADMIN-2041')
		expect(ui.renderLinearId(null, null)).toBeNull()

		const quick = ui.renderSizeCol({ additions: 22, deletions: 3, changedFiles: 1 }, { showQuick: true }) as El
		expect(quick.kids[0].kids.map((k) => k.text)).toEqual(['+22', '-3'])
		expect(quick.kids[1].text).toBe('1f · Quick')
		expect(quick.kids[1].attrs.class).toContain('quick')

		const large = ui.renderSizeCol({ additions: 718, deletions: 193, changedFiles: 31 }, { showQuick: true }) as El
		expect(large.kids[1].text).toBe('31 files')
		expect(large.kids[1].attrs.class).not.toContain('quick')

		const withAge = ui.renderSizeCol({ additions: 3478, deletions: 66, changedFiles: 62 }, { ageNode: '47m ago' }) as El
		expect(withAge.kids[1].text).toBe('62f · 47m ago')
		const ageOnly = ui.renderSizeCol(null, { ageNode: '10m ago' }) as El
		expect(ageOnly.kids[0].text).toBe('10m ago')

		const firstHead = ui.renderCockpitSubhead({ label: 'Ready to merge', count: 2, statusLabel: 'Status' }) as El
		expect(firstHead.kids.map((k) => k.text)).toContain('Diff')
		expect(firstHead.kids.map((k) => k.text)).toContain('Status')

		const nextHead = ui.renderCockpitSubhead({ label: 'Reviews', count: 6, showCols: false }) as El
		expect(nextHead.kids.map((k) => k.text)).not.toContain('Diff')
		expect(nextHead.kids.map((k) => k.text)).not.toContain('Status')
	})

	test('Standup rows render inline Linear ID, non-duplicated window fact, amber ask callout with Copy nudge, and verdict-only reviewed rows', () => {
		const ctx: Record<string, unknown> = {
			h: (tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) => {
				const flat = children.flat()
				const el: El & { classList: { add: () => void }; setAttribute: (k: string, v: string) => void; getAttribute: (k: string) => unknown } = {
					tag,
					attrs: { ...attrs },
					text: flat.filter((c) => typeof c === 'string').join(''),
					kids: flat.filter((c): c is El => !!c && typeof c === 'object'),
					classList: { add: () => {} },
					setAttribute: (k: string, v: string) => { el.attrs[k] = v },
					getAttribute: (k: string) => el.attrs[k]
				}
				return el
			},
			icon: () => null,
			isUrl: (u: unknown) => typeof u === 'string' && /^https?:\/\//i.test(u),
			repoShort: (r: string) => (r ? r.split('/').pop() : ''),
			when: () => '3h ago',
			cockpitBusyKeys: new Set(),
			cockpitState: { expandedStacks: new Set() },
			noteEdit: null,
			copyText: () => {},
			renderOwnNote: () => null,
			buildCockpitNoteChip: () => ({ tag: 'button', attrs: { class: 'chip ck-act-chip' }, text: 'Add note', kids: [] }),
			renderStackLayers: () => null
		}
		const code = [
			slice('// ---- Cockpit pure helpers ----', '// ---- End Cockpit pure helpers ----'),
			html.match(/const isThreadUrl = .*\n/)![0],
			slice("/** Secondary link to the factory issue", 'function renderRowOverflowMenu('),
			slice('// Inline Linear ticket prefix', 'function stackLayerStatus('),
			slice('function joinCockpitMeta(', 'function renderWorkItemRow('),
			slice('function renderStandupSubhead(', 'function renderStandupSection(')
		].join('\n\n')
		vm.runInNewContext(code, ctx)

		const collect = (node: El | null): El[] => (node ? [node, ...node.kids.flatMap(collect)] : [])
		const workRow = (ctx.renderStandupWorkRow as (item: unknown) => El)({
			key: 'linear:ADMIN-1447',
			aliases: ['linear:ADMIN-1447'],
			repo: 'kanpla/kanpla',
			title: 'Move an order back out of Ready for invoicing (ADMIN-1447)',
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
			linear: { identifier: 'ADMIN-1447', url: 'https://linear.app/kanpla/issue/ADMIN-1447', stateName: 'In Review' },
			prs: [
				{ repo: 'kanpla/kanpla', number: 11004, url: 'https://github.com/kanpla/kanpla/pull/11004', state: 'review', mergeReadiness: 'blocked' },
				{ repo: 'kanpla/kanpla', number: 11005, url: 'https://github.com/kanpla/kanpla/pull/11005', state: 'review', mergeReadiness: 'waiting-on-base' }
			],
			size: { additions: 284, deletions: 41, changedFiles: 6 },
			thread: null,
			factoryIssueId: null,
			factoryStage: null,
			note: null
		})

		const all = collect(workRow)
		expect(workRow.attrs.class).toContain('ck-su-row')
		expect(workRow.attrs.class).toContain('t-warn')
		// Linear ID prefix + duplicate suffix stripped from title.
		expect(all.some((e) => e.attrs.class === 'ck-id-link' && e.text === 'ADMIN-1447')).toBe(true)
		expect(all.find((e) => String(e.attrs.class ?? '').split(' ').includes('ck-title'))!.text).toBe('Move an order back out of Ready for invoicing')
		// Fact strips repeated leading verb ("Opened 3h ago: #11005 (2 in stack)", never "Opened 3h ago: Opened #11005").
		const fact = all.find((e) => e.attrs.class === 'ck-su-fact')!
		expect(fact.text).toBe('#11005 (2 in stack)')
		expect(fact.kids[0]!.text).toBe('Opened 3h ago: ')
		// Ask uses amber .ck-su-ask (never green .ck-note) with Copy nudge button.
		const ask = all.find((e) => e.attrs.class === 'ck-su-ask')!
		expect(ask).toBeDefined()
		expect(all.some((e) => e.attrs.class === 'ck-note')).toBe(false)
		expect(collect(ask).some((e) => e.tag === 'button' && e.text === 'Copy nudge')).toBe(true)
		// Stack drawer toggle is wired on multi-PR standup rows.
		expect(all.some((e) => String(e.attrs.class ?? '').includes('ck-stack-toggle') && e.text.includes('2 PRs'))).toBe(true)

		// Reviewed row shows verdict once in the right column, never duplicated as a left tag.
		const revRow = (ctx.renderStandupReviewGivenRow as (rg: unknown) => El)({
			repo: 'kanpla/kanpla',
			number: 11088,
			title: 'fix(invoicing): skip zero credit notes',
			url: 'https://github.com/kanpla/kanpla/pull/11088',
			at: Date.now() - 3600_000,
			author: 'anders',
			state: 'APPROVED'
		})
		const revAll = collect(revRow)
		expect(revAll.filter((e) => e.text === 'Approved')).toHaveLength(1)
		expect(revAll.some((e) => e.text === '@anders')).toBe(true)
	})
})

describe('snooze popover', () => {
	test('preset hints land where the service resolves them: tomorrow is the next day, next week the coming Monday', () => {
		const ctx: Record<string, any> = {}
		vm.runInNewContext(slice('function snoozePresetHints(', '// One snooze popover for the page.'), ctx)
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
		const ctx: Record<string, any> = {
			repoScope: '',
			cockpitInflight: null,
			cockpitRefetchTimer: null,
			cockpitLastReloadAt: 0,
			cockpitReadSeq: 0,
			cockpitShownSeq: 0,
			cockpitState: { data: { rows: 'old' }, scope: '', etag: '', contentKey: 'old', rev: 0, coldTriggered: false, staleTriggeredAt: 0 },
			window: { __boot: null },
			board: {},
			main: { firstElementChild: null },
			COCKPIT_POLL_MS: 120_000,
			clearTimeout: () => {},
			browserTimezone: () => 'UTC',
			readStore: () => '',
			fetch: () => new Promise((resolve) => answers.push((body) => resolve({ status: 200, headers: { get: () => '' }, body }))),
			readJsonResponse: async (res: { body: unknown }) => res.body,
			cockpitContentSignature: (d: { rows: string }) => d.rows,
			cockpitOldestSourceAgeMs: () => 0,
			scheduleSessionWrite: () => {},
			cockpitCacheKey: () => 'k',
			route: () => ({ page: 'cockpit' }),
			drawCockpit: () => draws.push(ctx.cockpitState.data.rows),
			drawSidebar: () => {}
		}
		vm.createContext(ctx)
		vm.runInContext(`${slice('async function loadCockpit(', '\nfunction scheduleCockpitRefetch')}\nthis.loadCockpit = loadCockpit`, ctx)
		const older = ctx.loadCockpit({ force: true })
		const newer = ctx.loadCockpit({ force: true })
		answers[1]!({ rows: 'after submit' })
		await newer
		answers[0]!({ rows: 'before submit' })
		await older
		expect(ctx.cockpitState.data).toEqual({ rows: 'after submit' })
		expect(draws).toEqual(['after submit'])
	})
})
