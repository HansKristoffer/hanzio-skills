import { afterEach, describe, expect, test } from 'bun:test'
import { FakeT3ToolError, fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'
import { readT3CockpitSnapshot } from '../../.claude/skills/factory/app/t3mcp.ts'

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

	test('readT3CockpitSnapshot handles real T3 MCP format (allProjects, paginated projects, markdown links, assistant_message items, parallel linked envs, and MCP isError)', async () => {
		const listArgsSeen: Record<string, unknown>[] = []
		let activeEnvPolls = 0
		let peakEnvPolls = 0
		t3 = fakeT3Server({
			async onTool(name, args) {
				if (name === 't3_environment_links') {
					return {
						environmentId: 'd308-local',
						links: [
							{ environmentId: 'env-a', label: 'Mini', status: 'connected' },
							{ environmentId: 'env-b', label: 'Laptop', status: 'connected' }
						]
					}
				}
				if (name === 't3_project_list') {
					if (args.cursor === undefined) {
						return {
							projects: [{ id: 'p1', name: 'api', repository: { canonicalKey: 'github.com/acme/api' } }],
							hasMore: true,
							nextCursor: 1
						}
					}
					return {
						projects: [{ id: 'p2', name: 'web', repository: { canonicalKey: 'github.com/acme/web' } }],
						hasMore: false
					}
				}
				if (name === 't3_thread_list') {
					listArgsSeen.push(args)
					activeEnvPolls++
					peakEnvPolls = Math.max(peakEnvPolls, activeEnvPolls)
					await Bun.sleep(40)
					activeEnvPolls--
					if (args.allProjects !== true) {
						return new FakeT3ToolError('target_required', 'Specify projectId or allProjects: true')
					}
					const envId = String(args.environmentId ?? 'd308-local')
					return {
						threads: [
							{
								id: `th-${envId}`,
								projectId: envId === 'd308-local' ? 'p2' : 'p1',
								title: `Live ${envId}`,
								branch: `feat/${envId}`,
								updatedAt: '2026-12-03T10:00:00.000Z',
								link: `[Live ${envId}](t3-thread://v2/${envId}/th-${envId})`,
								isRunning: envId === 'd308-local'
							}
						]
					}
				}
				if (name === 't3_thread_read') {
					return {
						items: [
							{ type: 'user_message', text: 'Ship it' },
							{ type: 'assistant_message', text: 'All checks green and ready to land.' }
						],
						activeWork: { pendingBackgroundTasks: 0, pendingRequestCount: 0 }
					}
				}
				if (name === 't3_failing_tool') {
					return new FakeT3ToolError('target_required', 'Specify projectId or allProjects: true')
				}
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const snap = await readT3CockpitSnapshot({
			callTool: h.server.t3events.callTool,
			includeLinkedMachines: true,
			maxThreadReadsPerPass: 3
		})
		expect(snap.ok).toBe(true)
		expect(snap.environments.map((e) => [e.id, e.local, e.reachable])).toEqual([
			['d308-local', true, true],
			['env-a', false, true],
			['env-b', false, true]
		])
		// All 3 environments polled concurrently instead of sequentially.
		expect(peakEnvPolls).toBeGreaterThanOrEqual(2)
		expect(listArgsSeen.every((a) => a.allProjects === true && a.includeSubagents === false)).toBe(true)
		expect(snap.threads).toHaveLength(3)
		const localThread = snap.threads.find((t) => t.threadId === 'th-d308-local')!
		expect(localThread.isLocal).toBe(true)
		// Second page of t3_project_list mapped p2 -> acme/web.
		expect(localThread.repo).toBe('acme/web')
		// Markdown t3-thread://v2/... link unwrapped and normalized to https://app.t3.codes/threads/...
		expect(localThread.link).toBe('https://app.t3.codes/threads/d308-local/th-d308-local')
		// assistant_message inside items[] extracted cleanly.
		expect(localThread.lastAssistantExcerpt).toBe('All checks green and ready to land.')

		// MCP tool-level isError: true surfaces as ok: false instead of silent empty success.
		const errRes = await h.server.t3events.callTool('t3_failing_tool', {})
		expect(errRes.ok).toBe(false)
		expect(errRes.error).toContain('Specify projectId or allProjects: true')
	})

	test('a tool that refuses its arguments marks the machine unreachable instead of reading as no threads', async () => {
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { environmentId: 'env-here', links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return new FakeT3ToolError('target_required', 'Pass projectId, or allProjects: true for every project.')
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const res = await h.server.t3events.callTool('t3_thread_list', {})
		expect(res).toEqual({ ok: false, error: 'Pass projectId, or allProjects: true for every project.' })

		const snap = await readT3CockpitSnapshot({ callTool: h.server.t3events.callTool, includeLinkedMachines: false, maxThreadReadsPerPass: 0 })
		expect(snap.ok).toBe(false)
		expect(snap.error).toBe('Pass projectId, or allProjects: true for every project.')
	})

	test('only a turn in progress reads as running: cancelled, idle and rolled-back threads do not', async () => {
		const statuses = ['running', 'waiting', 'queued', 'cancelled', 'idle', 'rolled_back', 'completed', 'interrupted']
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') {
					return { threads: statuses.map((status) => ({ threadId: status, projectId: 'p', title: status, status, updatedAt: '2026-12-02T10:00:00Z' })) }
				}
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const snap = await readT3CockpitSnapshot({ callTool: h.server.t3events.callTool, includeLinkedMachines: false, maxThreadReadsPerPass: 0 })

		expect(snap.threads.filter((t) => t.running).map((t) => t.status)).toEqual(['running', 'waiting', 'queued'])
	})

	test('paginates t3_thread_list past page 1, recovers older requiredThreadIds, and extracts linearUrls from messages', async () => {
		const nowIso = new Date().toISOString()
		const oldIso = new Date(Date.now() - 20 * 86_400_000).toISOString()
		const pagesSeen: Array<string | undefined> = []
		const readIds: string[] = []
		t3 = fakeT3Server({
			onTool(name, args) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [{ id: 'p1', workspaceRoot: '/tmp/acme-app', title: 'app' }] }
				if (name === 't3_thread_list') {
					pagesSeen.push(args.cursor ? String(args.cursor) : undefined)
					if (!args.cursor) {
						return {
							threads: [{ id: 'th-484', projectId: 'p1', title: '484', branch: null, updatedAt: nowIso, status: 'idle', link: 't3-thread://v2/env-local/th-484' }],
							nextCursor: 'page-2'
						}
					}
					return {
						threads: [{ id: 'th-page2', projectId: 'p1', title: 'NINJ-422 · Billing check', branch: null, updatedAt: nowIso, status: 'idle', link: 't3-thread://v2/env-local/th-page2' }],
						nextCursor: null
					}
				}
				if (name === 't3_thread_read') {
					const tid = String(args.threadId)
					readIds.push(tid)
					if (tid === 'th-484') {
						return {
							items: [{ type: 'user_message', text: 'Please look at https://linear.app/acme/issue/NINJ-484/wrong-total' }],
							activeWork: { pendingBackgroundTasks: 0, pendingRequestCount: 1 }
						}
					}
					if (tid === 'th-older-factory') {
						return {
							thread: { id: 'th-older-factory', projectId: 'p1', title: 'NINJ-270 · Older open case', updatedAt: oldIso, status: 'idle', link: 't3-thread://v2/env-local/th-older-factory' },
							items: [{ type: 'assistant_message', text: 'Waiting on your call (1A / 1B).' }],
							activeWork: { pendingBackgroundTasks: 0, pendingRequestCount: 0 }
						}
					}
					return { items: [], activeWork: { pendingBackgroundTasks: 0, pendingRequestCount: 0 } }
				}
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		h = setup({ t3Events: false })

		const snap = await readT3CockpitSnapshot({
			callTool: h.server.t3events.callTool,
			includeLinkedMachines: false,
			maxThreadReadsPerPass: 6,
			requiredThreadIds: ['th-older-factory']
		})
		expect(pagesSeen).toEqual([undefined, 'page-2'])
		expect(snap.threads.map((t) => t.threadId)).toEqual(expect.arrayContaining(['th-484', 'th-page2', 'th-older-factory']))
		const t484 = snap.threads.find((t) => t.threadId === 'th-484')!
		expect(t484.linearUrls).toEqual(['https://linear.app/acme/issue/NINJ-484'])
		expect(t484.pendingRequestCount).toBe(1)
		const tOld = snap.threads.find((t) => t.threadId === 'th-older-factory')!
		expect(tOld.link).toBe('https://app.t3.codes/threads/env-local/th-older-factory')
		expect(tOld.lastAssistantExcerpt).toContain('1A / 1B')
		expect(readIds).toContain('th-older-factory')
	})
})
