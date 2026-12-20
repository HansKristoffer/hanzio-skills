// cockpit_overview: the Cockpit page's data over the MCP server, for an agent that never opens the page.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { CiSummary } from '../../.claude/skills/factory/app/cockpit-checks.ts'
import { commitChecks, job, quota } from './fixtures/ci.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'

let h: Harness
let lin: ReturnType<typeof fakeLinearServer>
let t3: ReturnType<typeof fakeT3Server>

const empty = { pageInfo: { hasNextPage: false }, nodes: [] }
const pr = {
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
	commits: commitChecks(),
	reviewRequests: { nodes: [] },
	latestOpinionatedReviews: { nodes: [] },
	reviews: { nodes: [] },
	reviewThreads: { nodes: [] }
}

const baseReplies = () => ({
	user: { out: 'person-0' },
	'cockpit-open': { out: { data: { rateLimit: { cost: 1, remaining: 4700, resetAt: '2026-12-03T00:00:00Z' }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pr] } } } },
	'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4699 }, search: empty } } },
	'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4698 }, search: empty } } },
	'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4697 }, search: empty } } },
	'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4696 }, search: { issueCount: 0, nodes: [] } } } }
})

beforeEach(async () => {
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
	h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
	await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
	h.gh.replies(baseReplies())
})

afterEach(() => {
	h.close()
	lin.stop()
	t3.stop()
	delete process.env.FACTORY_LINEAR_URL
	delete process.env.FACTORY_T3_URL
})

async function callTool(name: string, args: Record<string, unknown> = {}) {
	const res = await fetch(`http://127.0.0.1:${h.port}/mcp`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
	})
	const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } }
	return result.isError ? { error: result.content[0].text } : (JSON.parse(result.content[0].text) as Record<string, any>)
}

const overview = (args: Record<string, unknown> = {}) => callTool('cockpit_overview', args)
const standup = (args: Record<string, unknown> = {}) => callTool('cockpit_standup', args)

const allRows = (data: Record<string, any>) => Object.values(data.buckets as Record<string, any[]>).flat()

test('the first call syncs a Cockpit no page has opened, and answers with what the page shows', async () => {
	const data = await overview()
	expect(data.cold).toBe(false)
	expect(data.sources.github.ok).toBe(true)
	expect(data.sources.linear.ok).toBe(true)
	expect(data.sources.github.fetchedAt).toMatch(/^\d{4}-\d\d-\d\dT/)
	const row = allRows(data).find((w) => w.linear?.identifier === 'TEAM-42')
	expect(row).toBeDefined()
	expect(row.prs.map((p: { number: number }) => p.number)).toEqual([101])
	expect(row.nextStep).toBeString()
	for (const key of ['counts', 'snoozed', 'inbox', 'reviewQueue', 'mentions', 'workspaces', 'following']) expect(data).toHaveProperty(key)
	expect(data.standup).toBeUndefined()
})

test('compact React pages cover the same actions as Now, including direct reviews, without truncating the full response', async () => {
	const replies = baseReplies()
	const hits = Array.from({ length: 13 }, (_, i) => ({
		...pr, number: 200 + i, title: 'Review ' + i, url: `https://github.com/acme/app/pull/${200 + i}`,
		author: { login: 'sam' }, headRefName: 'feature/' + i, reviewRequests: { nodes: [{ requestedReviewer: { login: 'person-0' } }] }
	}))
	const requests = { out: { data: { search: { issueCount: hits.length, nodes: hits } } } }
	h.gh.replies({ ...replies, 'cockpit-reviews-direct': requests, 'cockpit-reviews-any': requests })
	const first = await overview({ section: 'react' })
	expect(first.sources.github.ok).toBe(true)
	expect(first.items).toHaveLength(10)
	expect(first.nextOffset).toBe(10)
	expect(first.total).toBe(first.counts.react)
	expect(first.buckets).toBeUndefined()
	const tail = await overview({ section: 'react', offset: first.nextOffset, sync: false })
	expect(tail.nextOffset).toBeNull()
	expect(tail.sources.github.fetchedAt).toBe(first.sources.github.fetchedAt)
	const full = await overview({ sync: false })
	const all = [...first.items, ...tail.items]
	expect(all.map((it) => it.key)).toEqual([...full.buckets.react, ...full.reviewQueue].map((it) => it.key))
	expect(all.at(-1)).toMatchObject({ nextStep: 'Review requested', origin: 'direct', author: 'sam' })
	expect((await overview({ section: 'reviews', sync: false })).total).toBe(13)
	expect((await overview({ offset: 10 })).error).toContain('section')
	expect((await overview({ section: 'unknown' })).error).toContain('section')
})

