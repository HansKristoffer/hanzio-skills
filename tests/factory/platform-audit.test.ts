import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { createCockpitService } from '../../.claude/skills/factory/app/cockpit-service.ts'
import { type StoredSnoozeRecord, type WakeEvaluationContext } from '../../.claude/skills/factory/app/cockpit.ts'
import { wakesFor } from './fixtures/cockpit.ts'
import { openDatabase, type PrReviewRow } from '../../.claude/skills/factory/app/db.ts'
import { SERVER_ENV_KEYS } from '../../.claude/skills/factory/app/env.ts'
import { normalize } from '../../.claude/skills/factory/app/pr.ts'
import { nextStep, SETTLE_MS } from '../../.claude/skills/factory/app/rounds.ts'
import { startServer } from '../../.claude/skills/factory/app/server.ts'
import { defaults } from '../../.claude/skills/factory/app/settings.ts'
import { parseWebhook } from '../../.claude/skills/factory/app/webhook.ts'

const PAGE_HTML = readFileSync(new URL('../../.claude/skills/factory/app/page.html', import.meta.url), 'utf8')

function slicePage(from: string, to: string) {
	const start = PAGE_HTML.indexOf(from)
	const end = PAGE_HTML.indexOf(to, start)
	if (start < 0 || end < 0) throw new Error(`slice not found: ${from} .. ${to}`)
	return PAGE_HTML.slice(start, end)
}

function makeTempDir() {
	return mkdtempSync(join(tmpdir(), 'factory-fixes-'))
}

