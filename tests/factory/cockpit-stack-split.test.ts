import { describe, expect, test } from 'bun:test'
import { type CockpitFactoryIssue, type CockpitPr, type CockpitResponse, type CockpitT3Thread, type WorkItem } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'

const now = Date.now()
const HOUR = 3600_000

/** An open PR on acme/api that names TEAM-5, approved and clean unless the parts say otherwise. */
function pr(number: number, headRef: string, baseRef: string, parts: Partial<CockpitPr> = {}): CockpitPr {
	return {
		repo: 'acme/api',
		defaultBranch: 'main',
		number,
		url: `https://github.com/acme/api/pull/${number}`,
		title: `TEAM-5: layer ${number}`,
		bodyExcerpt: '',
		state: 'open',
		isDraft: false,
		baseRef,
		headRef,
		headOid: String(number).padStart(40, '0'),
		createdAt: now - 10 * HOUR + number * 60_000,
		updatedAt: now - HOUR,
		mergedAt: null,
		reviewDecision: 'APPROVED',
		mergeStateStatus: 'CLEAN',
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
		approvedBy: [{ login: 'rev-a', at: now - 2 * HOUR }],
		approvalComments: [],
		changesRequestedBy: [],
		dismissedApprovals: [],
		unresolvedHumanThreads: 0,
		latestHumanComment: null,
		linearIds: ['TEAM-5'],
		mentionedLinearIds: [],
		...parts
	}
}

const inReview = { reviewDecision: 'REVIEW_REQUIRED' as const, mergeStateStatus: 'BLOCKED', approvedBy: [], requestedReviewers: ['rev-b'] }

function thread(threadId: string, branch: string, running: boolean): CockpitT3Thread {
	return {
		threadId,
		environmentId: 'env-local',
		environmentLabel: 'Local',
		isLocal: true,
		projectId: 'proj-api',
		repo: 'acme/api',
		title: `Work on ${branch}`,
		branch,
		status: running ? 'running' : 'idle',
		running,
		settled: false,
		snoozed: false,
		pinned: false,
		blockedOnThreadWait: false,
		pendingBackgroundTasks: 0,
		pendingRequestCount: 0,
		latestRunRequestedAt: now - 60_000,
		lastAssistantExcerpt: null,
		createdAt: now - 2 * HOUR,
		updatedAt: now - 60_000,
		link: `https://app.t3.codes/threads/env-local/${threadId}`,
		pullRequests: []
	}
}

/** A factory build issue, as the service lists it; its id is its thread's. */
function factoryIssue(id: string, title: string, prUrl: string | null): CockpitFactoryIssue {
	return {
		id,
		repo: 'acme/api',
		title,
		pipeline: 'build',
		stage: 'implement',
		prUrl,
		prStackUrls: [],
		needsYou: false,
		running: false,
		actionLabel: null,
		openDecisionIds: [],
		pendingReviewRoundIds: [],
		hasMergeDecision: false,
		mergeGateHeld: true,
		updatedAt: now - HOUR
	}
}

