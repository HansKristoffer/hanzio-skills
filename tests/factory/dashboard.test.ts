import { afterEach, describe, expect, test } from 'bun:test'
import {
	DASHBOARD_LINEAR_ISSUES_QUERY,
	DASHBOARD_LINEAR_USERS_QUERY,
	fetchDashboardSnapshot,
	fetchGitHubDashboardSnapshot,
	fetchLinearDashboardSnapshot,
	fetchT3DashboardSnapshot
} from '../../.claude/skills/factory/app/dashboard-sources.ts'
import {
	businessDurationMs,
	classifyIssueType,
	classifyReviewComment,
	computeDashboardStats,
	computeDeveloperScore,
	DASHBOARD_SNAPSHOT_VERSION,
	normalizeDashboardDays,
	formatDashboardDevs,
	inferScopeLinearTeams,
	isSubstantiveReviewSummary,
	parseDashboardDevs,
	resolveLinearUserIds,
	type DashboardFactoryIssue,
	type DashboardLinearIssue,
	type DashboardPr,
	type DashboardReviewGiven,
	type DashboardSnapshot,
	type DashboardT3Thread
} from '../../.claude/skills/factory/app/dashboard-stats.ts'
import { fakeLinearServer, LINEAR_MAX_COMPLEXITY, linearComplexity } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import type { Workspace } from '../../.claude/skills/factory/app/workspaces.ts'
import { loadPage } from './fixtures/page.ts'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-03T20:00:00Z')

/** A GitHub review thread node started by `starter` a day ago, with an optional reply by `replier`. */
function givenThread(flags: { isResolved?: boolean; isOutdated?: boolean }, starter: string, replier: string | null = null, reviewState = 'COMMENTED') {
	const at = new Date(Date.now() - DAY).toISOString()
	const author = (login: string) => ({ login, __typename: login.endsWith('[bot]') ? 'Bot' : 'User' })
	return {
		isResolved: flags.isResolved === true,
		isOutdated: flags.isOutdated === true,
		comments: {
			nodes: [
				{ author: author(starter), body: 'Consider a guard here', createdAt: at, pullRequestReview: { state: reviewState } },
				...(replier ? [{ author: author(replier), body: 'Done', createdAt: at, pullRequestReview: { state: 'COMMENTED' } }] : [])
			]
		}
	}
}


function makePr(over: Partial<DashboardPr> & { number: number; title: string }): DashboardPr {
	const repo = over.repo ?? 'acme/app'
	return {
		repo,
		defaultBranch: 'main',
		url: `https://github.com/${repo}/pull/${over.number}`,
		state: 'open',
		isDraft: false,
		baseRef: 'main',
		headRef: `feat/pr-${over.number}`,
		createdAt: NOW - 2 * DAY,
		updatedAt: NOW - DAY,
		mergedAt: null,
		closedAt: null,
		additions: 120,
		deletions: 30,
		changedFiles: 4,
		readyForReviewAt: null,
		firstReviewRequestedAt: null,
		firstHumanReviewAt: null,
		hasActiveReviewRequest: false,
		humanReviewCount: 0,
		linearIds: [],
		...over
	}
}

function makeLinear(over: Partial<DashboardLinearIssue> & { identifier: string; title: string }): DashboardLinearIssue {
	const teamKey = over.teamKey ?? over.identifier.split('-')[0] ?? 'TEAM'
	return {
		id: `lin-${over.identifier}`,
		teamKey,
		url: `https://linear.app/acme/issue/${over.identifier}`,
		stateName: 'In Progress',
		stateType: 'started',
		priority: 'Medium',
		labels: [],
		assignedToMe: true,
		createdByMe: false,
		linkedPrUrls: [],
		createdAt: NOW - 5 * DAY,
		updatedAt: NOW - DAY,
		startedAt: NOW - 4 * DAY,
		completedAt: null,
		canceledAt: null,
		history: [],
		...over
	}
}

function makeThread(over: Partial<DashboardT3Thread> & { threadId: string; title: string }): DashboardT3Thread {
	return {
		environmentId: 'env-local',
		repo: 'acme/app',
		branch: null,
		createdBy: 'user',
		creationSource: 'web',
		settled: false,
		settledAt: null,
		createdAt: NOW - 3 * DAY,
		updatedAt: NOW - 2 * DAY,
		pullRequestCount: 0,
		openPullRequestCount: 0,
		pullRequests: [],
		...over
	}
}

function makeSnapshot(over: {
	prs?: DashboardPr[]
	reviews?: DashboardReviewGiven[]
	linear?: DashboardLinearIssue[]
	threads?: DashboardT3Thread[]
	linearConnected?: boolean
	authoredTruncated?: boolean
	exactCounts?: DashboardSnapshot['github']['exactCounts']
}): DashboardSnapshot {
	return {
		schemaVersion: DASHBOARD_SNAPSHOT_VERSION,
		scopeKey: '',
		fetchedAt: NOW,
		lookbackDays: 90,
		github: {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'dev-user',
			authoredPrs: over.prs ?? [],
			authoredTruncated: over.authoredTruncated ?? false,
			authoredTotalCount: over.prs?.length ?? 0,
			reviewsGiven: over.reviews ?? [],
			reviewsTruncated: false,
			...(over.exactCounts ? { exactCounts: over.exactCounts } : {})
		},
		linear: {
			ok: true,
			connected: over.linearConnected ?? true,
			fetchedAt: NOW,
			error: null,
			teams: ['ADMIN', 'OTHER'],
			issues: over.linear ?? [],
			truncated: false
		},
		t3: {
			ok: true,
			fetchedAt: NOW,
			error: null,
			threads: over.threads ?? [],
			truncated: false
		}
	}
}

const WS_ACME: Workspace = {
	id: 'ws_11223344',
	name: 'Acme',
	repos: ['acme/app', 'acme/api'],
	linearTeams: ['ADMIN'],
	requireLinearOnPr: true,
	requireReviewToMerge: true,
	standupTime: '09:40',
	standupTimezone: 'UTC'
}

describe('dashboard-stats pure engine', () => {
	test('classifyIssueType prioritizes Linear Issue Type group, strips emojis, and falls back to Factory kind and commit prefixes', () => {
		expect(
			classifyIssueType({
				labels: [
					{ name: 'admin 📊', color: '#4cb782', group: 'Deployable apps' },
					{ name: 'feat ✨', color: '#4cb782', group: 'Issue Type' }
				]
			}).label
		).toBe('Feature')

		expect(
			classifyIssueType({
				labels: [{ name: 'bug 🐛', color: '#eb5757', group: 'Issue Type' }]
			}).label
		).toBe('Bug')

		expect(
			classifyIssueType({
				labels: [{ name: 'optimization ⚙️', color: '#95a2b3', group: 'Issue Type' }]
			}).label
		).toBe('Performance')

		expect(
			classifyIssueType({
				labels: [{ name: 'chore 🔩', color: '#f2994a', group: 'Issue Type' }]
			}).label
		).toBe('Chore')

		expect(classifyIssueType({ factoryKind: 'bug', titles: ['Something broke'] }).label).toBe('Bug')
		expect(classifyIssueType({ titles: ['refactor(admin): split helpers'] }).label).toBe('Refactor')
		expect(classifyIssueType({ titles: ['perf(web): lazy load charts'] }).label).toBe('Performance')
		expect(classifyIssueType({ titles: ['Untagged ticket title'] }).label).toBe('Untyped')
	})

	test('inferScopeLinearTeams maps single repo through workspace config and PR IDs without leaking unrelated teams', () => {
		const teamsForAcmeApp = inferScopeLinearTeams({
			scope: { kind: 'repo', repo: 'acme/app' },
			workspaces: [WS_ACME],
			scopedPrs: [],
			allTeamKeys: ['ADMIN', 'OTHER']
		})
		expect([...(teamsForAcmeApp ?? [])]).toEqual(['ADMIN'])

		const teamsForSideRepo = inferScopeLinearTeams({
			scope: { kind: 'repo', repo: 'side/tool' },
			workspaces: [WS_ACME],
			scopedPrs: [makePr({ repo: 'side/tool', number: 1, title: 'feat: helper' })],
			allTeamKeys: ['ADMIN', 'OTHER']
		})
		expect([...(teamsForSideRepo ?? [])]).toEqual([])
	})

	test('computes PR funnel with stacked PRs, closed unmerged, merge %, and distinct issue ratio', () => {
		const prs: DashboardPr[] = [
			// 3-PR stack for ADMIN-10: 2 merged, 1 in review
			makePr({
				number: 101,
				title: 'feat(app): base (ADMIN-10)',
				state: 'merged',
				headRef: 's1',
				baseRef: 'main',
				createdAt: NOW - 5 * DAY,
				readyForReviewAt: NOW - 4 * DAY,
				mergedAt: NOW - 3 * DAY,
				linearIds: ['ADMIN-10']
			}),
			makePr({
				number: 102,
				title: 'feat(app): layer 2 (ADMIN-10)',
				state: 'merged',
				headRef: 's2',
				baseRef: 's1',
				createdAt: NOW - 4 * DAY,
				readyForReviewAt: NOW - 3 * DAY,
				mergedAt: NOW - 2 * DAY,
				linearIds: ['ADMIN-10']
			}),
			makePr({
				number: 103,
				title: 'feat(app): layer 3 (ADMIN-10)',
				state: 'open',
				isDraft: false,
				headRef: 's3',
				baseRef: 's2',
				createdAt: NOW - 2 * DAY,
				firstReviewRequestedAt: NOW - 2 * DAY,
				hasActiveReviewRequest: true,
				linearIds: ['ADMIN-10']
			}),
			// 1 draft PR (not yet in review)
			makePr({
				number: 104,
				title: 'perf(app): bundle trim',
				state: 'open',
				isDraft: true,
				headRef: 'perf-1',
				baseRef: 'main',
				createdAt: NOW - 1 * DAY
			}),
			// 1 closed unmerged PR that reached review
			makePr({
				number: 105,
				title: 'chore: superseded approach',
				state: 'closed',
				isDraft: false,
				headRef: 'old-1',
				baseRef: 'main',
				createdAt: NOW - 6 * DAY,
				firstReviewRequestedAt: NOW - 5 * DAY,
				closedAt: NOW - 4 * DAY
			}),
			// 1 PR in another repo (must be excluded when scoped to acme/app)
			makePr({
				repo: 'other/repo',
				number: 999,
				title: 'fix: outside scope',
				state: 'merged',
				createdAt: NOW - 2 * DAY,
				mergedAt: NOW - 1 * DAY
			})
		]

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ prs }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		expect(stats.prFunnel.created).toBe(5)
		expect(stats.prFunnel.reachedReview).toBe(4) // 101, 102, 103, 105 (not draft 104)
		expect(stats.prFunnel.merged).toBe(2)
		expect(stats.prFunnel.closedUnmerged).toBe(1)
		expect(stats.prFunnel.mergeRatePct).toBe(40) // 2 / 5
		expect(stats.prFunnel.resolvedMergeRatePct).toBe(67) // 2 / (2 + 1)
		expect(stats.prFunnel.stackedPrs).toBe(2) // 102 and 103
		expect(stats.prFunnel.distinctIssues).toBe(3) // ADMIN-10, #104, #105
		expect(stats.prFunnel.avgPrsPerIssue).toBe(1.7)
		expect(stats.prFunnel.draftToReviewMedianMs).toBe(24 * HOUR)
		expect(stats.prFunnel.reviewToMergeMedianMs).toBe(24 * HOUR)
	})

	test('computes Issues funnel counts, step dwell times, and assigned vs worked-on issue types pie chart', () => {
		const linear: DashboardLinearIssue[] = [
			// Completed issue with full history: assigned -> +12h started -> +24h review -> +6h merged
			makeLinear({
				identifier: 'ADMIN-1',
				title: 'Ship export filter',
				stateName: 'Done',
				stateType: 'completed',
				labels: [{ name: 'feat ✨', color: '#4cb782', group: 'Issue Type' }],
				createdAt: NOW - 6 * DAY,
				startedAt: NOW - 5.5 * DAY,
				completedAt: NOW - 4.25 * DAY,
				updatedAt: NOW - 4.25 * DAY,
				history: [
					{ at: NOW - 6 * DAY, fromStateName: null, fromStateType: null, toStateName: 'Todo', toStateType: 'unstarted', assignedToMe: true },
					{ at: NOW - 5.5 * DAY, fromStateName: 'Todo', fromStateType: 'unstarted', toStateName: 'In Progress', toStateType: 'started', assignedToMe: false },
					{ at: NOW - 4.5 * DAY, fromStateName: 'In Progress', fromStateType: 'started', toStateName: 'In Review', toStateType: 'started', assignedToMe: false },
					{ at: NOW - 4.25 * DAY, fromStateName: 'In Review', fromStateType: 'started', toStateName: 'Done', toStateType: 'completed', assignedToMe: false }
				]
			}),
			// Issue currently in review
			makeLinear({
				identifier: 'ADMIN-2',
				title: 'Fix tax rounding',
				stateName: 'In Review',
				stateType: 'started',
				labels: [{ name: 'bug 🐛', color: '#eb5757', group: 'Issue Type' }],
				createdAt: NOW - 3 * DAY,
				startedAt: NOW - 2.5 * DAY,
				updatedAt: NOW - 1 * DAY,
				history: [
					{ at: NOW - 3 * DAY, fromStateName: null, fromStateType: null, toStateName: 'Todo', toStateType: 'unstarted', assignedToMe: true },
					{ at: NOW - 2.5 * DAY, fromStateName: 'Todo', fromStateType: 'unstarted', toStateName: 'In Progress', toStateType: 'started', assignedToMe: false },
					{ at: NOW - 1.5 * DAY, fromStateName: 'In Progress', fromStateType: 'started', toStateName: 'In Review', toStateType: 'started', assignedToMe: false }
				]
			}),
			// Issue still in Backlog (assigned, not started)
			makeLinear({
				identifier: 'ADMIN-3',
				title: 'Upgrade build tool',
				stateName: 'Backlog',
				stateType: 'backlog',
				labels: [{ name: 'chore 🔩', color: '#f2994a', group: 'Issue Type' }],
				createdAt: NOW - 2 * DAY,
				startedAt: null,
				updatedAt: NOW - 2 * DAY
			}),
			// Issue in another team (must stay out of acme/app scope!)
			makeLinear({
				identifier: 'OTHER-9',
				teamKey: 'OTHER',
				title: 'Other team task',
				stateName: 'Done',
				stateType: 'completed',
				labels: [{ name: 'docs 📝', color: '#26b5ce', group: 'Issue Type' }],
				createdAt: NOW - 2 * DAY,
				startedAt: NOW - 2 * DAY,
				completedAt: NOW - 1 * DAY
			})
		]

		// Extra standalone idea PR worked on (not assigned in Linear)
		const prs: DashboardPr[] = [
			makePr({ number: 200, title: 'perf(admin): split bundle', isDraft: true, createdAt: NOW - 1 * DAY })
		]

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ prs, linear }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		expect(stats.issuesFunnel.source).toBe('linear')
		const flow = stats.issuesFunnel.cohorts.assigned
		expect(flow.sankey.nodes.map((n) => [n.id, n.value])).toEqual([
			['assigned', 3],
			['started', 2],
			['review', 2],
			['open', 2],
			['merged', 1]
		])
		// Assigned->Started: ADMIN-1 and ADMIN-2 12h each; Started->Review: 24h each; Review->Merged: ADMIN-1 6h.
		expect(flow.stepTimes.map((t) => [t.key, t.timeMs])).toEqual([
			['entry', 12 * HOUR],
			['started', 24 * HOUR],
			['review', 6 * HOUR]
		])
		// Total cycle (started->merged): ADMIN-1 (30h)
		expect(stats.issuesFunnel.endToEndMedianMs).toBe(30 * HOUR)

		// Assigned types: Feature (1), Bug (1), Chore (1)
		expect(stats.issueTypes.assigned.total).toBe(3)
		expect(stats.issueTypes.assigned.slices.map((s) => s.label).sort()).toEqual(['Bug', 'Chore', 'Feature'])
		// Worked on types: Feature (ADMIN-1), Bug (ADMIN-2), Performance (PR #200) - NOT Chore (ADMIN-3 still unstarted)
		expect(stats.issueTypes.workedOn.total).toBe(3)
		expect(stats.issueTypes.workedOn.slices.map((s) => s.label).sort()).toEqual(['Bug', 'Feature', 'Performance'])
	})

	test('computes Ideas funnel from local threads, refinement, review PR, to merge while excluding external tickets', () => {
		const threads: DashboardT3Thread[] = [
			// Idea 1: local thread only (settled without PR -> dropped)
			makeThread({ threadId: 't-local-drop', title: 'Explore graph DB idea', settled: true, settledAt: NOW - 2 * DAY, createdAt: NOW - 4 * DAY }),
			// Idea 2: local thread -> draft PR (in refinement)
			makeThread({
				threadId: 't-refine',
				title: 'PostHog tracing exploration',
				branch: 'hk/posthog',
				createdAt: NOW - 3 * DAY,
				pullRequestCount: 1,
				openPullRequestCount: 1,
				pullRequests: [{ repository: 'acme/app', number: 301, url: 'https://github.com/acme/app/pull/301', state: 'open' }]
			}),
			// Idea 3: local thread -> review PR -> merged (settled thread with empty pullRequests array matched via heuristic!)
			makeThread({
				threadId: 't-merged',
				title: 'Quick keyboard shortcut overlay',
				createdAt: NOW - 5 * DAY,
				updatedAt: NOW - 4 * DAY,
				settled: true,
				settledAt: NOW - 4 * DAY,
				pullRequestCount: 1,
				openPullRequestCount: 0,
				pullRequests: []
			}),
			// External assigned Linear ticket thread (must NOT count as an idea!)
			makeThread({
				threadId: 't-external',
				title: 'Work on ADMIN-500 assigned bug',
				createdAt: NOW - 2 * DAY
			}),
			// Automated agent thread (must NOT count as user idea)
			makeThread({
				threadId: 't-agent',
				title: 'Scheduled triage check',
				createdBy: 'agent',
				creationSource: 'mcp',
				createdAt: NOW - 2 * DAY
			})
		]
		const prs: DashboardPr[] = [
			makePr({ number: 301, title: 'feat: PostHog tracing', isDraft: true, headRef: 'hk/posthog', createdAt: NOW - 2.5 * DAY }),
			makePr({
				number: 302,
				title: 'feat: Quick keyboard shortcut overlay',
				state: 'merged',
				isDraft: false,
				createdAt: NOW - 4.8 * DAY,
				readyForReviewAt: NOW - 4.5 * DAY,
				mergedAt: NOW - 4 * DAY
			})
		]
		const linear: DashboardLinearIssue[] = [
			makeLinear({ identifier: 'ADMIN-500', title: 'Assigned bug from PM', createdByMe: false }),
			// Idea 4: self-created Refine ticket in Linear
			makeLinear({
				identifier: 'ADMIN-600',
				title: 'My internal cleanup idea',
				stateName: 'Refine',
				stateType: 'backlog',
				createdByMe: true,
				createdAt: NOW - 1 * DAY,
				startedAt: null
			})
		]

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ prs, linear, threads }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		expect(stats.ideasFunnel.created).toBe(4) // t-local-drop, t-refine, t-merged, ADMIN-600
		expect(stats.ideasFunnel.refinement).toBe(3) // t-refine, t-merged, ADMIN-600
		expect(stats.ideasFunnel.review).toBe(1) // t-merged
		expect(stats.ideasFunnel.merged).toBe(1) // t-merged
		expect(stats.ideasFunnel.droppedOrSettled).toBe(1) // t-local-drop
		expect(stats.ideasFunnel.overallMergePct).toBe(25)
	})

	test('computes Reviews done, merged share, verdicts, response time, and Factory-assisted count', () => {
		const reviews: DashboardReviewGiven[] = [
			{
				repo: 'acme/app',
				number: 401,
				url: 'https://github.com/acme/app/pull/401',
				title: 'feat: peer PR 1',
				author: 'alice',
				prState: 'merged',
				prCreatedAt: NOW - 4 * DAY,
				prReadyAt: NOW - 4 * DAY,
				prMergedAt: NOW - 2 * DAY,
				myReviews: [
					{ at: NOW - 3.5 * DAY, state: 'CHANGES_REQUESTED' },
					{ at: NOW - 2.5 * DAY, state: 'APPROVED' }
				],
				threads: [
					{ at: NOW - 3.5 * DAY, resolved: true, outdated: false, authorReplied: false },
					{ at: NOW - 3.5 * DAY, resolved: false, outdated: false, authorReplied: false },
					{ at: NOW - 40 * DAY, resolved: false, outdated: false, authorReplied: false }
				]
			},
			{
				repo: 'acme/app',
				number: 402,
				url: 'https://github.com/acme/app/pull/402',
				title: 'fix: peer PR 2',
				author: 'bob',
				prState: 'open',
				prCreatedAt: NOW - 2 * DAY,
				prReadyAt: NOW - 2 * DAY,
				prMergedAt: null,
				myReviews: [{ at: NOW - 1.5 * DAY, state: 'CHANGES_REQUESTED' }],
				threads: [
					{ at: NOW - 1.5 * DAY, resolved: false, outdated: false, authorReplied: false },
					{ at: NOW - 1.5 * DAY, resolved: false, outdated: false, authorReplied: true }
				]
			},
			{
				repo: 'acme/app',
				number: 403,
				url: 'https://github.com/acme/app/pull/403',
				title: 'docs: peer PR 3',
				author: 'carol',
				prState: 'closed',
				prCreatedAt: NOW - 5 * DAY,
				prReadyAt: null,
				prMergedAt: null,
				myReviews: [{ at: NOW - 4.5 * DAY, state: 'COMMENTED' }],
				threads: [{ at: NOW - 4.5 * DAY, resolved: false, outdated: false, authorReplied: false }]
			}
		]

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ reviews }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(['https://github.com/acme/app/pull/401']),
			warm: true,
			refreshing: false,
			now: NOW
		})

		expect(stats.reviews.prsReviewed).toBe(3)
		expect(stats.reviews.totalRounds).toBe(4)
		expect(stats.reviews.merged).toBe(1)
		expect(stats.reviews.open).toBe(1)
		expect(stats.reviews.closed).toBe(1)
		expect(stats.reviews.mergedPct).toBe(33)
		expect(stats.reviews.verdicts).toEqual({ approved: 1, changesRequested: 1, commented: 1 })
		expect(stats.reviews.medianResponseMs).toBe(12 * HOUR)
		expect(stats.reviews.factoryAssisted).toBe(1)
		// The 40-day-old thread falls outside the window; awaiting and closed-PR threads are not settled.
		expect(stats.reviews.comments).toEqual({
			total: 5,
			resolved: 1,
			addressed: 1,
			ignored: 1,
			awaiting: 1,
			closedPr: 1,
			actedOnPct: 67,
			ignoredPct: 33,
			prevActedOnPct: null,
			factoryAssisted: { total: 2, resolved: 1, addressed: 0, ignored: 1, awaiting: 0, closedPr: 0, actedOnPct: 50, ignoredPct: 50 }
		})
	})

	test('builds flow-conserving Sankey graphs with Assigned + Ideas dual entry and Open/Merged/Closed outcomes', () => {
		const assertConserved = (g: { total: number; nodes: { id: string; column: number; value: number }[]; links: { source: string; target: string; value: number }[] }) => {
			const maxCol = Math.max(0, ...g.nodes.map((n) => n.column))
			const entrySum = g.nodes.filter((n) => n.column === 0).reduce((s, n) => s + n.value, 0)
			const exitSum = g.nodes.filter((n) => n.column === maxCol).reduce((s, n) => s + n.value, 0)
			expect(entrySum).toBe(g.total)
			expect(exitSum).toBe(g.total)
			for (const n of g.nodes) {
				const outSum = g.links.filter((l) => l.source === n.id).reduce((s, l) => s + l.value, 0)
				const inSum = g.links.filter((l) => l.target === n.id).reduce((s, l) => s + l.value, 0)
				if (n.column < maxCol) expect(outSum).toBe(n.value)
				if (n.column > 0) expect(inSum).toBe(n.value)
			}
		}

		const prs = [
			makePr({ number: 1, title: 'feat: assigned shipped (ENG-1)', state: 'merged', createdAt: NOW - 4 * DAY, readyForReviewAt: NOW - 3 * DAY, mergedAt: NOW - 1 * DAY, linearIds: ['ENG-1'] }),
			makePr({ number: 2, title: 'feat: self idea shipped', state: 'merged', createdAt: NOW - 3 * DAY, readyForReviewAt: NOW - 2 * DAY, mergedAt: NOW - 1 * DAY }),
			makePr({ number: 3, title: 'chore: closed draft', state: 'closed', isDraft: true, createdAt: NOW - 2 * DAY, closedAt: NOW - 1 * DAY })
		]
		const linearIssues: DashboardLinearIssue[] = [
			{
				id: 'l-1', identifier: 'ENG-1', teamKey: 'ENG', title: 'Assigned shipped', url: 'https://linear.app/x/ENG-1',
				stateName: 'Done', stateType: 'completed', priority: 2, labels: [], assignedToMe: true, createdByMe: false,
				linkedPrUrls: [prs[0]!.url], createdAt: NOW - 5 * DAY, updatedAt: NOW - 1 * DAY, startedAt: NOW - 4 * DAY, completedAt: NOW - 1 * DAY, canceledAt: null, history: []
			},
			{
				id: 'l-2', identifier: 'ENG-2', teamKey: 'ENG', title: 'Assigned waiting', url: 'https://linear.app/x/ENG-2',
				stateName: 'Todo', stateType: 'unstarted', priority: 3, labels: [], assignedToMe: true, createdByMe: false,
				linkedPrUrls: [], createdAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY, startedAt: null, completedAt: null, canceledAt: null, history: []
			},
			{
				id: 'l-3', identifier: 'ENG-3', teamKey: 'ENG', title: 'Assigned canceled', url: 'https://linear.app/x/ENG-3',
				stateName: 'Canceled', stateType: 'canceled', priority: 3, labels: [], assignedToMe: true, createdByMe: false,
				linkedPrUrls: [], createdAt: NOW - 3 * DAY, updatedAt: NOW - 1 * DAY, startedAt: null, completedAt: null, canceledAt: NOW - 1 * DAY, history: []
			}
		]
		const threads: DashboardT3Thread[] = [
			{
				environmentId: 'env-1', threadId: 't-idea-open', repo: 'acme/app', title: 'Explore new cache', branch: null,
				createdBy: 'user', creationSource: 'web', settled: false, settledAt: null,
				createdAt: NOW - 1 * DAY, updatedAt: NOW - 2 * HOUR, pullRequestCount: 0, openPullRequestCount: 0, pullRequests: []
			}
		]
		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ prs, linearIssues, threads }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		assertConserved(stats.issuesFunnel.sankey)
		assertConserved(stats.issuesFunnel.cohorts.all.sankey)
		assertConserved(stats.issuesFunnel.cohorts.assigned.sankey)
		assertConserved(stats.issuesFunnel.cohorts.ideas.sankey)
		assertConserved(stats.prFunnel.sankey)
		assertConserved(stats.ideasFunnel.sankey)
		const entryIds = stats.issuesFunnel.sankey.nodes.filter((n) => n.column === 0).map((n) => n.id)
		expect(entryIds).toEqual(['assigned', 'ideas'])
		const outcomeIds = stats.issuesFunnel.sankey.nodes.filter((n) => n.column === 3).map((n) => n.id)
		expect(outcomeIds).toEqual(['open', 'merged', 'closed'])
		expect(stats.issuesFunnel.sankey.nodes.find((n) => n.id === 'merged')?.label).toBe('Completed')
		expect(stats.prFunnel.sankey.nodes.find((n) => n.id === 'merged')?.label).toBe('Merged')
		// Cohort tabs isolate Assigned vs Ideas strictly and sum back to All.
		expect(stats.issuesFunnel.cohorts.assigned.sankey.nodes.filter((n) => n.column === 0).map((n) => n.id)).toEqual(['assigned'])
		expect(stats.issuesFunnel.cohorts.ideas.sankey.nodes.filter((n) => n.column === 0).map((n) => n.id)).toEqual(['ideas'])
		expect(stats.issuesFunnel.cohorts.assigned.total + stats.issuesFunnel.cohorts.ideas.total).toBe(stats.issuesFunnel.cohorts.all.total)
	})

	test('Linear dashboard query stays well under Linear max complexity limit', () => {
		const cost = linearComplexity(DASHBOARD_LINEAR_ISSUES_QUERY)
		expect(cost).toBeGreaterThan(0)
		expect(cost).toBeLessThan(LINEAR_MAX_COMPLEXITY)
	})

	test('classifyReviewComment parses Conventional Comments with emojis, HTML comments, decorations, and review verdicts', () => {
		// Kanpla-style emoji + markdown bold prefixes
		expect(classifyReviewComment('**🧨issue:** \nThis breaks the invoice transition.', 'COMMENTED')).toMatchObject({
			type: 'issue',
			blocking: true
		})
		expect(classifyReviewComment('**🎯suggestion (non-blocking):**\nCould we rename this?', 'COMMENTED')).toMatchObject({
			type: 'suggestion',
			blocking: false
		})
		expect(classifyReviewComment('**🎯suggestion (blocking):**\nMust handle null case.', 'COMMENTED')).toMatchObject({
			type: 'suggestion',
			blocking: true
		})
		expect(classifyReviewComment('**🎯suggestion:**\nConsider the global confirm dialog.', 'APPROVED')).toMatchObject({
			type: 'suggestion',
			blocking: false
		})
		expect(classifyReviewComment('**nit**: rename mutation hook', 'CHANGES_REQUESTED')).toMatchObject({
			type: 'nitpick',
			blocking: false
		})
		expect(classifyReviewComment('**💭thought:** \nConsider stacking these PRs.', 'APPROVED')).toMatchObject({
			type: 'thought',
			blocking: false
		})
		expect(
			classifyReviewComment('<!-- Praises highlight something positive -->\n**👏praise:** \u200FLGTM', 'APPROVED')
		).toMatchObject({
			type: 'praise',
			blocking: false
		})
		expect(classifyReviewComment('**question (non-blocking):** Was dropping this intentional?', 'COMMENTED')).toMatchObject({
			type: 'question',
			blocking: false
		})
		expect(classifyReviewComment('**chore:** Add a unit test before merge', 'COMMENTED')).toMatchObject({
			type: 'chore',
			blocking: true
		})
		// Plain comments inherit blocking from CHANGES_REQUESTED, otherwise non-blocking
		expect(classifyReviewComment('This leaks tenant data across organizations.', 'CHANGES_REQUESTED')).toMatchObject({
			type: 'comment',
			blocking: true
		})
		expect(classifyReviewComment('Nice helper, maybe extract later.', 'COMMENTED')).toMatchObject({
			type: 'comment',
			blocking: false
		})
		// Blockquoted code before header
		expect(classifyReviewComment('> const x = foo()\n\n**issue (non-blocking):** handle empty array', 'COMMENTED')).toMatchObject({
			type: 'issue',
			blocking: false
		})
		// Bracketed prefixes & explicit blocker label
		expect(classifyReviewComment('[nit] trailing space', 'COMMENTED')).toMatchObject({ type: 'nitpick', blocking: false })
		expect(classifyReviewComment('blocker: missing auth check', 'COMMENTED')).toMatchObject({ type: 'issue', blocking: true })

		// Top-level summary filtering
		expect(isSubstantiveReviewSummary('LGTM!', 'APPROVED')).toBe(false)
		expect(isSubstantiveReviewSummary('LGTM!', 'COMMENTED')).toBe(false)
		expect(isSubstantiveReviewSummary('Missing migration for the new column', 'CHANGES_REQUESTED')).toBe(true)
		expect(isSubstantiveReviewSummary('**issue:** Missing rollback path', 'COMMENTED')).toBe(true)
	})

	test('computes prFeedback: first-pass approval, blocking vs non-blocking comments, comment types, buckets, and prev-period deltas', () => {
		const prs: DashboardPr[] = [
			// PR 1: Clean first-pass approval (0 comments)
			makePr({
				number: 501,
				title: 'feat: clean PR',
				state: 'merged',
				createdAt: NOW - 4 * DAY,
				mergedAt: NOW - 3 * DAY,
				humanReviewCount: 1,
				firstHumanReviewAt: NOW - 3.5 * DAY,
				humanReviews: [{ at: NOW - 3.5 * DAY, author: 'alice', state: 'APPROVED' }],
				reviewComments: []
			}),
			// PR 2: First-pass approval WITH non-blocking comments + post-approval thread reply (must stay first-pass!)
			makePr({
				number: 502,
				title: 'feat: approved with nits',
				state: 'merged',
				createdAt: NOW - 5 * DAY,
				mergedAt: NOW - 4 * DAY,
				humanReviewCount: 2,
				firstHumanReviewAt: NOW - 4.5 * DAY,
				humanReviews: [
					{ at: NOW - 4.5 * DAY, author: 'alice', state: 'APPROVED' },
					{ at: NOW - 4.2 * DAY, author: 'alice', state: 'COMMENTED' } // post-approval thread reply
				],
				reviewComments: [
					{ at: NOW - 4.5 * DAY, type: 'nitpick', blocking: false, reviewState: 'APPROVED', resolved: true },
					{ at: NOW - 4.5 * DAY, type: 'thought', blocking: false, reviewState: 'APPROVED', resolved: false }
				]
			}),
			// PR 3: Had a blocking issue in round 1, then approved in round 2
			makePr({
				number: 503,
				title: 'fix: needed blocking fix',
				state: 'merged',
				createdAt: NOW - 6 * DAY,
				mergedAt: NOW - 2 * DAY,
				humanReviewCount: 2,
				firstHumanReviewAt: NOW - 5 * DAY,
				humanReviews: [
					{ at: NOW - 5 * DAY, author: 'bob', state: 'COMMENTED' },
					{ at: NOW - 2.5 * DAY, author: 'bob', state: 'APPROVED' }
				],
				reviewComments: [
					{ at: NOW - 5 * DAY, type: 'issue', blocking: true, reviewState: 'COMMENTED', resolved: true },
					{ at: NOW - 5 * DAY, type: 'suggestion', blocking: false, reviewState: 'COMMENTED', resolved: true },
					{ at: NOW - 2.5 * DAY, type: 'suggestion', blocking: false, reviewState: 'APPROVED', resolved: false }
				]
			}),
			// PR 4: Needed non-blocking revision round (commented before approving, 0 blocking)
			makePr({
				number: 504,
				title: 'refactor: suggestion round first',
				state: 'open',
				createdAt: NOW - 3 * DAY,
				humanReviewCount: 1,
				firstHumanReviewAt: NOW - 2 * DAY,
				humanReviews: [{ at: NOW - 2 * DAY, author: 'carol', state: 'COMMENTED' }],
				reviewComments: [
					{ at: NOW - 2 * DAY, type: 'suggestion', blocking: false, reviewState: 'COMMENTED', resolved: false }
				]
			}),
			// PR 5: Unreviewed solo PR (must NOT dilute reviewed PR stats)
			makePr({
				number: 505,
				title: 'chore: unreviewed draft',
				state: 'open',
				isDraft: true,
				createdAt: NOW - 1 * DAY,
				humanReviews: [],
				reviewComments: []
			}),
			// PR 6: Previous window PR (20d ago) with CHANGES_REQUESTED -> feeds prev-period delta for 14d window
			makePr({
				number: 506,
				title: 'feat: previous period PR',
				state: 'merged',
				createdAt: NOW - 21 * DAY,
				mergedAt: NOW - 19 * DAY,
				humanReviewCount: 2,
				firstHumanReviewAt: NOW - 20 * DAY,
				humanReviews: [
					{ at: NOW - 20 * DAY, author: 'bob', state: 'CHANGES_REQUESTED' },
					{ at: NOW - 19.5 * DAY, author: 'bob', state: 'APPROVED' }
				],
				reviewComments: [
					{ at: NOW - 20 * DAY, type: 'issue', blocking: true, reviewState: 'CHANGES_REQUESTED', resolved: true },
					{ at: NOW - 20 * DAY, type: 'question', blocking: true, reviewState: 'CHANGES_REQUESTED', resolved: true },
					{ at: NOW - 20 * DAY, type: 'suggestion', blocking: true, reviewState: 'CHANGES_REQUESTED', resolved: true },
					{ at: NOW - 20 * DAY, type: 'nitpick', blocking: false, reviewState: 'CHANGES_REQUESTED', resolved: true }
				]
			})
		]

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({ prs }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		const fb = stats.prFeedback
		expect(fb.reviewedPrs).toBe(4) // 501, 502, 503, 504 (excludes unreviewed 505 & prev-window 506)
		expect(fb.totalComments).toBe(6) // 0 + 2 + 3 + 1
		expect(fb.blockingComments).toBe(1)
		expect(fb.nonBlockingComments).toBe(5)
		expect(fb.blockingCommentPct).toBe(17) // 1 / 6
		expect(fb.resolvedComments).toBe(3)
		expect(fb.resolvedPct).toBe(50)
		expect(fb.avgCommentsPerPr).toBe(1.5) // 6 / 4
		expect(fb.prevAvgCommentsPerPr).toBe(4) // 4 / 1 in prev 14d
		expect(fb.medianCommentsPerPr).toBe(1.5) // median of [0, 1, 2, 3] = 1.5
		expect(fb.avgBlockingPerPr).toBe(0.3) // 1 / 4 = 0.25 -> 0.3
		expect(fb.cleanApproved).toBe(1) // 501
		expect(fb.approvedWithComments).toBe(1) // 502
		expect(fb.firstPassApproved).toBe(2) // 501 + 502
		expect(fb.firstPassApprovedPct).toBe(50)
		expect(fb.prevFirstPassApprovedPct).toBe(0) // 506 had CHANGES_REQUESTED
		expect(fb.neededRevision).toBe(1) // 504
		expect(fb.hadBlocking).toBe(1) // 503
		expect(fb.hadBlockingPct).toBe(25)
		expect(fb.commentsPerPrBuckets.map((b) => [b.key, b.count])).toEqual([
			['0', 1],
			['1-2', 2],
			['3-5', 1],
			['6+', 0]
		])
		expect(fb.types.map((t) => [t.type, t.count, t.blockingCount])).toEqual([
			['suggestion', 3, 0],
			['issue', 1, 1],
			['nitpick', 1, 0],
			['thought', 1, 0]
		])
	})
})

