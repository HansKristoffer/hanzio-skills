import { afterEach, describe, expect, test } from 'bun:test'
import { DASHBOARD_LINEAR_ISSUES_QUERY, DASHBOARD_LINEAR_USERS_QUERY } from '../../.claude/skills/factory/app/dashboard-sources.ts'
import {
	classifyIssueType,
	classifyReviewComment,
	computeDashboardStats,
	DASHBOARD_SNAPSHOT_VERSION,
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
		expect(globalStats.developerBreakdown.map((d) => d.login)).toEqual(['alice-gh', 'hans', 'bob'])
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
					reviewsDone: 2, reviewRounds: 2, issuesCompleted: 2, medianLeadTimeMs: 8 * HOUR, medianReviewTimeMs: 4 * HOUR, medianPrLines: 80,
					firstPassApprovedPct: 100, avgCommentsPerPr: 0.5, medianReviewResponseMs: 4 * HOUR, reviewCommentsTotal: 4, reviewCommentsActedOnPct: 75,
					reviewCommentsIgnored: 1, additions: 120, deletions: 40, createdAdditions: 120, createdDeletions: 40, inReviewAdditions: 120, inReviewDeletions: 40
				},
				{
					login: 'bob', name: 'Bob', isMe: false, prsCreated: 2, prsMerged: 1, mergedAdditions: 80, mergedDeletions: 20, mergedLines: 100,
					reviewsDone: 1, reviewRounds: 1, issuesCompleted: 1, medianLeadTimeMs: 14 * HOUR, medianReviewTimeMs: 8 * HOUR, medianPrLines: 100,
					firstPassApprovedPct: 50, avgCommentsPerPr: 2.0, medianReviewResponseMs: 9 * HOUR, reviewCommentsTotal: 2, reviewCommentsActedOnPct: 50,
					reviewCommentsIgnored: 1, additions: 80, deletions: 20, createdAdditions: 80, createdDeletions: 20, inReviewAdditions: 80, inReviewDeletions: 20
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

		// Team scorecard renders sortable columns including Acted on
		const scorecard = fn.buildTeamScorecardCard(sample)
		expect(scorecard.textContent).toContain('Developer scorecard')
		expect(scorecard.textContent).toContain('Acted on')
		expect(scorecard.textContent).toContain('75%')
		expect(scorecard.textContent).toContain('1 ign / 4')

		// Its view tabs swap the mounted card in place, from the table view and back to it
		fn.document.body.appendChild(scorecard)
		const mounted = () => fn.document.querySelector('.dash-section')
		const tab = (label: string) => mounted().querySelectorAll('.seg button').find((b: any) => b.textContent === label)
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
