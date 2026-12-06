import { afterEach, describe, expect, test } from 'bun:test'
import {
	buildWakeSnapshot,
	evaluateSnoozeWakes,
	prAliasOf,
	resolveSnoozePreset,
	zonedParts,
	type CockpitFactoryIssue,
	type CockpitResponse,
	type StoredSnoozeRecord
} from '../../.claude/skills/factory/app/cockpit.ts'
import type { CockpitLinearIssue, CockpitPr, CockpitReviewSearchHit, GitHubCockpitSnapshot, LinearCockpitSnapshot } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import { pickToStart, type ReviewItem } from '../../.claude/skills/factory/app/review-intake.ts'
import type { T3CockpitSnapshot } from '../../.claude/skills/factory/app/t3mcp.ts'

const NOW = Date.parse('2026-12-02T12:00:00Z')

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
		createdAt: NOW - 3600_000,
		updatedAt: NOW - 1000_000,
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
	return {
		id: 'lin-101',
		identifier: 'TEAM-101',
		teamKey: 'TEAM',
		title: 'Checkout refactor',
		url: 'https://linear.app/acme/issue/TEAM-101',
		stateName: 'In Progress',
		stateType: 'started',
		priority: 'High',
		project: null,
		labels: [],
		assigneeName: 'person-0',
		assignedToMe: true,
		blockedBy: [],
		linkedPrUrls: [],
		updatedAt: NOW - 1000_000,
		...over
	}
}

describe('cockpit snooze: resolveSnoozePreset DST & timezone math', () => {
	test('computes 2h, tomorrow 09:00 across spring/autumn Europe/Copenhagen DST, next-week (Monday -> +7d), and until-activity', () => {
		const twoH = resolveSnoozePreset('2h', NOW, 'Europe/Copenhagen')
		expect(twoH.untilAt).toBe(NOW + 2 * 3600_000)
		expect(twoH.label).toBe('2 hours')

		const untilAct = resolveSnoozePreset('until-activity', NOW, 'Europe/Copenhagen')
		expect(untilAct.untilAt).toBeNull()
		expect(untilAct.label).toBe('Until activity')

		// Spring DST transition in Europe/Copenhagen: Sunday 2026-03-29 shifts CET (+1) -> CEST (+2) at 02:00.
		const satBeforeSpring = Date.parse('2026-03-28T14:00:00Z') // 15:00 CET
		const springTomorrow = resolveSnoozePreset('tomorrow', satBeforeSpring, 'Europe/Copenhagen')
		expect(springTomorrow.untilAt).toBe(Date.parse('2026-03-29T07:00:00Z')) // 09:00 CEST (+2)
		const sp = zonedParts(springTomorrow.untilAt!, 'Europe/Copenhagen')
		expect([sp.year, sp.month, sp.day, sp.hour, sp.minute]).toEqual([2026, 3, 29, 9, 0])

		// Autumn DST transition in Europe/Copenhagen: Sunday 2026-10-25 shifts CEST (+2) -> CET (+1) at 03:00.
		const satBeforeAutumn = Date.parse('2026-10-24T13:00:00Z') // 15:00 CEST
		const autumnTomorrow = resolveSnoozePreset('tomorrow', satBeforeAutumn, 'Europe/Copenhagen')
		expect(autumnTomorrow.untilAt).toBe(Date.parse('2026-10-25T08:00:00Z')) // 09:00 CET (+1)
		const ap = zonedParts(autumnTomorrow.untilAt!, 'Europe/Copenhagen')
		expect([ap.year, ap.month, ap.day, ap.hour, ap.minute]).toEqual([2026, 10, 25, 9, 0])

		// Monday -> next-week lands on +7d Monday 09:00.
		const mon = Date.parse('2026-11-30T10:00:00Z') // Monday in Copenhagen
		const monNextWeek = resolveSnoozePreset('next-week', mon, 'Europe/Copenhagen')
		expect(monNextWeek.untilAt).toBe(Date.parse('2026-12-07T08:00:00Z')) // Next Monday 09:00 CET

		// Friday -> next-week lands on +3d Monday 09:00.
		const fri = Date.parse('2026-12-04T10:00:00Z')
		const friNextWeek = resolveSnoozePreset('next-week', fri, 'Europe/Copenhagen')
		expect(friNextWeek.untilAt).toBe(Date.parse('2026-12-07T08:00:00Z'))

		// Client TZ fallback works even if process TZ is UTC (e.g. America/New_York EST = UTC-5 in December).
		const nyTomorrow = resolveSnoozePreset('tomorrow', Date.parse('2026-12-02T20:00:00Z'), 'America/New_York')
		expect(nyTomorrow.untilAt).toBe(Date.parse('2026-12-03T14:00:00Z')) // 09:00 EST
	})
})

