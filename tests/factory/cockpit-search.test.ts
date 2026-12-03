import { afterEach, describe, expect, test } from 'bun:test'
import { setup, type Harness } from './fixtures/harness.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'

describe('GET /api/cockpit/search live Linear + GitHub search', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null

	afterEach(() => {
		h?.close()
		lin?.stop()
		h = null
		lin = null
		delete process.env.FACTORY_LINEAR_URL
	})

	test('searches Linear issues and GitHub PRs/issues in parallel, respects workspace scope, and stays read-only', async () => {
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-404',
					identifier: 'TEAM-404',
					teamKey: 'TEAM',
					title: 'Migrate billing webhook retries to queue',
					url: 'https://linear.app/acme/issue/TEAM-404',
					stateName: 'In Progress',
					stateType: 'started',
					assigneeName: 'person-1',
					assignedToMe: false
				},
				{
					id: 'lin-901',
					identifier: 'PROJ-901',
					teamKey: 'PROJ',
					title: 'Migrate billing export docs',
					url: 'https://linear.app/acme/issue/PROJ-901',
					stateName: 'Backlog',
					stateType: 'backlog',
					assigneeName: null,
					assignedToMe: false
				}
			]
		})
		process.env.FACTORY_LINEAR_URL = lin.url

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		const wsRes = await h.call('POST', '/api/workspaces', {
			name: 'Core Platform',
			repos: ['acme/app', 'acme/api'],
			linearTeams: ['TEAM']
		})
		expect(wsRes.status).toBe(201)
		const wsId = (wsRes.body.workspace?.id ?? wsRes.body.id) as string

		h.gh.replies({
			'cockpit-live-search': {
				out: {
					data: {
						rateLimit: { remaining: 4900 },
						search: {
							nodes: [
								{
									__typename: 'PullRequest',
									number: 212,
									title: 'feat(billing): retry failed webhooks',
									url: 'https://github.com/acme/api/pull/212',
									state: 'OPEN',
									isDraft: false,
									updatedAt: '2026-12-02T10:00:00Z',
									author: { login: 'person-2' },
									repository: { nameWithOwner: 'acme/api' }
								},
								{
									__typename: 'Issue',
									number: 89,
									title: 'Billing webhook timeout on burst traffic',
									url: 'https://github.com/acme/app/issues/89',
									state: 'OPEN',
									updatedAt: '2026-12-02T09:00:00Z',
									author: { login: 'person-3' },
									repository: { nameWithOwner: 'acme/app' }
								}
							]
						}
					}
				}
			}
		})

		// Queries shorter than 2 chars return empty without hitting GitHub or Linear.
		const shortRes = await h.call('GET', '/api/cockpit/search?q=a')
		expect(shortRes.status).toBe(200)
		expect(shortRes.body.github.items).toHaveLength(0)
		expect(shortRes.body.linear.items).toHaveLength(0)
		expect(h.gh.calls()).toHaveLength(0)

		// Scoped workspace search filters Linear to TEAM and passes workspace repos to GitHub.
		const res = await h.call('GET', `/api/cockpit/search?q=billing&scope=${encodeURIComponent(`ws:${wsId}`)}`)
		expect(res.status).toBe(200)
		expect(res.body.linear.connected).toBe(true)
		expect(res.body.linear.ok).toBe(true)
		expect(res.body.linear.items.map((x: any) => x.identifier)).toEqual(['TEAM-404'])
		expect(res.body.github.ok).toBe(true)
		expect(res.body.github.items).toEqual([
			expect.objectContaining({ kind: 'pr', repo: 'acme/api', number: 212, state: 'open', url: 'https://github.com/acme/api/pull/212' }),
			expect.objectContaining({ kind: 'issue', repo: 'acme/app', number: 89, state: 'open', url: 'https://github.com/acme/app/issues/89' })
		])

		const ghCall = h.gh.calls().find((c) => c.args.some((a) => a.includes('repo:acme/app')))
		expect(ghCall).toBeTruthy()
		expect(ghCall!.args.some((a) => a.includes('repo:acme/api'))).toBe(true)
		expect(lin.mutations()).toHaveLength(0)

		// Unscoped search returns both TEAM and PROJ Linear issues and supports exact ID lookup.
		const exactRes = await h.call('GET', '/api/cockpit/search?q=PROJ-901')
		expect(exactRes.status).toBe(200)
		expect(exactRes.body.linear.items.map((x: any) => x.identifier)).toEqual(['PROJ-901'])
	})

	test('returns connected: false for Linear when no API key is configured while still searching GitHub', async () => {
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		h.gh.replies({
			'cockpit-live-search': {
				out: {
					data: {
						rateLimit: { remaining: 4950 },
						search: {
							nodes: [
								{
									__typename: 'PullRequest',
									number: 42,
									title: 'fix: cache invalidation',
									url: 'https://github.com/acme/app/pull/42',
									state: 'OPEN',
									isDraft: true,
									updatedAt: '2026-12-02T10:00:00Z',
									author: { login: 'person-1' },
									repository: { nameWithOwner: 'acme/app' }
								}
							]
						}
					}
				}
			}
		})

		const res = await h.call('GET', '/api/cockpit/search?q=%2342')
		expect(res.status).toBe(200)
		expect(res.body.linear).toEqual({ connected: false, ok: true, error: null, items: [] })
		expect(res.body.github.ok).toBe(true)
		expect(res.body.github.items[0]).toMatchObject({ kind: 'pr', number: 42, state: 'draft', url: 'https://github.com/acme/app/pull/42' })
		// Leading '#' is normalized for GitHub search query.
		expect(h.gh.calls()[0]!.args.some((a) => a.startsWith('q=42 '))).toBe(true)
	})
})
