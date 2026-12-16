// How the Cockpit reads GitHub and Linear: the requests it sends, what it does when one fails, and what the
// page keeps showing. Against the fake `gh` and the fake Linear, which refuses a query over Linear's complexity limit.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchGitHubCockpitSnapshot, fetchLinearCockpitSnapshot, startLinearCockpitPrefetch } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { fakeLinearServer, LINEAR_MAX_COMPLEXITY, linearComplexity } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { FAKE_GH, scratchRepo, setup, tempDir, type Harness } from './fixtures/harness.ts'
import { linearRequest } from '../../.claude/skills/factory/app/intake.ts'

const empty = { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } } }

function prNode(number: number, over: Record<string, unknown> = {}) {
	return {
		repository: {
			nameWithOwner: 'acme/app',
			defaultBranchRef: { name: 'main' },
			squashMergeAllowed: true,
			mergeCommitAllowed: false,
			rebaseMergeAllowed: false,
			deleteBranchOnMerge: true,
			viewerDefaultMergeMethod: 'SQUASH'
		},
		number,
		title: `PR ${number}`,
		url: `https://github.com/acme/app/pull/${number}`,
		body: '',
		state: 'OPEN',
		isDraft: false,
		createdAt: '2026-12-02T08:00:00Z',
		updatedAt: '2026-12-02T09:00:00Z',
		baseRefName: 'main',
		headRefName: `feat/pr-${number}`,
		headRefOid: String(number % 10).repeat(40),
		reviewDecision: 'REVIEW_REQUIRED',
		mergeable: 'MERGEABLE',
		mergeStateStatus: 'BLOCKED',
		isInMergeQueue: false,
		viewerCanUpdateBranch: false,
		autoMergeRequest: null,
		reviewRequests: { nodes: [] },
		latestOpinionatedReviews: { nodes: [] },
		reviews: { nodes: [] },
		reviewThreads: { nodes: [] },
		commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
		...over
	}
}

