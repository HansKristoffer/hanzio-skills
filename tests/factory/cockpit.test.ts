import { afterEach, describe, expect, test } from 'bun:test'
import { commitChecks, head, job } from './fixtures/ci.ts'
import { join } from 'node:path'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { buildStandup, computeMergeReadiness, prAliasOf, type StoredNoteRecord, type StoredSnoozeRecord } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'
import {
	extractLinearIds,
	parseOpenPrNode,
	type CockpitLinearIssue,
	type CockpitPr,
	type CockpitReviewSearchHit,
	type GitHubCockpitSnapshot,
	type LinearCockpitSnapshot
} from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import type { T3CockpitSnapshot } from '../../.claude/skills/factory/app/t3mcp.ts'
import type { Workspace } from '../../.claude/skills/factory/app/workspaces.ts'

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
		deleteBranchOnMerge: true,
		allowedMergeMethods: ['squash'],
		defaultMergeMethod: 'squash',
		mergeReadiness: 'blocked',
		mergeWarning: null,
		mergeBlockedReason: null,
		hasConflict: false,
		checksState: 'passing',
		failingChecks: [],
		requestedReviewers: [],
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
	const identifier = over.identifier ?? 'TEAM-101'
	return {
		id: `lin-${identifier}`,
		identifier,
		teamKey: identifier.split('-')[0]!,
		title: `Ticket ${identifier}`,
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
		updatedAt: NOW - 1000_000,
		...over
	}
}

const WS: Workspace = {
	id: 'ws_11223344',
	name: 'Core Workspace',
	repos: ['acme/app', 'acme/api'],
	linearTeams: ['TEAM'],
	requireLinearOnPr: true,
	requireReviewToMerge: true,
	standupTime: '09:40',
	standupTimezone: 'Europe/Copenhagen'
}

