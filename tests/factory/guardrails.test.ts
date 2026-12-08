import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { computeGate, matchPathPattern, normalize, riskFloor, type PrState } from '../../.claude/skills/factory/app/pr.ts'
import { runReplay } from '../../.claude/skills/factory/app/replay.ts'
import { lintAsk } from '../../.claude/skills/factory/app/results.ts'
import { defaults, resolve, validate } from '../../.claude/skills/factory/app/settings.ts'
import { FAKE_T3, scratchRepo, setup, type Harness } from './fixtures/harness.ts'

const CLI = join(APP_DIR, 'cli.ts')

let h: Harness
let work: string

beforeEach(async () => {
	h = setup()
	work = scratchRepo(h.dir).work
	await h.as('t1')('POST', '/api/issue/start', { cwd: work, title: 'Guardrails test issue' })
})

afterEach(() => h.close())

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
	const proc = Bun.spawn(['bun', CLI, ...args], {
		cwd: work,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			...h.gh.env,
			FACTORY_HOME: h.home,
			FACTORY_PORT: String(h.port),
			FACTORY_T3: FAKE_T3,
			T3CODE_THREAD_ID: 't1',
			...extraEnv
		}
	})
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	let json: any = null
	try {
		json = JSON.parse(out)
	} catch {}
	return { code, out, err, json }
}

const makePr = (overrides: Partial<PrState> = {}): PrState => ({
	url: 'https://github.com/acme/api/pull/42',
	number: 42,
	state: 'open',
	draft: false,
	head: 'aaaaaaa111111111111111111111111111111111',
	base: 'main',
	author: 'bot-dev',
	checks: { state: 'passing', failing: [] },
	bots: [],
	mergeable: 'mergeable',
	mergeState: 'CLEAN',
	reviewDecision: 'APPROVED',
	approvedBy: [{ login: 'reviewer', commit: 'aaaaaaa111111111111111111111111111111111', at: 1000 }],
	changesRequestedBy: [],
	requested: [],
	rules: { approvals: 1, resolveThreads: false, dismissStale: false },
	size: { added: 10, deleted: 5, files: 1 },
	files: ['src/index.ts'],
	syncedAt: Date.now(),
	...overrides
})

// ---- 1. Deterministic risk floor & settings.riskPaths ----

test('matchPathPattern handles globs, nested directories and trailing slashes', () => {
	expect(matchPathPattern('.github/workflows/ci.yml', '.github/workflows/**')).toBe(true)
	expect(matchPathPattern('prisma/migrations/2026_init/migration.sql', '**/migrations/**')).toBe(true)
	expect(matchPathPattern('migrations/001.sql', 'migrations/**')).toBe(true)
	expect(matchPathPattern('src/orders/checkout.ts', 'src/orders/')).toBe(true)
	expect(matchPathPattern('src/orders/nested/a.ts', 'src/orders/')).toBe(true)
	expect(matchPathPattern('src/other/orders.ts', 'src/orders/')).toBe(false)
	expect(matchPathPattern('packages/billing/stripe.ts', 'packages/billing/*.ts')).toBe(true)
	expect(matchPathPattern('packages/billing/sub/stripe.ts', 'packages/billing/*.ts')).toBe(false)
})

test('settings.riskPaths validates relative globs and rejects unsafe paths', () => {
	const layer = validate({ riskPaths: ['packages/billing/**', 'src/orders/'] })
	expect(resolve({ repo: layer }).settings.riskPaths).toEqual(['packages/billing/**', 'src/orders/'])
	expect(() => validate({ riskPaths: ['/etc/passwd'] })).toThrow(/riskPaths\[0\]/)
	expect(() => validate({ riskPaths: ['../secrets'] })).toThrow(/riskPaths\[0\]/)
	expect(() => validate({ riskPaths: [''] })).toThrow(/riskPaths\[0\]/)
})

test('riskFloor catches large diffs, built-in sensitive paths, repo riskPaths, and review structural risk', () => {
	const pr = makePr({
		size: { added: 350, deleted: 80, files: 4 },
		files: ['.github/workflows/deploy.yml', 'prisma/migrations/001.sql', 'packages/billing/charge.ts']
	})
	const reasons = riskFloor({
		pr,
		reviewRisk: { door: 'one-way', reach: 'data' },
		riskPaths: ['packages/billing/**']
	})
	expect(reasons.some((r) => r.includes('400 changed lines (430)'))).toBe(true)
	expect(reasons.some((r) => r.includes('workflow change'))).toBe(true)
	expect(reasons.some((r) => r.includes('database migration'))).toBe(true)
	expect(reasons.some((r) => r.includes('packages/billing/**'))).toBe(true)
	expect(reasons.some((r) => r.includes('one-way door'))).toBe(true)
	expect(reasons.some((r) => r.includes('data reach'))).toBe(true)
})

