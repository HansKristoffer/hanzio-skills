// Direct GitHub HTTP transport, 1-RTT review reads, batched comment deletion, and server-side
// review detail caching / SWR / prefetching against a local mock GitHub API server.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearGhCache, deleteReviewComments, login, reviewDetail } from '../../.claude/skills/factory/app/gh.ts'
import { startServer } from '../../.claude/skills/factory/app/server.ts'
import { freePort } from './fixtures/harness.ts'

const PR7 = 'https://github.com/acme/api/pull/7'
const PR8 = 'https://github.com/acme/api/pull/8'
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)

type MockCall = { method: string; path: string; body?: any; headers: Record<string, string> }

let mockServer: ReturnType<typeof Bun.serve>
let calls: MockCall[]
let viewerLogin: string
let prHead: string
let reviewState: string
let reviewComments: { id: string; path: string; line: number; body: string }[]
let filesCalls: number
let failAuthOnce: boolean
let prevApiUrl: string | undefined
let prevGhToken: string | undefined
let prevFactoryGh: string | undefined
let home: string
let srv: ReturnType<typeof startServer>
let port: number

beforeEach(() => {
	prevApiUrl = process.env.FACTORY_GH_API_URL
	prevGhToken = process.env.GH_TOKEN
	prevFactoryGh = process.env.FACTORY_GH
	clearGhCache()
	calls = []
	viewerLogin = 'alice'
	prHead = HEAD_A
	reviewState = 'PENDING'
	reviewComments = [
		{ id: 'PRRC_1', path: 'src/a.ts', line: 10, body: 'First' },
		{ id: 'PRRC_2', path: 'src/b.ts', line: 20, body: 'Second' },
		{ id: 'PRRC_3', path: 'src/c.ts', line: 30, body: 'Third' }
	]
	filesCalls = 0
	failAuthOnce = false

	mockServer = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const url = new URL(req.url)
			const headers = Object.fromEntries(req.headers.entries())
			const body = req.method === 'POST' ? await req.json().catch(() => null) : undefined
			calls.push({ method: req.method, path: url.pathname + url.search, body, headers })
			if (failAuthOnce) {
				failAuthOnce = false
				return Response.json({ message: 'Bad credentials' }, { status: 401 })
			}
			if (url.pathname === '/user') return Response.json({ login: viewerLogin })
			if (req.method === 'GET' && /\/pulls\/\d+\/files$/.test(url.pathname)) {
				filesCalls++
				if (headers['if-none-match'] === 'W/"etag-a"' && prHead === HEAD_A) {
					return new Response(null, { status: 304, headers: { etag: 'W/"etag-a"' } })
				}
				return Response.json(
					[{ filename: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, patch: `@@ -1 +1 @@\n+${prHead.slice(0, 7)}` }],
					{ headers: { etag: prHead === HEAD_A ? 'W/"etag-a"' : 'W/"etag-b"' } }
				)
			}
			if (req.method === 'POST' && /\/pulls\/(\d+)\/reviews\/(\d+)\/events$/.test(url.pathname)) {
				const m = url.pathname.match(/\/pulls\/(\d+)\/reviews\/(\d+)\/events$/)!
				return Response.json({
					html_url: `https://github.com/acme/api/pull/${m[1]}#pullrequestreview-${m[2]}`,
					submitted_at: '2026-12-03T12:00:00Z'
				})
			}
			if (req.method === 'POST' && url.pathname === '/graphql') {
				const q = String(body?.query ?? '')
				const vars = (body?.variables ?? {}) as Record<string, any>
				if (q.includes('deletePullRequestReviewComment')) {
					const aliases = [...q.matchAll(/\b([a-zA-Z0-9_]+)\s*:\s*deletePullRequestReviewComment/g)].map((m) => m[1]!)
					const data: Record<string, unknown> = {}
					if (aliases.length) {
						for (const a of aliases) data[a] = { pullRequestReview: { id: 'PRR_70' } }
					} else {
						data.deletePullRequestReviewComment = { pullRequestReview: { id: 'PRR_70' } }
					}
					return Response.json({ data })
				}
				if (q.includes('nodes(ids:')) {
					const ids = (vars.ids as string[]) ?? []
					return Response.json({
						data: {
							nodes: ids.map((id) => ({
								id,
								state: reviewState,
								comments: { nodes: reviewComments.map((c) => ({ id: c.id })) }
							}))
						}
					})
				}
				if (q.includes('node(id:')) {
					return Response.json({
						data: {
							viewer: { login: viewerLogin },
							node: {
								id: vars.id,
								state: reviewState,
								body: 'Review summary',
								pullRequest: { state: 'OPEN', headRefOid: prHead, title: 'Fast review', changedFiles: 1 },
								comments: {
									totalCount: reviewComments.length,
									nodes: reviewComments.map((c) => ({
										id: c.id,
										path: c.path,
										line: c.line,
										startLine: null,
										originalLine: c.line,
										originalStartLine: null,
										outdated: false,
										diffHunk: '@@ -1 +1 @@\n+x',
										body: c.body
									}))
								}
							}
						}
					})
				}
				const prNum = Number(vars.pr ?? 7)
				const revId = prNum * 10
				const reviewNode = {
					id: `PRR_${revId}`,
					fullDatabaseId: String(revId),
					state: reviewState,
					body: `Summary #${prNum}`,
					comments: {
						totalCount: reviewComments.length,
						nodes: reviewComments.map((c) => ({
							id: c.id,
							path: c.path,
							line: c.line,
							startLine: null,
							originalLine: c.line,
							originalStartLine: null,
							outdated: false,
							diffHunk: '@@ -1 +1 @@\n+x',
							body: c.body
						}))
					}
				}
				return Response.json({
					data: {
						viewer: { login: viewerLogin },
						repository: {
							pullRequest: {
								state: 'OPEN',
								headRefOid: prHead,
								title: `PR #${prNum}`,
								changedFiles: 1,
								pending: { nodes: reviewState === 'PENDING' ? [reviewNode] : [] },
								recent: { totalCount: 1, nodes: reviewState === 'PENDING' ? [] : [{ id: reviewNode.id, fullDatabaseId: reviewNode.fullDatabaseId, state: reviewState, body: reviewNode.body }] }
							}
						}
					}
				})
			}
			return Response.json({ message: 'Not Found' }, { status: 404 })
		}
	})

	delete process.env.FACTORY_GH
	process.env.FACTORY_GH_API_URL = `http://127.0.0.1:${mockServer.port}`
	process.env.GH_TOKEN = 'test-token-alice'
	home = mkdtempSync(join(tmpdir(), 'review-fast-'))
	port = freePort()
	srv = startServer({
		home,
		port,
		webhookEveryMs: 0,
		nudgeEveryMs: 0,
		reconcileEveryMs: 0,
		t3Events: false,
		selfUpdate: false,
		cockpitPollTickMs: 0,
		reviewCacheTtlMs: 15_000
	})
})

