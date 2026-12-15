import { afterEach, expect, test } from 'bun:test'
import { ghGraphQl, ghRest, graphQlPause } from '../../.claude/skills/factory/app/gh.ts'
import { fetchGitHubDashboardSnapshot } from '../../.claude/skills/factory/app/dashboard-sources.ts'
import { setup, type Harness } from './fixtures/harness.ts'

let api: ReturnType<typeof Bun.serve> | undefined
let harness: Harness | undefined
const original = { GH_TOKEN: process.env.GH_TOKEN, FACTORY_GH_API_URL: process.env.FACTORY_GH_API_URL }

function github(reply: (query: string) => Response) {
	api = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			if (req.method === 'GET') return Response.json({ login: 'viewer' })
			return reply((await req.json() as { query: string }).query)
		}
	})
	process.env.FACTORY_GH_API_URL = `http://127.0.0.1:${api.port}`
	process.env.GH_TOKEN = 'fake-token'
}

afterEach(() => {
	api?.stop(true)
	harness?.close()
	harness = undefined
	for (const [key, value] of Object.entries(original)) {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
})

const options = {
	scope: { kind: 'repo', repo: 'acme/app' } as const,
	knownTeamKeys: [],
	workspaces: [],
	viewerLogin: 'viewer',
	teamMode: true
}

test('GraphQL 200 errors pause reads until reset without blocking REST or a different login', async () => {
	let requests = 0
	const reset = Math.ceil(Date.now() / 1000) + 60
	github(() => {
		requests++
		return Response.json(
			{ errors: [{ type: 'RATE_LIMIT', message: 'API rate limit already exceeded for user ID 123.' }] },
			{ headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }
		)
	})
	const read = () => ghGraphQl('query { viewer { login } }')
	await expect(read()).rejects.toThrow('already exceeded')
	await expect(read()).rejects.toThrow(new Date(reset * 1000).toISOString())
	expect(requests).toBe(1)
	expect((await ghRest('user')).ok).toBe(true)
	process.env.GH_TOKEN = 'other'
	expect(graphQlPause(0)).toBeNull()
	process.env.GH_TOKEN = 'fake-token'
	const clock = Date.now
	try {
		Date.now = () => reset * 1000
		expect(graphQlPause(0)).toBeNull()
	} finally {
		Date.now = clock
	}
})

test('a Dashboard sweep stops between scopes, even if an older response reports more points', async () => {
	harness = setup({ t3Events: false, selfUpdate: false, cockpitAutoCooldownMs: 0 })
	const reset = String(Math.ceil(Date.now() / 1000) + 600)
	let remaining = 4800
	let requests = 0
	github(() => {
		requests++
		return Response.json(
			{ data: { rateLimit: { remaining }, search: { issueCount: 0, pageInfo: {}, nodes: [] } } },
			{ headers: { 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': reset } }
		)
	})
	for (const scope of ['acme/app', 'acme/lib']) {
		await harness.call('POST', '/api/dashboard/refresh', { scope, team: true, force: true })
	}
	remaining = 1200
	requests = 0
	expect(await harness.server.syncDashboards(Date.now() + 3600000)).toHaveLength(1)
	expect(requests).toBe(1)
	remaining = 4800
	await ghGraphQl('query { viewer { login } }')
	expect(await harness.server.syncDashboards(Date.now() + 3600000)).toEqual([])
	expect(requests).toBe(2)
	remaining = 400
	await ghGraphQl('query { viewer { login } }')
	const auto = await harness.call('POST', '/api/cockpit/refresh', { sources: ['github'], auto: true })
	expect(auto.body.throttled).toBe(true)
	expect(requests).toBe(3)
})

test('Dashboard reads comments only for real threads and keeps review summary counts', async () => {
	const batches: string[][] = []
	const searches: string[] = []
	const now = new Date().toISOString()
	let omit = false
	github((query) => {
		const match = query.match(/nodes\(ids: (\[.*\])\)/)
		if (match) {
			batches.push(JSON.parse(match[1]!))
			const nodes = [
				{ id: 'thread', comments: { nodes: [
					{ author: { login: 'bob' }, body: 'Please fix', createdAt: now, pullRequestReview: { state: 'COMMENTED' } },
					{ author: { login: 'alice' }, createdAt: now }
				] } }
			]
			return Response.json({ data: { nodes: omit ? [] : nodes } })
		}
		searches.push(query)
		const node = {
			number: 1, title: 'Change', repository: { nameWithOwner: 'acme/app' }, createdAt: now, updatedAt: now, author: { login: 'alice' },
			reviews: { nodes: [
				{ comments: { totalCount: 1 }, state: 'CHANGES_REQUESTED', body: 'Fix this', submittedAt: now, author: { login: 'bob' } },
				{ id: 'approval', state: 'APPROVED', body: '', submittedAt: now, author: { login: 'carol' } }
			] },
			reviewThreads: { nodes: [{ id: 'thread', isResolved: true }] }
		}
		const nodes = searches.length === 1 || omit ? [node] : []
		return Response.json({ data: { search: { issueCount: nodes.length, pageInfo: {}, nodes } } })
	})
	const snap = await fetchGitHubDashboardSnapshot(options)
	expect(snap.ok).toBe(true)
	expect(searches.every((q) => !q.includes('comments(first:'))).toBe(true)
	expect(batches).toEqual([['thread']])
	expect(snap.authoredPrs[0]!.reviewComments).toHaveLength(1)
	expect(snap.reviewsGiven.find((r) => r.reviewer === 'bob')?.threads?.[0]).toMatchObject({ resolved: true, authorReplied: true })
	omit = true
	const failed = await fetchGitHubDashboardSnapshot({ ...options, previous: snap })
	expect(failed.ok).toBe(false)
	expect(failed.authoredPrs).toEqual(snap.authoredPrs)
})

test('Dashboard parses per-reviewer requestedAt and flags bare COMMENTED thread replies as non-substantive', async () => {
	const tReq = Date.parse('2026-12-03T10:00:00Z')
	const tRev = Date.parse('2026-12-03T12:00:00Z')
	const tReply = Date.parse('2026-12-03T13:00:00Z')
	let calls = 0
	github((query) => {
		if (query.includes('nodes(ids:')) {
			return Response.json({
				data: {
					nodes: [
						{
							id: 'th-1',
							comments: {
								nodes: [
									{ author: { login: 'bob' }, body: 'Check null case', createdAt: new Date(tRev).toISOString(), pullRequestReview: { state: 'COMMENTED' } },
									{ author: { login: 'dave' }, body: '+1', createdAt: new Date(tReply).toISOString(), pullRequestReview: { state: 'COMMENTED' } }
								]
							}
						}
					]
				}
			})
		}
		calls++
		const node = {
			number: 9,
			title: 'feat: guard',
			repository: { nameWithOwner: 'acme/app' },
			createdAt: new Date(tReq - 24 * 3600_000).toISOString(),
			updatedAt: new Date(tReply).toISOString(),
			author: { login: 'alice' },
			reviews: {
				nodes: [
					{ comments: { totalCount: 1 }, state: 'COMMENTED', body: '', submittedAt: new Date(tRev).toISOString(), author: { login: 'bob' } },
					{ comments: { totalCount: 1 }, state: 'COMMENTED', body: '', submittedAt: new Date(tReply).toISOString(), author: { login: 'dave' } }
				]
			},
			reviewThreads: { nodes: [{ id: 'th-1', isResolved: true }] },
			timelineItems: {
				nodes: [
					{ __typename: 'ReviewRequestedEvent', createdAt: new Date(tReq).toISOString(), requestedReviewer: { login: 'bob' } }
				]
			}
		}
		return Response.json({ data: { search: { issueCount: calls === 1 ? 1 : 0, pageInfo: {}, nodes: calls === 1 ? [node] : [] } } })
	})
	const snap = await fetchGitHubDashboardSnapshot(options)
	expect(snap.ok).toBe(true)
	const bobRev = snap.reviewsGiven.find((r) => r.reviewer === 'bob')
	const daveRev = snap.reviewsGiven.find((r) => r.reviewer === 'dave')
	expect(bobRev?.requestedAt).toBe(tReq)
	expect(bobRev?.myReviews[0]?.substantive).toBeUndefined() // started th-1 -> substantive
	expect(daveRev?.requestedAt).toBeUndefined()
	expect(daveRev?.myReviews[0]?.substantive).toBe(false) // bare reply in bob's thread -> non-substantive
})

test('hitting the reserve mid-page keeps the last successful data and delta cursor', async () => {
	let requests = 0
	const reset = String(Math.ceil(Date.now() / 1000) + 600)
	github(() => {
		requests++
		const node = { number: 42, repository: { nameWithOwner: 'acme/app' } }
		return Response.json(
			{ data: { rateLimit: { remaining: 1499 }, search: { issueCount: 2, pageInfo: { hasNextPage: true, endCursor: 'next' }, nodes: [node] } } },
			{ headers: { 'x-ratelimit-remaining': '1499', 'x-ratelimit-reset': reset } }
		)
	})
	const at = Date.now() - 600000
	const previous = {
		ok: true, error: null, login: 'viewer', teamMode: true, reposKey: 'acme/app', fetchedAt: at, fullSyncedAt: at,
		lookbackDays: 90, authoredTruncated: false, reviewsTruncated: false, authoredPrs: [], reviewsGiven: []
	}
	const snap = await fetchGitHubDashboardSnapshot({ ...options, previous })
	expect(requests).toBe(1)
	expect(snap.error).toContain('1499 points')
	expect(snap).toMatchObject({ ok: false, fetchedAt: at, fullSyncedAt: at, authoredPrs: [] })
})

test('an automatic refresh for another source leaves a fresh GitHub snapshot alone', async () => {
	harness = setup({ t3Events: false, selfUpdate: false })
	let requests = 0
	github(() => {
		requests++
		return Response.json({ data: { search: { issueCount: 0, pageInfo: {}, nodes: [] } } })
	})
	const refresh = (body: Record<string, unknown>) => harness!.call('POST', '/api/cockpit/refresh', body)
	await refresh({ sources: ['github'], force: true })
	const initial = requests
	expect(initial).toBeGreaterThan(0)
	const mixed = await refresh({ sources: ['github', 'linear'], auto: true })
	expect(mixed.body.throttled).toBeUndefined()
	expect(requests).toBe(initial)
	await refresh({ sources: ['github'], force: true })
	expect(requests).toBeGreaterThan(initial)
})
