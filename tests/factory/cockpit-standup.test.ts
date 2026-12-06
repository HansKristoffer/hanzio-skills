import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { buildStandup, prAliasOf, resolveStandupWindow, type StandupResponse, type StoredSnoozeRecord } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'
import type { CockpitFollowedThread, CockpitLinearIssue, CockpitPr, FollowEvent, GitHubCockpitSnapshot, LinearCockpitSnapshot } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import type { T3CockpitSnapshot } from '../../.claude/skills/factory/app/t3mcp.ts'
import type { Workspace } from '../../.claude/skills/factory/app/workspaces.ts'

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

describe('cockpit standup: 4-beat grouping, self-blocker filtering, window facts, partial merges, snooze visibility, and quiet day', () => {
	test('resolveStandupWindow selects 72h on Mondays and 24h on Tue-Sun using workspace/client TZ', () => {
		// Sunday 2026-11-29 23:30 UTC is already Monday 2026-11-30 00:30 CET in Europe/Copenhagen -> 72h!
		const sunLateUtc = Date.parse('2026-11-29T23:30:00Z')
		expect(resolveStandupWindow('auto', sunLateUtc, 'Europe/Copenhagen').hours).toBe(72)
		expect(resolveStandupWindow('auto', sunLateUtc, 'UTC').hours).toBe(24)
		expect(resolveStandupWindow('auto', TUE, 'Europe/Copenhagen').hours).toBe(24)
		expect(resolveStandupWindow('72h', TUE, 'Europe/Copenhagen').hours).toBe(72)
		expect(resolveStandupWindow('24h', sunLateUtc, 'Europe/Copenhagen').hours).toBe(24)
	})

	test('groups work into 4 standup beats with zero duplication, filters self-blockers, counts partial-stack merges, and formats copy', () => {
		const HOUR = 3600_000
		const openPrs: CockpitPr[] = [
			// 1. Stuck CI failing outside 24h -> Blocked with ageLabel.
			makePr({
				number: 100,
				title: 'TEAM-100 Stuck checkout bug',
				checksState: 'failing',
				failingChecks: ['ci/test'],
				linearIds: ['TEAM-100'],
				size: { additions: 120, deletions: 30, changedFiles: 4 },
				createdAt: TUE - 50 * HOUR,
				updatedAt: TUE - 36 * HOUR
			}),
			// 2. Overdue external review (>24h) -> Blocked with external Ask + copy nudge.
			makePr({
				number: 104,
				title: 'TEAM-104 Revert invoicing state',
				linearIds: ['TEAM-104'],
				requestedReviewers: ['team:pos'],
				createdAt: TUE - 30 * HOUR,
				updatedAt: TUE - 26 * HOUR
			}),
			// 3. Partial-stack open PR whose sibling #201 merged 2h ago -> Shipped with mergedPrs counted accurately!
			makePr({
				number: 202,
				title: 'TEAM-201 Follow-up layer in stack',
				linearIds: ['TEAM-201'],
				baseRef: 'feat/pr-201',
				headRef: 'feat/pr-202',
				createdAt: TUE - 3 * HOUR,
				updatedAt: TUE - HOUR
			}),
			// 4. Approved inside window and ready to merge -> Progressed with approval fact + Ready to merge.
			makePr({
				number: 105,
				title: 'TEAM-105 Export date filter',
				linearIds: ['TEAM-105'],
				reviewDecision: 'APPROVED',
				mergeStateStatus: 'CLEAN',
				approvedBy: [{ login: 'morten', at: TUE - 3 * HOUR }],
				createdAt: TUE - 48 * HOUR,
				updatedAt: TUE - 3 * HOUR
			}),
			// 5. Pushed commit inside window -> Progressed with commit headline fact.
			makePr({
				number: 106,
				title: 'TEAM-106 Drill-down drawer',
				isDraft: true,
				linearIds: ['TEAM-106'],
				createdAt: TUE - 40 * HOUR,
				updatedAt: TUE - HOUR,
				lastCommit: { committedAt: TUE - HOUR, headline: 'feat(admin): wire row click handler' }
			}),
			// 6. Snoozed item that MOVED inside window -> stays visible in Progressed!
			makePr({
				number: 101,
				title: 'TEAM-101 Snoozed but moved today',
				linearIds: ['TEAM-101'],
				createdAt: TUE - 3 * HOUR,
				updatedAt: TUE - 3 * HOUR
			}),
			// 7. Snoozed item that is STALE -> omitted completely!
			makePr({
				number: 102,
				title: 'TEAM-102 Stale snoozed noise',
				linearIds: ['TEAM-102'],
				createdAt: TUE - 60 * HOUR,
				updatedAt: TUE - 50 * HOUR
			}),
			// 8. Quiet draft stack with zero movement in 24h -> tucked into carriedOver (collapsed by default).
			makePr({
				number: 108,
				title: 'TEAM-108 Quiet draft stack',
				isDraft: true,
				linearIds: ['TEAM-108'],
				createdAt: TUE - 60 * HOUR,
				updatedAt: TUE - 48 * HOUR
			}),
			// 9. Ready-to-merge PR approved BEFORE the 24h window -> sits in upNextWork (not Done in 24h).
			makePr({
				number: 109,
				title: 'TEAM-109 Older ready PR',
				linearIds: ['TEAM-109'],
				reviewDecision: 'APPROVED',
				mergeStateStatus: 'CLEAN',
				approvedBy: [{ login: 'alice', at: TUE - 36 * HOUR }],
				createdAt: TUE - 50 * HOUR,
				updatedAt: TUE - 36 * HOUR
			})
		]

		const mergedPrs: CockpitPr[] = [
			// Full merged + Linear Done inside window -> Shipped.
			makePr({
				number: 200,
				title: 'TEAM-200 already done',
				state: 'merged',
				mergedAt: TUE - 1800_000,
				updatedAt: TUE - 1800_000,
				linearIds: ['TEAM-200']
			}),
			// Bottom PR of TEAM-201 merged inside window while #202 is still open -> partial-stack merge!
			makePr({
				number: 201,
				title: 'TEAM-201 base layer merged',
				state: 'merged',
				headRef: 'feat/pr-201',
				mergedAt: TUE - 2 * HOUR,
				updatedAt: TUE - 2 * HOUR,
				linearIds: ['TEAM-201']
			}),
			// Merged + Linear Done 40h ago -> omitted from 24h carriedOver & Now pickup, appears under Shipped in 72h!
			makePr({
				number: 203,
				title: 'TEAM-203 merged two days ago',
				state: 'merged',
				mergedAt: TUE - 40 * HOUR,
				updatedAt: TUE - 40 * HOUR,
				linearIds: ['TEAM-203']
			})
		]

		const issues: CockpitLinearIssue[] = [
			makeLinear({ identifier: 'TEAM-100', title: 'Stuck checkout bug', updatedAt: TUE - 36 * HOUR }),
			makeLinear({ identifier: 'TEAM-104', title: 'Revert invoicing state', updatedAt: TUE - 26 * HOUR }),
			makeLinear({ identifier: 'TEAM-105', title: 'Export date filter', updatedAt: TUE - 3 * HOUR }),
			makeLinear({ identifier: 'TEAM-106', title: 'Drill-down drawer', updatedAt: TUE - HOUR }),
			makeLinear({ identifier: 'TEAM-101', title: 'Snoozed but moved today', updatedAt: TUE - 3 * HOUR }),
			makeLinear({ identifier: 'TEAM-102', title: 'Stale snoozed noise', updatedAt: TUE - 50 * HOUR }),
			makeLinear({ identifier: 'TEAM-108', title: 'Quiet draft stack', updatedAt: TUE - 48 * HOUR }),
			makeLinear({ identifier: 'TEAM-109', title: 'Older ready PR', updatedAt: TUE - 36 * HOUR }),
			makeLinear({ identifier: 'TEAM-200', title: 'Already shipped & done', stateName: 'Done', stateType: 'completed', updatedAt: TUE - 1800_000, completedAt: TUE - 1800_000 }),
			makeLinear({ identifier: 'TEAM-201', title: 'Partial stack work', updatedAt: TUE - HOUR }),
			makeLinear({ identifier: 'TEAM-203', title: 'Merged two days ago', stateName: 'Done', stateType: 'completed', updatedAt: TUE - 40 * HOUR, completedAt: TUE - 40 * HOUR }),
			// PR-less Linear ticket completed inside window -> Shipped!
			makeLinear({ identifier: 'TEAM-205', title: 'PR-less production audit', stateName: 'Done', stateType: 'completed', updatedAt: TUE - 4 * HOUR, completedAt: TUE - 4 * HOUR }),
			// Self-blocked no-PR ticket (blocker TEAM-106 is assigned to viewer 'person-0') -> NO Ask, sits in upNextWork!
			makeLinear({
				identifier: 'TEAM-300',
				title: 'Order drawer actions',
				stateName: 'In Progress',
				stateType: 'started',
				updatedAt: TUE - 2 * HOUR,
				blockedBy: [{ identifier: 'TEAM-106', title: 'Drill-down drawer', url: 'https://linear.app/acme/issue/TEAM-106', stateName: 'In Progress', assigneeName: 'person-0' }]
			}),
			// Externally blocked ticket (blocker assigned to 'anna') -> Blocked with real external Ask!
			makeLinear({
				identifier: 'TEAM-301',
				title: 'Billing webhook handoff',
				stateName: 'In Progress',
				stateType: 'started',
				updatedAt: TUE - 5 * HOUR,
				blockedBy: [{ identifier: 'EXT-9', title: 'Stripe key rotation', url: 'https://linear.app/acme/issue/EXT-9', stateName: 'Todo', assigneeName: 'anna' }]
			})
		]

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
			openPrs,
			mergedPrs,
			mentions: [],
			reviewsGiven: [
				{
					repo: 'acme/app',
					number: 88,
					title: 'fix(billing): skip zero credit notes',
					url: 'https://github.com/acme/app/pull/88',
					at: TUE - 3600_000,
					author: 'anders',
					state: 'APPROVED'
				}
			],
			reviewHits: [
				{
					repo: 'acme/app',
					number: 95,
					url: 'https://github.com/acme/app/pull/95',
					title: 'feat(export): filter closed periods',
					author: 'kasper',
					baseRef: 'main',
					headRef: 'feat/export',
					headOid: 'b'.repeat(40),
					createdAt: TUE - 5 * HOUR,
					updatedAt: TUE - 2 * HOUR,
					additions: 80,
					deletions: 12,
					changedFiles: 3,
					checksState: 'passing',
					humanApprovals: [],
					humanReviewCount: 0,
					via: 'direct',
					asCodeOwner: false
				}
			]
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
			threads: [
				// Standalone utility thread with no PR / Linear issue -> tucked into scratchThreads!
				{
					environmentId: 'local',
					environmentLabel: 'Local',
					isLocal: true,
					threadId: 'th-util',
					projectId: 'p1',
					repo: 'acme/app',
					title: 'Run typecheck',
					link: 'https://app.t3.codes/threads/local/th-util',
					status: 'idle',
					running: false,
					settled: false,
					snoozed: false,
					pinned: false,
					blockedOnThreadWait: false,
					pendingBackgroundTasks: 0,
					pendingRequestCount: 0,
					branch: null,
					latestRunRequestedAt: TUE - 2 * HOUR,
					lastAssistantExcerpt: null,
					pullRequests: [],
					createdAt: TUE - 5 * HOUR,
					updatedAt: TUE - 2 * HOUR
				}
			]
		}

		const cockpit = joinCockpit({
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

		const st = buildStandup({ notes: [], cockpit, github, linear, t3, windowMode: '24h', now: TUE })
		const s = st.sections

		// 1. Blocked & to ask: TEAM-100 (CI fail), TEAM-104 (overdue team:pos review), TEAM-301 (external blocker anna).
		// TEAM-300 (self-blocked by person-0's TEAM-106) is NEVER in blocked and NEVER generates "Ask person-0"!
		expect(s.blocked.map((i) => i.key).sort()).toEqual(['linear:TEAM-100', 'linear:TEAM-104', 'linear:TEAM-301'])
		expect(s.blocked.find((i) => i.key === 'linear:TEAM-100')!.ageLabel).toBe('1d')
		const ask104 = s.blocked.find((i) => i.key === 'linear:TEAM-104')!.asks[0]!
		expect(ask104.who).toBe('team:pos')
		expect(ask104.nudgeText).toContain('@pos')
		const ask301 = s.blocked.find((i) => i.key === 'linear:TEAM-301')!.asks[0]!
		expect(ask301.who).toBe('anna')
		expect(ask301.question).toContain('EXT-9')
		expect(ask301.nudgeText).toContain('@anna')

		// 2. Shipped: full merge TEAM-200, partial-stack merge TEAM-201, and PR-less Linear completion TEAM-205!
		expect(s.shipped.map((i) => i.key)).toEqual(['linear:TEAM-200', 'linear:TEAM-205', 'linear:TEAM-201'])
		expect(st.stats.mergedPrs).toBe(2) // Both #200 AND partial-stack #201 counted!
		expect(s.shipped.find((i) => i.key === 'linear:TEAM-201')!.did).toContain('1 PR left in stack')

		// 3. Progressed: TEAM-105 (approved by @morten), TEAM-106 (pushed commit headline), and in-window snoozed TEAM-101.
		expect(s.progressed.map((i) => i.key)).toEqual(['linear:TEAM-105', 'linear:TEAM-101', 'linear:TEAM-106'])
		expect(s.progressed.find((i) => i.key === 'linear:TEAM-105')!.did).toContain('@morten')
		expect(s.progressed.find((i) => i.key === 'linear:TEAM-106')!.did).toContain('wire row click handler')

		// 4. Reviewed in window: preserves title, author, and verdict.
		expect(s.reviewed).toHaveLength(1)
		expect(s.reviewed[0]).toMatchObject({ number: 88, author: 'anders', state: 'APPROVED' })

		// 5. Up next: older ready-to-merge TEAM-109, self-blocked TEAM-300 (with ownPrerequisites), and direct review #95.
		expect(s.upNextWork.map((i) => i.key)).toEqual(['linear:TEAM-109', 'linear:TEAM-300'])
		expect(s.upNextWork.find((i) => i.key === 'linear:TEAM-300')!.ownPrerequisites).toEqual(['TEAM-106'])
		expect(s.upNextWork.find((i) => i.key === 'linear:TEAM-300')!.asks).toEqual([])
		expect(s.directReviews.map((r) => r.prs[0]?.number)).toEqual([95])

		// 6. Quiet carried-over stack & standalone scratch thread tucked cleanly away; stale snoozed TEAM-102 omitted!
		expect(s.carriedOver.map((i) => i.key)).toEqual(['linear:TEAM-108'])
		expect(s.scratchThreads.map((i) => i.title)).toEqual(['Run typecheck'])

		// Zero duplication across every work section! Stale snoozed TEAM-102 and 40h-old merged+done TEAM-203 stay out of 24h!
		const allWorkKeys = [...s.blocked, ...s.shipped, ...s.progressed, ...s.upNextWork, ...s.carriedOver, ...s.scratchThreads].map((i) => i.key)
		expect(new Set(allWorkKeys).size).toBe(allWorkKeys.length)
		expect(allWorkKeys).not.toContain('linear:TEAM-102')
		expect(allWorkKeys).not.toContain('linear:TEAM-203')
		expect(cockpit.buckets.pickup.some((w) => w.key === 'linear:TEAM-203')).toBe(false)

		// Stat tiles match sections 1-to-1!
		expect(st.stats.blocked).toBe(s.blocked.length)
		expect(st.stats.done).toBe(s.shipped.length + s.progressed.length)
		expect(st.stats.reviewed).toBe(s.reviewed.length)
		expect(st.stats.upNext).toBe(s.upNextWork.length + s.directReviews.length + s.follows.length)
		expect(st.footer.notChecked).toEqual(['Laptop B'])

		// Switching to 72h pulls 40h-old merged TEAM-203 into Shipped and quiet TEAM-108/TEAM-109 into Progressed!
		const st72 = buildStandup({ notes: [], cockpit, github, linear, t3, windowMode: '72h', now: TUE })
		expect(st72.sections.shipped.some((i) => i.key === 'linear:TEAM-203')).toBe(true)
		expect(st72.sections.progressed.some((i) => i.key === 'linear:TEAM-108')).toBe(true)
		expect(st72.sections.progressed.some((i) => i.key === 'linear:TEAM-109')).toBe(true)
		expect(st72.sections.carriedOver).toHaveLength(0)

		// Verify page.html formatStandupCopy in vm sandbox.
		const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')
		const ctx = vm.createContext({})
		vm.runInContext(sliceFn(html, 'formatStandupCopy'), ctx)
		const copy = (ctx.formatStandupCopy as (s: StandupResponse) => string)(st)
		expect(copy).toContain('**Standup (Last 24h):**')
		expect(copy).toContain('**Blocked & to ask:**')
		expect(copy).toContain('Ask (team:pos):')
		expect(copy).not.toContain('Ask (person-0):')
		expect(copy).toContain('**Done (Last 24h):**')
		expect(copy).toContain('[TEAM-200](https://linear.app/acme/issue/TEAM-200)')
		expect(copy).toContain('**Reviewed:**')
		expect(copy).toContain('fix(billing): skip zero credit notes')
		expect(copy).toContain('**Up next:**')
		expect(copy).toContain('Review for @kasper')
		expect(copy).toContain('Not checked: Laptop B')
	})

	test('quiet window yields 0 new headline and promotes next unstarted Linear ticket into upNextWork', () => {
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
		const cockpit = joinCockpit({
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
		const st = buildStandup({ notes: [], cockpit, github: null, linear, t3: null, windowMode: '24h', now: TUE })
		expect(st.sections.blocked).toHaveLength(0)
		expect(st.sections.shipped).toHaveLength(0)
		expect(st.sections.progressed).toHaveLength(0)
		expect(st.headline).toContain('0 new')
		expect(st.sections.upNextWork.some((item) => item.linear?.identifier === 'TEAM-50')).toBe(true)
	})

	test('followed threads that moved in the window land in sections.follows with direct tags first', () => {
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
		const cockpit = joinCockpit({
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
		const st = buildStandup({ notes: [], cockpit, github, linear: null, t3: null, windowMode: '24h', now: TUE })
		expect(st.sections.follows).toEqual([
			expect.objectContaining({ title: 'Decision record 2', headline: 'ana mentioned you', url: 'https://github.com/acme/decisions/pull/1#c-tag', linkLabel: '#2', direct: true }),
			expect.objectContaining({ title: 'Decision record 1', url: 'https://github.com/acme/decisions/pull/1#c-ambient', linkLabel: '#1', direct: false })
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
