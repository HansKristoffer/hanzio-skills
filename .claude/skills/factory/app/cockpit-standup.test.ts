import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { buildStandup, joinWorkItems, prAliasOf, resolveStandupWindow, type StandupResponse, type StoredSnoozeRecord } from './cockpit.ts'
import type { CockpitFollowedThread, CockpitLinearIssue, CockpitPr, FollowEvent, GitHubCockpitSnapshot, LinearCockpitSnapshot } from './cockpit-sources.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import type { T3CockpitSnapshot } from './t3mcp.ts'
import type { Workspace } from './workspaces.ts'

function sliceFn(source: string, name: string): string {
	const needle = `function ${name}(`
	const start = source.indexOf(needle)
	if (start < 0) throw new Error(`function ${name} not found`)
	let depth = 0
	let opened = false
	for (let i = start; i < source.length; i++) {
		const ch = source[i]
		if (ch === '{') {
			depth++
			opened = true
		} else if (ch === '}') {
			depth--
			if (opened && depth === 0) return source.slice(start, i + 1)
		}
	}
	throw new Error(`unclosed function ${name}`)
}

const TUE = Date.parse('2026-12-01T10:00:00Z') // Tuesday in Copenhagen

function makePr(over: Partial<CockpitPr> = {}): CockpitPr {
	const repo = over.repo ?? 'acme/app'
	const number = over.number ?? 101
	return {
		repo,
		defaultBranch: 'main',
		number,
		url: `https://github.com/${repo}/pull/${number}`,
		title: `PR ${number}`,
		bodyExcerpt: '',
		state: 'open',
		isDraft: false,
		baseRef: 'main',
		headRef: `feat/pr-${number}`,
		headOid: 'a'.repeat(40),
		createdAt: TUE - 5 * 3600_000,
		updatedAt: TUE - 2 * 3600_000,
		mergedAt: null,
		reviewDecision: 'REVIEW_REQUIRED',
		mergeStateStatus: 'BLOCKED',
		isInMergeQueue: false,
		viewerCanUpdateBranch: false,
		autoMergeEnabled: false,
		deleteBranchOnMerge: true,
		allowedMergeMethods: ['squash'],
		defaultMergeMethod: 'squash',
		mergeReadiness: 'blocked',
		mergeWarning: null,
		mergeBlockedReason: null,
		hasConflict: false,
		checksState: 'passing',
		failingChecks: [],
		requestedReviewers: ['person-1'],
		approvedBy: [],
		approvalComments: [],
		changesRequestedBy: [],
		dismissedApprovals: [],
		unresolvedHumanThreads: 0,
		latestHumanComment: null,
		linearIds: [],
		mentionedLinearIds: [],
		...over
	}
}

function makeLinear(over: Partial<CockpitLinearIssue> = {}): CockpitLinearIssue {
	const identifier = over.identifier ?? 'TEAM-1'
	return {
		id: `lin-${identifier}`,
		identifier,
		teamKey: 'TEAM',
		title: `Work ${identifier}`,
		url: `https://linear.app/acme/issue/${identifier}`,
		stateName: 'In Progress',
		stateType: 'started',
		priority: 'High',
		project: null,
		labels: [],
		assigneeName: 'person-0',
		assignedToMe: true,
		blockedBy: [],
		linkedPrUrls: [],
		updatedAt: TUE - 2 * 3600_000,
		...over
	}
}

const WS: Workspace = {
	id: 'ws_1',
	name: 'Core',
	repos: ['acme/app'],
	linearTeams: ['TEAM'],
	requireLinearOnPr: false,
	requireReviewToMerge: true,
	standupTime: '09:40',
	standupTimezone: 'Europe/Copenhagen'
}