describe('cockpit pure rules: mergeReadiness, checks, Linear IDs, joins, inbox, and review queue', () => {
	test('extractLinearIds matches only known team keys and ignores UTF-8 and ISO-8601', () => {
		expect(extractLinearIds('fix UTF-8 and ISO-8601 parsing for TEAM-42 and PROJ-9', ['TEAM', 'PROJ'])).toEqual(['TEAM-42', 'PROJ-9'])
		expect(extractLinearIds('UTF-8 only', ['TEAM'])).toEqual([])
	})

	test('a successful rerun clears only its own cancellation and leaves independent blockers visible', () => {
		const checks = [
			job(3, 'CANCELLED'), job(4, 'SUCCESS'),
			{ ...job(3, 'CANCELLED'), name: 'Lint' },
			{ ...job(6, 'FAILURE', 'browser'), name: 'E2E' },
			{ ...job(5, 'SUCCESS', 'browser'), name: 'E2E' }
		]
		const pr = parseOpenPrNode({
			repository: { nameWithOwner: 'acme/app' }, number: 101, headRefOid: head,
			commits: commitChecks(head, checks, 'FAILURE')
		}, null, [])
		expect(pr.checksState).toBe('failing')
		expect(pr.failingChecks).toEqual(['E2E', 'Lint'])
	})

	test('computeMergeReadiness handles multi-reviewer partial approvals, BLOCKED checks, UNSTABLE warning, UNKNOWN status, stack parents, and solo repos', () => {
		// 1 approval in a 2-reviewer repo -> partial-approval (NOT ready)
		expect(
			computeMergeReadiness(
				makePr({ reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', approvedBy: [{ login: 'person-1', at: NOW }] }),
				{ hasOpenStackParent: false, requireReviewToMerge: true }
			).readiness
		).toBe('partial-approval')

		// APPROVED + BLOCKED (checks pending) -> blocked with explicit reason, NOT partial-approval
		const blockedChecks = computeMergeReadiness(
			makePr({ reviewDecision: 'APPROVED', mergeStateStatus: 'BLOCKED', checksState: 'pending', approvedBy: [{ login: 'person-1', at: NOW }] }),
			{ hasOpenStackParent: false, requireReviewToMerge: true }
		)
		expect(blockedChecks.readiness).toBe('blocked')
		expect(blockedChecks.blockedReason).toContain('checks')

		// APPROVED + CLEAN -> ready
		expect(
			computeMergeReadiness(makePr({ reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' }), {
				hasOpenStackParent: false,
				requireReviewToMerge: true
			}).readiness
		).toBe('ready')

		// Only an explicitly optional pending check permits the UNSTABLE warning.
		const unstable = computeMergeReadiness(
			makePr({ reviewDecision: 'APPROVED', mergeStateStatus: 'UNSTABLE', checksState: 'pending', ci: { aggregate: 'PENDING', passed: { required: 0, optional: 0, unknown: 0 }, checks: [{ name: 'preview', result: 'pending', requirement: 'optional' }] } }),
			{ hasOpenStackParent: false, requireReviewToMerge: true }
		)
		expect(unstable.readiness).toBe('ready')
		expect(unstable.warning).toContain('Optional check')

		// APPROVED + BEHIND -> needs-update
		expect(
			computeMergeReadiness(makePr({ reviewDecision: 'APPROVED', mergeStateStatus: 'BEHIND' }), {
				hasOpenStackParent: false,
				requireReviewToMerge: true
			}).readiness
		).toBe('needs-update')

		// Stack parent open -> waiting-on-base; release branch with no open stack parent -> ready
		expect(
			computeMergeReadiness(makePr({ baseRef: 'feat/parent', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' }), {
				hasOpenStackParent: true,
				requireReviewToMerge: true
			}).readiness
		).toBe('waiting-on-base')
		expect(
			computeMergeReadiness(makePr({ baseRef: 'release/v2', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' }), {
				hasOpenStackParent: false,
				requireReviewToMerge: true
			}).readiness
		).toBe('ready')

		for (const reviewDecision of ['REVIEW_REQUIRED', 'APPROVED'] as const) {
			expect(computeMergeReadiness(makePr({ mergeStateStatus: 'UNKNOWN', reviewDecision }), {
				hasOpenStackParent: false, requireReviewToMerge: true
			}).readiness).toBe('blocked')
		}
		for (const change of [{ checksState: 'failing' }, { reviewDecision: 'CHANGES_REQUESTED' }, { stale: true }, { isInMergeQueue: true }] as const) {
			const p = makePr({ mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', ...change })
			expect(computeMergeReadiness(p, { hasOpenStackParent: false, requireReviewToMerge: true }).readiness).toBe('blocked')
		}

		// Solo unprotected repo with requireReviewToMerge: false -> ready when CLEAN + passing
		expect(
			computeMergeReadiness(makePr({ reviewDecision: '', mergeStateStatus: 'CLEAN', checksState: 'passing' }), {
				hasOpenStackParent: false,
				requireReviewToMerge: false
			}).readiness
		).toBe('ready')
	})

	test('a failed GitHub read keeps the last snapshot without assigning stale fixes or claiming CI is running', () => {
		const openPrs = [
			makePr({ number: 7, hasConflict: true, checksState: 'failing', reviewDecision: 'CHANGES_REQUESTED', unresolvedHumanThreads: 1 }),
			makePr({ number: 8, checksState: 'pending', isInMergeQueue: true })
		]
		const github: GitHubCockpitSnapshot = {
			ok: false, fetchedAt: NOW - 60_000, error: 'Offline', login: 'person-0', rateRemaining: null, reviewsTruncated: false,
			openPrs, mergedPrs: [], mentions: [], reviewsGiven: [], reviewHits: []
		}
		const result = joinCockpit({
			scope: { kind: 'all' }, workspaces: [WS], github, linear: null, t3: null, factoryIssues: [], reviewSkips: new Set(),
			unconfiguredReviewRepos: [], ackedIds: new Set(), snoozes: [], agentgate: null, digestEnabled: false, cold: false, refreshing: false, now: NOW
		})
		expect(result.counts).toMatchObject({ react: 0, motion: 0, waiting: 2 })
		for (const item of result.buckets.waiting) {
			expect(item.nextStep).toBe('GitHub data out of date')
			expect(item.prs[0]?.stale).toBe(true)
			expect(item.mergeReadyPr).toBeNull()
		}
	})

	test("an unprotected PR's readiness follows its own repo's workspace in every scope, as the merge does", () => {
		const solo: Workspace = { ...WS, id: 'ws_solo', repos: ['acme/solo'], requireReviewToMerge: false }
		const pr = makePr({ repo: 'acme/solo', number: 7, title: 'Solo change', reviewDecision: '', mergeStateStatus: 'CLEAN', requestedReviewers: [] })
		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'person-0',
			rateRemaining: 4800,
			reviewsTruncated: false,
			openPrs: [pr],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		}
		const readiness = (scope: Parameters<typeof joinCockpit>[0]['scope']) =>
			Object.values(
				joinCockpit({ scope, workspaces: [WS, solo], github, linear: null, t3: null, factoryIssues: [], reviewSkips: new Set(), unconfiguredReviewRepos: [], ackedIds: new Set(), snoozes: [], agentgate: null, digestEnabled: false, cold: false, refreshing: false, now: NOW }).buckets
			)
				.flat()
				.flatMap((w) => w.prs)
				.find((p) => p.number === 7)?.mergeReadiness
		expect(readiness({ kind: 'workspace', id: solo.id })).toBe('ready')
		expect(readiness({ kind: 'all' })).toBe('ready')
		expect(readiness({ kind: 'repo', repo: 'acme/solo' })).toBe('ready')
	})

	test('joinWorkItems groups PRs per repo, joins 4-PR stack conservatively, splits inbox, and classifies reviewQueue', () => {
		// Two repos share PR number #101 (no cross-repo collision!).
		const pr1 = makePr({
			repo: 'acme/app',
			number: 101,
			title: 'TEAM-101 base PR',
			baseRef: 'main',
			headRef: 'feat/stack-1',
			reviewDecision: 'APPROVED',
			mergeStateStatus: 'CLEAN',
			approvedBy: [{ login: 'person-1', at: NOW - 2000 }],
			approvalComments: [{ id: 'rev-1', login: 'person-1', at: NOW - 2000, excerpt: 'Check guard before merge', inlineCount: 0, url: 'https://github.com/acme/app/pull/101#r1' }],
			bodyExcerpt: 'Follow-up to TEAM-999'
		})
		const pr2 = makePr({
			repo: 'acme/app',
			number: 102,
			title: 'TEAM-101 second PR',
			baseRef: 'feat/stack-1',
			headRef: 'feat/stack-2',
			reviewDecision: 'REVIEW_REQUIRED',
			mergeStateStatus: 'BLOCKED',
			approvedBy: [{ login: 'person-2', at: NOW - 1000 }]
		})
		const pr3 = makePr({
			repo: 'acme/app',
			number: 103,
			title: 'TEAM-101 third PR',
			baseRef: 'feat/stack-2',
			headRef: 'feat/stack-3'
		})
		const pr4 = makePr({
			repo: 'acme/app',
			number: 104,
			title: 'Attached without ID in title',
			baseRef: 'feat/stack-3',
			headRef: 'feat/stack-4'
		})
		const otherRepoPr = makePr({
			repo: 'acme/api',
			number: 101,
			title: 'Standalone ready PR without ticket',
			baseRef: 'main',
			headRef: 'fix/standalone',
			reviewDecision: 'REVIEW_REQUIRED',
			mergeStateStatus: 'BLOCKED'
		})
		const draftPr = makePr({
			repo: 'acme/api',
			number: 105,
			title: 'Draft spike idea',
			isDraft: true,
			baseRef: 'main',
			headRef: 'spike/draft'
		})

		const linearIssue = makeLinear({
			identifier: 'TEAM-101',
			linkedPrUrls: [pr4.url]
		})
		const bodyOnlyTicket = makeLinear({
			identifier: 'TEAM-999',
			title: 'Unrelated ticket mentioned in body'
		})

		const reviewHits: CockpitReviewSearchHit[] = [
			{
				repo: 'acme/app',
				number: 201,
				url: 'https://github.com/acme/app/pull/201',
				title: 'Direct ask (TEAM-201)',
				author: 'person-1',
				baseRef: 'main',
				headRef: 'feat/direct',
				headOid: 'd'.repeat(40),
				createdAt: NOW - 5000,
				updatedAt: NOW - 5000,
				additions: 40,
				deletions: 10,
				changedFiles: 2,
				checksState: 'passing',
				humanApprovals: [],
				humanReviewCount: 0,
				via: 'direct',
				asCodeOwner: false
			},
			{
				repo: 'acme/app',
				number: 202,
				url: 'https://github.com/acme/app/pull/202',
				title: 'Own team PR (TEAM-202)',
				author: 'person-2',
				baseRef: 'main',
				headRef: 'feat/own',
				headOid: 'e'.repeat(40),
				createdAt: NOW - 4000,
				updatedAt: NOW - 4000,
				additions: 120,
				deletions: 30,
				changedFiles: 5,
				checksState: 'passing',
				humanApprovals: [],
				humanReviewCount: 0,
				via: 'team:core',
				asCodeOwner: false
			},
			{
				repo: 'acme/app',
				number: 203,
				url: 'https://github.com/acme/app/pull/203',
				title: 'Cross team touch (PROJ-88)',
				author: 'person-3',
				baseRef: 'main',
				headRef: 'feat/cross',
				headOid: 'f'.repeat(40),
				createdAt: NOW - 3000,
				updatedAt: NOW - 3000,
				additions: 25,
				deletions: 5,
				changedFiles: 1,
				checksState: 'passing',
				humanApprovals: [],
				humanReviewCount: 0,
				via: 'team:core',
				asCodeOwner: true
			},
			{
				repo: 'acme/api',
				number: 204,
				url: 'https://github.com/acme/api/pull/204',
				title: 'chore(deps): bump bun',
				author: 'person-4',
				baseRef: 'main',
				headRef: 'deps/bun',
				headOid: '9'.repeat(40),
				createdAt: NOW - 2000,
				updatedAt: NOW - 2000,
				additions: 5,
				deletions: 5,
				changedFiles: 1,
				checksState: 'passing',
				humanApprovals: [],
				humanReviewCount: 0,
				via: 'team:core',
				asCodeOwner: false
			}
		]

		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			reviewsTruncated: false,
			openPrs: [pr1, pr2, pr3, pr4, otherRepoPr, draftPr],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits
		}

		const linear: LinearCockpitSnapshot = {
			ok: true,
			connected: true,
			fetchedAt: NOW,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [
				{ id: 't1', key: 'TEAM', name: 'Core', states: [] },
				{ id: 't2', key: 'PROJ', name: 'Other', states: [] }
			],
			issues: [linearIssue, bodyOnlyTicket],
			notifications: [
				{
					id: 'n1',
					type: 'issueMention',
					createdAt: NOW - 1500,
					who: 'person-3',
					issueIdentifier: 'TEAM-101',
					issueTitle: linearIssue.title,
					issueUrl: linearIssue.url,
					excerpt: 'Can we land #101 today?',
					url: linearIssue.url
				}
			]
		}

		const t3: T3CockpitSnapshot = {
			ok: true,
			fetchedAt: NOW,
			error: null,
			environments: [{ id: 'local', label: 'Local', local: true, reachable: true, error: null }],
			threads: [
				{
					environmentId: 'local',
					environmentLabel: 'Local',
					isLocal: true,
					threadId: 'th-1',
					projectId: 'p1',
					repo: 'acme/app',
					title: 'Work on TEAM-101',
					link: 'https://app.t3.codes/threads/local/th-1',
					status: 'completed',
					running: false,
					settled: true,
					snoozed: false,
					pinned: false,
					blockedOnThreadWait: false,
					pendingBackgroundTasks: 0,
					pendingRequestCount: 0,
					branch: 'feat/stack-1',
					latestRunRequestedAt: NOW - 5000,
					lastAssistantExcerpt: null,
					pullRequests: [
						{ repository: 'acme/app', number: 101, url: pr1.url, state: 'open', watching: true },
						{ repository: 'acme/api', number: 101, url: otherRepoPr.url, state: 'open', watching: true }
					],
					createdAt: NOW - 9000,
					updatedAt: NOW - 5000
				}
			]
		}

		const res = joinCockpit({
			scope: { kind: 'workspace', id: WS.id },
			workspaces: [WS],
			github,
			linear,
			t3,
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		})

		// 4-PR stack pinned #1 in React now with mergeReadyPr = #101. The in-review PRs above it wait on their own row.
		const top = res.buckets.react[0]!
		expect(top.key).toBe('linear:TEAM-101')
		expect(top.prs.map((p) => p.number)).toEqual([101])
		expect(top.mergeReadyPr?.number).toBe(101)
		expect(top.mergeReadyPr?.hasStackChildren).toBe(true)
		expect(top.mergeReadyPr?.stackChildNumbers).toEqual([102])
		expect(top.splitRows.map((r) => [r.rowKey, r.prs.map((p) => p.number)])).toEqual([[prAliasOf('acme/app', 102), [102, 103, 104]]])
		const above = res.buckets.waiting.find((w) => w.key === prAliasOf('acme/app', 102))!
		expect(above.linear?.identifier).toBe('TEAM-101')
		expect(above.aliases).toContain(prAliasOf('acme/app', 104))
		// Body mention TEAM-999 stays on its PR and does NOT collapse TEAM-999 into TEAM-101.
		expect(top.prs[0]!.mentions).toEqual([{ id: 'TEAM-999', url: expect.stringContaining('TEAM-999') }])
		expect(top.prs.slice(1).every((p) => p.mentions.length === 0)).toBe(true)
		expect(res.buckets.pickup.some((w) => w.key === 'linear:TEAM-999')).toBe(true)

		// Multi-PR thread attaches to acme/api#101 WITHOUT merging it into TEAM-101; ready PR flagged missingLinear: 'required'.
		const missing = res.buckets.react.find((w) => w.key === prAliasOf('acme/api', 101))!
		expect(missing.missingLinear).toBe('required')
		expect(missing.threads.map((t) => t.threadId)).toEqual(['th-1'])

		// Draft PR without Linear gets softer 'draft' tier in Pick up.
		const draft = res.buckets.pickup.find((w) => w.key === prAliasOf('acme/api', 105))!
		expect(draft.missingLinear).toBe('draft')

		// Inbox holds GitHub approval-with-comment + Linear IssueNotification with zero duplicates.
		expect(res.inbox.map((i) => i.id).sort()).toEqual(['gh-rev:rev-1', 'lin-notif:n1'])
		expect(top.unreadUpdates.map((u) => u.kind).sort()).toEqual(['approved-with-comment', 'linear-mention'])

		// ReviewQueue classifies direct, own-team, cross-team, and untagged cleanly.
		expect(res.reviewQueue.map((r) => [r.prs[0]!.number, r.origin])).toEqual([
			[201, 'direct'],
			[202, 'own-team'],
			[203, 'cross-team'],
			[204, 'untagged']
		])
	})

	test('a stack that moves from one Linear issue to the next shows each issue its own PRs, and a snooze stays on its row', () => {
		// #11 TEAM-11 on main, #12 and #13 TEAM-12 stacked on it, #14 names nothing and stays with #13. TEAM-13 is blocked
		// work that Linear also attached #11 to; it keeps its own row. One thread opened all four PRs.
		const pr11 = makePr({ number: 11, title: 'refactor: share the drawer code (TEAM-11)', headRef: 'hk/team-11-shared' })
		const pr12 = makePr({ number: 12, title: 'feat: drawer parts (TEAM-12)', baseRef: 'hk/team-11-shared', headRef: 'hk/team-12-parts' })
		const pr13 = makePr({ number: 13, title: 'feat: switch to the drawer', baseRef: 'hk/team-12-parts', headRef: 'hk/team-12-switch' })
		const pr14 = makePr({ number: 14, title: 'refactor: tidy up', baseRef: 'hk/team-12-switch', headRef: 'tidy' })
		const prs = [pr11, pr12, pr13, pr14]
		const thread: T3CockpitSnapshot['threads'][number] = {
			environmentId: 'local',
			environmentLabel: 'Local',
			isLocal: true,
			threadId: 'th-stack',
			projectId: 'p1',
			repo: 'acme/app',
			title: 'TEAM-10: drill-down drawer',
			link: 'https://app.t3.codes/threads/local/th-stack',
			status: 'completed',
			running: false,
			settled: false,
			snoozed: false,
			pinned: false,
			blockedOnThreadWait: false,
			pendingBackgroundTasks: 0,
			pendingRequestCount: 0,
			branch: 'hk/team-10-wiring',
			latestRunRequestedAt: null,
			lastAssistantExcerpt: null,
			pullRequests: prs.map((p) => ({ repository: 'acme/app', number: p.number, url: p.url, state: 'open', watching: true })),
			createdAt: NOW - 9000,
			updatedAt: NOW - 5000
		}
		const snoozeOf = (groupId: string, aliases: string[]): StoredSnoozeRecord[] =>
			aliases.map((aliasKey) => ({
				aliasKey,
				groupId,
				originalBucket: 'waiting',
				snoozedAt: NOW - 600_000,
				untilAt: NOW + 7200_000,
				wakeOnActivity: true,
				wakeSnapshot: {},
				presetLabel: 'Tomorrow 09:00',
				note: null,
				wokeAt: null,
				wokeReason: null,
				dismissedWokeAt: null
			}))
		const threadAlias = 'thread:local:th-stack'
		const join = (
			snoozes: StoredSnoozeRecord[],
			notes: StoredNoteRecord[] = [],
			over: { openPrs?: CockpitPr[]; issues?: CockpitLinearIssue[]; threads?: T3CockpitSnapshot['threads'] } = {}
		) =>
			joinCockpit({
				scope: { kind: 'workspace', id: WS.id },
				workspaces: [WS],
				github: {
					ok: true,
					fetchedAt: NOW,
					error: null,
					login: 'person-0',
					rateRemaining: 4500,
					reviewsTruncated: false,
					openPrs: over.openPrs ?? prs,
					mergedPrs: [],
					mentions: [],
					reviewsGiven: [],
					reviewHits: []
				},
				linear: {
					ok: true,
					connected: true,
					fetchedAt: NOW,
					error: null,
					notificationsError: null,
					viewerId: 'v1',
					viewer: 'person-0',
					teams: [{ id: 't1', key: 'TEAM', name: 'Team' }],
					issues: over.issues ?? [
						makeLinear({ identifier: 'TEAM-11', linkedPrUrls: [pr11.url] }),
						makeLinear({ identifier: 'TEAM-12', linkedPrUrls: [pr12.url, pr13.url] }),
						makeLinear({ identifier: 'TEAM-13', linkedPrUrls: [pr11.url] })
					],
					notifications: []
				},
				t3: { ok: true, fetchedAt: NOW, error: null, environments: [], threads: over.threads ?? [thread] },
				factoryIssues: [],
				reviewSkips: new Set(),
				unconfiguredReviewRepos: [],
				ackedIds: new Set(),
				snoozes,
				notes,
				agentgate: null,
				digestEnabled: false,
				cold: false,
				refreshing: false,
				now: NOW
			})
		const rowsOf = (res: ReturnType<typeof joinCockpit>) => [...Object.values(res.buckets).flat(), ...res.snoozed]
		const row = (res: ReturnType<typeof joinCockpit>, key: string) => rowsOf(res).find((w) => w.key === key)!

		// TEAM-13 is snoozed, as on the page: only its own row hides.
		const res = join(snoozeOf('snz_team13', ['linear:TEAM-13']))
		expect(row(res, 'linear:TEAM-11').prs.map((p) => p.number)).toEqual([11])
		expect(row(res, 'linear:TEAM-12').prs.map((p) => p.number)).toEqual([12, 13, 14])
		expect(row(res, 'linear:TEAM-13').prs).toEqual([])
		expect(rowsOf(res).filter((w) => w.prs.some((p) => p.number === 12)).length).toBe(1)
		expect(res.snoozed.map((w) => w.key)).toEqual(['linear:TEAM-13'])
		// The thread shows on both rows that hold its PRs; the alias they share and TEAM-13's key name neither.
		expect(row(res, 'linear:TEAM-11').threads.map((t) => t.threadId)).toEqual(['th-stack'])
		expect(row(res, 'linear:TEAM-12').threads.map((t) => t.threadId)).toEqual(['th-stack'])
		expect(row(res, 'linear:TEAM-11').aliases).toEqual(['linear:TEAM-11', prAliasOf('acme/app', 11)])
		// #12 still waits on #11 in the other row.
		const pill12 = row(res, 'linear:TEAM-12').prs[0]!
		expect([pill12.mergeReadiness, pill12.isBottomOpen]).toEqual(['waiting-on-base', false])

		// Even when TEAM-13 has no row of its own (e.g. unassigned), its cross-attachment on #11 never leaks onto TEAM-11.
		const unassignedTeam13 = join(snoozeOf('snz_team13', ['linear:TEAM-13']), [], {
			issues: [
				makeLinear({ identifier: 'TEAM-11', linkedPrUrls: [pr11.url] }),
				makeLinear({ identifier: 'TEAM-12', linkedPrUrls: [pr12.url, pr13.url] }),
				makeLinear({ identifier: 'TEAM-13', assignedToMe: false, linkedPrUrls: [pr11.url] })
			]
		})
		expect(row(unassignedTeam13, 'linear:TEAM-11').aliases).toEqual(['linear:TEAM-11', prAliasOf('acme/app', 11)])
		expect(unassignedTeam13.snoozed).toEqual([])

		// A snooze and a note saved on TEAM-11's row while #12 sat in it stay with TEAM-11 once #12 moves to TEAM-12.
		const before = ['linear:TEAM-11', prAliasOf('acme/app', 11), prAliasOf('acme/app', 12), threadAlias]
		const beforeNotes = before.map((aliasKey) => ({ aliasKey, groupId: 'note_old', body: 'Rebase after #11', updatedAt: NOW - 1000, updatedBy: 'you' as const }))
		const moved = join(snoozeOf('snz_old', before), beforeNotes)
		expect(moved.snoozed.map((w) => w.key)).toEqual(['linear:TEAM-11'])
		expect(row(moved, 'linear:TEAM-11').note?.body).toBe('Rebase after #11')
		expect(row(moved, 'linear:TEAM-12').note).toBeNull()
		// Even after TEAM-11 drops out of clusters (completed/merged), TEAM-11's old snooze and note still never leak onto TEAM-12.
		const afterTeam11Gone = join(snoozeOf('snz_old', before), beforeNotes, {
			openPrs: [pr12, pr13, pr14],
			issues: [makeLinear({ identifier: 'TEAM-12', linkedPrUrls: [pr12.url, pr13.url] })]
		})
		expect(afterTeam11Gone.snoozed).toEqual([])
		expect(row(afterTeam11Gone, 'linear:TEAM-12').note).toBeNull()

		// One saved on a row that named both issues was meant for both, and keeps both rows snoozed.
		const both = join(snoozeOf('snz_both', ['linear:TEAM-11', 'linear:TEAM-12', ...prs.map((p) => prAliasOf('acme/app', p.number))]))
		expect(both.snoozed.map((w) => w.key).sort()).toEqual(['linear:TEAM-11', 'linear:TEAM-12'])

		// A snooze saved under a PR's alias before the PR's row had a Linear key still follows the PR.
		expect(join(snoozeOf('snz_pr', [prAliasOf('acme/app', 13)])).snoozed.map((w) => w.key)).toEqual(['linear:TEAM-12'])

		// A thread whose linked PR sits on TEAM-11 still attaches to TEAM-12 when its checked-out branch matches a TEAM-12 PR.
		const branchThread = {
			...thread,
			threadId: 'th-branch',
			branch: pr13.headRef,
			pullRequests: [{ repository: 'acme/app', number: pr11.number, url: pr11.url, state: 'open' as const, watching: true }]
		}
		const withBranchThread = join([], [], { threads: [branchThread] })
		expect(row(withBranchThread, 'linear:TEAM-11').threads.map((t) => t.threadId)).toEqual(['th-branch'])
		expect(row(withBranchThread, 'linear:TEAM-12').threads.map((t) => t.threadId)).toEqual(['th-branch'])

		// A thread named for TEAM-12 still attaches to TEAM-12 when it only links a follow-up PR on TEAM-11.
		const titledThread = {
			...thread,
			threadId: 'th-titled',
			title: 'TEAM-12: drill-down drawer',
			pullRequests: [{ repository: 'acme/app', number: pr11.number, url: pr11.url, state: 'open' as const, watching: true }]
		}
		const withTitledThread = join([], [], { threads: [titledThread] })
		expect(row(withTitledThread, 'linear:TEAM-11').threads.map((t) => t.threadId)).toEqual(['th-titled'])
		expect(row(withTitledThread, 'linear:TEAM-12').threads.map((t) => t.threadId)).toEqual(['th-titled'])

		// When a row holds PRs from two stacks (one blocked on another row's PR, one rooted on main with a child),
		// the unblocked stack comes first and stays contiguous so mergeReadyPr picks its root PR.
		const pr20 = makePr({
			number: 20,
			title: 'feat: standalone drawer root (TEAM-12)',
			headRef: 'hk/team-12-root',
			reviewDecision: 'APPROVED',
			mergeStateStatus: 'CLEAN',
			approvedBy: [{ login: 'person-1', at: NOW - 1000 }],
			createdAt: NOW - 1000
		})
		const pr21 = makePr({
			number: 21,
			title: 'feat: standalone drawer follow-up (TEAM-12)',
			baseRef: 'hk/team-12-root',
			headRef: 'hk/team-12-followup',
			createdAt: NOW - 500
		})
		const twoStacks = join([], [], { openPrs: [pr11, pr12, pr13, pr20, pr21] })
		const team12 = row(twoStacks, 'linear:TEAM-12')
		expect(team12.prs.map((p) => p.number)).toEqual([20])
		expect(team12.prs.map((p) => p.isBottomOpen)).toEqual([true])
		expect(team12.mergeReadyPr?.number).toBe(20)
		// The in-review PRs leave the ready row: #21 over it, and #12 with #13 over #11 on TEAM-11.
		expect(team12.splitRows.map((r) => r.prs.map((p) => p.number))).toEqual([[21], [12, 13]])
		expect(row(twoStacks, prAliasOf('acme/app', 12)).stackedOn).toMatchObject({ number: 11, rowKey: 'linear:TEAM-11' })
	})

	test('T3 threads join the cockpit while active or snoozed in T3, and a settled standalone one is gone', () => {
		const DAY = 24 * 60 * 60 * 1000
		const thread = (threadId: string, over: Partial<T3CockpitSnapshot['threads'][number]>): T3CockpitSnapshot['threads'][number] => ({
			environmentId: 'local',
			environmentLabel: 'Local',
			isLocal: true,
			threadId,
			projectId: 'p1',
			repo: 'acme/app',
			title: `Idea ${threadId}`,
			link: `https://app.t3.codes/threads/local/${threadId}`,
			status: 'completed',
			running: false,
			settled: false,
			snoozed: false,
			pinned: false,
			blockedOnThreadWait: false,
			pendingBackgroundTasks: 0,
			pendingRequestCount: 0,
			branch: null,
			latestRunRequestedAt: null,
			lastAssistantExcerpt: null,
			pullRequests: [],
			createdAt: NOW - 30 * DAY,
			updatedAt: NOW - DAY,
			...over
		})
		const draft = makePr({ number: 106, isDraft: true, title: 'Draft idea' })
		const res = joinCockpit({
			scope: { kind: 'workspace', id: WS.id },
			workspaces: [WS],
			github: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				login: 'person-0',
				rateRemaining: 4500,
				reviewsTruncated: false,
				openPrs: [draft],
				mergedPrs: [],
				mentions: [],
				reviewsGiven: [],
				reviewHits: []
			},
			linear: null,
			t3: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				environments: [],
				threads: [
					thread('settled-yesterday', { settled: true }),
					thread('settled-pinned', { settled: true, pinned: true }),
					thread('active-old', { updatedAt: NOW - 20 * DAY }),
					thread('snoozed', { settled: true, snoozed: true }),
					thread('snoozed-on-draft', {
						snoozed: true,
						pullRequests: [{ repository: 'acme/app', number: 106, url: draft.url, state: 'open', watching: false }]
					})
				]
			},
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		})

		expect(res.buckets.pickup.map((w) => w.threads[0]?.threadId).sort()).toEqual(['active-old', 'snoozed', 'snoozed-on-draft'])
		expect(res.buckets.pickup.find((w) => w.key === prAliasOf('acme/app', 106))!.threads.map((t) => t.threadId)).toEqual(['snoozed-on-draft'])
	})

	test('coordinator threads stay off work rows, urgent incidents sort first, and >48h CI conflicts mark staleReact', () => {
		const prA = makePr({ number: 201, title: 'Old conflict stack', hasConflict: true, updatedAt: NOW - 5 * 24 * 3600_000 })
		const prB = makePr({
			number: 202,
			title: 'Fresh review comment',
			unresolvedHumanThreads: 1,
			latestOpenThread: { who: 'frederik', at: NOW - 120_000, excerpt: 'Fix routeId', url: 'https://github.com/acme/app/pull/202#r1' },
			updatedAt: NOW - 120_000
		})
		const prC = makePr({ number: 203, title: 'Other PR', updatedAt: NOW - 3600_000 })
		const p1Linear = {
			id: 'l-p1', identifier: 'NINJ-420', teamKey: 'NINJ', title: 'Incident: POS terminals stuck',
			url: 'https://linear.app/acme/issue/NINJ-420', stateName: 'In Progress', stateType: 'started' as const,
			priority: 'Urgent', project: null, labels: ['P1'], assigneeName: 'You', assignedToMe: true,
			updatedAt: NOW - 3600_000, completedAt: null, linkedPrUrls: [], blockedBy: []
		}
		const gh = { ok: true, fetchedAt: NOW, error: null, login: 'me', rateRemaining: 1000, reviewsTruncated: false, openPrs: [prA, prB, prC], mergedPrs: [], reviewHits: [] }
		const paThread = {
			environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'th-pa', title: 'PA',
			repo: 'acme/app', branch: null, link: 't3-thread://local/th-pa', status: 'idle', running: false,
			settled: false, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
			pullRequests: [
				{ repository: 'acme/app', number: 201, url: prA.url, state: 'open', watching: false },
				{ repository: 'acme/app', number: 202, url: prB.url, state: 'open', watching: false },
				{ repository: 'acme/app', number: 203, url: prC.url, state: 'open', watching: false }
			],
			updatedAt: NOW - 60_000
		}
		const input: Parameters<typeof joinCockpit>[0] = {
			scope: { kind: 'all' },
			workspaces: [],
			github: gh,
			linear: { ok: true, connected: true, fetchedAt: NOW, error: null, notificationsError: null, viewerId: 'v', viewer: 'You', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }], issues: [p1Linear], notifications: [] },
			t3: { ok: true, fetchedAt: NOW, error: null, environments: [{ id: 'local', label: 'Local', local: true, reachable: true, error: null }], threads: [paThread] },
			factoryIssues: [{
				id: 'f-420', repo: 'acme/app', title: 'Incident: POS terminals stuck', source: p1Linear.url, pipeline: 'resolve', stage: 'resolve',
				prUrl: null, prStackUrls: [], needsYou: true, running: false, urgent: true, actionLabel: 'Open case',
				ticketDecision: 'Escalate to payment vendor?', openDecisionIds: ['d-1'],
				openDecisions: [{ id: 'd-1', kind: 'question', question: 'Escalate to payment vendor?', recommendation: 'Escalate now', options: ['Escalate now', 'Wait'], provisional: false }],
				pendingReviewRoundIds: [], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW - 3600_000
			}],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		}
		const res = joinCockpit(input)
		// PA thread referenced 3+ clusters, so it is auto-detected as coordinator and excluded from work rows.
		expect(res.coordinator).toMatchObject({ threadId: 'th-pa', title: 'PA', configured: false })
		for (const item of [...res.buckets.react, ...res.buckets.waiting, ...res.buckets.pickup]) {
			expect(item.threads.some((t) => t.threadId === 'th-pa')).toBe(false)
		}
		// React order: P1 incident first, fresh human review comment second, 5-day-old conflict last (and marked staleReact).
		expect(res.buckets.react.map((w) => w.key)).toEqual(['linear:NINJ-420', prAliasOf('acme/app', 202), prAliasOf('acme/app', 201)])
		expect(res.buckets.react[0]).toMatchObject({ urgent: true, factoryDecisions: [{ id: 'd-1', recommendation: 'Escalate now' }] })
		expect(res.buckets.react[1]!.staleReact).toBeUndefined()
		expect(res.buckets.react[2]!.staleReact).toBe(true)
		// The page flashes a row whose data changed, so time passing alone must leave every row as it was.
		expect(joinCockpit({ ...input, now: NOW + 60_000 }).buckets).toEqual(res.buckets)
	})

	test('a case joins its release and PR chats without a team listing or GitHub status, never a remote namesake or coordinator', () => {
		const pr = 'https://github.com/acme/app/pull/42'
		const other = 'https://github.com/acme/app/pull/43'
		const chatOnly = { repository: 'acme/app', number: 45, url: 'https://github.com/acme/app/pull/45', state: 'open', watching: false }
		const ticket = makeLinear({ identifier: 'NINJ-14', linkedPrUrls: [pr + '/files', other + '#discussion', 'https://notgithub.com/acme/app/pull/44'] })
		const chat = (threadId: string, title: string, fields: Partial<T3CockpitSnapshot['threads'][number]> = {}) => ({
			threadId, title, environmentId: 'env', environmentLabel: 'Local', isLocal: true, repo: 'acme/app', projectId: 'project',
			link: 'https://app.t3.codes/threads/env/' + threadId, status: 'completed', running: false, branch: null, snoozed: false,
			settled: true, pinned: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false, pullRequests: [],
			createdAt: NOW, updatedAt: NOW, latestRunRequestedAt: null, lastAssistantExcerpt: null, ...fields
		})
		const threads = [
			chat('owner', 'Investigation', { prLinks: { count: 1, urls: [chatOnly.url] } }),
			chat('owner', 'Unrelated', { isLocal: false, environmentId: 'remote', link: 'https://app.t3.codes/threads/remote/owner' }),
			chat('release', 'Deploy the NINJ-14 fix'),
			chat('review', 'Check the review', { pullRequests: [{ repository: 'acme/app', number: 43, url: other, state: 'open', watching: false }] }),
			chat('verify', 'Check the worker', { prLinks: { count: 1, urls: [chatOnly.url] } }),
			chat('direct', 'NINJ-15 and NINJ-16 investigation', { prLinks: { count: 1, urls: ['https://github.com/acme/app/pull/59'] } }),
			chat('shift', 'NINJ-14, NINJ-15 and NINJ-16', { prLinks: { count: 1, urls: ['https://github.com/acme/app/pull/60'] } })
		]
		const joinCase = (github: GitHubCockpitSnapshot | null) => joinCockpit({
			scope: { kind: 'all' }, workspaces: [], github,
			linear: { ok: true, connected: true, fetchedAt: NOW, error: null, notificationsError: null, viewerId: 'v', viewer: 'You', teams: [],
				issues: [ticket, makeLinear({ identifier: 'NINJ-15' }), makeLinear({ identifier: 'NINJ-16' })], notifications: [] },
			t3: { ok: true, fetchedAt: NOW, error: null, environments: [], threads },
			factoryIssues: [{
				id: 'owner', repo: 'acme/app', title: 'Order missing', source: ticket.url, pipeline: 'resolve', stage: 'resolve',
				prUrl: pr, prStackUrls: [], needsYou: false, running: false, actionLabel: 'Open case', openDecisionIds: [],
				pendingReviewRoundIds: [], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW
			}],
			reviewSkips: new Set(), unconfiguredReviewRepos: [], ackedIds: new Set(), snoozes: [],
			agentgate: null, digestEnabled: false, cold: false, refreshing: false, now: NOW
		})
		const row = joinCase(null).buckets.pickup.find((w) => w.factoryIssueId === 'owner')!
		expect(row).toMatchObject({ nextStep: 'Resume case', factoryThreadLink: threads[0]!.link, additionalPrUrls: [pr, other, chatOnly.url], prs: [], mergeReadyPr: null })
		expect(row.threads.map((t) => t.title)).toEqual(['Investigation', 'Deploy the NINJ-14 fix', 'Check the review', 'Check the worker'])
		expect(joinCase(null).buckets.pickup.find((w) => w.key === 'linear:NINJ-15')).toMatchObject({
			additionalPrUrls: ['https://github.com/acme/app/pull/59'], prs: [], mergeReadyPr: null
		})
		// If GitHub lists the PR separately, keep its link and verification chat available on the case.
		const listed = joinCase({
			ok: true, fetchedAt: NOW, error: null, login: 'me', rateRemaining: null, reviewsTruncated: false,
			openPrs: [makePr({ number: 45, reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' }), makePr({ number: 59 })],
			mergedPrs: [], mentions: [], reviewsGiven: [], reviewHits: []
		})
		const linked = listed.buckets.pickup.find((w) => w.factoryIssueId === 'owner')!
		expect(linked).toMatchObject({ additionalPrUrls: [pr, other, chatOnly.url], prs: [], mergeReadyPr: null })
		expect(linked.threads.map((t) => t.threadId)).toContain('verify')
		expect(listed.buckets.react.filter((w) => w.mergeReadyPr?.number === 45)).toHaveLength(1)
		// Two reports fixed by the same PR are still one investigation, even with a separate GitHub row.
		for (const key of ['linear:NINJ-15', 'linear:NINJ-16']) {
			const report = listed.buckets.pickup.find((w) => w.key === key)!
			expect(report.threads.map((t) => t.threadId)).toEqual(['direct'])
		}
	})

	test('PR-less Factory issues attach Linear + thread links, and bare-title T3 threads join via linearUrls', () => {
		const lin484 = {
			id: 'l-484', identifier: 'NINJ-484', teamKey: 'NINJ', title: 'Invoice VAT mismatch',
			url: 'https://linear.app/acme/issue/NINJ-484', stateName: 'In Progress', stateType: 'started' as const,
			priority: 'High', project: null, labels: [], assigneeName: 'You', assignedToMe: true,
			updatedAt: NOW - 30_000, completedAt: null, linkedPrUrls: [], blockedBy: []
		}
		const th484 = {
			environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'th-484', title: '484',
			repo: 'acme/app', branch: null, link: 'https://app.t3.codes/threads/local/th-484', status: 'idle', running: false,
			settled: false, snoozed: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
			pullRequests: [], linearUrls: ['https://linear.app/acme/issue/NINJ-484/invoice-vat-mismatch'], updatedAt: NOW - 10_000
		}
		const res = joinCockpit({
			scope: { kind: 'all' },
			workspaces: [],
			github: { ok: true, fetchedAt: NOW, error: null, login: 'me', rateRemaining: 1000, reviewsTruncated: false, openPrs: [], mergedPrs: [], reviewHits: [] },
			linear: { ok: true, connected: true, fetchedAt: NOW, error: null, notificationsError: null, viewerId: 'v', viewer: 'You', teams: [{ id: 't1', key: 'NINJ', name: 'Ninja', states: [] }], issues: [lin484], notifications: [] },
			t3: { ok: true, fetchedAt: NOW, error: null, environments: [{ id: 'local', label: 'Local', local: true, reachable: true, error: null }], threads: [th484] },
			factoryIssues: [{
				id: 'f-483', repo: 'acme/app', title: 'Payment timeout', source: 'https://linear.app/acme/issue/NINJ-483',
				threadLink: 'https://app.t3.codes/threads/local/f-483', pipeline: 'resolve', stage: 'resolve',
				prUrl: null, prStackUrls: [], needsYou: true, running: false, actionLabel: 'Open case',
				openDecisionIds: ['d-483'], openDecisions: [{ id: 'd-483', kind: 'question', question: 'Send reply?', recommendation: 'Send', options: ['Send', 'Hold'], provisional: false }],
				pendingReviewRoundIds: [], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW - 20_000
			}],
			reviewSkips: new Set(), unconfiguredReviewRepos: [], ackedIds: new Set(), snoozes: [],
			agentgate: null, digestEnabled: false, cold: false, refreshing: false, now: NOW
		})
		const row483 = res.buckets.react.find((w) => w.factoryIssueId === 'f-483')!
		expect(row483).toMatchObject({
			key: 'linear:NINJ-483',
			factoryThreadLink: 'https://app.t3.codes/threads/local/f-483',
			sourceLinear: { identifier: 'NINJ-483', url: 'https://linear.app/acme/issue/NINJ-483' }
		})
		const allRows = [...res.buckets.react, ...res.buckets.motion, ...res.buckets.waiting, ...res.buckets.pickup]
		const row484 = allRows.find((w) => w.key === 'linear:NINJ-484')!
		expect(row484.threads.map((t) => t.threadId)).toEqual(['th-484'])
	})
})

describe('a tag on my own open PR', () => {
	test('a tag on my own open PR is an inbox item on its row, acked through cockpit_acks', () => {
		const mine = makePr({
			number: 120,
			mentionComments: [{ id: 'IC_tag', login: 'person-1', at: NOW - 60_000, excerpt: '@person-0 can you check the copy?', url: 'https://github.com/acme/app/pull/120#issuecomment-1' }]
		})
		const join = (acked: string[]) =>
			joinCockpit({
				scope: { kind: 'workspace', id: WS.id },
				workspaces: [WS],
				github: {
					ok: true,
					fetchedAt: NOW,
					error: null,
					login: 'person-0',
					rateRemaining: 4500,
					reviewsTruncated: false,
					openPrs: [mine],
					mergedPrs: [],
					mentions: [],
					reviewsGiven: [],
					reviewHits: []
				},
				linear: null,
				t3: null,
				factoryIssues: [],
				reviewSkips: new Set(),
				unconfiguredReviewRepos: [],
				ackedIds: new Set(acked),
				snoozes: [],
				agentgate: null,
				digestEnabled: false,
				cold: false,
				refreshing: false,
				now: NOW
			})

		const res = join([])
		expect(res.inbox).toMatchObject([
			{ id: 'gh-cmt:IC_tag', kind: 'pr-mention', source: 'github', prAlias: prAliasOf('acme/app', 120), who: 'person-1', title: 'person-1 mentioned you on #120' }
		])
		const row = Object.values(res.buckets).flat().find((w) => w.aliases.includes(prAliasOf('acme/app', 120)))!
		expect(row.unreadUpdates.map((u) => u.id)).toEqual(['gh-cmt:IC_tag'])
		expect(res.inbox[0]!.workItemKey).toBe(row.key)
		expect(res.counts.unreadInbox).toBe(1)

		const acked = join(['gh-cmt:IC_tag'])
		expect(acked.inbox).toEqual([])
		expect(Object.values(acked.buckets).flat().find((w) => w.key === row.key)!.unreadUpdates).toEqual([])
	})

	test('multi-repo scope and saved list without linearTeams filter PRs, follows, and Linear issues identically in Cockpit and Standup', () => {
		const savedList: Workspace = {
			id: 'ws_22334455',
			name: 'Core Pair',
			repos: ['acme/app', 'acme/api'],
			linearTeams: [],
			requireLinearOnPr: false,
			requireReviewToMerge: true,
			standupTime: '09:40',
			standupTimezone: 'UTC'
		}
		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'dev-user',
			rateRemaining: 4500,
			openPrs: [
				makePr({ repo: 'acme/app', number: 1, title: 'App feature' }),
				makePr({ repo: 'acme/api', number: 2, title: 'Api feature' }),
				makePr({ repo: 'acme/other', number: 3, title: 'Other feature' })
			],
			mergedPrs: [
				makePr({ repo: 'acme/api', number: 4, state: 'merged', mergedAt: NOW - 2 * 3600_000, title: 'Api shipped' }),
				makePr({ repo: 'acme/other', number: 5, state: 'merged', mergedAt: NOW - 2 * 3600_000, title: 'Other shipped' })
			],
			reviewsGiven: [],
			reviewHits: []
		}
		const linear: LinearCockpitSnapshot = {
			ok: true,
			connected: true,
			fetchedAt: NOW,
			error: null,
			teams: [
				{ key: 'CORE', name: 'Core' },
				{ key: 'OTHER', name: 'Other' }
			],
			issues: [
				{
					id: 'l-open-unlinked',
					identifier: 'OTHER-9',
					teamKey: 'OTHER',
					title: 'Unlinked open issue',
					url: 'https://linear.app/acme/issue/OTHER-9',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true,
					linkedPrUrls: [],
					updatedAt: NOW - 3600_000,
					blockedBy: [],
					comments: []
				},
				{
					id: 'l-done-unlinked',
					identifier: 'OTHER-10',
					teamKey: 'OTHER',
					title: 'Unlinked completed issue',
					url: 'https://linear.app/acme/issue/OTHER-10',
					stateName: 'Done',
					stateType: 'completed',
					assignedToMe: true,
					linkedPrUrls: [],
					updatedAt: NOW - 3600_000,
					completedAt: NOW - 3600_000,
					blockedBy: [],
					comments: []
				},
				{
					id: 'l-open-linked',
					identifier: 'CORE-1',
					teamKey: 'CORE',
					title: 'Linked app issue',
					url: 'https://linear.app/acme/issue/CORE-1',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true,
					linkedPrUrls: ['https://github.com/acme/app/pull/1'],
					updatedAt: NOW - 3600_000,
					blockedBy: [],
					comments: []
				}
			],
			notifications: ['OTHER-9', 'CORE-1'].map((id) => ({
				id, issueIdentifier: id, who: 'alex', createdAt: NOW, type: 'issueMention', excerpt: 'Question', url: `https://linear.app/acme/issue/${id}`
			}))
		}
		const follows = [
			{
				alias: 'pr:acme/api#99',
				kind: 'pr' as const,
				repo: 'acme/api',
				title: 'Followed api PR',
				url: 'https://github.com/acme/api/pull/99',
				state: 'open',
				events: [],
				lastEventAt: NOW - 1000,
				lastSeenAt: 0,
				addedBy: 'auto' as const,
				addedAt: NOW - 2000
			},
			{
				alias: 'pr:acme/other#88',
				kind: 'pr' as const,
				repo: 'acme/other',
				title: 'Followed other PR',
				url: 'https://github.com/acme/other/pull/88',
				state: 'open',
				events: [],
				lastEventAt: NOW - 1000,
				lastSeenAt: 0,
				addedBy: 'auto' as const,
				addedAt: NOW - 2000
			}
		]
		const runScope = (scope: { kind: 'repos'; repos: string[] } | { kind: 'workspace'; id: string }) => {
			const cockpit = joinCockpit({
				scope,
				workspaces: [savedList],
				github,
				linear,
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
				now: NOW
			})
			const standup = buildStandup({ notes: [], cockpit, github, linear, t3: null, windowMode: '24h', now: NOW })
			return { cockpit, standup }
		}

		const byRepos = runScope({ kind: 'repos', repos: ['acme/app', 'acme/api'] })
		const byWs = runScope({ kind: 'workspace', id: savedList.id })

		const itemKeys = (c: typeof byRepos.cockpit) => Object.values(c.buckets).flat().map((w) => w.key).sort()
		expect(itemKeys(byRepos.cockpit)).toEqual(itemKeys(byWs.cockpit))
		// A merged PR with no open ticket belongs in Shipped, without an invented follow-up.
		expect(itemKeys(byRepos.cockpit)).toEqual(['linear:CORE-1', 'pr:acme/api#2'])
		for (const { cockpit } of [byRepos, byWs]) {
			expect(cockpit.buckets.wrapup).toEqual([])
			expect(cockpit.inbox.map((n) => n.id)).toEqual(['lin-notif:CORE-1'])
		}
		expect(itemKeys(byRepos.cockpit)).not.toContain('linear:OTHER-9')
		expect(itemKeys(byRepos.cockpit)).not.toContain('pr:acme/other#3')

		const shippedKeys = (s: typeof byRepos.standup) => s.sections.shipped.map((i) => i.key).sort()
		expect(shippedKeys(byRepos.standup)).toEqual(shippedKeys(byWs.standup))
		expect(shippedKeys(byRepos.standup)).toEqual(['pr:acme/api#4'])
	})
})

describe('cockpit server routes, cockpit_cache warm restart, SSE isolation, and CLI', () => {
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

	test('GET /api/cockpit is read-only, persists across restart in cockpit_cache, enforces cooldown, and isolates emitCockpit from wait_for_update', async () => {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-1',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Synthetic feature',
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
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 60_000, cockpitManualCooldownMs: 0 })

		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		h.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': {
				out: {
					data: {
						rateLimit: { cost: 14, remaining: 4200, resetAt: '2026-12-02T13:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									repository: {
										nameWithOwner: 'acme/app',
										defaultBranchRef: { name: 'main' },
										squashMergeAllowed: true,
										mergeCommitAllowed: false,
										rebaseMergeAllowed: false,
										deleteBranchOnMerge: true,
										viewerDefaultMergeMethod: 'SQUASH'
									},
									number: 101,
									title: 'TEAM-42 ready PR',
									url: 'https://github.com/acme/app/pull/101',
									body: '',
									state: 'OPEN',
									isDraft: false,
									createdAt: '2026-12-02T08:00:00Z',
									updatedAt: '2026-12-02T09:00:00Z',
									baseRefName: 'main',
									headRefName: 'feat/team-42',
									headRefOid: '1'.repeat(40),
									reviewDecision: 'APPROVED',
									mergeable: 'MERGEABLE',
									mergeStateStatus: 'CLEAN',
									isInMergeQueue: false,
									viewerCanUpdateBranch: false,
									autoMergeRequest: null,
									reviewRequests: { nodes: [] },
									latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-12-02T09:00:00Z', author: { login: 'person-1', __typename: 'User' } }] },
									reviews: { nodes: [] },
									reviewThreads: { nodes: [] },
									commits: commitChecks('1'.repeat(40))
								}
							]
						}
					}
				}
			},
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4199 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4198 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4197 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4196 }, search: { issueCount: 0, nodes: [] } } } }
		})

		// Cold before first refresh; GET records zero mutations.
		const coldRes = await h.call('GET', '/api/cockpit')
		expect(coldRes.status).toBe(200)
		expect(coldRes.body.cold).toBe(true)
		expect(h.gh.calls()).toHaveLength(0)
		expect(lin.mutations()).toHaveLength(0)

		// A refresh moves the Cockpit's sequence on the long-poll, and not the factory's.
		const before = (await h.call('GET', '/api/changes?after=0&wait=0')).body
		const refRes = await h.call('POST', '/api/cockpit/refresh', {})
		expect(refRes.status).toBe(200)
		const after = (await h.call('GET', `/api/changes?after=${before.seq}&cockpitAfter=${before.cockpitSeq}&wait=2`)).body
		expect(after.cockpitSeq).toBeGreaterThan(before.cockpitSeq)
		expect(after.seq).toBe(before.seq)

		// Auto refresh within 60s cooldown is throttled.
		const throttled = await h.call('POST', '/api/cockpit/refresh', { auto: true })
		expect(throttled.body.throttled).toBe(true)

		const warm = await h.call('GET', '/api/cockpit')
		expect(warm.body.cold).toBe(false)
		expect(warm.body.buckets.react[0].key).toBe('linear:TEAM-42')
		expect(warm.body.buckets.react[0].mergeReadyPr.number).toBe(101)
		expect(lin.mutations()).toHaveLength(0)

		// Restart server: cockpit_cache hydrates immediately (cold: false without another refresh).
		h.restart()
		const afterRestart = await h.call('GET', '/api/cockpit')
		expect(afterRestart.body.cold).toBe(false)
		expect(afterRestart.body.buckets.react[0].key).toBe('linear:TEAM-42')

		// CLI `factory cockpit --cached` prints valid CockpitResponse JSON (async spawn so in-process server stays responsive).
		const cli = Bun.spawn(['bun', join(APP_DIR, 'cli.ts'), 'cockpit', '--cached'], {
			env: { ...process.env, FACTORY_PORT: String(h.port), FACTORY_HOME: join(h.dir, 'home') },
			stdout: 'pipe',
			stderr: 'pipe'
		})
		const [stdout, exitCode] = await Promise.all([new Response(cli.stdout).text(), cli.exited])
		expect(exitCode).toBe(0)
		const printed = JSON.parse(stdout)
		expect(printed.buckets.react[0].key).toBe('linear:TEAM-42')
	})
})