describe('Dashboard server routes, caching, and scope isolation', () => {
	let h: Harness | null = null
	let linear: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		linear?.stop()
		t3?.stop()
		h = null
		linear = null
		t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('GET /api/dashboard/stats and POST /api/dashboard/refresh fetch scoped GitHub, Linear, and T3 data and persist across restart', async () => {
		const nowIso = new Date().toISOString()
		const twoDaysAgoIso = new Date(Date.now() - 2 * DAY).toISOString()
		const oneDayAgoIso = new Date(Date.now() - 1 * DAY).toISOString()

		linear = fakeLinearServer({
			issues: [
				{
					id: 'lin-11',
					identifier: 'TEAM-11',
					teamKey: 'TEAM',
					title: 'Add stats dashboard',
					url: 'https://linear.app/acme/issue/TEAM-11',
					stateName: 'Done',
					stateType: 'completed',
					assignedToMe: true,
					labels: [{ name: 'feat ✨', color: '#4cb782', group: 'Issue Type' }],
					createdAt: twoDaysAgoIso,
					startedAt: twoDaysAgoIso,
					completedAt: oneDayAgoIso,
					updatedAt: oneDayAgoIso,
					attachments: [{ url: 'https://github.com/acme/app/pull/11' }]
				}
			]
		})

		t3 = fakeT3Server({
			onTool: (name) => {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') {
					return {
						projects: [{ id: 'proj-1', repositoryIdentity: { canonicalKey: 'github.com/acme/app' } }],
						nextCursor: null
					}
				}
				if (name === 't3_thread_list') {
					return {
						threads: [
							{
								threadId: 'th-idea-1',
								projectId: 'proj-1',
								title: 'Try new cache strategy',
								createdBy: 'user',
								creationSource: 'web',
								settled: false,
								createdAt: oneDayAgoIso,
								updatedAt: nowIso,
								pullRequests: [],
								pullRequestCount: 0,
								openPullRequestCount: 0
							}
						],
						nextCursor: null
					}
				}
				return {}
			}
		})

		process.env.FACTORY_LINEAR_URL = linear.url
		process.env.FACTORY_T3_URL = t3.url
		h = setup({
			t3Events: false,
			selfUpdate: false,
			cockpitAutoCooldownMs: 0,
			cockpitManualCooldownMs: 0
		})
		h.gh.replies({
			user: { out: 'dev-user' },
			'dashboard-authored-created': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4900 },
						search: {
							issueCount: 2,
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } },
									number: 11,
									title: 'feat(admin): add stats (TEAM-11)',
									url: 'https://github.com/acme/app/pull/11',
									state: 'MERGED',
									isDraft: false,
									createdAt: twoDaysAgoIso,
									updatedAt: oneDayAgoIso,
									mergedAt: oneDayAgoIso,
									closedAt: oneDayAgoIso,
									baseRefName: 'main',
									headRefName: 'feat-11',
									additions: 150,
									deletions: 25,
									changedFiles: 3,
									reviewRequests: { totalCount: 0 },
									reviews: {
										nodes: [
											{
												author: { login: 'claude', __typename: 'Bot' },
												state: 'COMMENTED',
												submittedAt: twoDaysAgoIso,
												body: '## Claude Code Review',
												comments: { totalCount: 0 }
											},
											{
												author: { login: 'peer', __typename: 'User' },
												state: 'APPROVED',
												submittedAt: oneDayAgoIso,
												body: 'LGTM!',
												comments: { totalCount: 2 }
											}
										]
									},
									reviewThreads: {
										nodes: [
											{
												isResolved: true,
												comments: {
													nodes: [
														{
															author: { login: 'peer', __typename: 'User' },
															body: '**🎯suggestion (non-blocking):** Extract helper',
															createdAt: oneDayAgoIso,
															pullRequestReview: { state: 'APPROVED' }
														}
													]
												}
											},
											{
												isResolved: false,
												comments: {
													nodes: [
														{
															author: { login: 'peer', __typename: 'User' },
															body: '**nit**: rename var',
															createdAt: oneDayAgoIso,
															pullRequestReview: { state: 'APPROVED' }
														}
													]
												}
											},
											{
												isResolved: false,
												comments: {
													nodes: [
														{
															author: { login: 'dev-user', __typename: 'User' },
															body: 'Self note for reviewers',
															createdAt: twoDaysAgoIso,
															pullRequestReview: { state: 'COMMENTED' }
														}
													]
												}
											}
										]
									},
									timelineItems: { nodes: [{ __typename: 'ReadyForReviewEvent', createdAt: twoDaysAgoIso }] }
								},
								{
									repository: { nameWithOwner: 'other/repo', defaultBranchRef: { name: 'main' } },
									number: 22,
									title: 'fix: other repo PR',
									url: 'https://github.com/other/repo/pull/22',
									state: 'OPEN',
									isDraft: true,
									createdAt: nowIso,
									updatedAt: nowIso,
									mergedAt: null,
									closedAt: null,
									baseRefName: 'main',
									headRefName: 'fix-22',
									additions: 10,
									deletions: 5,
									changedFiles: 1,
									reviewRequests: { totalCount: 0 },
									reviews: { nodes: [] },
									timelineItems: { nodes: [] }
								}
							]
						}
					}
				}
			},
			'dashboard-authored-merged': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4900 },
						search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
					}
				}
			},
			'dashboard-reviews-given': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4900 },
						search: {
							issueCount: 1,
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									repository: { nameWithOwner: 'acme/app' },
									number: 77,
									title: 'feat: teammate PR',
									url: 'https://github.com/acme/app/pull/77',
									state: 'MERGED',
									isDraft: false,
									createdAt: twoDaysAgoIso,
									merged: true,
									mergedAt: oneDayAgoIso,
									author: { login: 'teammate' },
									reviews: { nodes: [{ author: { login: 'dev-user' }, state: 'APPROVED', submittedAt: oneDayAgoIso }] },
									reviewThreads: {
										nodes: [
											givenThread({ isResolved: true }, 'dev-user'),
											givenThread({ isOutdated: true }, 'dev-user'),
											givenThread({}, 'dev-user', 'teammate'),
											givenThread({}, 'dev-user', 'dev-user'),
											givenThread({}, 'teammate'),
											givenThread({}, 'review-bot[bot]'),
											givenThread({}, 'dev-user', null, 'PENDING')
										]
									},
									timelineItems: { nodes: [] }
								}
							]
						}
					}
				}
			}
		})

		// Connect Linear API key
		const linPut = await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		expect(linPut.status).toBe(200)

		// Refresh dashboard for repo scope acme/app
		const refRes = await h.call('POST', '/api/dashboard/refresh', { scope: 'acme/app', force: true })
		expect(refRes.status).toBe(200)

		const statsRes = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14')
		expect(statsRes.status).toBe(200)
		const stats = statsRes.body
		expect(stats.warm).toBe(true)
		expect(stats.scope).toEqual({ kind: 'repo', repo: 'acme/app' })
		expect(stats.prFunnel.created).toBe(1) // other/repo #22 filtered out!
		expect(stats.prFunnel.merged).toBe(1)
		expect(stats.prFunnel.mergeRatePct).toBe(100)
		expect(stats.reviews.prsReviewed).toBe(1)
		expect(stats.reviews.merged).toBe(1)
		// Resolved, outdated and author-replied threads count as acted on; the reviewer's own follow-up does not.
		// Threads by the PR author, bots and pending reviews are skipped.
		expect(stats.reviews.comments).toMatchObject({ total: 4, resolved: 1, addressed: 2, ignored: 1, actedOnPct: 75, ignoredPct: 25 })
		expect(stats.prFeedback.reviewedPrs).toBe(1)
		expect(stats.prFeedback.firstPassApproved).toBe(1)
		expect(stats.prFeedback.firstPassApprovedPct).toBe(100)
		expect(stats.prFeedback.totalComments).toBe(2) // excludes bot review & self comment
		expect(stats.prFeedback.blockingComments).toBe(0)
		expect(stats.prFeedback.avgCommentsPerPr).toBe(2)
		expect(stats.prFeedback.types.map((t: any) => t.type)).toEqual(['suggestion', 'nitpick'])
		expect(stats.issuesFunnel.total).toBe(1)
		expect(stats.ideasFunnel.created).toBe(1)
		expect(stats.issueTypes.assigned.slices[0]?.label).toBe('Feature')

		// Restart server on same SQLite home: dashboard snapshot hydrates warm from cockpit_cache immediately.
		h.restart()
		const warmRes = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14')
		expect(warmRes.status).toBe(200)
		expect(warmRes.body.warm).toBe(true)
		expect(warmRes.body.prFunnel.merged).toBe(1)
		expect(warmRes.body.reviews.merged).toBe(1)
		expect(warmRes.body.prFeedback.totalComments).toBe(2)
		expect(warmRes.body.prFeedback.firstPassApprovedPct).toBe(100)
	})

	test('developer filter parses modes, maps Linear users, and slices Global vs selected developers cleanly', () => {
		expect(parseDashboardDevs(null, 'Hans')).toEqual({ mode: 'me', selected: [] })
		expect(parseDashboardDevs('me', 'Hans')).toEqual({ mode: 'me', selected: [] })
		expect(parseDashboardDevs('Hans', 'Hans')).toEqual({ mode: 'me', selected: [] })
		expect(parseDashboardDevs('global', 'Hans')).toEqual({ mode: 'all', selected: [] })
		expect(parseDashboardDevs('all', 'Hans')).toEqual({ mode: 'all', selected: [] })
		expect(parseDashboardDevs('@Bob, alice, bob', 'Hans')).toEqual({ mode: 'selected', selected: ['alice', 'bob'] })
		expect(parseDashboardDevs('me, alice', 'Hans')).toEqual({ mode: 'selected', selected: ['alice', 'hans'] })
		expect(formatDashboardDevs({ mode: 'selected', selected: ['bob', 'alice'] })).toBe('alice,bob')

		expect(linearComplexity(DASHBOARD_LINEAR_USERS_QUERY)).toBeLessThan(1000)

		const teamSnap: DashboardSnapshot = {
			schemaVersion: DASHBOARD_SNAPSHOT_VERSION,
			scopeKey: 'acme/app',
			fetchedAt: NOW,
			lookbackDays: 90,
			github: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				login: 'hans',
				teamMode: true,
				contributors: [
					{ login: 'hans', name: 'Hans Dev' },
					{ login: 'alice-gh', name: 'Alice Smith' },
					{ login: 'bob', name: 'Bob Jones' }
				],
				authoredPrs: [
					makePr({
						number: 1,
						author: 'hans',
						authorName: 'Hans Dev',
						title: 'feat: ADM-10 hans work',
						state: 'merged',
						createdAt: NOW - 4 * DAY,
						mergedAt: NOW - 3 * DAY,
						linearIds: ['ADM-10']
					}),
					makePr({
						number: 2,
						author: 'alice-gh',
						authorName: 'Alice Smith',
						title: 'fix: ADM-11 alice bugfix',
						state: 'merged',
						createdAt: NOW - 3 * DAY,
						mergedAt: NOW - 2 * DAY,
						linearIds: ['ADM-11']
					}),
					makePr({
						number: 3,
						author: 'bob',
						authorName: 'Bob Jones',
						title: 'feat: bob standalone',
						state: 'open',
						isDraft: true,
						createdAt: NOW - 2 * DAY
					})
				],
				authoredTruncated: true,
				exactCounts: {
					'14': { created: 99, merged: 80, closed: 5, draft: 10, mergedInWindow: 80 }
				},
				reviewsGiven: [
					{
						repo: 'acme/app',
						number: 2,
						url: 'https://github.com/acme/app/pull/2',
						title: 'fix: ADM-11 alice bugfix',
						author: 'alice-gh',
						reviewer: 'hans',
						reviewerName: 'Hans Dev',
						prState: 'merged',
						prCreatedAt: NOW - 3 * DAY,
						prReadyAt: NOW - 3 * DAY,
						myReviews: [{ at: NOW - 2.5 * DAY, state: 'APPROVED' }]
					},
					{
						repo: 'acme/app',
						number: 1,
						url: 'https://github.com/acme/app/pull/1',
						title: 'feat: ADM-10 hans work',
						author: 'hans',
						reviewer: 'alice-gh',
						reviewerName: 'Alice Smith',
						prState: 'merged',
						prCreatedAt: NOW - 4 * DAY,
						prReadyAt: NOW - 4 * DAY,
						myReviews: [{ at: NOW - 3.5 * DAY, state: 'APPROVED' }]
					},
					{
						repo: 'acme/app',
						number: 1,
						url: 'https://github.com/acme/app/pull/1',
						title: 'feat: ADM-10 hans work',
						author: 'hans',
						reviewer: 'bob',
						reviewerName: 'Bob Jones',
						prState: 'merged',
						prCreatedAt: NOW - 4 * DAY,
						prReadyAt: NOW - 4 * DAY,
						myReviews: [{ at: NOW - 3.2 * DAY, state: 'COMMENTED' }]
					}
				],
				reviewsTruncated: false
			},
			linear: {
				ok: true,
				connected: true,
				fetchedAt: NOW,
				error: null,
				teamMode: true,
				teams: ['ADM'],
				users: [
					{ id: 'u-hans', name: 'Hans Dev', displayName: 'hans', email: 'hans@acme.dev', isMe: true },
					{ id: 'u-alice', name: 'Alice S.', displayName: 'as', email: 'a@acme.dev', isMe: false },
					{ id: 'u-bob', name: 'Bob Jones', displayName: 'bob', email: 'bob@acme.dev', isMe: false }
				],
				issues: [
					makeLinear({
						identifier: 'ADM-10',
						teamKey: 'ADM',
						title: 'Hans feature',
						stateName: 'Done',
						stateType: 'completed',
						assignedToMe: true,
						createdByMe: false,
						assigneeId: 'u-hans',
						assigneeName: 'Hans Dev',
						creatorId: 'u-pm',
						creatorName: 'PM',
						completedAt: NOW - 3 * DAY,
						linkedPrUrls: ['https://github.com/acme/app/pull/1']
					}),
					makeLinear({
						identifier: 'ADM-11',
						teamKey: 'ADM',
						title: 'Alice self-idea bugfix',
						stateName: 'Done',
						stateType: 'completed',
						assignedToMe: false,
						createdByMe: false,
						assigneeId: 'u-alice',
						assigneeName: 'Alice S.',
						creatorId: 'u-alice',
						creatorName: 'Alice S.',
						completedAt: NOW - 2 * DAY,
						linkedPrUrls: ['https://github.com/acme/app/pull/2']
					}),
					makeLinear({
						identifier: 'ADM-12',
						teamKey: 'ADM',
						title: 'Bob open ticket',
						stateName: 'In Progress',
						stateType: 'started',
						assignedToMe: false,
						createdByMe: false,
						assigneeId: 'u-bob',
						assigneeName: 'Bob Jones',
						creatorId: 'u-pm',
						creatorName: 'PM',
						createdAt: NOW - 2 * DAY,
						updatedAt: NOW - DAY
					})
				],
				truncated: false
			},
			t3: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				threads: [makeThread({ threadId: 't-local', title: 'Local viewer brainstorm' })],
				truncated: false
			}
		}

		// Verify GitHub -> Linear mapping resolves alice-gh via PR linkage and bob via name/displayName!
		const linMap = resolveLinearUserIds({
			viewerLogin: 'hans',
			contributors: teamSnap.github.contributors!,
			prs: teamSnap.github.authoredPrs,
			linearIssues: teamSnap.linear.issues,
			linearUsers: teamSnap.linear.users!
		})
		expect([...(linMap.get('hans') ?? [])]).toContain('u-hans')
		expect([...(linMap.get('alice-gh') ?? [])]).toContain('u-alice')
		expect([...(linMap.get('bob') ?? [])]).toContain('u-bob')

		// Global view uses team exact counts, includes all 3 devs, excludes local T3 threads, and distinguishes Assigned vs self-idea!
		const globalStats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [],
			snapshot: teamSnap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(globalStats.developerFilter).toEqual({ mode: 'all', selected: [], viewer: 'hans' })
		expect(globalStats.prFunnel.created).toBe(99) // exactCounts allowed for Global on teamSnap
		expect(globalStats.reviews.prsReviewed).toBe(3) // 1 by hans + 1 by alice-gh + 1 by bob
		expect(globalStats.issuesFunnel.cohorts.assigned.total).toBe(2) // ADM-10 (PM->Hans), ADM-12 (PM->Bob)
		expect(globalStats.issuesFunnel.cohorts.ideas.total).toBe(2) // ADM-11 (Alice->Alice) + Bob draft PR stack (no local T3 thread!)
		expect(globalStats.ideasFunnel.origins.localThreads).toBe(0)
		// alice-gh and hans tie on identical 1-PR/1-review output and sort alphabetically ahead of open-only bob.
		expect(globalStats.developerBreakdown.map((d) => d.login)).toEqual(['alice-gh', 'hans', 'bob'])
		expect(globalStats.developerBreakdown[0]!.score.total).toBeGreaterThanOrEqual(globalStats.developerBreakdown[1]!.score.total)
		expect(globalStats.developerBreakdown[1]!.score.total).toBeGreaterThanOrEqual(globalStats.developerBreakdown[2]!.score.total)
		const aliceRow = globalStats.developerBreakdown.find((d) => d.login === 'alice-gh')!
		expect(aliceRow.prsMerged).toBe(1)
		expect(aliceRow.reviewsDone).toBe(1)
		expect(aliceRow.issuesCompleted).toBe(1)
		expect(aliceRow.medianLeadTimeMs).toBe(DAY)
		expect(aliceRow.medianPrLines).toBe(150)
		expect(globalStats.developerVelocity).toHaveLength(3)
		expect(globalStats.developerVelocity.find((v) => v.login === 'alice-gh')?.prsMerged.reduce((a, b) => a + b, 0)).toBe(1)
		expect(globalStats.developerVelocity.find((v) => v.login === 'bob')?.reviewsDone.reduce((a, b) => a + b, 0)).toBe(1)
		expect(globalStats.codeChanges.additions).toBe(240)
		expect(globalStats.codeChanges.deletions).toBe(60)
		expect(globalStats.codeChanges.netLines).toBe(180)
		expect(globalStats.codeChanges.totalLines).toBe(300)
		expect(globalStats.codeChanges.deletionRatioPct).toBe(20)
		expect(globalStats.codeChanges.changedFiles).toBe(8)
		expect(globalStats.codeChanges.points.reduce((s, p) => s + p.additions, 0)).toBe(240)
		expect(globalStats.codeChanges.points.reduce((s, p) => s + p.deletions, 0)).toBe(60)
		// Created includes Bob's draft PR #3 (+120/-30), while In review and Merged include PRs #1 and #2 (+240/-60)!
		expect(globalStats.codeChanges.stages.created.prCount).toBe(3)
		expect(globalStats.codeChanges.stages.created.additions).toBe(360)
		expect(globalStats.codeChanges.stages.created.deletions).toBe(90)
		expect(globalStats.codeChanges.stages.inReview.prCount).toBe(2)
		expect(globalStats.codeChanges.stages.inReview.additions).toBe(240)
		expect(globalStats.codeChanges.stages.merged.prCount).toBe(2)
		expect(globalStats.codeChanges.stages.merged.additions).toBe(240)
		const bobRow = globalStats.developerBreakdown.find((d) => d.login === 'bob')!
		expect(bobRow.createdAdditions).toBe(120)
		expect(bobRow.inReviewAdditions).toBe(0)
		expect(bobRow.additions).toBe(0)
		// Roster tracks merged PR count and merged lines per developer, sorted by merged PRs then merged lines.
		const aliceRoster = globalStats.developers.find((d) => d.login === 'alice-gh')!
		expect(aliceRoster.prsMerged).toBe(1)
		expect(aliceRoster.mergedAdditions).toBe(120)
		expect(aliceRoster.mergedDeletions).toBe(30)
		expect(aliceRoster.mergedLines).toBe(150)
		expect(globalStats.developers.at(-1)?.login).toBe('bob') // 0 merged PRs sorts after developers with merged PRs

		// Single selected developer (alice-gh): does NOT apply global exactCounts, sees only Alice's PRs, reviews, and Linear issue!
		const aliceStats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			devFilter: { mode: 'selected', selected: ['alice-gh'] },
			workspaces: [],
			snapshot: teamSnap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(aliceStats.prFunnel.created).toBe(1) // NOT 99!
		expect(aliceStats.prFunnel.merged).toBe(1)
		expect(aliceStats.reviews.prsReviewed).toBe(1)
		expect(aliceStats.kpis.issuesCompleted.value).toBe(1)
		expect(aliceStats.developers).toHaveLength(3) // full roster still visible for switcher!
		expect(aliceStats.developerBreakdown).toHaveLength(1)

		// Multi-selected developers (alice-gh + bob): aggregates both and shows 2 rows in developerBreakdown!
		const pairStats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			devFilter: { mode: 'selected', selected: ['alice-gh', 'bob'] },
			workspaces: [],
			snapshot: teamSnap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(pairStats.prFunnel.created).toBe(2)
		expect(pairStats.prFunnel.merged).toBe(1)
		expect(pairStats.reviews.prsReviewed).toBe(2)
		expect(pairStats.kpis.issuesCompleted.value).toBe(1)
		expect(pairStats.kpis.issuesCompleted.openInFlow).toBe(1)
		expect(pairStats.developerBreakdown.map((d) => d.login)).toEqual(['alice-gh', 'bob'])
	})

	test('GET /api/dashboard/stats?devs=all and ?devs=alice fetch team history, exclude bots, and persist across restart', async () => {
		linear = fakeLinearServer({
			teams: [{ id: 't-1', key: 'ENG', name: 'Engineering', states: [{ id: 's-1', name: 'Done', type: 'completed', position: 1 }] }],
			users: [
				{ id: 'viewer-1', name: 'Dev User', displayName: 'dev-user', email: 'dev@acme.io', isMe: true },
				{ id: 'u-alice', name: 'Alice', displayName: 'alice', email: 'alice@acme.io', isMe: false }
			],
			issues: [
				{
					id: 'lin-eng-1',
					identifier: 'ENG-1',
					teamKey: 'ENG',
					title: 'Viewer ticket',
					url: 'https://linear.app/acme/issue/ENG-1',
					stateName: 'Done',
					stateType: 'completed',
					assignedToMe: true,
					assigneeId: 'viewer-1',
					assigneeName: 'Dev User',
					creatorId: 'u-pm',
					creatorName: 'PM',
					createdAt: new Date(Date.now() - 4 * DAY).toISOString(),
					updatedAt: new Date(Date.now() - 1 * DAY).toISOString(),
					completedAt: new Date(Date.now() - 1 * DAY).toISOString()
				},
				{
					id: 'lin-eng-2',
					identifier: 'ENG-2',
					teamKey: 'ENG',
					title: 'Alice ticket',
					url: 'https://linear.app/acme/issue/ENG-2',
					stateName: 'Done',
					stateType: 'completed',
					assignedToMe: false,
					assigneeId: 'u-alice',
					assigneeName: 'Alice',
					creatorId: 'u-pm',
					creatorName: 'PM',
					createdAt: new Date(Date.now() - 3 * DAY).toISOString(),
					updatedAt: new Date(Date.now() - 1 * DAY).toISOString(),
					completedAt: new Date(Date.now() - 1 * DAY).toISOString()
				}
			]
		})

		t3 = fakeT3Server({
			onTool: (name) => {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [], nextCursor: null }
				return { threads: [], nextCursor: null }
			}
		})

		const nowIso = new Date().toISOString()
		const oneDayAgoIso = new Date(Date.now() - DAY).toISOString()
		const twoDaysAgoIso = new Date(Date.now() - 2 * DAY).toISOString()

		process.env.FACTORY_LINEAR_URL = linear.url
		process.env.FACTORY_T3_URL = t3.url
		h = setup({
			t3Events: false,
			selfUpdate: false,
			cockpitAutoCooldownMs: 0,
			cockpitManualCooldownMs: 0
		})

		h.gh.replies({
			user: { out: 'dev-user' },
			'dashboard-contributors': {
				out: {
					data: {
						search: {
							nodes: [
								{ author: { login: 'alice', __typename: 'User', name: 'Alice' }, reviews: { nodes: [] } },
								{ author: { login: 'dependabot[bot]', __typename: 'Bot' }, reviews: { nodes: [] } }
							]
						}
					}
				}
			},
			'dashboard-authored-created': {
				out: { data: { rateLimit: { remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
			},
			'dashboard-authored-merged': {
				out: { data: { rateLimit: { remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
			},
			'dashboard-reviews-given': {
				out: { data: { rateLimit: { remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
			},
			'dashboard-team-created': {
				out: {
					data: {
						rateLimit: { remaining: 4900 },
						search: {
							issueCount: 3,
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } },
									number: 101,
									title: 'feat: ENG-1 viewer pr',
									url: 'https://github.com/acme/app/pull/101',
									state: 'MERGED',
									isDraft: false,
									createdAt: twoDaysAgoIso,
									updatedAt: oneDayAgoIso,
									mergedAt: oneDayAgoIso,
									closedAt: oneDayAgoIso,
									baseRefName: 'main',
									headRefName: 'feat/eng-1',
									author: { login: 'dev-user', __typename: 'User', name: 'Dev User' },
									additions: 100,
									deletions: 10,
									changedFiles: 2,
									reviewRequests: { totalCount: 0 },
									reviews: {
										nodes: [{ author: { login: 'alice', __typename: 'User', name: 'Alice' }, state: 'APPROVED', submittedAt: oneDayAgoIso, body: '', comments: { totalCount: 0 } }]
									},
									reviewThreads: { nodes: [] },
									timelineItems: { nodes: [] }
								},
								{
									repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } },
									number: 102,
									title: 'fix: ENG-2 alice pr',
									url: 'https://github.com/acme/app/pull/102',
									state: 'MERGED',
									isDraft: false,
									createdAt: twoDaysAgoIso,
									updatedAt: oneDayAgoIso,
									mergedAt: oneDayAgoIso,
									closedAt: oneDayAgoIso,
									baseRefName: 'main',
									headRefName: 'fix/eng-2',
									author: { login: 'alice', __typename: 'User', name: 'Alice' },
									additions: 60,
									deletions: 20,
									changedFiles: 2,
									reviewRequests: { totalCount: 0 },
									reviews: {
										nodes: [{ author: { login: 'dev-user', __typename: 'User', name: 'Dev User' }, state: 'APPROVED', submittedAt: oneDayAgoIso, body: '', comments: { totalCount: 1 } }]
									},
									reviewThreads: {
										nodes: [
											{
												isResolved: true,
												comments: {
													nodes: [
														{ author: { login: 'dev-user', __typename: 'User' }, body: 'suggestion: nice cleanup', createdAt: oneDayAgoIso, pullRequestReview: { state: 'APPROVED' } }
													]
												}
											},
											{
												isResolved: false,
												comments: {
													nodes: [
														{ author: { login: 'alice', __typename: 'User' }, body: 'Self note by alice', createdAt: twoDaysAgoIso, pullRequestReview: { state: 'COMMENTED' } }
													]
												}
											}
										]
									},
									timelineItems: { nodes: [] }
								},
								{
									repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } },
									number: 103,
									title: 'chore(deps): bump foo',
									url: 'https://github.com/acme/app/pull/103',
									state: 'MERGED',
									isDraft: false,
									createdAt: nowIso,
									updatedAt: nowIso,
									mergedAt: nowIso,
									closedAt: nowIso,
									baseRefName: 'main',
									headRefName: 'dependabot/foo',
									author: { login: 'dependabot[bot]', __typename: 'Bot' },
									additions: 5,
									deletions: 5,
									changedFiles: 1,
									reviewRequests: { totalCount: 0 },
									reviews: { nodes: [] },
									reviewThreads: { nodes: [] },
									timelineItems: { nodes: [] }
								}
							]
						}
					}
				}
			},
			'dashboard-team-merged': {
				out: { data: { rateLimit: { remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
			},
			'dashboard-team-older-reviews': {
				out: { data: { rateLimit: { remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
			}
		})

		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })

		// Personal refresh discovers Alice in contributors while excluding dependabot[bot]
		const meRef = await h.call('POST', '/api/dashboard/refresh', { scope: 'acme/app', force: true })
		expect(meRef.status).toBe(200)
		const meStats = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14')
		expect(meStats.body.developerFilter.mode).toBe('me')
		expect(meStats.body.developers.map((d: any) => d.login)).toEqual(['dev-user', 'alice'])

		// Team refresh loads Global & per-developer data
		const teamRef = await h.call('POST', '/api/dashboard/refresh', { scope: 'acme/app', devs: 'all', force: true })
		expect(teamRef.status).toBe(200)
		expect(teamRef.body.team).toBe(true)

		const globalRes = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14&devs=all')
		expect(globalRes.status).toBe(200)
		expect(globalRes.body.warm).toBe(true)
		expect(globalRes.body.developerFilter.mode).toBe('all')
		expect(globalRes.body.prFunnel.created).toBe(2) // bot PR #103 excluded!
		expect(globalRes.body.prFunnel.merged).toBe(2)
		expect(globalRes.body.reviews.prsReviewed).toBe(2)
		expect(globalRes.body.kpis.issuesCompleted.value).toBe(2)
		expect(globalRes.body.developerBreakdown).toHaveLength(2)

		// Filter to just Alice: sees Alice's PR #102, viewer's review comment on Alice's PR (excluding Alice's own self-comment!), and ENG-2!
		const aliceRes = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14&devs=alice')
		expect(aliceRes.status).toBe(200)
		expect(aliceRes.body.warm).toBe(true)
		expect(aliceRes.body.developerFilter).toEqual({ mode: 'selected', selected: ['alice'], viewer: 'dev-user' })
		expect(aliceRes.body.prFunnel.created).toBe(1)
		expect(aliceRes.body.reviews.prsReviewed).toBe(1)
		expect(aliceRes.body.prFeedback.totalComments).toBe(1) // counts dev-user's suggestion, ignores alice's self-note!
		expect(aliceRes.body.kpis.issuesCompleted.value).toBe(1)

		// Restart server: team snapshot hydrates warm from SQLite cockpit_cache!
		h.restart()
		const warmGlobal = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14&devs=all')
		expect(warmGlobal.status).toBe(200)
		expect(warmGlobal.body.warm).toBe(true)
		expect(warmGlobal.body.prFunnel.merged).toBe(2)
		expect(warmGlobal.body.kpis.issuesCompleted.value).toBe(2)

		// MCP tool `dashboard_stats` exposes the same data (default me, global, selected dev, and validation errors).
		const callMcp = async (method: string, params: Record<string, unknown> = {}) => {
			const res = await fetch(`http://127.0.0.1:${h!.port}/mcp`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
			})
			return (await res.json()) as any
		}
		const listed = await callMcp('tools/list')
		const dashTool = (listed.result.tools as any[]).find((t) => t.name === 'dashboard_stats')
		expect(dashTool).toBeDefined()
		expect(dashTool.annotations?.readOnlyHint).toBe(true)

		const mcpGlobal = await callMcp('tools/call', {
			name: 'dashboard_stats',
			arguments: { scope: 'acme/app', days: 14, devs: 'all', sync: false }
		})
		expect(mcpGlobal.result.isError).toBeUndefined()
		const mcpGlobalData = JSON.parse(mcpGlobal.result.content[0].text)
		expect(mcpGlobalData.warm).toBe(true)
		expect(mcpGlobalData.developerFilter.mode).toBe('all')
		expect(mcpGlobalData.prFunnel.merged).toBe(2)
		expect(mcpGlobalData.developerBreakdown).toHaveLength(2)
		expect(mcpGlobalData.developerVelocity).toHaveLength(2)
		expect(mcpGlobalData.codeChanges.additions).toBe(160)
		expect(mcpGlobalData.codeChanges.deletions).toBe(30)
		expect(mcpGlobalData.codeChanges.netLines).toBe(130)
		expect(Array.isArray(mcpGlobalData.workspaces)).toBe(true)

		const mcpAlice = await callMcp('tools/call', {
			name: 'dashboard_stats',
			arguments: { scope: 'acme/app', days: 14, devs: 'alice', sync: false }
		})
		const mcpAliceData = JSON.parse(mcpAlice.result.content[0].text)
		expect(mcpAliceData.developerFilter.selected).toEqual(['alice'])
		expect(mcpAliceData.prFunnel.created).toBe(1)
		expect(mcpAliceData.prFeedback.totalComments).toBe(1)

		const mcpBadDays = await callMcp('tools/call', {
			name: 'dashboard_stats',
			arguments: { days: 45 }
		})
		expect(mcpBadDays.result.isError).toBe(true)

		const mcpBadScope = await callMcp('tools/call', {
			name: 'dashboard_stats',
			arguments: { scope: 'not-a-repo' }
		})
		expect(mcpBadScope.result.isError).toBe(true)

		// Saved developer lists: CRUD, validation, persistence across restart, and group:<name> resolution in REST + MCP!
		const createGrp = await h.call('POST', '/api/dashboard/groups', { name: 'Core Team', logins: ['Alice', '@dev-user'] })
		expect(createGrp.status).toBe(201)
		expect(createGrp.body.id).toMatch(/^dg_[0-9a-f]{8}$/)
		expect(createGrp.body.name).toBe('Core Team')
		expect(createGrp.body.logins).toEqual(['alice', 'dev-user'])

		const dupGrp = await h.call('POST', '/api/dashboard/groups', { name: 'core team', logins: ['alice'] })
		expect(dupGrp.status).toBe(400)

		const renameGrp = await h.call('PUT', `/api/dashboard/groups/${createGrp.body.id}`, { name: 'Frontend', logins: ['alice'] })
		expect(renameGrp.status).toBe(200)
		expect(renameGrp.body.name).toBe('Frontend')
		expect(renameGrp.body.logins).toEqual(['alice'])

		h.restart()
		const listGrps = await h.call('GET', '/api/dashboard/groups')
		expect(listGrps.status).toBe(200)
		expect(listGrps.body.groups).toHaveLength(1)
		expect(listGrps.body.groups[0].name).toBe('Frontend')

		const byGroupRes = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14&devs=group:Frontend')
		expect(byGroupRes.status).toBe(200)
		expect(byGroupRes.body.developerFilter.selected).toEqual(['alice'])
		expect(byGroupRes.body.developerGroups).toHaveLength(1)
		expect(byGroupRes.body.prFunnel.created).toBe(1)

		const mcpGroup = await callMcp('tools/call', {
			name: 'dashboard_stats',
			arguments: { scope: 'acme/app', days: 14, devs: 'group:Frontend', sync: false }
		})
		const mcpGroupData = JSON.parse(mcpGroup.result.content[0].text)
		expect(mcpGroupData.developerFilter.selected).toEqual(['alice'])
		expect(mcpGroupData.developerGroups[0].name).toBe('Frontend')

		const delGrp = await h.call('DELETE', `/api/dashboard/groups/${createGrp.body.id}`)
		expect(delGrp.status).toBe(200)
		expect((await h.call('GET', '/api/dashboard/groups')).body.groups).toEqual([])
	})
})

describe('Dashboard background sync and stale notes', () => {
	let h: Harness | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		t3?.stop()
		h = null
		t3 = null
		delete process.env.FACTORY_T3_URL
	})

	const emptySearch = { out: { data: { rateLimit: { cost: 1, remaining: 4900 }, search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }

	/** Moves the saved acme/app snapshot and its GitHub and T3 reads `ms` into the past, as a quiet weekend leaves it. */
	function age(ms: number) {
		const at = Date.now() - ms
		h!.server.db
			.query(
				`update cockpit_cache set fetched_at = $at, payload_json = json_set(payload_json, '$.fetchedAt', $at, '$.github.fetchedAt', $at, '$.t3.fetchedAt', $at)
				 where source = 'dashboard:acme/app'`
			)
			.run({ at })
		h!.restart()
	}

	test('syncs snapshots older than half an hour on its own clock, and an MCP answer says where old stats end', async () => {
		t3 = fakeT3Server({
			onTool: (name) => {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [], nextCursor: null }
				if (name === 't3_thread_list') return { threads: [], nextCursor: null }
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, selfUpdate: false, cockpitAutoCooldownMs: 0, cockpitManualCooldownMs: 0 })
		h.gh.replies({
			user: { out: 'dev-user' },
			'dashboard-authored-created': emptySearch,
			'dashboard-authored-merged': emptySearch,
			'dashboard-reviews-given': emptySearch
		})
		expect((await h.call('POST', '/api/dashboard/refresh', { scope: 'acme/app', force: true })).status).toBe(200)

		const fresh = await h.tool('dashboard_stats', { scope: 'acme/app', sync: false })
		expect(fresh.sources.github.ok).toBe(true)
		expect(fresh.syncNote).toBeUndefined()
		expect(await h.server.syncDashboards()).toEqual([])

		age(3 * DAY)
		const old = await h.tool('dashboard_stats', { scope: 'acme/app', sync: false })
		expect(Date.parse(old.dataAt)).toBeLessThan(Date.now() - 3 * DAY + HOUR)
		expect(old.syncNote).toContain('3 days ago')
		expect(old.syncNote).toContain('sync: false')

		expect(await h.server.syncDashboards()).toEqual([{ scope: 'acme/app', team: false }])
		const synced = await h.tool('dashboard_stats', { scope: 'acme/app', sync: false })
		expect(synced.dataAt).toBeUndefined()
		expect(synced.syncNote).toBeUndefined()
		expect(Date.parse(synced.sources.github.fetchedAt)).toBeGreaterThan(Date.now() - HOUR)

		// GitHub fails: the sync lands with T3's new read but GitHub's old one, and the note names the failure.
		age(5 * HOUR)
		h.gh.replies({ user: { out: 'dev-user' }, 'dashboard-authored-created': { code: 1, err: 'API rate limit exceeded' } })
		const failed = await h.tool('dashboard_stats', { scope: 'acme/app' })
		expect(failed.sources.github.ok).toBe(false)
		expect(failed.syncNote).toContain('5 hours ago')
		expect(failed.syncNote).toContain('did not reach every source')
	})
})

describe('page.html scope filtering regression and dashboard pure helpers', () => {
	test('inScope respects selected repo and workspace even when passed directly to Array.prototype.filter', () => {
		const page = loadPage()
		page.window.testWorkspace = WS_ACME
		page.run(`repoScope = 'shop/web'; workspacesMeta = { ...workspacesMeta, workspaces: [testWorkspace] }; board = { ...board, workspaces: [testWorkspace] }`)
		const ctx = page.window
		const items = [
			{ id: '1', repo: 'shop/web' },
			{ id: '2', repo: 'other/mono' },
			{ id: '3', repo: 'acme/app' }
		]
		// Direct `.filter(inScope)` previously broke because Array.filter passed index (0, 1, 2) as `scope`!
		const filteredDirect = items.filter(ctx.inScope as any)
		expect(filteredDirect.map((i) => i.id)).toEqual(['1'])

		page.run(`repoScope = 'ws:${WS_ACME.id}'`)
		const filteredWs = items.filter(ctx.inScope as any)
		expect(filteredWs.map((i) => i.id)).toEqual(['3'])
	})

	test('the review comments block shows the acted-on share, a bar per outcome, and the Factory-assisted line', () => {
		const fn = loadPage().window
		const comments = {
			total: 5, resolved: 1, addressed: 1, ignored: 1, awaiting: 2, closedPr: 0, actedOnPct: 67, ignoredPct: 33,
			prevActedOnPct: 50,
			factoryAssisted: { total: 2, resolved: 1, addressed: 0, ignored: 1, awaiting: 0, closedPr: 0, actedOnPct: 50, ignoredPct: 50 }
		}
		const block = fn.buildGivenCommentsBlock(comments, { days: 14, developerFilter: { mode: 'me' } })
		expect(block.textContent).toContain('Your inline comments')
		expect(block.textContent).toContain('67% acted on · 1 ignored of 5 comments')
		expect(block.textContent).toContain('+17pt vs prev 14d')
		expect(block.textContent).toContain('Factory-assisted: 50% acted on, 1 ignored of 2')
		expect(block.querySelectorAll('.seg-bar-part')).toHaveLength(4) // PR closed has no threads, so no segment
		expect(fn.buildGivenCommentsBlock({ ...comments, total: 0 }, { days: 14 })).toBeNull()
	})

	test('per-developer breakdown and velocity list every active developer, past ten', () => {
		const logins = Array.from({ length: 12 }, (_, i) => `dev${String(i + 1).padStart(2, '0')}`)
		const stats = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({
				prs: logins.map((author, i) =>
					makePr({ number: i + 1, title: `feat: ${author}`, author, state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 2 * DAY })
				)
			}),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(stats.developerBreakdown.map((d) => d.login)).toEqual(logins)
		expect(stats.developerVelocity.map((d) => d.login)).toEqual(logins)
	})

	test('per-developer breakdown computes review response time and inline comment acted-on outcomes', () => {
		const stats = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: makeSnapshot({
				prs: [
					makePr({ number: 1, title: 'feat: one', author: 'alice', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY }),
					makePr({ number: 2, title: 'feat: two', author: 'bob', state: 'merged', createdAt: NOW - 3 * DAY, mergedAt: NOW - 2 * DAY })
				],
				reviews: [
					{
						repo: 'acme/app',
						number: 2,
						url: 'https://github.com/acme/app/pull/2',
						title: 'feat: two',
						author: 'bob',
						reviewer: 'alice',
						reviewerName: 'Alice',
						prState: 'merged',
						prCreatedAt: NOW - 3 * DAY,
						prReadyAt: NOW - 3 * DAY,
						myReviews: [{ at: NOW - 3 * DAY + 4 * HOUR, state: 'APPROVED' }],
						threads: [
							{ at: NOW - 3 * DAY + 4 * HOUR, resolved: true, outdated: false, authorReplied: false },
							{ at: NOW - 3 * DAY + 4 * HOUR, resolved: false, outdated: true, authorReplied: false },
							{ at: NOW - 3 * DAY + 4 * HOUR, resolved: false, outdated: false, authorReplied: false }
						]
					},
					{
						repo: 'acme/app',
						number: 1,
						url: 'https://github.com/acme/app/pull/1',
						title: 'feat: one',
						author: 'alice',
						reviewer: 'bob',
						reviewerName: 'Bob',
						prState: 'merged',
						prCreatedAt: NOW - 4 * DAY,
						prReadyAt: NOW - 4 * DAY,
						myReviews: [{ at: NOW - 4 * DAY + 10 * HOUR, state: 'APPROVED' }],
						threads: [{ at: NOW - 4 * DAY + 10 * HOUR, resolved: true, outdated: false, authorReplied: false }]
					}
				]
			}),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const alice = stats.developerBreakdown.find((d) => d.login === 'alice')
		const bob = stats.developerBreakdown.find((d) => d.login === 'bob')
		expect(alice).toMatchObject({
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsTotal: 3,
			reviewCommentsActedOnPct: 67,
			reviewCommentsIgnored: 1
		})
		expect(bob).toMatchObject({
			medianReviewResponseMs: 10 * HOUR,
			reviewCommentsTotal: 1,
			reviewCommentsActedOnPct: 100,
			reviewCommentsIgnored: 0
		})
	})

	test('Dashboard Reviews, Flow, and unified Team lens cards render clean breakdowns and fixed trend tooltips', () => {
		const page = loadPage()
		const fn = page.window
		const sample = {
			days: 14,
			developerFilter: { mode: 'all', selected: [], viewer: 'alice' },
			velocity: {
				granularity: 'day',
				points: [
					{ startAt: NOW - 2 * DAY, endAt: NOW - DAY, label: 'Dec 1', prsCreated: 2, prsMerged: 2, reviewsDone: 1, additions: 120, deletions: 40 },
					{ startAt: NOW - DAY, endAt: NOW, label: 'Dec 2', prsCreated: 1, prsMerged: 1, reviewsDone: 2, additions: 80, deletions: 20 }
				],
				totals: { prsCreated: 3, prsMerged: 3, reviewsDone: 3, additions: 200, deletions: 60, avgMergedPerWeek: 1.5, peakLabel: 'Dec 1', peakMerged: 2 }
			},
			reviews: {
				prsReviewed: 3, totalRounds: 4, merged: 3, open: 0, closed: 0, mergedPct: 100,
				verdicts: { approved: 3, changesRequested: 0, commented: 0 },
				medianResponseMs: 4 * HOUR, factoryAssisted: 1,
				comments: {
					total: 6, resolved: 3, addressed: 1, ignored: 2, awaiting: 0, closedPr: 0, actedOnPct: 67, ignoredPct: 33, prevActedOnPct: 50,
					factoryAssisted: { total: 2, resolved: 2, addressed: 0, ignored: 0, awaiting: 0, closedPr: 0, actedOnPct: 100, ignoredPct: 0 }
				}
			},
			prFeedback: {
				reviewedPrs: 4, totalComments: 5, blockingComments: 1, nonBlockingComments: 4, blockingCommentPct: 20, resolvedComments: 4, resolvedPct: 80,
				avgCommentsPerPr: 1.3, prevAvgCommentsPerPr: 2.0, medianCommentsPerPr: 1, avgBlockingPerPr: 0.3,
				firstPassApproved: 3, firstPassApprovedPct: 75, prevFirstPassApprovedPct: 50,
				cleanApproved: 1, approvedWithComments: 2, neededRevision: 0, hadBlocking: 1, hadBlockingPct: 25,
				commentsPerPrBuckets: [], types: []
			},
			developerBreakdown: [
				{
					login: 'alice', name: 'Alice', isMe: true, prsCreated: 3, prsMerged: 2, mergedAdditions: 120, mergedDeletions: 40, mergedLines: 160,
					reviewsDone: 4, reviewRounds: 4, issuesCompleted: 2, medianLeadTimeMs: 8 * HOUR, medianReviewTimeMs: 4 * HOUR, medianDraftTimeMs: 4 * HOUR, medianPrLines: 80,
					firstPassApprovedPct: 100, avgCommentsPerPr: 0.5, blockingCommentsPerPr: 0, medianReviewResponseMs: 4 * HOUR, reviewCommentsTotal: 4, reviewCommentsActedOnPct: 75,
					reviewCommentsIgnored: 1, additions: 120, deletions: 40, createdAdditions: 120, createdDeletions: 40, inReviewAdditions: 120, inReviewDeletions: 40,
					activeDays: 7, activeWindowDays: 10, openDraftPrs: 1, openReviewPrs: 1, openChangesRequestedPrs: 0, openApprovedPrs: 0,
					openAdditions: 320, openDeletions: 80, openLines: 400, openCommitCount: 6, openLastActivityAt: NOW - 2 * HOUR, oldestOpenPrAgeMs: 2 * DAY, staleOpenPrs: 0,
					openPrs: [
						{ repo: 'acme/app', number: 51, url: 'https://github.com/acme/app/pull/51', title: 'Live filters', isDraft: false, status: 'needs-review', additions: 200, deletions: 50, changedFiles: 4, commitCount: 4, createdAt: NOW - DAY, updatedAt: NOW - 2 * HOUR, lastCommitAt: NOW - 2 * HOUR, lastActivityAt: NOW - 2 * HOUR, ageMs: DAY, stale: false },
						{ repo: 'acme/app', number: 52, url: 'https://github.com/acme/app/pull/52', title: 'Draft cache', isDraft: true, status: 'draft', additions: 120, deletions: 30, changedFiles: 2, commitCount: 2, createdAt: NOW - 2 * DAY, updatedAt: NOW - 5 * HOUR, lastCommitAt: NOW - 5 * HOUR, lastActivityAt: NOW - 5 * HOUR, ageMs: 2 * DAY, stale: false }
					],
					score: {
						total: 80,
						prevTotal: 71,
						delta: 9,
						provisional: false,
						pillars: [
							{ key: 'delivery', label: 'Delivery & WIP', weight: 0.4, score: 78, points: 31.2, smoothed: false, detail: '2 merged · 160 lines · 2 in flight (+400) · 7/10d active' },
							{ key: 'reviews', label: 'Review leverage', weight: 0.3, score: 76, points: 22.8, smoothed: false, detail: '4 reviews · 4h resp · 75% acted on (4 cmt)' },
							{ key: 'quality', label: 'Quality', weight: 0.15, score: 88, points: 13.2, smoothed: false, detail: '100% first-pass (2 PRs) · 0.5 cmt/PR · med 80 lines' },
							{ key: 'speed', label: 'Flow & hygiene', weight: 0.15, score: 86, points: 12.9, smoothed: false, detail: '8h lead (4h draft · 4h rev) · 100% merged' }
						]
					}
				},
				{
					login: 'bob', name: 'Bob', isMe: false, prsCreated: 2, prsMerged: 1, mergedAdditions: 80, mergedDeletions: 20, mergedLines: 100,
					reviewsDone: 1, reviewRounds: 1, issuesCompleted: 1, medianLeadTimeMs: 14 * HOUR, medianReviewTimeMs: 8 * HOUR, medianDraftTimeMs: null, medianPrLines: 100,
					firstPassApprovedPct: 50, avgCommentsPerPr: 2.0, blockingCommentsPerPr: 1, medianReviewResponseMs: 9 * HOUR, reviewCommentsTotal: 2, reviewCommentsActedOnPct: 50,
					reviewCommentsIgnored: 1, additions: 80, deletions: 20, createdAdditions: 80, createdDeletions: 20, inReviewAdditions: 80, inReviewDeletions: 20,
					activeDays: 3, activeWindowDays: 10, openDraftPrs: 0, openReviewPrs: 0, openChangesRequestedPrs: 0, openApprovedPrs: 0,
					openAdditions: 0, openDeletions: 0, openLines: 0, openCommitCount: 0, openLastActivityAt: null, oldestOpenPrAgeMs: null, staleOpenPrs: 0,
					openPrs: [],
					score: {
						total: 50,
						prevTotal: 55,
						delta: -5,
						provisional: true,
						pillars: [
							{ key: 'delivery', label: 'Delivery & WIP', weight: 0.4, score: 40, points: 16.0, smoothed: false, detail: '1 merged · 100 lines · 3/10d active' },
							{ key: 'reviews', label: 'Review leverage', weight: 0.3, score: 44, points: 13.2, smoothed: true, detail: '1 review · 9h resp · 50% acted on (2 cmt)' },
							{ key: 'quality', label: 'Quality', weight: 0.15, score: 66, points: 9.9, smoothed: true, detail: '50% first-pass (2 PRs) · 2 cmt/PR · med 100 lines' },
							{ key: 'speed', label: 'Flow & hygiene', weight: 0.15, score: 70, points: 10.5, smoothed: true, detail: '14h lead (8h rev) · 100% merged' }
						]
					}
				}
			],
			developerVelocity: [
				{ login: 'alice', name: 'Alice', isMe: true, prsCreated: [2, 1], prsMerged: [1, 1], mergedLines: [100, 60], reviewsDone: [1, 1], issuesCompleted: [1, 1] },
				{ login: 'bob', name: 'Bob', isMe: false, prsCreated: [1, 0], prsMerged: [1, 0], mergedLines: [100, 0], reviewsDone: [0, 1], issuesCompleted: [1, 0] }
			]
		}

		// Dedicated Inline comment outcomes card shows Factory-assisted vs Manual split without duplicating the subline
		const givenCard = fn.buildGivenCommentsCard(sample)
		expect(givenCard.textContent).toContain('Inline comment outcomes')
		expect(givenCard.textContent).toContain('Factory-assisted 100% acted on (0 ign / 2)')
		expect(givenCard.textContent).toContain('Manual 50% acted on (2 ign / 4)')
		expect(givenCard.textContent).not.toContain('Factory-assisted: 100%')

		// Peer reviews card never says "All resolved" when comments were ignored
		const revCard = fn.buildReviewsCard(sample)
		expect(revCard.textContent).not.toContain('All resolved')

		// Review pulse combines both received and given reviews
		const pulse = fn.buildReviewPulseCard(sample)
		expect(pulse.textContent).toContain('75%')
		expect(pulse.textContent).toContain('67%')

		// Team trends renders interactive pills and tooltip container without broken inline display:none
		const trends = fn.buildTeamTrendsCard(sample)
		expect(trends.querySelectorAll('.dev-vel-pill')).toHaveLength(2)
		const tipEl = trends.querySelector('.vel-tip')
		expect(tipEl.getAttribute('style')).toBeNull()

		// Team scorecard renders sortable columns with Score, In flight, and hover help badges
		const scorecard = fn.buildTeamScorecardCard(sample)
		expect(scorecard.textContent).toContain('Developer scorecard')
		expect(scorecard.textContent).toContain('Score')
		expect(scorecard.textContent).toContain('In flight')
		expect(scorecard.textContent).toContain('Acted on')
		const helpBadges = scorecard.querySelectorAll('.info-tip-btn')
		expect(helpBadges).toHaveLength(6)
		expect(helpBadges.map((el: any) => el.getAttribute('data-tip')).join('\n')).toContain("other people's PRs")
		expect(helpBadges.map((el: any) => el.getAttribute('data-tip')).join('\n')).toContain('first pass')
		expect(scorecard.textContent).toContain('75%')
		expect(scorecard.textContent).toContain('1 ign / 4')
		expect(scorecard.textContent).toContain('1 rev')
		expect(scorecard.textContent).toContain('1 dr')

		// Hovering / opening the per-user Score breakdown popover shows exact pillar points, sum, and vs-prev delta
		const deltaEls = scorecard.querySelectorAll('.sc-score-delta')
		expect(deltaEls).toHaveLength(2)
		expect(deltaEls[0].textContent).toBe('+9')
		expect(deltaEls[0].classList.contains('up')).toBe(true)
		expect(deltaEls[1].textContent).toBe('-5')
		expect(deltaEls[1].classList.contains('down')).toBe(true)
		const firstScoreBadge = scorecard.querySelector('.sc-score-badge')
		expect(firstScoreBadge).not.toBeNull()
		fn.showScorePop(firstScoreBadge)
		const scorePop = fn.document.querySelector('.score-pop')
		expect(scorePop).not.toBeNull()
		expect(scorePop.textContent).toContain('Alice')
		expect(scorePop.textContent).toContain('Delivery & WIP')
		expect(scorePop.textContent).toContain('31.2 + 22.8 + 13.2 + 12.9')
		expect(scorePop.textContent).toContain('= 80')
		expect(scorePop.textContent).toContain('vs prev 14d (71)')
		expect(scorePop.textContent).toContain('+9 pts')

		// Its view tabs swap the mounted card in place, including In flight & inline open-PR drilldown
		fn.document.body.appendChild(scorecard)
		const mounted = () => fn.document.querySelector('.dash-section')
		const tab = (label: string) => mounted().querySelectorAll('.seg button').find((b: any) => b.textContent === label)
		// Clicking In flight cell expands Alice's open draft & review PRs inline
		mounted().querySelector('.sc-wip-btn').click()
		expect(mounted().textContent).toContain('Live filters')
		expect(mounted().textContent).toContain('Draft cache')
		tab('In flight').click()
		expect(page.run('dashState').teamView).toBe('wip')
		expect(mounted().textContent).toContain('Live filters')
		expect(mounted().textContent).toContain('6 commits')
		tab('Output').click()
		expect(page.run('dashState').teamView).toBe('output')
		expect(mounted()).not.toBe(scorecard)
		expect(mounted().querySelector('.dev-comp-list')).not.toBeNull()
		tab('Code').click()
		mounted().querySelectorAll('.dev-code-sub .seg button').find((b: any) => b.textContent === 'Created').click()
		expect(page.run('dashState').codeStage).toBe('created')
		tab('Scorecard').click()
		expect(page.run('dashState').teamView).toBe('table')
		expect(mounted().querySelector('.sc-table')).not.toBeNull()
		mounted().querySelectorAll('.sc-sort-btn').find((b: any) => b.textContent.startsWith('Lines')).click()
		expect(page.run('dashState').teamTableSort).toBe('mergedLines')

		// Flow summary & work-flow cards distinguish completed work items from individual PR merges
		const flowData = {
			days: 7,
			developerBreakdown: [],
			prFunnel: { avgPrsPerIssue: 4.1 },
			prSizes: { total: 0, medianLines: null, smallPct: null },
			issueTypes: { workedOn: { total: 0, slices: [] }, assigned: { total: 0, slices: [] } },
			issuesFunnel: {
				source: 'linear',
				cohorts: {
					all: {
						total: 49,
						assignedCount: 13,
						ideasCount: 36,
						endToEndMedianMs: 280_578_000,
						sankey: {
							total: 49,
							nodes: [
								{ id: 'assigned', label: 'Assigned', column: 0, value: 13, pct: 27, tone: 'assigned' },
								{ id: 'ideas', label: 'Ideas', column: 0, value: 36, pct: 73, tone: 'ideas' },
								{ id: 'started', label: 'Started work', column: 1, value: 27, pct: 55, tone: 'work' },
								{ id: 'review', label: 'In review', column: 2, value: 18, pct: 37, tone: 'review' },
								{ id: 'open', label: 'Open', column: 3, value: 30, pct: 61, tone: 'open' },
								{ id: 'merged', label: 'Completed', column: 3, value: 7, pct: 14, tone: 'merged' }
							],
							links: []
						},
						stepTimes: [
							{ key: 'entry', label: 'Wait to start', tone: 'assigned', timeMs: 97, timeSharePct: 0, timeIncludesOngoing: false },
							{ key: 'started', label: 'Started work', tone: 'work', timeMs: 22_217_980, timeSharePct: 12, timeIncludesOngoing: false },
							{ key: 'review', label: 'In review', tone: 'review', timeMs: 158_420_000, timeSharePct: 88, timeIncludesOngoing: false }
						]
					},
					assigned: { total: 13, assignedCount: 13, ideasCount: 0, endToEndMedianMs: null, sankey: { total: 0, nodes: [], links: [] }, stepTimes: [] },
					ideas: { total: 36, assignedCount: 0, ideasCount: 36, endToEndMedianMs: null, sankey: { total: 0, nodes: [], links: [] }, stepTimes: [] }
				}
			}
		}
		const flowSummary = fn.buildFlowSummaryCard(flowData)
		expect(flowSummary.textContent).toContain('49 work items (13 assigned · 36 ideas) · 30 open · 4.1 PRs/issue')
		const stepLabels = [...flowSummary.querySelectorAll('.flow-step-lbl')].map((el: any) => el.textContent)
		expect(stepLabels[3]).toContain('Completed')
		expect(stepLabels[3]).not.toContain('Merged')
		expect(flowSummary.querySelectorAll('.flow-step')[3].getAttribute('title')).toContain('One item can span multiple PRs')
		const workFlowCard = fn.buildIssuesFunnelCard(flowData)
		expect(workFlowCard.textContent).toContain('49 work items (13 assigned · 36 ideas) over the last 7 days · 4.1 PRs/issue')
	})

	test('computeDeveloperScore balances delivery, in-flight WIP, reviews, quality, and speed with Empirical-Bayes smoothing', () => {
		const balanced = computeDeveloperScore({
			days: 14,
			prsMerged: 12,
			mergedLines: 4500,
			closedUnmergedPrs: 0,
			activeDays: 9,
			activeWindowDays: 10,
			activeOpenPrs: 1,
			openDraftPrs: 0,
			openReviewPrs: 1,
			openLines: 300,
			staleOpenPrs: 0,
			reviewsDone: 30,
			medianReviewResponseMs: 6 * HOUR,
			reviewCommentsActedOnPct: 92,
			reviewCommentsSettled: 40,
			reviewCommentsTotal: 45,
			reviewedPrs: 12,
			firstPassApprovedPct: 80,
			avgCommentsPerPr: 1.2,
			blockingCommentsPerPr: 0.2,
			medianPrLines: 250,
			leadTimeSamples: 12,
			medianLeadTimeMs: 24 * HOUR,
			medianReviewTimeMs: 16 * HOUR,
			medianDraftTimeMs: 8 * HOUR
		})
		expect(balanced.total).toBeGreaterThanOrEqual(80)
		expect(balanced.provisional).toBe(false)
		expect(balanced.pillars).toHaveLength(4)
		expect(Math.round(balanced.pillars.reduce((s, p) => s + p.points, 0))).toBe(balanced.total)

		// Active in-flight contributor with 0 merged PRs still receives real Delivery credit (not 0) without free Quality/Flow jackpots
		const inFlightOnly = computeDeveloperScore({
			days: 14,
			prsMerged: 0,
			mergedLines: 0,
			closedUnmergedPrs: 0,
			activeDays: 6,
			activeWindowDays: 10,
			activeOpenPrs: 2,
			openDraftPrs: 1,
			openReviewPrs: 1,
			openLines: 900,
			staleOpenPrs: 0,
			reviewsDone: 4,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: 0,
			reviewCommentsSettled: 1, // single ignored comment -> smoothed toward baseline
			reviewCommentsTotal: 1,
			reviewedPrs: 1,
			firstPassApprovedPct: 50,
			avgCommentsPerPr: 2.0,
			blockingCommentsPerPr: 0,
			medianPrLines: 450,
			leadTimeSamples: 0,
			medianLeadTimeMs: null,
			medianReviewTimeMs: null,
			medianDraftTimeMs: null
		})
		const delivPillar = inFlightOnly.pillars.find((p) => p.key === 'delivery')!
		const revPillar = inFlightOnly.pillars.find((p) => p.key === 'reviews')!
		expect(delivPillar.score).toBeGreaterThan(15)
		expect(delivPillar.detail).toContain('2 in flight')
		expect(revPillar.smoothed).toBe(true)
		expect(revPillar.score).toBeGreaterThan(30) // 1 ignored comment did not crater review leverage to 0

		// Heavy fast reviewer beats slow low-review contributor on Review leverage
		const reviewer = computeDeveloperScore({
			days: 14,
			prsMerged: 2,
			mergedLines: 200,
			closedUnmergedPrs: 0,
			activeDays: 8,
			activeWindowDays: 10,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 35,
			medianReviewResponseMs: 3 * HOUR,
			reviewCommentsActedOnPct: 96,
			reviewCommentsSettled: 50,
			reviewCommentsTotal: 54,
			reviewedPrs: 2,
			firstPassApprovedPct: 100,
			avgCommentsPerPr: 1.0,
			blockingCommentsPerPr: 0,
			medianPrLines: 100,
			leadTimeSamples: 2,
			medianLeadTimeMs: 2 * HOUR,
			medianReviewTimeMs: 2 * HOUR,
			medianDraftTimeMs: null
		})
		expect(reviewer.pillars.find((p) => p.key === 'reviews')!.score).toBeGreaterThanOrEqual(85)
		expect(reviewer.total).toBeGreaterThanOrEqual(50)

		// Anti-stacking invariance: splitting 1 feature into a 4x150 stack gives identical Delivery and Flow as 1x600 PR
		const stacker = computeDeveloperScore({
			days: 7,
			prsMerged: 4,
			mergedWorkUnits: 1,
			mergedLines: 600,
			mergedScopedLines: 600,
			closedUnmergedPrs: 0,
			activeDays: 4,
			activeWindowDays: 5,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 5,
			medianReviewResponseMs: 8 * HOUR,
			reviewCommentsActedOnPct: 80,
			reviewCommentsSettled: 5,
			reviewCommentsTotal: 5,
			reviewedPrs: 4,
			firstPassApprovedPct: 75,
			avgCommentsPerPr: 1,
			blockingCommentsPerPr: 0,
			medianPrLines: 150,
			leadTimeSamples: 4,
			medianLeadTimeMs: 24 * HOUR,
			medianReviewTimeMs: 12 * HOUR,
			medianDraftTimeMs: 12 * HOUR
		})
		const monolith = computeDeveloperScore({
			days: 7,
			prsMerged: 1,
			mergedWorkUnits: 1,
			mergedLines: 600,
			mergedScopedLines: 600,
			closedUnmergedPrs: 0,
			activeDays: 4,
			activeWindowDays: 5,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 5,
			medianReviewResponseMs: 8 * HOUR,
			reviewCommentsActedOnPct: 80,
			reviewCommentsSettled: 5,
			reviewCommentsTotal: 5,
			reviewedPrs: 1,
			firstPassApprovedPct: 75,
			avgCommentsPerPr: 1,
			blockingCommentsPerPr: 0,
			medianPrLines: 600,
			leadTimeSamples: 1,
			medianLeadTimeMs: 24 * HOUR,
			medianReviewTimeMs: 12 * HOUR,
			medianDraftTimeMs: 12 * HOUR
		})
		expect(stacker.pillars[0]!.score).toBe(monolith.pillars[0]!.score)
		expect(stacker.pillars[3]!.score).toBe(monolith.pillars[3]!.score)
		expect(stacker.pillars[0]!.detail).toContain('4 merged (1 work unit)')
		expect(Math.abs(stacker.total - monolith.total)).toBeLessThanOrEqual(2)

		// High-volume unblocker (19 PRs, 43 reviews w/ 22h resp, 91% acted on) clearly beats moderate fast-only reviewer (6 PRs, 8 reviews w/ 4h resp)
		const highImpact = computeDeveloperScore({
			days: 7,
			prsMerged: 19,
			mergedWorkUnits: 19,
			mergedLines: 9900,
			mergedScopedLines: 8500,
			closedUnmergedPrs: 0,
			activeDays: 7,
			activeWindowDays: 5,
			activeOpenPrs: 10,
			openDraftPrs: 4,
			openReviewPrs: 6,
			openLines: 4000,
			staleOpenPrs: 0,
			reviewsDone: 43,
			medianReviewResponseMs: 22 * HOUR,
			reviewCommentsActedOnPct: 91,
			reviewCommentsSettled: 86,
			reviewCommentsTotal: 86,
			reviewedPrs: 19,
			firstPassApprovedPct: 73,
			avgCommentsPerPr: 1.6,
			blockingCommentsPerPr: 0.1,
			medianPrLines: 485,
			leadTimeSamples: 19,
			medianLeadTimeMs: 77 * HOUR,
			medianReviewTimeMs: 42 * HOUR,
			medianDraftTimeMs: 5 * HOUR
		})
		const lightFast = computeDeveloperScore({
			days: 7,
			prsMerged: 6,
			mergedWorkUnits: 6,
			mergedLines: 1700,
			mergedScopedLines: 1700,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 1,
			openDraftPrs: 0,
			openReviewPrs: 1,
			openLines: 1100,
			staleOpenPrs: 0,
			reviewsDone: 8,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 6,
			firstPassApprovedPct: 43,
			avgCommentsPerPr: 2.7,
			blockingCommentsPerPr: 0.5,
			medianPrLines: 162,
			leadTimeSamples: 6,
			medianLeadTimeMs: 100 * HOUR,
			medianReviewTimeMs: 14 * HOUR,
			medianDraftTimeMs: 86 * HOUR
		})
		expect(highImpact.total).toBeGreaterThan(lightFast.total + 15)
		expect(highImpact.pillars[1]!.score).toBeGreaterThan(lightFast.pillars[1]!.score + 25)
		expect(lightFast.pillars[1]!.detail).toContain('no inline comments')

		// Zero PRs + zero reviews + 2 active days gets no free Quality/Flow baseline points
		const zeroPrs = computeDeveloperScore({
			days: 7,
			prsMerged: 0,
			mergedLines: 0,
			closedUnmergedPrs: 0,
			activeDays: 2,
			activeWindowDays: 5,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 0,
			medianReviewResponseMs: null,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 0,
			firstPassApprovedPct: null,
			avgCommentsPerPr: null,
			blockingCommentsPerPr: null,
			medianPrLines: null,
			leadTimeSamples: 0,
			medianLeadTimeMs: null,
			medianReviewTimeMs: null,
			medianDraftTimeMs: null
		})
		expect(zeroPrs.pillars[2]!.score).toBe(0)
		expect(zeroPrs.pillars[3]!.score).toBe(0)
		expect(zeroPrs.total).toBeLessThan(10)

		// Capped proportional stale penalty does not drop a 10-PR contributor below a 1-PR tiny-diff contributor
		const heavyWithStale = computeDeveloperScore({
			days: 7,
			prsMerged: 10,
			mergedWorkUnits: 10,
			mergedLines: 15_900,
			mergedScopedLines: 6500,
			closedUnmergedPrs: 0,
			activeDays: 7,
			activeWindowDays: 5,
			activeOpenPrs: 21,
			openDraftPrs: 13,
			openReviewPrs: 17,
			openLines: 50_000,
			staleOpenPrs: 9,
			reviewsDone: 3,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 10,
			firstPassApprovedPct: 50,
			avgCommentsPerPr: 3.5,
			blockingCommentsPerPr: 0.5,
			medianPrLines: 233,
			leadTimeSamples: 10,
			medianLeadTimeMs: 20 * DAY,
			medianReviewTimeMs: 11 * DAY,
			medianDraftTimeMs: 34 * HOUR
		})
		const tinySinglePr = computeDeveloperScore({
			days: 7,
			prsMerged: 1,
			mergedWorkUnits: 1,
			mergedLines: 100,
			mergedScopedLines: 100,
			closedUnmergedPrs: 0,
			activeDays: 4,
			activeWindowDays: 5,
			activeOpenPrs: 3,
			openDraftPrs: 1,
			openReviewPrs: 2,
			openLines: 800,
			staleOpenPrs: 0,
			reviewsDone: 5,
			medianReviewResponseMs: 24 * HOUR,
			reviewCommentsActedOnPct: 100,
			reviewCommentsSettled: 10,
			reviewCommentsTotal: 10,
			reviewedPrs: 1,
			firstPassApprovedPct: 50,
			avgCommentsPerPr: 1.0,
			blockingCommentsPerPr: 0,
			medianPrLines: 100,
			leadTimeSamples: 1,
			medianLeadTimeMs: 23 * HOUR,
			medianReviewTimeMs: 22 * HOUR,
			medianDraftTimeMs: 1 * HOUR
		})
		// Heavy shipper with poor quality/reviews/hygiene never drops below a single tiny PR, while cleaning stale PRs clearly boosts total
		expect(heavyWithStale.total).toBeGreaterThanOrEqual(tinySinglePr.total)
		const heavyClean = computeDeveloperScore({
			days: 7,
			prsMerged: 10,
			mergedWorkUnits: 10,
			mergedLines: 15_900,
			mergedScopedLines: 6500,
			closedUnmergedPrs: 0,
			activeDays: 7,
			activeWindowDays: 5,
			activeOpenPrs: 4,
			openDraftPrs: 2,
			openReviewPrs: 2,
			openLines: 1200,
			staleOpenPrs: 0,
			reviewsDone: 3,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 10,
			firstPassApprovedPct: 50,
			avgCommentsPerPr: 3.5,
			blockingCommentsPerPr: 0.5,
			medianPrLines: 233,
			leadTimeSamples: 10,
			medianLeadTimeMs: 20 * DAY,
			medianReviewTimeMs: 11 * DAY,
			medianDraftTimeMs: 34 * HOUR
		})
		expect(heavyClean.total).toBeGreaterThan(heavyWithStale.total + 5)
	})

	test('computeDashboardStats collapses stacked and shared-Linear PRs into work units and caps per-PR diff scope for scoring', () => {
		const snap = makeSnapshot({
			prs: [
				// Stacker: 3 stacked PRs for ENG-10 (150 lines each = 450 lines total)
				makePr({ number: 1, author: 'stacker', title: 'ENG-10 part 1', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 100, deletions: 50, headRef: 'eng-10-a', baseRef: 'main', linearIds: ['ENG-10'] }),
				makePr({ number: 2, author: 'stacker', title: 'ENG-10 part 2', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 100, deletions: 50, headRef: 'eng-10-b', baseRef: 'eng-10-a', linearIds: ['ENG-10'] }),
				makePr({ number: 3, author: 'stacker', title: 'ENG-10 part 3', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 100, deletions: 50, headRef: 'eng-10-c', baseRef: 'eng-10-b', linearIds: ['ENG-10'] }),
				// Monolith: 1 PR for ENG-11 with identical 450 lines total
				makePr({ number: 4, author: 'monolith', title: 'ENG-11 full feature', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 300, deletions: 150, headRef: 'eng-11', baseRef: 'main', linearIds: ['ENG-11'] }),
				// Generated-dump: 1 giant 12,000-line PR capped to 1,000 scoped lines
				makePr({ number: 5, author: 'lockfile', title: 'chore: regenerate lockfile', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 10_000, deletions: 2000, headRef: 'regen', baseRef: 'main' })
			]
		})
		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const byLogin = new Map(stats.developerBreakdown.map((d) => [d.login, d]))
		const stackerRow = byLogin.get('stacker')!
		const monolithRow = byLogin.get('monolith')!
		const lockfileRow = byLogin.get('lockfile')!
		expect(stackerRow.score.pillars[0]!.detail).toContain('3 merged (1 work unit)')
		expect(stackerRow.score.pillars[0]!.score).toBe(monolithRow.score.pillars[0]!.score)
		expect(lockfileRow.score.pillars[0]!.detail).toContain('1.0k scoped lines')
		expect(lockfileRow.score.pillars[0]!.score).toBeLessThan(50)
	})

	test('computeDashboardStats computes previous-period score deltas and suppresses them without 2x coverage or on truncation', () => {
		const snap = makeSnapshot({
			prs: [
				// Rising dev: 1 PR in prev 7d -> 4 PRs in current 7d, at work on most days of both
				makePr({ number: 1, author: 'rising', title: 'feat: prev rising', state: 'merged', createdAt: NOW - 11 * DAY, mergedAt: NOW - 10 * DAY, additions: 150, deletions: 20, commitDates: [NOW - 12 * DAY] }),
				makePr({ number: 2, author: 'rising', title: 'feat: cur rising 1', state: 'merged', createdAt: NOW - 5 * DAY, mergedAt: NOW - 4 * DAY, additions: 300, deletions: 50 }),
				makePr({ number: 3, author: 'rising', title: 'feat: cur rising 2', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 300, deletions: 50 }),
				makePr({ number: 4, author: 'rising', title: 'feat: cur rising 3', state: 'merged', createdAt: NOW - 3 * DAY, mergedAt: NOW - 2 * DAY, additions: 300, deletions: 50 }),
				makePr({ number: 5, author: 'rising', title: 'feat: cur rising 4', state: 'merged', createdAt: NOW - 2 * DAY, mergedAt: NOW - DAY, additions: 300, deletions: 50 }),
				// Falling dev: 4 PRs in prev 7d -> 1 PR in current 7d
				makePr({ number: 6, author: 'falling', title: 'feat: prev falling 1', state: 'merged', createdAt: NOW - 12 * DAY, mergedAt: NOW - 11 * DAY, additions: 350, deletions: 50 }),
				makePr({ number: 7, author: 'falling', title: 'feat: prev falling 2', state: 'merged', createdAt: NOW - 11 * DAY, mergedAt: NOW - 10 * DAY, additions: 350, deletions: 50 }),
				makePr({ number: 8, author: 'falling', title: 'feat: prev falling 3', state: 'merged', createdAt: NOW - 10 * DAY, mergedAt: NOW - 9 * DAY, additions: 350, deletions: 50 }),
				makePr({ number: 9, author: 'falling', title: 'feat: prev falling 4', state: 'merged', createdAt: NOW - 9 * DAY, mergedAt: NOW - 8 * DAY, additions: 350, deletions: 50 }),
				makePr({ number: 10, author: 'falling', title: 'feat: cur falling', state: 'merged', createdAt: NOW - 3 * DAY, mergedAt: NOW - 2 * DAY, additions: 120, deletions: 20, commitDates: [NOW - 5 * DAY, NOW - 4 * DAY] })
			]
		})
		const stats7 = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const by7 = new Map(stats7.developerBreakdown.map((d) => [d.login, d]))
		const rising = by7.get('rising')!
		const falling = by7.get('falling')!
		expect(rising.score.prevTotal).not.toBeNull()
		expect(rising.score.delta).toBe(rising.score.total - rising.score.prevTotal!)
		expect(rising.score.delta!).toBeGreaterThan(10)
		expect(falling.score.prevTotal).not.toBeNull()
		expect(falling.score.delta).toBe(falling.score.total - falling.score.prevTotal!)
		expect(falling.score.delta!).toBeLessThan(-10)

		// 90d window has lookbackDays=90 (< 180) so previous-period score delta is suppressed
		const stats90 = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 90,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(stats90.developerBreakdown.every((d) => d.score.prevTotal === null && d.score.delta === null)).toBe(true)

		// Truncated snapshot suppresses previous-period score delta
		const truncStats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot: { ...snap, github: { ...snap.github, authoredTruncated: true } },
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(truncStats.developerBreakdown.every((d) => d.score.prevTotal === null && d.score.delta === null)).toBe(true)
	})

	test('computeDashboardStats surfaces developers with active draft & in-review PRs even with 0 merged PRs', () => {
		const openOnlySnap = makeSnapshot({
			prs: [
				makePr({
					number: 70,
					title: 'Refactor invoice sync',
					author: 'francesco',
					authorName: 'Francesco Rossi',
					state: 'open',
					isDraft: false,
					createdAt: NOW - 2 * DAY,
					updatedAt: NOW - 2 * HOUR,
					additions: 420,
					deletions: 80,
					commitCount: 5,
					lastCommitAt: NOW - 2 * HOUR,
					readyForReviewAt: NOW - 1 * DAY,
					humanReviews: [{ at: NOW - 6 * HOUR, author: 'hans', state: 'CHANGES_REQUESTED' }]
				}),
				makePr({
					number: 71,
					title: 'WIP billing cache',
					author: 'francesco',
					authorName: 'Francesco Rossi',
					state: 'open',
					isDraft: true,
					createdAt: NOW - 10 * DAY,
					updatedAt: NOW - 9 * DAY,
					additions: 200,
					deletions: 50,
					commitCount: 2,
					lastCommitAt: NOW - 9 * DAY
				})
			]
		})
		openOnlySnap.github.teamMode = true
		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [],
			snapshot: openOnlySnap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const fran = stats.developerBreakdown.find((d) => d.login === 'francesco')!
		expect(fran).toBeDefined()
		expect(fran.prsMerged).toBe(0)
		expect(fran.openReviewPrs).toBe(1)
		expect(fran.openDraftPrs).toBe(1)
		expect(fran.openChangesRequestedPrs).toBe(1)
		expect(fran.openLines).toBe(750)
		expect(fran.openCommitCount).toBe(7)
		expect(fran.staleOpenPrs).toBe(1) // draft untouched for 9d > 7d
		expect(fran.activeDays).toBeGreaterThanOrEqual(2)
		expect(fran.openPrs).toHaveLength(2)
		expect(fran.score.total).toBeGreaterThan(0)
		expect(fran.score.pillars.find((p) => p.key === 'delivery')!.detail).toContain('2 in flight')
	})

	test('Dashboard pure UI helpers format durations, deltas, donut arcs, and source notices', () => {
		const fn = loadPage().window

		expect(fn.formatDashDuration(null)).toBe('-')
		expect(fn.formatDashDuration(45 * 60_000)).toBe('45m')
		expect(fn.formatDashDuration(3 * HOUR + 25 * 60_000)).toBe('3h 25m')
		expect(fn.formatDashDuration(28 * HOUR)).toBe('1d 4h')

		expect(fn.formatDashDelta(4, 14)).toEqual({ text: '+4 vs prev 14d', cls: 'up' })
		expect(fn.formatDashDelta(-2, 14)).toEqual({ text: '-2 vs prev 14d', cls: 'down' })
		expect(fn.formatDashDelta(-3600000, 14, { invert: true, format: fn.formatDashDuration })).toEqual({
			text: '-1h vs prev 14d',
			cls: 'up'
		})

		const arcs = fn.buildDonutArcs([
			{ key: 'feature', label: 'Feature', count: 3, pct: 75, colorToken: 'var(--series-3)' },
			{ key: 'bug', label: 'Bug', count: 1, pct: 25, colorToken: 'var(--bad)' }
		])
		expect(arcs).toHaveLength(2)
		expect(Number(arcs[0].dashOffset)).toBe(0)

		const sk = fn.buildSankeyLayout({
			total: 10,
			nodes: [
				{ id: 'assigned', label: 'Assigned', column: 0, value: 6, pct: 60, tone: 'assigned' },
				{ id: 'ideas', label: 'Ideas', column: 0, value: 4, pct: 40, tone: 'ideas' },
				{ id: 'started', label: 'Started work', column: 1, value: 7, pct: 70, tone: 'work' },
				{ id: 'open', label: 'Open', column: 2, value: 3, pct: 30, tone: 'open' },
				{ id: 'merged', label: 'Merged', column: 2, value: 5, pct: 50, tone: 'merged' },
				{ id: 'closed', label: 'Closed', column: 2, value: 2, pct: 20, tone: 'closed' }
			],
			links: [
				{ source: 'assigned', target: 'open', value: 2 },
				{ source: 'assigned', target: 'started', value: 4 },
				{ source: 'ideas', target: 'started', value: 3 },
				{ source: 'ideas', target: 'closed', value: 1 },
				{ source: 'started', target: 'open', value: 1 },
				{ source: 'started', target: 'merged', value: 5 },
				{ source: 'started', target: 'closed', value: 1 }
			]
		}, { width: 800, height: 240 })
		expect(sk.empty).toBe(false)
		expect(sk.nodes).toHaveLength(6)
		expect(sk.links).toHaveLength(7)
		for (const l of sk.links) expect(l.path).toContain('C ')
		// Right-column outcome labels should be spaced at least minLabelStep apart (zero collision).
		const rightLabels = sk.nodes.filter((n: any) => n.column === 2).map((n: any) => n.labelY)
		expect(rightLabels[1] - rightLabels[0]).toBeGreaterThanOrEqual(38)
		expect(rightLabels[2] - rightLabels[1]).toBeGreaterThanOrEqual(38)
		expect(fn.buildSankeyLayout({ total: 0, nodes: [], links: [] }).empty).toBe(true)

		expect(fn.dashSourceNotice({ warm: true, refreshing: false, sources: { github: { ok: true }, linear: { ok: true, connected: true }, t3: { ok: true } } })).toBeNull()
		expect(fn.dashSourceNotice({ warm: false, refreshing: true, days: 14, sources: { github: { ok: true }, linear: { ok: true, connected: false }, t3: { ok: true } } })?.tone).toBe('quiet')
		expect(
			fn.dashSourceNotice({
				warm: false,
				refreshing: true,
				days: 14,
				developerFilter: { mode: 'all', selected: [], viewer: 'hans' },
				sources: { github: { ok: true }, linear: { ok: true, connected: true }, t3: { ok: false, error: 'ignored in team mode' } }
			})?.text
		).toContain('team history')

		// Developer filter UI helpers: default Me, Global, single dev, multi-dev labels
		const sampleData = {
			developerFilter: { mode: 'me', selected: [], viewer: 'hans' },
			developers: [
				{ login: 'hans', name: 'Hans', isMe: true, prsCreated: 3, prsMerged: 2, reviewsDone: 4 },
				{ login: 'alice', name: 'Alice', isMe: false, prsCreated: 2, prsMerged: 2, reviewsDone: 1 },
				{ login: 'bob', name: null, isMe: false, prsCreated: 1, prsMerged: 0, reviewsDone: 2 }
			]
		}
		expect(fn.parseDashDevsSpec('', 'hans')).toEqual({ mode: 'me', selected: [] })
		expect(fn.parseDashDevsSpec('hans', 'hans')).toEqual({ mode: 'me', selected: [] })
		expect(fn.parseDashDevsSpec('all', 'hans')).toEqual({ mode: 'all', selected: [] })
		expect(fn.parseDashDevsSpec('bob, alice', 'hans')).toEqual({ mode: 'selected', selected: ['alice', 'bob'] })
		expect(fn.dashDevLabel('me', sampleData)).toBe('Me')
		expect(fn.dashDevLabel('all', sampleData)).toBe('Global')
		expect(fn.dashDevLabel('alice', sampleData)).toBe('Alice')
		expect(fn.dashDevLabel('alice,bob', sampleData)).toBe('Alice, @bob')
		expect(fn.dashDevLabel('hans,alice,bob', sampleData)).toBe('3 developers')
		expect(
			fn.dashDevLabel('alice,bob', {
				...sampleData,
				developerGroups: [{ id: 'dg_11223344', name: 'Backend', logins: ['alice', 'bob'] }]
			})
		).toBe('Backend')
		expect(fn.formatShortLines(420)).toBe('420')
		expect(fn.formatShortLines(2450)).toBe('2.5k')
		expect(fn.formatShortLines(14200)).toBe('14k')

		const sortSample = [
			{ login: 'hans', name: 'Hans', prsMerged: 7, mergedAdditions: 2000, mergedDeletions: 500, mergedLines: 2500, reviewsDone: 18 },
			{ login: 'robert', name: 'Robert', prsMerged: 23, mergedAdditions: 8000, mergedDeletions: 2000, mergedLines: 10000, reviewsDone: 21 },
			{ login: 'nicolas', name: 'Nicolas', prsMerged: 2, mergedAdditions: 12000, mergedDeletions: 3000, mergedLines: 15000, reviewsDone: 56 }
		]
		expect(fn.sortDashDevelopers(sortSample, 'prs').map((d: any) => d.login)).toEqual(['robert', 'hans', 'nicolas'])
		expect(fn.sortDashDevelopers(sortSample, 'lines').map((d: any) => d.login)).toEqual(['nicolas', 'robert', 'hans'])
		expect(fn.sortDashDevelopers(sortSample, 'reviews').map((d: any) => d.login)).toEqual(['nicolas', 'robert', 'hans'])
		expect(fn.sortDashDevelopers(sortSample, 'name').map((d: any) => d.login)).toEqual(['hans', 'nicolas', 'robert'])

	})
})

/**
 * In-memory GitHub GraphQL Search server that faithfully enforces GitHub's 1,000-result search cap,
 * parses `created:`, `merged:`, `updated:`, `is:merged`, `author:`, `reviewed-by:`, `repo:` qualifiers,
 * and paginates `first: N` with cursors.
 */
function startFakeGitHubSearchServer(
	initialPrs: Record<string, any>[],
	rateRemaining = 4500,
	opts: { emptyBodyAboveFirst?: number } = {}
) {
	const prs = [...initialPrs]
	const queries: { q: string; cursor: string | null; first?: number }[] = []

	const parseDateBound = (raw: string, endOfDay: boolean) => {
		if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return Date.parse(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
		return Date.parse(raw)
	}

	const matchDate = (valMs: number | null, expr: string): boolean => {
		if (valMs === null || !Number.isFinite(valMs)) return false
		if (expr.includes('..')) {
			const [lo, hi] = expr.split('..')
			const loMs = lo && lo !== '*' ? parseDateBound(lo, false) : -Infinity
			const hiMs = hi && hi !== '*' ? parseDateBound(hi, true) : Infinity
			return valMs >= loMs && valMs <= hiMs
		}
		if (expr.startsWith('>=')) return valMs >= parseDateBound(expr.slice(2), false)
		if (expr.startsWith('<=')) return valMs <= parseDateBound(expr.slice(2), true)
		if (expr.startsWith('>')) return valMs > parseDateBound(expr.slice(1), true)
		if (expr.startsWith('<')) return valMs < parseDateBound(expr.slice(1), false)
		return valMs >= parseDateBound(expr, false) && valMs <= parseDateBound(expr, true)
	}

	const filterByQuery = (q: string) => {
		const tokens = q.trim().split(/\s+/).filter(Boolean)
		const repos: string[] = []
		let mergedOnly = false
		let openOnly = false
		let authorIsMe = false
		let excludeAuthorMe = false
		let reviewedByMe = false
		const dateChecks: { field: 'created' | 'merged' | 'updated'; expr: string }[] = []

		for (const tok of tokens) {
			if (tok.startsWith('repo:')) repos.push(tok.slice(5).toLowerCase())
			else if (tok === 'is:merged') mergedOnly = true
			else if (tok === 'is:open') openOnly = true
			else if (tok === 'author:@me') authorIsMe = true
			else if (tok === '-author:@me') excludeAuthorMe = true
			else if (tok === 'reviewed-by:@me') reviewedByMe = true
			else if (tok.startsWith('created:')) dateChecks.push({ field: 'created', expr: tok.slice(8) })
			else if (tok.startsWith('merged:')) dateChecks.push({ field: 'merged', expr: tok.slice(7) })
			else if (tok.startsWith('updated:')) dateChecks.push({ field: 'updated', expr: tok.slice(8) })
		}

		return prs
			.filter((pr) => {
				if (repos.length && !repos.includes(String(pr.repository?.nameWithOwner ?? '').toLowerCase())) return false
				if (mergedOnly && pr.state !== 'MERGED') return false
				if (openOnly && pr.state !== 'OPEN') return false
				const author = String(pr.author?.login ?? '').toLowerCase()
				if (authorIsMe && author !== 'dev-user') return false
				if (excludeAuthorMe && author === 'dev-user') return false
				if (reviewedByMe) {
					const hasRev = (pr.reviews?.nodes ?? []).some((r: any) => String(r?.author?.login ?? '').toLowerCase() === 'dev-user')
					if (!hasRev) return false
				}
				for (const dc of dateChecks) {
					const raw = dc.field === 'created' ? pr.createdAt : dc.field === 'merged' ? pr.mergedAt : pr.updatedAt
					if (!matchDate(raw ? Date.parse(raw) : null, dc.expr)) return false
				}
				return true
			})
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
	}

	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const url = new URL(req.url)
			if (url.pathname.endsWith('/user')) return Response.json({ login: 'dev-user' })
			const body = (await req.json()) as { query: string; variables?: Record<string, unknown> }
			const query = body.query ?? ''
			const vars = body.variables ?? {}
			if (query.includes('c7: search(')) {
				const data: Record<string, unknown> = { rateLimit: { remaining: rateRemaining } }
				for (const m of query.matchAll(/(\w+):\s*search\(query:\s*"([^"]+)"/g)) {
					data[m[1]!] = { issueCount: filterByQuery(m[2]!).length }
				}
				return Response.json({ data })
			}
			const q = String(vars.q ?? '')
			const cursor = typeof vars.cursor === 'string' ? vars.cursor : null
			const firstMatch = query.match(/search\([^)]*first:\s*(\d+)/)
			const pageSize = typeof vars.first === 'number' ? vars.first : firstMatch ? Number(firstMatch[1]) : 50
			queries.push({ q, cursor, first: pageSize })
			if (opts.emptyBodyAboveFirst !== undefined && pageSize > opts.emptyBodyAboveFirst) {
				// Simulate GitHub GraphQL dropping an HTTP 200 with an empty body on 10s backend timeout.
				return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
			}
			const matched = filterByQuery(q)
			// Enforce GitHub Search's hard 1,000-result ceiling per query.
			const capped = matched.slice(0, 1000)
			const offset = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0
			const slice = capped.slice(offset, offset + pageSize)
			const nextOffset = offset + slice.length
			const hasNextPage = nextOffset < capped.length
			return Response.json({
				data: {
					rateLimit: { remaining: rateRemaining },
					search: {
						issueCount: matched.length,
						pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
						nodes: slice
					}
				}
			})
		}
	})

	return {
		url: `http://127.0.0.1:${server.port}`,
		prs,
		queries,
		stop: () => server.stop(true)
	}
}