describe('cockpit snooze: structured WakeSnapshot & rising-edge evaluateSnoozeWakes', () => {
	function makeStored(aliases: string[], snap: ReturnType<typeof buildWakeSnapshot>, over: Partial<StoredSnoozeRecord> = {}): StoredSnoozeRecord[] {
		return aliases.map((aliasKey) => ({
			aliasKey,
			groupId: over.groupId ?? 'snz_1',
			originalBucket: 'waiting',
			snoozedAt: NOW - 600_000,
			untilAt: NOW + 7200_000,
			wakeOnActivity: true,
			wakeSnapshot: snap,
			presetLabel: '2 hours',
			note: null,
			wokeAt: null,
			wokeReason: null,
			dismissedWokeAt: null,
			...over
		}))
	}

	test('wakes on exact rising edges and ignores UNKNOWN, outages, own pushes, and null pendingRequestCount', () => {
		const pr101 = makePr({ number: 101, mergeReadiness: 'blocked', headOid: '1'.repeat(40) })
		const lin101 = makeLinear({
			blockedBy: [{ identifier: 'TEAM-19', title: 'Schema', url: 'https://linear.app/acme/issue/TEAM-19', stateName: 'In Progress', assigneeName: 'person-2' }]
		})
		const t3Base: T3CockpitSnapshot = {
			ok: true,
			fetchedAt: NOW - 600_000,
			error: null,
			environments: [],
			threads: [
				{
					environmentId: 'local',
					environmentLabel: 'Local',
					isLocal: true,
					threadId: 'th-1',
					projectId: 'p1',
					repo: 'acme/app',
					title: 'TEAM-101 work',
					branch: 'feat/pr-101',
					link: 'http://localhost:3773/t/th-1',
					status: 'idle',
					running: false,
					settled: true,
					snoozed: false,
					pinned: false,
					updatedAt: NOW - 600_000,
					latestRunRequestedAt: NOW - 700_000,
					pendingRequestCount: null, // capped enrichment at snooze time!
					pendingBackgroundTasks: 0,
					blockedOnThreadWait: false,
					pullRequests: []
				}
			]
		}
		const ghBase: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: NOW - 600_000,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs: [pr101],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		}
		const linBase: LinearCockpitSnapshot = {
			ok: true,
			connected: true,
			fetchedAt: NOW - 600_000,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [],
			issues: [lin101],
			notifications: []
		}

		const aliases = ['linear:TEAM-101', prAliasOf('acme/app', 101), 'thread:local:th-1']
		const snap = buildWakeSnapshot(aliases, { github: ghBase, linear: linBase, t3: t3Base, factoryIssues: [] })
		expect(snap.t3?.pendingRequestCount).toBeUndefined()
		const stored = makeStored(aliases, snap)

		// 1. Own push (headOid changed on own PR) + UNKNOWN mergeStateStatus + capped T3 pendingRequestCount becoming 1 -> ZERO wake!
		const noWake = evaluateSnoozeWakes(
			stored,
			{
				github: { ...ghBase, fetchedAt: NOW, openPrs: [{ ...pr101, headOid: '2'.repeat(40), mergeStateStatus: 'UNKNOWN', mergeReadiness: 'ready' }] },
				linear: { ...linBase, fetchedAt: NOW },
				t3: { ...t3Base, fetchedAt: NOW, threads: [{ ...t3Base.threads[0]!, pendingRequestCount: 1 }] },
				factoryIssues: []
			},
			NOW
		)
		expect(noWake).toEqual([])

		// 2. Transient GitHub outage (ok: false) -> ZERO wake!
		const outageWake = evaluateSnoozeWakes(
			stored,
			{
				github: { ...ghBase, ok: false, error: '503' },
				linear: { ...linBase, fetchedAt: NOW },
				t3: { ...t3Base, fetchedAt: NOW },
				factoryIssues: []
			},
			NOW
		)
		expect(outageWake).toEqual([])

		// 3. PR becomes ready to merge -> wakes with exact reason.
		const readyWake = evaluateSnoozeWakes(
			stored,
			{
				github: {
					...ghBase,
					fetchedAt: NOW,
					openPrs: [{ ...pr101, mergeStateStatus: 'CLEAN', mergeReadiness: 'ready', approvedBy: [{ login: 'person-1', at: NOW }] }]
				},
				linear: linBase,
				t3: t3Base,
				factoryIssues: []
			},
			NOW
		)
		expect(readyWake).toEqual([{ groupId: 'snz_1', reason: 'Ready to merge #101', wokeAt: NOW }])

		// 4. New human approval while still partial -> wakes with 'New review from person-1'.
		const reviewWake = evaluateSnoozeWakes(
			stored,
			{
				github: {
					...ghBase,
					fetchedAt: NOW,
					openPrs: [{ ...pr101, mergeReadiness: 'partial-approval', approvedBy: [{ login: 'person-1', at: NOW }] }]
				},
				linear: linBase,
				t3: t3Base,
				factoryIssues: []
			},
			NOW
		)
		expect(reviewWake[0]?.reason).toBe('New review from person-1')

		// 5. Newly failing CI -> wakes with 'CI failed on #101'.
		const ciWake = evaluateSnoozeWakes(
			stored,
			{
				github: { ...ghBase, fetchedAt: NOW, openPrs: [{ ...pr101, checksState: 'failing', failingChecks: ['ci/unit'] }] },
				linear: linBase,
				t3: t3Base,
				factoryIssues: []
			},
			NOW
		)
		expect(ciWake[0]?.reason).toBe('CI failed on #101')

		// 6. Blocker resolved -> wakes with 'Blocker TEAM-19 done'.
		const blockerWake = evaluateSnoozeWakes(
			stored,
			{
				github: ghBase,
				linear: { ...linBase, fetchedAt: NOW, issues: [{ ...lin101, blockedBy: [] }] },
				t3: t3Base,
				factoryIssues: []
			},
			NOW
		)
		expect(blockerWake[0]?.reason).toBe('Blocker TEAM-19 done')

		// 7. T3 turn advanced -> wakes with 'T3 turn finished'.
		const t3Wake = evaluateSnoozeWakes(
			stored,
			{
				github: ghBase,
				linear: linBase,
				t3: { ...t3Base, fetchedAt: NOW, threads: [{ ...t3Base.threads[0]!, latestRunRequestedAt: NOW - 10_000 }] },
				factoryIssues: []
			},
			NOW
		)
		expect(t3Wake[0]?.reason).toBe('T3 turn finished')

		// 8. Timer expiry wakes even with wakeOnActivity: false.
		const timerStored = makeStored(aliases, snap, { untilAt: NOW - 1_000, wakeOnActivity: false })
		const timerWake = evaluateSnoozeWakes(timerStored, { github: ghBase, linear: linBase, t3: t3Base, factoryIssues: [] }, NOW)
		expect(timerWake[0]?.reason).toBe('Snooze timer ended')
	})

	test('wakes when a PR is opened for the snoozed work, never for one that predates the snooze', () => {
		const snoozedAt = NOW - 600_000
		const base = makePr({ number: 301, title: 'feat: drawer parts (TEAM-301)', linearIds: ['TEAM-301'], headRef: 'feat/team-301-parts', createdAt: snoozedAt - 60_000 })
		const gh = (openPrs: CockpitPr[]): GitHubCockpitSnapshot => ({
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs,
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		})
		const lin = (issues: CockpitLinearIssue[]): LinearCockpitSnapshot => ({
			ok: true,
			connected: true,
			fetchedAt: NOW,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [],
			issues,
			notifications: []
		})
		const wake = (stored: StoredSnoozeRecord[], openPrs: CockpitPr[], issues: CockpitLinearIssue[] = [], linearOk = true) =>
			evaluateSnoozeWakes(stored, { github: gh(openPrs), linear: { ...lin(issues), ok: linearOk }, t3: null, factoryIssues: [] }, NOW).map((w) => w.reason)

		// A Linear issue snoozed with no PR yet wakes on the first PR whose title names it (even when p.linearIds is empty on cold start).
		const issueOnly = makeStored(['linear:TEAM-302'], {}, { snoozedAt })
		const named = makePr({ number: 302, title: 'feat: drawer (TEAM-302)', linearIds: ['TEAM-302'], createdAt: snoozedAt + 60_000 })
		expect(wake(issueOnly, [named])).toEqual(['New PR #302'])
		expect(wake(issueOnly, [{ ...named, linearIds: [] }])).toEqual(['New PR #302'])
		// ... or one Linear attaches to it (only when Linear is fresh).
		const attached = makePr({ number: 303, title: 'feat: no id', createdAt: snoozedAt + 60_000 })
		expect(wake(issueOnly, [attached], [makeLinear({ identifier: 'TEAM-302', linkedPrUrls: [attached.url] })])).toEqual(['New PR #303'])
		expect(wake(issueOnly, [attached], [makeLinear({ identifier: 'TEAM-302', linkedPrUrls: [attached.url] })], false)).toEqual([])
		// A PR that was already open when the work was snoozed, or that names other work (even if cross-attached in Linear), wakes nothing.
		expect(wake(issueOnly, [{ ...named, createdAt: snoozedAt - 1 }])).toEqual([])
		const otherIssuePr = makePr({ number: 306, title: 'feat: shared (TEAM-999)', linearIds: ['TEAM-999'], createdAt: snoozedAt + 60_000 })
		expect(wake(issueOnly, [otherIssuePr])).toEqual([])
		expect(wake(issueOnly, [otherIssuePr], [makeLinear({ identifier: 'TEAM-302', linkedPrUrls: [otherIssuePr.url] })])).toEqual([])

		// A snoozed stack wakes when an untagged PR stacks on one of its PRs, never when a stacked PR belongs to a different Linear issue.
		const stack = makeStored([prAliasOf('acme/app', 301)], {}, { snoozedAt })
		const child = makePr({ number: 304, title: 'refactor: split it', baseRef: base.headRef, createdAt: snoozedAt + 60_000 })
		expect(wake(stack, [base, child])).toEqual(['New PR #304'])
		expect(wake(makeStored([prAliasOf('acme/app', 301)], {}, { snoozedAt, wakeOnActivity: false }), [base, child])).toEqual([])

		const nextIssueChild = makePr({
			number: 305,
			title: 'feat: next issue (TEAM-302)',
			linearIds: ['TEAM-302'],
			baseRef: base.headRef,
			createdAt: snoozedAt + 60_000
		})
		expect(wake(makeStored(['linear:TEAM-301', prAliasOf('acme/app', 301)], {}, { snoozedAt }), [base, nextIssueChild])).toEqual([])
		expect(wake(stack, [base, nextIssueChild])).toEqual([])

		// A legacy snooze group that still holds a moved PR does not wake TEAM-301 on activity for that PR.
		const legacyAliases = ['linear:TEAM-301', prAliasOf('acme/app', 301), prAliasOf('acme/app', 305)]
		const legacySnap = buildWakeSnapshot(legacyAliases, { github: gh([base, nextIssueChild]), linear: lin([]), t3: null, factoryIssues: [] })
		const legacyStored = makeStored(legacyAliases, legacySnap, { snoozedAt })
		const approvedMoved = { ...nextIssueChild, mergeStateStatus: 'CLEAN', mergeReadiness: 'ready' as const, approvedBy: [{ login: 'person-1', at: NOW }] }
		expect(wake(legacyStored, [base, approvedMoved])).toEqual([])
	})

	const ghOf = (over: Partial<GitHubCockpitSnapshot> = {}): GitHubCockpitSnapshot => ({
		ok: true,
		fetchedAt: NOW,
		error: null,
		login: 'person-0',
		rateRemaining: 4500,
		rateResetAt: null,
		reviewsTruncated: false,
		openPrs: [],
		mergedPrs: [],
		mentions: [],
		reviewsGiven: [],
		reviewHits: [],
		...over
	})

	test('wakes on a new factory decision or a review round ready to submit on the factory issue the snooze names', () => {
		const pr = makePr({ number: 401 })
		const issue = (over: Partial<CockpitFactoryIssue> = {}): CockpitFactoryIssue => ({
			id: 'iss-401',
			repo: 'acme/app',
			title: 'Build 401',
			pipeline: 'build',
			stage: 'implement',
			prUrl: null,
			prStackUrls: [pr.url],
			needsYou: false,
			running: true,
			actionLabel: null,
			openDecisionIds: ['d-old'],
			pendingReviewRoundIds: [],
			hasMergeDecision: false,
			mergeGateHeld: false,
			updatedAt: NOW,
			...over
		})
		const ctx = (factoryIssues: CockpitFactoryIssue[]) => ({ github: ghOf({ openPrs: [pr] }), linear: null, t3: null, factoryIssues })
		const aliases = [prAliasOf('acme/app', 401)]
		// The issue is found by a PR of its stack; the snapshot holds what was open when the work was snoozed.
		const snap = buildWakeSnapshot(aliases, ctx([issue()]))
		expect(snap.factory).toEqual({ openDecisionIds: ['d-old'], pendingReviewRoundIds: [] })
		const stored = makeStored(aliases, snap)
		const reasons = (issues: CockpitFactoryIssue[]) => evaluateSnoozeWakes(stored, ctx(issues), NOW).map((w) => w.reason)

		expect(reasons([issue()])).toEqual([])
		expect(reasons([issue({ openDecisionIds: [] })])).toEqual([])
		expect(reasons([issue({ openDecisionIds: ['d-old', 'd-new'] })])).toEqual(['Factory needs decision'])
		expect(reasons([issue({ pendingReviewRoundIds: ['round-1'] })])).toEqual(['Review ready to submit'])
		// An issue on another PR is not this work's.
		expect(reasons([issue({ prStackUrls: ['https://github.com/acme/app/pull/999'], openDecisionIds: ['d-new'] })])).toEqual([])
		// A snooze that names the issue itself finds it with no PR.
		const byId = makeStored(['factory:iss-401'], buildWakeSnapshot(['factory:iss-401'], ctx([issue({ prStackUrls: [] })])))
		expect(evaluateSnoozeWakes(byId, ctx([issue({ prStackUrls: [], openDecisionIds: ['d-new'] })]), NOW).map((w) => w.reason)).toEqual(['Factory needs decision'])
	})

	test('a snoozed review request wakes on new commits or a new approval', () => {
		const hit = (over: Partial<CockpitReviewSearchHit> = {}): CockpitReviewSearchHit => ({
			repo: 'acme/lib',
			number: 7,
			url: 'https://github.com/acme/lib/pull/7',
			title: 'Lib change',
			author: 'person-2',
			baseRef: 'main',
			headRef: 'feat/lib',
			headOid: '7'.repeat(40),
			createdAt: NOW - 3600_000,
			updatedAt: NOW - 3600_000,
			additions: 3,
			deletions: 1,
			changedFiles: 1,
			checksState: 'passing',
			humanApprovals: ['person-1'],
			humanReviewCount: 1,
			via: 'direct',
			asCodeOwner: false,
			...over
		})
		const ctx = (reviewHits: CockpitReviewSearchHit[]) => ({ github: ghOf({ reviewHits }), linear: null, t3: null, factoryIssues: [] })
		const aliases = [prAliasOf('acme/lib', 7)]
		const snap = buildWakeSnapshot(aliases, ctx([hit()]))
		expect(snap.github?.prs[aliases[0]!]).toMatchObject({ approvedBy: ['person-1'], headOid: '7'.repeat(40) })
		const stored = makeStored(aliases, snap)
		const reasons = (h: CockpitReviewSearchHit) => evaluateSnoozeWakes(stored, ctx([h]), NOW).map((w) => w.reason)

		expect(reasons(hit())).toEqual([])
		expect(reasons(hit({ headOid: '8'.repeat(40) }))).toEqual(['New commits on #7'])
		expect(reasons(hit({ humanApprovals: ['person-1', 'person-3'] }))).toEqual(['New review from person-3'])
	})

	test('pickToStart excludes active snoozed PRs under both direct and all auto modes', () => {
		const items: ReviewItem[] = [
			{
				number: 201,
				url: 'https://github.com/acme/app/pull/201',
				title: 'Direct PR',
				author: 'person-1',
				baseRef: 'main',
				headRef: 'feat/a',
				via: 'direct',
				createdAt: NOW - 10_000
			},
			{
				number: 202,
				url: 'https://github.com/acme/app/pull/202',
				title: 'Team PR',
				author: 'person-2',
				baseRef: 'main',
				headRef: 'feat/b',
				via: 'team:core',
				createdAt: NOW - 5_000
			}
		]
		const picked = pickToStart({
			items,
			intake: { teams: ['core'], auto: 'all', cap: 3 },
			busy: 0,
			open: new Set(),
			skips: [],
			snoozed: new Set([201])
		})
		expect(picked.map((p) => p.number)).toEqual([202])
	})
})

