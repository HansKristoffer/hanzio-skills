// A stacked PR whose base PR squash-merged still carries that PR's commits. Cockpit stops offering Merge for it,
// rebases it and the stack above onto the default branch (dropping the merged commits), and hands conflicts to T3.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CockpitResponse } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'
import { buildStandup } from '../../.claude/skills/factory/app/cockpit.ts'
import type { CockpitPr } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { rebaseStackOnto } from '../../.claude/skills/factory/app/git.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { git, scratchRepo, setup, tempDir, type Harness } from './fixtures/harness.ts'

setDefaultTimeout(30_000)

// The service's own git calls commit during a rebase, so they need an identity.
const IDENTITY = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' }
const saved: Record<string, string | undefined> = {}
beforeAll(() => {
	for (const [k, v] of Object.entries(IDENTITY)) {
		saved[k] = process.env[k]
		process.env[k] = v
	}
})
afterAll(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k]
		else process.env[k] = v
	}
})

const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text)
const commit = (dir: string, message: string) => {
	git(dir, 'add', '-A')
	git(dir, 'commit', '-q', '-m', message)
	return git(dir, 'rev-parse', 'HEAD')
}

/**
 * origin/main <- feat/parent (two commits, a rename) <- feat/child (edits the parent's line, deletes a file)
 * <- feat/grandchild, all pushed; then feat/parent squash-merges into main. The checkout's local main stays behind.
 */
function stackScenario(dir: string) {
	const { work, other } = scratchRepo(dir, 'acme/api')
	git(other, 'checkout', '-q', '-b', 'feat/parent')
	write(other, 'a.txt', 'a\nparent one\n')
	commit(other, 'parent 1')
	write(other, 'a.txt', 'a\nparent two\n')
	git(other, 'mv', 'new-name.txt', 'renamed.txt')
	const parentHead = commit(other, 'parent 2')
	git(other, 'checkout', '-q', '-b', 'feat/child')
	write(other, 'a.txt', 'a\nparent two\nchild\n')
	git(other, 'rm', '-q', 'b.txt')
	const childHead = commit(other, 'child')
	git(other, 'checkout', '-q', '-b', 'feat/grandchild')
	write(other, 'g.txt', 'grandchild\n')
	const grandHead = commit(other, 'grandchild')
	git(other, 'push', '-q', 'origin', 'feat/parent', 'feat/child', 'feat/grandchild')
	git(other, 'checkout', '-q', 'main')
	git(other, 'merge', '-q', '--squash', 'feat/parent')
	const squashHead = commit(other, 'parent (#1)')
	git(other, 'push', '-q', 'origin', 'main')
	return { work, other, parentHead, childHead, grandHead, squashHead }
}

const remoteHead = (work: string, branch: string) => git(work, 'ls-remote', 'origin', `refs/heads/${branch}`).split(/\s+/)[0]