function join(
	openPrs: CockpitPr[],
	opts: { mergedPrs?: CockpitPr[]; threads?: CockpitT3Thread[]; previousPrs?: CockpitPr[]; factoryIssues?: CockpitFactoryIssue[] } = {}
): CockpitResponse {
	return joinCockpit({
		scope: { kind: 'all' },
		workspaces: [],
		github: {
			ok: true,
			fetchedAt: now,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			reviewsTruncated: false,
			openPrs,
			mergedPrs: opts.mergedPrs ?? [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		},
		linear: {
			ok: true,
			connected: true,
			fetchedAt: now,
			error: null,
			notificationsError: null,
			viewerId: 'v1',
			viewer: 'person-0',
			teams: [{ id: 't1', key: 'TEAM', name: 'Core', states: [] }],
			issues: [
				{
					id: 'lin-5',
					identifier: 'TEAM-5',
					teamKey: 'TEAM',
					title: 'Data export by order date',
					url: 'https://linear.app/acme/issue/TEAM-5',
					stateName: 'In Progress',
					stateType: 'started',
					priority: 'High',
					project: null,
					labels: [],
					assigneeName: null,
					assignedToMe: true,
					updatedAt: now - HOUR,
					linkedPrUrls: [],
					blockedBy: []
				}
			],
			notifications: []
		},
		t3: opts.threads
			? {
					ok: true,
					fetchedAt: now,
					error: null,
					environments: [{ id: 'env-local', label: 'Local', local: true, reachable: true, error: null }],
					threads: opts.threads
				}
			: null,
		factoryIssues: opts.factoryIssues ?? [],
		reviewSkips: new Set(),
		unconfiguredReviewRepos: [],
		ackedIds: new Set(),
		snoozes: [],
		agentgate: null,
		digestEnabled: false,
		cold: false,
		refreshing: false,
		previousPrs: new Map((opts.previousPrs ?? []).map((p) => [`pr:${p.repo}#${p.number}`, p])),
		now
	} as Parameters<typeof joinCockpit>[0])
}

const rows = (r: CockpitResponse): WorkItem[] => [...r.buckets.react, ...r.buckets.wrapup, ...r.buckets.motion, ...r.buckets.waiting, ...r.buckets.pickup]
const row = (r: CockpitResponse, key: string) => rows(r).find((i) => i.key === key)
const numbers = (item: WorkItem | undefined) => item?.prs.map((p) => p.number)

describe('a ready row splits off the stack above it that still waits on review', () => {
	// main <- #10 ready <- #11 approved <- #12 in review <- #13 in review
	const ready = pr(10, 't3/export-date', 'main')
	const approved = pr(11, 't3/export-configs', 't3/export-date')
	const review = pr(12, 't3/export-dialog', 't3/export-configs', inReview)
	const reviewTop = pr(13, 't3/export-helpers', 't3/export-dialog', inReview)

	test('a queued PR stays in motion with no duplicate Merge or reviewer nudge', () => {
		const item = rows(join([{ ...ready, isInMergeQueue: true }]))[0]!
		expect(item).toMatchObject({ bucket: 'motion', nextStep: 'In merge queue (#10)', mergeReadyPr: null, waitingOn: null })
		expect(item.reasons).not.toContain('ready-to-merge')
	})

	test('a ready PR stays behind its own Factory decision or changed head, never another repo’s gate', () => {
		const gate = factoryIssue('api', 'TEAM-5', ready.url)
		const decision = { ...gate, hasMergeDecision: true, openDecisionIds: ['d1'], actionLabel: 'Approve merge' }
		const blocked = rows(join([ready], { factoryIssues: [decision] }))[0]!
		expect(blocked.mergeReadyPr).toBeNull()
		expect(blocked.prs[0]).toMatchObject({ mergeReadiness: 'blocked', factoryMergeHeld: true })
		expect(blocked.reasons).toEqual(['factory-decision'])
		expect(blocked.nextStep).toBe('Approve merge')
		const old = { ...gate, mergeGateHeld: false, mergeGateHead: 'a'.repeat(40) }
		const changed = rows(join([ready], { factoryIssues: [old] }))[0]!
		expect(changed.mergeReadyPr).toBeNull()
		expect(changed.nextStep).toContain('Factory')
		const web = { ...ready, repo: 'acme/web', url: 'https://github.com/acme/web/pull/10' }
		const shared = rows(join([ready, web], { factoryIssues: [decision] }))[0]!
		expect(shared.mergeReadyPr).toMatchObject({ repo: 'acme/web', number: 10, factoryMergeHeld: false })
	})

	test('a changes request still needs action even when GitHub provides no reviewer name', () => {
		const item = rows(join([{ ...ready, reviewDecision: 'CHANGES_REQUESTED' }, review]))[0]!
		expect(item.mergeReadyPr).toBeNull()
		expect(item.reasons).toContain('changes-requested')
		expect(item.nextStep).toContain('#10')
	})

	test('the in-review PR over an approved one starts a row in Waiting on others, and the one above it comes along', () => {
		const r = join([ready, approved, review, reviewTop])

		const readyRow = row(r, 'linear:TEAM-5')!
		expect(readyRow.bucket).toBe('react')
		expect(readyRow.mergeReadyPr?.number).toBe(10)
		expect(numbers(readyRow)).toEqual([10, 11])
		expect(readyRow.splitRows.map((s) => ({ rowKey: s.rowKey, prs: s.prs.map((p) => p.number) }))).toEqual([
			{ rowKey: 'pr:acme/api#12', prs: [12, 13] }
		])
		expect(readyRow.stackedOn).toBeNull()

		const waiting = row(r, 'pr:acme/api#12')!
		expect(waiting.bucket).toBe('waiting')
		expect(numbers(waiting)).toEqual([12, 13])
		expect(waiting.linear?.identifier).toBe('TEAM-5')
		expect(waiting.title).toBe('TEAM-5: layer 12')
		expect(waiting.stackedOn).toMatchObject({ number: 11, state: 'approved', rowKey: 'linear:TEAM-5' })
		// Its base is approved, so it waits on its own reviewer, not on the base PR.
		expect(waiting.waitingOn?.reason).toBe('Waiting on rev-b')
		expect(waiting.missingLinear).toBeNull()
		expect(r.counts.waiting).toBe(1)
	})

	test('each in-review child of an approved PR gets its own row', () => {
		const sibling = pr(14, 't3/export-csv', 't3/export-configs', inReview)
		const r = join([ready, approved, review, sibling])

		expect(row(r, 'linear:TEAM-5')!.splitRows.map((s) => s.rowKey)).toEqual(['pr:acme/api#12', 'pr:acme/api#14'])
		expect(numbers(row(r, 'pr:acme/api#12'))).toEqual([12])
		expect(numbers(row(r, 'pr:acme/api#14'))).toEqual([14])
		expect(row(r, 'pr:acme/api#14')!.stackedOn).toMatchObject({ number: 11, state: 'approved' })
	})

	test('a stack with nothing ready stays one row', () => {
		const base = pr(20, 't3/a', 'main', inReview)
		const top = pr(21, 't3/b', 't3/a', inReview)
		const r = join([base, top])

		const only = row(r, 'linear:TEAM-5')!
		expect(numbers(only)).toEqual([20, 21])
		expect(only.splitRows).toEqual([])
		expect(row(r, 'pr:acme/api#21')).toBeUndefined()
	})

	test('an in-review PR over one that needs a fix stays on the ready row', () => {
		const fix = pr(11, 't3/export-configs', 't3/export-date', { reviewDecision: 'CHANGES_REQUESTED', changesRequestedBy: ['rev-a'] })
		const r = join([ready, fix, review])

		expect(numbers(row(r, 'linear:TEAM-5'))).toEqual([10, 11, 12])
		expect(row(r, 'linear:TEAM-5')!.splitRows).toEqual([])
	})

	test('a thread on a moved branch moves with it, and its run puts that row under Running', () => {
		const r = join([ready, approved, review], { threads: [thread('th-ready', 't3/export-date', false), thread('th-dialog', 't3/export-dialog', true)] })

		const readyRow = row(r, 'linear:TEAM-5')!
		expect(readyRow.bucket).toBe('react')
		expect(readyRow.threads.map((t) => t.threadId)).toEqual(['th-ready'])
		const moved = row(r, 'pr:acme/api#12')!
		expect(moved.threads.map((t) => t.threadId)).toEqual(['th-dialog'])
		expect(moved.bucket).toBe('motion')
		expect(readyRow.splitRows[0]!.prs[0]!.threadId).toBe('th-dialog')
	})

	test('a factory issue on a moved PR moves with it, and the ready row keeps its plain Merge', () => {
		const r = join([ready, approved, review], {
			threads: [thread('th-dialog', 't3/export-dialog', false)],
			factoryIssues: [factoryIssue('th-dialog', 'TEAM-5: Data export by order date', review.url)]
		})

		const readyRow = row(r, 'linear:TEAM-5')!
		expect(readyRow.factoryIssueId).toBeNull()
		expect(readyRow.mergeReadyPr).toMatchObject({ number: 10, factoryMergeHeld: false })
		expect(row(r, 'pr:acme/api#12')!.factoryIssueId).toBe('th-dialog')
	})
})

describe('a factory issue handed over from a thread', () => {
	test('with no PR or Linear id on record, it joins the row its thread works on instead of starting another', () => {
		const base = pr(40, 't3/a', 'main', inReview)
		const r = join([base], {
			threads: [thread('th-a', 't3/a', true)],
			factoryIssues: [factoryIssue('th-a', 'Explore the export', null)]
		})

		expect(row(r, 'factory:th-a')).toBeUndefined()
		expect(row(r, 'linear:TEAM-5')!.factoryIssueId).toBe('th-a')
	})
})

describe('a row whose base merged is tagged as stacked on it', () => {
	const merged = pr(30, 't3/export-date', 'main', { state: 'merged', mergedAt: now - HOUR, createdAt: now - 9 * HOUR })

	test('the base it still targets', () => {
		const child = pr(31, 't3/export-configs', 't3/export-date')
		const r = join([child], { mergedPrs: [merged] })
		expect(row(r, 'linear:TEAM-5')!.stackedOn).toMatchObject({ number: 30, state: 'merged', rowKey: null })
	})

	test('the base the last snapshot named, after GitHub moved the PR onto main', () => {
		const child = pr(31, 't3/export-configs', 'main', { createdAt: now - 30 * HOUR })
		const before = { ...child, baseRef: 't3/export-date' }
		const r = join([child], { mergedPrs: [merged], previousPrs: [before] })
		expect(row(r, 'linear:TEAM-5')!.stackedOn).toMatchObject({ number: 30, state: 'merged' })
	})

	test('with no snapshot, a PR of the same issue that merged while this one was open', () => {
		const child = pr(31, 't3/export-configs', 'main', { createdAt: now - 5 * HOUR })
		expect(row(join([child], { mergedPrs: [merged] }), 'linear:TEAM-5')!.stackedOn).toMatchObject({ number: 30 })

		const later = pr(31, 't3/export-configs', 'main', { createdAt: now - 30 * 60_000 })
		expect(row(join([later], { mergedPrs: [merged] }), 'linear:TEAM-5')!.stackedOn).toBeNull()
	})
})