function makeGhPrNode(opts: {
	repo?: string
	number: number
	author: string
	reviewer?: string
	createdAt: number
	mergedAt?: number | null
	updatedAt?: number
}) {
	const repo = opts.repo ?? 'acme/app'
	const mergedAt = opts.mergedAt === undefined ? opts.createdAt + 4 * HOUR : opts.mergedAt
	const updatedAt = opts.updatedAt ?? (mergedAt ?? opts.createdAt + HOUR)
	const reviewer = opts.reviewer ?? (opts.author === 'alice' ? 'bob' : 'alice')
	return {
		repository: { nameWithOwner: repo, defaultBranchRef: { name: 'main' } },
		number: opts.number,
		title: `feat: change #${opts.number}`,
		url: `https://github.com/${repo}/pull/${opts.number}`,
		state: mergedAt ? 'MERGED' : 'OPEN',
		merged: !!mergedAt,
		isDraft: false,
		createdAt: new Date(opts.createdAt).toISOString(),
		updatedAt: new Date(updatedAt).toISOString(),
		mergedAt: mergedAt ? new Date(mergedAt).toISOString() : null,
		closedAt: null,
		baseRefName: 'main',
		headRefName: `feat/pr-${opts.number}`,
		author: { login: opts.author, __typename: 'User', name: opts.author },
		additions: 40,
		deletions: 10,
		changedFiles: 2,
		reviewRequests: { totalCount: 0 },
		reviews: {
			nodes: [
				{
					author: { login: reviewer, __typename: 'User', name: reviewer },
					state: 'APPROVED',
					submittedAt: new Date(opts.createdAt + 2 * HOUR).toISOString(),
					body: '',
					comments: { totalCount: 0 }
				}
			]
		},
		reviewThreads: { nodes: [] },
		timelineItems: { nodes: [] }
	}
}