afterEach(() => {
	srv.stop()
	mockServer.stop(true)
	rmSync(home, { recursive: true, force: true })
	clearGhCache()
	if (prevApiUrl === undefined) delete process.env.FACTORY_GH_API_URL
	else process.env.FACTORY_GH_API_URL = prevApiUrl
	if (prevGhToken === undefined) delete process.env.GH_TOKEN
	else process.env.GH_TOKEN = prevGhToken
	if (prevFactoryGh === undefined) delete process.env.FACTORY_GH
	else process.env.FACTORY_GH = prevFactoryGh
})

function seedReviewIssue(id: string, prs: number[], savedBy = 'alice') {
	const now = Date.now()
	const stack =
		prs.length > 1
			? JSON.stringify(prs.map((n, i) => ({ number: n, url: `https://github.com/acme/api/pull/${n}`, title: `PR ${n}`, baseRef: i === 0 ? 'main' : `b${prs[i - 1]}`, headRef: `b${n}`, state: 'open' })))
			: null
	srv.db
		.query(
			`insert into issues (id, title, repo, root, settings, state, pipeline, pr_url, pr_stack, created_at, updated_at)
			values ($id, 'Fast test', 'acme/api', $root, $settings, 'open', 'review', $prUrl, $stack, $now, $now)`
		)
		.run({
			id,
			root: home,
			settings: JSON.stringify({ settings: {}, sources: {} }),
			prUrl: `https://github.com/acme/api/pull/${prs[0]}`,
			stack,
			now
		})
	for (const n of prs) {
		const url = `https://github.com/acme/api/pull/${n}`
		srv.db
			.query(
				`insert into pr_reviews (id, issue_id, pr_url, round, head, review_id, review_url, login, recommend, blocking, comments, state, created_at)
				values ($rid, $id, $url, 1, $head, $revId, $revUrl, $login, 'approve', 0, 3, 'pending', $now)`
			)
			.run({ rid: `rv_${id}_${n}`, id, url, head: HEAD_A, revId: n * 10, revUrl: `${url}#pullrequestreview-${n * 10}`, login: savedBy, now })
	}
}