test('normalize extracts file paths from gh pr view files', () => {
	const { pr } = normalize(
		{
			view: {
				number: 1,
				url: 'https://github.com/acme/api/pull/1',
				state: 'OPEN',
				isDraft: false,
				headRefOid: 'abc',
				baseRefName: 'main',
				author: { login: 'dev' },
				additions: 12,
				deletions: 3,
				changedFiles: 2,
				files: [{ path: 'src/a.ts' }, { path: 'migrations/001.sql' }]
			},
			required: null,
			workflows: 0,
			rules: null,
			threads: [],
			reviews: [],
			comments: []
		},
		defaults
	)
	expect(pr.files).toEqual(['src/a.ts', 'migrations/001.sql'])
})

test('computeGate blocks on deterministic riskFloor even without riskRule, and clears on mergeApproved', () => {
	const pr = makePr({ files: ['.github/workflows/release.yml'] })
	const floor = riskFloor({ pr })
	const blocked = computeGate({
		pr,
		items: [],
		settings: defaults,
		merge: 'auto',
		internalCovered: true,
		openDecisions: 0,
		mergeApproved: false,
		riskHead: pr.head,
		riskRule: null,
		riskFloor: floor,
		roundBudget: null
	})
	expect(blocked.ready).toBe(false)
	expect(blocked.blockers.map((b) => b.code)).toContain('risk')
	expect(blocked.blockers[0]!.text).toContain('workflow change')

	const approved = computeGate({
		pr,
		items: [],
		settings: defaults,
		merge: 'auto',
		internalCovered: true,
		openDecisions: 0,
		mergeApproved: true,
		riskHead: pr.head,
		riskRule: null,
		riskFloor: floor,
		roundBudget: null
	})
	expect(approved.ready).toBe(true)
})

test('issueRisk refuses --none when structural floor rules hold on the head', async () => {
	const pr = makePr({ files: ['prisma/migrations/001.sql'] })
	h.server.db.query('update issues set pr_url = $url, pr_state = $state where id = $id').run({
		url: pr.url,
		state: JSON.stringify(pr),
		id: 't1'
	})
	const refused = await h.as('t1')('POST', '/api/issue/risk', { head: pr.head, none: true })
	expect(refused.status).toBe(400)
	expect(refused.body.error).toContain('database migration')

	const accepted = await h.as('t1')('POST', '/api/issue/risk', { head: pr.head, rule: 'adds database migration' })
	expect(accepted.status).toBe(200)
	expect(accepted.body.floor).toHaveLength(1)
})

// ---- 2. Ask lint bounce & self-approval guard ----

test('lintAsk bounces sloppy asks with structured missing[] and accepts clean asks', () => {
	expect(
		lintAsk({
			kind: 'question',
			question: 'No question mark here. See the private review material.',
			recommendation: 'Review and decide what you approve',
			options: ['Short option', 'line 1\nline 2']
		})
	).toHaveLength(4)

	expect(
		lintAsk({
			kind: 'question',
			question: 'Keep the legacy field? See the review material at https://github.com/acme/api/issues/1.',
			recommendation: 'Keep it as a deprecated alias for one release',
			options: ['Drop it now']
		})
	).toEqual([])

	// Blocked decisions do not require a question mark.
	expect(
		lintAsk({
			kind: 'blocked',
			question: 'Missing Infisical token for staging',
			recommendation: 'Add STAGING_TOKEN in Infisical',
			options: []
		})
	).toEqual([])
})

test('POST /api/issue/ask returns 400 with missing[] on bounced asks', async () => {
	const res = await h.as('t1')('POST', '/api/issue/ask', {
		kind: 'question',
		question: 'Pick a scope',
		recommend: 'Approve the items you approve'
	})
	expect(res.status).toBe(400)
	expect(res.body.error).toContain('ask bounced')
	expect(Array.isArray(res.body.missing)).toBe(true)
	expect(res.body.missing.length).toBe(2)
})

test('POST /api/issue/answer refuses self-approving a merge decision from its own thread', async () => {
	const mergeId = (
		await h.as('t1')('POST', '/api/issue/ask', { kind: 'merge', head: 'abc1234', question: 'Merge PR #42?', recommend: 'Merge' })
	).body.decision
	const selfApprove = await h.as('t1')('POST', '/api/issue/answer', { decision: mergeId, text: 'Merge' })
	expect(selfApprove.status).toBe(403)
	expect(selfApprove.body.error).toContain('cannot be approved from its own thread')

	// Human approval via the page endpoint still works.
	const pageApprove = await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: mergeId, answer: 'Merge' }] })
	expect(pageApprove.status).toBe(200)
})