test('a fresh Cockpit is not synced again unless asked', async () => {
	const first = (await overview()).sources.github.fetchedAt
	await Bun.sleep(5)
	expect((await overview()).sources.github.fetchedAt).toBe(first)
	expect((await overview({ sync: false })).sources.github.fetchedAt).toBe(first)
	expect((await overview({ sync: true })).sources.github.fetchedAt).not.toBe(first)
})

test('sync: false on a cold Cockpit answers without syncing', async () => {
	const data = await overview({ sync: false })
	expect(data.cold).toBe(true)
	expect(allRows(data)).toEqual([])
})

test('standup adds the Standup lens and honors window', async () => {
	const data = await overview({ standup: true, window: '72h' })
	expect(data.standup.headline).toBeString()
	expect(data.standup.window.hours).toBe(72)
	expect(data.standup.sections).toBeDefined()
	expect(data.standup.stats).toBeDefined()
})

test('cockpit_standup returns the compact Standup lens without full Cockpit buckets', async () => {
	const cold = await standup({ sync: false })
	expect(cold.cold).toBe(true)
	expect(cold.buckets).toBeUndefined()
	expect(cold.reviewQueue).toBeUndefined()

	const data = await standup({ window: '24h' })
	expect(data.cold).toBe(false)
	expect(data.window.hours).toBe(24)
	expect(data.headline).toBeString()
	expect(data.buckets).toBeUndefined()
	expect(data.reviewQueue).toBeUndefined()
	expect(data.sources.github.ok).toBe(true)
	expect(data.sources.github.fetchedAt).toMatch(/^\d{4}-\d\d-\d\dT/)
	for (const key of ['blocked', 'shipped', 'progressed', 'reviewed', 'upNextWork', 'directReviews', 'follows', 'carriedOver', 'scratchThreads']) {
		expect(data.sections).toHaveProperty(key)
	}
	expect(data.stats.piecesOfWork).toBeGreaterThanOrEqual(1)

	const long = await standup({ window: '72h', sync: false })
	expect(long.window.hours).toBe(72)
	expect((await standup({ scope: 'acme/app', sync: false })).scope).toEqual({ kind: 'repo', repo: 'acme/app' })
	expect((await standup({ scope: 'not a repo' })).error).toContain('neither ws:<id> nor owner/name')
	expect((await standup({ window: '48h' })).error).toContain('not one of auto, 24h, 72h')
})

test('stale sources auto-sync when sync is omitted', async () => {
	const staleHarness = setup({
		t3Events: false,
		cockpitAutoCooldownMs: 0,
		cockpitManualCooldownMs: 0,
		cockpitMcpStaleMs: 10,
	})
	try {
		await staleHarness.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		staleHarness.gh.replies(baseReplies())
		const callStale = async (name: string, args: Record<string, unknown> = {}) => {
			const res = await fetch(`http://127.0.0.1:${staleHarness.port}/mcp`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
			})
			const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } }
			return JSON.parse(result.content[0].text) as Record<string, any>
		}
		const first = (await callStale('cockpit_standup')).sources.github.fetchedAt
		await Bun.sleep(20)
		const second = (await callStale('cockpit_standup')).sources.github.fetchedAt
		expect(second).not.toBe(first)
	} finally {
		staleHarness.close()
	}
})

test('a scope names a workspace, a repository or a validated set of repositories', async () => {
	expect((await overview({ scope: 'acme/app', sync: false })).scope).toEqual({ kind: 'repo', repo: 'acme/app' })
	expect((await overview({ scope: 'Kanpla/kanpla, Kanpla/backend', sync: false })).scope).toEqual({ kind: 'repos', repos: ['kanpla/backend', 'kanpla/kanpla'] })
	for (const scope of ['acme/app,not a repo', 'acme/app,,acme/api', 'acme/app,']) {
		expect((await overview({ scope, sync: false })).error).toContain('scope')
	}
	expect((await overview({ scope: 'ws:ws_00000000' })).error).toContain('no workspace ws:ws_00000000: the workspaces are none yet')
	expect((await overview({ scope: 'not a repo' })).error).toContain('neither ws:<id> nor owner/name')
})