const api = async (method: string, path: string, body?: unknown) => {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, {
		method,
		...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
	})
	return { status: res.status, body: (await res.json()) as any }
}

describe('direct HTTP review fast path', () => {
	test('cold review open takes 1 GraphQL + 1 parallel /files call (zero /user and zero /reviews/:id), caches login & files', async () => {
		seedReviewIssue('i_fast', [7])
		const first = await api('GET', `/api/issues/i_fast/review?pr=${encodeURIComponent(PR7)}`)
		expect(first.status).toBe(200)
		expect(first.body.reviewId).toBe(70)
		expect(first.body.comments).toHaveLength(3)
		expect(first.body.files).toHaveLength(1)
		// Zero `/user` and zero `/reviews/70` calls: only `/graphql` and `/files`.
		expect(calls.map((c) => c.path).sort()).toEqual(['/graphql', '/repos/acme/api/pulls/7/files?per_page=100'])

		// Second read within fresh TTL is served straight from server cache with zero GitHub calls.
		calls = []
		const cached = await api('GET', `/api/issues/i_fast/review?pr=${encodeURIComponent(PR7)}`)
		expect(cached.status).toBe(200)
		expect(cached.body.reviewId).toBe(70)
		expect(calls).toHaveLength(0)

		// Direct live reviewDetail (e.g. after TTL expiry) checks live GraphQL by cached node_id and reuses prFilesCache while prHead is unchanged.
		const reval = await reviewDetail(PR7, 70, { expectedHead: HEAD_A })
		expect(reval.missing).toBe(false)
		expect(calls).toHaveLength(1)
		expect(calls[0]!.path).toBe('/graphql')
		expect(calls[0]!.body.variables).toEqual({ id: 'PRR_70' })

		// When the PR moves to a new head, reviewDetail automatically fetches fresh /files for the new commit.
		calls = []
		prHead = HEAD_B
		const moved = await reviewDetail(PR7, 70, { expectedHead: HEAD_A })
		expect(moved.missing).toBe(false)
		if (!moved.missing) {
			expect(moved.prHead).toBe(HEAD_B)
			expect(moved.files[0]!.patch).toContain(HEAD_B.slice(0, 7))
		}
		expect(calls.map((c) => c.path)).toEqual(['/graphql', '/repos/acme/api/pulls/7/files?per_page=100'])
	})

	test('cold review open still rejects mismatched login using GraphQL viewer.login without calling /user', async () => {
		viewerLogin = 'bob'
		seedReviewIssue('i_mismatch', [7], 'alice')
		const res = await api('GET', `/api/issues/i_mismatch/review?pr=${encodeURIComponent(PR7)}`)
		expect(res.status).toBe(409)
		expect(res.body.error).toContain('saved by @alice, and gh here reads GitHub as @bob')
		expect(calls.some((c) => c.path === '/user')).toBe(false)
	})

	test('login() caches per token and resets when GH_TOKEN changes', async () => {
		expect(await login()).toBe('alice')
		expect(await login()).toBe('alice')
		expect(calls.filter((c) => c.path === '/user')).toHaveLength(1)
		process.env.GH_TOKEN = 'test-token-bob'
		viewerLogin = 'bob'
		expect(await login()).toBe('bob')
		expect(calls.filter((c) => c.path === '/user')).toHaveLength(2)
	})

	test('prefetch warms the cache and deduplicates an overlapping open click', async () => {
		seedReviewIssue('i_pre', [7])
		const pre = await api('POST', '/api/issues/i_pre/review/prefetch', {})
		expect(pre.status).toBe(200)
		expect(pre.body).toEqual({ ok: true, warmed: 1 })
		// Click arrives while prefetch is in flight: attaches to the exact same GitHub fetch.
		const opened = await api('GET', `/api/issues/i_pre/review?pr=${encodeURIComponent(PR7)}`)
		expect(opened.status).toBe(200)
		expect(opened.body.reviewId).toBe(70)
		expect(calls.filter((c) => c.path === '/graphql')).toHaveLength(1)
		expect(calls.filter((c) => c.path.includes('/files'))).toHaveLength(1)
	})

	test('stale-while-revalidate returns cached payload with stale: true after fresh TTL expires', async () => {
		srv.stop()
		srv = startServer({
			home,
			port,
			webhookEveryMs: 0,
			nudgeEveryMs: 0,
			reconcileEveryMs: 0,
			t3Events: false,
			selfUpdate: false,
			cockpitPollTickMs: 0,
			reviewCacheTtlMs: 30
		})
		seedReviewIssue('i_swr', [7])
		const first = await api('GET', `/api/issues/i_swr/review?pr=${encodeURIComponent(PR7)}`)
		expect(first.status).toBe(200)
		expect(first.body.stale).toBeUndefined()
		await Bun.sleep(45)
		calls = []
		const stale = await api('GET', `/api/issues/i_swr/review?pr=${encodeURIComponent(PR7)}`)
		expect(stale.status).toBe(200)
		expect(stale.body.stale).toBe(true)
		// Background refresh kicked off and follow-up revalidate attaches to it cleanly.
		const fresh = await api('GET', `/api/issues/i_swr/review?pr=${encodeURIComponent(PR7)}&revalidate=1`)
		expect(fresh.status).toBe(200)
		expect(fresh.body.stale).toBeUndefined()
		expect(calls.filter((c) => c.path === '/graphql')).toHaveLength(1)
	})

	test('submit with 3 removed comments uses 1 verify + 1 batched aliased delete mutation + 1 submit POST (zero /user, zero /reviews/:id)', async () => {
		seedReviewIssue('i_sub3', [7])
		// Open once to populate node_id & login cache
		await api('GET', `/api/issues/i_sub3/review?pr=${encodeURIComponent(PR7)}`)
		calls = []
		const res = await api('POST', '/api/issues/i_sub3/review/submit', {
			event: 'approve',
			pr: PR7,
			reviewIds: [70],
			body: 'Updated body',
			removeComments: ['PRRC_1', 'PRRC_2', 'PRRC_3']
		})
		expect(res.status).toBe(200)
		expect(res.body.submitted).toHaveLength(1)
		expect(calls.map((c) => c.path)).toEqual(['/graphql', '/graphql', '/repos/acme/api/pulls/7/reviews/70/events'])
		// Verify the delete call batched all 3 comments into one aliased mutation
		const delQuery = calls[1]!.body.query as string
		expect(delQuery).toContain('d0: deletePullRequestReviewComment')
		expect(delQuery).toContain('d1: deletePullRequestReviewComment')
		expect(delQuery).toContain('d2: deletePullRequestReviewComment')
		expect(calls[1]!.body.variables).toEqual({ c0: 'PRRC_1', c1: 'PRRC_2', c2: 'PRRC_3' })
	})

	test('stack submit with comment removals on 2 PRs pre-checks both in a single GraphQL nodes(ids) query', async () => {
		seedReviewIssue('i_stack', [7, 8])
		await Promise.all([
			api('GET', `/api/issues/i_stack/review?pr=${encodeURIComponent(PR7)}`),
			api('GET', `/api/issues/i_stack/review?pr=${encodeURIComponent(PR8)}`)
		])
		calls = []
		const res = await api('POST', '/api/issues/i_stack/review/submit', {
			event: 'recommended',
			all: true,
			reviewIds: [70, 80],
			overrides: {
				'70': { event: 'approve', removeComments: ['PRRC_1', 'PRRC_2'] },
				'80': { event: 'comment', removeComments: ['PRRC_3'] }
			}
		})
		expect(res.status).toBe(200)
		expect(res.body.submitted).toHaveLength(2)
		// 1 batched nodes(ids) verify + 1 batched delete(#7) + 1 submit(#7) + 1 single delete(#8) + 1 submit(#8) = 5 calls total
		expect(calls.map((c) => c.path)).toEqual([
			'/graphql',
			'/graphql',
			'/repos/acme/api/pulls/7/reviews/70/events',
			'/graphql',
			'/repos/acme/api/pulls/8/reviews/80/events'
		])
		expect(calls[0]!.body.query).toContain('nodes(ids: $ids)')
		expect(calls[0]!.body.variables.ids).toEqual(['PRR_70', 'PRR_80'])
	})

	test('deleteReviewComments batches multiple ids and reviewDetail falls back cleanly on already-submitted reviews', async () => {
		reviewState = 'APPROVED'
		const detail = await reviewDetail(PR7, 70)
		expect(detail.missing).toBe(false)
		if (!detail.missing) {
			expect(detail.state).toBe('APPROVED')
			expect(detail.comments).toHaveLength(3)
		}
		calls = []
		await deleteReviewComments(['PRRC_1', 'PRRC_2'])
		expect(calls).toHaveLength(1)
		expect(calls[0]!.body.query).toContain('d0: deletePullRequestReviewComment')
		expect(calls[0]!.body.query).toContain('d1: deletePullRequestReviewComment')
	})
})