describe('rebaseStackOnto', () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
	})
	const scenario = () => {
		const dir = tempDir('factory-rebase-test-')
		dirs.push(dir)
		return { dir, ...stackScenario(dir) }
	}

	test('drops the squash-merged parent from the stack, moves every layer, and leaves the checkout alone', async () => {
		const s = scenario()
		// A plain rebase replays the parent's first commit and conflicts with its squash commit.
		const probe = join(s.dir, 'probe')
		git(s.dir, 'clone', '-q', join(s.dir, 'remote', 'acme/api.git'), probe)
		git(probe, 'checkout', '-q', 'feat/child')
		expect(() => git(probe, 'rebase', '-q', 'origin/main')).toThrow()

		const localMain = git(s.work, 'rev-parse', 'main')
		const res = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			layers: [
				{ branch: 'feat/child', headOid: s.childHead },
				{ branch: 'feat/grandchild', headOid: s.grandHead, base: 'feat/child' }
			]
		})
		expect(res).toMatchObject({ ok: true })
		if (!res.ok) return
		expect(res.moved.map((m) => m.branch)).toEqual(['feat/child', 'feat/grandchild'])

		git(s.work, 'fetch', '-q', 'origin')
		const child = remoteHead(s.work, 'feat/child')!
		const grand = remoteHead(s.work, 'feat/grandchild')!
		expect(child).toBe(res.moved[0]!.to)
		expect(git(s.work, 'log', '--format=%s', `origin/main..${child}`)).toBe('child')
		expect(git(s.work, 'log', '--format=%s', `${child}..${grand}`)).toBe('grandchild')
		expect(git(s.work, 'show', `${child}:a.txt`)).toBe('a\nparent two\nchild')
		expect(git(s.work, 'ls-tree', '--name-only', child)).not.toContain('b.txt')
		expect(git(s.work, 'ls-tree', '--name-only', child)).toContain('renamed.txt')
		// The checkout keeps its branch, its stale local main, and no leftover worktree.
		expect(git(s.work, 'rev-parse', 'main')).toBe(localMain)
		expect(git(s.work, 'worktree', 'list').split('\n')).toHaveLength(1)

		// Run again on the moved heads: already on main, so nothing to push.
		const again = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			layers: [{ branch: 'feat/child', headOid: child }]
		})
		expect(again).toEqual({ ok: true, moved: [] })
	})

	test('a head that moved since Cockpit read it, or a conflict, pushes nothing', async () => {
		const s = scenario()
		const stale = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			layers: [{ branch: 'feat/child', headOid: s.parentHead }]
		})
		expect(stale).toMatchObject({ ok: false, conflict: null })
		if (!stale.ok) expect(stale.error).toContain('moved')

		write(s.other, 'a.txt', 'a\nparent two\nmain edit\n')
		commit(s.other, 'main edit')
		git(s.other, 'push', '-q', 'origin', 'main')
		const res = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			layers: [
				{ branch: 'feat/child', headOid: s.childHead },
				{ branch: 'feat/grandchild', headOid: s.grandHead, base: 'feat/child' }
			]
		})
		expect(res).toEqual({ ok: false, error: 'feat/child conflicts with main', conflict: { branch: 'feat/child', files: ['a.txt'] } })
		expect(remoteHead(s.work, 'feat/child')).toBe(s.childHead)
		expect(remoteHead(s.work, 'feat/grandchild')).toBe(s.grandHead)
		expect(git(s.work, 'worktree', 'list').split('\n')).toHaveLength(1)
	})

	test('verifies mergeCommitOid on origin, avoids replaying main on already-rebased branches, and refuses empty rebases', async () => {
		const s = scenario()
		// mergeCommitOid not yet present on origin/main -> refuses without pushing.
		const missingMerge = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			mergeCommitOid: 'f'.repeat(40),
			layers: [{ branch: 'feat/child', headOid: s.childHead }]
		})
		expect(missingMerge).toMatchObject({ ok: false, conflict: null })
		if (!missingMerge.ok) expect(missingMerge.error).toContain('does not contain merge commit')
		expect(remoteHead(s.work, 'feat/child')).toBe(s.childHead)

		// Empty branch (no commits above feat/parent) -> refuses instead of pushing origin/main and closing the PR.
		git(s.other, 'checkout', '-q', '-b', 'feat/empty', s.parentHead)
		git(s.other, 'push', '-q', 'origin', 'feat/empty')
		const emptyRes = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			mergeCommitOid: s.squashHead,
			layers: [{ branch: 'feat/empty', headOid: s.parentHead }]
		})
		expect(emptyRes).toMatchObject({ ok: false, conflict: null })
		if (!emptyRes.ok) expect(emptyRes.error).toContain('no commits above')
		expect(remoteHead(s.work, 'feat/empty')).toBe(s.parentHead)

		// First rebase feat/child onto squashHead, then advance main with another commit and rebase again:
		// cut must advance to merge-base(child, main) = squashHead instead of replaying squashHead.
		const first = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			mergeCommitOid: s.squashHead,
			layers: [{ branch: 'feat/child', headOid: s.childHead }]
		})
		expect(first.ok).toBe(true)
		if (!first.ok) return
		const rebasedChild = first.moved[0]!.to

		git(s.other, 'checkout', '-q', 'main')
		write(s.other, 'other-file.txt', 'advance main\n')
		commit(s.other, 'advance main')
		git(s.other, 'push', '-q', 'origin', 'main')

		const second = await rebaseStackOnto(s.work, {
			onto: 'main',
			mergedHead: s.parentHead,
			mergeCommitOid: s.squashHead,
			layers: [{ branch: 'feat/child', headOid: rebasedChild }]
		})
		expect(second.ok).toBe(true)
		if (!second.ok) return
		git(s.work, 'fetch', '-q', 'origin')
		expect(git(s.work, 'log', '--format=%s', `origin/main..${second.moved[0]!.to}`)).toBe('child')
	})
})