const openReply = (nodes: unknown[]) => ({
	out: { data: { rateLimit: { cost: 1, remaining: 4700, resetAt: '2026-12-02T13:00:00Z' }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }
})

describe('the Cockpit reads GitHub', () => {
	let dir: string
	beforeEach(() => {
		dir = tempDir('cockpit-sync-')
		writeFileSync(join(dir, 'gh.log'), '')
		process.env.FACTORY_GH = FAKE_GH
		process.env.FAKE_GH_LOG = join(dir, 'gh.log')
		process.env.FAKE_GH_REPLY = join(dir, 'reply.json')
		// A call GitHub failed in passing fails at once, unless a test asks for retries.
		process.env.FACTORY_GH_RETRY_MS = ''
		delete process.env.FAKE_GH_PR
	})
	afterEach(() => {
		process.env.FACTORY_GH = FAKE_GH
		delete process.env.FACTORY_GH_RETRY_MS
		rmSync(dir, { recursive: true, force: true })
	})

	const replies = (value: Record<string, { code?: number; out?: unknown; err?: string }>) =>
		writeFileSync(join(dir, 'reply.json'), JSON.stringify({ 'cockpit-merged': empty, 'cockpit-mentions': empty, 'cockpit-given': empty, 'cockpit-reviews-direct': empty, ...value }))
	const queries = () =>
		readFileSync(join(dir, 'gh.log'), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => (JSON.parse(line).args as string[]).find((a) => a.startsWith('query=')) ?? '')
	const detailCalls = () => queries().filter((q) => q.includes('nodes(ids:') || q.includes('pr0: node(id:'))
	const sync = (over: Partial<Parameters<typeof fetchGitHubCockpitSnapshot>[0]> = {}) =>
		fetchGitHubCockpitSnapshot({ trackedRepos: ['acme/app'], reviewTeamConfigs: [], knownTeamKeys: ['TEAM'], viewerLogin: 'person-0', ...over })

	test('lists the open pull requests lightly and reads their details by id, ten per request', async () => {
		replies({ 'cockpit-open': openReply(Array.from({ length: 12 }, (_, i) => prNode(101 + i))) })

		const snap = await sync()

		expect(snap).toMatchObject({ ok: true, error: null, rateRemaining: 4700 })
		expect(snap.openPrs.map((p) => p.number)).toEqual(Array.from({ length: 12 }, (_, i) => 101 + i))
		expect(snap.openPrs.every((p) => !!p.nodeId)).toBe(true)
		// The list asks for nothing GitHub works out per pull request; that is what made one page take 7 to 9 s.
		const list = queries().find((q) => q.includes('is:pr is:open author:@me') || (q.includes('search(') && q.includes('id number')))!
		expect(list).not.toContain('mergeStateStatus')
		expect(list).not.toContain('statusCheckRollup')
		const idsPerCall = detailCalls().map((q) => (q.match(/node\(id: "PR_[^"]+"/g) ?? []).length)
		expect(idsPerCall.sort()).toEqual([10, 2].sort())
	})

	test('batches only unresolved current threads and keeps just the affected PR stale when comments are missing', async () => {
		const threads = [{ id: 'thread_1' }, { id: 'thread_2', isResolved: true }, { id: 'thread_3', isOutdated: true }]
		const open = (title: string) => openReply([prNode(101, { reviewThreads: { nodes: threads } }), prNode(102, { title })])
		const reply = { author: { login: 'person-1', __typename: 'User' }, createdAt: '2026-12-02T09:00:00Z', body: 'Please fix' }
		replies({
			'cockpit-open': open('before'),
			'thread-comments': { out: { data: { rateLimit: { remaining: 4200 }, nodes: [{ id: 'thread_1', comments: { nodes: [reply] } }] } } }
		})
		const first = await sync()
		expect(first.rateRemaining).toBe(4200)
		expect(first.openPrs[0]?.unresolvedHumanThreads).toBe(1)
		expect(first.openPrs[0]?.latestOpenThread?.excerpt).toBe('Please fix')
		const calls = detailCalls()
		expect(calls).toHaveLength(2)
		expect(calls[0]).not.toContain('comments(last: 1)')
		expect(calls[1]).toContain('nodes(ids: ["thread_1"])')
		expect(calls[1]).toContain('comments(last: 1)')

		replies({ 'cockpit-open': open('after'), 'thread-comments': { out: { data: { nodes: [null] } } } })
		const next = await sync({ previous: first })
		expect(next.error).toContain('GitHub omitted review comments')
		expect(next.openPrs[0]).toMatchObject({ stale: true, unresolvedHumanThreads: 1 })
		expect(next.openPrs[1]?.title).toBe('after')
	})

	test('starts the details from the last sync and drops a pull request that closed since', async () => {
		replies({ 'cockpit-open': openReply([prNode(101), prNode(102)]) })
		const first = await sync()
		writeFileSync(join(dir, 'gh.log'), '')

		// #102 closed and #103 opened since the last sync.
		replies({ 'cockpit-open': openReply([prNode(101, { title: 'PR 101, pushed again' }), prNode(103)]) })
		const second = await sync({ previous: first })

		expect(second.openPrs.map((p) => [p.number, p.title])).toEqual([
			[101, 'PR 101, pushed again'],
			[103, 'PR 103']
		])
		// One request for the two known at the last sync, one for the new one.
		expect(detailCalls()).toHaveLength(2)
	})

	test('a pull request that closed between the list and its details is not open work', async () => {
		const closed = prNode(102, { state: 'CLOSED' })
		replies({ 'cockpit-open': openReply([prNode(101), closed]) })

		const snap = await sync()

		expect(snap.openPrs.map((p) => p.number)).toEqual([101])
	})

	test('retries a call GitHub failed in passing, and the sync is whole', async () => {
		replies({ 'cockpit-open': openReply([prNode(101)]) })
		// Fails each call once with GitHub's gateway error, then hands over to the fake gh.
		const flaky = join(dir, 'flaky-gh')
		writeFileSync(
			flaky,
			`#!/bin/sh\nmark="${dir}/failed-$(printf '%s' "$*" | cksum | cut -d' ' -f1)"\nif [ ! -e "$mark" ]; then : > "$mark"; echo "gh: HTTP 502" >&2; exit 1; fi\nexec bun "${FAKE_GH}" "$@"\n`
		)
		chmodSync(flaky, 0o755)
		process.env.FACTORY_GH = flaky

		process.env.FACTORY_GH_RETRY_MS = '0'
		const snap = await sync()

		expect(snap).toMatchObject({ ok: true, error: null })
		expect(snap.openPrs.map((p) => p.number)).toEqual([101])
	})

	test('when the details fail, the pull requests stay as the last sync read them', async () => {
		replies({ 'cockpit-open': openReply([prNode(101, { title: 'as read last time' })]) })
		const first = await sync()

		replies({ 'cockpit-open': openReply([prNode(101, { title: 'changed since' })]), 'cockpit-pr-details': { code: 1, err: 'gh: HTTP 502' } })
		const second = await sync({ previous: first })

		expect(second.ok).toBe(true)
		expect(second.error).toBe('some open PRs kept from the last sync (gh: HTTP 502)')
		expect(second.openPrs.map((p) => p.title)).toEqual(['as read last time'])
		expect(second.openPrs[0]?.stale).toBe(true)
	})

	test('a missing detail node marks just that PR stale, while a closed search hit is discarded', async () => {
		const prs = [prNode(101, { id: 'NODE_101' }), prNode(102, { id: 'NODE_102' })]
		replies({ 'cockpit-open': openReply(prs) })
		const first = await sync()
		const closed = prNode(200, {
			state: 'MERGED', author: { login: 'other' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'person-0' } }] }
		})
		replies({
			'cockpit-open': openReply(prs),
			'cockpit-pr-details': { out: { data: { pr0: null, pr1: prs[1] } } },
			'cockpit-reviews-direct': openReply([closed])
		})
		const second = await sync({ previous: first })
		expect(second.error).toContain('some open PRs')
		expect(second.openPrs.map((p) => [p.number, !!p.stale])).toEqual([[101, true], [102, false]])
		expect(second.reviewHits).toEqual([])
	})

	test('uses every workflow and the aggregate for checks before the last page', async () => {
		const run = (name: string, conclusion: string, oid = '1'.repeat(40)) => ({
			name: 'test', status: 'COMPLETED', conclusion, isRequired: true,
			checkSuite: { commit: { oid }, repository: { nameWithOwner: 'acme/app' }, workflowRun: { workflow: { name } } }
		})
		const withChecks = (number: number, nodes: unknown[], hasPreviousPage: boolean) => prNode(number, {
			commits: { nodes: [{ commit: { oid: String(number % 10).repeat(40), statusCheckRollup: { state: 'FAILURE', contexts: { pageInfo: { hasPreviousPage }, nodes } } } }] }
		})
		replies({
			'cockpit-open': openReply([
				withChecks(101, [run('API', 'FAILURE'), run('Web', 'SUCCESS')], false),
				withChecks(102, [run('Web', 'SUCCESS', '2'.repeat(40))], true)
			])
		})
		const snap = await sync()
		expect(detailCalls()[0]).toContain('hasPreviousPage')
		expect(detailCalls()[0]).toContain('workflowRun')
		for (const pr of snap.openPrs) expect(detailCalls()[0]?.split(`isRequired(pullRequestId: "${pr.nodeId}")`)).toHaveLength(3)
		expect(snap.openPrs[0]?.failingChecks).toEqual(['test'])
		expect(snap.openPrs[1]?.ci?.incomplete).toBe('Partial check list')
		expect(snap.openPrs.map((p) => p.checksState)).toEqual(['failing', 'failing'])
	})

	test('a list that fails beside the open pull requests is kept from the last sync and named', async () => {
		const merged = { ...prNode(90), state: 'MERGED', mergedAt: new Date().toISOString() }
		replies({ 'cockpit-open': openReply([prNode(101)]), 'cockpit-merged': openReply([merged]) })
		const first = await sync()
		expect(first.mergedPrs.map((p) => p.number)).toEqual([90])

		replies({ 'cockpit-open': openReply([prNode(101)]), 'cockpit-merged': { code: 1, err: 'gh: HTTP 504' }, 'cockpit-reviews-direct': { code: 1, err: 'gh: HTTP 504' } })
		const second = await sync({ previous: first })

		expect(second.ok).toBe(true)
		expect(second.error).toBe('merged PRs, review requests kept from the last sync (gh: HTTP 504)')
		expect(second.mergedPrs.map((p) => p.number)).toEqual([90])
		expect(second.reviewsFetchedAt).toBe(first.fetchedAt)
		expect(second.openPrs.map((p) => p.number)).toEqual([101])
	})

	test('reads a tag in a conversation comment on his own open PR, from people only', async () => {
		const comments = {
			nodes: [
				{ id: 'IC_1', url: 'https://github.com/acme/app/pull/101#c1', createdAt: '2026-12-02T09:10:00Z', body: '@person-0 one question', author: { login: 'ana', __typename: 'User' } },
				{ id: 'IC_2', url: 'https://github.com/acme/app/pull/101#c2', createdAt: '2026-12-02T09:11:00Z', body: 'no tag here', author: { login: 'ana', __typename: 'User' } },
				{ id: 'IC_3', url: 'https://github.com/acme/app/pull/101#c3', createdAt: '2026-12-02T09:12:00Z', body: '@person-0 preview is up', author: { login: 'preview-bot', __typename: 'Bot' } }
			]
		}
		replies({ 'cockpit-open': openReply([prNode(101, { comments })]) })
		const snap = await sync()
		expect(snap.openPrs[0]!.mentionComments).toEqual([
			{ id: 'IC_1', login: 'ana', at: Date.parse('2026-12-02T09:10:00Z'), excerpt: '@person-0 one question', url: 'https://github.com/acme/app/pull/101#c1' }
		])
		expect(detailCalls()[0]).toContain('comments(last: 20)')
	})

	describe('the notifications the Following reads', () => {
		const T = Date.parse('2026-12-03T12:00:00Z')
		const notificationPaths = () =>
			readFileSync(join(dir, 'gh.log'), 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line).args as string[])
				.filter((args) => args[0] === 'api' && String(args[1]).startsWith('notifications'))
				.map((args) => args[1]!)
		const sinceOf = (path: string) => Date.parse(decodeURIComponent(new URL(`https://x/${path}`).searchParams.get('since') ?? ''))
		const thread = {
			__typename: 'Issue',
			id: 'I_kwDO7',
			number: 7,
			title: 'A question',
			url: 'https://github.com/acme/app/issues/7',
			issueState: 'OPEN',
			closedAt: null,
			updatedAt: '2026-12-03T11:00:00Z',
			viewerSubscription: 'SUBSCRIBED',
			author: { login: 'ana', __typename: 'User' },
			repository: { nameWithOwner: 'acme/app' },
			comments: { nodes: [{ id: 'IC_7', url: 'https://github.com/acme/app/issues/7#c', createdAt: '2026-12-03T11:00:00Z', lastEditedAt: null, body: '@person-0 thoughts?', author: { login: 'ana', __typename: 'User' } }] },
			issueTimeline: { nodes: [] }
		}
		const mention = { reason: 'mention', updated_at: '2026-12-03T11:00:00Z', subject: { type: 'Issue', url: 'https://api.github.com/repos/acme/app/issues/7' } }

		test('the first read looks 14 days back and starts its threads seen; the next asks since the last read', async () => {
			replies({ 'cockpit-open': openReply([]), 'cockpit-notifications': { out: [mention] }, 'cockpit-follow-details': { out: { data: { nodes: [thread] } } } })
			const first = await sync({ now: () => T })
			expect(first).toMatchObject({ ok: true, error: null, notificationsReadAt: T })
			expect(first.followCandidates).toMatchObject([{ alias: 'issue:acme/app#7', via: 'mentioned', startSeen: true }])
			expect(first.followed!.map((t) => t.alias)).toEqual(['issue:acme/app#7'])
			const firstPaths = notificationPaths()
			expect(firstPaths).toHaveLength(1)
			expect(firstPaths[0]).toContain('participating=true')
			expect(firstPaths[0]).toContain('all=true')
			expect(sinceOf(firstPaths[0]!)).toBe(T - 14 * 24 * 60 * 60 * 1000)

			const second = await sync({ now: () => T + 120_000, previous: first, follows: [{ alias: 'issue:acme/app#7', nodeId: 'I_kwDO7', url: thread.url }] })
			const paths = notificationPaths()
			expect(paths).toHaveLength(2)
			expect(sinceOf(paths[1]!)).toBe(T - 60_000)
			expect(second.notificationsReadAt).toBe(T + 120_000)
			// A later read's threads start unseen-from-zero: a tag on them shows.
			expect(second.followCandidates).toEqual([])
		})

		test('notifications failing keeps the last follows and names them in error', async () => {
			replies({ 'cockpit-open': openReply([]), 'cockpit-notifications': { out: [mention] }, 'cockpit-follow-details': { out: { data: { nodes: [thread] } } } })
			const first = await sync({ now: () => T })
			replies({ 'cockpit-open': openReply([]), 'cockpit-notifications': { code: 1, err: 'gh: Not Found (HTTP 404)' }, 'cockpit-follow-details': { out: { data: { nodes: [] } } } })
			const second = await sync({ now: () => T + 120_000, previous: first })
			expect(second.ok).toBe(true)
			expect(second.error).toBe('followed threads kept from the last sync (gh: Not Found (HTTP 404))')
			expect(second.followed).toEqual(first.followed)
			// No candidates at all: the service writes no follows from a read that failed.
			expect(second.followCandidates).toBeUndefined()
			expect(second.notificationsReadAt).toBe(T)
		})

		test('a read that stops at its page limit says so', async () => {
			const page = Array.from({ length: 50 }, (_, i) => ({ ...mention, subject: { type: 'Issue', url: `https://api.github.com/repos/acme/app/issues/${1000 + i}` } }))
			replies({ 'cockpit-open': openReply([]), 'cockpit-notifications': { out: page } })
			const later = await sync({ now: () => T, previous: { ...(await sync({ now: () => T - 120_000 })), notificationsReadAt: T - 120_000 } })
			expect(notificationPaths().slice(-3).map((p) => new URL(`https://x/${p}`).searchParams.get('page'))).toEqual(['1', '2', '3'])
			expect(later.error).toBe('notifications stopped at their page limit; the oldest were not read')
		})
	})

	test('finds review requests to the viewer\'s teams with no team configured', async () => {
		const reviewNode = (number: number, reviewers: Record<string, string>[]) =>
			prNode(number, { author: { login: 'person-1' }, reviewRequests: { nodes: reviewers.map((r) => ({ asCodeOwner: false, requestedReviewer: r })) } })
		const reviews = (nodes: unknown[]) => ({ out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: nodes.length, nodes } } } })
		const direct = reviewNode(201, [{ login: 'person-0' }])
		replies({
			'cockpit-open': openReply([]),
			'cockpit-reviews-direct': reviews([direct]),
			// The broad search also returns the direct request; it stays direct.
			'cockpit-reviews-any': reviews([direct, reviewNode(202, [{ slug: 'Platform' }]), reviewNode(203, [])])
		})

		const snap = await sync({ reviewTeamConfigs: [] })

		expect(snap.error).toBeNull()
		expect(snap.reviewHits.map((h) => [h.number, h.via])).toEqual([
			[201, 'direct'],
			[202, 'team:platform'],
			[203, 'team:your-team']
		])
		expect(queries().filter((q) => q.includes('reviewRequests(')).length).toBe(2)
	})

	test('only a live handoff from a delegating team to its member is an optional pick, and a later approval retires it', async () => {
		const teams = [{ slug: 'platform', reviewRequestDelegationEnabled: true, members: { nodes: [{ login: 'Person-2' }] } }]
		const org = { login: 'Acme', teams: { nodes: teams } }
		const membership = { out: { data: { viewer: { organizations: { nodes: [org] } } } } }
		const event = (requestedReviewer: object, removed = false, seconds = 0) => ({
			__typename: removed ? 'ReviewRequestRemovedEvent' : 'ReviewRequestedEvent',
			actor: { login: 'person-1' }, createdAt: `2026-12-15T12:45:0${seconds}Z`, requestedReviewer
		})
		const team = { slug: 'platform' }
		const reviewer = { login: 'person-2' }
		const request = (...users: object[]) => ({ nodes: users.map((requestedReviewer) => ({ requestedReviewer })) })
		const pick = (n: number, over = {}) => prNode(n, {
			id: 'PR_' + n, author: { login: 'person-1' }, reviewRequests: request(reviewer),
			timelineItems: { nodes: [event(team), event(team, true), event(reviewer)] }, ...over
		})
		const direct = pick(2, { reviewRequests: request(reviewer, { login: 'person-0' }) })
		const nodes = [
			pick(1), direct, pick(3, { reviewDecision: 'CHANGES_REQUESTED' }), pick(4, { isDraft: true }),
			pick(5, { reviewRequests: request({ login: 'another' }) }), pick(6, { author: { login: 'person-0' } }),
			pick(7, { timelineItems: { nodes: [event(team), event(team, true), event(reviewer), event(reviewer, false, 8)] } }),
			pick(8, { timelineItems: { nodes: [event(reviewer)] } }),
			pick(9, { latestOpinionatedReviews: { nodes: [{ author: { login: 'person-0' }, state: 'APPROVED' }] } }),
			pick(10, { state: 'CLOSED' }), pick(11, { reviewRequests: request(team, reviewer) }),
			pick(12, { repository: { nameWithOwner: 'other/app' } })
		]
		const mock = (candidates: unknown[], details: unknown[]) => replies({
			'cockpit-open': openReply([]), 'cockpit-delegating-teams': membership,
			'cockpit-reviews-direct': openReply([direct]), 'cockpit-team-candidates': openReply(candidates),
			'cockpit-team-details': { out: { data: { nodes: details } } }
		})
		mock(nodes, nodes)
		const first = await sync()
		expect(first.error).toBeNull()
		expect(first.reviewHits.map((h) => [h.number, h.via, h.delegatedTo])).toEqual([
			[2, 'direct', undefined], [1, 'team:platform', ['person-2']]
		])
		// Incremental search returned no changes. The previous pick still gets a live read.
		mock([], [pick(1, { reviewDecision: 'APPROVED' })])
		const second = await sync({ previous: first })
		expect(second.error).toBeNull()
		expect(second.reviewHits.map((h) => h.number)).toEqual([2])
		expect(queries().filter((q) => q.includes('REVIEW_REQUEST_REMOVED_EVENT')).at(-1)).toContain('nodes(ids: ["PR_1"])')
	})

	test('optional discovery failure cannot freeze new direct requests', async () => {
		const direct = prNode(1, { author: { login: 'person-1' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'person-0' } }] } })
		replies({
			'cockpit-open': openReply([]), 'cockpit-reviews-direct': openReply([direct]),
			'cockpit-delegating-teams': { code: 1, err: 'team lookup failed' }
		})
		const snap = await sync()
		expect(snap.error).toContain('optional team picks')
		expect(snap.reviewHits.map((h) => h.via)).toEqual(['direct'])
	})

	test('drops stale direct review hits and already-approved PRs unless the viewer was re-requested directly', async () => {
		const reviewNode = (
			number: number,
			reviewers: Record<string, string>[],
			opinionated: { state: string; login: string }[] = [],
			hasNextPage = false
		) =>
			prNode(number, {
				author: { login: 'person-1' },
				reviewRequests: { pageInfo: { hasNextPage }, nodes: reviewers.map((r) => ({ asCodeOwner: false, requestedReviewer: r })) },
				latestOpinionatedReviews: { nodes: opinionated.map((r) => ({ state: r.state, author: { login: r.login, __typename: 'User' } })) }
			})
		const reviews = (nodes: unknown[]) => ({ out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: nodes.length, nodes } } } })
		// #301: search index lagged (returned by user-review-requested:@me), but viewer is already off reviewRequests and APPROVED.
		const staleApprovedDirect = reviewNode(301, [{ slug: 'platform' }], [{ state: 'APPROVED', login: 'person-0' }])
		// #302: search index lagged (viewer's direct request was removed, no approval yet, no team requested).
		const staleRemovedDirect = reviewNode(302, [{ login: 'person-2' }])
		// #303: viewer previously approved, then author re-requested viewer directly -> back in reviewRequests, MUST stay direct.
		const reRequestedAfterApproval = reviewNode(303, [{ login: 'person-0' }], [{ state: 'APPROVED', login: 'person-0' }])
		// #304: viewer already approved, team is still requested -> dropped from team queue too.
		const approvedTeamStillRequested = reviewNode(304, [{ slug: 'platform' }], [{ state: 'APPROVED', login: 'person-0' }])
		// #305: reviewRequests truncated (hasNextPage: true) -> never falsely dropped.
		const truncatedRequests = reviewNode(305, [{ login: 'person-2' }], [{ state: 'APPROVED', login: 'person-0' }], true)
		replies({
			'cockpit-open': openReply([]),
			'cockpit-reviews-direct': reviews([staleApprovedDirect, staleRemovedDirect, reRequestedAfterApproval, truncatedRequests]),
			'cockpit-reviews-any': reviews([staleApprovedDirect, reRequestedAfterApproval, approvedTeamStillRequested, truncatedRequests])
		})

		const snap = await sync({ reviewTeamConfigs: [] })

		expect(snap.error).toBeNull()
		expect(snap.reviewHits.map((h) => [h.number, h.via])).toEqual([
			[303, 'direct'],
			[305, 'direct']
		])
	})

	test('without the list of open pull requests the sync failed', async () => {
		replies({ 'cockpit-open': { code: 1, err: 'gh: HTTP 401: Bad credentials' } })

		const snap = await sync()

		expect(snap).toMatchObject({ ok: false, error: 'gh: HTTP 401: Bad credentials', openPrs: [] })
	})
})