test('follow_thread and unfollow_thread change what cockpit_overview lists under following', async () => {
	const thread = {
		__typename: 'PullRequest',
		id: 'PR_kwDO7',
		number: 7,
		title: 'Decision: keep chats 30 days',
		url: 'https://github.com/acme/decisions/pull/7',
		prState: 'OPEN',
		isDraft: true,
		merged: false,
		updatedAt: '2026-12-02T10:00:00Z',
		viewerSubscription: 'SUBSCRIBED',
		headRefOid: 'b'.repeat(40),
		author: { login: 'author-1', __typename: 'User' },
		repository: { nameWithOwner: 'acme/decisions' },
		comments: { nodes: [] },
		reviews: { nodes: [] },
		reviewThreads: { nodes: [] },
		commits: { nodes: [] },
		prTimeline: { nodes: [] }
	}
	h.gh.replies({ ...baseReplies(), 'cockpit-follow-details': { out: { data: { nodes: [thread] } } } })
	await overview()

	expect(await callTool('follow_thread', { url: 'https://github.com/acme/decisions/pull/7' })).toMatchObject({ ok: true, alias: 'pr:acme/decisions#7' })
	expect((await callTool('follow_thread', { url: 'https://example.com/x' })).ok).toBe(false)
	const data = await overview({ sync: false })
	expect(data.following).toMatchObject([{ alias: 'pr:acme/decisions#7', title: 'Decision: keep chats 30 days', state: 'draft', unseenCount: 0 }])

	expect(await callTool('unfollow_thread', { alias: 'pr:acme/decisions#7' })).toMatchObject({ ok: true })
	expect((await overview({ sync: false })).following).toEqual([])
	expect((await callTool('unfollow_thread', { alias: 'https://github.com/acme/decisions/pull/8' })).error).toContain('not following')
})

test('stack findings start at the first affected layer, keeping a ready base and independent failures visible', async () => {
	const replies = baseReplies()
	const nodes = Array.from({ length: 17 }, (_, i) => {
		const n = 301 - i
		const checks = ['App E2E', 'Admin E2E'].map((name) => ({ ...job(n, 'FAILURE'), name }))
		return {
			...pr, number: n, url: `https://github.com/acme/app/pull/${n}`, headRefName: 'layer/' + i, baseRefName: i ? 'layer/' + (i - 1) : 'main',
			reviewDecision: 'APPROVED', mergeStateStatus: i ? 'BLOCKED' : 'CLEAN',
			commits: i ? commitChecks(undefined, [...checks, ...(i === 1 ? [checks[0], quota] : []), ...(i === 15 ? [job(n, 'FAILURE')] : [])], 'FAILURE') : commitChecks()
		}
	})
	h.gh.replies({ ...replies, 'cockpit-open': { out: { data: { search: { ...empty, nodes: nodes.reverse() } } } } })
	const full = await overview()
	const row = full.buckets.react[0]
	expect(row.nextStep).toBe('Merge #301')
	expect(row.mergeReadyPr.number).toBe(301)
	expect(row.prs).toHaveLength(17)
	expect(row.ci.next).toBe('Inspect #300 · App E2E · 16 layers')
	expect(row.ci.findings.map((f: CiSummary['findings'][number]) => [f.name, f.layers, f.first])).toEqual([
		['App E2E', 16, 300], ['Admin E2E', 16, 300], ['Test', 1, 286], ['Vercel - app', 1, 300]
	])
	expect(row.ci.findings[0].url).toBe(job(300, 'FAILURE').detailsUrl)
	expect(row.prs.at(-1).ci.checks[0].url).toBe(job(285, 'FAILURE').detailsUrl)
	const compact = await overview({ section: 'react', sync: false })
	expect(compact.items[0].ci).toEqual(row.ci)
	expect(compact.items[0].nextStep).toBe(row.nextStep)
})

