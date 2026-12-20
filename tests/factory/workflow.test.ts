import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIGRATIONS, openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { outcomeShape, RESULT_SHAPES, type ResultKind } from '../../.claude/skills/factory/app/results.ts'
import { createSelfUpdater, REV_FILE } from '../../.claude/skills/factory/app/self-update.ts'
import type { T3McpCallResult } from '../../.claude/skills/factory/app/t3events.ts'
import { loadWorkflowConfig, syncWorkflowFiles } from '../../.claude/skills/factory/app/workflow.ts'
import { runStage, shapeToSchema, threadIdOf } from '../../.claude/skills/factory/workflows/_lib/factory.ts'
import { scratchRepo, setup, tempDir } from './fixtures/harness.ts'
import { rawPr } from './fixtures/pr-builder.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
	while (cleanups.length) cleanups.pop()!()
})

function mockWriter(overrides: Partial<Record<string, (args: Record<string, unknown>) => Promise<T3McpCallResult> | T3McpCallResult>> = {}) {
	const calls: { name: string; args: Record<string, unknown> }[] = []
	let seq = 0
	const writer = async (name: string, args: Record<string, unknown> = {}): Promise<T3McpCallResult> => {
		calls.push({ name, args })
		const key = name === 't3_workflow' ? `t3_workflow:${String(args.action ?? '')}` : name
		if (overrides[key]) return await overrides[key]!(args)
		if (name === 't3_workflow' && args.action === 'start') {
			return { ok: true, data: { run: { id: `t3run_${++seq}`, status: 'running' } } }
		}
		if (name === 't3_workflow' && args.action === 'signal') return { ok: true, data: { delivery: 'delivered' } }
		if (name === 't3_workflow' && args.action === 'cancel') return { ok: true, data: { ok: true } }
		if (name === 't3_thread_send') return { ok: true, data: { messageId: `msg_${++seq}`, delivery: 'queued' } }
		return { ok: true, data: {} }
	}
	return { calls, writer }
}

/** Tiny synchronous Effect/T3 runner to execute bundled workflow bodies directly against a live localhost Factory server. */
function makeWorkflowHarness(handlers: {
	agent: (name: string, opts: Record<string, unknown>) => { value: any; thread: { threadId: string } }
	wait?: (name: string, opts: Record<string, unknown>) => unknown
}) {
	class StopSignal {
		constructor(
			public readonly kind: 'stop' | 'skip',
			public readonly reason: string
		) {}
	}
	const eff = <T>(run: () => Promise<T>) => ({
		run,
		*[Symbol.iterator]() {
			return (yield run) as T
		}
	})
	const runGen = async (genFn: () => Generator<any, any, any>) => {
		const gen = genFn()
		let next = gen.next()
		while (!next.done) {
			const val = await (typeof next.value === 'function' ? next.value() : next.value)
			next = gen.next(val)
		}
		return next.value
	}
	const Effect = {
		gen: (fn: () => Generator<any, any, any>) => eff(() => runGen(fn)),
		fn: (fn: (...args: any[]) => Generator<any, any, any>) => (...args: any[]) => runGen(() => fn(...args)),
		tryPromise: (fn: () => Promise<any>) => eff(fn)
	}
	const Schema: Record<string, any> = {
		Json: { kind: 'json' },
		Void: { kind: 'void' },
		String: { kind: 'string' },
		Number: { kind: 'number' },
		Boolean: { kind: 'boolean' },
		Literal: (v: unknown) => ({ kind: 'literal', value: v }),
		Literals: (vs: unknown[]) => ({ kind: 'literals', values: vs }),
		Array: (of: unknown) => ({ kind: 'array', of, check: (r: unknown) => ({ kind: 'array', of, r }) }),
		isMaxLength: (max: number) => ({ max }),
		optional: (inner: unknown) => ({ kind: 'optional', inner }),
		Struct: (fields: Record<string, unknown>) => ({ kind: 'struct', fields }),
		Union: (members: unknown[]) => ({ kind: 'union', members })
	}
	const steps: string[] = []
	const agents: { name: string; opts: Record<string, unknown> }[] = []
	let registered: { name: string; opts: any; body: (payload: any) => Promise<any> } | null = null
	const T3 = {
		Tick: { kind: 'tick' },
		every: (interval: string) => ({ every: interval }),
		workflow: (name: string, opts: any, body: (payload: any) => Promise<any>) => {
			registered = { name, opts, body }
		},
		step: (name: string, _opts: any, effect: any) =>
			eff(async () => {
				steps.push(name)
				return await (typeof effect?.run === 'function' ? effect.run() : Promise.resolve(effect))
			}),
		agent: (name: string, opts: Record<string, unknown>) =>
			eff(async () => {
				agents.push({ name, opts })
				return handlers.agent(name, opts)
			}),
		wait: (name: string, opts: Record<string, unknown>) =>
			eff(async () => {
				steps.push(`wait:${name}`)
				return handlers.wait ? handlers.wait(name, opts) : { _tag: 'None' }
			}),
		subject: () => eff(async () => undefined),
		title: () => eff(async () => undefined),
		stop: (reason: string) =>
			eff(async () => {
				throw new StopSignal('stop', reason)
			}),
		skip: (reason: string) =>
			eff(async () => {
				throw new StopSignal('skip', reason)
			})
	}
	async function executeBundled(filePath: string, payload: unknown) {
		const prev = { T3: (globalThis as any).T3, Effect: (globalThis as any).Effect, Schema: (globalThis as any).Schema }
		;(globalThis as any).T3 = T3
		;(globalThis as any).Effect = Effect
		;(globalThis as any).Schema = Schema
		try {
			const code = readFileSync(filePath, 'utf8')
			const fn = new Function(code)
			fn()
			if (!registered) throw new Error(`Workflow file ${filePath} did not register a workflow`)
			try {
				const value = await registered.body(payload)
				return { outcome: 'completed' as const, value, steps, agents, opts: registered.opts }
			} catch (err) {
				if (err instanceof StopSignal) return { outcome: err.kind, reason: err.reason, steps, agents, opts: registered.opts }
				throw err
			}
		} finally {
			;(globalThis as any).T3 = prev.T3
			;(globalThis as any).Effect = prev.Effect
			;(globalThis as any).Schema = prev.Schema
		}
	}
	return { executeBundled, Effect, Schema, T3, steps, agents }
}