describe('Dashboard full lookback and incremental sync regressions', () => {
	test('a result-capped history stays partial and uses deltas after a failed refresh until the daily backfill', async () => {
		const previousUrl = process.env.FACTORY_GH_API_URL
		const previousToken = process.env.GH_TOKEN
		const count = 4100
		const server = startFakeGitHubSearchServer(Array.from({ length: count }, (_, i) =>
			makeGhPrNode({ number: i + 1, author: 'alice', createdAt: NOW - 89 * DAY + Math.floor(i * 88 * DAY / count) })
		))
		try {
			process.env.FACTORY_GH_API_URL = server.url
			process.env.GH_TOKEN = 'fake-dashboard-token'
			const options = { scope: { kind: 'repo', repo: 'acme/app' } as const, workspaces: [WS_ACME], knownTeamKeys: [], viewerLogin: 'dev-user', teamMode: true }
			const sample = await fetchGitHubDashboardSnapshot({ ...options, now: () => NOW })
			expect(sample.ok).toBe(true)
			expect(sample.authoredTruncated).toBe(true)
			expect(sample.authoredPrs.length).toBeLessThan(count)
			expect(sample.exactCounts?.['90']?.created).toBe(count)
			const fullSearches = server.queries.length
			server.queries.length = 0
			server.prs.push(makeGhPrNode({ number: 9100, author: 'alice', createdAt: NOW + HOUR, mergedAt: null }))
			const afterFailure = { ...sample, ok: false, error: 'API rate limit exceeded' }
			const warm = await fetchGitHubDashboardSnapshot({ ...options, previous: afterFailure, now: () => NOW + 2 * HOUR })
			expect(warm.ok).toBe(true)
			expect(warm.authoredTruncated).toBe(true)
			expect(warm.reviewsTruncated).toBe(true)
			expect(warm.authoredPrs.some((p) => p.number === 9100)).toBe(true)
			expect(warm.exactCounts?.['90']?.created).toBe(count + 1)
			expect(fullSearches).toBeGreaterThan(80)
			expect(server.queries).toHaveLength(1)
			expect(server.queries[0]!.q).toContain('updated:>=')
			server.prs.splice(0, count)
			const next = await fetchGitHubDashboardSnapshot({ ...options, previous: warm, now: () => NOW + DAY })
			expect(next.authoredTruncated).toBe(false)
			expect(next.authoredPrs).toHaveLength(1)
		} finally {
			server.stop()
			if (previousUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = previousUrl
			if (previousToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = previousToken
		}
	})

	test('team mode fetches all PRs across 90 days past GitHub 1,000-result cap and uses incremental delta sync on warm refresh', async () => {
		const totalPrs = 1250
		const nodes: Record<string, any>[] = []
		// Spread 1,250 PRs evenly across the full 90 days (from NOW - 89d to NOW - 1h).
		for (let i = 0; i < totalPrs; i++) {
			const createdAt = NOW - 89 * DAY + Math.floor((i * 89 * DAY) / totalPrs)
			nodes.push(makeGhPrNode({ number: i + 1, author: i % 2 === 0 ? 'alice' : 'bob', createdAt }))
		}
		// Add a PR created before the 90d cutoff that merged inside the window.
		nodes.push(
			makeGhPrNode({
				number: 9001,
				author: 'alice',
				createdAt: NOW - 105 * DAY,
				mergedAt: NOW - 88 * DAY
			})
		)

		const ghServer = startFakeGitHubSearchServer(nodes)
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH
		try {
			const snap1 = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repo', repo: 'acme/app' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})

			expect(snap1.ok).toBe(true)
			expect(snap1.authoredTruncated).toBe(false)
			expect(snap1.reviewsTruncated).toBe(false)
			expect(snap1.authoredPrs.length).toBe(totalPrs + 1)

			// Verify 30d and 90d charts have no empty middle hole!
			const stats30 = computeDashboardStats({
				scope: { kind: 'repo', repo: 'acme/app' },
				days: 30,
				devFilter: { mode: 'all', selected: [] },
				workspaces: [WS_ACME],
				snapshot: {
					schemaVersion: DASHBOARD_SNAPSHOT_VERSION,
					scopeKey: 'acme/app',
					fetchedAt: NOW,
					lookbackDays: 90,
					github: snap1,
					linear: { ok: true, connected: false, fetchedAt: NOW, error: null, teams: [], issues: [], truncated: false },
					t3: { ok: true, fetchedAt: NOW, error: null, threads: [], truncated: false }
				},
				factoryIssues: [],
				factoryReviewedPrUrls: new Set(),
				warm: true,
				refreshing: false,
				now: NOW
			})
			// Every day in the 30d window (except possibly partial edge day) must have PRs, with no 10-day zero gap.
			const zeroDays30 = stats30.velocity.points.filter((pt) => pt.prsCreated === 0)
			expect(zeroDays30.length).toBeLessThanOrEqual(1)
			expect(stats30.kpis.prsMerged.delta).not.toBeNull()

			// Warm refresh 30 minutes later: add 1 brand-new PR and update 1 existing PR.
			const t2 = NOW + 30 * 60 * 1000
			ghServer.queries.length = 0
			ghServer.prs.push(makeGhPrNode({ number: 9500, author: 'carol', createdAt: t2 - 5 * 60 * 1000, mergedAt: null, updatedAt: t2 - 2 * 60 * 1000 }))
			const edited = ghServer.prs.find((p) => p.number === 100)!
			edited.title = 'feat: updated title'
			edited.updatedAt = new Date(t2 - 60 * 1000).toISOString()

			const snap2 = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repo', repo: 'acme/app' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				previous: snap1,
				now: () => t2
			})

			expect(snap2.ok).toBe(true)
			expect(snap2.authoredTruncated).toBe(false)
			// Incremental delta sync should issue at most 2 search calls instead of re-fetching 1,250 PRs!
			expect(ghServer.queries.length).toBeLessThanOrEqual(2)
			expect(snap2.authoredPrs.some((p) => p.number === 9500)).toBe(true)
			expect(snap2.authoredPrs.find((p) => p.number === 100)?.title).toBe('feat: updated title')
			expect(snap2.authoredPrs.length).toBe(totalPrs + 2)
		} finally {
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})

	test('personal mode fetches >1,000 authored PRs and >250 reviews across 90 days and delta-syncs on warm refresh', async () => {
		const nodes: Record<string, any>[] = []
		for (let i = 0; i < 1100; i++) {
			const createdAt = NOW - 88 * DAY + Math.floor((i * 88 * DAY) / 1100)
			nodes.push(makeGhPrNode({ number: i + 1, author: 'dev-user', reviewer: 'alice', createdAt }))
		}
		for (let i = 0; i < 280; i++) {
			const createdAt = NOW - 85 * DAY + Math.floor((i * 85 * DAY) / 280)
			nodes.push(makeGhPrNode({ number: 5000 + i, author: 'alice', reviewer: 'dev-user', createdAt }))
		}

		const ghServer = startFakeGitHubSearchServer(nodes)
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH
		try {
			const snap1 = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'all' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: false,
				lookbackDays: 90,
				now: () => NOW
			})

			expect(snap1.ok).toBe(true)
			expect(snap1.authoredTruncated).toBe(false)
			expect(snap1.reviewsTruncated).toBe(false)
			expect(snap1.authoredPrs.length).toBe(1100)
			expect(snap1.reviewsGiven.length).toBe(280)

			// Warm delta refresh
			const t2 = NOW + 20 * 60 * 1000
			ghServer.queries.length = 0
			ghServer.prs.push(makeGhPrNode({ number: 9901, author: 'dev-user', reviewer: 'alice', createdAt: t2 - 60_000 }))
			const snap2 = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'all' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: false,
				lookbackDays: 90,
				previous: snap1,
				now: () => t2
			})

			expect(snap2.ok).toBe(true)
			expect(snap2.authoredTruncated).toBe(false)
			expect(snap2.reviewsTruncated).toBe(false)
			expect(ghServer.queries.length).toBeLessThanOrEqual(3)
			expect(snap2.authoredPrs.length).toBe(1101)
			expect(snap2.reviewsGiven.length).toBe(280)
		} finally {
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})

	test('Linear dashboard fetches >300 team issues across 90 days, skips untouched ancient backlog, and delta-syncs on warm refresh', async () => {
		const linearIssues = []
		// 320 issues updated across the last 88 days.
		for (let i = 0; i < 320; i++) {
			const ts = NOW - 88 * DAY + Math.floor((i * 88 * DAY) / 320)
			linearIssues.push({
				id: `lin-${i + 1}`,
				identifier: `ADMIN-${i + 1}`,
				teamKey: 'ADMIN',
				title: `Task ${i + 1}`,
				url: `https://linear.app/acme/issue/ADMIN-${i + 1}`,
				stateName: 'Done',
				stateType: 'completed' as const,
				assigneeId: 'u-alice',
				assigneeName: 'Alice',
				createdAt: new Date(ts - 2 * DAY).toISOString(),
				updatedAt: new Date(ts).toISOString(),
				completedAt: new Date(ts).toISOString()
			})
		}
		// 400 untouched ancient backlog issues from 2 years ago (should NOT eat pagination budget in team mode).
		for (let i = 0; i < 400; i++) {
			const oldTs = NOW - 600 * DAY
			linearIssues.push({
				id: `lin-old-${i + 1}`,
				identifier: `ADMIN-${5000 + i}`,
				teamKey: 'ADMIN',
				title: `Ancient backlog ${i + 1}`,
				url: `https://linear.app/acme/issue/ADMIN-${5000 + i}`,
				stateName: 'Backlog',
				stateType: 'backlog' as const,
				createdAt: new Date(oldTs).toISOString(),
				updatedAt: new Date(oldTs).toISOString()
			})
		}

		const linearServer = fakeLinearServer({ issues: linearIssues })
		const prevLinUrl = process.env.FACTORY_LINEAR_URL
		process.env.FACTORY_LINEAR_URL = linearServer.url
		try {
			const snap1 = await fetchLinearDashboardSnapshot({
				apiKey: 'lin_api_test',
				teamKeys: ['ADMIN'],
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})

			expect(snap1.ok).toBe(true)
			expect(snap1.truncated).toBe(false)
			expect(snap1.issues.length).toBe(320)

			// Warm delta refresh 20 minutes later with 1 new issue.
			const t2 = NOW + 20 * 60 * 1000
			const callsBefore = linearServer.calls.length
			linearServer.issues.push({
				id: 'lin-new',
				identifier: 'ADMIN-9999',
				teamKey: 'ADMIN',
				title: 'Brand new ticket',
				url: 'https://linear.app/acme/issue/ADMIN-9999',
				stateName: 'In Progress',
				stateType: 'started',
				assigneeId: 'u-alice',
				assigneeName: 'Alice',
				createdAt: new Date(t2 - 60_000).toISOString(),
				updatedAt: new Date(t2 - 60_000).toISOString()
			})

			const snap2 = await fetchLinearDashboardSnapshot({
				apiKey: 'lin_api_test',
				teamKeys: ['ADMIN'],
				teamMode: true,
				lookbackDays: 90,
				previous: snap1,
				now: () => t2
			})

			expect(snap2.ok).toBe(true)
			expect(snap2.truncated).toBe(false)
			expect(snap2.issues.length).toBe(321)
			// Only 1 issue query page should run on warm delta sync!
			expect(linearServer.calls.length - callsBefore).toBeLessThanOrEqual(1)
		} finally {
			linearServer.stop()
			if (prevLinUrl === undefined) delete process.env.FACTORY_LINEAR_URL
			else process.env.FACTORY_LINEAR_URL = prevLinUrl
		}
	})

	test('T3 dashboard paginates past 5 pages within 90 days without truncating', async () => {
		const pageSize = 20
		const totalThreads = 140 // 7 pages (> old cap of 5 pages)
		const threads = Array.from({ length: totalThreads }, (_, i) => ({
			id: `th-${i + 1}`,
			projectId: 'proj-1',
			title: `Thread ${i + 1}`,
			createdBy: 'user',
			settled: true,
			createdAt: new Date(NOW - 80 * DAY + Math.floor((i * 80 * DAY) / totalThreads)).toISOString(),
			updatedAt: new Date(NOW - 80 * DAY + Math.floor((i * 80 * DAY) / totalThreads)).toISOString(),
			pullRequests: []
		})).reverse()

		const callTool = async (name: string, args: Record<string, unknown> = {}) => {
			if (name === 't3_environment_links') return { ok: true as const, data: { environmentId: 'env-local', environments: [] } }
			if (name === 't3_project_list') return { ok: true as const, data: { projects: [{ id: 'proj-1', repository: 'acme/app' }] } }
			if (name === 't3_thread_list') {
				const cursor = typeof args.cursor === 'number' ? args.cursor : 0
				const slice = threads.slice(cursor, cursor + pageSize)
				const next = cursor + slice.length < threads.length ? cursor + slice.length : null
				return { ok: true as const, data: { threads: slice, nextCursor: next } }
			}
			return { ok: true as const, data: {} }
		}

		const snap = await fetchT3DashboardSnapshot({
			callTool,
			scope: { kind: 'all' },
			workspaces: [WS_ACME],
			includeLinkedMachines: false,
			lookbackDays: 90,
			now: () => NOW
		})

		expect(snap.ok).toBe(true)
		expect(snap.truncated).toBe(false)
		expect(snap.threads.length).toBe(totalThreads)
	})

	test('computeDashboardStats suppresses previous-period deltas for lead time and completed issues when snapshots are truncated', () => {
		const snap = makeSnapshot({
			prs: [
				// Current 30d PR: 1d lead time
				makePr({ number: 1, title: 'feat: recent', state: 'merged', createdAt: NOW - 5 * DAY, mergedAt: NOW - 4 * DAY }),
				// Previous 30d PR from mergedPriorQ: 85d lead time (would cause bogus -84d delta if unguarded!)
				makePr({ number: 2, title: 'feat: ancient', state: 'merged', createdAt: NOW - 125 * DAY, mergedAt: NOW - 40 * DAY })
			],
			linear: [
				makeLinear({ identifier: 'ADMIN-1', title: 'Done now', stateName: 'Done', stateType: 'completed', updatedAt: NOW - 3 * DAY, completedAt: NOW - 3 * DAY }),
				makeLinear({ identifier: 'ADMIN-2', title: 'Done prev', stateName: 'Done', stateType: 'completed', updatedAt: NOW - 40 * DAY, completedAt: NOW - 40 * DAY })
			],
			authoredTruncated: true
		})
		snap.linear.truncated = true

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 30,
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})

		expect(stats.kpis.prLeadTime.prevMedianMs).toBeNull()
		expect(stats.kpis.prsMerged.delta).toBeNull()
		expect(stats.kpis.issuesCompleted.delta).toBeNull()
		expect(stats.kpis.ideasCreated.delta).toBeNull()
	})

	test('windowed GitHub search recursively bisects skewed bursts and stops gracefully at low rate limit', async () => {
		// 1,100 PRs packed into a single 3-day burst inside a 90-day window (first uniform split still > 950 in one slice!).
		const burstNodes: Record<string, any>[] = []
		for (let i = 0; i < 1100; i++) {
			const createdAt = NOW - 4 * DAY + Math.floor((i * 3 * DAY) / 1100)
			burstNodes.push(makeGhPrNode({ number: i + 1, author: 'alice', createdAt }))
		}
		// Plus 5 PRs near day -85 so the full 90d window spans both ends.
		for (let i = 0; i < 5; i++) {
			burstNodes.push(makeGhPrNode({ number: 2000 + i, author: 'bob', createdAt: NOW - (85 - i) * DAY }))
		}

		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH

		const burstServer = startFakeGitHubSearchServer(burstNodes, 4500)
		const lowRateServer = startFakeGitHubSearchServer(burstNodes, 100)
		try {
			process.env.FACTORY_GH_API_URL = burstServer.url
			const fullSnap = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repo', repo: 'acme/app' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})
			expect(fullSnap.ok).toBe(true)
			expect(fullSnap.authoredTruncated).toBe(false)
			expect(fullSnap.authoredPrs.length).toBe(1105)

			process.env.FACTORY_GH_API_URL = lowRateServer.url
			const cappedSnap = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repo', repo: 'acme/app' },
				workspaces: [WS_ACME],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})
			expect(cappedSnap.ok).toBe(true)
			expect(cappedSnap.authoredTruncated).toBe(true)
			expect(cappedSnap.fullSyncedAt).toBeNull()
			// Must stop right after the initial pages without burning through 20+ pages.
			expect(lowRateServer.queries.length).toBeLessThanOrEqual(5)
		} finally {
			burstServer.stop()
			lowRateServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})

	test('open PR two-pass collection keeps stale PRs for review-only devs and regardless of authoredPrs order, and standing reviews survive COMMENTED replies', () => {
		const snapshot: DashboardSnapshot = {
			schemaVersion: DASHBOARD_SNAPSHOT_VERSION,
			scopeKey: 'acme/app',
			fetchedAt: NOW,
			lookbackDays: 90,
			github: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				login: 'dev-user',
				teamMode: true,
				authoredPrs: [
					// Stale open PR #10 appears BEFORE active open PR #9 in authoredPrs.
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 10,
						url: 'https://github.com/acme/app/pull/10',
						title: 'Stale draft',
						author: 'alice',
						state: 'open',
						isDraft: true,
						baseRef: 'main',
						headRef: 'feat/stale',
						createdAt: NOW - 10 * DAY,
						updatedAt: NOW - 10 * DAY,
						mergedAt: null,
						closedAt: null,
						additions: 50,
						deletions: 10,
						changedFiles: 2,
						readyForReviewAt: null,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: null,
						hasActiveReviewRequest: false,
						humanReviewCount: 0,
						linearIds: []
					},
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 9,
						url: 'https://github.com/acme/app/pull/9',
						title: 'Active draft with multi-day commits',
						author: 'alice',
						state: 'open',
						isDraft: true,
						baseRef: 'main',
						headRef: 'feat/active',
						createdAt: NOW - 20 * DAY,
						updatedAt: NOW - 1 * DAY,
						mergedAt: null,
						closedAt: null,
						additions: 120,
						deletions: 20,
						changedFiles: 4,
						commitCount: 6,
						lastCommitAt: NOW - 1 * DAY,
						commitDates: [NOW - 5 * DAY, NOW - 4 * DAY, NOW - 3 * DAY, NOW - 2 * DAY, NOW - 1 * DAY],
						readyForReviewAt: null,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: null,
						hasActiveReviewRequest: false,
						humanReviewCount: 0,
						linearIds: []
					},
					// Review-only dev bob has an old stale draft PR #20.
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 20,
						url: 'https://github.com/acme/app/pull/20',
						title: 'Bob stale draft',
						author: 'bob',
						state: 'open',
						isDraft: true,
						baseRef: 'main',
						headRef: 'feat/bob-stale',
						createdAt: NOW - 12 * DAY,
						updatedAt: NOW - 10 * DAY,
						mergedAt: null,
						closedAt: null,
						additions: 30,
						deletions: 5,
						changedFiles: 1,
						readyForReviewAt: null,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: null,
						hasActiveReviewRequest: false,
						humanReviewCount: 0,
						linearIds: []
					},
					// PR #30: CHANGES_REQUESTED followed by COMMENTED thread reply -> must remain changes-requested.
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 30,
						url: 'https://github.com/acme/app/pull/30',
						title: 'Changes requested then commented',
						author: 'carol',
						state: 'open',
						isDraft: false,
						baseRef: 'main',
						headRef: 'feat/cr',
						createdAt: NOW - 2 * DAY,
						updatedAt: NOW - 1 * HOUR,
						mergedAt: null,
						closedAt: null,
						additions: 60,
						deletions: 10,
						changedFiles: 2,
						readyForReviewAt: NOW - 2 * DAY,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: NOW - 4 * HOUR,
						hasActiveReviewRequest: false,
						humanReviewCount: 2,
						humanReviews: [
							{ at: NOW - 4 * HOUR, author: 'bob', state: 'CHANGES_REQUESTED' },
							{ at: NOW - 1 * HOUR, author: 'bob', state: 'COMMENTED' }
						],
						linearIds: []
					},
					// PR #31: APPROVED followed by COMMENTED reply -> must remain approved.
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 31,
						url: 'https://github.com/acme/app/pull/31',
						title: 'Approved then commented',
						author: 'carol',
						state: 'open',
						isDraft: false,
						baseRef: 'main',
						headRef: 'feat/app',
						createdAt: NOW - 2 * DAY,
						updatedAt: NOW - 1 * HOUR,
						mergedAt: null,
						closedAt: null,
						additions: 40,
						deletions: 5,
						changedFiles: 1,
						readyForReviewAt: NOW - 2 * DAY,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: NOW - 4 * HOUR,
						hasActiveReviewRequest: false,
						humanReviewCount: 2,
						humanReviews: [
							{ at: NOW - 4 * HOUR, author: 'bob', state: 'APPROVED' },
							{ at: NOW - 1 * HOUR, author: 'bob', state: 'COMMENTED' }
						],
						linearIds: []
					},
					// PR #32: APPROVED then DISMISSED -> reverts to needs-review.
					{
						repo: 'acme/app',
						defaultBranch: 'main',
						number: 32,
						url: 'https://github.com/acme/app/pull/32',
						title: 'Approved then dismissed',
						author: 'carol',
						state: 'open',
						isDraft: false,
						baseRef: 'main',
						headRef: 'feat/dismissed',
						createdAt: NOW - 2 * DAY,
						updatedAt: NOW - 1 * HOUR,
						mergedAt: null,
						closedAt: null,
						additions: 20,
						deletions: 2,
						changedFiles: 1,
						readyForReviewAt: NOW - 2 * DAY,
						firstReviewRequestedAt: null,
						firstHumanReviewAt: NOW - 4 * HOUR,
						hasActiveReviewRequest: false,
						humanReviewCount: 2,
						humanReviews: [
							{ at: NOW - 4 * HOUR, author: 'bob', state: 'APPROVED' },
							{ at: NOW - 1 * HOUR, author: 'bob', state: 'DISMISSED' }
						],
						linearIds: []
					}
				],
				authoredTruncated: false,
				reviewsGiven: [
					{
						repo: 'acme/app',
						number: 30,
						url: 'https://github.com/acme/app/pull/30',
						title: 'Changes requested then commented',
						author: 'carol',
						reviewer: 'bob',
						prState: 'open',
						prCreatedAt: NOW - 2 * DAY,
						prReadyAt: NOW - 2 * DAY,
						myReviews: [{ at: NOW - 4 * HOUR, state: 'CHANGES_REQUESTED' }],
						threads: []
					}
				],
				reviewsTruncated: false
			},
			linear: { ok: true, connected: false, fetchedAt: NOW, error: null, teams: [], issues: [], truncated: false },
			t3: { ok: true, fetchedAt: NOW, error: null, threads: [], truncated: false }
		}

		const stats = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/app' },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [WS_ACME],
			snapshot,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const byLogin = new Map(stats.developerBreakdown.map((d) => [d.login, d]))
		const alice = byLogin.get('alice')!
		expect(alice.openPrs.map((p) => p.number).sort((a, b) => a - b)).toEqual([9, 10])
		expect(alice.staleOpenPrs).toBe(1)
		expect(alice.activeDays).toBe(5)

		const bob = byLogin.get('bob')!
		expect(bob.reviewsDone).toBe(1)
		expect(bob.openPrs.map((p) => p.number)).toEqual([20])
		expect(bob.staleOpenPrs).toBe(1)

		const carol = byLogin.get('carol')!
		const statusByNum = new Map(carol.openPrs.map((p) => [p.number, p.status]))
		expect(statusByNum.get(30)).toBe('changes-requested')
		expect(statusByNum.get(31)).toBe('approved')
		expect(statusByNum.get(32)).toBe('needs-review')
		expect(carol.openChangesRequestedPrs).toBe(1)
		expect(carol.openApprovedPrs).toBe(1)
	})

	test('computeDeveloperScore scores zero-activity devs at 0, penalizes stale-only open PRs below neutral, and reconciles x.5 rounding', () => {
		const idle = computeDeveloperScore({
			days: 14,
			prsMerged: 0,
			mergedLines: 0,
			closedUnmergedPrs: 0,
			activeDays: 0,
			activeWindowDays: 10,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 0,
			medianReviewResponseMs: null,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 0,
			firstPassApprovedPct: null,
			avgCommentsPerPr: null,
			blockingCommentsPerPr: null,
			medianPrLines: null,
			leadTimeSamples: 0,
			medianLeadTimeMs: null,
			medianReviewTimeMs: null,
			medianDraftTimeMs: null
		})
		expect(idle.total).toBe(0)
		expect(idle.provisional).toBe(true)
		expect(idle.pillars.every((p) => p.score === 0 && p.points === 0)).toBe(true)

		const staleOnly = computeDeveloperScore({
			days: 14,
			prsMerged: 0,
			mergedLines: 0,
			closedUnmergedPrs: 0,
			activeDays: 0,
			activeWindowDays: 10,
			activeOpenPrs: 0,
			openDraftPrs: 1,
			openReviewPrs: 0,
			openLines: 200,
			staleOpenPrs: 1,
			reviewsDone: 0,
			medianReviewResponseMs: null,
			reviewCommentsActedOnPct: null,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 0,
			firstPassApprovedPct: null,
			avgCommentsPerPr: null,
			blockingCommentsPerPr: null,
			medianPrLines: null,
			leadTimeSamples: 0,
			medianLeadTimeMs: null,
			medianReviewTimeMs: null,
			medianDraftTimeMs: null
		})
		const speedPillar = staleOnly.pillars.find((p) => p.key === 'speed')!
		expect(speedPillar.score).toBeLessThan(55)

		// Verify sum of rounded pillar points matches score.total with standard half-up rounding on x.5 sums.
		const weekend = computeDeveloperScore({
			days: 7,
			prsMerged: 3,
			mergedLines: 500,
			closedUnmergedPrs: 0,
			activeDays: 7,
			activeWindowDays: 5,
			activeOpenPrs: 1,
			openDraftPrs: 1,
			openReviewPrs: 0,
			openLines: 100,
			staleOpenPrs: 0,
			reviewsDone: 4,
			medianReviewResponseMs: 6 * HOUR,
			reviewCommentsActedOnPct: 80,
			reviewCommentsSettled: 5,
			reviewCommentsTotal: 5,
			reviewedPrs: 3,
			firstPassApprovedPct: 75,
			avgCommentsPerPr: 1.5,
			blockingCommentsPerPr: 0,
			medianPrLines: 200,
			leadTimeSamples: 3,
			medianLeadTimeMs: 14 * HOUR,
			medianReviewTimeMs: 5 * HOUR,
			medianDraftTimeMs: 2 * HOUR
		})
		const exactSum = Number(weekend.pillars.reduce((s, p) => s + p.points, 0).toFixed(1))
		expect(weekend.total).toBe(Math.round(exactSum))
		expect(weekend.pillars[0]!.detail).toContain('7d active')
		expect(weekend.pillars[0]!.detail).not.toContain('7/5d active')
	})

	test('GraphQL snapshot parses commits and recentReviews, captures older open PRs in personal mode, and forces full backfill on v5->v6 upgrade', async () => {
		const olderOpen = {
			...makeGhPrNode({
				repo: 'acme/app',
				number: 700,
				author: 'dev-user',
				createdAt: NOW - 110 * DAY,
				mergedAt: null,
				updatedAt: NOW - 2 * DAY
			}),
			isDraft: true,
			commits: {
				totalCount: 12,
				nodes: [
					{ commit: { committedDate: new Date(NOW - 5 * DAY).toISOString() } },
					{ commit: { committedDate: new Date(NOW - 5 * DAY + 3600_000).toISOString() } },
					{ commit: { committedDate: new Date(NOW - 2 * DAY).toISOString() } }
				]
			},
			recentReviews: {
				nodes: [
					{
						author: { login: 'carol', __typename: 'User', name: 'Carol' },
						state: 'APPROVED',
						submittedAt: new Date(NOW - 1 * DAY).toISOString()
					}
				]
			}
		}
		const recentPr = {
			...makeGhPrNode({
				repo: 'acme/api',
				number: 701,
				author: 'alice',
				createdAt: NOW - 3 * DAY,
				mergedAt: NOW - 1 * DAY
			}),
			commits: {
				totalCount: 4,
				nodes: [{ commit: { committedDate: new Date(NOW - 2 * DAY).toISOString() } }]
			}
		}

		const ghServer = startFakeGitHubSearchServer([olderOpen, recentPr])
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH
		try {
			// Personal mode full sync captures older open PR (>90d old) and parses commits + deduplicated daily commitDates.
			const personalSnap = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repos', repos: ['acme/app', 'acme/api'] },
				workspaces: [],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: false,
				lookbackDays: 90,
				now: () => NOW
			})
			expect(personalSnap.ok).toBe(true)
			const parsedOpen = personalSnap.authoredPrs.find((p) => p.number === 700)!
			expect(parsedOpen).toBeTruthy()
			expect(parsedOpen.commitCount).toBe(12)
			expect(parsedOpen.lastCommitAt).toBe(NOW - 2 * DAY)
			expect(parsedOpen.commitDates).toHaveLength(2)
			expect(parsedOpen.humanReviews?.some((r) => r.author === 'carol' && r.state === 'APPROVED')).toBe(true)

			// Team mode preserves recentReviews past reviews(first: 30).
			const teamSnap = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repos', repos: ['acme/app', 'acme/api'] },
				workspaces: [],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})
			expect(teamSnap.ok).toBe(true)
			expect(teamSnap.reviewsGiven.some((r) => r.number === 700 && r.reviewer === 'carol')).toBe(true)

			// v5 -> v6 upgrade via fetchDashboardSnapshot forces a full backfill instead of delta sync even when fullSyncedAt is fresh.
			const staleV5: DashboardSnapshot = {
				schemaVersion: DASHBOARD_SNAPSHOT_VERSION - 1,
				scopeKey: 'acme/api,acme/app',
				fetchedAt: NOW - 10 * 60_000,
				lookbackDays: 90,
				github: {
					...teamSnap,
					fetchedAt: NOW - 10 * 60_000,
					fullSyncedAt: NOW - 10 * 60_000,
					authoredPrs: [] // Simulate v5 snapshot missing commitCount/older open PRs
				},
				linear: { ok: true, connected: false, fetchedAt: NOW - 10 * 60_000, error: null, teams: [], issues: [], truncated: false },
				t3: { ok: true, fetchedAt: NOW - 10 * 60_000, error: null, threads: [], truncated: false }
			}
			const upgraded = await fetchDashboardSnapshot({
				scope: { kind: 'repos', repos: ['acme/app', 'acme/api'] },
				workspaces: [],
				knownTeamKeys: ['ADMIN'],
				viewerLogin: 'dev-user',
				teamMode: true,
				linearApiKey: null,
				callT3Tool: async () => ({ ok: false, error: 'unused' }),
				includeLinkedMachines: false,
				previous: staleV5,
				now: () => NOW
			})
			expect(upgraded.schemaVersion).toBe(DASHBOARD_SNAPSHOT_VERSION)
			expect(upgraded.github.authoredPrs.find((p) => p.number === 700)?.commitCount).toBe(12)
			expect(upgraded.github.authoredPrs.find((p) => p.number === 701)?.commitCount).toBe(4)

			// Multi-repo scope infers Linear teams across matched workspaces.
			const wsApi: Workspace = { ...WS_ACME, id: 'ws_api22222', name: 'API', repos: ['acme/api'], linearTeams: ['API'] }
			const inferred = inferScopeLinearTeams({
				scope: { kind: 'repos', repos: ['acme/app', 'acme/api'] },
				workspaces: [WS_ACME, wsApi],
				scopedPrs: [],
				allTeamKeys: ['ADMIN', 'API']
			})
			expect([...(inferred ?? [])].sort()).toEqual(['ADMIN', 'API'])
		} finally {
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})

	test('adaptive search page size recovers from GitHub empty HTTP 200 GraphQL timeout drops', async () => {
		const nodes = Array.from({ length: 30 }, (_, i) =>
			makeGhPrNode({
				repo: i % 2 === 0 ? 'acme/app' : 'acme/api',
				number: 800 + i,
				author: i % 2 === 0 ? 'alice' : 'bob',
				createdAt: NOW - (i + 1) * DAY
			})
		)
		const ghServer = startFakeGitHubSearchServer(nodes, 4500, { emptyBodyAboveFirst: 20 })
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		const prevRetry = process.env.FACTORY_GH_RETRY_MS
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		process.env.FACTORY_GH_RETRY_MS = '1'
		delete process.env.FACTORY_GH
		try {
			const snap = await fetchGitHubDashboardSnapshot({
				scope: { kind: 'repos', repos: ['acme/app', 'acme/api'] },
				workspaces: [],
				knownTeamKeys: [],
				viewerLogin: 'dev-user',
				teamMode: true,
				lookbackDays: 90,
				now: () => NOW
			})
			expect(snap.ok).toBe(true)
			expect(snap.error).toBeNull()
			expect(snap.authoredPrs.length).toBe(30)
			// Proves ghSearchPageAdaptive stepped down from 50 -> 25 -> 12 without wasting retries on heavy pages.
			const createdFirsts = ghServer.queries.filter((q) => q.q.includes('created:>=')).map((q) => q.first)
			expect(createdFirsts.slice(0, 3)).toEqual([50, 25, 12])
		} finally {
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
			if (prevRetry === undefined) delete process.env.FACTORY_GH_RETRY_MS
			else process.env.FACTORY_GH_RETRY_MS = prevRetry
		}
	})

	test('multi-repo and saved-list Dashboard stats immediately reuse a warm superset snapshot without a cold backfill', async () => {
		const now = Date.now()
		const ghServer = startFakeGitHubSearchServer([
			makeGhPrNode({ repo: 'acme/app', number: 11, author: 'alice', createdAt: now - 2 * DAY }),
			makeGhPrNode({ repo: 'acme/api', number: 12, author: 'bob', createdAt: now - 3 * DAY }),
			makeGhPrNode({ repo: 'acme/other', number: 13, author: 'carol', createdAt: now - 2 * DAY })
		])
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH
		const h: Harness = setup({ t3Events: false, selfUpdate: false })
		try {
			// Seed all 3 repos into a workspace so "All repos" tracks all three.
			await h.call('POST', '/api/workspaces', { name: 'All Three', repos: ['acme/app', 'acme/api', 'acme/other'] })
			const refAll = await h.call('POST', '/api/dashboard/refresh', { scope: '', devs: 'all', force: true })
			expect(refAll.status).toBe(200)
			const queriesAfterAll = ghServer.queries.length
			expect(queriesAfterAll).toBeGreaterThan(0)

			// Request multi-repo subset acme/app,acme/api: served warm from the superset snapshot with 0 new GitHub calls.
			const sub = await h.call('GET', '/api/dashboard/stats?scope=acme/app,acme/api&days=14&devs=all')
			expect(sub.status).toBe(200)
			expect(sub.body.warm).toBe(true)
			expect(sub.body.prFunnel.created).toBe(2) // acme/other #13 excluded!
			expect(sub.body.developerBreakdown.map((d: any) => d.login).sort()).toEqual(['alice', 'bob'])
			expect(ghServer.queries.length).toBe(queriesAfterAll)

			// Request an uncovered repo: NOT served from superset (warm: false).
			const uncovered = await h.call('GET', '/api/dashboard/stats?scope=acme/app,acme/untracked&days=14&devs=all')
			expect(uncovered.status).toBe(200)
			expect(uncovered.body.warm).toBe(false)
		} finally {
			h.close()
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})
})