describe('platform audit regression suite', () => {
	test('evaluateSnoozeWakes wakes cleanly on string[] changesRequestedBy without throwing', () => {
		const now = 1_700_000_000_000
		const snoozes: StoredSnoozeRecord[] = [
			{
				groupId: 'grp-cr',
				aliasKey: 'pr:acme/app#42',
				originalBucket: 'waiting',
				snoozedAt: now - 60_000,
				untilAt: now + 3_600_000,
				presetLabel: 'In 2 hours',
				wakeOnActivity: true,
				note: null,
				wakeSnapshot: {
					github: {
						prs: {
							'pr:acme/app#42': {
								state: 'open',
								mergeReadiness: 'in-review',
								failingChecks: [],
								approvedBy: [],
								changesRequestedBy: [],
								latestHumanCommentAt: null
							}
						}
					}
				},
				wokeAt: null,
				wokeReason: null,
				dismissedWokeAt: null
			}
		]
		const ctx: Omit<WakeEvaluationContext, 'openPrs'> = {
			github: {
				ok: true,
				error: null,
				fetchedAt: now,
				viewer: 'alice',
				openPrs: [
					{
						repo: 'acme/app',
						number: 42,
						url: 'https://github.com/acme/app/pull/42',
						title: 'Fix auth flow',
						state: 'open',
						draft: false,
						author: 'alice',
						headRef: 'feat/auth',
						baseRef: 'main',
						headOid: 'abc1234',
						createdAt: now - 120_000,
						updatedAt: now,
						mergedAt: null,
						mergeable: 'MERGEABLE',
						mergeStateStatus: 'CLEAN',
						reviewDecision: 'CHANGES_REQUESTED',
						checksState: 'passing',
						failingChecks: [],
						approvedBy: [],
						humanApprovals: [],
						changesRequestedBy: ['bob'],
						requestedReviewers: [],
						requestedTeams: [],
						unresolvedThreads: 0,
						recentComments: [],
						linearIds: [],
						additions: 10,
						deletions: 2,
						changedFiles: 1,
						isInMergeQueue: false,
						mergeReadiness: 'in-review',
						canUpdateBranch: false
					}
				],
				mergedPrs: [],
				reviewHits: [],
				reviewsGiven: [],
				reviewsTruncated: false
			},
			linear: null,
			t3: null,
			factoryIssues: []
		}
		const wakes = wakesFor(snoozes, ctx, now)
		expect(wakes).toHaveLength(1)
		expect(wakes[0].groupId).toBe('grp-cr')
		expect(wakes[0].reason).toContain('bob')
	})

	test('cockpit refresh coalesces requested sources so manual refresh still fetches GitHub & Linear when T3-only is in flight', async () => {
		const dir = makeTempDir()
		const prevGh = process.env.FACTORY_GH
		const ghScript = join(dir, 'fake-gh.sh')
		const ghCountFile = join(dir, 'gh-calls')
		await Bun.write(
			ghScript,
			`#!/usr/bin/env bash
echo 1 >> "${ghCountFile}"
if [[ "$*" == *"api user"* ]]; then echo "alice"; exit 0; fi
echo '{"data":{"viewer":{"login":"alice"},"search":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}},"rateLimit":{"remaining":4999}}}'
`
		)
		const { chmodSync } = await import('node:fs')
		chmodSync(ghScript, 0o755)
		process.env.FACTORY_GH = ghScript
		try {
			const db = openDatabase(join(dir, 'factory.db'))
			let releaseT3!: () => void
			const t3Gate = new Promise<void>((r) => {
				releaseT3 = r
			})
			let t3Calls = 0
			const svc = createCockpitService({
				db,
				fail: (s, m) => {
					throw new Error(`${s}: ${m}`)
				},
				text: (v) => (typeof v === 'string' ? v : undefined),
				oneOf: (v) => v as never,
				repoNameRe: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/,
				emitCockpit: () => {},
				loadWorkspaces: () => [],
				loadCockpitConfig: () => ({
					includeLinkedMachines: false,
					maxThreadReadsPerPass: 5,
					digest: { enabled: false, model: 'claude-haiku-5-5', morningAuto: false, maxItemsPerPass: 5 },
					following: { push: 'off' }
				}),
				linearKey: () => null,
				checkouts: () => new Map([['acme/app', dir]]),
				intakeProjects: () => [],
				collectFactoryIssues: () => [],
				checkPrMergeGate: () => ({ held: false }),
				collectDashboardFactoryData: () => ({ issues: [], reviewedPrUrls: new Set() }),
				intakeRepoTeams: () => new Map(),
				stateRevision: () => 0,
				notifyFollow: () => {},
				cockpitUrl: () => '#/following',
				getIssue: () => null,
				findProject: () => ({ root: dir, title: 'app' }),
				checkout: () => ({ exists: true, git: true }),
				newThread: async () => ({}),
				adoptThread: async () => ({ issue: 'iss-1', threadLink: null }),
				startProjectThread: async () => ({ thread: 'th-1' }),
				callT3Tool: async () => {
					t3Calls++
					if (t3Calls === 1) await t3Gate
					return { ok: true, data: { threads: [], environments: [] } }
				},
				options: { autoCooldownMs: 0, manualCooldownMs: 0 }
			})

			// Start T3-only local refresh first
			const t3Only = svc.refresh({ sources: ['t3'], localOnly: true, force: true })
			// While T3-only is in flight, trigger a manual full refresh
			const full = svc.refresh({ force: true })
			releaseT3()
			const [, fullRes] = await Promise.all([t3Only, full])

			expect(t3Calls).toBeGreaterThanOrEqual(1)
			expect(fullRes.sources.github.fetchedAt).not.toBeNull()
			const ghRan = readFileSync(ghCountFile, 'utf8').trim().split('\n').filter(Boolean).length
			expect(ghRan).toBeGreaterThanOrEqual(1)
			svc.stop()
			db.close()
		} finally {
			if (prevGh === undefined) delete process.env.FACTORY_GH
			else process.env.FACTORY_GH = prevGh
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('cockpit prMerge fails closed when Factory merge gate throws or holds the PR', async () => {
		const dir = makeTempDir()
		try {
			const db = openDatabase(join(dir, 'factory.db'))
			const prUrl = 'https://github.com/acme/app/pull/77'
			const now = Date.now()
			// Seed cached GitHub snapshot directly in SQLite so prMerge finds PR #77 without network calls
			db.query('insert or replace into cockpit_cache (source, fetched_at, payload_json) values (?, ?, ?)').run(
				'github',
				now,
				JSON.stringify({
					ok: true,
					error: null,
					fetchedAt: now,
					login: 'alice',
					viewer: 'alice',
					openPrs: [
						{
							repo: 'acme/app',
							number: 77,
							url: prUrl,
							title: 'Gated change',
							state: 'open',
							draft: false,
							author: 'alice',
							headRef: 'feat/gated',
							baseRef: 'main',
							headOid: 'deadbeef',
							createdAt: now - 60_000,
							updatedAt: now,
							mergedAt: null,
							mergeable: 'MERGEABLE',
							mergeStateStatus: 'CLEAN',
							reviewDecision: 'APPROVED',
							checksState: 'passing',
							failingChecks: [],
							humanApprovals: ['bob'],
							changesRequestedBy: [],
							requestedReviewers: [],
							requestedTeams: [],
							unresolvedThreads: 0,
							recentComments: [],
							linearIds: [],
							additions: 5,
							deletions: 1,
							changedFiles: 1,
							isInMergeQueue: false,
							mergeReadiness: 'ready',
							canUpdateBranch: false
						}
					],
					mergedPrs: [],
					reviewHits: [],
					reviewsGiven: [],
					reviewsTruncated: false
				})
			)
			let gateMode: 'throw' | 'hold' = 'throw'
			const svc = createCockpitService({
				db,
				fail: (s, m) => {
					throw new Error(`${s}: ${m}`)
				},
				text: (v) => (typeof v === 'string' ? v : undefined),
				oneOf: (v) => v as never,
				repoNameRe: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/,
				emitCockpit: () => {},
				loadWorkspaces: () => [],
				loadCockpitConfig: () => ({
					includeLinkedMachines: false,
					maxThreadReadsPerPass: 5,
					digest: { enabled: false, model: 'claude-haiku-5-5', morningAuto: false, maxItemsPerPass: 5 },
					following: { push: 'off' }
				}),
				linearKey: () => null,
				checkouts: () => new Map([['acme/app', dir]]),
				intakeProjects: () => [],
				collectFactoryIssues: () => [
					{
						id: 'iss-77',
						repo: 'acme/app',
						title: 'Gated change',
						kind: 'feature',
						stage: 'review',
						state: 'open',
						prUrl,
						source: null,
						threadId: 'th-77',
						threadLink: null,
						needsYou: false,
						running: false,
						derivedLabel: 'In review',
						derivedTone: 'warn',
						mergeGateHeld: false,
						updatedAt: now,
						reviews: []
					}
				],
				checkPrMergeGate: () => {
					if (gateMode === 'throw') throw new Error('corrupt pr_state JSON')
					return { held: true, issueId: 'iss-77', reason: 'Factory merge gate holds this PR' }
				},
				collectDashboardFactoryData: () => ({ issues: [], reviewedPrUrls: new Set() }),
				intakeRepoTeams: () => new Map(),
				stateRevision: () => 0,
				notifyFollow: () => {},
				cockpitUrl: () => '#/following',
				getIssue: () => null,
				findProject: () => ({ root: dir, title: 'app' }),
				checkout: () => ({ exists: true, git: true }),
				newThread: async () => ({}),
				adoptThread: async () => ({ issue: 'iss-77', threadLink: null }),
				startProjectThread: async () => ({ thread: 'th-77' }),
				callT3Tool: async () => ({ ok: true, data: {} }),
				options: { autoCooldownMs: 0, manualCooldownMs: 0 }
			})

			const sha = 'a'.repeat(40)
			await expect(svc.prMerge({ repo: 'acme/app', number: 77, headOid: sha })).rejects.toThrow(/^409: Cannot verify Factory merge gate for PR #77: corrupt pr_state JSON/)
			gateMode = 'hold'
			await expect(svc.prMerge({ repo: 'acme/app', number: 77, headOid: sha })).rejects.toThrow(/^403: Factory merge gate holds this PR/)
			svc.stop()
			db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('GET /api/changes returns reset: true immediately when after > sseSeq (post-restart recovery)', async () => {
		const dir = makeTempDir()
		const server = startServer({
			home: dir,
			port: 0,
			tailnet: null,
			retryTailnet: false,
			webhookEveryMs: 0,
			nudgeEveryMs: 0,
			reconcileEveryMs: 0,
			t3Events: false,
			selfUpdate: false
		})
		try {
			const t0 = performance.now()
			const res = await fetch(`http://127.0.0.1:${server.port}/api/changes?after=500&wait=25`)
			const elapsed = performance.now() - t0
			expect(res.status).toBe(200)
			const body = (await res.json()) as { seq: number; reset: boolean; events: unknown[] }
			expect(body.reset).toBe(true)
			expect(body.seq).toBe(0)
			expect(elapsed).toBeLessThan(2000)
		} finally {
			server.stop()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('parseWebhook blocks metadata/self/remote-loopback targets (including IPv4-mapped IPv6 and trailing dots) and saved test event', () => {
		expect(() => parseWebhook({ url: 'http://169.254.169.254/latest/meta-data/' }, null)).toThrow(/disallowed/)
		expect(() => parseWebhook({ url: 'http://[::ffff:169.254.169.254]/x' }, null)).toThrow(/disallowed/)
		expect(() => parseWebhook({ url: 'http://[fd00:ec2::254]/latest/meta-data/' }, null)).toThrow(/disallowed/)
		expect(() => parseWebhook({ url: 'http://0.0.0.0:8080/hook' }, null)).toThrow(/disallowed/)
		expect(() => parseWebhook({ url: 'http://127.0.0.1:4177/hook' }, null, { loopback: false })).toThrow(/loopback/)
		expect(() => parseWebhook({ url: 'http://[::ffff:127.0.0.1]:7777/x' }, null, { loopback: false })).toThrow(/loopback/)
		expect(() => parseWebhook({ url: 'http://localhost.:7777/x' }, null, { loopback: false })).toThrow(/loopback/)
		expect(() => parseWebhook({ url: 'http://api.localhost:7777/x' }, null, { loopback: false })).toThrow(/loopback/)
		expect(() =>
			parseWebhook({ url: 'http://100.64.0.1:4177/hook' }, null, {
				loopback: false,
				selfHosts: new Set(['100.64.0.1:4177'])
			})
		).toThrow(/factory server itself/)
		expect(() => parseWebhook({ url: 'https://example.com/hook', events: ['test'] }, null)).toThrow(/not one of/)
		const ok = parseWebhook({ url: 'http://127.0.0.1:9999/hook', events: ['decision'] }, null, { loopback: true })
		expect(ok.url).toBe('http://127.0.0.1:9999/hook')
		expect(SERVER_ENV_KEYS).not.toContain('GH_TOKEN')
		expect(SERVER_ENV_KEYS).not.toContain('GITHUB_TOKEN')
	})

	test('rounds.nextStep does not oscillate woke_for and clears head_seen on revert to last.head', () => {
		const now = 1_700_000_000_000
		const last: PrReviewRow = {
			id: 1,
			issue_id: 'iss-1',
			pr_url: 'https://github.com/acme/app/pull/9',
			round: 1,
			review_id: 100,
			review_url: 'https://github.com/acme/app/pull/9#pullrequestreview-100',
			head: 'aaa111',
			recommend: 'request_changes',
			comments: 1,
			state: 'submitted',
			submitted_as: 'CHANGES_REQUESTED',
			submitted_at: now - 3 * 3_600_000,
			head_seen: 'bbb222',
			head_seen_at: now - 2 * SETTLE_MS,
			told_head: null,
			woke_for: 'head:bbb222',
			created_at: now - 4 * 3_600_000
		}
		const reqAt = new Date(now - 2 * 3_600_000).toISOString()
		const step1 = nextStep({
			last,
			pr: {
				state: 'OPEN',
				head: 'bbb222',
				requested: [{ login: 'alice' }],
				requests: [{ at: reqAt, reviewer: { login: 'alice' } }]
			},
			login: 'alice',
			teams: [],
			now
		})
		expect(step1.action).toBe('wake-request')
		expect(step1.patch.woke_for).toContain('head:bbb222')
		expect(step1.patch.woke_for).toContain(`request:${reqAt}`)

		// Second call with updated woke_for must NOT re-trigger either wake-request or check-push
		const step2 = nextStep({
			last: { ...last, woke_for: step1.patch.woke_for! },
			pr: {
				state: 'OPEN',
				head: 'bbb222',
				requested: [{ login: 'alice' }],
				requests: [{ at: reqAt, reviewer: { login: 'alice' } }]
			},
			login: 'alice',
			teams: [],
			now
		})
		expect(step2.action).toBe('none')

		// Reverting back to last.head clears head_seen & head_seen_at
		const revertStep = nextStep({
			last,
			pr: { state: 'OPEN', head: 'aaa111', requested: [], requests: [] },
			login: 'alice',
			teams: [],
			now
		})
		expect(revertStep.action).toBe('none')
		expect(revertStep.patch.head_seen).toBeNull()
		expect(revertStep.patch.head_seen_at).toBeNull()
	})

	test('normalize deduplicates re-run flaky checks by latest timestamp and aggregates multi-ruleset approvals', () => {
		const raw = {
			view: {
				url: 'https://github.com/acme/app/pull/55',
				number: 55,
				state: 'OPEN',
				isDraft: false,
				author: { login: 'alice' },
				headRefOid: 'abc999',
				baseRefName: 'main',
				mergeable: 'MERGEABLE',
				mergeStateStatus: 'CLEAN',
				reviewDecision: '',
				reviewRequests: [],
				statusCheckRollup: [
					{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-01-01T00:01:00Z' },
					{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:02:00Z' }
				]
			},
			required: null,
			workflows: 1,
			rules: [
				{
					type: 'pull_request',
					parameters: { required_approving_review_count: 1, required_review_thread_resolution: false, dismiss_stale_reviews_on_push: true }
				},
				{
					type: 'pull_request',
					parameters: { required_approving_review_count: 2, required_review_thread_resolution: true, dismiss_stale_reviews_on_push: false }
				}
			],
			threads: [],
			reviews: [],
			comments: []
		}
		const { pr } = normalize(raw, defaults, new Set(), 5000)
		expect(pr.checks.state).toBe('passing')
		expect(pr.checks.failing).toEqual([])
		expect(pr.rules).toEqual({ approvals: 2, resolveThreads: true, dismissStale: true })

		// Different workflows sharing a job name must NOT mask each other's failures
		const crossWorkflow = {
			...raw,
			view: {
				...raw.view,
				statusCheckRollup: [
					{ __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-01-01T00:01:00Z' },
					{ __typename: 'CheckRun', workflowName: 'Nightly', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:02:00Z' }
				]
			}
		}
		const cross = normalize(crossWorkflow, defaults, new Set(), 5000)
		expect(cross.pr.checks.state).toBe('failing')
		expect(cross.pr.checks.failing).toEqual(['test'])
	})

	test('page.html pure helpers: mixed-case isValidScope, safe cockpitRoute, zero-slice buildDonutArcs, non-nested mdInline', () => {
		const scopeSlice = slicePage('// ---- Scope & Workspace helpers ----', '// ---- End Scope & Workspace helpers ----')
		const routeSlice = slicePage('function safeDecodeSegment(', 'function stackPillState(')
		const donutSlice = slicePage('function buildDonutArcs(', 'function buildSankeyLayout(')
		const mdSlice = slicePage('const MD_INLINE =', 'const MD_FENCE =')

		const nodes: unknown[] = []
		const h = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) => ({ tag, attrs, children })
		const isUrl = (u: string) => !!u && /^https?:\/\//.test(u)
		const safeLink = (u: string, lbl: string) => (isUrl(u) ? h('a', { href: u }, lbl) : null)

		const sandbox = vm.createContext({
			h,
			isUrl,
			safeLink,
			board: { workspaces: [], repos: [], issues: [], done: [] },
			workspacesMeta: { workspaces: [] },
			repoScope: '',
			repoShort: (r: string) => r.split('/').pop() || r,
			writeStore: () => {},
			drawSidebar: () => {},
			draw: () => {},
			renderedIssueShellId: null,
			scopeMenuOpen: false,
			nodes
		})
		vm.runInContext(`${scopeSlice}\n${routeSlice}\n${donutSlice}\n${mdSlice}`, sandbox)

		expect(sandbox.isValidScope('Acme/MyRepo', ['Acme/MyRepo'], [])).toBe(true)
		expect(sandbox.isValidScope('acme/myrepo', ['Acme/MyRepo'], [])).toBe(true)
		expect(sandbox.isValidScope('acme/other', ['Acme/MyRepo'], [])).toBe(false)

		const badRoute = sandbox.cockpitRoute('#/issue/%E0%A4%A/overview')
		expect(badRoute.page).toBe('issue')
		expect(badRoute.id).toBe('%E0%A4%A')

		const arcs = sandbox.buildDonutArcs([
			{ label: 'Bug', count: 5, pct: 100, colorToken: 'var(--series-1)' },
			{ label: 'Empty', count: 0, pct: 0, colorToken: 'var(--series-2)' }
		])
		expect(arcs).toHaveLength(1)
		expect(arcs[0].label).toBe('Bug')

		// Markdown link whose label contains a bare URL must not produce nested <a> tags
		const rendered = sandbox.mdInline('[see https://example.com](https://target.example.com)')
		const json = JSON.stringify(rendered)
		const aCount = (json.match(/"tag":"a"/g) || []).length
		expect(aCount).toBe(1)
	})
})