// ---- 3. Standing rulings ("Answer + Remember") ----

test('answering with remember saves a standing ruling, injects it into briefs, and expiring removes it', async () => {
	const qId = (
		await h.as('t1')('POST', '/api/issue/ask', {
			kind: 'question',
			question: 'Keep old API field names when renaming?',
			recommend: 'Keep old names as aliases',
			options: ['Drop old names']
		})
	).body.decision
	const answered = await h.call('POST', '/api/issues/t1/answers', {
		answers: [{ decision: qId, answer: 'Keep old names as aliases', remember: 'Always keep old public API field names as aliases for one release', rememberDays: 90 }]
	})
	expect(answered.status).toBe(200)
	expect(answered.body.remembered).toHaveLength(1)
	const rulingId = answered.body.remembered[0].id as string
	expect(rulingId.startsWith('ru_')).toBe(true)

	// Next stage run receives the remembered ruling in its brief.
	const run1 = await h.as('t1')('POST', '/api/issue/run', { stage: 'research' })
	expect(run1.body.brief).toContain(`[${rulingId}] Always keep old public API field names as aliases for one release`)

	// Expire it via API; subsequent briefs no longer receive it.
	const expired = await h.call('POST', `/api/rulings/${rulingId}/expire`, {})
	expect(expired.status).toBe(200)
	expect(expired.body.active).toBe(false)

	const run2 = await h.as('t1')('POST', '/api/issue/run', { stage: 'plan' })
	expect(run2.body.brief).not.toContain(rulingId)
})

test('MCP answer_decision remember and ruling tools work end to end', async () => {
	const mcp = async (name: string, args: Record<string, unknown> = {}) => {
		const res = await h.call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
		return JSON.parse(res.body.result.content[0].text)
	}
	const qId = (
		await h.as('t1')('POST', '/api/issue/ask', { kind: 'question', question: 'Use pnpm or bun?', recommend: 'Use bun' })
	).body.decision
	const ans = await mcp('answer_decision', { decision: qId, answer: 'recommended', remember: 'Use bun for scripts in acme/api', rememberDays: 30 })
	expect(ans.remembered).toHaveLength(1)

	const added = await mcp('add_ruling', { repo: 'acme/api', text: 'Never edit generated schema files' })
	expect(added.id).toMatch(/^ru_/)

	const listed = await mcp('list_rulings', { repo: 'acme/api' })
	expect(listed.rulings).toHaveLength(2)

	const exp = await mcp('expire_ruling', { ruling: added.id })
	expect(exp.active).toBe(false)
	expect((await mcp('list_rulings', { repo: 'acme/api' })).rulings).toHaveLength(1)
})

test('CLI ruling add, list, and expire work end to end', async () => {
	const added = await runCli(['ruling', 'add', '--repo', 'acme/api', '--days', '14', 'Prefer explicit SQL migrations'])
	expect(added.code).toBe(0)
	const id = added.json.id as string
	expect(id).toMatch(/^ru_/)

	const listed = await runCli(['ruling', 'list', '--repo', 'acme/api'])
	expect(listed.code).toBe(0)
	expect(listed.json.rulings.map((r: { id: string }) => r.id)).toContain(id)

	const expired = await runCli(['ruling', 'expire', id])
	expect(expired.code).toBe(0)
	expect(expired.json.active).toBe(false)
})

// ---- 4. Replay leak testing ----

test('runReplay reports leaks and added holds asymmetrically', () => {
	const issues = [
		{
			id: 'i1',
			title: 'Billing update',
			repo: 'acme/api',
			outcome: 'shipped',
			pr: makePr({ files: ['packages/billing/invoice.ts'], size: { added: 50, deleted: 10, files: 1 } }),
			reviewRisk: null,
			riskRule: 'touches billing',
			decisions: [],
			repoRiskPaths: ['packages/billing/**']
		},
		{
			id: 'i2',
			title: 'Small refactor',
			repo: 'acme/api',
			outcome: 'shipped',
			pr: makePr({ files: ['src/utils.ts'], size: { added: 180, deleted: 40, files: 2 } }),
			reviewRisk: null,
			riskRule: null,
			decisions: [],
			repoRiskPaths: []
		}
	]
	// Removing billing riskPaths causes a leak on i1.
	const leaky = runReplay(issues, { riskPaths: [] })
	expect(leaky.evaluated).toBe(2)
	expect(leaky.leaks.map((l) => l.issue)).toEqual(['i1'])
	expect(leaky.addedHolds).toEqual([])

	// Tightening maxLines to 100 catches i2 as an added hold with zero leaks when billing stays covered.
	const tight = runReplay(issues, { maxLines: 100 })
	expect(tight.leaks).toEqual([])
	expect(tight.addedHolds.map((a) => a.issue)).toEqual(['i2'])
	expect(tight.unchangedHeld).toBe(1)
})