describe('cockpit: a PR whose base PR merged', () => {
	let h: Harness | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null
	const dirs: string[] = []
	afterEach(() => {
		h?.close()
		t3?.stop()
		h = null
		t3 = null
		delete process.env.FACTORY_T3_URL
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
	})

	const repoMeta = {
		nameWithOwner: 'acme/api',
		defaultBranchRef: { name: 'main' },
		squashMergeAllowed: true,
		mergeCommitAllowed: false,
		rebaseMergeAllowed: false,
		viewerDefaultMergeMethod: 'SQUASH',
		deleteBranchOnMerge: false
	}
	const openNode = (number: number, headRefName: string, baseRefName: string, headRefOid: string) => ({
		number,
		url: `https://github.com/acme/api/pull/${number}`,
		title: `Stack layer ${number}`,
		body: '',
		isDraft: false,
		baseRefName,
		headRefName,
		headRefOid,
		createdAt: '2026-12-02T08:00:00Z',
		updatedAt: '2026-12-02T10:00:00Z',
		reviewDecision: 'APPROVED',
		// GitHub compares it with the merged PR's branch, which still exists, so it calls it clean.
		mergeStateStatus: 'CLEAN',
		mergeable: 'MERGEABLE',
		isInMergeQueue: false,
		viewerCanUpdateBranch: false,
		autoMergeRequest: null,
		repository: repoMeta,
		commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
		reviewRequests: { nodes: [] },
		latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-12-02T09:50:00Z', author: { login: 'person-1', __typename: 'User' } }] },
		reviews: { nodes: [] },
		reviewThreads: { nodes: [] }
	})
	const search = (nodes: unknown[]) => ({ out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } })

	function start(s: ReturnType<typeof stackScenario>) {
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0, cockpitSnoozeTickMs: 0 })
		h.projects([{ id: 'proj-api', title: 'api', root: s.work }])
		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') {
					return { projects: [{ projectId: 'proj-api', title: 'api', workspaceRoot: s.work, repositoryIdentity: { canonicalKey: 'github.com/acme/api' } }] }
				}
				if (name === 't3_thread_list') {
					return { threads: [{ threadId: 'th-child', projectId: 'proj-api', title: 'Child work', branch: 'feat/child', status: 'completed', updatedAt: '2026-12-02T10:00:00Z' }] }
				}
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url
		const replies = (extra: Record<string, unknown> = {}) => ({
			user: { out: 'person-0' },
			'cockpit-open': search([openNode(11, 'feat/child', 'feat/parent', s.childHead), openNode(12, 'feat/grandchild', 'feat/child', s.grandHead)]),
			'cockpit-merged': search([
				{
					repository: { nameWithOwner: 'acme/api', defaultBranchRef: { name: 'main' } },
					number: 10,
					title: 'Parent',
					url: 'https://github.com/acme/api/pull/10',
					body: '',
					state: 'MERGED',
					isDraft: false,
					createdAt: '2026-12-02T07:00:00Z',
					updatedAt: '2026-12-02T09:00:00Z',
					mergedAt: '2026-12-02T09:00:00Z',
					baseRefName: 'main',
					headRefName: 'feat/parent',
					headRefOid: s.parentHead,
					additions: 1,
					deletions: 1,
					changedFiles: 2
				}
			]),
			'cockpit-given': search([]),
			'cockpit-mentions': search([]),
			'cockpit-reviews-direct': search([]),
			'cockpit-rebase-check': {
				out: {
					data: {
						repository: {
							defaultBranchRef: { name: 'main' },
							pr: { state: 'OPEN', headRefOid: s.childHead, headRefName: 'feat/child', baseRefName: 'feat/parent', author: { login: 'person-0' } },
							parent: { state: 'MERGED', headRefOid: s.parentHead, headRefName: 'feat/parent' }
						}
					}
				}
			},
			'pr-retarget': { out: { number: 11, base: { ref: 'main' } } },
			...extra
		})
		return { h: h!, replies }
	}

	const scenario = () => {
		const dir = tempDir('factory-rebase-cockpit-')
		dirs.push(dir)
		return stackScenario(dir)
	}

	test('shows Rebase instead of Merge, refuses the merge, and rebases the stack and retargets the PR', async () => {
		const s = scenario()
		const { h, replies } = start(s)
		h.gh.replies(replies())
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const view = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const item = Object.values(view.buckets).flat().find((i) => i.prs.some((p) => p.number === 11))!
		expect(item.mergeReadyPr).toBeNull()
		expect(item.rebasePr).toEqual({ repo: 'acme/api', number: 11, headOid: s.childHead, onto: 'main', parentNumber: 10 })
		expect(item.reasons).toContain('needs-rebase')
		expect(item.nextStep).toBe('Rebase #11 onto main')
		expect(item.prs.find((p) => p.number === 11)!.mergeReadiness).toBe('needs-rebase')

		// Merging it anyway is refused before GitHub's stack merge replays #10's commits and reports a conflict.
		h.gh.replies(replies({
			'cockpit-merge-check': {
				out: { data: { repository: { pullRequest: {
					state: 'OPEN', isDraft: false, headRefOid: s.childHead, baseRefName: 'feat/parent', reviewDecision: 'APPROVED',
					mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', isInMergeQueue: false, autoMergeRequest: null, author: { login: 'person-0' }
				} } } }
			}
		}))
		const merge = await h.call('POST', '/api/cockpit/pr/merge', { repo: 'acme/api', number: 11, headOid: s.childHead, method: 'squash' })
		expect(merge.status).toBe(409)
		expect(String(merge.body.error)).toContain('Base PR #10 merged')
		expect(h.gh.calls().some((c) => c.args.some((a) => a.endsWith('/merge-async')))).toBe(false)

		const res = await h.call('POST', '/api/cockpit/pr/rebase', { repo: 'acme/api', number: 11, headOid: s.childHead, parentNumber: 10 })
		expect(res.status).toBe(200)
		expect(res.body).toEqual({ ok: true, number: 11, rebased: [11, 12], retargeted: true, warning: null, error: null, conflict: null })
		const retarget = h.gh.calls().find((c) => c.args.includes('repos/acme/api/pulls/11'))!
		expect(retarget.args).toEqual(expect.arrayContaining(['-X', 'PATCH', 'base=main']))
		git(s.work, 'fetch', '-q', 'origin')
		expect(git(s.work, 'log', '--format=%s', 'origin/main..origin/feat/grandchild').split('\n')).toEqual(['grandchild', 'child'])
		expect(h.calls().some((c) => c.args[0] === 'thread' && c.args[1] === 'send')).toBe(false)
	})

	test('a conflict pushes nothing and goes to the local T3 thread on the branch', async () => {
		const s = scenario()
		write(s.other, 'a.txt', 'a\nparent two\nmain edit\n')
		commit(s.other, 'main edit')
		git(s.other, 'push', '-q', 'origin', 'main')
		const { h, replies } = start(s)
		h.gh.replies(replies())
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const res = await h.call('POST', '/api/cockpit/pr/rebase', { repo: 'acme/api', number: 11, headOid: s.childHead, parentNumber: 10 })
		expect(res.status).toBe(200)
		expect(res.body.rebased).toEqual([])
		expect(res.body.conflict).toMatchObject({ number: 11, files: ['a.txt'], handedTo: 'thread' })
		expect(remoteHead(s.work, 'feat/child')).toBe(s.childHead)
		expect(h.gh.calls().some((c) => c.args.includes('repos/acme/api/pulls/11'))).toBe(false)
		const sent = h.calls().filter((c) => c.args[0] === 'thread' && c.args[1] === 'send' && c.args[2] === 'th-child')
		expect(sent).toHaveLength(1)
		expect(sent[0]!.stdin).toContain(`git checkout -B feat/child origin/feat/child && git rebase --onto origin/main $(git merge-base origin/feat/child ${s.parentHead}) feat/child`)
		expect(sent[0]!.stdin).toContain(`--force-with-lease=feat/child:${s.childHead} origin HEAD:feat/child`)
		expect(sent[0]!.stdin).toContain('`a.txt`')
		expect(sent[0]!.stdin).toContain('#12')
	})

	test('merging a parent with rebaseChildren rebases stacked children onto main and retargets them', async () => {
		const s = scenario()
		const { h, replies } = start(s)
		h.gh.replies(
			replies({
				'cockpit-open': search([
					openNode(10, 'feat/parent', 'main', s.parentHead),
					openNode(11, 'feat/child', 'feat/parent', s.childHead),
					openNode(12, 'feat/grandchild', 'feat/child', s.grandHead)
				]),
				'cockpit-merged': search([]),
				'cockpit-merge-check': {
					out: {
						data: {
							repository: {
								pullRequest: {
									state: 'OPEN',
									isDraft: false,
									headRefOid: s.parentHead,
									headRefName: 'feat/parent',
									baseRefName: 'main',
									reviewDecision: 'APPROVED',
									mergeStateStatus: 'CLEAN',
									mergeable: 'MERGEABLE',
									isInMergeQueue: false,
									autoMergeRequest: null,
									author: { login: 'person-0' }
								}
							}
						}
					}
				},
				'merge-async': { out: { status: 'merged', details: { message: 'Merged.', sha: s.squashHead } } },
				'cockpit-merge-result': {
					out: {
						data: {
							repository: {
								pullRequest: { state: 'MERGED', isInMergeQueue: false, mergedAt: '2026-12-02T11:00:00Z', mergeCommit: { oid: s.squashHead } }
							}
						}
					}
				}
			})
		)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const merged = await h.call('POST', '/api/cockpit/pr/merge', {
			repo: 'acme/api',
			number: 10,
			headOid: s.parentHead,
			method: 'squash',
			rebaseChildren: true
		})
		expect(merged.status).toBe(200)
		expect(merged.body).toEqual({
			ok: true,
			merged: true,
			queued: false,
			pending: false,
			childRebases: [{ number: 11, rebased: [11, 12], retargeted: true, warning: null, error: null, conflict: null }]
		})
		git(s.work, 'fetch', '-q', 'origin')
		expect(git(s.work, 'log', '--format=%s', 'origin/main..origin/feat/grandchild').split('\n')).toEqual(['grandchild', 'child'])
	})

	test('auto-retargeted child with conflict shows Rebase and clears hasConflict in cache after rebase', async () => {
		const s = scenario()
		const { h, replies } = start(s)
		// First sync sees #11 still targeting feat/parent, so Cockpit remembers its previous base when GitHub retargets it.
		h.gh.replies(replies())
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const conflictingChild = {
			...openNode(11, 'feat/child', 'main', s.childHead),
			createdAt: '2026-12-02T08:00:00Z',
			mergeStateStatus: 'DIRTY',
			mergeable: 'CONFLICTING'
		}
		h.gh.replies(
			replies({
				'cockpit-open': search([conflictingChild]),
				'cockpit-rebase-check': {
					out: {
						data: {
							repository: {
								defaultBranchRef: { name: 'main' },
								pr: { state: 'OPEN', headRefOid: s.childHead, headRefName: 'feat/child', baseRefName: 'main', author: { login: 'person-0' } },
								parent: { state: 'MERGED', headRefOid: s.parentHead, headRefName: 'feat/parent', baseRefName: 'main', mergeCommit: { oid: s.squashHead } }
							}
						}
					}
				}
			})
		)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		const before = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const itemBefore = Object.values(before.buckets).flat().find((i) => i.prs.some((p) => p.number === 11))!
		expect(itemBefore.rebasePr).toEqual({ repo: 'acme/api', number: 11, headOid: s.childHead, onto: 'main', parentNumber: 10 })

		const rebased = await h.call('POST', '/api/cockpit/pr/rebase', { repo: 'acme/api', number: 11, headOid: s.childHead, parentNumber: 10 })
		expect(rebased.status).toBe(200)
		expect(rebased.body).toMatchObject({ ok: true, rebased: [11], retargeted: false, conflict: null })

		// Cache clears hasConflict immediately so the row no longer offers Rebase before the next GitHub sync.
		const after = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const itemAfter = Object.values(after.buckets).flat().find((i) => i.prs.some((p) => p.number === 11))!
		expect(itemAfter.rebasePr).toBeNull()
		expect(itemAfter.prs.find((p) => p.number === 11)!.hasConflict).toBe(false)
	})

	test('ignores long-lived base branches, reused branch names with an open parent, and moved base tips', async () => {
		const now = Date.now()
		const makePr = (overrides: Partial<CockpitPr>): CockpitPr => ({
			repo: 'acme/api',
			defaultBranch: 'main',
			number: 1,
			url: 'https://github.com/acme/api/pull/1',
			title: 'PR',
			bodyExcerpt: '',
			state: 'open',
			isDraft: false,
			baseRef: 'main',
			headRef: 'feat/x',
			headOid: '1'.repeat(40),
			createdAt: now - 3600_000,
			updatedAt: now - 1200_000,
			mergedAt: null,
			reviewDecision: 'APPROVED',
			mergeStateStatus: 'CLEAN',
			isInMergeQueue: false,
			viewerCanUpdateBranch: false,
			autoMergeEnabled: false,
			deleteBranchOnMerge: false,
			allowedMergeMethods: ['squash'],
			defaultMergeMethod: 'squash',
			mergeReadiness: 'blocked',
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
			linearIds: [],
			mentionedLinearIds: [],
			...overrides
		})

		const mergedDevelop = makePr({ number: 50, url: 'https://github.com/acme/api/pull/50', state: 'merged', baseRef: 'main', headRef: 'develop', headOid: '5'.repeat(40), mergedAt: now - 7200_000 })
		const openDevelopRelease = makePr({ number: 51, url: 'https://github.com/acme/api/pull/51', baseRef: 'main', headRef: 'develop', headOid: '6'.repeat(40) })
		const featureOnDevelop = makePr({ number: 61, url: 'https://github.com/acme/api/pull/61', baseRef: 'develop', headRef: 'feat/on-dev', headOid: '7'.repeat(40) })

		const mergedReused = makePr({ number: 70, url: 'https://github.com/acme/api/pull/70', state: 'merged', baseRef: 'main', headRef: 'feat/p', headOid: 'a'.repeat(40), mergedAt: now - 7200_000 })
		const openReused = makePr({ number: 71, url: 'https://github.com/acme/api/pull/71', baseRef: 'main', headRef: 'feat/p', headOid: 'b'.repeat(40) })
		const childOnReused = makePr({ number: 72, url: 'https://github.com/acme/api/pull/72', baseRef: 'feat/p', headRef: 'feat/c', headOid: 'c'.repeat(40) })

		const mergedOld = makePr({ number: 80, url: 'https://github.com/acme/api/pull/80', state: 'merged', baseRef: 'main', headRef: 'feat/moved', headOid: 'd'.repeat(40), mergedAt: now - 7200_000 })
		const childOnMovedTip = makePr({ number: 81, url: 'https://github.com/acme/api/pull/81', baseRef: 'feat/moved', baseOid: 'e'.repeat(40), headRef: 'feat/after-move', headOid: 'f'.repeat(40) })

		const staleAt = now - 10 * 86400_000
		const staleParent = makePr({ number: 90, url: 'https://github.com/acme/api/pull/90', state: 'merged', baseRef: 'main', headRef: 'feat/stale', headOid: '9'.repeat(40), createdAt: staleAt, mergedAt: staleAt, updatedAt: staleAt, approvedBy: [{ login: 'reviewer-a', at: staleAt }] })
		const needsRebasePr = makePr({ number: 91, url: 'https://github.com/acme/api/pull/91', baseRef: 'feat/stale', baseOid: '9'.repeat(40), headRef: 'feat/stale-child', headOid: '8'.repeat(40), createdAt: staleAt, updatedAt: staleAt, approvedBy: [{ login: 'reviewer-a', at: staleAt }] })

		const joined = joinCockpit({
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
				openPrs: [openDevelopRelease, featureOnDevelop, openReused, childOnReused, childOnMovedTip, needsRebasePr],
				mergedPrs: [mergedDevelop, mergedReused, mergedOld, staleParent],
				mentions: [],
				reviewsGiven: [],
				reviewHits: []
			},
			linear: null,
			t3: null,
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

		const all = Object.values(joined.buckets).flat()
		const devFeature = all.find((i) => i.prs.some((p) => p.number === 61))!
		expect(devFeature.mergeReadyPr?.number).toBe(61)
		expect(devFeature.rebasePr).toBeNull()
		expect(devFeature.prs.find((p) => p.number === 61)!.baseMerged).toBe(false)

		const devRelease = all.find((i) => i.prs.some((p) => p.number === 51))!
		expect(devRelease.mergeReadyPr?.hasStackChildren).toBe(false)

		const reusedChildItem = all.find((i) => i.prs.some((p) => p.number === 72))!
		const reusedChildPill = reusedChildItem.prs.find((p) => p.number === 72)!
		expect(reusedChildPill.mergeReadiness).toBe('waiting-on-base')
		expect(reusedChildPill.baseMerged).toBe(false)
		expect(reusedChildItem.rebasePr).toBeNull()

		const movedTipItem = all.find((i) => i.prs.some((p) => p.number === 81))!
		expect(movedTipItem.mergeReadyPr?.number).toBe(81)
		expect(movedTipItem.rebasePr).toBeNull()

		// Standup places a quiet item that needs a rebase under upNextWork rather than carriedOver.
		const standup = buildStandup({ notes: [], cockpit: joined, github: null, linear: null, t3: null, windowHours: 24, now })
		expect(standup.sections.upNextWork.some((s) => s.key === all.find((i) => i.prs.some((p) => p.number === 91))!.key)).toBe(true)

		// Live prRebase also refuses when baseRefOid moved past parent's headRefOid.
		const s = scenario()
		const { h, replies } = start(s)
		h.gh.replies(
			replies({
				'cockpit-rebase-check': {
					out: {
						data: {
							repository: {
								defaultBranchRef: { name: 'main' },
								pr: { state: 'OPEN', headRefOid: s.childHead, headRefName: 'feat/child', baseRefName: 'feat/parent', baseRefOid: 'e'.repeat(40), author: { login: 'person-0' } },
								parent: { state: 'MERGED', headRefOid: s.parentHead, headRefName: 'feat/parent', baseRefName: 'main' }
							}
						}
					}
				}
			})
		)
		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const refused = await h.call('POST', '/api/cockpit/pr/rebase', { repo: 'acme/api', number: 11, headOid: s.childHead, parentNumber: 10 })
		expect(refused.status).toBe(409)
		expect(String(refused.body.error)).toContain('moved past merged PR #10')
	})
})
