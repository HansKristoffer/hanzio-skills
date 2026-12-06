import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { joinWorkItems, type CockpitPr, type CockpitT3Thread } from '../../.claude/skills/factory/app/cockpit.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { findIssueBranch, isSafeBranchName, resolveWorktreeBranch } from '../../.claude/skills/factory/app/git.ts'

function runGit(cwd: string, args: string[]): string {
	const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)
	}
	return proc.stdout.toString().trim()
}

describe('git branch resolution for T3 threads and stacked PRs', () => {
	const dirs: string[] = []

	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
	})

	test('isSafeBranchName rejects injection and malformed refs', () => {
		expect(isSafeBranchName('feat/team-120_v2')).toBe(true)
		expect(isSafeBranchName('t3/tax-ui')).toBe(true)
		expect(isSafeBranchName('')).toBe(false)
		expect(isSafeBranchName('--upload-pack=evil')).toBe(false)
		expect(isSafeBranchName('-b')).toBe(false)
		expect(isSafeBranchName('/leading-slash')).toBe(false)
		expect(isSafeBranchName('trailing-slash/')).toBe(false)
		expect(isSafeBranchName('a..b')).toBe(false)
		expect(isSafeBranchName('branch.lock')).toBe(false)
		expect(isSafeBranchName('has space')).toBe(false)
		expect(isSafeBranchName('feat@{0}')).toBe(false)
	})

	test('findIssueBranch and resolveWorktreeBranch handle deleted/renamed files and local base behind origin', async () => {
		const root = mkdtempSync(join(tmpdir(), 'factory-branch-test-'))
		dirs.push(root)

		const bare = join(root, 'origin.git')
		const work = join(root, 'work')
		const peer = join(root, 'peer')

		runGit(root, ['init', '--bare', '-b', 'main', bare])
		runGit(root, ['clone', bare, work])
		runGit(work, ['config', 'user.email', 'test@example.com'])
		runGit(work, ['config', 'user.name', 'Test User'])

		// Seed initial files, then delete one and rename another in the repo history.
		writeFileSync(join(work, 'keep.txt'), 'v1\n')
		writeFileSync(join(work, 'remove-me.txt'), 'bye\n')
		writeFileSync(join(work, 'old-name.txt'), 'rename me\n')
		runGit(work, ['add', '.'])
		runGit(work, ['commit', '-m', 'initial'])
		runGit(work, ['push', '-u', 'origin', 'main'])

		// Create a local branch that will also exist on origin to test existingLocalConflict.
		runGit(work, ['checkout', '-b', 'feat/local-conflict'])
		writeFileSync(join(work, 'conflict.txt'), 'local\n')
		runGit(work, ['add', 'conflict.txt'])
		runGit(work, ['commit', '-m', 'local conflict branch'])
		runGit(work, ['push', '-u', 'origin', 'feat/local-conflict'])
		runGit(work, ['checkout', 'main'])

		// Peer clone advances origin/main with a deletion and a rename so work's local main is behind origin/main.
		runGit(root, ['clone', bare, peer])
		runGit(peer, ['config', 'user.email', 'peer@example.com'])
		runGit(peer, ['config', 'user.name', 'Peer User'])
		runGit(peer, ['rm', 'remove-me.txt'])
		runGit(peer, ['mv', 'old-name.txt', 'new-name.txt'])
		runGit(peer, ['commit', '-m', 'delete and rename on main'])
		runGit(peer, ['push', 'origin', 'main'])
		const remoteMainHead = runGit(peer, ['rev-parse', 'HEAD'])

		// Peer pushes remote-only branches: TEAM-12 (distractor prefix) and TEAM-120 (real match).
		runGit(peer, ['checkout', '-b', 'feat/team-12-other'])
		writeFileSync(join(peer, 'other.txt'), '12\n')
		runGit(peer, ['add', 'other.txt'])
		runGit(peer, ['commit', '-m', 'TEAM-12'])
		runGit(peer, ['push', 'origin', 'feat/team-12-other'])

		runGit(peer, ['checkout', 'main'])
		runGit(peer, ['checkout', '-b', 'feat/team-120-tax-base'])
		writeFileSync(join(peer, 'tax.txt'), '120\n')
		runGit(peer, ['add', 'tax.txt'])
		runGit(peer, ['commit', '-m', 'TEAM-120'])
		runGit(peer, ['push', 'origin', 'feat/team-120-tax-base'])
		const remoteTaxHead = runGit(peer, ['rev-parse', 'HEAD'])

		// Confirm work's local main is genuinely behind origin/main before resolution.
		const localMainHead = runGit(work, ['rev-parse', 'main'])
		expect(localMainHead).not.toBe(remoteMainHead)

		// 1. findIssueBranch locates unfetched remote branch TEAM-120 without matching TEAM-12.
		expect(await findIssueBranch(work, 'TEAM-120')).toEqual({ branch: 'feat/team-120-tax-base', remote: true })
		expect(await findIssueBranch(work, 'TEAM-999')).toBeNull()

		// 2. auto mode with linearIdentifier fetches remote branch and reuses its exact name (no local collision).
		const autoFound = await resolveWorktreeBranch(work, {
			mode: 'auto',
			linearIdentifier: 'TEAM-120',
			title: 'Tax base calculation'
		})
		expect(autoFound.strategy).toBe('existing-branch')
		expect(autoFound.base).toBe('origin/feat/team-120-tax-base')
		expect(autoFound.branch).toBe('feat/team-120-tax-base')
		expect(autoFound.sourceBranch).toBe('feat/team-120-tax-base')
		expect(autoFound.existingLocalConflict).toBe(false)
		expect(runGit(work, ['rev-parse', 'origin/feat/team-120-tax-base'])).toBe(remoteTaxHead)

		// 3. auto mode when target branch already exists locally avoids git worktree branch collision.
		const localConflict = await resolveWorktreeBranch(work, {
			mode: 'auto',
			targetBranch: 'feat/local-conflict',
			title: 'Local conflict work'
		})
		expect(localConflict.strategy).toBe('existing-branch')
		expect(localConflict.base).toBe('origin/feat/local-conflict')
		expect(localConflict.sourceBranch).toBe('feat/local-conflict')
		expect(localConflict.existingLocalConflict).toBe(true)
		expect(localConflict.branch.startsWith('t3/')).toBe(true)

		// 4. auto mode with no matching branch fetches origin/main (advancing past behind local main).
		const fromMain = await resolveWorktreeBranch(work, {
			mode: 'auto',
			linearIdentifier: 'TEAM-999',
			title: 'Fresh feature from main'
		})
		expect(fromMain.strategy).toBe('from-main')
		expect(fromMain.base).toBe('origin/main')
		expect(fromMain.branch).toBe('t3/team-999-fresh-feature-from-main')
		expect(runGit(work, ['rev-parse', 'origin/main'])).toBe(remoteMainHead)

		// 5. stack mode branches a fresh PR branch on top of parent PR's branch.
		const stacked = await resolveWorktreeBranch(work, {
			mode: 'stack',
			targetBranch: 'feat/team-120-tax-base',
			title: 'Tax UI drawer'
		})
		expect(stacked.strategy).toBe('stacked')
		expect(stacked.base).toBe('origin/feat/team-120-tax-base')
		expect(stacked.sourceBranch).toBe('feat/team-120-tax-base')
		expect(stacked.branch).toBe('t3/tax-ui-drawer')

		// 6. Unsafe branch names are rejected.
		expect(
			resolveWorktreeBranch(work, {
				mode: 'stack',
				targetBranch: '--upload-pack=evil',
				title: 'Bad'
			})
		).rejects.toThrow()
	})
})