describe('workflow sync, config, CLI and shape conversion', () => {
	test('syncWorkflowFiles bundles all four workflows inline with no effect imports and skips unchanged files', async () => {
		const targetDir = tempDir('factory-wf-sync-')
		const first = await syncWorkflowFiles({ targetDir })
		expect(first.updated).toEqual(['factory-build.ts', 'factory-intake.ts', 'factory-ninja.ts', 'factory-review.ts'])
		expect(first.unchanged).toEqual([])
		for (const file of first.updated) {
			const content = readFileSync(join(targetDir, file), 'utf8')
			expect(content).not.toMatch(/from\s+['"]effect/)
			expect(content).not.toContain('./_lib/factory.ts')
			expect(content).toContain('workflow(')
		}
		const second = await syncWorkflowFiles({ targetDir })
		expect(second.updated).toEqual([])
		expect(second.unchanged).toEqual(['factory-build.ts', 'factory-intake.ts', 'factory-ninja.ts', 'factory-review.ts'])
	})

	test('shapeToSchema converts every outcomeShape in app/results.ts and threadIdOf handles AgentThread objects', () => {
		const FakeSchema = {
			String: { kind: 'string' },
			Number: { kind: 'number' },
			Boolean: { kind: 'boolean' },
			Literal: (v: unknown) => ({ kind: 'literal', value: v }),
			Array: (of: unknown) => ({ kind: 'array', of, check: (rule: unknown) => ({ kind: 'array', of, rule }) }),
			isMaxLength: (max: number) => ({ max }),
			optional: (inner: unknown) => ({ kind: 'optional', inner }),
			Struct: (fields: Record<string, unknown>) => ({ kind: 'struct', fields }),
			Union: (members: unknown[]) => ({ kind: 'union', members })
		}
		for (const kind of Object.keys(RESULT_SHAPES) as ResultKind[]) {
			const converted = shapeToSchema(FakeSchema, outcomeShape(kind))
			expect(converted.kind).toBe('union')
			expect(converted.members.length).toBeGreaterThanOrEqual(3)
		}
		expect(threadIdOf({ threadId: 'wf-thread-1', environment: 'local' })).toBe('wf-thread-1')
		expect(threadIdOf('wf-thread-2')).toBe('wf-thread-2')
		expect(threadIdOf(null)).toBeNull()
	})

	test('loadWorkflowConfig fails closed when absent or invalid and parses schedule/intake options', () => {
		const home = tempDir('factory-wf-cfg-')
		expect(loadWorkflowConfig(home)).toEqual({ enabled: false, schedules: { intake: false, ninja: false }, intake: {}, ninja: {} })
		writeFileSync(join(home, 'workflows.json'), '{broken json')
		expect(loadWorkflowConfig(home).enabled).toBe(false)
		writeFileSync(
			join(home, 'workflows.json'),
			JSON.stringify({
				enabled: true,
				project: '/repo/main',
				schedules: { intake: true, ninja: false },
				intake: { repos: ['acme/api'], maxActive: 6, maxPerTick: 2, prompt: 'Only P1 bugs' },
				ninja: { project: '/repo/kanpla' }
			})
		)
		expect(loadWorkflowConfig(home)).toEqual({
			enabled: true,
			project: '/repo/main',
			schedules: { intake: true, ninja: false },
			intake: { repos: ['acme/api'], maxActive: 6, maxPerTick: 2, prompt: 'Only P1 bugs' },
			ninja: { project: '/repo/kanpla' }
		})
	})

	test('CLI workflows sync, status, start and cancel subcommands all work end-to-end', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const targetDir = tempDir('factory-wf-cli-')
		const cliPath = join(import.meta.dir, '../../.claude/skills/factory/app/cli.ts')
		const runCli = async (args: string[], threadId?: string) => {
			const env: Record<string, string | undefined> = {
				...process.env,
				FACTORY_HOME: h.home,
				FACTORY_PORT: String(h.port),
				...(threadId ? { T3CODE_THREAD_ID: threadId } : {})
			}
			delete env.FACTORY_VERSION
			const proc = Bun.spawn([process.execPath, cliPath, ...args], {
				env,
				stdout: 'pipe',
				stderr: 'pipe'
			})
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
			return { code, out: out.trim(), err: err.trim() }
		}

		const synced = await runCli(['workflows', 'sync', '--target', targetDir])
		expect(synced.code).toBe(0)
		expect(JSON.parse(synced.out).updated).toHaveLength(4)

		const st = await runCli(['workflows', 'status'])
		expect(st.code).toBe(0)
		expect(JSON.parse(st.out).activeRuns).toEqual([])

		expect((await h.as('cli-th-1')('POST', '/api/issue/start', { cwd: repo.work, title: 'CLI test', body: 'Body' })).status).toBe(200)
		const started = await runCli(['workflows', 'start', '--entry', 'plan'], 'cli-th-1')
		expect(started.code).toBe(0)
		expect(JSON.parse(started.out).workflow.runId).toBe('t3run_1')

		const cancelled = await runCli(['workflows', 'cancel', '--issue', 'cli-th-1', '--reason', 'Done testing'])
		expect(cancelled.code).toBe(0)
		expect(JSON.parse(cancelled.out).cancelled).toBe('t3run_1')
	})

	test('Agentgate self-updater syncs workflows on workflow-only revision changes', async () => {
		const home = tempDir('factory-wf-rev-home-')
		const skillDir = tempDir('factory-wf-rev-skill-')
		const appDir = join(skillDir, 'app')
		mkdirSync(appDir, { recursive: true })
		writeFileSync(join(appDir, 'server.ts'), '// v1\n')
		writeFileSync(join(skillDir, REV_FILE), 'rev-1\n')

		let applied = 0
		const updater = createSelfUpdater({
			home,
			port: 4440,
			skillDir,
			appDir,
			revCheckEveryMs: 0,
			runReload: async () => true,
			onRevApplied: async () => {
				applied++
			}
		})
		cleanups.push(() => updater.stop())
		writeFileSync(join(skillDir, REV_FILE), 'rev-2\n')
		await updater.checkRev()
		await updater.waitIdle()
		expect(applied).toBe(1)
	})
})

describe('workflow ownership, races, cancellation, signals and self-close', () => {
	test('atomic start prevents concurrent duplicate starts, requires workflowToken, and protects against stale onEnd or failed cancel', async () => {
		let releaseStart!: () => void
		const startGate = new Promise<void>((r) => {
			releaseStart = r
		})
		let failCancel = true
		const mock = mockWriter({
			't3_workflow:start': async () => {
				await startGate
				return { ok: true, data: { run: { id: 't3run_atomic_1', status: 'running' } } }
			},
			't3_workflow:cancel': async () => (failCancel ? { ok: false, error: 'T3 unavailable' } : { ok: true, data: { ok: true } })
		})
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const as = h.as('th-race')
		await as('POST', '/api/issue/start', { cwd: repo.work, title: 'Race test', body: 'Details' })

		// Two overlapping starts: only one reserves ownership and calls T3.
		const p1 = as('POST', '/api/issue/workflow/start', { scope: 'build' })
		const p2 = as('POST', '/api/issue/workflow/start', { scope: 'build' })
		releaseStart()
		const [r1, r2] = await Promise.all([p1, p2])
		expect([r1.status, r2.status].sort()).toEqual([200, 409])
		const okStart = r1.status === 200 ? r1 : r2
		const token = okStart.body.workflow.token as string
		expect(mock.calls.filter((c) => c.name === 't3_workflow' && c.args.action === 'start')).toHaveLength(1)

		// Wrong token is rejected on workflow mutations.
		expect((await as('POST', '/api/issue/run', { stage: 'plan', workflow: true, workflowToken: 'wrong' })).status).toBe(409)
		expect((await as('POST', '/api/issue/status', { workflow: true, workflowToken: 'wrong', workflowWait: 'w/1' })).status).toBe(409)

		// Failed T3 cancel returns 502 and preserves ownership.
		const badCancel = await h.call('POST', '/api/issue/workflow/cancel', { issue: 'th-race', reason: 'Stop' })
		expect(badCancel.status).toBe(502)
		expect((await as('POST', '/api/issue/status', {})).body.workflow?.runId).toBe('t3run_atomic_1')

		// Delayed stale onEnd from another run does NOT clear ownership.
		const staleEnd = await as('POST', '/api/issue/workflow/end', { runId: 't3run_old', workflowToken: 'old_tok', outcome: 'cancelled' })
		expect(staleEnd.status).toBe(200)
		expect(staleEnd.body.ignored).toBe(true)
		expect((await as('POST', '/api/issue/status', {})).body.workflow?.runId).toBe('t3run_atomic_1')

		// Confirmed cancel clears ownership and invalidates the old token.
		failCancel = false
		const goodCancel = await h.call('POST', '/api/issue/workflow/cancel', { issue: 'th-race', reason: 'Stop' })
		expect(goodCancel.status).toBe(200)
		expect(goodCancel.body.cancelled).toBe('t3run_atomic_1')
		expect((await as('POST', '/api/issue/run', { stage: 'plan', workflow: true, workflowToken: token })).status).toBe(409)
	})

	test('workflow self-close clears ownership without cancelling itself and runStage handles AgentThread + 400 retry', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const as = h.as('th-self')
		await as('POST', '/api/issue/start', { cwd: repo.work, title: 'Bug fix', body: 'Repro details' })
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'build' })
		const token = started.body.workflow.token as string

		const prevPort = process.env.FACTORY_PORT
		process.env.FACTORY_PORT = String(h.port)
		try {
			let attempt = 0
			const harness = makeWorkflowHarness({
				agent: (_name, opts) => {
					attempt++
					if (attempt === 1) {
						// Missing reproduction for kind=bug -> triggers HTTP 400 from checkStageResult.
						return {
							thread: { threadId: 'worker-obj-1' },
							value: { outcome: 'done', result: { kind: 'bug', route: 'plan', size: 'S', asked: 'Fix bug', checks: [] } }
						}
					}
					// Correction turn continues the exact same AgentThread object.
					expect((opts.thread as any)?.threadId).toBe('worker-obj-1')
					return {
						thread: { threadId: 'worker-obj-1' },
						value: {
							outcome: 'done',
							result: {
								kind: 'bug',
								route: 'plan',
								size: 'S',
								asked: 'Fix bug',
								checks: [],
								reproduction: { command: 'bun test', base: 'main', observed: 'fails' }
							}
						}
					}
				}
			})
			;(globalThis as any).T3 = harness.T3
			;(globalThis as any).Effect = harness.Effect
			;(globalThis as any).Schema = harness.Schema
			const res = await (runStage('th-self', token, 'research', 1) as any).run()
			expect(attempt).toBe(2)
			expect(res.value.outcome).toBe('done')
			expect(res.thread).toEqual({ threadId: 'worker-obj-1' })
		} finally {
			process.env.FACTORY_PORT = prevPort
		}

		// Self-close via workflow: true clears ownership without calling t3_workflow cancel.
		const closed = await as('POST', '/api/issue/close', {
			workflow: true,
			workflowToken: token,
			outcome: 'shipped',
			deploy: 'none',
			summary: 'Shipped via workflow'
		})
		expect(closed.status).toBe(200)
		expect(mock.calls.some((c) => c.name === 't3_workflow' && c.args.action === 'cancel')).toBe(false)
		expect((await as('POST', '/api/issue/status', {})).body.workflow).toBeNull()
	})

	test('stale PR refresh fails closed, auto risk check clears risk-unchecked, and merge ask succeeds without options', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const as = h.as('th-pr')
		await as('POST', '/api/issue/start', { cwd: repo.work, title: 'PR gate test', body: 'Details' })
		await as('POST', '/api/issue/update', { pr: 'https://github.com/acme/api/pull/7', merge: 'ask' })
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'build' })
		const token = started.body.workflow.token as string

		const goodHead = '1111111111111111111111111111111111111111'
		h.gh.pr(
			rawPr({
				view: {
					url: 'https://github.com/acme/api/pull/7',
					number: 7,
					state: 'OPEN',
					isDraft: false,
					headRefOid: goodHead,
					baseRefName: 'main',
					mergeable: 'MERGEABLE',
					mergeStateStatus: 'CLEAN',
					reviewDecision: 'APPROVED',
					author: { login: 'bot' },
					statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
					reviews: [{ state: 'APPROVED', author: { login: 'alice' }, submittedAt: '2026-01-01T00:00:00Z' }]
				}
			})
		)

		// Initial sync + auto risk + merge ask without options.
		const st1 = await as('POST', '/api/issue/status', { workflow: true, workflowToken: token, syncPr: true, workflowWait: 'gate/wait/1' })
		expect(st1.status).toBe(200)
		expect(st1.body.gate.blockers.some((b: any) => b.code === 'risk-unchecked')).toBe(true)

		const risk = await as('POST', '/api/issue/risk', { workflow: true, workflowToken: token, head: goodHead, auto: true })
		expect(risk.status).toBe(200)

		const mergeAsk = await as('POST', '/api/issue/ask', {
			workflow: true,
			workflowToken: token,
			kind: 'merge',
			head: goodHead,
			question: 'Merge PR #7?',
			recommend: 'Merge'
		})
		expect(mergeAsk.status).toBe(200)

		// Approve merge so gate would otherwise be ready, verify reconcile signals open PR even with waiting_on=null.
		await h.call('POST', '/api/issues/th-pr/answers', { answers: [{ decision: mergeAsk.body.decision, answer: 'Merge' }] })
		await h.server.reconcile()
		expect(mock.calls.some((c) => c.name === 't3_workflow' && c.args.action === 'signal' && (c.args.value as any)?.event === 'pr')).toBe(true)

		// Now fail GitHub read -> gate MUST fail closed!
		h.gh.replies({ view: { code: 1, err: 'network down' } })
		const stFail = await as('POST', '/api/issue/status', { workflow: true, workflowToken: token, syncPr: true })
		expect(stFail.status).toBe(200)
		expect(stFail.body.syncError).toContain('network down')
		expect(stFail.body.gate.ready).toBe(false)
		expect(stFail.body.gate.blockers[0].code).toBe('pr-read-error')
	})

	test('answering a blocking decision in T3 via /api/issue/answer immediately signals the waiting workflow', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const as = h.as('th-t3-ans')
		await as('POST', '/api/issue/start', { cwd: repo.work, title: 'T3 answer signal test', body: 'Details' })
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'build' })
		const token = started.body.workflow.token as string
		await as('POST', '/api/issue/status', { workflow: true, workflowToken: token, workflowWait: 'decision/wait/1' })
		const asked = await as('POST', '/api/issue/ask', {
			workflow: true,
			workflowToken: token,
			kind: 'question',
			question: 'Keep legacy endpoint?',
			recommend: 'Keep alias',
			options: ['Drop alias']
		})
		expect(asked.status).toBe(200)
		const wake = h.calls().find((c) => c.args[1] === 'send' && c.args[2] === 'th-t3-ans')
		expect(wake?.stdin).toContain(asked.body.decision)
		expect(wake?.stdin).toContain('quickReplies')
		expect(wake?.stdin).not.toContain('Keep legacy endpoint?')
		const answered = await as('POST', '/api/issue/answer', { decision: asked.body.decision, text: 'Keep alias' })
		expect(answered.status).toBe(200)
		expect(mock.calls.some((c) => c.name === 't3_workflow' && c.args.action === 'signal' && (c.args.value as Record<string, unknown> | undefined)?.event === 'decision')).toBe(true)
	})

	test('a code batch wakes a workflow once and carries all answered ids', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const as = h.as('owner')
		await as('POST', '/api/issue/start', { cwd: scratchRepo(h.dir).work, title: 'Release' })
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'build' })
		await as('POST', '/api/issue/status', { workflowWait: 'decision/wait/1', workflowToken: started.body.workflow.token })
		const ids = []
		for (const question of ['Include a fix?', 'Write a note?']) {
			ids.push((await as('POST', '/api/issue/ask', { kind: 'question', question, recommend: 'Yes', options: ['No'] })).body.decision)
		}
		expect((await as('POST', '/api/issue/answer', { codes: '1A 2B' })).body.answered).toEqual(ids)
		expect(mock.calls.filter((c) => c.args.action === 'signal').map((c) => c.args.value)).toEqual([{ event: 'decision', ids }])
		expect(h.calls().filter((c) => c.args[1] === 'send')).toHaveLength(0)
	})

	test('a signal the T3 writer refuses is written to the issue log instead of vanishing', async () => {
		const mock = mockWriter({ 't3_workflow:signal': () => ({ ok: false, error: 'run not found' }) })
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const as = h.as('th-sig')
		await as('POST', '/api/issue/start', { cwd: repo.work, title: 'Signal log test', body: 'Details' })
		await as('POST', '/api/issue/update', { pr: 'https://github.com/acme/api/pull/9', merge: 'ask' })
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'build' })
		const token = started.body.workflow.token as string
		await as('POST', '/api/issue/status', { workflow: true, workflowToken: token, workflowWait: 'sig/wait/1' })

		const goodHead = '2222222222222222222222222222222222222222'
		h.gh.pr(
			rawPr({
				view: {
					url: 'https://github.com/acme/api/pull/9',
					number: 9,
					state: 'OPEN',
					isDraft: false,
					headRefOid: goodHead,
					baseRefName: 'main',
					mergeable: 'MERGEABLE',
					mergeStateStatus: 'CLEAN',
					reviewDecision: 'APPROVED',
					author: { login: 'bot' },
					statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
					reviews: [{ state: 'APPROVED', author: { login: 'alice' }, submittedAt: '2026-01-01T00:00:00Z' }]
				}
			})
		)
		await as('POST', '/api/issue/status', { workflow: true, workflowToken: token, syncPr: true, workflowWait: 'sig/wait/2' })
		await h.server.reconcile()

		expect(mock.calls.some((c) => c.name === 't3_workflow' && c.args.action === 'signal')).toBe(true)
		const detail = await h.call('GET', '/api/issues/th-sig')
		expect(JSON.stringify(detail.body)).toContain('Could not signal workflow')
	})
})

