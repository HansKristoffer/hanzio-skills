// cockpit_overview: the Cockpit page's data over the MCP server, for an agent that never opens the page.
import { afterEach, beforeEach, expect, test } from 'bun:test'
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
	commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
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
	h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0, cockpitMorningTickMs: 0 })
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

test('standup adds the Standup lens', async () => {
	const data = await overview({ standup: true })
	expect(data.standup.headline).toBeString()
	expect(data.standup.window.hours).toBeOneOf([24, 72])
})

test('a scope names a workspace or a repository', async () => {
	expect((await overview({ scope: 'acme/app', sync: false })).scope).toEqual({ kind: 'repo', repo: 'acme/app' })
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