test('CLI replay --fail-on-leak exits 2 on leaks and 0 when clean', async () => {
	const pr = makePr({ files: ['packages/billing/tax.ts'], size: { added: 20, deleted: 5, files: 1 } })
	h.server.db.query('update issues set pr_url = $url, pr_state = $state, risk_rule = $rule where id = $id').run({
		url: pr.url,
		state: JSON.stringify(pr),
		rule: 'touches billing',
		id: 't1'
	})
	await h.as('t1')('POST', '/api/issue/close', { outcome: 'shipped', deploy: 'none', summary: 'shipped' })

	const leakRun = await runCli(['replay', '--repo', 'acme/api', '--fail-on-leak'])
	expect(leakRun.code).toBe(2)
	expect(leakRun.json.leaks).toHaveLength(1)

	const cleanRun = await runCli(['replay', '--repo', 'acme/api', '--risk-path', 'packages/billing/**', '--fail-on-leak'])
	expect(cleanRun.code).toBe(0)
	expect(cleanRun.json.leaks).toEqual([])
	expect(cleanRun.json.unchangedHeld).toBe(1)
})

// ---- 5. Inbox hook, doctor, and persisted 24h send cap ----

test('CLI inbox --hook prints nothing when empty and a compact summary when waiting', async () => {
	const empty = await runCli(['inbox', '--hook'])
	expect(empty.code).toBe(0)
	expect(empty.out).toBe('')

	await h.as('t1')('POST', '/api/issue/ask', { kind: 'question', question: 'Keep the old endpoint?', recommend: 'Keep it for one release' })
	const active = await runCli(['inbox', '--hook'])
	expect(active.code).toBe(0)
	expect(active.out).toContain('factory: 1 open issue need')
	expect(active.out).toContain('Keep the old endpoint?')

	const json = await runCli(['inbox', '--json'])
	expect(json.code).toBe(0)
	expect(json.json.needsYou).toBe(1)
	expect(json.json.items[0].decisions[0].question).toBe('Keep the old endpoint?')
})

test('CLI doctor reports structured health checks', async () => {
	h.replies({})
	const res = await runCli(['doctor'])
	expect(res.json).not.toBeNull()
	expect(Array.isArray(res.json.checks)).toBe(true)
	const names = res.json.checks.map((c: { name: string }) => c.name)
	expect(names).toContain('server')
	expect(names).toContain('service')
	expect(names).toContain('t3')
	expect(names).toContain('gh')
	expect(names).toContain('config')
})

test('persisted 24h automated send cap throttles automated sends without blocking human answers', async () => {
	const savedCap = process.env.FACTORY_MAX_SENDS_24H
	process.env.FACTORY_MAX_SENDS_24H = '2'
	try {
		// Seed 2 recent automated nudge sends in SQLite.
		const now = Date.now()
		for (let i = 0; i < 2; i++) {
			h.server.db
				.query('insert into sends (issue_id, at, kind, head) values ($id, $at, $kind, $head)')
				.run({ id: 't1', at: now - 1000, kind: 'nudge', head: 'nudge' })
		}
		// Triggering a non-exempt send hits the cap and fails cleanly instead of spamming T3.
		h.replies({ show: { out: JSON.stringify({ thread: { status: 'completed' }, messages: [] }) } })
		const preview = await h.call('POST', '/api/issues/t1/preview', { action: 'start' })
		expect(preview.status).toBe(502)
		expect(preview.body.error).toContain('send cap reached')

		// Human decision answers are never throttled by the automated send cap.
		const qId = (
			await h.as('t1')('POST', '/api/issue/ask', { kind: 'question', question: 'Still reachable?', recommend: 'Yes, always' })
		).body.decision
		const ans = await h.call('POST', '/api/issues/t1/answers', { answers: [{ decision: qId, answer: 'Yes, always' }] })
		expect(ans.status).toBe(200)
		expect(ans.body.delivered).toBe(1)
	} finally {
		if (savedCap === undefined) delete process.env.FACTORY_MAX_SENDS_24H
		else process.env.FACTORY_MAX_SENDS_24H = savedCap
	}
})