describe('bundled workflows end-to-end execution against Factory routes', () => {
	test('factory-build stops on Change, stops on route=review, and never merges after gate exhaustion on merge=never', async () => {
		const syncedDir = tempDir('factory-wf-bundle-')
		await syncWorkflowFiles({ targetDir: syncedDir })
		const buildFile = join(syncedDir, 'factory-build.ts')

		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const prevPort = process.env.FACTORY_PORT
		process.env.FACTORY_PORT = String(h.port)

		try {
			// Case 1: Answering Change revises the plan instead of implementing the rejected plan.
			const as1 = h.as('th-change')
			await as1('POST', '/api/issue/start', { cwd: repo.work, title: 'Plan change test', body: 'Need feature' })
			const s1 = await as1('POST', '/api/issue/workflow/start', { scope: 'build', entry: 'plan' })
			const tok1 = s1.body.workflow.token as string
			let planCount = 0
			const h1 = makeWorkflowHarness({
				agent: (name) => {
					if (name.startsWith('plan/')) {
						planCount++
						return {
							thread: { threadId: `w-plan-${planCount}` },
							value: {
								outcome: 'done',
								result: { planned: `Plan v${planCount}`, outline: ['Step'], plan: 'Markdown', criteria: ['Works'], proof: 'bun test', undecided: [], later: [] }
							}
						}
					}
					if (name.startsWith('review-plan/')) {
						return { thread: { threadId: 'w-rev-plan' }, value: { outcome: 'done', result: { findings: [], upheld: [] } } }
					}
					throw new Error(`Unexpected stage ${name} when plan was rejected with Change`)
				},
				wait: () => {
					const open = h.server.db.query(`select id from decisions where issue_id = 'th-change' and answer is null`).all() as { id: string }[]
					for (const d of open) {
						h.server.db.query(`update decisions set answer = 'Change: split it', answered_via = 'page', delivery = 'sent' where id = ?`).run(d.id)
					}
					return { _tag: 'Some', value: { event: 'decision' } }
				}
			})
			const res1 = await h1.executeBundled(buildFile, { issueId: 'th-change', issueTitle: 'Plan change test', project: repo.work, entry: 'plan', workflowToken: tok1 })
			expect(res1.outcome).toBe('stop')
			expect(res1.reason).toContain('not approved')
			expect(planCount).toBe(3)
			expect(res1.agents.some((a) => a.name.startsWith('implement/'))).toBe(false)

			// Case 2: route='review' stops after inspection without implementing or merging.
			const as2 = h.as('th-inspect')
			await as2('POST', '/api/issue/start', { cwd: repo.work, title: 'Inspect PR', body: 'Check PR' })
			await as2('POST', '/api/issue/update', { pr: 'https://github.com/acme/api/pull/9' })
			const s2 = await as2('POST', '/api/issue/workflow/start', { scope: 'build', entry: 'research' })
			const tok2 = s2.body.workflow.token as string
			const h2 = makeWorkflowHarness({
				agent: (name) => {
					if (name === 'research/1/agent') {
						return {
							thread: { threadId: 'w-res' },
							value: { outcome: 'done', result: { kind: 'feature', route: 'review', size: 'S', asked: 'Inspect PR', checks: [] } }
						}
					}
					if (name === 'review-pr/1/agent') {
						return {
							thread: { threadId: 'w-rev' },
							value: {
								outcome: 'done',
								result: {
									commit: '2222222222222222222222222222222222222222',
									reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }],
									ask: [{ requirement: 'Inspect PR', status: 'met', where: 'a.ts' }],
									reproductionOnHead: 'none',
									testsFailWithoutFix: 'no-new-tests',
									risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] },
									findings: [],
									upheld: [],
									notChecked: []
								}
							}
						}
					}
					throw new Error(`Unexpected stage ${name} on route=review`)
				}
			})
			const res2 = await h2.executeBundled(buildFile, { issueId: 'th-inspect', issueTitle: 'Inspect PR', project: repo.work, entry: 'research', workflowToken: tok2 })
			expect(res2.outcome).toBe('stop')
			expect(res2.reason).toContain('inspection complete')

			// Case 3: merge=never exhausting 200 waits stops cleanly and NEVER calls merge or close.
			const as3 = h.as('th-never')
			await as3('POST', '/api/issue/start', { cwd: repo.work, title: 'No merge', body: 'Keep open' })
			await as3('POST', '/api/issue/update', { pr: 'https://github.com/acme/api/pull/10', merge: 'never' })
			const s3 = await as3('POST', '/api/issue/workflow/start', { scope: 'build', entry: 'implement' })
			const tok3 = s3.body.workflow.token as string
			const head3 = '3333333333333333333333333333333333333333'
			h.gh.pr(
				rawPr({
					view: {
						url: 'https://github.com/acme/api/pull/10',
						number: 10,
						state: 'OPEN',
						isDraft: false,
						headRefOid: head3,
						baseRefName: 'main',
						mergeable: 'MERGEABLE',
						mergeStateStatus: 'CLEAN',
						reviewDecision: 'APPROVED',
						author: { login: 'bot' },
						statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
						reviews: [{ state: 'APPROVED', author: { login: 'alice' }, submittedAt: '2026-01-01T00:00:00Z' }]
					}
				})
			)
			const h3 = makeWorkflowHarness({
				agent: (name) => {
					if (name === 'implement/1/agent') {
						return {
							thread: { threadId: 'w-impl' },
							value: {
								outcome: 'done',
								result: {
									prUrl: 'https://github.com/acme/api/pull/10',
									commit: head3,
									built: 'Built feature',
									claims: [{ claim: 'Works', evidence: 'bun test' }],
									notChecked: [],
									decisions: [],
									leftOut: [],
									findings: []
								}
							}
						}
					}
					return {
						thread: { threadId: 'w-rev3' },
						value: {
							outcome: 'done',
							result: {
								commit: head3,
								reviewers: [{ provider: 'codex', model: 'gpt-6-astra' }],
								ask: [{ requirement: 'Keep open', status: 'met', where: 'b.ts' }],
								reproductionOnHead: 'none',
								testsFailWithoutFix: 'no-new-tests',
								risk: { door: 'two-way', reach: 'local', unrelated: [], focus: [] },
								findings: [],
								upheld: [],
								notChecked: []
							}
						}
					}
				}
			})
			const res3 = await h3.executeBundled(buildFile, { issueId: 'th-never', issueTitle: 'No merge', project: repo.work, entry: 'implement', workflowToken: tok3 })
			expect(res3.outcome).toBe('stop')
			expect(res3.reason).toContain('merge is never')
			expect(res3.steps.includes('pr/merge')).toBe(false)
			expect(res3.steps.includes('issue/close')).toBe(false)
			expect((await as3('POST', '/api/issue/status', {})).body.issue.state).toBe('open')
		} finally {
			process.env.FACTORY_PORT = prevPort
		}
	}, 20_000)

	test('factory-intake trips provider outage circuit breaker on numeric board.failing.issues >= 2', async () => {
		const syncedDir = tempDir('factory-wf-intake-')
		await syncWorkflowFiles({ targetDir: syncedDir })
		const h = setup()
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		writeFileSync(join(h.home, 'workflows.json'), JSON.stringify({ enabled: true, project: repo.work, schedules: { intake: true, ninja: false } }))

		// Seed two open issues with failed runs so GET /api/board returns failing.issues === 2.
		for (const id of ['fail-1', 'fail-2']) {
			const as = h.as(id)
			await as('POST', '/api/issue/start', { cwd: repo.work, title: `Issue ${id}`, body: 'Body' })
			const r = await as('POST', '/api/issue/run', { stage: 'research' })
			await as('POST', `/api/runs/${r.body.run}/report`, { failed: true, text: '503 provider error' })
		}

		const prevPort = process.env.FACTORY_PORT
		process.env.FACTORY_PORT = String(h.port)
		try {
			const harness = makeWorkflowHarness({
				agent: () => {
					throw new Error('factory-intake must NOT launch triage during provider outage')
				}
			})
			const res = await harness.executeBundled(join(syncedDir, 'factory-intake.ts'), { scheduledAt: '2026-12-15T10:00:00Z' })
			expect(res.outcome).toBe('skip')
			expect(res.reason).toContain('failing=2')
		} finally {
			process.env.FACTORY_PORT = prevPort
		}
	}, 20_000)

	test('factory-ninja detects rows from /api/ninja/read without acknowledging quiet checkpoint', async () => {
		const syncedDir = tempDir('factory-wf-ninja-')
		await syncWorkflowFiles({ targetDir: syncedDir })
		const h = setup()
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		writeFileSync(join(h.home, 'workflows.json'), JSON.stringify({ enabled: true, project: repo.work, schedules: { intake: false, ninja: true } }))

		// Seed an open resolve issue that shows up in shift.rows when monitor runs.
		const as = h.as('ninja-1')
		await as('POST', '/api/issue/start', {
			cwd: repo.work,
			title: 'Resolve NINJ-42',
			body: 'Urgent production issue',
			source: 'https://linear.app/kanpla/issue/NINJ-42',
			resolve: true
		})

		const prevPort = process.env.FACTORY_PORT
		process.env.FACTORY_PORT = String(h.port)
		try {
			const harness = makeWorkflowHarness({
				agent: (name) => ({ thread: { threadId: `ninja-${name}` }, value: 'handled' })
			})
			const res = await harness.executeBundled(join(syncedDir, 'factory-ninja.ts'), { scheduledAt: '2026-12-15T10:00:00Z' })
			expect(res.outcome).toBe('completed')
			expect(res.agents.map((a) => a.name)).toEqual(['monitor-action'])
			expect(res.steps.includes('ack-quiet')).toBe(false)
		} finally {
			process.env.FACTORY_PORT = prevPort
		}
	}, 20_000)

	test('a workflow review blocked by a personal draft sends its owner one private summary request and survives a retry', async () => {
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const as = h.as('review-owner')
		const pr = 'https://github.com/acme/api/pull/55'
		const head = 'a'.repeat(40)
		await as('POST', '/api/issue/start', {
			cwd: scratchRepo(h.dir, 'acme/api').work, review: true,
			taken: { url: pr, number: 55, title: 'Teammate PR', author: 'alice', headRef: 'feat/x', head, crossRepository: false, canPush: false, mine: false }
		})
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'review' })
		const save = () => as('POST', '/api/issue/review/saved', {
			workflow: true, workflowToken: started.body.workflow.token, pr, head, chat: true,
			recommend: 'comment', login: 'reviewer', blocking: 0, comments: 1, diffHash: 'abc', reviewerNotes: 'Private details about invoices'
		})
		expect((await save()).body.round).toBe(1)
		expect((await save()).body.round).toBe(1)
		const rounds = (await as('POST', '/api/issue/review/status', {})).body.rounds
		expect(rounds).toMatchObject([{ state: 'chat', reviewerNotes: 'Private details about invoices' }])
		const sends = h.calls().filter((c) => c.args[1] === 'send' && c.args[2] === 'review-owner')
		expect(sends).toHaveLength(1)
		expect(sends[0]!.stdin).toContain(rounds[0].id)
		expect(sends[0]!.stdin).toContain('leave their draft alone')
		expect(sends[0]!.stdin).not.toContain('Private details about invoices')
		expect((await h.call('GET', '/api/board')).body.issues[0]).toMatchObject({ reviewInChat: true, needsYou: true })
		const cockpit = await h.tool('cockpit_overview', { sync: false })
		expect(cockpit.buckets.react).toMatchObject([{ factoryIssueId: 'review-owner', reviewInChat: true }])
		expect(JSON.stringify(cockpit)).not.toContain('Private details about invoices')
	})

	test('factory-review saves round 1 via /api/issue/review/saved in a worktree and only re-reviews on new headSeen', async () => {
		const syncedDir = tempDir('factory-wf-review-')
		await syncWorkflowFiles({ targetDir: syncedDir })
		const mock = mockWriter()
		const h = setup({ workflowWriter: mock.writer })
		cleanups.push(() => h.close())
		const repo = scratchRepo(h.dir, 'acme/api')
		const prUrl = 'https://github.com/acme/api/pull/55'
		const head1 = '4444444444444444444444444444444444444444'
		const head2 = '5555555555555555555555555555555555555555'
		const as = h.as('th-rev')
		await as('POST', '/api/issue/start', {
			cwd: repo.work,
			review: true,
			taken: { url: prUrl, number: 55, title: 'Teammate PR', author: 'alice', headRef: 'feat/x', head: head1, crossRepository: false, canPush: false, mine: false }
		})
		const started = await as('POST', '/api/issue/workflow/start', { scope: 'review' })
		const token = started.body.workflow.token as string

		h.gh.replies({
			'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: head1, isDraft: false, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
			'review-pr': { out: { data: { repository: { pullRequest: { pending: { nodes: [] }, submitted: { nodes: [] } } } } } },
			diff: { out: 'diff --git a/a.ts b/a.ts\n+1\n' }
		})

		const prevPort = process.env.FACTORY_PORT
		process.env.FACTORY_PORT = String(h.port)
		try {
			let waits = 0
			const harness = makeWorkflowHarness({
				agent: (name, opts) => {
					expect((opts.workspace as any)?.type).toBe('worktree')
					const isSecond = name === 'review-round/2'
					return {
						thread: { threadId: `rev-${name}` },
						value: {
							head: isSecond ? head2 : head1,
							recommend: 'comment',
							blocking: 0,
							comments: 1,
							login: 'reviewer',
							reviewId: isSecond ? 902 : 901,
							reviewUrl: `${prUrl}#pullrequestreview-${isSecond ? 902 : 901}`
						}
					}
				},
				wait: () => {
					waits++
					if (waits === 1) {
						// User submits round 1 and author pushes head2.
						h.server.db.query(`update pr_reviews set state = 'submitted', head_seen = ? where issue_id = 'th-rev' and round = 1`).run(head2)
						h.gh.replies({
							'review-state': { out: { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: head2, isDraft: false, reviewRequests: { nodes: [] }, timelineItems: { nodes: [] } } } } } },
							'review-pr': { out: { data: { repository: { pullRequest: { pending: { nodes: [] }, submitted: { nodes: [] } } } } } },
							diff: { out: 'diff --git a/a.ts b/a.ts\n+2\n' }
						})
					} else if (waits === 2) {
						// Close issue so workflow exits cleanly after verifying round 2.
						h.server.db.query(`update issues set state = 'closed', outcome = 'reviewed' where id = 'th-rev'`).run()
					}
					return { _tag: 'Some', value: { event: 'review' } }
				}
			})
			const res = await harness.executeBundled(join(syncedDir, 'factory-review.ts'), {
				issueId: 'th-rev',
				issueTitle: 'Teammate PR',
				project: repo.work,
				prUrl,
				workflowToken: token
			})
			expect(res.outcome).toBe('stop')
			expect(res.agents.map((a) => a.name)).toEqual(['review-round/1', 'review-round/2'])
			const revSt = await as('POST', '/api/issue/review/status', {})
			expect(revSt.body.rounds).toHaveLength(2)
			expect(revSt.body.rounds[0].reviewId).toBe(901)
			expect(revSt.body.rounds[1].reviewId).toBe(902)
			const wakes = h.calls().filter((c) => c.args[1] === 'send' && c.args[2] === 'th-rev')
			expect(wakes).toHaveLength(2)
			for (const [index, call] of wakes.entries()) {
				expect(call.stdin).toContain(revSt.body.rounds[index].id)
				expect(call.stdin).toContain('numbered review choices')
				expect(call.stdin).toContain('Do not submit')
			}
		} finally {
			process.env.FACTORY_PORT = prevPort
		}
	}, 20_000)

	test('migrates a populated previous database cleanly to add workflow columns', () => {
		const dir = tempDir('factory-wf-mig-')
		const prev = openDatabase(dir, MIGRATIONS.slice(0, -1))
		const now = Date.now()
		prev
			.query(
				`insert into issues (id, title, repo, root, settings, created_at, updated_at)
				values ('old-1', 'Existing issue', 'acme/api', '/tmp/api', '{}', $now, $now)`
			)
			.run({ now })
		prev.close()

		const upgraded = openDatabase(dir)
		const row = upgraded.query('select id, title, workflow_run_id, workflow_wait from issues where id = ?').get('old-1')
		expect(row).toEqual({ id: 'old-1', title: 'Existing issue', workflow_run_id: null, workflow_wait: null })
		upgraded.close()
	})
})