describe('cockpit stacked PR joins and thread/start branch strategies', () => {
	let h: Harness | null = null
	let lin: ReturnType<typeof fakeLinearServer> | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		lin?.stop()
		t3?.stop()
		h = null
		lin = null
		t3 = null
		delete process.env.FACTORY_LINEAR_URL
		delete process.env.FACTORY_T3_URL
	})

	test('joinWorkItems populates per-PR stack branches, per-PR T3 threads, baseMerged, and PR-specific nextStep', () => {
		const now = Date.now()
		const mergedParent: CockpitPr = {
			repo: 'acme/api',
			defaultBranch: 'main',
			number: 201,
			url: 'https://github.com/acme/api/pull/201',
			title: 'TEAM-77: tax schema',
			bodyExcerpt: 'Fixes TEAM-77',
			state: 'merged',
			isDraft: false,
			baseRef: 'main',
			headRef: 'feat/tax-schema',
			headOid: '1'.repeat(40),
			createdAt: now - 3600_000,
			updatedAt: now - 1200_000,
			mergedAt: now - 1200_000,
			reviewDecision: 'APPROVED',
			mergeStateStatus: 'CLEAN',
			isInMergeQueue: false,
			viewerCanUpdateBranch: false,
			autoMergeEnabled: false,
			deleteBranchOnMerge: true,
			allowedMergeMethods: ['squash'],
			defaultMergeMethod: 'squash',
			mergeReadiness: 'ready',
			mergeWarning: null,
			mergeBlockedReason: null,
			hasConflict: false,
			checksState: 'passing',
			failingChecks: [],
			requestedReviewers: [],
			approvedBy: [{ login: 'reviewer-a', at: now - 1500_000 }],
			approvalComments: [],
			changesRequestedBy: [],
			dismissedApprovals: [],
			unresolvedHumanThreads: 0,
			latestHumanComment: null,
			linearIds: ['TEAM-77'],
			mentionedLinearIds: []
		}
		const childPr: CockpitPr = {
			...mergedParent,
			number: 202,
			url: 'https://github.com/acme/api/pull/202',
			title: 'TEAM-77: tax UI',
			state: 'open',
			headRef: 'feat/tax-ui',
			baseRef: 'feat/tax-schema',
			headOid: '2'.repeat(40),
			mergedAt: null,
			reviewDecision: 'REVIEW_REQUIRED',
			mergeStateStatus: 'BLOCKED',
			mergeReadiness: 'blocked',
			checksState: 'failing',
			failingChecks: ['typecheck'],
			approvedBy: []
		}
		const threads: CockpitT3Thread[] = [
			{
				threadId: 'th-202',
				environmentId: 'env-local',
				environmentLabel: 'Local',
				isLocal: true,
				projectId: 'proj-api',
				repo: 'acme/api',
				title: 'Tax UI work',
				branch: 'feat/tax-ui',
				status: 'running',
				running: true,
				settled: false,
				snoozed: false,
				pinned: false,
				blockedOnThreadWait: false,
				pendingBackgroundTasks: 0,
				pendingRequestCount: 0,
				latestRunRequestedAt: now - 60_000,
				lastAssistantExcerpt: null,
				createdAt: now - 120_000,
				updatedAt: now - 60_000,
				link: 'https://app.t3.codes/threads/env-local/th-202',
				pullRequests: []
			}
		]

		const joined = joinWorkItems({
			scope: { kind: 'all' },
			workspaces: [],
			github: {
				ok: true,
				fetchedAt: now,
				error: null,
				login: 'person-0',
				rateRemaining: 4500,
				rateResetAt: now + 3600_000,
				reviewsTruncated: false,
				openPrs: [childPr],
				mergedPrs: [mergedParent],
				mentions: [],
				reviewsGiven: [],
				reviewHits: []
			},
			linear: {
				ok: true,
				connected: true,
				fetchedAt: now,
				error: null,
				notificationsError: null,
				viewerId: 'v1',
				viewer: 'person-0',
				teams: [{ id: 't1', key: 'TEAM', name: 'Core', states: [] }],
				issues: [
					{
						id: 'lin-77',
						identifier: 'TEAM-77',
						teamKey: 'TEAM',
						title: 'Tax calculation overhaul',
						url: 'https://linear.app/acme/issue/TEAM-77',
						stateName: 'In Progress',
						stateType: 'started',
						priority: 'High',
						project: null,
						assignedToMe: true,
						updatedAt: now - 500_000,
						linkedPrUrls: [mergedParent.url, childPr.url],
						blockedBy: []
					}
				],
				notifications: []
			},
			t3: {
				ok: true,
				fetchedAt: now,
				error: null,
				environments: [{ id: 'env-local', label: 'Local', local: true, reachable: true, error: null }],
				threads
			},
			factoryIssues: [],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now
		})

		const allItems = [
			...joined.buckets.react,
			...joined.buckets.wrapup,
			...joined.buckets.motion,
			...joined.buckets.waiting,
			...joined.buckets.pickup
		]
		const item = allItems.find((i) => i.linear?.identifier === 'TEAM-77')
		expect(item).toBeDefined()
		expect(item!.prs.length).toBe(2)
		const p201 = item!.prs.find((p) => p.number === 201)!
		const p202 = item!.prs.find((p) => p.number === 202)!
		expect(p201.baseMerged).toBe(false)
		expect(p202.headRef).toBe('feat/tax-ui')
		expect(p202.baseRef).toBe('feat/tax-schema')
		expect(p202.baseMerged).toBe(true)
		expect(p202.threadId).toBe('th-202')
		expect(p202.threadLink).toBe('https://app.t3.codes/threads/env-local/th-202')
		expect(p202.threadRunning).toBe(true)
		expect(p202.failingChecks).toEqual(['typecheck'])
		// Its base merged, so the next step is the rebase, not the CI it may fail only for its stale base. The running
		// thread can do either, so the item waits under Running instead of React now.
		expect(item!.bucket).toBe('motion')
		expect(item!.nextStep).toBe('T3 thread running · Rebase #202 onto main')
		expect(item!.rebasePr).toMatchObject({ number: 202, parentNumber: 201, onto: 'main' })
	})

	test('POST /api/cockpit/thread/start reuses existing thread, starts on PR branch, falls back to main, and stacks on parent PR', async () => {
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		const repo = scratchRepo(h.dir, 'acme/api')
		runGit(repo.work, ['config', 'user.email', 'test@example.com'])
		runGit(repo.work, ['config', 'user.name', 'Test User'])
		// Push a feature branch to origin (without keeping a local ref) to exercise PR branch checkout & stacking.
		runGit(repo.work, ['checkout', '-b', 'feat/tax-ui'])
		writeFileSync(join(repo.work, 'tax-ui.txt'), 'ui\n')
		runGit(repo.work, ['add', 'tax-ui.txt'])
		runGit(repo.work, ['commit', '-m', 'tax ui'])
		runGit(repo.work, ['push', 'origin', 'feat/tax-ui'])
		runGit(repo.work, ['checkout', 'main'])
		runGit(repo.work, ['branch', '-D', 'feat/tax-ui'])

		h.projects([{ id: 'proj-api', title: 'api', root: repo.work }])
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Tax stack',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				},
				{
					id: 'lin-88',
					identifier: 'TEAM-88',
					teamKey: 'TEAM',
					title: 'Brand new billing webhook',
					url: 'https://linear.app/acme/issue/TEAM-88',
					stateName: 'Todo',
					stateType: 'unstarted',
					assignedToMe: true
				}
			]
		})
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') {
					return {
						projects: [{ projectId: 'proj-api', title: 'api', workspaceRoot: repo.work, repositoryIdentity: { canonicalKey: 'github.com/acme/api' } }]
					}
				}
				if (name === 't3_thread_list') {
					return {
						threads: [
							{
								threadId: 'th-existing-101',
								projectId: 'proj-api',
								title: 'TEAM-42 base work',
								branch: 'feat/tax-base',
								status: 'completed',
								updatedAt: '2026-12-02T10:00:00Z'
							}
						]
					}
				}
				return {}
			}
		})
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url

		h.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4900, resetAt: '2026-12-03T00:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									number: 101,
									url: 'https://github.com/acme/api/pull/101',
									title: 'TEAM-42 base',
									body: 'Fixes TEAM-42',
									isDraft: false,
									headRefName: 'feat/tax-base',
									baseRefName: 'main',
									headRefOid: 'a'.repeat(40),
									createdAt: '2026-12-02T09:00:00Z',
									updatedAt: '2026-12-02T10:00:00Z',
									reviewDecision: 'APPROVED',
									mergeStateStatus: 'CLEAN',
									mergeable: 'MERGEABLE',
									isInMergeQueue: false,
									viewerCanUpdateBranch: false,
									autoMergeRequest: null,
									repository: {
										nameWithOwner: 'acme/api',
										defaultBranchRef: { name: 'main' },
										squashMergeAllowed: true,
										mergeCommitAllowed: false,
										rebaseMergeAllowed: false,
										viewerDefaultMergeMethod: 'SQUASH',
										deleteBranchOnMerge: true
									},
									commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
									latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-12-02T09:50:00Z', author: { login: 'person-1', __typename: 'User' } }] },
									reviews: { nodes: [] },
									reviewRequests: { nodes: [] },
									reviewThreads: { nodes: [] }
								},
								{
									number: 102,
									url: 'https://github.com/acme/api/pull/102',
									title: 'TEAM-42 UI',
									body: 'Fixes TEAM-42',
									isDraft: false,
									headRefName: 'feat/tax-ui',
									baseRefName: 'feat/tax-base',
									headRefOid: 'b'.repeat(40),
									createdAt: '2026-12-02T09:30:00Z',
									updatedAt: '2026-12-02T10:30:00Z',
									reviewDecision: 'REVIEW_REQUIRED',
									mergeStateStatus: 'BLOCKED',
									mergeable: 'MERGEABLE',
									isInMergeQueue: false,
									viewerCanUpdateBranch: false,
									autoMergeRequest: null,
									repository: {
										nameWithOwner: 'acme/api',
										defaultBranchRef: { name: 'main' },
										squashMergeAllowed: true,
										mergeCommitAllowed: false,
										rebaseMergeAllowed: false,
										viewerDefaultMergeMethod: 'SQUASH',
										deleteBranchOnMerge: true
									},
									commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
									latestOpinionatedReviews: { nodes: [] },
									reviews: { nodes: [] },
									reviewRequests: { nodes: [] },
									reviewThreads: { nodes: [] }
								}
							]
						}
					}
				}
			},
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4799 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4798 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4797 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4796 }, search: { issueCount: 0, nodes: [] } } } }
		})
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		// 1. reuseExisting: true opens existing T3 thread for #101 without spawning a duplicate.
		const reused = await h.call('POST', '/api/cockpit/thread/start', {
			mode: 't3',
			repo: 'acme/api',
			title: 'TEAM-42 base',
			linearIdentifier: 'TEAM-42',
			prUrl: 'https://github.com/acme/api/pull/101',
			targetBranch: 'feat/tax-base',
			reuseExisting: true
		})
		expect(reused.status).toBe(200)
		expect(reused.body.reused).toBe(true)
		expect(reused.body.strategy).toBe('existing-thread')
		expect(reused.body.threadId).toBe('th-existing-101')
		expect(h.calls().filter((c) => c.args[0] === 'thread' && c.args[1] === 'start').length).toBe(0)

		// 2. Starting on PR #102 (no existing thread) checks out its branch feat/tax-ui.
		const onBranch = await h.call('POST', '/api/cockpit/thread/start', {
			mode: 't3',
			repo: 'acme/api',
			title: 'TEAM-42 UI',
			linearIdentifier: 'TEAM-42',
			prUrl: 'https://github.com/acme/api/pull/102',
			reuseExisting: true
		})
		expect(onBranch.status).toBe(200)
		expect(onBranch.body.reused).toBe(false)
		expect(onBranch.body.strategy).toBe('existing-branch')
		expect(onBranch.body.branch).toBe('feat/tax-ui')
		expect(onBranch.body.baseRef).toBe('origin/feat/tax-ui')
		const call1 = h.calls().filter((c) => c.args[0] === 'thread' && c.args[1] === 'start')[0]!
		expect(call1.args).toContain('--worktree')
		expect(call1.args[call1.args.indexOf('--worktree') + 1]).toBe('origin/feat/tax-ui')
		expect(call1.args[call1.args.indexOf('--branch') + 1]).toBe('feat/tax-ui')

		// 3. Starting on TEAM-88 (no branch) falls back to origin/main with a fresh t3/* branch.
		const fromMain = await h.call('POST', '/api/cockpit/thread/start', {
			mode: 't3',
			repo: 'acme/api',
			title: 'Brand new billing webhook',
			linearIdentifier: 'TEAM-88',
			reuseExisting: true
		})
		expect(fromMain.status).toBe(200)
		expect(fromMain.body.strategy).toBe('from-main')
		expect(fromMain.body.baseRef).toBe('origin/main')
		expect(String(fromMain.body.branch)).toStartWith('t3/')

		// 4. Stacking a new PR on top of #102 branches from origin/feat/tax-ui with stacked guidance.
		const stacked = await h.call('POST', '/api/cockpit/thread/start', {
			mode: 't3',
			repo: 'acme/api',
			title: 'Tax checkout integration',
			linearIdentifier: 'TEAM-42',
			prUrl: 'https://github.com/acme/api/pull/102',
			targetBranch: 'feat/tax-ui',
			branchMode: 'stack',
			stackOnPrNumber: 102
		})
		expect(stacked.status).toBe(200)
		expect(stacked.body.strategy).toBe('stacked')
		expect(stacked.body.baseRef).toBe('origin/feat/tax-ui')
		expect(stacked.body.sourceBranch).toBe('feat/tax-ui')
		expect(String(stacked.body.branch)).toStartWith('t3/')
		const stackCall = h.calls().filter((c) => c.args[0] === 'thread' && c.args[1] === 'start').slice(-1)[0]!
		expect(stackCall.args[stackCall.args.indexOf('--worktree') + 1]).toBe('origin/feat/tax-ui')
		expect(stackCall.stdin).toContain('Target `feat/tax-ui` as the PR base branch')
	})
})