describe('the Cockpit reads Linear', () => {
	let lin: ReturnType<typeof fakeLinearServer>
	const issue = (identifier: string, over: Record<string, unknown> = {}) => ({
		id: `lin-${identifier}`,
		identifier,
		teamKey: identifier.split('-')[0]!,
		title: `Issue ${identifier}`,
		url: `https://linear.app/acme/issue/${identifier}`,
		stateName: 'In Progress',
		stateType: 'started' as const,
		assignedToMe: false,
		...over
	})
	beforeEach(() => {
		lin = fakeLinearServer({
			issues: [
				issue('TEAM-1', { assignedToMe: true }),
				// Linked to a pull request only by Linear's GitHub attachment: nothing in the PR names it.
				issue('TEAM-2', { attachments: [{ url: 'https://github.com/acme/app/pull/202' }] }),
				// Named in a PR title, and not the viewer's.
				issue('PROJ-3')
			]
		})
		process.env.FACTORY_LINEAR_URL = lin.url
	})
	afterEach(() => {
		lin.stop()
		delete process.env.FACTORY_LINEAR_URL
	})

	const sync = (over: Partial<Parameters<typeof fetchLinearCockpitSnapshot>[0]> = {}) =>
		fetchLinearCockpitSnapshot({
			apiKey: 'lin_api_test',
			prUrls: ['https://github.com/acme/app/pull/201', 'https://github.com/acme/app/pull/202'],
			prAndThreadTexts: ['fix(app): UTF-8 names (PROJ-3) feat/proj-3'],
			...over
		})

	test('the query that failed against Linear on 2026-12-03 is refused here too', async () => {
		// Fifty issues, each with fifty relations, beside fifty teams: Linear counted 15,841 points against its 10,000.
		const fields = `id identifier labels(first: 20) { nodes { name } } attachments(first: 20) { nodes { url sourceType title } }
			inverseRelations(first: 50) { nodes { type issue { identifier title url state { name type } assignee { name } } } }`
		const old = `query { viewer { id name assignedIssues(first: 50) { nodes { ${fields} } } }
			teams(first: 50) { nodes { id key name states(first: 50) { nodes { id name type position } } } } }`
		expect(linearComplexity(old)).toBeGreaterThan(LINEAR_MAX_COMPLEXITY)
		// What Linear measured for the teams alone, to the point.
		expect(linearComplexity('query { viewer { id name } teams(first: 50) { nodes { id key name states(first: 50) { nodes { id name type position } } } } }')).toBe(3567)

		await expect(linearRequest('lin_api_test', old)).rejects.toThrow(/Linear answered 400: The query is too complex\. Complexity: \d+\. Maximum allowed complexity: 10000\./)
	})

	test('every query of a sync stays under the limit, and the sync links pull requests to their issues', async () => {
		const snap = await sync()

		expect(snap).toMatchObject({ ok: true, connected: true, error: null, notificationsError: null, viewer: 'person-0' })
		expect(snap.teams.map((t) => t.key)).toEqual(['TEAM', 'PROJ'])
		expect(snap.issues.map((i) => [i.identifier, i.assignedToMe, i.linkedPrUrls])).toEqual([
			['TEAM-1', true, []],
			['TEAM-2', false, ['https://github.com/acme/app/pull/202']],
			['PROJ-3', false, []]
		])
		// The viewer's open issues, recently completed issues (72h), the teams, the attachments, the notifications and
		// the issues he is subscribed to side by side, then the linked issues in one read. Nothing is followed, so no
		// followed issues are read.
		expect(lin.calls).toHaveLength(7)
		for (const call of lin.calls) expect(linearComplexity(call.query)).toBeLessThan(LINEAR_MAX_COMPLEXITY * 0.75)
		// The linked issues are read by identifier, and the read asks for as many as it names. Each is an `and` of team
		// and number: Linear matches either field in a flat element.
		const linked = lin.calls.find((c) => /\bissues\(first: 2,/.test(c.query))!
		expect((linked.variables.filter as { or: unknown[] }).or).toEqual([
			{ and: [{ team: { key: { eq: 'TEAM' } } }, { number: { eq: 2 } }] },
			{ and: [{ team: { key: { eq: 'PROJ' } } }, { number: { eq: 3 } }] }
		])
	})

	test('a linked-issue lookup keeps only the issues it asked for, as Linear answers more for a flat filter', async () => {
		// TEAM-4 shares a team with TEAM-2 and must not come back as linked.
		lin.issues.push({ ...issue('TEAM-4'), title: 'Not linked' })
		const snap = await sync()
		expect(snap.issues.map((i) => i.identifier).sort()).toEqual(['PROJ-3', 'TEAM-1', 'TEAM-2'])
	})

	test('reads recently completed assigned issues (72h) for Standup without pulling older completed backlog', async () => {
		const now = Date.parse('2026-12-03T12:00:00Z')
		lin.issues.push(
			{
				...issue('TEAM-90'),
				title: 'Recently completed investigation',
				stateName: 'Done',
				stateType: 'completed',
				assignedToMe: true,
				updatedAt: '2026-12-03T08:00:00Z',
				completedAt: '2026-12-03T08:00:00Z'
			},
			{
				...issue('TEAM-91'),
				title: 'Old completed ticket',
				stateName: 'Done',
				stateType: 'completed',
				assignedToMe: true,
				updatedAt: '2026-11-20T08:00:00Z',
				completedAt: '2026-11-20T08:00:00Z'
			}
		)
		const snap = await fetchLinearCockpitSnapshot({
			apiKey: 'lin_api_test',
			prUrls: [],
			prAndThreadTexts: [],
			now: () => now
		})
		expect(snap.ok).toBe(true)
		expect(snap.issues.some((i) => i.identifier === 'TEAM-90' && i.stateType === 'completed' && i.completedAt === Date.parse('2026-12-03T08:00:00Z'))).toBe(true)
		expect(snap.issues.some((i) => i.identifier === 'TEAM-91')).toBe(false)
	})

	test('when the attachment lookup fails, the issues it had linked stay and the snapshot says so', async () => {
		const first = await sync()

		lin.setFailQueries(/\battachments\(first: \d+, filter:/)
		const second = await sync({ previous: first })

		expect(second.ok).toBe(true)
		expect(second.error).toBe('linked issues kept from the last sync (Linear answered 500: Internal server error)')
		expect(second.issues.map((i) => i.identifier).sort()).toEqual(['PROJ-3', 'TEAM-1', 'TEAM-2'])
		expect(second.issues.find((i) => i.identifier === 'TEAM-2')!.linkedPrUrls).toEqual(['https://github.com/acme/app/pull/202'])
	})

	test('without the viewer\'s issues the sync failed', async () => {
		lin.setFailQueries(/assignedIssues\(/)

		const snap = await sync()

		expect(snap).toMatchObject({ ok: false, connected: true, error: 'Linear answered 500: Internal server error', issues: [] })
	})
})

describe('a failed sync keeps the page', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null
	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = lin = t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('rows, tickets and their links stay while GitHub and Linear fail, and the sources say the data is the last that worked', async () => {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Synthetic feature',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: false,
					attachments: [{ url: 'https://github.com/acme/app/pull/101' }]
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
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		const working = { user: { out: 'person-0' }, 'cockpit-open': openReply([prNode(101, { title: 'A pull request that names no ticket' })]), 'cockpit-merged': empty, 'cockpit-mentions': empty, 'cockpit-given': empty, 'cockpit-reviews-direct': empty }
		h.gh.replies(working)

		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const rows = (body: Record<string, any>) => Object.values(body.buckets as Record<string, any[]>).flat()
		const before = (await h.call('GET', '/api/cockpit')).body
		// The attachment in Linear is the only thing that ties this pull request to its ticket.
		expect(rows(before).map((r) => [r.linear?.identifier, r.prs.map((p: any) => p.number)])).toEqual([['TEAM-42', [101]]])
		expect(before.sources.github).toMatchObject({ ok: true, stale: false, error: null })
		expect(before.sources.linear).toMatchObject({ ok: true, stale: false, error: null })

		// A failure that is not passing, so nothing is retried and the test does not wait.
		h.gh.replies({ ...working, 'cockpit-open': { code: 1, err: 'gh: HTTP 401: Bad credentials' } })
		lin.setFailQueries(/assignedIssues\(/)
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const during = (await h.call('GET', '/api/cockpit')).body

		expect(rows(during).map((r) => [r.linear?.identifier, r.prs.map((p: any) => p.number)])).toEqual([['TEAM-42', [101]]])
		expect(during.sources.github).toMatchObject({ ok: false, stale: true, error: 'gh: HTTP 401: Bad credentials', fetchedAt: before.sources.github.fetchedAt })
		expect(during.sources.linear).toMatchObject({ ok: false, stale: true, error: 'Linear answered 500: Internal server error', fetchedAt: before.sources.linear.fetchedAt })

		h.gh.replies(working)
		lin.setFailQueries(null)
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const after = (await h.call('GET', '/api/cockpit')).body
		expect(after.sources.github).toMatchObject({ ok: true, stale: false, error: null })
		expect(after.sources.linear).toMatchObject({ ok: true, stale: false, error: null })
		expect(after.sources.github.fetchedAt).toBeGreaterThan(before.sources.github.fetchedAt)
	})
})

describe('cockpit sync optimizations: per-source cooldown, ETag/304, cockpitAfter long-poll, and Linear prefetch', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null
	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = lin = t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('local T3 refresh never throttles an auto full refresh, GET /api/cockpit supports ETag/304 with mutation invalidation, and /api/changes wakes on cockpitAfter', async () => {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 60_000, cockpitManualCooldownMs: 0 })
		const ghReplies = {
			user: { out: 'person-0' },
			'cockpit-open': openReply([prNode(101, { title: 'Feature PR' })]),
			'cockpit-merged': empty,
			'cockpit-mentions': empty,
			'cockpit-given': empty,
			'cockpit-reviews-direct': empty
		}
		h.gh.replies(ghReplies)

		// 1. Local T3 settle refresh runs first, then an auto full refresh immediately afterward must NOT be throttled.
		const t3Only = await h.call('POST', '/api/cockpit/refresh', { sources: ['t3'], force: true, localOnly: true })
		expect(t3Only.body.ok).toBe(true)

		const autoFull = await h.call('POST', '/api/cockpit/refresh', { auto: true })
		expect(autoFull.body.throttled).toBeUndefined()
		expect(autoFull.body.ok).toBe(true)
		expect(autoFull.body.sources.github.ok).toBe(true)

		// A second immediate auto full refresh IS throttled now that GitHub + T3 are fresh.
		const secondAuto = await h.call('POST', '/api/cockpit/refresh', { auto: true })
		expect(secondAuto.body.throttled).toBe(true)

		// 2. GET /api/cockpit and /api/cockpit/standup return ETag and honor If-None-Match -> 304, then invalidate on mutation.
		const baseUrl = `http://127.0.0.1:${h.port}`
		const r1 = await fetch(`${baseUrl}/api/cockpit`)
		expect(r1.status).toBe(200)
		const etag1 = r1.headers.get('etag')
		expect(etag1).toBeTruthy()
		const body1 = (await r1.json()) as Record<string, any>

		const r2 = await fetch(`${baseUrl}/api/cockpit`, { headers: { 'if-none-match': etag1! } })
		expect(r2.status).toBe(304)

		const st1 = await fetch(`${baseUrl}/api/cockpit/standup`)
		expect(st1.status).toBe(200)
		const stEtag = st1.headers.get('etag')
		expect(stEtag).toBeTruthy()
		const st2 = await fetch(`${baseUrl}/api/cockpit/standup`, { headers: { 'if-none-match': stEtag! } })
		expect(st2.status).toBe(304)

		// 3. Long-poll /api/changes?cockpitAfter=... wakes immediately when a Cockpit mutation emits.
		const baseline = (await h.call('GET', '/api/changes?after=0&wait=0')).body as { seq: number; cockpitSeq: number }
		expect(typeof baseline.cockpitSeq).toBe('number')

		const waitPromise = fetch(`${baseUrl}/api/changes?after=${baseline.seq}&cockpitAfter=${baseline.cockpitSeq}&wait=5`).then((r) => r.json())
		const firstWork = Object.values(body1.buckets as Record<string, any[]>).flat()[0]
		await Bun.sleep(30)
		const noteRes = await h.call('POST', '/api/cockpit/note', { aliases: firstWork.aliases, body: 'Remember to ping reviewer' })
		expect(noteRes.status).toBe(200)

		const woke = (await waitPromise) as { cockpitSeq: number }
		expect(woke.cockpitSeq).toBeGreaterThan(baseline.cockpitSeq)

		// Previous ETag is invalidated immediately after the note mutation.
		const r3 = await fetch(`${baseUrl}/api/cockpit`, { headers: { 'if-none-match': etag1! } })
		expect(r3.status).toBe(200)
		expect(r3.headers.get('etag')).not.toBe(etag1)
	})

	test('startLinearCockpitPrefetch pipelines Phase-1 queries and filters out closed PR attachments', async () => {
		lin = fakeLinearServer({
			teams: [{ key: 'TEAM', name: 'Team' }],
			issues: [
				{ id: 'i1', identifier: 'TEAM-1', teamKey: 'TEAM', title: 'Assigned', url: 'https://linear.app/acme/issue/TEAM-1', stateName: 'In Progress', stateType: 'started', assignedToMe: true },
				{ id: 'i2', identifier: 'TEAM-2', teamKey: 'TEAM', title: 'Open PR', url: 'https://linear.app/acme/issue/TEAM-2', stateName: 'In Review', stateType: 'started', assignedToMe: false, attachments: [{ url: 'https://github.com/acme/app/pull/10' }] },
				{ id: 'i3', identifier: 'TEAM-3', teamKey: 'TEAM', title: 'Closed PR', url: 'https://linear.app/acme/issue/TEAM-3', stateName: 'Done', stateType: 'completed', assignedToMe: false, attachments: [{ url: 'https://github.com/acme/app/pull/99' }] },
				{ id: 'i4', identifier: 'TEAM-4', teamKey: 'TEAM', title: 'New PR', url: 'https://linear.app/acme/issue/TEAM-4', stateName: 'In Review', stateType: 'started', assignedToMe: false, attachments: [{ url: 'https://github.com/acme/app/pull/20' }] }
			]
		})
		process.env.FACTORY_LINEAR_URL = lin.url

		// Prefetch started with previously known URLs (10 still open, 99 closed since last pass).
		const prefetch = startLinearCockpitPrefetch('lin_api_test', [
			'https://github.com/acme/app/pull/10',
			'https://github.com/acme/app/pull/99'
		])
		// GitHub now reports PR 10 (still open) and PR 20 (new), while PR 99 closed.
		const snap = await fetchLinearCockpitSnapshot({
			apiKey: 'lin_api_test',
			prUrls: ['https://github.com/acme/app/pull/10', 'https://github.com/acme/app/pull/20'],
			prAndThreadTexts: [],
			prefetch
		})
		expect(snap.ok).toBe(true)
		expect(snap.issues.map((i) => i.identifier).sort()).toEqual(['TEAM-1', 'TEAM-2', 'TEAM-4'])
		expect(snap.issues.find((i) => i.identifier === 'TEAM-2')!.linkedPrUrls).toEqual(['https://github.com/acme/app/pull/10'])
		expect(snap.issues.find((i) => i.identifier === 'TEAM-4')!.linkedPrUrls).toEqual(['https://github.com/acme/app/pull/20'])
	})

	/** A Cockpit synced with direct review requests for #401 and #402, and a Factory review of each saved as pending. */
	async function pendingFactoryReviews() {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 0, cockpitManualCooldownMs: 0 })
		const work = scratchRepo(h.dir, 'acme/app').work
		const head = 'a'.repeat(40)
		const reviewNode = (number: number) =>
			prNode(number, {
				headRefOid: head,
				author: { login: 'person-1' },
				reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [{ asCodeOwner: false, requestedReviewer: { login: 'person-0' } }] }
			})
		const reviews = (nodes: unknown[]) => ({ out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: nodes.length, nodes } } } })
		const ghReplies = (gate?: string) => {
			const requested = { ...reviews([reviewNode(401), reviewNode(402)]), ...(gate && { gate }) }
			h.gh.replies({
				user: { out: 'person-0' },
				'cockpit-open': openReply([]),
				'cockpit-merged': empty,
				'cockpit-mentions': empty,
				'cockpit-given': empty,
				'cockpit-reviews-direct': requested,
				'cockpit-reviews-any': requested
			})
		}
		ghReplies()
		expect((await h.call('POST', '/api/cockpit/refresh', { force: true })).body.ok).toBe(true)

		for (const [tid, num, revId] of [
			['rev-401', 401, 1001],
			['rev-402', 402, 1002]
		] as const) {
			const url = `https://github.com/acme/app/pull/${num}`
			const started = await h.as(tid)('POST', '/api/issue/start', {
				cwd: work,
				title: `PR ${num}`,
				review: true,
				taken: { url, number: num, title: `PR ${num}`, author: 'person-1', headRef: `feat/pr-${num}`, head, crossRepository: false, canPush: true, mine: false }
			})
			expect(started.status, JSON.stringify(started.body)).toBe(200)
			const saved = await h.as(tid)('POST', '/api/issue/review/saved', {
				head,
				recommend: 'approve',
				blocking: 0,
				comments: 1,
				reviewId: revId,
				reviewUrl: `${url}#pullrequestreview-${revId}`,
				login: 'person-0'
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(200)
		}
		const queue = async () =>
			((await h.call('GET', '/api/cockpit')).body as { reviewQueue: { prs: { number: number }[]; factoryReviewState: string | null }[] }).reviewQueue.map((r) => [
				r.prs[0]?.number,
				r.factoryReviewState
			])
		expect(await queue()).toEqual([
			[401, 'pending'],
			[402, 'pending']
		])
		const written = (tid: string, reviewId: number, submittedAs: string) =>
			h.as(tid)('POST', '/api/issue/review/written', { reviewId, submittedAs, submittedAt: '2026-12-03T16:45:00Z' })
		return { queue, written, ghReplies }
	}

	test('a PR that closes between syncs leaves Reviews as soon as the review poll sees it', async () => {
		const { queue } = await pendingFactoryReviews()
		const pr = (state: string) => {
			const pullRequest = { state, headRefOid: 'a'.repeat(40), reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } }
			return { out: { data: { repository: { pullRequest } } } }
		}
		h.gh.replies({
			'review-by-id': { out: { state: 'PENDING', submitted_at: null, user: { login: 'person-0' } } },
			'review-state #401': pr('MERGED'),
			'review-state #402': pr('OPEN')
		})
		await h.server.reconcile()
		expect(await queue()).toEqual([[402, 'pending']])
	})

	// GitHub drops the reviewer's request on any review they submit, a comment too (on 2026-12-03 a stack layer
	// submitted as a comment stayed in the queue as "View review" until the next sync took it out).
	test('a submitted review takes its PR out of the review queue at once, whatever the verdict', async () => {
		const { queue, written } = await pendingFactoryReviews()
		expect((await written('rev-402', 1002, 'COMMENTED')).status).toBe(200)
		expect(await queue()).toEqual([[401, 'pending']])
		expect((await written('rev-401', 1001, 'APPROVED')).status).toBe(200)
		expect(await queue()).toEqual([])
	})

	test('a GitHub sync that started before a submit does not put the submitted PR back when it lands', async () => {
		const { queue, written, ghReplies } = await pendingFactoryReviews()
		const gate = join(h.dir, 'reviews-read')
		ghReplies(gate)
		const sync = h.call('POST', '/api/cockpit/refresh', { force: true, sources: ['github'] })
		while (!h.gh.calls().filter((c) => c.args.some((a) => a.includes('review-requested:@me'))).length) await Bun.sleep(10)

		expect((await written('rev-401', 1001, 'APPROVED')).status).toBe(200)
		expect(await queue()).toEqual([[402, 'pending']])
		writeFileSync(gate, '')
		expect((await sync).body.ok).toBe(true)
		expect(await queue()).toEqual([[402, 'pending']])

		// A sync that starts after the submit is GitHub's word again.
		expect((await h.call('POST', '/api/cockpit/refresh', { force: true, sources: ['github'] })).body.ok).toBe(true)
		expect(await queue()).toEqual([
			[401, 'waiting'],
			[402, 'pending']
		])
	})

	test('Start review moves the review row to running before the thread itself registers the PR', async () => {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 60_000, cockpitManualCooldownMs: 0 })
		const work = scratchRepo(h.dir, 'acme/app').work
		h.projects([{ id: 'p1', title: 'app', root: work }])
		const reviewNode = prNode(401, {
			author: { login: 'person-1' },
			reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [{ asCodeOwner: false, requestedReviewer: { login: 'person-0' } }] }
		})
		const reviews = { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 1, nodes: [reviewNode] } } } }
		h.gh.replies({
			user: { out: 'person-0' },
			view: { out: { number: 401, title: 'PR 401', state: 'OPEN', isDraft: false, author: { login: 'person-1' } } },
			'cockpit-open': openReply([]),
			'cockpit-merged': empty,
			'cockpit-mentions': empty,
			'cockpit-given': empty,
			'cockpit-reviews-direct': reviews,
			'cockpit-reviews-any': reviews
		})
		expect((await h.call('POST', '/api/cockpit/refresh', { force: true })).body.ok).toBe(true)

		const started = await h.call('POST', '/api/intake/reviews/start', { repo: 'acme/app', pr: 'https://github.com/acme/app/pull/401' })
		expect(started.status, JSON.stringify(started.body)).toBe(200)

		// No `factory start --pr` from the thread yet: the row is tied to the issue by its source alone.
		const view = (await h.call('GET', '/api/cockpit')).body as { reviewQueue: { factoryIssueId: string | null; factoryReviewState: string | null }[] }
		expect(view.reviewQueue.map((r) => [r.factoryIssueId, r.factoryReviewState])).toEqual([[started.body.issue, 'running']])
	})
})

