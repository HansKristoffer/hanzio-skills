import { afterEach, describe, expect, test } from 'bun:test'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import { readT3CockpitSnapshot } from './t3mcp.ts'

describe('t3events shared single-flight callTool and t3mcp snapshot reader', () => {
	let h: Harness | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		t3?.stop()
		h = null
		t3 = null
		delete process.env.FACTORY_T3_URL
	})

	test('single-flight signIn shares one token between SSE and concurrent callTool without revoking', async () => {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				return { ok: true }
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: true })

		const [r1, r2] = await Promise.all([
			h.server.t3events.callTool('t3_environment_links', {}),
			h.server.t3events.callTool('t3_environment_links', {})
		])
		expect(r1.ok).toBe(true)
		expect(r2.ok).toBe(true)
		expect(t3.state.tokens).toHaveLength(1)
		expect(t3.state.revoked).toHaveLength(0)
	})

	test('callTool works when t3Events is disabled and re-signs in cleanly on 401', async () => {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				return { ok: true }
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const first = await h.server.t3events.callTool('t3_environment_links', {})
		expect(first.ok).toBe(true)
		expect(t3.state.tokens).toHaveLength(1)

		// Invalidate the stored token and verify callTool recovers cleanly via compare-and-clear.
		const oldToken = t3.state.tokens[0]!
		t3.invalidateToken(oldToken)
		const second = await h.server.t3events.callTool('t3_environment_links', {})
		expect(second.ok).toBe(true)
		expect(t3.state.tokens).toHaveLength(2)
	})

	test('readT3CockpitSnapshot reads local and reachable linked environments, lists unreachable ones, and caps t3_thread_read', async () => {
		const readCalls: string[] = []
		t3 = fakeT3Server({
			onTool(name, args) {
				if (name === 't3_environment_links') {
					return {
						local: { environmentId: 'env-local', label: 'Workstation' },
						links: [
							{ environmentId: 'env-mac', label: 'Laptop', status: 'reachable' },
							{ environmentId: 'env-box', label: 'Offline Box', status: 'unreachable', lastError: 'connection refused' }
						]
					}
				}
				if (name === 't3_project_list') {
					if (args.environmentId === 'env-mac') {
						return { projects: [{ projectId: 'p-mac', repositoryIdentity: { canonicalKey: 'github.com/acme/api' } }] }
					}
					return { projects: [{ projectId: 'p-local', repositoryIdentity: { canonicalKey: 'github.com/acme/app' } }] }
				}
				if (name === 't3_thread_list') {
					if (args.environmentId === 'env-mac') {
						return {
							threads: [
								{
									threadId: 'th-remote-1',
									projectId: 'p-mac',
									title: 'Remote experiment',
									status: 'completed',
									settled: false,
									updatedAt: '2026-12-02T10:00:00Z',
									pullRequests: []
								}
							]
						}
					}
					return {
						threads: [
							{
								threadId: 'th-local-1',
								projectId: 'p-local',
								title: 'TEAM-101 billing fix',
								status: 'running',
								settled: false,
								pendingBackgroundTasks: ['b1'],
								updatedAt: '2026-12-02T11:00:00Z',
								pullRequests: [{ repository: 'acme/app', number: 101, url: 'https://github.com/acme/app/pull/101', state: 'open' }]
							},
							{
								threadId: 'th-local-2',
								projectId: 'p-local',
								title: 'Older thread',
								status: 'completed',
								settled: false,
								updatedAt: '2026-12-02T09:00:00Z',
								pullRequests: []
							},
							{
								threadId: 'th-child',
								parentThreadId: 'th-local-1',
								projectId: 'p-local',
								title: 'Child subagent',
								status: 'completed',
								updatedAt: '2026-12-02T11:01:00Z'
							}
						]
					}
				}
				if (name === 't3_thread_read') {
					readCalls.push(String(args.threadId))
					return {
						thread: { pendingRequestCount: args.threadId === 'th-local-1' ? 1 : 0, branch: `feat/${args.threadId}` },
						recentRuns: [{ requestedAt: '2026-12-02T11:00:00Z' }],
						messages: [{ role: 'assistant', text: 'Ready for review.' }]
					}
				}
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const snap = await readT3CockpitSnapshot({
			callTool: h.server.t3events.callTool,
			includeLinkedMachines: true,
			maxThreadReadsPerPass: 2
		})

		expect(snap.ok).toBe(true)
		expect(snap.environments.map((e) => [e.id, e.reachable])).toEqual([
			['env-local', true],
			['env-mac', true],
			['env-box', false]
		])
		// Child subagent excluded; 3 root threads kept across local + reachable linked machine.
		expect(snap.threads.map((t) => t.threadId)).toEqual(['th-local-1', 'th-remote-1', 'th-local-2'])
		expect(snap.threads[0]!.pendingBackgroundTasks).toBe(1)
		expect(snap.threads[0]!.pendingRequestCount).toBe(1)
		expect(snap.threads[1]!.isLocal).toBe(false)
		// Capped to 2 t3_thread_read calls (newest 2 threads).
		expect(readCalls.sort()).toEqual(['th-local-1', 'th-remote-1'])

		// Second pass skips unchanged enriched threads and enriches the remaining one.
		readCalls.length = 0
		const snap2 = await readT3CockpitSnapshot({
			callTool: h.server.t3events.callTool,
			includeLinkedMachines: true,
			maxThreadReadsPerPass: 2,
			previousThreads: snap.threads
		})
		expect(readCalls).toEqual(['th-local-2'])
		expect(snap2.threads.find((t) => t.threadId === 'th-local-1')?.pendingRequestCount).toBe(1)
	})
})