describe('cockpit standup: windowing, ranking, caps, snooze visibility, and quiet day', () => {
	test('resolveStandupWindow selects 72h on Mondays and 24h on Tue-Sun using workspace/client TZ', () => {
		// Sunday 2026-11-29 23:30 UTC is already Monday 2026-11-30 00:30 CET in Europe/Copenhagen -> 72h!
		const sunLateUtc = Date.parse('2026-11-29T23:30:00Z')
		expect(resolveStandupWindow('auto', sunLateUtc, 'Europe/Copenhagen').hours).toBe(72)
		expect(resolveStandupWindow('auto', sunLateUtc, 'UTC').hours).toBe(24)
		expect(resolveStandupWindow('auto', TUE, 'Europe/Copenhagen').hours).toBe(24)
		expect(resolveStandupWindow('72h', TUE, 'Europe/Copenhagen').hours).toBe(72)
		expect(resolveStandupWindow('24h', sunLateUtc, 'Europe/Copenhagen').hours).toBe(24)
	})

	test('ranks stuck/ask items before experiments, keeps in-window snoozed work while dropping stale snoozed, caps 5+10+overflow, and lists unreachable machines', () => {
		const prs: CockpitPr[] = []
		const issues: CockpitLinearIssue[] = []

		// 18 items total so fullItems = 5, moreRows = 10, overflowCount = 3!
		// #1: Stuck/Ask item (overdue waiting + CI failing) -> MUST rank into top 5!
		prs.push(
			makePr({
				number: 100,
				title: 'TEAM-100 Stuck checkout bug',
				checksState: 'failing',
				failingChecks: ['ci/test'],
				linearIds: ['TEAM-100'],
				updatedAt: TUE - 36 * 3600_000 // outside 24h window -> gets ageLabel
			})
		)
		issues.push(makeLinear({ identifier: 'TEAM-100', title: 'Stuck checkout bug', updatedAt: TUE - 36 * 3600_000 }))

		// #2: Snoozed item that MOVED inside window -> MUST stay visible in Standup!
		prs.push(makePr({ number: 101, title: 'TEAM-101 Snoozed but moved today', linearIds: ['TEAM-101'], updatedAt: TUE - 3 * 3600_000 }))
		issues.push(makeLinear({ identifier: 'TEAM-101', title: 'Snoozed but moved today', updatedAt: TUE - 3 * 3600_000 }))

		// #3: Snoozed item that is STALE (outside 24h window) -> MUST be omitted from Standup!
		prs.push(makePr({ number: 102, title: 'TEAM-102 Stale snoozed noise', linearIds: ['TEAM-102'], updatedAt: TUE - 50 * 3600_000 }))
		issues.push(makeLinear({ identifier: 'TEAM-102', title: 'Stale snoozed noise', updatedAt: TUE - 50 * 3600_000 }))

		// #4: Idea/experiment draft PR (no Linear) moved 10m ago -> MUST rank BELOW Linear product work!
		prs.push(makePr({ number: 103, title: 'WIP experiment idea', isDraft: true, updatedAt: TUE - 600_000 }))

		// #5..#18: 14 in-window product PRs + 1 merged+Done PR (#200)
		for (let n = 110; n < 124; n++) {
			prs.push(makePr({ number: n, title: `TEAM-${n} feature`, linearIds: [`TEAM-${n}`], updatedAt: TUE - (n - 100) * 60_000 }))
			issues.push(makeLinear({ identifier: `TEAM-${n}`, title: `Feature ${n}`, updatedAt: TUE - (n - 100) * 60_000 }))
		}

		const mergedDonePr = makePr({
			number: 200,
			title: 'TEAM-200 already done',
			state: 'merged',
			mergedAt: TUE - 1800_000,
			updatedAt: TUE - 1800_000,
			linearIds: ['TEAM-200']
		})
		issues.push(makeLinear({ identifier: 'TEAM-200', title: 'Already shipped & done', stateName: 'Done', stateType: 'completed', updatedAt: TUE - 1800_000 }))

		const snoozes: StoredSnoozeRecord[] = [
			{
				aliasKey: 'linear:TEAM-101',
				groupId: 'snz_101',
				originalBucket: 'waiting',
				snoozedAt: TUE - 1000,
				untilAt: TUE + 7200_000,
				wakeOnActivity: true,
				wakeSnapshot: {},
				presetLabel: '2 hours',
				note: null,
				wokeAt: null,
				wokeReason: null,
				dismissedWokeAt: null
			},
			{
				aliasKey: 'linear:TEAM-102',
				groupId: 'snz_102',
				originalBucket: 'waiting',
				snoozedAt: TUE - 1000,
				untilAt: TUE + 7200_000,
				wakeOnActivity: true,
				wakeSnapshot: {},
				presetLabel: '2 hours',
				note: null,
				wokeAt: null,
				wokeReason: null,
				dismissedWokeAt: null
			}
		]

		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: TUE,
			error: null,
			login: 'person-0',
			rateRemaining: 4800,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs: prs,
			mergedPrs: [mergedDonePr],
			mentions: [],
			reviewsGiven: [{ repo: 'acme/app', number: 88, title: 'Peer PR', url: 'https://github.com/acme/app/pull/88', at: TUE - 3600_000 }],
			reviewHits: []
		}
		const linear: LinearCockpitSnapshot = {
			ok: true,
			connected: true,
			fetchedAt: TUE,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [{ id: 't1', key: 'TEAM', name: 'Core', states: [] }],
			issues,
			notifications: []
		}
		const t3: T3CockpitSnapshot = {
			ok: true,
			fetchedAt: TUE,
			error: null,
			environments: [
				{ id: 'local', label: 'Local', local: true, reachable: true, error: null },
				{ id: 'remote-1', label: 'Laptop B', local: false, reachable: false, error: 'Offline' }
			],
			threads: []
		}

		const cockpit = joinWorkItems({
			scope: { kind: 'workspace', id: WS.id },
			workspaces: [WS],
			github,
			linear,
			t3,
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes,
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: TUE
		})

		const st = buildStandup({ cockpit, github, linear, t3, windowMode: '24h', now: TUE })
		expect(st.fullItems).toHaveLength(5)
		expect(st.moreRows).toHaveLength(10)
		// 18 active items (excluding stale snoozed TEAM-102): 5 full + 10 more + 3 overflow!
		expect(st.overflowCount).toBe(3)
		// Stuck TEAM-100 is pinned #1 with ageLabel since it didn't move in 24h!
		expect(st.fullItems[0]!.key).toBe('linear:TEAM-100')
		expect(st.fullItems[0]!.ageLabel).toBe('1d')
		// Merged+Done TEAM-200 appears in top 5 as Merged!
		expect(st.fullItems.some((f) => f.key === 'linear:TEAM-200' && f.stateLabel === 'Merged')).toBe(true)
		// In-window snoozed TEAM-101 is included; stale snoozed TEAM-102 is excluded!
		const allKeys = [...st.fullItems.map((f) => f.key), ...st.moreRows.map((m) => m.key)]
		expect(allKeys).not.toContain('linear:TEAM-102')
		expect(st.stats.piecesOfWork).toBe(18)
		// Draft experiment #103 is NOT in top 5 ahead of Linear product work.
		expect(st.fullItems.some((f) => f.title === 'WIP experiment idea')).toBe(false)
		// Footer lists unreachable T3 machine & reviewsGiven!
		expect(st.footer.notChecked).toEqual(['Laptop B'])
		expect(st.footer.reviewsGiven).toHaveLength(1)

		// Verify page.html formatStandupCopy in vm sandbox.
		const html = readFileSync(join(import.meta.dir, 'page.html'), 'utf8')
		const ctx = vm.createContext({})
		vm.runInContext(sliceFn(html, 'formatStandupCopy'), ctx)
		const copy = (ctx.formatStandupCopy as (s: StandupResponse) => string)(st)
		expect(copy).toContain('**Standup (Last 24h):**')
		expect(copy).toContain('[TEAM-100](https://linear.app/acme/issue/TEAM-100)')
		expect(copy).toContain('[#100](https://github.com/acme/app/pull/100)')
		expect(copy).not.toContain('Did: In review: #100.')
		expect(copy).toContain('+3 more')
		expect(copy).toContain('Not checked: Laptop B')
	})

	test('quiet window yields 0 new headline and fallback next-issue in other', () => {
		const linear: LinearCockpitSnapshot = {
			ok: true,
			connected: true,
			fetchedAt: TUE,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [{ id: 't1', key: 'TEAM', name: 'Core', states: [] }],
			issues: [makeLinear({ identifier: 'TEAM-50', title: 'Next planned task', stateName: 'Todo', stateType: 'unstarted', updatedAt: TUE - 5 * 24 * 3600_000 })],
			notifications: []
		}
		const cockpit = joinWorkItems({
			scope: { kind: 'workspace', id: WS.id },
			workspaces: [WS],
			github: { ok: true, fetchedAt: TUE, error: null, login: 'person-0', rateRemaining: 4800, rateResetAt: null, reviewsTruncated: false, openPrs: [], mergedPrs: [], mentions: [], reviewsGiven: [], reviewHits: [] },
			linear,
			t3: null,
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: TUE
		})
		const st = buildStandup({ cockpit, github: null, linear, t3: null, windowMode: '24h', now: TUE })
		expect(st.fullItems).toHaveLength(0)
		expect(st.headline).toContain('0 new')
		expect(st.other.some((o) => o.kind === 'next-issue' && o.linkLabel === 'TEAM-50')).toBe(true)
	})

	test('followed threads that moved in the window are Other lines with their link, the ones addressed to him first', () => {
		const HOUR = 3600_000
		const event = (id: string, kind: FollowEvent['kind'], who: string, at: number): FollowEvent => ({ id, kind, who, at, excerpt: '', url: `https://github.com/acme/decisions/pull/1#${id}` })
		const thread = (number: number, events: FollowEvent[]): CockpitFollowedThread => ({
			alias: `pr:acme/decisions#${number}`,
			kind: 'pr',
			nodeId: `PR_${number}`,
			repo: 'acme/decisions',
			number,
			title: `Decision record ${number}`,
			url: `https://github.com/acme/decisions/pull/${number}`,
			author: 'author-1',
			state: 'open',
			head: null,
			viewerSubscription: 'SUBSCRIBED',
			myLastActivityAt: TUE - 4 * 24 * HOUR,
			myLatestReviewState: null,
			lastActivity: events[0] ? { who: events[0].who, at: events[0].at, byViewer: false } : null,
			events,
			updatedAt: events[0]?.at ?? TUE - 5 * 24 * HOUR,
			readAt: TUE
		})
		const threads = [
			thread(1, [event('c-ambient', 'comment', 'ben', TUE - HOUR)]),
			thread(2, [event('c-tag', 'mention', 'ana', TUE - 3 * HOUR)]),
			// Moved before the window.
			thread(3, [event('c-old', 'mention', 'ana', TUE - 3 * 24 * HOUR)]),
			// Moved in the window, but he has seen it.
			thread(4, [event('c-seen', 'mention', 'ana', TUE - 2 * HOUR)])
		]
		const follows = threads.map((t) => ({
			alias: t.alias,
			via: 'commented' as const,
			followedAt: TUE - 5 * 24 * HOUR,
			seenAt: t.number === 4 ? TUE - HOUR : 0,
			seenHeadOid: null,
			pushedEventAt: 0,
			mutedAt: null
		}))
		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: TUE,
			error: null,
			login: 'person-0',
			rateRemaining: 4800,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs: [],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: [],
			followed: threads
		}
		const cockpit = joinWorkItems({
			scope: { kind: 'all' },
			workspaces: [WS],
			github,
			linear: null,
			t3: null,
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			follows,
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: TUE
		})
		const st = buildStandup({ cockpit, github, linear: null, t3: null, windowMode: '24h', now: TUE })
		expect(st.other.filter((o) => o.kind === 'follow')).toEqual([
			{ kind: 'follow', text: 'Decision record 2 (ana mentioned you)', url: 'https://github.com/acme/decisions/pull/1#c-tag', linkLabel: '#2' },
			{ kind: 'follow', text: expect.stringMatching(/^Decision record 1 \(/), url: 'https://github.com/acme/decisions/pull/1#c-ambient', linkLabel: '#1' }
		])
	})
})