describe('cockpit snooze: server snooze/unsnooze, atomic re-snooze, and wake latching across restart', () => {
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

	function replyPr(harness: Harness, approved: boolean) {
		harness.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4700, resetAt: '2026-12-03T00:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									number: 101,
									url: 'https://github.com/acme/app/pull/101',
									title: 'TEAM-42 checkout fix',
									body: '',
									isDraft: false,
									baseRefName: 'main',
									headRefName: 'feat/team-42',
									headRefOid: 'a'.repeat(40),
									createdAt: '2026-12-02T08:00:00Z',
									updatedAt: '2026-12-02T10:00:00Z',
									reviewDecision: approved ? 'APPROVED' : 'REVIEW_REQUIRED',
									mergeStateStatus: approved ? 'CLEAN' : 'BLOCKED',
									mergeable: 'MERGEABLE',
									isInMergeQueue: false,
									viewerCanUpdateBranch: false,
									autoMergeRequest: null,
									repository: {
										nameWithOwner: 'acme/app',
										defaultBranchRef: { name: 'main' },
										squashMergeAllowed: true,
										mergeCommitAllowed: false,
										rebaseMergeAllowed: false,
										viewerDefaultMergeMethod: 'SQUASH',
										deleteBranchOnMerge: true
									},
									commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
									reviewRequests: { nodes: [] },
									latestOpinionatedReviews: {
										nodes: approved ? [{ state: 'APPROVED', submittedAt: '2026-12-02T10:30:00Z', author: { login: 'person-1', __typename: 'User' } }] : []
									},
									reviews: { nodes: [] },
									reviewThreads: { nodes: [] }
								}
							]
						}
					}
				}
			},
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4699 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4698 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4697 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4696 }, search: { issueCount: 0, nodes: [] } } } }
		})
	}

	test('snooze, atomic re-snooze, latched activity wake, dismissWokeOnly, and full unsnooze', async () => {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Checkout fix',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			]
		})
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
		replyPr(h, false)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const before = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const waitingItem = before.buckets.waiting.find((w) => w.key === 'linear:TEAM-42')
		expect(waitingItem).toBeDefined()

		// Snooze for 2h.
		const snz1 = await h.call('POST', '/api/cockpit/snooze', {
			aliases: waitingItem!.aliases,
			originalBucket: 'waiting',
			preset: '2h',
			wakeOnActivity: true,
			tz: 'Europe/Copenhagen'
		})
		expect(snz1.status).toBe(200)
		const viewSnoozed = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(viewSnoozed.buckets.waiting.some((w) => w.key === 'linear:TEAM-42')).toBe(false)
		expect(viewSnoozed.snoozed.some((w) => w.key === 'linear:TEAM-42')).toBe(true)

		// Atomic re-snooze replaces previous group cleanly (no orphan group rows left behind).
		const snz2 = await h.call('POST', '/api/cockpit/snooze', {
			aliases: waitingItem!.aliases,
			originalBucket: 'waiting',
			preset: 'until-activity',
			wakeOnActivity: true
		})
		expect(snz2.status).toBe(200)
		expect(snz2.body.groupId).not.toBe(snz1.body.groupId)
		const db = openDatabase(h.home)
		try {
			const groupIds = db.query('select distinct group_id from cockpit_snoozes').all() as { group_id: string }[]
			expect(groupIds.map((g) => g.group_id)).toEqual([snz2.body.groupId])
		} finally {
			db.close()
		}

		// PR gets approved & ready -> refresh latches wake in SQLite!
		replyPr(h, true)
		await h.call('POST', '/api/cockpit/refresh', { sources: ['github'], force: true })

		const wokeView = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(wokeView.snoozed).toHaveLength(0)
		const reactItem = wokeView.buckets.react.find((w) => w.key === 'linear:TEAM-42')
		expect(reactItem?.wokeFromSnooze?.reason).toBe('Ready to merge #101')

		// Dismiss Woke chip only -> item stays in react, chip clears.
		const dismissed = await h.call('POST', '/api/cockpit/unsnooze', {
			groupId: snz2.body.groupId,
			dismissWokeOnly: true
		})
		expect(dismissed.status).toBe(200)
		const afterDismiss = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const reactAfter = afterDismiss.buckets.react.find((w) => w.key === 'linear:TEAM-42')
		expect(reactAfter?.wokeFromSnooze).toBeNull()

		// Snooze again then full unsnooze deletes rows cleanly.
		const snz3 = await h.call('POST', '/api/cockpit/snooze', {
			aliases: waitingItem!.aliases,
			originalBucket: 'react',
			preset: 'tomorrow',
			tz: 'Europe/Copenhagen'
		})
		expect(snz3.status).toBe(200)
		await h.call('POST', '/api/cockpit/unsnooze', { groupId: snz3.body.groupId })
		const afterUnsnooze = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(afterUnsnooze.snoozed).toHaveLength(0)
		expect(afterUnsnooze.buckets.react.some((w) => w.key === 'linear:TEAM-42')).toBe(true)
	})

	test('snoozing, unsnoozing, or saving a note on a split-out row leaves the original row snooze and note intact', async () => {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-11',
					identifier: 'TEAM-11',
					teamKey: 'TEAM',
					title: 'Shared drawer code',
					url: 'https://linear.app/acme/issue/TEAM-11',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				},
				{
					id: 'lin-12',
					identifier: 'TEAM-12',
					teamKey: 'TEAM',
					title: 'New order drawer',
					url: 'https://linear.app/acme/issue/TEAM-12',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			]
		})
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

		const prNode = (number: number, title: string, baseRefName: string, headRefName: string) => ({
			number,
			url: `https://github.com/acme/app/pull/${number}`,
			title,
			body: '',
			isDraft: false,
			baseRefName,
			headRefName,
			headRefOid: String(number).padEnd(40, 'a'),
			createdAt: '2026-12-02T08:00:00Z',
			updatedAt: '2026-12-02T10:00:00Z',
			reviewDecision: 'REVIEW_REQUIRED',
			mergeStateStatus: 'BLOCKED',
			mergeable: 'MERGEABLE',
			isInMergeQueue: false,
			viewerCanUpdateBranch: false,
			autoMergeRequest: null,
			repository: {
				nameWithOwner: 'acme/app',
				defaultBranchRef: { name: 'main' },
				squashMergeAllowed: true,
				mergeCommitAllowed: false,
				rebaseMergeAllowed: false,
				viewerDefaultMergeMethod: 'SQUASH',
				deleteBranchOnMerge: true
			},
			commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
			reviewRequests: { nodes: [] },
			latestOpinionatedReviews: { nodes: [] },
			reviews: { nodes: [] },
			reviewThreads: { nodes: [] }
		})

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })

		// Step 1: #12 starts without a Linear ID, stacked on #11 (TEAM-11), so both share TEAM-11's row.
		const setOpenPrs = (nodes: unknown[]) => {
			h!.gh.replies({
				user: { out: 'person-0' },
				'cockpit-open': {
					out: {
						data: {
							rateLimit: { cost: 1, remaining: 4700, resetAt: '2026-12-03T00:00:00Z' },
							search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes }
						}
					}
				},
				'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4699 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
				'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4698 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
				'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4697 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
				'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4696 }, search: { issueCount: 0, nodes: [] } } } }
			})
		}
		setOpenPrs([
			prNode(11, 'refactor: share code (TEAM-11)', 'main', 'hk/team-11'),
			prNode(12, 'feat: drawer parts', 'hk/team-11', 'hk/drawer-parts')
		])
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const allRows = (data: CockpitResponse) => [...Object.values(data.buckets).flat(), ...data.snoozed]
		const combined = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const team11Before = allRows(combined).find((w) => w.key === 'linear:TEAM-11')!
		expect(team11Before.prs.map((p) => p.number)).toEqual([11, 12])

		// Snooze and note TEAM-11 while #12 is still on TEAM-11's row.
		await h.call('POST', '/api/cockpit/snooze', {
			aliases: team11Before.aliases,
			originalBucket: 'waiting',
			preset: 'until-activity',
			wakeOnActivity: false
		})
		await h.call('POST', '/api/cockpit/note', { aliases: team11Before.aliases, body: 'Rebase after #11' })

		// Step 2: #12 is retitled to TEAM-12 and synced; #12 moves onto TEAM-12's row.
		setOpenPrs([
			prNode(11, 'refactor: share code (TEAM-11)', 'main', 'hk/team-11'),
			prNode(12, 'feat: drawer parts (TEAM-12)', 'hk/team-11', 'hk/drawer-parts')
		])
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const split = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(split.snoozed.map((w) => w.key)).toEqual(['linear:TEAM-11'])
		const team12 = allRows(split).find((w) => w.key === 'linear:TEAM-12')!
		expect(team12.prs.map((p) => p.number)).toEqual([12])
		expect(team12.note).toBeNull()

		// Snooze TEAM-12: TEAM-11 must stay snoozed.
		const snz12 = await h.call('POST', '/api/cockpit/snooze', {
			aliases: team12.aliases,
			originalBucket: 'waiting',
			preset: 'until-activity',
			wakeOnActivity: false
		})
		expect(snz12.status).toBe(200)
		const bothSnoozed = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(bothSnoozed.snoozed.map((w) => w.key).sort()).toEqual(['linear:TEAM-11', 'linear:TEAM-12'])

		// Unsnooze TEAM-12 (passing both groupId and aliases, as page.html does): TEAM-11 must stay snoozed.
		await h.call('POST', '/api/cockpit/unsnooze', { groupId: snz12.body.groupId, aliases: team12.aliases })
		const afterUnsnooze12 = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(afterUnsnooze12.snoozed.map((w) => w.key)).toEqual(['linear:TEAM-11'])

		// Write a note on TEAM-12: TEAM-11's note must stay untouched and replaced must be null.
		const note12 = await h.call('POST', '/api/cockpit/note', { aliases: team12.aliases, body: 'Wait for QA' })
		expect(note12.status).toBe(200)
		expect(note12.body.replaced).toBeNull()
		const afterNote12 = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(allRows(afterNote12).find((w) => w.key === 'linear:TEAM-11')?.note?.body).toBe('Rebase after #11')
		expect(allRows(afterNote12).find((w) => w.key === 'linear:TEAM-12')?.note?.body).toBe('Wait for QA')

		// Delete TEAM-12's note and refresh (triggers extendNoteAliases): TEAM-11 keeps its note and TEAM-12 stays empty.
		await h.call('POST', '/api/cockpit/note', { aliases: team12.aliases, body: '' })
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const afterDelete = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(allRows(afterDelete).find((w) => w.key === 'linear:TEAM-11')?.note?.body).toBe('Rebase after #11')
		expect(allRows(afterDelete).find((w) => w.key === 'linear:TEAM-12')?.note).toBeNull()
	})
})
