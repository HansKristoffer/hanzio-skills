// How the Cockpit reads GitHub and Linear: the requests it sends, what it does when one fails, and what the
// page keeps showing. Against the fake `gh` and the fake Linear, which refuses a query over Linear's complexity limit.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchGitHubCockpitSnapshot, fetchLinearCockpitSnapshot } from './cockpit-sources.ts'
import { fakeLinearServer, LINEAR_MAX_COMPLEXITY, linearComplexity } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { FAKE_GH, setup, tempDir, type Harness } from './fixtures/harness.ts'
import { linearRequest } from './intake.ts'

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
		delete process.env.FAKE_GH_PR
	})
	afterEach(() => {
		process.env.FACTORY_GH = FAKE_GH
		rmSync(dir, { recursive: true, force: true })
	})

	const replies = (value: Record<string, { code?: number; out?: unknown; err?: string }>) =>
		writeFileSync(join(dir, 'reply.json'), JSON.stringify({ 'cockpit-merged': empty, 'cockpit-mentions': empty, 'cockpit-given': empty, 'cockpit-reviews-direct': empty, ...value }))
	const queries = () =>
		readFileSync(join(dir, 'gh.log'), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => (JSON.parse(line).args as string[]).find((a) => a.startsWith('query=')) ?? '')
	const detailCalls = () => queries().filter((q) => q.includes('nodes(ids:'))
	const sync = (over: Partial<Parameters<typeof fetchGitHubCockpitSnapshot>[0]> = {}) =>
		fetchGitHubCockpitSnapshot({ trackedRepos: ['acme/app'], reviewTeamConfigs: [], knownTeamKeys: ['TEAM'], viewerLogin: 'person-0', retryDelaysMs: [], ...over })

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
		const idsPerCall = detailCalls().map((q) => (q.match(/"PR_[^"]+"/g) ?? []).length)
		expect(idsPerCall.sort()).toEqual([10, 2].sort())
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

		const snap = await sync({ retryDelaysMs: [0] })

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
		expect(second.openPrs.map((p) => p.number)).toEqual([101])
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
		// The viewer's issues, the teams, the attachments and the notifications side by side, then the linked issues in one read.
		expect(lin.calls).toHaveLength(5)
		for (const call of lin.calls) expect(linearComplexity(call.query)).toBeLessThan(LINEAR_MAX_COMPLEXITY * 0.75)
		// The linked issues are read by identifier, and the read asks for as many as it names.
		const linked = lin.calls.find((c) => /\bissues\(first: 2,/.test(c.query))!
		expect((linked.variables.filter as { or: unknown[] }).or).toEqual([
			{ team: { key: { eq: 'TEAM' } }, number: { eq: 2 } },
			{ team: { key: { eq: 'PROJ' } }, number: { eq: 3 } }
		])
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