describe('Teams management, developer team badges, and multi-team dashboard comparison', () => {
	test('parseDashboardDevs and formatDashboardDevs resolve multiple teams and keep cache keys distinct', () => {
		const groups = [
			{ id: 'dg_11111111', name: 'Platform', logins: ['alice', 'bob'] },
			{ id: 'dg_22222222', name: 'Product', logins: ['carol', 'dave'] },
			{ id: 'dg_33333333', name: 'Solo', logins: ['hans'] }
		]

		const single = parseDashboardDevs('team:dg_11111111', 'hans', groups)
		expect(single).toEqual({ mode: 'selected', selected: ['alice', 'bob'], selectedTeams: ['dg_11111111'] })

		const multi = parseDashboardDevs('team:Platform,team:dg_22222222', 'hans', groups)
		expect(multi).toEqual({
			mode: 'selected',
			selected: ['alice', 'bob', 'carol', 'dave'],
			selectedTeams: ['dg_11111111', 'dg_22222222']
		})

		const mixed = parseDashboardDevs('team:Platform,eve', 'hans', groups)
		expect(mixed).toEqual({
			mode: 'selected',
			selected: ['alice', 'bob', 'eve'],
			selectedTeams: ['dg_11111111']
		})

		// Explicit single-member team matching viewer stays in team-selected mode
		const soloViewer = parseDashboardDevs('team:Solo', 'hans', groups)
		expect(soloViewer).toEqual({ mode: 'selected', selected: ['hans'], selectedTeams: ['dg_33333333'] })

		// Unknown team ID falls back cleanly to me
		expect(parseDashboardDevs('team:dg_deadbeef', 'hans', groups)).toEqual({ mode: 'me', selected: [] })

		// Cache key distinguishes multi-team selection from plain login list
		expect(formatDashboardDevs(multi)).not.toBe(formatDashboardDevs({ mode: 'selected', selected: ['alice', 'bob', 'carol', 'dave'] }))
		expect(formatDashboardDevs(multi)).toBe('teams:dg_11111111,dg_22222222|alice,bob,carol,dave')
	})

	test('computeDashboardStats tags developers with teams and computes teamBreakdown + teamVelocity for multi-team and Global views', () => {
		const teams = [
			{ id: 'dg_aaaaaaaa', name: 'Platform', logins: ['alice', 'bob'] },
			{ id: 'dg_bbbbbbbb', name: 'Product', logins: ['carol', 'dave'] },
			{ id: 'dg_cccccccc', name: 'Quiet', logins: ['zara'] },
			{ id: 'dg_dddddddd', name: 'Overlap', logins: ['bob', 'carol'] }
		]

		const snap = makeSnapshot({
			prs: [
				makePr({
					repo: 'acme/app',
					number: 1,
					title: 'PR 1',
					state: 'merged',
					author: 'alice',
					authorName: 'Alice',
					createdAt: NOW - 3 * DAY,
					readyForReviewAt: NOW - 3 * DAY,
					mergedAt: NOW - 3 * DAY + 4 * HOUR,
					additions: 200,
					deletions: 40,
					humanReviews: [{ author: 'bob', state: 'APPROVED', at: NOW - 3 * DAY + 2 * HOUR }]
				}),
				makePr({
					repo: 'acme/app',
					number: 2,
					title: 'PR 2',
					state: 'merged',
					author: 'bob',
					authorName: 'Bob',
					createdAt: NOW - 2 * DAY,
					readyForReviewAt: NOW - 2 * DAY,
					mergedAt: NOW - 2 * DAY + 8 * HOUR,
					additions: 120,
					deletions: 30,
					humanReviews: [{ author: 'alice', state: 'APPROVED', at: NOW - 2 * DAY + 3 * HOUR }]
				}),
				makePr({
					repo: 'acme/api',
					number: 3,
					title: 'PR 3',
					state: 'merged',
					author: 'carol',
					authorName: 'Carol',
					createdAt: NOW - 4 * DAY,
					readyForReviewAt: NOW - 4 * DAY,
					mergedAt: NOW - 4 * DAY + 12 * HOUR,
					additions: 400,
					deletions: 100,
					humanReviews: [{ author: 'dave', state: 'CHANGES_REQUESTED', at: NOW - 4 * DAY + 6 * HOUR }]
				})
			],
			reviews: [
				{
					repo: 'acme/app',
					number: 1,
					url: 'https://github.com/acme/app/pull/1',
					title: 'PR 1',
					author: 'alice',
					reviewer: 'bob',
					reviewerName: 'Bob',
					prState: 'merged',
					prCreatedAt: NOW - 3 * DAY,
					prReadyAt: NOW - 3 * DAY,
					prMergedAt: NOW - 3 * DAY + 4 * HOUR,
					myReviews: [{ at: NOW - 3 * DAY + 2 * HOUR, state: 'APPROVED' }],
					threads: []
				},
				{
					repo: 'acme/api',
					number: 3,
					url: 'https://github.com/acme/api/pull/3',
					title: 'PR 3',
					author: 'carol',
					reviewer: 'dave',
					reviewerName: 'Dave',
					prState: 'merged',
					prCreatedAt: NOW - 4 * DAY,
					prReadyAt: NOW - 4 * DAY,
					prMergedAt: NOW - 4 * DAY + 12 * HOUR,
					myReviews: [{ at: NOW - 4 * DAY + 6 * HOUR, state: 'CHANGES_REQUESTED' }],
					threads: []
				}
			]
		})
		snap.github.teamMode = true

		// 1. Explicitly selecting 2 teams (Platform + Quiet) compares BOTH even when Quiet has 0 activity
		const multiSel = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			now: NOW,
			devFilter: parseDashboardDevs('team:Platform,team:Quiet', 'alice', [teams[0]!, teams[2]!]),
			snapshot: snap,
			developerGroups: [teams[0]!, teams[1]!, teams[2]!],
			issues: [],
			runs: [],
			workspaces: [],
			intakeRepoTeams: new Map(),
			warm: true,
			refreshing: false
		})
		expect(multiSel.teamBreakdown.map((t) => t.name)).toEqual(['Platform', 'Quiet'])
		expect(multiSel.teamVelocity.map((t) => t.name)).toEqual(['Platform', 'Quiet'])
		const plat = multiSel.teamBreakdown[0]!
		expect(plat.memberCount).toBe(2)
		expect(plat.activeMembers).toBe(2)
		expect(plat.prsMerged).toBe(2)
		expect(plat.prsMergedPerMember).toBe(1)
		expect(plat.medianLeadTimeMs).toBe(6 * HOUR) // true pooled median of [4h, 8h]
		expect(plat.firstPassApprovedPct).toBe(100)
		expect(multiSel.teamBreakdown[1]!.prsMerged).toBe(0)
		expect(multiSel.teamBreakdown[1]!.activeMembers).toBe(0)
		expect(multiSel.teamVelocity[0]!.prsMerged.reduce((a, b) => a + b, 0)).toBe(2)

		// 2. Single team selection does not produce redundant multi-team comparison, but still tags developers with teams
		const singleSel = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			now: NOW,
			devFilter: parseDashboardDevs('team:Platform', 'alice', teams),
			snapshot: snap,
			developerGroups: teams,
			issues: [],
			runs: [],
			workspaces: [],
			intakeRepoTeams: new Map(),
			warm: true,
			refreshing: false
		})
		expect(singleSel.teamBreakdown).toEqual([])
		expect(singleSel.teamVelocity).toEqual([])
		const bobRow = singleSel.developerBreakdown.find((d) => d.login === 'bob')!
		expect(bobRow.teams.map((t) => t.name)).toEqual(['Platform', 'Overlap'])

		// 3. Global mode compares only teams with members in the scoped repos (excludes unrelated Quiet team!)
		const globalRes = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			now: NOW,
			devFilter: { mode: 'all', selected: [] },
			snapshot: snap,
			developerGroups: [teams[0]!, teams[1]!, teams[2]!],
			issues: [],
			runs: [],
			workspaces: [],
			intakeRepoTeams: new Map(),
			warm: true,
			refreshing: false
		})
		expect(globalRes.teamBreakdown.map((t) => t.name)).toEqual(['Platform', 'Product'])
		expect(globalRes.developers.find((d) => d.login === 'carol')?.teams.map((t) => t.name)).toEqual(['Product'])
	})

	test('/api/workspaces/:id/teams scopes multi-team dashboard stats by company/workspace without cross-company leaks', async () => {
		const now = Date.now()
		const ghServer = startFakeGitHubSearchServer([
			makeGhPrNode({ repo: 'acme/app', number: 21, author: 'alice', createdAt: now - 2 * DAY }),
			makeGhPrNode({ repo: 'acme/api', number: 22, author: 'carol', createdAt: now - 3 * DAY }),
			makeGhPrNode({ repo: 'beta/app', number: 23, author: 'sam', createdAt: now - 2 * DAY })
		])
		const prevApiUrl = process.env.FACTORY_GH_API_URL
		const prevToken = process.env.GH_TOKEN
		const prevGh = process.env.FACTORY_GH
		process.env.FACTORY_GH_API_URL = ghServer.url
		process.env.GH_TOKEN = 'test-token'
		delete process.env.FACTORY_GH
		const h: Harness = setup({ t3Events: false, selfUpdate: false })
		try {
			const wsAcme = await h.call('POST', '/api/workspaces', { name: 'Acme', repos: ['acme/app', 'acme/api'] })
			const wsBeta = await h.call('POST', '/api/workspaces', { name: 'Beta', repos: ['beta/app'] })
			await h.call('POST', '/api/dashboard/refresh', { scope: '', devs: 'all', force: true })

			const t1 = await h.call('POST', `/api/workspaces/${wsAcme.body.id}/teams`, { name: 'Platform', logins: ['@Alice', 'bob'] })
			expect(t1.status).toBe(201)
			const t2 = await h.call('POST', `/api/workspaces/${wsAcme.body.id}/teams`, { name: 'Product', logins: ['carol'] })
			expect(t2.status).toBe(201)
			const tBeta = await h.call('POST', `/api/workspaces/${wsBeta.body.id}/teams`, { name: 'Platform', logins: ['sam'] })
			expect(tBeta.status).toBe(201)

			const updated = await h.call('PUT', `/api/teams/${t2.body.id}`, { name: 'Product Core', logins: ['carol', 'dave'] })
			expect(updated.status).toBe(200)
			expect(updated.body.name).toBe('Product Core')
			expect(updated.body.logins).toEqual(['carol', 'dave'])

			h.restart()
			const listed = await h.call('GET', '/api/workspaces')
			expect(listed.status).toBe(200)
			expect(listed.body.contributors.map((c: any) => c.login)).toContain('alice')
			expect(listed.body.contributors.map((c: any) => c.login)).toContain('carol')

			// Scoping to Acme workspace returns ONLY Acme's teams (Beta's Platform never leaks!)
			const acmeStats = await h.call('GET', `/api/dashboard/stats?scope=ws:${wsAcme.body.id}&days=14&devs=team:${t1.body.id},team:${t2.body.id}`)
			expect(acmeStats.status).toBe(200)
			expect(acmeStats.body.developerGroups.map((g: any) => `${g.workspaceName}/${g.name}`)).toEqual(['Acme/Platform', 'Acme/Product Core'])
			expect(acmeStats.body.developerFilter.selectedTeams).toEqual([t1.body.id, t2.body.id])
			expect(acmeStats.body.teamBreakdown.map((t: any) => t.name).sort()).toEqual(['Platform', 'Product Core'])
			expect(acmeStats.body.developerBreakdown.find((d: any) => d.login === 'alice')?.teams[0]).toMatchObject({ name: 'Platform', workspaceName: 'Acme' })
			expect(acmeStats.body.developerBreakdown.find((d: any) => d.login === 'carol')?.teams[0]).toMatchObject({ name: 'Product Core', workspaceName: 'Acme' })

			// Scoping to a single repo inside Acme (acme/app) still attaches Acme's teams!
			const repoStats = await h.call('GET', '/api/dashboard/stats?scope=acme/app&days=14&devs=all')
			expect(repoStats.status).toBe(200)
			expect(repoStats.body.developerGroups.map((g: any) => g.workspaceName)).toEqual(['Acme', 'Acme'])
			expect(repoStats.body.developerBreakdown.find((d: any) => d.login === 'alice')?.teams[0]?.name).toBe('Platform')

			// Scoping to Beta sees ONLY Beta's Platform team
			const betaStats = await h.call('GET', `/api/dashboard/stats?scope=ws:${wsBeta.body.id}&days=14&devs=all`)
			expect(betaStats.status).toBe(200)
			expect(betaStats.body.developerGroups.map((g: any) => `${g.workspaceName}/${g.name}`)).toEqual(['Beta/Platform'])

			const del = await h.call('DELETE', `/api/teams/${t1.body.id}`)
			expect(del.status).toBe(200)
			const afterDel = await h.call('GET', '/api/teams')
			expect(afterDel.body.teams.map((t: any) => `${t.workspaceName}/${t.name}`)).toEqual(['Acme/Product Core', 'Beta/Platform'])
		} finally {
			h.close()
			ghServer.stop()
			if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
			else process.env.FACTORY_GH_API_URL = prevApiUrl
			if (prevToken === undefined) delete process.env.GH_TOKEN
			else process.env.GH_TOKEN = prevToken
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
		}
	})

	test('page.html renders multi-team picker, developer team badges on scorecard/pulse/popover, comparison graphs, and Settings Teams', () => {
		const page = loadPage()
		const fn = page.window
		page.run('drawDashboard = () => {}; renderSettingsView = () => {}')

		const groups = [
			{ id: 'dg_11111111', name: 'Platform', logins: ['alice', 'bob'] },
			{ id: 'dg_22222222', name: 'Product', logins: ['carol', 'dave'] },
			{ id: 'dg_33333333', name: 'Mobile', logins: ['eve'] }
		]
		const sample = {
			days: 14,
			developerFilter: { mode: 'selected', selected: ['alice', 'bob', 'carol', 'dave'], selectedTeams: ['dg_11111111', 'dg_22222222'], viewer: 'alice' },
			developerGroups: groups,
			developers: [
				{ login: 'alice', name: 'Alice', isMe: true, teams: [{ id: 'dg_11111111', name: 'Platform' }], prsCreated: 6, prsMerged: 6, mergedAdditions: 600, mergedDeletions: 120, mergedLines: 720, reviewsDone: 8 },
				{ login: 'carol', name: 'Carol', isMe: false, teams: [{ id: 'dg_22222222', name: 'Product' }], prsCreated: 4, prsMerged: 4, mergedAdditions: 500, mergedDeletions: 80, mergedLines: 580, reviewsDone: 5 },
				{ login: 'zoe', name: 'Zoe', isMe: false, teams: [], prsCreated: 1, prsMerged: 1, mergedAdditions: 50, mergedDeletions: 10, mergedLines: 60, reviewsDone: 1 }
			],
			developerBreakdown: [
				{
					login: 'alice',
					name: 'Alice',
					isMe: true,
					teams: [{ id: 'dg_11111111', name: 'Platform' }],
					prsCreated: 6,
					prsMerged: 6,
					mergedLines: 720,
					additions: 600,
					deletions: 120,
					reviewsDone: 8,
					issuesCompleted: 2,
					medianLeadTimeMs: 4 * HOUR,
					medianReviewTimeMs: 2 * HOUR,
					medianDraftTimeMs: 1 * HOUR,
					medianPrLines: 120,
					firstPassApprovedPct: 83,
					avgCommentsPerPr: 1.0,
					medianReviewResponseMs: 1 * HOUR,
					reviewCommentsTotal: 4,
					reviewCommentsActedOnPct: 100,
					reviewCommentsIgnored: 0,
					openDraftPrs: 0,
					openReviewPrs: 1,
					openLines: 90,
					openAdditions: 70,
					openDeletions: 20,
					openCommitCount: 2,
					staleOpenPrs: 0,
					oldestOpenPrAgeMs: 2 * HOUR,
					openPrs: [],
					score: { total: 84, prevTotal: 78, delta: 6, provisional: false, pillars: [{ key: 'delivery', label: 'Delivery & WIP', weight: 0.35, score: 86, points: 30.1, smoothed: false, detail: '6 merged' }] }
				},
				{
					login: 'carol',
					name: 'Carol',
					isMe: false,
					teams: [{ id: 'dg_22222222', name: 'Product' }],
					prsCreated: 4,
					prsMerged: 4,
					mergedLines: 580,
					additions: 500,
					deletions: 80,
					reviewsDone: 5,
					issuesCompleted: 1,
					medianLeadTimeMs: 9 * HOUR,
					medianReviewTimeMs: 5 * HOUR,
					medianDraftTimeMs: 2 * HOUR,
					medianPrLines: 145,
					firstPassApprovedPct: 50,
					avgCommentsPerPr: 2.5,
					medianReviewResponseMs: 3 * HOUR,
					reviewCommentsTotal: 2,
					reviewCommentsActedOnPct: 50,
					reviewCommentsIgnored: 1,
					openDraftPrs: 1,
					openReviewPrs: 0,
					openLines: 40,
					openAdditions: 30,
					openDeletions: 10,
					openCommitCount: 1,
					staleOpenPrs: 0,
					oldestOpenPrAgeMs: 3 * HOUR,
					openPrs: [],
					score: { total: 68, prevTotal: 70, delta: -2, provisional: false, pillars: [{ key: 'delivery', label: 'Delivery & WIP', weight: 0.35, score: 68, points: 23.8, smoothed: false, detail: '4 merged' }] }
				},
				{
					login: 'zoe',
					name: 'Zoe',
					isMe: false,
					teams: [],
					prsCreated: 1,
					prsMerged: 1,
					mergedLines: 60,
					additions: 50,
					deletions: 10,
					reviewsDone: 1,
					issuesCompleted: 0,
					medianLeadTimeMs: 3 * HOUR,
					medianReviewTimeMs: 1 * HOUR,
					medianDraftTimeMs: null,
					medianPrLines: 60,
					firstPassApprovedPct: 100,
					avgCommentsPerPr: 0,
					medianReviewResponseMs: null,
					reviewCommentsTotal: 0,
					reviewCommentsActedOnPct: null,
					reviewCommentsIgnored: 0,
					openDraftPrs: 0,
					openReviewPrs: 0,
					openLines: 0,
					openAdditions: 0,
					openDeletions: 0,
					openCommitCount: 0,
					staleOpenPrs: 0,
					oldestOpenPrAgeMs: null,
					openPrs: [],
					score: { total: 52, prevTotal: null, delta: null, provisional: true, pillars: [] }
				}
			],
			developerVelocity: [
				{ login: 'alice', name: 'Alice', isMe: true, prsCreated: [2, 2, 2], prsMerged: [2, 2, 2], mergedLines: [240, 240, 240], reviewsDone: [3, 3, 2], issuesCompleted: [1, 0, 1] },
				{ login: 'carol', name: 'Carol', isMe: false, prsCreated: [1, 2, 1], prsMerged: [1, 2, 1], mergedLines: [180, 220, 180], reviewsDone: [2, 1, 2], issuesCompleted: [0, 1, 0] }
			],
			teamBreakdown: [
				{
					id: 'dg_11111111',
					name: 'Platform',
					logins: ['alice', 'bob'],
					memberCount: 2,
					activeMembers: 1,
					avgScore: 84,
					avgScoreDelta: 6,
					prsCreated: 6,
					prsMerged: 6,
					prsMergedPerMember: 3.0,
					mergedAdditions: 600,
					mergedDeletions: 120,
					mergedLines: 720,
					mergedLinesPerMember: 360,
					mergeRatePct: 100,
					reviewsDone: 8,
					reviewsPerMember: 4.0,
					reviewRounds: 9,
					issuesCompleted: 2,
					medianLeadTimeMs: 4 * HOUR,
					medianReviewTimeMs: 2 * HOUR,
					medianDraftTimeMs: 1 * HOUR,
					medianPrLines: 120,
					firstPassApprovedPct: 83,
					avgCommentsPerPr: 1.0,
					medianReviewResponseMs: 1 * HOUR,
					reviewCommentsTotal: 4,
					reviewCommentsActedOnPct: 100,
					reviewCommentsIgnored: 0,
					openDraftPrs: 0,
					openReviewPrs: 1,
					staleOpenPrs: 0
				},
				{
					id: 'dg_22222222',
					name: 'Product',
					logins: ['carol', 'dave'],
					memberCount: 2,
					activeMembers: 1,
					avgScore: 68,
					avgScoreDelta: -2,
					prsCreated: 4,
					prsMerged: 4,
					prsMergedPerMember: 2.0,
					mergedAdditions: 500,
					mergedDeletions: 80,
					mergedLines: 580,
					mergedLinesPerMember: 290,
					mergeRatePct: 100,
					reviewsDone: 5,
					reviewsPerMember: 2.5,
					reviewRounds: 6,
					issuesCompleted: 1,
					medianLeadTimeMs: 9 * HOUR,
					medianReviewTimeMs: 5 * HOUR,
					medianDraftTimeMs: 2 * HOUR,
					medianPrLines: 145,
					firstPassApprovedPct: 50,
					avgCommentsPerPr: 2.5,
					medianReviewResponseMs: 3 * HOUR,
					reviewCommentsTotal: 2,
					reviewCommentsActedOnPct: 50,
					reviewCommentsIgnored: 1,
					openDraftPrs: 1,
					openReviewPrs: 0,
					staleOpenPrs: 0
				}
			],
			teamVelocity: [
				{ id: 'dg_11111111', name: 'Platform', memberCount: 2, prsCreated: [2, 2, 2], prsMerged: [2, 2, 2], mergedLines: [240, 240, 240], reviewsDone: [3, 3, 2], issuesCompleted: [1, 0, 1] },
				{ id: 'dg_22222222', name: 'Product', memberCount: 2, prsCreated: [1, 2, 1], prsMerged: [1, 2, 1], mergedLines: [180, 220, 180], reviewsDone: [2, 1, 2], issuesCompleted: [0, 1, 0] }
			],
			velocity: {
				granularity: 'day',
				points: [
					{ startAt: NOW - 2 * DAY, endAt: NOW - DAY, label: 'Day 1', prsCreated: 3, prsMerged: 3, reviewsDone: 5, issuesCompleted: 1, additions: 420, deletions: 80 },
					{ startAt: NOW - DAY, endAt: NOW, label: 'Day 2', prsCreated: 4, prsMerged: 4, reviewsDone: 4, issuesCompleted: 1, additions: 460, deletions: 60 },
					{ startAt: NOW, endAt: NOW + DAY, label: 'Day 3', prsCreated: 3, prsMerged: 3, reviewsDone: 4, issuesCompleted: 1, additions: 420, deletions: 60 }
				],
				totals: { prsCreated: 10, prsMerged: 10, reviewsDone: 13, issuesCompleted: 3, additions: 1100, deletions: 200 }
			},
			repoBreakdown: [{ repo: 'acme/app', prsCreated: 6, prsMerged: 6, reviewsDone: 8 }]
		}

		// Multi-team spec labels and checkbox toggling in buildDashDevPicker
		expect(fn.dashDevLabel('team:dg_11111111', sample)).toBe('Platform')
		expect(fn.dashDevLabel('team:dg_11111111,team:dg_22222222', sample)).toBe('Platform, Product')
		expect(fn.dashDevLabel('team:dg_11111111,team:dg_22222222,team:dg_33333333', sample)).toBe('3 teams')
		page.run(`dashState.data = ${JSON.stringify(sample)}; dashState.devMenuOpen = true; dashDevs = 'me'`)
		fn.toggleDashTeam('dg_11111111')
		expect(page.run('dashDevs')).toBe('team:dg_11111111')
		expect(page.run('dashState.devMenuOpen')).toBe(true)
		fn.toggleDashTeam('dg_22222222')
		expect(page.run('dashDevs')).toBe('team:dg_11111111,team:dg_22222222')
		const picker = fn.buildDashDevPicker(sample)
		expect(picker.textContent).toContain('Teams (2 selected)')
		expect(picker.textContent).toContain('Platform')
		expect(picker.textContent).toContain('Product')
		expect(picker.textContent).toContain('New')
		const teamChecks = picker.querySelectorAll('.dash-dev-grp-row .dash-dev-chk')
		expect(teamChecks).toHaveLength(3)
		expect(teamChecks[0].getAttribute('aria-checked')).toBe('true')
		expect(teamChecks[1].getAttribute('aria-checked')).toBe('true')
		expect(teamChecks[2].getAttribute('aria-checked')).toBe('false')

		// Tabs label switches to Teams when 2+ teams are compared
		const tabs = fn.buildDashTabs(sample, 'team')
		expect(tabs.textContent).toContain('Teams')

		// Team badges appear on Developer Scorecard (all views), Team Pulse, and Score Popover with zero nested buttons
		const scorecard = fn.buildTeamScorecardCard(sample)
		expect(scorecard.querySelectorAll('.dash-team-pill').map((el: any) => el.textContent)).toEqual(['Platform', 'Product'])
		expect(scorecard.querySelectorAll('button button')).toHaveLength(0)
		// Team filter chips filter rows in place
		fn.document.body.appendChild(scorecard)
		const mountedSc = () => fn.document.body.querySelector('.dash-section')
		const platChip = mountedSc().querySelectorAll('.sc-team-chip').find((b: any) => b.textContent.includes('Platform'))
		expect(platChip).toBeTruthy()
		platChip.click()
		expect(mountedSc().querySelectorAll('tbody tr')).toHaveLength(1)
		expect(mountedSc().textContent).toContain('Alice')
		expect(mountedSc().textContent).not.toContain('Carol')
		// Reset filter to All
		mountedSc().querySelectorAll('.sc-team-chip')[0].click()
		expect(mountedSc().querySelectorAll('tbody tr')).toHaveLength(3)

		// Score popover shows developer's team badge
		fn.showScorePop(mountedSc().querySelector('.sc-score-badge'))
		expect(fn.document.querySelector('.score-pop').textContent).toContain('Platform')

		// Team Pulse shows team badges without nested buttons
		const pulse = fn.buildTeamPulseCard(sample)
		expect(pulse.textContent).toContain('Platform')
		expect(pulse.textContent).toContain('Product')
		expect(pulse.querySelectorAll('button button')).toHaveLength(0)

		// Multi-team comparison graphs on Overview and Team lens
		const ovCard = fn.buildTeamsOverviewCard(sample)
		expect(ovCard.textContent).toContain('Teams comparison')
		expect(ovCard.textContent).toContain('Platform')
		expect(ovCard.textContent).toContain('Product')
		expect(ovCard.textContent).toContain('6 PRs')
		expect(ovCard.textContent).toContain('4 PRs')

		const lensCards = fn.buildTeamLens(sample)
		expect(lensCards).toHaveLength(4)
		expect(lensCards[0].textContent).toContain('Teams over time')
		expect(lensCards[0].querySelectorAll('svg path')).toHaveLength(2)
		expect(lensCards[1].textContent).toContain('Team comparison')
		expect(lensCards[1].textContent).toContain('3/dev')
		expect(lensCards[1].textContent).toContain('83%')
		expect(lensCards[2].textContent).toContain('Developer trends over time')
		expect(lensCards[3].textContent).toContain('Developer scorecard')

		// Settings -> Workspaces view renders teams nested under each workspace with + Add team
		const wsFixture = [
			{
				id: 'ws_11223344',
				name: 'Acme Corp',
				repos: ['acme/app', 'acme/api'],
				linearTeams: ['ENG'],
				requireLinearOnPr: false,
				requireReviewToMerge: true,
				standupTime: '09:30',
				standupTimezone: 'UTC',
				teams: groups
			},
			{
				id: 'ws_55667788',
				name: 'Beta Inc',
				repos: ['beta/app'],
				linearTeams: [],
				requireLinearOnPr: false,
				requireReviewToMerge: true,
				standupTime: '09:30',
				standupTimezone: 'UTC',
				teams: [{ id: 'tm_99999999', name: 'Platform', logins: ['sam'] }]
			}
		]
		page.run(`workspacesMeta = ${JSON.stringify({ workspaces: wsFixture, repos: ['acme/app', 'acme/api', 'beta/app'], linearTeams: [], contributors: [{ login: 'alice', name: 'Alice' }, { login: 'carol', name: 'Carol' }] })}; board.workspaces = workspacesMeta.workspaces`)
		const settingsNodes = fn.renderWorkspacesSettings()
		const wrap = fn.document.createElement('div')
		for (const n of settingsNodes) if (n) wrap.appendChild(n)
		expect(wrap.textContent).toContain('Workspaces & teams')
		expect(wrap.textContent).toContain('Acme Corp')
		expect(wrap.textContent).toContain('Teams (3)')
		expect(wrap.textContent).toContain('Platform')
		expect(wrap.textContent).toContain('@alice')
		expect(wrap.textContent).toContain('Product')
		expect(wrap.textContent).toContain('+ Add team')

		// Multi-workspace picker groups teams under company headers and disambiguates duplicate names
		const multiWsSample = {
			...sample,
			developerGroups: [
				{ id: 'dg_11111111', name: 'Platform', logins: ['alice', 'bob'], workspaceId: 'ws_11223344', workspaceName: 'Acme Corp' },
				{ id: 'tm_99999999', name: 'Platform', logins: ['sam'], workspaceId: 'ws_55667788', workspaceName: 'Beta Inc' }
			]
		}
		page.run(`dashState.data = ${JSON.stringify(multiWsSample)}; dashState.devMenuOpen = true; repoScope = ''`)
		const multiPicker = fn.buildDashDevPicker(multiWsSample)
		const wsHeaders = [...multiPicker.querySelectorAll('.dash-team-ws-hdr')].map((el: any) => el.textContent)
		expect(wsHeaders).toEqual(['Acme Corp', 'Beta Inc'])
		expect(fn.teamDisplayName(multiWsSample.developerGroups[0], multiWsSample.developerGroups)).toBe('Acme Corp · Platform')
		expect(fn.teamDisplayName(multiWsSample.developerGroups[1], multiWsSample.developerGroups)).toBe('Beta Inc · Platform')

		// Switching workspace prunes stale team IDs belonging to the previous workspace
		page.run(`repoScope = 'ws:ws_11223344'; dashDevs = 'team:dg_11111111'; drawSidebar = () => {}; draw = () => {}; notifyHostState = () => {}`)
		fn.setRepoScope('ws:ws_55667788')
		expect(page.run('dashDevs')).toBe('me')
	})

	test('fair scoring algorithm: exclusions, asymptotic curves, surgical fixes, rubber-stamp resistance, weekday review time, stale cleanup, role balance, and UI controls', async () => {
		// 1. businessDurationMs excludes Saturday/Sunday UTC cleanly
		const fri16 = Date.parse('2026-12-04T16:00:00Z') // Friday
		const mon09 = Date.parse('2026-12-07T09:00:00Z') // Monday (65h calendar, 17h weekday)
		expect(businessDurationMs(fri16, mon09)).toBe(17 * HOUR)
		expect(businessDurationMs(Date.parse('2026-12-05T10:00:00Z'), Date.parse('2026-12-06T18:00:00Z'))).toBe(0)
		expect(businessDurationMs(Date.parse('2026-12-07T10:00:00Z'), Date.parse('2026-12-14T10:00:00Z'))).toBe(5 * DAY)

		// 2. Top-end separation without clipping, concise surgical fixes beat verbose sloppy PRs, rubber-stamping penalized
		const surgicalDev = computeDeveloperScore({
			days: 7,
			prsMerged: 6,
			mergedWorkUnits: 6,
			mergedLines: 1300,
			mergedScopedLines: 1300,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 1,
			openDraftPrs: 0,
			openReviewPrs: 1,
			openLines: 300,
			staleOpenPrs: 0,
			reviewsDone: 47,
			medianReviewResponseMs: 3 * HOUR,
			reviewCommentsActedOnPct: 98,
			reviewCommentsActedOn: 50,
			reviewCommentsSettled: 51,
			reviewCommentsTotal: 60,
			reviewedPrs: 6,
			firstPassApprovedPct: 100,
			avgCommentsPerPr: 0.1,
			blockingCommentsPerPr: 0,
			medianPrLines: 115,
			leadTimeSamples: 6,
			medianLeadTimeMs: 1 * HOUR,
			medianReviewTimeMs: 1 * HOUR,
			medianDraftTimeMs: 48 * HOUR
		})
		const verboseSloppy = computeDeveloperScore({
			days: 7,
			prsMerged: 8,
			mergedWorkUnits: 8,
			mergedLines: 5600,
			mergedScopedLines: 4500,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 8,
			openDraftPrs: 1,
			openReviewPrs: 7,
			openLines: 2000,
			staleOpenPrs: 0,
			reviewsDone: 25,
			medianReviewResponseMs: 12 * HOUR,
			reviewCommentsActedOnPct: 87,
			reviewCommentsActedOn: 13,
			reviewCommentsSettled: 15,
			reviewCommentsTotal: 20,
			reviewedPrs: 9,
			firstPassApprovedPct: 44,
			avgCommentsPerPr: 3.0,
			blockingCommentsPerPr: 0.7,
			medianPrLines: 171,
			leadTimeSamples: 8,
			medianLeadTimeMs: 60 * HOUR,
			medianReviewTimeMs: 40 * HOUR,
			medianDraftTimeMs: 1 * HOUR
		})
		const rubberStamper = computeDeveloperScore({
			days: 7,
			prsMerged: 8,
			mergedWorkUnits: 8,
			mergedLines: 3500,
			mergedScopedLines: 3500,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 2,
			openDraftPrs: 0,
			openReviewPrs: 2,
			openLines: 600,
			staleOpenPrs: 0,
			reviewsDone: 25,
			medianReviewResponseMs: 2 * HOUR,
			reviewCommentsActedOnPct: null,
			reviewCommentsActedOn: 0,
			reviewCommentsSettled: 0,
			reviewCommentsTotal: 0,
			reviewedPrs: 8,
			firstPassApprovedPct: 40,
			avgCommentsPerPr: 3.0,
			blockingCommentsPerPr: 0.5,
			medianPrLines: 400,
			leadTimeSamples: 8,
			medianLeadTimeMs: 18 * HOUR,
			medianReviewTimeMs: 18 * HOUR,
			medianDraftTimeMs: null
		})
		expect(surgicalDev.total).toBeGreaterThan(verboseSloppy.total + 8)
		expect(surgicalDev.pillars[1]!.score).toBeGreaterThan(verboseSloppy.pillars[1]!.score + 10)
		expect(surgicalDev.pillars[2]!.score).toBeGreaterThan(verboseSloppy.pillars[2]!.score + 30)
		expect(rubberStamper.pillars[1]!.score).toBeLessThan(60)
		expect(surgicalDev.total).toBeGreaterThan(rubberStamper.total + 12)

		// 3. Early draft PR time does NOT penalize Flow when review time is fast
		const earlyDraft = computeDeveloperScore({
			days: 7,
			prsMerged: 5,
			mergedLines: 1500,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 10,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: 90,
			reviewCommentsSettled: 10,
			reviewCommentsTotal: 10,
			reviewedPrs: 5,
			firstPassApprovedPct: 80,
			avgCommentsPerPr: 1,
			blockingCommentsPerPr: 0,
			medianPrLines: 300,
			leadTimeSamples: 5,
			medianLeadTimeMs: 7 * DAY,
			medianReviewTimeMs: 6 * HOUR,
			medianDraftTimeMs: 6.75 * DAY
		})
		const lateOpen = computeDeveloperScore({
			days: 7,
			prsMerged: 5,
			mergedLines: 1500,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 0,
			openDraftPrs: 0,
			openReviewPrs: 0,
			openLines: 0,
			staleOpenPrs: 0,
			reviewsDone: 10,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: 90,
			reviewCommentsSettled: 10,
			reviewCommentsTotal: 10,
			reviewedPrs: 5,
			firstPassApprovedPct: 80,
			avgCommentsPerPr: 1,
			blockingCommentsPerPr: 0,
			medianPrLines: 300,
			leadTimeSamples: 5,
			medianLeadTimeMs: 6 * HOUR,
			medianReviewTimeMs: 6 * HOUR,
			medianDraftTimeMs: null
		})
		expect(earlyDraft.pillars[3]!.score).toBe(lateOpen.pillars[3]!.score)

		// 4. Role-balanced weighting shifts up to 10% from Delivery -> Reviews for heavy reviewer weeks, weights sum to 1.0
		const staffReviewerInput = {
			days: 7,
			prsMerged: 2,
			mergedLines: 800,
			closedUnmergedPrs: 0,
			activeDays: 5,
			activeWindowDays: 5,
			activeOpenPrs: 1,
			openDraftPrs: 1,
			openReviewPrs: 0,
			openLines: 400,
			staleOpenPrs: 0,
			reviewsDone: 30,
			medianReviewResponseMs: 4 * HOUR,
			reviewCommentsActedOnPct: 95,
			reviewCommentsActedOn: 35,
			reviewCommentsSettled: 37,
			reviewCommentsTotal: 40,
			reviewedPrs: 2,
			firstPassApprovedPct: 100,
			avgCommentsPerPr: 0.5,
			blockingCommentsPerPr: 0,
			medianPrLines: 400,
			leadTimeSamples: 2,
			medianLeadTimeMs: 12 * HOUR,
			medianReviewTimeMs: 12 * HOUR,
			medianDraftTimeMs: null
		}
		const staffReviewerWeek = computeDeveloperScore(staffReviewerInput)
		expect(staffReviewerWeek.pillars[1]!.weight).toBeGreaterThan(0.25)
		expect(staffReviewerWeek.pillars[0]!.weight).toBeLessThan(0.35)
		expect(Number(staffReviewerWeek.pillars.reduce((s, p) => s + p.weight, 0).toFixed(2))).toBe(1)
		expect(staffReviewerWeek.total).toBeGreaterThanOrEqual(72)

		// 4b. Normal-delivery weeks (e.g. 6 PRs in 7d) keep the base 35%/25% weights even with heavy reviews,
		//     leaving clear Delivery separation vs heavy shippers without non-monotonic cliffs.
		const moderateInput = {
			...staffReviewerInput,
			prsMerged: 6,
			mergedLines: 1300,
			reviewsDone: 44,
			reviewCommentsActedOn: 57,
			reviewCommentsSettled: 58,
			reviewCommentsTotal: 60,
			reviewedPrs: 6,
			avgCommentsPerPr: 0.1,
			medianPrLines: 115,
			leadTimeSamples: 6,
			medianLeadTimeMs: HOUR,
			medianReviewTimeMs: HOUR
		}
		const moderateWithManyReviews = computeDeveloperScore(moderateInput)
		const heavyShipper = computeDeveloperScore({
			...moderateInput,
			prsMerged: 13,
			mergedLines: 4300,
			medianPrLines: 220
		})
		expect(moderateWithManyReviews.pillars[0]!.score).toBeGreaterThanOrEqual(65)
		expect(moderateWithManyReviews.pillars[0]!.weight).toBe(0.35)
		expect(moderateWithManyReviews.pillars[1]!.weight).toBe(0.25)
		expect(heavyShipper.pillars[0]!.score - moderateWithManyReviews.pillars[0]!.score).toBeGreaterThanOrEqual(12)

		// 5. Workspace scoreExcludedRepos + botLogins filter bot PRs & reviews, non-blocking pre-approval comments stay first-pass,
		//    stale/draft closures boost score, backlog rescues don't hurt resp, and bare COMMENTED replies don't count as reviews.
		const wsWithExcl: Workspace = {
			...WS_ACME,
			repos: ['acme/app', 'acme/auto-docs'],
			scoreExcludedRepos: ['acme/auto-docs'],
			botLogins: ['release-pat'],
			requireReviewToMerge: true
		}
		const basePrs: DashboardPr[] = [
			// Excluded repo bot-authored PRs (must NOT pollute alice or org stale count)
			makePr({ number: 901, repo: 'acme/auto-docs', author: 'alice', title: 'docs(app): auto', state: 'merged', createdAt: NOW - 2 * DAY, mergedAt: NOW - DAY, additions: 20, deletions: 2 }),
			makePr({ number: 902, repo: 'acme/auto-docs', author: 'alice', title: 'docs(app): stale', state: 'open', createdAt: NOW - 20 * DAY, updatedAt: NOW - 15 * DAY, additions: 10, deletions: 1 }),
			// Extra botLogin PR in main repo (must be excluded)
			makePr({ number: 903, repo: 'acme/app', author: 'release-pat', title: 'chore: release', state: 'merged', createdAt: NOW - 2 * DAY, mergedAt: NOW - DAY, additions: 500, deletions: 100 }),
			// Alice real PR with pre-approval non-blocking question + approval -> MUST remain first-pass!
			makePr({
				number: 904,
				repo: 'acme/app',
				author: 'alice',
				title: 'fix: authz guard',
				state: 'merged',
				createdAt: NOW - 3 * DAY,
				readyForReviewAt: NOW - 2 * DAY,
				mergedAt: NOW - 1.5 * DAY,
				additions: 80,
				deletions: 20,
				humanReviewCount: 2,
				firstHumanReviewAt: NOW - 1.8 * DAY,
				humanReviews: [
					{ at: NOW - 1.8 * DAY, author: 'bob', state: 'COMMENTED', substantive: true },
					{ at: NOW - 1.6 * DAY, author: 'bob', state: 'APPROVED', substantive: true }
				],
				reviewComments: [
					{ at: NOW - 1.8 * DAY, type: 'question', blocking: false, reviewState: 'COMMENTED', resolved: true }
				]
			}),
			// Alice giant unmerged draft prototype -> must NOT inflate medianPrLines when she has merged PRs!
			makePr({
				number: 905,
				repo: 'acme/app',
				author: 'alice',
				title: 'feat: prototype draft',
				state: 'open',
				isDraft: true,
				createdAt: NOW - 1 * DAY,
				updatedAt: NOW - 1 * HOUR,
				additions: 4500,
				deletions: 50
			})
		]
		const staleOpenList: DashboardPr[] = [1, 2, 3, 4].map((i) =>
			makePr({
				number: 910 + i,
				repo: 'acme/app',
				author: 'alice',
				title: `wip: old ${i}`,
				state: 'open',
				createdAt: NOW - 20 * DAY,
				updatedAt: NOW - 12 * DAY,
				additions: 100,
				deletions: 20
			})
		)
		const staleClosedList: DashboardPr[] = staleOpenList.map((p) => ({
			...p,
			state: 'closed',
			closedAt: NOW - 1 * DAY,
			updatedAt: NOW - 1 * DAY
		}))
		const sampleReviews: DashboardReviewGiven[] = [
			// Excluded docs repo review -> must NOT count toward alice's reviewsDone
			{
				repo: 'acme/auto-docs',
				number: 901,
				url: 'https://github.com/acme/auto-docs/pull/901',
				title: 'docs(app): auto',
				author: 'carol',
				reviewer: 'alice',
				prState: 'merged',
				prCreatedAt: NOW - 2 * DAY,
				prReadyAt: NOW - 2 * DAY,
				myReviews: [{ at: NOW - 2 * DAY + 1 * HOUR, state: 'APPROVED', substantive: true }]
			},
			// Bare COMMENTED thread reply (substantive: false) -> must NOT count as a review
			{
				repo: 'acme/app',
				number: 920,
				url: 'https://github.com/acme/app/pull/920',
				title: 'feat: thread reply only',
				author: 'bob',
				reviewer: 'alice',
				prState: 'merged',
				prCreatedAt: NOW - 2 * DAY,
				prReadyAt: NOW - 2 * DAY,
				myReviews: [{ at: NOW - 2 * DAY + 2 * HOUR, state: 'COMMENTED', substantive: false }]
			},
			// Unrequested rescue of a 5-day-old stale PR -> counts as review, does NOT hurt resp time
			{
				repo: 'acme/app',
				number: 921,
				url: 'https://github.com/acme/app/pull/921',
				title: 'feat: old stuck PR',
				author: 'bob',
				reviewer: 'alice',
				prState: 'merged',
				prCreatedAt: NOW - 6 * DAY,
				prReadyAt: NOW - 6 * DAY,
				myReviews: [{ at: NOW - 1 * DAY, state: 'APPROVED', substantive: true }]
			},
			// Explicitly requested PR reviewed in 3h -> sets resp time cleanly to 3h
			{
				repo: 'acme/app',
				number: 922,
				url: 'https://github.com/acme/app/pull/922',
				title: 'feat: requested review',
				author: 'bob',
				reviewer: 'alice',
				prState: 'merged',
				prCreatedAt: NOW - 4 * DAY,
				prReadyAt: NOW - 4 * DAY,
				requestedAt: NOW - 1 * DAY - 3 * HOUR,
				myReviews: [{ at: NOW - 1 * DAY, state: 'APPROVED', substantive: true }],
				threads: [{ at: NOW - 1 * DAY, resolved: true, outdated: false, authorReplied: false }]
			}
		]

		const statsWithStale = computeDashboardStats({
			scope: { kind: 'workspace', id: wsWithExcl.id },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [wsWithExcl],
			snapshot: makeSnapshot({ prs: [...basePrs, ...staleOpenList], reviews: sampleReviews }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const statsAfterCleanup = computeDashboardStats({
			scope: { kind: 'workspace', id: wsWithExcl.id },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [wsWithExcl],
			snapshot: makeSnapshot({ prs: [...basePrs, ...staleClosedList], reviews: sampleReviews }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const aliceBefore = statsWithStale.developerBreakdown.find((d) => d.login === 'alice')!
		const aliceAfter = statsAfterCleanup.developerBreakdown.find((d) => d.login === 'alice')!
		expect(statsWithStale.developerBreakdown.some((d) => d.login === 'release-pat')).toBe(false)
		expect(aliceBefore.prsMerged).toBe(1) // auto-docs PR 901 excluded
		expect(aliceBefore.staleOpenPrs).toBe(4) // auto-docs stale PR 902 excluded
		expect(aliceBefore.reviewsDone).toBe(2) // excludes auto-docs 901 AND bare reply 920
		expect(aliceBefore.medianReviewResponseMs).toBe(3 * HOUR) // uses requestedAt, ignores 5-day rescue 921
		expect(aliceBefore.firstPassApprovedPct).toBe(100) // pre-approval non-blocking question stayed first-pass
		expect(aliceBefore.medianPrLines).toBe(100) // merged PR 904 (80+20), not giant 4550-line unmerged draft 905
		expect(aliceBefore.reviewCommentsActedOn).toBe(1)
		expect(aliceBefore.reviewCommentsSettled).toBe(1)
		// Closing stale PRs strictly improves Flow & total score!
		expect(aliceAfter.staleOpenPrs).toBe(0)
		expect(aliceAfter.score.pillars[3]!.score).toBeGreaterThan(aliceBefore.score.pillars[3]!.score)
		expect(aliceAfter.score.total).toBeGreaterThan(aliceBefore.score.total)

		// Explicit single-repo scope on an excluded repo STILL inspects it
		const docsRepoOnly = computeDashboardStats({
			scope: { kind: 'repo', repo: 'acme/auto-docs' },
			days: 7,
			devFilter: { mode: 'all', selected: [] },
			workspaces: [wsWithExcl],
			snapshot: makeSnapshot({ prs: basePrs, reviews: sampleReviews }),
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		expect(docsRepoOnly.developerBreakdown.find((d) => d.login === 'alice')?.prsMerged).toBe(1)

		// 6. UI: 7d variance chip, Pillars-only mode (hides rank # and renders 4 pillar chips with popover), and Workspace exclusions fields
		const page = loadPage()
		const fn = page.window
		const uiSample = {
			days: 7,
			developerGroups: [],
			developerBreakdown: [
				{
					login: 'alice', name: 'Alice', isMe: true, prsMerged: 6, additions: 800, deletions: 200, mergedLines: 1000,
					reviewsDone: 25, medianLeadTimeMs: 4 * HOUR, medianReviewTimeMs: 4 * HOUR, medianDraftTimeMs: null, medianPrLines: 160,
					firstPassApprovedPct: 90, avgCommentsPerPr: 0.5, medianReviewResponseMs: 3 * HOUR,
					reviewCommentsTotal: 20, reviewCommentsActedOnPct: 95, reviewCommentsIgnored: 1,
					issuesCompleted: 0, activeDays: 5, activeWindowDays: 5, openDraftPrs: 0, openReviewPrs: 1, openAdditions: 100, openDeletions: 20, openLines: 120,
					openLastActivityAt: NOW - HOUR, staleOpenPrs: 0, openPrs: [],
					score: surgicalDev
				},
				{
					login: 'bob', name: 'Bob', isMe: false, prsMerged: 8, additions: 4000, deletions: 600, mergedLines: 4600,
					reviewsDone: 10, medianLeadTimeMs: 24 * HOUR, medianReviewTimeMs: 24 * HOUR, medianDraftTimeMs: null, medianPrLines: 500,
					firstPassApprovedPct: 44, avgCommentsPerPr: 3, medianReviewResponseMs: 12 * HOUR,
					reviewCommentsTotal: 10, reviewCommentsActedOnPct: 80, reviewCommentsIgnored: 2,
					issuesCompleted: 0, activeDays: 5, activeWindowDays: 5, openDraftPrs: 0, openReviewPrs: 0, openAdditions: 0, openDeletions: 0, openLines: 0,
					openLastActivityAt: null, staleOpenPrs: 0, openPrs: [],
					score: verboseSloppy
				}
			]
		}
		page.run(`dashState.scoreDisplayMode = 'score'; dashState.teamView = 'table'; dashState.scTeamFilter = ''`)
		const sc7 = fn.buildTeamScorecardCard(uiSample)
		fn.document.body.appendChild(sc7)
		expect(sc7.textContent).toContain('7d window')
		expect(sc7.querySelectorAll('.sc-idx')).toHaveLength(2)
		const pillarsToggle = [...sc7.querySelectorAll('.sc-sig-chip')].find((b: any) => b.textContent.includes('Pillars only'))
		expect(pillarsToggle).toBeDefined()
		pillarsToggle.click()
		const mountedSc = fn.document.querySelector('.dash-section')
		expect(mountedSc.querySelectorAll('.sc-idx')).toHaveLength(0)
		const pillarBtns = mountedSc.querySelectorAll('.sc-pillars-btn')
		expect(pillarBtns).toHaveLength(2)
		fn.showScorePop(pillarBtns[0])
		expect(fn.document.querySelector('.score-pop').textContent).toContain('Alice')
		expect(fn.document.querySelector('.score-pop').textContent).toContain('Delivery & WIP')

		// Workspace settings editor exposes Score-excluded repos & Automation / bot logins and shows summary chips
		page.run(`workspacesMeta = ${JSON.stringify({ workspaces: [{ ...wsWithExcl, teams: [] }], repos: wsWithExcl.repos, linearTeams: [], contributors: [] })}; board.workspaces = workspacesMeta.workspaces; wsEditorId = '${wsWithExcl.id}'; wsDraft = { name: '${wsWithExcl.name}', repos: ['acme/app', 'acme/auto-docs'], extraRepos: '', scoreExcludedRepos: 'acme/auto-docs', botLogins: 'release-pat', linearTeams: 'ENG', linearOrg: '', requireLinearOnPr: false, requireReviewToMerge: true, standupTime: '09:40', standupTimezone: 'UTC' }`)
		const wsNodes = fn.renderWorkspacesSettings()
		const wsWrap = fn.document.createElement('div')
		for (const n of wsNodes) if (n) wsWrap.appendChild(n)
		expect(wsWrap.textContent).toContain('Score-excluded repos')
		expect(wsWrap.textContent).toContain('Automation / bot logins')
		expect(wsWrap.textContent).toContain('No score: acme/auto-docs')
		expect(wsWrap.textContent).toContain('Bot: @release-pat')

		// Acted-on column shows volume + signal rate, settled denominator, and sorts by impact (actedOn * rate)
		const impactSample = {
			days: 14,
			developerGroups: [],
			developerBreakdown: [
				{
					login: 'tiny100', name: 'Tiny100', isMe: false, prsMerged: 2, additions: 100, deletions: 20, mergedLines: 120,
					reviewsDone: 5, medianLeadTimeMs: 4 * HOUR, medianReviewTimeMs: 4 * HOUR, medianDraftTimeMs: null, medianPrLines: 60,
					firstPassApprovedPct: 100, avgCommentsPerPr: 0, medianReviewResponseMs: 2 * HOUR,
					reviewCommentsTotal: 1, reviewCommentsActedOn: 1, reviewCommentsSettled: 1, reviewCommentsActedOnPct: 100, reviewCommentsIgnored: 0,
					issuesCompleted: 0, activeDays: 5, activeWindowDays: 10, openDraftPrs: 0, openReviewPrs: 0, openAdditions: 0, openDeletions: 0, openLines: 0,
					openLastActivityAt: null, staleOpenPrs: 0, openPrs: [], score: surgicalDev
				},
				{
					login: 'heavy92', name: 'Heavy92', isMe: true, prsMerged: 10, additions: 2000, deletions: 400, mergedLines: 2400,
					reviewsDone: 49, medianLeadTimeMs: 12 * HOUR, medianReviewTimeMs: 12 * HOUR, medianDraftTimeMs: null, medianPrLines: 240,
					firstPassApprovedPct: 80, avgCommentsPerPr: 1, medianReviewResponseMs: 4 * HOUR,
					reviewCommentsTotal: 136, reviewCommentsActedOn: 103, reviewCommentsSettled: 112, reviewCommentsActedOnPct: 92, reviewCommentsIgnored: 9,
					issuesCompleted: 0, activeDays: 10, activeWindowDays: 10, openDraftPrs: 0, openReviewPrs: 0, openAdditions: 0, openDeletions: 0, openLines: 0,
					openLastActivityAt: null, staleOpenPrs: 0, openPrs: [], score: surgicalDev
				},
				{
					login: 'noisy20', name: 'Noisy20', isMe: false, prsMerged: 2, additions: 100, deletions: 20, mergedLines: 120,
					reviewsDone: 15, medianLeadTimeMs: 4 * HOUR, medianReviewTimeMs: 4 * HOUR, medianDraftTimeMs: null, medianPrLines: 60,
					firstPassApprovedPct: 80, avgCommentsPerPr: 1, medianReviewResponseMs: 2 * HOUR,
					reviewCommentsTotal: 50, reviewCommentsActedOn: 10, reviewCommentsSettled: 50, reviewCommentsActedOnPct: 20, reviewCommentsIgnored: 40,
					issuesCompleted: 0, activeDays: 5, activeWindowDays: 10, openDraftPrs: 0, openReviewPrs: 0, openAdditions: 0, openDeletions: 0, openLines: 0,
					openLastActivityAt: null, staleOpenPrs: 0, openPrs: [], score: verboseSloppy
				}
			]
		}
		page.run(`dashState.scoreDisplayMode = 'score'; dashState.teamView = 'table'; dashState.teamTableSort = 'reviewCommentsActedOnPct'; dashState.teamTableDir = 'desc'; dashState.scTeamFilter = ''`)
		const impactCard = fn.buildTeamScorecardCard(impactSample)
		const rowNames = [...impactCard.querySelectorAll('tbody tr .sc-dev-name')].map((el: any) => el.textContent)
		expect(rowNames[0]).toContain('Heavy92') // 103 @ 92% (impact 94.8) beats 1 @ 100% (1.0) and 10 @ 20% (2.0)
		expect(rowNames[1]).toContain('Noisy20') // impact 2.0 > 1.0
		expect(rowNames[2]).toContain('Tiny100')
		expect(impactCard.textContent).toContain('9 ign / 112 · +24 open')
		// Reviews tab renders acted-on volume with acceptance rate
		page.run(`dashState.teamView = 'reviews'`)
		const revCard = fn.buildTeamScorecardCard(impactSample)
		expect(revCard.textContent).toContain('103 acted (92%)')
	})

	describe('score fairness between developers', () => {
		const scoreboard = (over: Parameters<typeof makeSnapshot>[0], at = NOW, extra: Partial<Parameters<typeof computeDashboardStats>[0]> = {}) => {
			const stats = computeDashboardStats({
				scope: { kind: 'workspace', id: WS_ACME.id },
				days: 7,
				devFilter: { mode: 'all', selected: [] },
				workspaces: [WS_ACME],
				snapshot: makeSnapshot(over),
				factoryIssues: [],
				factoryReviewedPrUrls: new Set(),
				warm: true,
				refreshing: false,
				now: at,
				...extra
			})
			return { stats, dev: (login: string) => stats.developerBreakdown.find((d) => d.login === login)! }
		}
		const pillar = (score: { pillars: { key: string; score: number; detail: string; scored: boolean; weight: number }[] }, key: string) =>
			score.pillars.find((p) => p.key === key)!
		let nextNumber = 5000
		const reviewed = (author: string, reviewer: string, passes: boolean, over: Partial<DashboardPr> = {}): DashboardPr => {
			const at = over.mergedAt ?? NOW - 2 * DAY
			const review = at - 6 * HOUR
			return makePr({
				number: nextNumber++,
				title: 'feat: change',
				author,
				state: 'merged',
				createdAt: at - DAY,
				mergedAt: at,
				humanReviewCount: 1,
				firstHumanReviewAt: review,
				humanReviews: passes
					? [{ at: review, author: reviewer, state: 'APPROVED' }]
					: [
							{ at: review, author: reviewer, state: 'CHANGES_REQUESTED' },
							{ at: review + HOUR, author: reviewer, state: 'APPROVED' }
						],
				reviewComments: passes
					? []
					: [0, 1, 2].map((i) => ({ at: review + i, author: reviewer, type: 'issue' as const, blocking: i === 0, reviewState: 'CHANGES_REQUESTED' as const, resolved: true })),
				...over
			})
		}
		const times = (n: number, make: (i: number) => DashboardPr) => Array.from({ length: n }, (_, i) => make(i))

		test('Quality reads first-pass and rework against how strict the reviewers usually are', () => {
			// `strict` objects to 3 of 4 PRs whoever wrote them, `easy` to 1 in 10.
			const others = [
				...times(20, (i) => reviewed('carol', 'strict', i % 4 === 0, { mergedAt: NOW - 30 * DAY })),
				...times(60, (i) => reviewed('carol', 'easy', i % 10 !== 0, { mergedAt: NOW - 30 * DAY }))
			]
			const { dev } = scoreboard({
				prs: [
					...others,
					...times(4, (i) => reviewed('underStrict', 'strict', i === 0)),
					...times(4, (i) => reviewed('underEasy', 'easy', i === 0))
				]
			})
			const strictRow = dev('underStrict')
			const easyRow = dev('underEasy')
			// The measured rate stays what happened. Only the score reads it against the reviewer.
			expect(strictRow.firstPassApprovedPct).toBe(25)
			expect(easyRow.firstPassApprovedPct).toBe(25)
			expect(pillar(strictRow.score, 'quality').score).toBeGreaterThan(pillar(easyRow.score, 'quality').score + 15)
			expect(pillar(strictRow.score, 'quality').detail).toMatch(/\+\d+ for strict reviewers/)
			expect(pillar(easyRow.score, 'quality').detail).not.toContain('strict')
		})

		test("an author's own failed PRs do not make their reviewer look strict, and lenient reviewers cost nothing", () => {
			const { dev } = scoreboard({
				prs: [
					...times(20, () => reviewed('carol', 'dana', true, { mergedAt: NOW - 30 * DAY })),
					...times(20, (i) => reviewed('carol', 'erik', i % 2 === 0, { mergedAt: NOW - 30 * DAY })),
					// dana passes everyone else, so these failures are about the PRs.
					...times(8, () => reviewed('sloppy', 'dana', false)),
					...times(8, () => reviewed('clean', 'dana', true))
				]
			})
			expect(pillar(dev('sloppy').score, 'quality').detail).not.toContain('strict')
			const alone = scoreboard({ prs: times(8, () => reviewed('clean', 'dana', true)) })
			expect(pillar(dev('clean').score, 'quality').score).toBe(pillar(alone.dev('clean').score, 'quality').score)
		})

		test('a personal view scores Quality like the team view when the team snapshot is there', () => {
			const mine = times(4, (i) => reviewed('dev-user', 'strict', i === 0))
			const prs = [
				...times(20, (i) => reviewed('carol', 'strict', i % 4 === 0, { mergedAt: NOW - 30 * DAY })),
				...times(60, () => reviewed('carol', 'easy', true, { mergedAt: NOW - 30 * DAY })),
				...mine
			]
			const team = makeSnapshot({ prs })
			team.github.teamMode = true
			const all = scoreboard({ prs })
			const me = scoreboard({ prs: mine }, NOW, { devFilter: { mode: 'me', selected: [] }, teamSnapshot: team })
			expect(pillar(me.dev('dev-user').score, 'quality').score).toBe(pillar(all.dev('dev-user').score, 'quality').score)
		})

		const review = (over: Partial<DashboardReviewGiven> & { number: number }): DashboardReviewGiven => ({
			repo: 'acme/app',
			url: `https://github.com/acme/app/pull/${over.number}`,
			title: 'feat: reviewed',
			author: 'carol',
			reviewer: 'rita',
			prState: 'merged',
			prCreatedAt: NOW - 3 * DAY,
			prReadyAt: NOW - 3 * DAY,
			myReviews: [{ at: NOW - 3 * DAY + HOUR, state: 'APPROVED' }],
			...over
		})

		test('a week of reviews without a merged PR is scored on the reviews, not as failed Quality and Flow', () => {
			const reviews = Array.from({ length: 25 }, (_, i) => {
				const at = NOW - (i % 5) * DAY - 3 * HOUR
				return review({
					number: 6000 + i,
					prCreatedAt: at - 2 * HOUR,
					prReadyAt: at - 2 * HOUR,
					myReviews: [{ at, state: 'APPROVED' }],
					threads: [{ at, resolved: true, outdated: false, authorReplied: false }]
				})
			})
			const { score } = scoreboard({ reviews }).dev('rita')
			for (const key of ['quality', 'speed']) {
				expect(pillar(score, key).scored).toBe(false)
				expect(pillar(score, key).weight).toBe(0)
				expect(pillar(score, key).detail).toContain('nothing merged')
			}
			expect(score.pillars.reduce((s, p) => s + p.weight, 0)).toBeCloseTo(1, 3)
			expect(score.total).toBe(Math.round(Number(score.pillars.reduce((s, p) => s + p.points, 0).toFixed(1))))
			expect(score.total).toBeGreaterThanOrEqual(50)
		})

		test('a few clean PRs are not marked down for being few, but more of them still score higher', () => {
			const cleanWeek = (n: number) => scoreboard({ prs: times(n, (i) => reviewed('dev', 'dana', true, { mergedAt: NOW - (i % 5) * DAY - HOUR })) }).dev('dev').score
			const [one, three, eight] = [cleanWeek(1), cleanWeek(3), cleanWeek(8)]
			expect(pillar(one!, 'quality').score).toBeGreaterThanOrEqual(65)
			expect(three!.total).toBeGreaterThan(one!.total + 5)
			expect(eight!.total).toBeGreaterThan(three!.total + 5)
		})

		test('time away is marked as low activity instead of a drop, on the way out and on the way back', () => {
			const busyWeek = (author: string, end: number) => times(5, (i) => reviewed(author, 'dana', true, { mergedAt: end - i * DAY - HOUR }))
			const lightWeek = (author: string, end: number) => [reviewed(author, 'dana', true, { mergedAt: end - HOUR, createdAt: end - 3 * HOUR })]
			const { stats, dev } = scoreboard(
				{
					prs: [
						...busyWeek('leaving', NOW - 7 * DAY), ...lightWeek('leaving', NOW),
						...lightWeek('returning', NOW - 7 * DAY), ...busyWeek('returning', NOW),
						...busyWeek('steady', NOW - 7 * DAY), ...busyWeek('steady', NOW)
					]
				},
				NOW,
				{ developerGroups: [{ id: 'dg_11111111', name: 'One', logins: ['leaving', 'steady'] }, { id: 'dg_22222222', name: 'Two', logins: ['returning'] }] }
			)
			expect(dev('leaving').score).toMatchObject({ lowActivity: true, delta: null, prevTotal: null })
			expect(dev('returning').score).toMatchObject({ lowActivity: false, delta: null, prevTotal: null })
			expect(dev('steady').score.lowActivity).toBe(false)
			expect(dev('steady').score.delta).not.toBeNull()
			// Neither leaving nor returning moves a team's average change.
			expect(stats.teamBreakdown.find((t) => t.name === 'One')!.avgScoreDelta).toBe(dev('steady').score.delta)
			expect(stats.teamBreakdown.find((t) => t.name === 'Two')!.avgScoreDelta).toBeNull()
		})

		test('a stale PR costs its author only when the next move is theirs', () => {
			const old = { state: 'open' as const, createdAt: NOW - 20 * DAY, updatedAt: NOW - 12 * DAY, readyForReviewAt: NOW - 19 * DAY }
			const flowWith = (over: Partial<DashboardPr>) => {
				const row = scoreboard({
					prs: [
						...times(3, () => reviewed('dev', 'dana', true)),
						...times(3, () => makePr({ number: nextNumber++, title: 'feat: waiting', author: 'dev', ...old, ...over }))
					]
				}).dev('dev')
				return { flow: pillar(row.score, 'speed'), stale: row.staleOpenPrs, awaiting: row.openPrs.filter((p) => p.awaitingReview).length }
			}
			const requested = { hasActiveReviewRequest: true, firstReviewRequestedAt: NOW - 19 * DAY }
			const waiting = flowWith(requested)
			const nobodyAsked = flowWith({})
			const changesAsked = flowWith({ ...requested, humanReviews: [{ at: NOW - 12 * DAY, author: 'dana', state: 'CHANGES_REQUESTED' }] })
			const none = pillar(scoreboard({ prs: times(3, () => reviewed('dev', 'dana', true)) }).dev('dev').score, 'speed')
			expect(waiting).toMatchObject({ stale: 3, awaiting: 3 })
			expect(waiting.flow.score).toBe(none.score)
			expect(waiting.flow.detail).toContain('3 stale (3 waiting on review)')
			for (const mine of [nobodyAsked, changesAsked]) {
				expect(mine).toMatchObject({ stale: 3, awaiting: 0 })
				expect(mine.flow.score).toBeLessThan(none.score)
			}
		})

		test('response time is the first answer to a request, not a follow-up review days later', () => {
			const asked = NOW - 8 * DAY
			const { dev } = scoreboard({
				reviews: [
					// Answered in 1h last week, then approved the fixes this week.
					review({ number: 7001, requestedAt: asked, myReviews: [{ at: asked + HOUR, state: 'CHANGES_REQUESTED' }, { at: NOW - DAY, state: 'APPROVED' }] }),
					review({ number: 7002, requestedAt: NOW - DAY - 2 * HOUR, myReviews: [{ at: NOW - DAY, state: 'APPROVED' }] })
				]
			})
			expect(dev('rita').reviewsDone).toBe(2)
			expect(dev('rita').medianReviewResponseMs).toBe(2 * HOUR)
		})

		test('a PR that links several issues is one piece of work', () => {
			const { dev } = scoreboard({
				prs: [
					reviewed('bundler', 'dana', true, { linearIds: ['ENG-1', 'ENG-2', 'ENG-3'] }),
					reviewed('single', 'dana', true, { linearIds: ['ENG-4'] })
				]
			})
			expect(pillar(dev('bundler').score, 'delivery').score).toBe(pillar(dev('single').score, 'delivery').score)
			expect(pillar(dev('bundler').score, 'delivery').detail).not.toContain('work units')
		})

		test('the previous-period path scores a week the same as the current-period path', () => {
			const at = NOW - DAY
			const prs = [
				...times(20, (i) => reviewed('carol', 'strict', i % 4 === 0, { mergedAt: NOW - 40 * DAY })),
				...times(4, (i) => reviewed('dev', 'strict', i === 0, { mergedAt: at - i * DAY, linearIds: ['ENG-1', `ENG-${i + 2}`] })),
				makePr({
					number: nextNumber++, title: 'feat: waiting', author: 'dev', createdAt: NOW - 20 * DAY, updatedAt: NOW - 12 * DAY,
					readyForReviewAt: NOW - 19 * DAY, firstReviewRequestedAt: NOW - 19 * DAY, hasActiveReviewRequest: true
				}),
				makePr({
					number: nextNumber++, title: 'feat: asked for changes', author: 'dev', createdAt: NOW - 20 * DAY, updatedAt: NOW - 12 * DAY,
					readyForReviewAt: NOW - 19 * DAY, firstReviewRequestedAt: NOW - 19 * DAY, hasActiveReviewRequest: true, humanReviewCount: 1,
					humanReviews: [{ at: NOW - 12 * DAY, author: 'strict', state: 'CHANGES_REQUESTED' }]
				}),
				// Next week's work, so the later comparison has two active weeks.
				...times(4, (i) => reviewed('dev', 'strict', true, { mergedAt: NOW + 6 * DAY - i * DAY }))
			]
			const live = scoreboard({ prs }).dev('dev').score
			const later = scoreboard({ prs }, NOW + 7 * DAY + 1).dev('dev').score
			expect(later.prevTotal).toBe(live.total)
		})

		test('30 days is the default window, and the scorecard shows low activity and left-out pillars', () => {
			for (const raw of [null, '', 'x', 13]) expect(normalizeDashboardDays(raw)).toBe(30)
			expect(normalizeDashboardDays('7')).toBe(7)

			const { stats } = scoreboard({
				prs: [
					makePr({
						number: 8001, title: 'feat: waiting', author: 'rita', createdAt: NOW - 20 * DAY, updatedAt: NOW - 5 * DAY,
						readyForReviewAt: NOW - 19 * DAY, firstReviewRequestedAt: NOW - 19 * DAY, hasActiveReviewRequest: true
					}),
					...times(3, (i) => reviewed('dev', 'rita', true, { mergedAt: NOW - i * DAY - HOUR }))
				],
				reviews: [review({ number: 8002 })]
			})
			const page = loadPage()
			const fn = page.window
			expect(page.run('dashDays')).toBe(30)
			page.run(`dashState.scoreDisplayMode = 'score'; dashState.teamView = 'table'; dashState.scTeamFilter = ''; dashState.expandedDevs.add('rita')`)
			const card = fn.buildTeamScorecardCard(stats)
			fn.document.body.appendChild(card)
			const row = [...card.querySelectorAll('tbody tr')].find((tr: any) => tr.textContent.includes('@rita') || tr.textContent.includes('rita'))
			expect(row.querySelector('.sc-score-delta').textContent).toBe('low activity')
			expect(row.querySelectorAll('.sc-score-bars i.none')).toHaveLength(2)
			expect(card.textContent).toContain('Stale · waiting on review')
			fn.showScorePop(row.querySelector('.sc-score-badge'))
			const pop = fn.document.querySelector('.score-pop')
			expect(pop.textContent).toContain('Low activity')
			expect(pop.textContent).toContain('left out')
			expect(pop.textContent).toContain('nothing merged')
			page.run(`dashState.scoreDisplayMode = 'pillars'`)
			const chips = [...fn.buildTeamScorecardCard(stats).querySelectorAll('.sc-pillars-btn')].map((el: any) => el.textContent)
			expect(chips.some((text) => text.endsWith('Q-F-'))).toBe(true)
		})
	})

	test('developerVelocity and teamVelocity track per-bucket score evolution and Trends UI plots Score on auto-scaled axis', () => {
		const teams = [
			{ id: 'dg_11111111', name: 'Platform', logins: ['steady'] },
			{ id: 'dg_22222222', name: 'Product', logins: ['newjoiner'] }
		]
		const prs: DashboardPr[] = [
			// steady ships consistently across both early and late weeks of a 90d window
			makePr({ number: 1, author: 'steady', title: 'feat: week 1', state: 'merged', createdAt: NOW - 80 * DAY, mergedAt: NOW - 79 * DAY, additions: 300, deletions: 40, humanReviewCount: 1, humanReviews: [{ at: NOW - 79.5 * DAY, author: 'newjoiner', state: 'APPROVED' }] }),
			makePr({ number: 2, author: 'steady', title: 'feat: recent 1', state: 'merged', createdAt: NOW - 5 * DAY, mergedAt: NOW - 4 * DAY, additions: 300, deletions: 40, humanReviewCount: 1, humanReviews: [{ at: NOW - 4.5 * DAY, author: 'newjoiner', state: 'APPROVED' }] }),
			makePr({ number: 3, author: 'steady', title: 'feat: recent 2', state: 'merged', createdAt: NOW - 2 * DAY, mergedAt: NOW - 1 * DAY, additions: 250, deletions: 30, humanReviewCount: 1, humanReviews: [{ at: NOW - 1.5 * DAY, author: 'newjoiner', state: 'APPROVED' }] }),
			// newjoiner has zero activity until the final week, then ships 3 clean PRs
			makePr({ number: 4, author: 'newjoiner', title: 'feat: ramp 1', state: 'merged', createdAt: NOW - 4 * DAY, mergedAt: NOW - 3 * DAY, additions: 350, deletions: 50, humanReviewCount: 1, humanReviews: [{ at: NOW - 3.5 * DAY, author: 'steady', state: 'APPROVED' }] }),
			makePr({ number: 5, author: 'newjoiner', title: 'feat: ramp 2', state: 'merged', createdAt: NOW - 3 * DAY, mergedAt: NOW - 2 * DAY, additions: 350, deletions: 50, humanReviewCount: 1, humanReviews: [{ at: NOW - 2.5 * DAY, author: 'steady', state: 'APPROVED' }] }),
			makePr({ number: 6, author: 'newjoiner', title: 'feat: ramp 3', state: 'merged', createdAt: NOW - 2 * DAY, mergedAt: NOW - 1 * DAY, additions: 350, deletions: 50, humanReviewCount: 1, humanReviews: [{ at: NOW - 1.5 * DAY, author: 'steady', state: 'APPROVED' }] })
		]
		const snap = makeSnapshot({ prs, lookbackDays: 90 })

		// 14d rolling score series: final bucket matches Scorecard total exactly, and newjoiner rises from 0 -> >50
		const stats14 = computeDashboardStats({
			scope: { kind: 'all' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			developerGroups: teams,
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const nj14 = stats14.developerBreakdown.find((d) => d.login === 'newjoiner')!
		const njVel14 = stats14.developerVelocity.find((v) => v.login === 'newjoiner')!
		expect(njVel14.scoreWindowDays).toBe(14)
		expect(njVel14.scores).toHaveLength(stats14.velocity.points.length)
		expect(njVel14.scores![0]).toBe(0)
		expect(njVel14.scores!.at(-1)).toBe(nj14.score.total)
		expect(njVel14.scores!.at(-1)!).toBeGreaterThan(njVel14.scores![0]!)

		// Team velocity also exposes rolling average score per bucket
		const prodVel14 = stats14.teamVelocity.find((v) => v.name === 'Product')!
		expect(prodVel14.scoreWindowDays).toBe(14)
		expect(prodVel14.avgScore).toHaveLength(stats14.velocity.points.length)
		expect(prodVel14.avgScore![0]).toBe(0)
		expect(prodVel14.avgScore!.at(-1)).toBe(nj14.score.total)

		// 90d uses weekly 7d score windows so early weeks have full coverage and show late-joiner ramp
		const stats90 = computeDashboardStats({
			scope: { kind: 'all' },
			days: 90,
			devFilter: { mode: 'all', selected: [] },
			developerGroups: teams,
			workspaces: [WS_ACME],
			snapshot: snap,
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const njVel90 = stats90.developerVelocity.find((v) => v.login === 'newjoiner')!
		const stVel90 = stats90.developerVelocity.find((v) => v.login === 'steady')!
		expect(njVel90.scoreWindowDays).toBe(7)
		expect(njVel90.scores).toHaveLength(stats90.velocity.points.length)
		expect(njVel90.scores![0]).toBe(0)
		expect(njVel90.scores!.at(-1)!).toBeGreaterThan(40)
		expect(stVel90.scores!.some((s) => s > 0)).toBe(true)

		// UI: Developer trends card switches cleanly to Score mode (auto-scaled Y-axis, hides Running total toggle)
		const page = loadPage()
		const fn = page.window
		page.run(`dashState.lbSort = 'prs'; dashState.lbScale = 'cumulative'; dashState.lbSelected = null`)
		const devCard = fn.buildTeamTrendsCard(stats90)
		fn.document.body.appendChild(devCard)
		expect(devCard.textContent).toContain('Running total')
		const scoreBtn = [...devCard.querySelectorAll('.seg button')].find((b: any) => b.textContent === 'Score')
		expect(scoreBtn).toBeDefined()
		scoreBtn.click()
		const mountedDev = fn.document.querySelector('.dash-section')
		expect(page.run('dashState.lbSort')).toBe('score')
		expect(mountedDev.textContent).toContain('Weekly score (7d window)')
		expect(mountedDev.textContent).not.toContain('Running total')
		const yLabels = [...mountedDev.querySelectorAll('svg text')]
			.map((t: any) => t.textContent)
			.filter((t: string) => /^\d+$/.test(t))
			.map(Number)
		expect(yLabels).toHaveLength(5)
		expect(yLabels[0]).toBe(0)
		expect(yLabels[4]).toBeLessThan(100)
		expect(yLabels[4]).toBeGreaterThanOrEqual(Math.max(...njVel90.scores!, ...stVel90.scores!))

		// Clustered high scores (e.g. 75-87) auto-zoom both yMin and yMax instead of squishing into 0-100
		const clusteredStats = {
			...stats90,
			developerVelocity: stats90.developerVelocity.map((v, idx) => ({
				...v,
				scores: v.scores!.map((_, i) => 76 + idx * 3 + (i % 5))
			}))
		}
		const clusteredCard = fn.buildTeamTrendsCard(clusteredStats)
		const clusteredY = [...clusteredCard.querySelectorAll('svg text')]
			.map((t: any) => t.textContent)
			.filter((t: string) => /^\d+$/.test(t))
			.map(Number)
		expect(clusteredY).toHaveLength(5)
		expect(clusteredY[0]).toBeGreaterThanOrEqual(65)
		expect(clusteredY[4]).toBeLessThanOrEqual(95)

		// UI: Teams over time card switches cleanly to Score mode (auto-scaled Y-axis, hides Running total and Per dev)
		page.run(`dashState.teamTrendSort = 'score'; dashState.teamTrendSelected = null`)
		const teamCard = fn.buildTeamComparisonTrendsCard(stats14)
		expect(teamCard.textContent).toContain('Rolling 14d avg score')
		expect(teamCard.textContent).not.toContain('Running total')
		expect(teamCard.textContent).not.toContain('Per dev')
		const teamY = [...teamCard.querySelectorAll('svg text')]
			.map((t: any) => t.textContent)
			.filter((t: string) => /^\d+$/.test(t))
			.map(Number)
		expect(teamY).toHaveLength(5)
		expect(teamY[4] - teamY[0]).toBeGreaterThanOrEqual(16)
		expect(teamY[4]).toBeLessThanOrEqual(100)

		// Team comparison table Avg score badges wire up the interactive breakdown popover
		const compCard = fn.buildTeamComparisonCard(stats14)
		const teamScoreBadges = [...compCard.querySelectorAll('.sc-score-badge')]
		expect(teamScoreBadges.length).toBeGreaterThan(0)
		expect(teamScoreBadges[0].getAttribute('role')).toBe('button')
		expect(teamScoreBadges[0].getAttribute('tabindex')).toBe('0')

		// PRs merged fold-out drawer: computeDashboardStats exposes sorted mergedPrs and Scorecard toggles the inline drawer
		const njRow = stats14.developerBreakdown.find((d) => d.login === 'newjoiner')!
		expect(Array.isArray(njRow.mergedPrs)).toBe(true)
		expect(njRow.mergedPrs!.length).toBe(njRow.prsMerged)
		expect(njRow.mergedPrs!.every((p, i, arr) => i === 0 || arr[i - 1]!.mergedAt >= p.mergedAt)).toBe(true)
		expect(njRow.mergedPrs![0]!.firstPass).toBe(true)

		page.run(`dashState.teamView = 'table'; dashState.expandedDevs.clear(); dashState.expandedMergedDevs.clear(); dashState.scTeamFilter = ''`)
		const scCard = fn.buildTeamScorecardCard(stats14)
		fn.document.body.innerHTML = ''
		fn.document.body.appendChild(scCard)
		expect(scCard.querySelector('.sc-expand-row')).toBeNull()
		const mergedBtn = scCard.querySelector('.sc-merged-btn')
		expect(mergedBtn).not.toBeNull()
		expect(mergedBtn.getAttribute('aria-expanded')).toBe('false')
		mergedBtn.click()
		const scAfterOpen = fn.document.querySelector('.dash-section')
		const expRow = scAfterOpen.querySelector('.sc-expand-row')
		expect(expRow).not.toBeNull()
		expect(expRow.textContent).toContain('First-pass')
		expect(expRow.querySelectorAll('.sc-pr-item').length).toBeGreaterThan(0)
		// Clicking again folds it closed
		scAfterOpen.querySelector('.sc-merged-btn.open').click()
		expect(fn.document.querySelector('.dash-section .sc-expand-row')).toBeNull()

		// Open PR status respects GitHub reviewDecision: 1/2 approvals (REVIEW_REQUIRED) renders as In review (1✓), not Approved
		const openDecisionPrs: DashboardPr[] = [
			makePr({
				number: 1301,
				repo: 'acme/app',
				author: 'alice',
				title: 'feat: needs second approval',
				state: 'open',
				isDraft: false,
				reviewDecision: 'REVIEW_REQUIRED',
				createdAt: NOW - DAY,
				updatedAt: NOW - HOUR,
				mergedAt: null,
				humanReviewCount: 1,
				humanReviews: [{ at: NOW - 2 * HOUR, author: 'bob', state: 'APPROVED' }]
			}),
			makePr({
				number: 1302,
				repo: 'acme/app',
				author: 'alice',
				title: 'feat: fully approved',
				state: 'open',
				isDraft: false,
				reviewDecision: 'APPROVED',
				createdAt: NOW - DAY,
				updatedAt: NOW - HOUR,
				mergedAt: null,
				humanReviewCount: 2,
				humanReviews: [
					{ at: NOW - 3 * HOUR, author: 'bob', state: 'APPROVED' },
					{ at: NOW - 2 * HOUR, author: 'carol', state: 'APPROVED' }
				]
			}),
			makePr({
				number: 1303,
				repo: 'acme/app',
				author: 'alice',
				title: 'feat: unprotected repo approval',
				state: 'open',
				isDraft: false,
				createdAt: NOW - DAY,
				updatedAt: NOW - HOUR,
				mergedAt: null,
				humanReviewCount: 1,
				humanReviews: [{ at: NOW - 2 * HOUR, author: 'bob', state: 'APPROVED' }]
			})
		]
		const openDecStats = computeDashboardStats({
			snapshot: makeSnapshot({ prs: openDecisionPrs }),
			workspaces: [WS_ACME],
			scope: { kind: 'all' },
			days: 14,
			devFilter: { mode: 'all', selected: [] },
			factoryIssues: [],
			factoryReviewedPrUrls: new Set(),
			warm: true,
			refreshing: false,
			now: NOW
		})
		const aliceOpen = openDecStats.developerBreakdown.find((d) => d.login === 'alice')!
		expect(aliceOpen.openApprovedPrs).toBe(2) // #1302 (APPROVED) + #1303 (unprotected fallback), NOT #1301 (REVIEW_REQUIRED)
		const pr1301 = aliceOpen.openPrs.find((p) => p.number === 1301)!
		const pr1302 = aliceOpen.openPrs.find((p) => p.number === 1302)!
		const pr1303 = aliceOpen.openPrs.find((p) => p.number === 1303)!
		expect(pr1301.status).toBe('needs-review')
		expect(pr1301.approvalCount).toBe(1)
		expect(pr1302.status).toBe('approved')
		expect(pr1302.approvalCount).toBe(2)
		expect(pr1303.status).toBe('approved')
		expect(pr1303.approvalCount).toBe(1)

		const item1301 = fn.renderOpenPrItem(pr1301)
		const pill1301 = item1301.querySelector('.sc-pr-status')
		expect(pill1301.textContent).toBe('In review (1✓)')
		expect(pill1301.className).toContain('needs-review')
		expect(pill1301.className).not.toContain('approved')

		const item1302 = fn.renderOpenPrItem(pr1302)
		const pill1302 = item1302.querySelector('.sc-pr-status')
		expect(pill1302.textContent).toBe('Approved')
		expect(pill1302.className).toContain('approved')
	})
})