describe('cockpit standup: GET /api/cockpit/standup is read-only and supports auto/24h/72h', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = null
		lin = null
		t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('returns cold: true before refresh with zero mutations, then warm standup with 24h/72h toggle', async () => {
		lin = fakeLinearServer({ issues: [] })
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		h.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4799 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4798 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4797 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4796 }, search: { issueCount: 0, nodes: [] } } } }
		})

		const cold = await h.call('GET', '/api/cockpit/standup?window=auto&tz=Europe/Copenhagen')
		expect(cold.status).toBe(200)
		expect(cold.body.cold).toBe(true)
		expect(h.gh.calls()).toHaveLength(0)
		expect(lin.mutations()).toHaveLength(0)

		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const callsBefore = h.gh.calls().length
		const warm72 = await h.call('GET', '/api/cockpit/standup?window=72h&tz=Europe/Copenhagen')
		expect(warm72.status).toBe(200)
		expect(warm72.body.cold).toBe(false)
		expect(warm72.body.window.hours).toBe(72)
		expect(warm72.body.digestEnabled).toBe(false)
		expect(h.gh.calls().length).toBe(callsBefore)
		expect(lin.mutations()).toHaveLength(0)

		await h.call('PUT', '/api/cockpit/config', { digest: { enabled: true } })
		const withDigest = await h.call('GET', '/api/cockpit/standup?window=24h&tz=Europe/Copenhagen')
		expect(withDigest.body.digestEnabled).toBe(true)
	})
})