describe('the server keeps GitHub and Linear fresh with no page open', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null
	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = lin = t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('once the Cockpit has synced, each poll refreshes GitHub and Linear once they are 2 minutes old, and leaves T3 alone', async () => {
		lin = fakeLinearServer({ teams: [{ key: 'TEAM', name: 'Team' }], issues: [] })
		let t3Calls = 0
		t3 = fakeT3Server({
			onTool(name) {
				t3Calls++
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 0, cockpitManualCooldownMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		h.gh.replies({ user: { out: 'person-0' }, 'cockpit-open': openReply([prNode(101)]), 'cockpit-merged': empty, 'cockpit-mentions': empty, 'cockpit-given': empty, 'cockpit-reviews-direct': empty })
		const openListReads = () => h!.gh.calls().filter((c) => c.args.some((a) => a.includes('is:open'))).length

		// A factory whose Cockpit never synced does not start reading GitHub on its own.
		expect(await h.server.pollCockpit(Date.now() + 3_600_000)).toEqual([])
		expect(openListReads()).toBe(0)

		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const first = (await h.call('GET', '/api/cockpit')).body.sources
		const readsAfterSync = openListReads()
		expect(readsAfterSync).toBeGreaterThan(0)

		// Fresh sources wait their 2 minutes.
		expect(await h.server.pollCockpit(Date.now() + 60_000)).toEqual([])
		expect(openListReads()).toBe(readsAfterSync)

		const t3Before = t3Calls
		expect(await h.server.pollCockpit(Date.now() + 120_000)).toEqual(['github', 'linear'])
		const polled = (await h.call('GET', '/api/cockpit')).body.sources
		expect(openListReads()).toBeGreaterThan(readsAfterSync)
		expect(polled.github.fetchedAt).toBeGreaterThan(first.github.fetchedAt)
		expect(polled.linear.fetchedAt).toBeGreaterThan(first.linear.fetchedAt)
		expect(t3Calls).toBe(t3Before)

	})

	test('keeps ready-to-merge PRs and split stacks stable when GitHub transiently returns UNKNOWN after another PR merges into main, then settles live changes or expires', async () => {
		const passingChecks = (oid: string) => ({
			nodes: [{
				commit: {
					oid,
					committedDate: '2026-12-02T08:30:00Z',
					messageHeadline: 'feat',
					statusCheckRollup: {
						state: 'SUCCESS',
						contexts: {
							pageInfo: { hasPreviousPage: false },
							nodes: [{ context: 'Build', isRequired: true, state: 'SUCCESS' }]
						}
					}
				}
			}]
		})
		const head101 = '1'.repeat(40)
		const head102 = '2'.repeat(40)
		const head103 = '3'.repeat(40)
		const head104 = '4'.repeat(40)
		const readyPr = (num: number, head: string, title: string, over: Record<string, unknown> = {}) =>
			prNode(num, {
				title,
				headRefName: `feat/pr-${num}`,
				headRefOid: head,
				baseRefName: 'main',
				reviewDecision: 'APPROVED',
				mergeable: 'MERGEABLE',
				mergeStateStatus: 'CLEAN',
				latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-12-02T09:00:00Z', author: { login: 'person-1', __typename: 'User' } }] },
				commits: passingChecks(head),
				...over
			})
		const stackedReviewPr = prNode(102, {
			title: 'TEAM-10 stacked review PR',
			headRefName: 'feat/pr-102',
			headRefOid: head102,
			baseRefName: 'feat/pr-101',
			reviewDecision: 'REVIEW_REQUIRED',
			mergeable: 'MERGEABLE',
			mergeStateStatus: 'BLOCKED',
			reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [{ requestedReviewer: { login: 'person-2' } }] },
			commits: passingChecks(head102)
		})

		h = setup({
			t3Events: false,
			cockpitAutoCooldownMs: 0,
			cockpitManualCooldownMs: 0,
			cockpitMergeabilitySettleMs: [80, 40]
		})
		const baseReplies = {
			user: { out: 'person-0' },
			'cockpit-merged': empty,
			'cockpit-mentions': empty,
			'cockpit-given': empty,
			'cockpit-reviews-direct': empty
		}
		type Overview = {
			counts: { react: number; waiting: number }
			buckets: {
				react: { mergeReadyPr: { number: number } | null; reasons: string[]; prs: { number: number }[] }[]
				waiting: { prs: { number: number }[] }[]
			}
		}
		const waitUntil = async (fn: () => Promise<boolean>, timeoutMs = 2000) => {
			const end = Date.now() + timeoutMs
			while (Date.now() < end) {
				if (await fn()) return true
				await Bun.sleep(20)
			}
			return false
		}

		// Sync 1: PR #101 (with stacked in-review #102), PR #103, and PR #104 are ready to merge onto main.
		h.gh.replies({
			...baseReplies,
			'cockpit-open': openReply([
				readyPr(101, head101, 'TEAM-10 base ready PR'),
				stackedReviewPr,
				readyPr(103, head103, 'TEAM-20 merged PR'),
				readyPr(104, head104, 'TEAM-30 stubborn unknown PR')
			])
		})
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const before = (await h.call('GET', '/api/cockpit')).body as Overview
		expect(before.buckets.react.map((i) => i.mergeReadyPr?.number).sort()).toEqual([101, 103, 104])
		expect(before.counts.waiting).toBe(1)

		// Sync 2: PR #103 merged into main; GitHub temporarily returns UNKNOWN for #101 and #104.
		const pr101Unknown = readyPr(101, head101, 'TEAM-10 base ready PR', { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
		const pr104Unknown = readyPr(104, head104, 'TEAM-30 stubborn unknown PR', { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
		h.gh.replies({
			...baseReplies,
			'cockpit-open': openReply([pr101Unknown, stackedReviewPr, pr104Unknown])
		})
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const immediatelyAfter = (await h.call('GET', '/api/cockpit')).body as Overview
		// Immediately after refresh, neither ready PR flickers out and the #102 stack stays split.
		expect(immediatelyAfter.buckets.react.map((i) => i.mergeReadyPr?.number).sort()).toEqual([101, 104])
		expect(immediatelyAfter.counts.waiting).toBe(1)

		// Now GitHub finishes computing mergeability: #101 turns out to conflict (DIRTY), while #104 stays UNKNOWN.
		h.gh.replies({
			...baseReplies,
			'cockpit-open': openReply([
				readyPr(101, head101, 'TEAM-10 base ready PR', { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
				stackedReviewPr,
				pr104Unknown
			])
		})

		// Once background settle completes: #101 surfaces its real merge conflict (no longer ready), and #104 expires to UNKNOWN.
		const settled = await waitUntil(async () => {
			const cur = (await h!.call('GET', '/api/cockpit')).body as Overview
			const p101 = cur.buckets.react.find((i) => i.prs.some((p) => p.number === 101))
			const p104Waiting = cur.buckets.waiting.some((i) => i.prs.some((p) => p.number === 104))
			return !!p101 && p101.mergeReadyPr === null && p101.reasons.includes('merge-conflict') && p104Waiting
		})
		expect(settled).toBe(true)
	})

	test('does not carry forward prior mergeStateStatus across UNKNOWN when the PR commit, base, review decision, or open threads changed', async () => {
		const passingChecks = (oid: string) => ({
			nodes: [{
				commit: {
					oid,
					committedDate: '2026-12-02T08:30:00Z',
					messageHeadline: 'feat',
					statusCheckRollup: {
						state: 'SUCCESS',
						contexts: { pageInfo: { hasPreviousPage: false }, nodes: [{ context: 'Build', isRequired: true, state: 'SUCCESS' }] }
					}
				}
			}]
		})
		const headA = 'a'.repeat(40)
		const headB = 'b'.repeat(40)
		const basePr = (num: number, over: Record<string, unknown> = {}) =>
			prNode(num, {
				headRefOid: headA,
				baseRefName: 'main',
				reviewDecision: 'APPROVED',
				mergeable: 'MERGEABLE',
				mergeStateStatus: 'CLEAN',
				commits: passingChecks(headA),
				...over
			})
		const reply = { author: { login: 'person-1', __typename: 'User' }, createdAt: '2026-12-02T09:00:00Z', body: 'Please fix' }
		h = setup({ t3Events: false, cockpitAutoCooldownMs: 0, cockpitManualCooldownMs: 0, cockpitMergeabilitySettleMs: [] })
		const baseReplies = {
			user: { out: 'person-0' },
			'cockpit-merged': empty,
			'cockpit-mentions': empty,
			'cockpit-given': empty,
			'cockpit-reviews-direct': empty
		}
		h.gh.replies({
			...baseReplies,
			'cockpit-open': openReply([basePr(201), basePr(202), basePr(203), basePr(204)])
		})
		const first = await fetchGitHubCockpitSnapshot({
			trackedRepos: ['acme/app'],
			reviewTeamConfigs: [],
			knownTeamKeys: ['TEAM'],
			viewerLogin: 'person-0',
			now: () => 1_000_000
		})
		expect(first.openPrs.every((p) => p.mergeStateStatus === 'CLEAN')).toBe(true)

		// 201: new commit pushed, 202: base retargeted, 203: reviewDecision changed, 204: new unresolved thread -> NONE carry forward.
		h.gh.replies({
			...baseReplies,
			'cockpit-open': openReply([
				basePr(201, { headRefOid: headB, commits: passingChecks(headB), mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
				basePr(202, { baseRefName: 'develop', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
				basePr(203, { reviewDecision: 'REVIEW_REQUIRED', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
				basePr(204, { reviewThreads: { nodes: [{ id: 'thread_new' }] }, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
			]),
			'thread-comments': { out: { data: { rateLimit: { remaining: 4700 }, nodes: [{ id: 'thread_new', comments: { nodes: [reply] } }] } } }
		})
		const next = await fetchGitHubCockpitSnapshot({
			trackedRepos: ['acme/app'],
			reviewTeamConfigs: [],
			knownTeamKeys: ['TEAM'],
			viewerLogin: 'person-0',
			previous: first,
			now: () => 1_005_000
		})
		expect(next.openPrs.map((p) => [p.number, p.mergeStateStatus])).toEqual([
			[201, 'UNKNOWN'],
			[202, 'UNKNOWN'],
			[203, 'UNKNOWN'],
			[204, 'UNKNOWN']
		])
	})
})