test('a busy React section pages by serialized size with stable links and no missing rows', async () => {
	const nodes = Array.from({ length: 10 }, (_, i) => ({
		...pr, title: 'Change ' + i, headRefName: 'feature/' + i, number: 200 + i, url: `https://github.com/acme/app/pull/${200 + i}`,
		commits: commitChecks(undefined, Array.from({ length: 4 }, (_, j) => ({ ...job(i, 'FAILURE'), name: 'Test ' + j + 'x'.repeat(100) })), 'FAILURE')
	}))
	h.gh.replies({ ...baseReplies(), 'cockpit-open': { out: { data: { search: { ...empty, nodes } } } } })
	const full = (await overview()).buckets.react
	expect(full).toHaveLength(10)
	const cores = []
	let offset = 0
	do {
		const page = await overview({ section: 'react', offset, sync: false })
		expect(JSON.stringify(page, null, 2).length).toBeLessThan(20_000)
		expect(page.items.length).toBeLessThan(10)
		expect(page.offset).toBe(cores.length)
		cores.push(...page.items)
		offset = page.nextOffset
	} while (offset)
	expect(cores.map((r) => r.key)).toEqual(full.map((r: any) => r.key))
	expect(cores.map((r) => r.prUrls)).toEqual(full.map((r: any) => [r.prs[0].url]))
})

test('MCP sections separate mixed failures, preview limits, optional failures, replacements and partial evidence', async () => {
	const cases = [
		[quota, job(1, 'FAILURE')], [quota], [{ ...job(2, 'FAILURE'), isRequired: false }],
		[{ ...job(3, 'CANCELLED'), conclusion: 'FAILURE' }, job(4, null)], []
	]
	const nodes = cases.map((checks, i) => ({
		...pr, title: 'Change ' + i, headRefName: 'feature/' + i, number: 200 + i, url: `https://github.com/acme/app/pull/${200 + i}`,
		commits: commitChecks(undefined, checks, 'FAILURE')
	}))
	h.gh.replies({ ...baseReplies(), 'cockpit-open': { out: { data: { search: { ...empty, nodes } } } } })
	const data = await overview()
	for (const section of ['react', 'waiting', 'motion']) {
		const compact = await overview({ section, sync: false })
		const evidence = (w: { ci?: CiSummary }) => w.ci
		expect(compact.items.map(evidence)).toEqual(data.buckets[section].map(evidence))
	}
	const byNumber = (n: number) => allRows(data).find((w) => w.prs[0]?.number === n)
	expect(byNumber(200)).toMatchObject({ bucket: 'react', nextStep: 'Inspect #200 · Test' })
	expect(byNumber(200).ci.findings[1].description).toBe(quota.description)
	expect(byNumber(201)).toMatchObject({ bucket: 'waiting', nextStep: 'Preview quota · wait on #201' })
	expect(byNumber(202)).toMatchObject({ bucket: 'waiting', nextStep: 'Optional failure · #202 Test' })
	expect(byNumber(203)).toMatchObject({ bucket: 'motion', nextStep: 'Wait for replacement run · #203' })
	expect(byNumber(204)).toMatchObject({ bucket: 'react', nextStep: 'Verify #204 · Check details unavailable' })
})

test('each sibling branch points at its own first failing ancestor and evidence', async () => {
	const nodes = [0, 120, 120, 122].map((parent, i) => {
		const number = 120 + i
		return {
			...pr, number, title: 'TEAM-' + number + ' task', url: pr.url.replace('101', String(number)),
			headRefName: 'b' + number, baseRefName: parent ? 'b' + parent : 'main',
			commits: i ? commitChecks(undefined, [job(number, 'FAILURE')], 'FAILURE') : commitChecks()
		}
	})
	h.gh.replies({ ...baseReplies(), 'cockpit-open': { out: { data: { search: { ...empty, nodes } } } } })
	const { items } = await overview({ section: 'react' })
	const first = (n: number) => items.find((w: { url: string }) => w.url.endsWith('/' + n)).ci.findings[0]
	expect(first(121)).toMatchObject({ first: 121, layers: 1 })
	expect(first(122)).toMatchObject({ first: 122, layers: 2, url: job(122, 'FAILURE').detailsUrl })
	expect(first(123)).toEqual(first(122))
})
