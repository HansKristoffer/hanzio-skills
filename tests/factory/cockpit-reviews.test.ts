import { describe, expect, test } from 'bun:test'
import { buildReviewQueue, notesByAliasOf, prAliasOf, type CockpitFactoryIssue, type StoredSnoozeRecord } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'
import type { CockpitReviewSearchHit, GitHubCockpitSnapshot } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import type { Workspace } from '../../.claude/skills/factory/app/workspaces.ts'
import { loadPage } from './fixtures/page.ts'

const NOW = Date.parse('2026-12-02T12:00:00Z')


function makeHit(over: Partial<CockpitReviewSearchHit> = {}): CockpitReviewSearchHit {
	const repo = over.repo ?? 'acme/app'
	const number = over.number ?? 301
	return {
		repo,
		number,
		url: `https://github.com/${repo}/pull/${number}`,
		title: `PR ${number}`,
		author: 'person-1',
		baseRef: 'main',
		headRef: `feat/pr-${number}`,
		headOid: 'c'.repeat(40),
		createdAt: NOW - 3600_000,
		updatedAt: NOW - 1800_000,
		additions: 40,
		deletions: 10,
		changedFiles: 3,
		checksState: 'passing',
		humanApprovals: [],
		humanReviewCount: 0,
		via: 'team:core',
		asCodeOwner: false,
		...over
	}
}

describe('cockpit reviews: buildReviewQueue grouping, classification, truncation, and UI filters', () => {
	test('optional layers stay in Pick up beside a direct request on the same stack without Linear configuration', () => {
		const queue = buildReviewQueue({
			reviewHits: [
				makeHit({ number: 1, headRef: 'base', via: 'direct' }),
				makeHit({ number: 2, baseRef: 'base', headRef: 'middle', delegatedTo: ['ana'] }),
				makeHit({ number: 3, baseRef: 'middle', delegatedTo: ['bo'] })
			],
			scopeReposSet: null, workspaceLinearTeams: [], teamKeys: [], factoryIssues: [], reviewSkips: new Set(),
			snoozesByAlias: new Map(), notesByAlias: new Map(), linearUrlById: new Map(), linearOrgSlug: null, now: NOW
		})
		expect(queue.map((r) => [r.origin, r.nowBucket, r.prs.map((p) => p.number)])).toEqual([
			['direct', 'react', [1]], ['own-team', null, [2, 3]]
		])
		const { picks, react } = loadPage().window.nowReviews(queue, '', null)
		expect(react).toEqual([queue[0]])
		expect(picks).toEqual([queue[1]])
		expect(picks[0].delegatedTo).toEqual(['ana', 'bo'])
	})

	test('groups stacked review requests bottom-up per repo, classifies all 4 origins, attaches Factory states, and applies skips/snoozes', () => {
		const hits: CockpitReviewSearchHit[] = [
			// 2-PR stack in acme/app (child #302 older timestamp than base #301 -> still ordered bottom-up [#301, #302])
			makeHit({ repo: 'acme/app', number: 301, title: 'TEAM-10 base auth', baseRef: 'main', headRef: 'feat/auth-1', createdAt: NOW - 1000_000 }),
			makeHit({ repo: 'acme/app', number: 302, title: 'TEAM-10 child auth', baseRef: 'feat/auth-1', headRef: 'feat/auth-2', createdAt: NOW - 2000_000, additions: 90, deletions: 20 }),
			// Same PR number #301 in acme/api (must NOT collide with acme/app#301!)
			makeHit({ repo: 'acme/api', number: 301, title: 'Direct API fix', via: 'direct', additions: 15, deletions: 5 }),
			// Cross-team via other Linear team key (PROJ-5)
			makeHit({ repo: 'acme/app', number: 303, title: 'PROJ-5 shared billing schema', additions: 30, deletions: 10 }),
			// Cross-team via asCodeOwner: true even with no Linear key
			makeHit({ repo: 'acme/app', number: 304, title: 'Touch core router', asCodeOwner: true, additions: 25, deletions: 5, humanApprovals: ['person-2'] }),
			// Untagged dependency bump
			makeHit({ repo: 'acme/app', number: 305, title: 'chore(deps): bump typescript', additions: 4, deletions: 4, checksState: 'failing' }),
			// Skipped & snoozed items
			makeHit({ repo: 'acme/app', number: 306, title: 'TEAM-11 skipped PR' }),
			makeHit({ repo: 'acme/app', number: 307, title: 'TEAM-12 snoozed PR' })
		]

		const factoryIssues: CockpitFactoryIssue[] = [
			{
				id: 'iss_rev_1',
				repo: 'acme/api',
				title: 'Direct API fix',
				pipeline: 'review',
				stage: 'review',
				prUrl: 'https://github.com/acme/api/pull/301',
				prStackUrls: ['https://github.com/acme/api/pull/301'],
				needsYou: true,
				running: false,
				actionLabel: 'Submit review',
				openDecisionIds: [],
				pendingReviewRoundIds: ['rnd_1'],
				hasMergeDecision: false,
				mergeGateHeld: false,
				updatedAt: NOW - 500_000
			},
			{
				id: 'iss_rev_2',
				repo: 'acme/app',
				title: 'TEAM-10 base auth',
				pipeline: 'review',
				stage: 'review',
				prUrl: 'https://github.com/acme/app/pull/301',
				prStackUrls: ['https://github.com/acme/app/pull/301', 'https://github.com/acme/app/pull/302'],
				needsYou: false,
				running: true,
				actionLabel: 'Running',
				openDecisionIds: [],
				pendingReviewRoundIds: [],
				hasMergeDecision: false,
				mergeGateHeld: false,
				updatedAt: NOW - 400_000
			}
		]

		const snoozesByAlias = new Map<string, StoredSnoozeRecord>([
			[
				prAliasOf('acme/app', 307),
				{
					aliasKey: prAliasOf('acme/app', 307),
					groupId: 'snz_rev1',
					originalBucket: 'react',
					snoozedAt: NOW - 1000,
					untilAt: NOW + 7200_000,
					wakeOnActivity: true,
					wakeSnapshot: {},
					presetLabel: '2 hours',
					note: null,
					wokeAt: null,
					wokeReason: null,
					dismissedWokeAt: null
				}
			]
		])

		const queue = buildReviewQueue({
			reviewHits: hits,
			scopeReposSet: null,
			workspaceLinearTeams: ['TEAM'],
			teamKeys: ['TEAM', 'PROJ'],
			factoryIssues,
			reviewSkips: new Set(['acme/app#306']),
			snoozesByAlias,
			notesByAlias: new Map(),
			linearUrlById: new Map(),
			linearOrgSlug: null,
			now: NOW
		})

		// Verify bottom-up stack grouping and no cross-repo collision.
		const appStack = queue.find((r) => r.repo === 'acme/app' && r.prs[0]!.number === 301)!
		expect(appStack.prs.map((p) => p.number)).toEqual([301, 302])
		expect(appStack.origin).toBe('own-team')
		expect(appStack.factoryIssueId).toBe('iss_rev_2')
		expect(appStack.factoryReviewState).toBe('running')
		expect(appStack.additions).toBe(130)
		expect(appStack.prs.map((p) => p.size)).toEqual([
			{ additions: 40, deletions: 10, changedFiles: 3 },
			{ additions: 90, deletions: 20, changedFiles: 3 }
		])

		const apiDirect = queue.find((r) => r.repo === 'acme/api' && r.prs[0]!.number === 301)!
		expect(apiDirect.origin).toBe('direct')
		expect(apiDirect.factoryReviewState).toBe('pending')

		expect(queue.find((r) => r.prs[0]!.number === 303)?.origin).toBe('cross-team')
		const codeownerRow = queue.find((r) => r.prs[0]!.number === 304)!
		expect(codeownerRow.origin).toBe('cross-team')
		expect(codeownerRow.asCodeOwner).toBe(true)

		expect(queue.find((r) => r.prs[0]!.number === 305)?.origin).toBe('untagged')
		expect(queue.find((r) => r.prs[0]!.number === 306)?.skipped).toBe(true)
		expect(queue.find((r) => r.prs[0]!.number === 307)?.snooze?.groupId).toBe('snz_rev1')

		// Check joinWorkItems flags reviewsTruncated & scopes unconfiguredReviewRepos.
		const ws: Workspace = {
			id: 'ws_core',
			name: 'Core',
			repos: ['acme/app'],
			linearTeams: ['TEAM'],
			requireLinearOnPr: false,
			requireReviewToMerge: true,
			standupTime: '09:40',
			standupTimezone: 'Europe/Copenhagen'
		}
		const github: GitHubCockpitSnapshot = {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			reviewsTruncated: true,
			openPrs: [],
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: hits
		}
		const res = joinCockpit({
			scope: { kind: 'workspace', id: ws.id },
			workspaces: [ws],
			github,
			linear: null,
			t3: null,
			factoryIssues,
			reviewSkips: new Set(['acme/app#306']),
			unconfiguredReviewRepos: ['acme/app', 'acme/other'],
			ackedIds: new Set(),
			snoozes: [...snoozesByAlias.values()],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		})
		expect(res.sources.github.reviewsTruncated).toBe(true)
		expect(res.unconfiguredReviewRepos).toEqual(['acme/app'])
		expect(res.counts.teamReviews).toBe(4) // 301-302 stack (1), 303 (1), 304 (1), 305 (1); 306 skipped, 307 snoozed

		// Verify page.html filterReviewQueueItems helper in a vm sandbox.
		const ctx = loadPage().window
		const filterFn = ctx.filterReviewQueueItems as (q: typeof queue, f: Record<string, unknown>) => typeof queue

		expect(filterFn(queue, { origin: '', quick: false, ciGreen: false, zeroAppr: false, stacks: false, hidden: false, query: '' }).length).toBe(5)
		expect(filterFn(queue, { origin: '', quick: true, ciGreen: true, zeroAppr: true, stacks: false, hidden: false, query: '' }).map((r) => r.prs[0]!.number)).toEqual([301, 303])
		expect(filterFn(queue, { origin: '', quick: false, ciGreen: false, zeroAppr: false, stacks: true, hidden: false, query: '' }).map((r) => r.prs[0]!.number)).toEqual([301])
		expect(filterFn(queue, { origin: '', quick: false, ciGreen: false, zeroAppr: false, stacks: false, hidden: true, query: '' }).map((r) => r.prs[0]!.number).sort()).toEqual([306, 307])
		expect(filterFn(queue, { origin: 'cross-team', quick: false, ciGreen: false, zeroAppr: false, stacks: false, hidden: false, query: 'router' }).map((r) => r.prs[0]!.number)).toEqual([304])
	})

	test('a review row carries the note saved under any PR of its stack', () => {
		const queue = buildReviewQueue({
			reviewHits: [
				makeHit({ number: 401, headRef: 'feat/a' }),
				makeHit({ number: 402, baseRef: 'feat/a', headRef: 'feat/b' }),
				makeHit({ number: 403 })
			],
			scopeReposSet: null,
			workspaceLinearTeams: [],
			teamKeys: [],
			factoryIssues: [],
			reviewSkips: new Set(),
			snoozesByAlias: new Map(),
			notesByAlias: notesByAliasOf([
				{ aliasKey: prAliasOf('acme/app', 402), groupId: 'note_1', body: 'Ask about the migration', updatedAt: NOW, updatedBy: 'you' }
			]),
			linearUrlById: new Map(),
			linearOrgSlug: null,
			now: NOW
		})
		expect(queue.find((r) => r.prs[0]!.number === 401)?.note).toEqual({ body: 'Ask about the migration', updatedAt: NOW, updatedBy: 'you' })
		expect(queue.find((r) => r.prs[0]!.number === 403)?.note).toBeNull()
	})

	test('a direct review the Factory is still running counts under Running, not React now', () => {
		const reviewIssue = (id: string, number: number, over: Partial<CockpitFactoryIssue>): CockpitFactoryIssue => ({
			id,
			repo: 'acme/app',
			title: `PR ${number}`,
			pipeline: 'review',
			stage: 'review',
			prUrl: `https://github.com/acme/app/pull/${number}`,
			prStackUrls: [],
			needsYou: false,
			running: false,
			actionLabel: null,
			openDecisionIds: [],
			pendingReviewRoundIds: [],
			hasMergeDecision: false,
			mergeGateHeld: false,
			updatedAt: NOW,
			...over
		})
		const res = joinCockpit({
			scope: { kind: 'all' },
			workspaces: [],
			github: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				login: 'person-0',
				rateRemaining: 4500,
				reviewsTruncated: false,
				openPrs: [],
				mergedPrs: [],
				mentions: [],
				reviewsGiven: [],
				reviewHits: [makeHit({ number: 401, via: 'direct' }), makeHit({ number: 402, via: 'direct' }), makeHit({ number: 403, via: 'direct' }), makeHit({ number: 404, via: 'direct' })]
			},
			linear: null,
			t3: null,
			factoryIssues: [
				reviewIssue('iss_run', 401, { running: true }),
				reviewIssue('iss_pending', 402, { pendingReviewRoundIds: ['rnd_1'], needsYou: true }),
				reviewIssue('iss_submitted', 404, {})
			],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		})
		expect(res.reviewQueue.map((r) => [r.prs[0]!.number, r.factoryReviewState])).toEqual([
			[401, 'running'],
			[402, 'pending'],
			[403, null],
			[404, 'waiting']
		])
		expect(res.reviewQueue.map((r) => r.nowBucket)).toEqual(['motion', 'react', 'react', null])
		expect(res.counts.directReviews).toBe(4)
		expect(res.counts.react).toBe(2)
		expect(res.counts.motion).toBe(1)
	})

	test('a team review waiting on submit counts under React now beside the direct reviews', () => {
		const res = joinCockpit({
			scope: { kind: 'all' },
			workspaces: [],
			github: {
				ok: true,
				fetchedAt: NOW,
				error: null,
				login: 'person-0',
				rateRemaining: 4500,
				reviewsTruncated: false,
				openPrs: [],
				mergedPrs: [],
				mentions: [],
				reviewsGiven: [],
				reviewHits: [makeHit({ number: 411, via: 'team:core' }), makeHit({ number: 412, via: 'team:core' }), makeHit({ number: 413, via: 'team:core' })]
			},
			linear: null,
			t3: null,
			factoryIssues: [
				{
					id: 'iss_pending_team',
					repo: 'acme/app',
					title: 'PR 411',
					pipeline: 'review',
					stage: 'review',
					prUrl: 'https://github.com/acme/app/pull/411',
					prStackUrls: [],
					needsYou: true,
					running: false,
					actionLabel: null,
					openDecisionIds: [],
					pendingReviewRoundIds: ['rnd_1'],
					hasMergeDecision: false,
					mergeGateHeld: false,
					updatedAt: NOW
				},
				{
					id: 'iss_running_team',
					repo: 'acme/app',
					title: 'PR 412',
					pipeline: 'review',
					stage: 'review',
					prUrl: 'https://github.com/acme/app/pull/412',
					prStackUrls: [],
					needsYou: false,
					running: true,
					actionLabel: null,
					openDecisionIds: [],
					pendingReviewRoundIds: [],
					hasMergeDecision: false,
					mergeGateHeld: false,
					updatedAt: NOW
				}
			],
			reviewSkips: new Set(),
			unconfiguredReviewRepos: [],
			ackedIds: new Set(),
			snoozes: [],
			agentgate: null,
			digestEnabled: false,
			cold: false,
			refreshing: false,
			now: NOW
		})
		expect(res.reviewQueue.every((r) => r.origin !== 'direct')).toBe(true)
		expect(res.counts.directReviews).toBe(0)
		expect(res.counts.react).toBe(1)
		expect(res.counts.motion).toBe(0)
	})

	test('adjacent PRs with independent Factory drafts stay separate while a stack missing a request stays together', () => {
		const bottom = makeHit({ number: 31, headRef: 'base' })
		const top = makeHit({ number: 32, baseRef: 'base' })
		const issue = (id: string, pr: typeof top, stack: string[] = []): CockpitFactoryIssue => ({
			id, title: pr.title, repo: pr.repo, pipeline: 'review', stage: 'review', prUrl: pr.url, prStackUrls: stack,
			running: false, needsYou: true, actionLabel: 'Submit review', openDecisionIds: [], pendingReviewRoundIds: [id],
			hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW
		})
		const read = (factoryIssues: CockpitFactoryIssue[], reviewHits = [top, bottom]) => buildReviewQueue({
			reviewHits, scopeReposSet: null, workspaceLinearTeams: [], teamKeys: [], factoryIssues, reviewSkips: new Set(),
			snoozesByAlias: new Map(), notesByAlias: new Map(), linearUrlById: new Map(), linearOrgSlug: null, now: NOW
		})
		const separate = read([issue('one', bottom), issue('two', top)])
		expect(separate.map((r) => r.factoryIssueId).sort()).toEqual(['one', 'two'])
		const stack = issue('one', bottom, [bottom.url, makeHit({ number: 33 }).url, top.url])
		const together = read([stack], [{ ...top, baseRef: 'missing' }, bottom])
		expect(together.map((r) => r.prs.map((p) => p.number))).toEqual([[31, 32]])
	})

	test('a Factory review without a current request is counted and searchable by any PR in its stack', () => {
		const page = loadPage().window
		const item = { title: 'Order totals', factoryPipeline: 'review', prs: [], aliases: ['factory:issue', 'pr:acme/app#40', 'pr:acme/app#41'], reasons: [] }
		const data = { buckets: { react: [item] }, counts: { teamReviews: 3, factoryOnlyReviews: 1 } }
		const model = page.cockpitKanbanModel(data, { quick: 'reviews', query: '#41' })
		expect(model.totalVisible).toBe(1)
		expect(model.columns.find((c: { id: string }) => c.id === 'pickup').reviewAllCount).toBe(4)
		expect(page.matchesCockpitSearch(item, '#42')).toBe(false)
	})

	test('a review question and a native request both open the owning chat even when another thread is working on the PR', () => {
		const hit = makeHit()
		const link = 'https://app.t3.codes/threads/local/owner'
		const owner = {
			environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'owner', projectId: 'app',
			title: 'Review', repo: hit.repo, branch: null, link, status: 'idle', running: false, settled: false,
			snoozed: false, pinned: false, pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
			latestRunRequestedAt: null, lastAssistantExcerpt: null, pullRequests: [], createdAt: NOW, updatedAt: NOW
		}
		const other = { ...owner, threadId: 'other', title: 'Release', status: 'running', running: true,
			link: 'https://app.t3.codes/threads/local/other', branch: hit.headRef }
		const collision = { ...owner, environmentId: 'remote', isLocal: false, pendingRequestCount: 2,
			link: 'https://app.t3.codes/threads/remote/owner' }
		const question = { id: 'd1', kind: 'question', question: 'Include a regression test?', recommendation: 'Include it', options: ['Skip'], provisional: false }
		const issue: CockpitFactoryIssue = {
			id: owner.threadId, title: hit.title, repo: hit.repo, pipeline: 'review', stage: 'review', prUrl: hit.url, prStackUrls: [],
			running: false, needsYou: true, actionLabel: null, openDecisionIds: [question.id], openDecisions: [question],
			pendingReviewRoundIds: [], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW, threadLink: link
		}
		const read = (over: Partial<CockpitFactoryIssue>, pending = 0, listed = true) => joinCockpit({
			scope: { kind: 'all' }, workspaces: [], github: {
				ok: true, fetchedAt: NOW, error: null, login: 'viewer', rateRemaining: 4000, reviewsTruncated: false,
				openPrs: [], mergedPrs: [], mentions: [], reviewsGiven: [], reviewHits: [hit]
			},
			linear: null, t3: { ok: true, fetchedAt: NOW, error: null, environments: [],
				threads: [...(listed ? [{ ...owner, pendingRequestCount: pending }] : []), other, collision] },
			factoryIssues: [{ ...issue, ...over }], reviewSkips: new Set(), unconfiguredReviewRepos: [],
			ackedIds: new Set(), snoozes: [], agentgate: null, digestEnabled: false, cold: false, refreshing: false, now: NOW
		})
		const noDecision = { openDecisionIds: [], openDecisions: [], needsYou: false }
		const explicit = read({}).reviewQueue[0]!
		expect(explicit).toMatchObject({ nowBucket: 'react', factoryReviewState: 'attention', factoryReviewAlert: '1 question waiting', threadLink: link })
		expect(explicit.prs[0]!.threadLink).toBe(other.link)
		const native = read({ ...noDecision, threadLink: null }, 1)
		expect(native.buckets.react.filter((w) => w.factoryIssueId === owner.threadId)).toHaveLength(0)
		const request = native.reviewQueue[0]!
		expect(request).toMatchObject({ nowBucket: 'react', threadPendingInput: true, threadLink: link })
		for (const [rev, label] of [[explicit, 'Answer in T3'], [request, 'Open request']] as const) {
			const { document, window: ui } = loadPage()
			const listRow = ui.renderReviewRow(rev)
			listRow.querySelector('button.ck-title')!.click()
			for (const row of [listRow, ui.renderKanbanReviewCard(rev), document.querySelector('dialog')!]) {
				const action = row.querySelector('[data-primary-act]')!
				expect(action.getAttribute('href')).toBe(link)
				expect(action.textContent).toContain(label)
				expect(row.textContent).not.toContain(question.recommendation)
			}
		}
		const ui = loadPage().window
		for (const rev of [read({ threadLink: null }, 0, false).reviewQueue[0]!, read({ threadGone: true }).reviewQueue[0]!]) {
			expect(ui.primaryThreadUrlOf(rev)).toBe('')
			expect(ui.reviewPrimary(rev).getAttribute('href')).toBe('#/issue/owner')
			expect(ui.renderReviewThreadChip(rev)).toBeNull()
		}
		expect(read(noDecision).reviewQueue[0]!.nowBucket).toBeNull()
		const inChat = read({ ...noDecision, reviewInChat: true, needsYou: true, actionLabel: 'Review is in the thread' }).reviewQueue[0]!
		expect(ui.needsReply(inChat)).toBe(true)
		expect(ui.reviewPrimary(inChat).textContent).toContain('Open in T3')
		expect(ui.reviewPrimary(inChat).getAttribute('href')).toBe(link)
		const draft = read({ ...noDecision, pendingReviewRoundIds: ['draft'] }, 1).reviewQueue[0]!
		expect(ui.reviewPrimary(draft).textContent).toBe('Submit review')
		const reviewQueue = [explicit, request, draft, { ...explicit, snooze: {} }, { ...explicit, factoryReviewAlert: 'New commits since review' }]
		expect(ui.nowReviews(reviewQueue, '', 'input').react).toEqual([explicit, request])
		const filtered = ui.cockpitKanbanModel({ reviewQueue }, { quick: 'input' })
		expect(filtered.counts.input).toBe(2)
		expect(filtered.totalVisible).toBe(2)
	})

	test('only a newer GitHub read can stale a draft, and a stale draft sends the viewer to Factory', () => {
		const hit = makeHit()
		const read = (reviewsFetchedAt: number) => buildReviewQueue({
			reviewHits: [hit], reviewsFetchedAt, scopeReposSet: null, workspaceLinearTeams: [], teamKeys: [],
			factoryIssues: [{
				id: 'rev', title: hit.title, repo: hit.repo, pipeline: 'review', stage: 'review', prUrl: hit.url, prStackUrls: [],
				running: false, needsYou: true, actionLabel: 'Submit review', openDecisionIds: [], pendingReviewRoundIds: ['round'],
				pendingHeads: [{ url: hit.url, head: 'a'.repeat(40), createdAt: NOW }], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW
			}],
			reviewSkips: new Set(), snoozesByAlias: new Map(), notesByAlias: new Map(), linearUrlById: new Map(), linearOrgSlug: null, now: NOW
		})[0]!
		expect(read(NOW - 1).factoryReviewState).toBe('pending')
		const stale = read(NOW + 1)
		expect(stale).toMatchObject({ nowBucket: 'react', factoryReviewState: 'attention', factoryReviewAlert: 'New commits since review' })
		const page = loadPage().window
		for (const row of [page.renderReviewRow(stale), page.renderKanbanReviewCard(stale), page.renderStandupDirectReviewRow(stale)]) {
			expect(row.textContent).toContain('New commits since review')
			expect(row.textContent).not.toContain('Submit')
			expect(row.querySelector('a[href="#/issue/rev"]')).toBeTruthy()
		}
		expect(page.renderReviewRow(stale).querySelector('button[data-primary-act="1"]').textContent).toBe('Redo review')
		expect(page.renderKanbanReviewCard(stale).querySelector('button[data-primary-act="1"]').textContent).toBe('Redo')
	})

	test('clicking Redo review in Cockpit posts stale redo and optimistically flips the row to running', async () => {
		const hit = makeHit()
		const stale = buildReviewQueue({
			reviewHits: [hit], reviewsFetchedAt: NOW + 1, scopeReposSet: null, workspaceLinearTeams: [], teamKeys: [],
			factoryIssues: [{
				id: 'rev', title: hit.title, repo: hit.repo, pipeline: 'review', stage: 'review', prUrl: hit.url, prStackUrls: [],
				running: false, needsYou: true, actionLabel: 'Submit review', openDecisionIds: [], pendingReviewRoundIds: ['round'],
				pendingHeads: [{ url: hit.url, head: 'a'.repeat(40), createdAt: NOW }], hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW
			}],
			reviewSkips: new Set(), snoozesByAlias: new Map(), notesByAlias: new Map(), linearUrlById: new Map(), linearOrgSlug: null, now: NOW
		})[0]!
		const page = loadPage()
		const calls: { method: string; path: string; body: unknown }[] = []
		page.window.api = async (method: string, path: string, body?: unknown) => {
			calls.push({ method, path, body })
			return { redone: [{ pr: hit.url, round: 1, next: 2 }] }
		}
		page.window.loadCockpit = async () => {}
		page.window.drawCockpit = () => {}
		page.window.drawSidebar = () => {}
		const cockpitState = page.run('cockpitState')
		cockpitState.data = { reviewQueue: [stale], buckets: { react: [], motion: [] }, counts: {} }
		const row = page.window.renderReviewRow(stale)
		const btn = row.querySelector('button[data-primary-act="1"]')
		btn.click()
		await new Promise((r) => setTimeout(r, 0))
		expect(calls).toEqual([{ method: 'POST', path: '/api/issues/rev/review/redo', body: { stale: true } }])
		expect(cockpitState.data.reviewQueue[0]).toMatchObject({ factoryReviewState: 'running', factoryReviewAlert: undefined })
	})

	test('a PR with one approval stays in review while GitHub still requires more reviews', () => {
		const queue = buildReviewQueue({
			reviewHits: [
				makeHit({ number: 501, humanApprovals: ['person-2'], reviewDecision: 'REVIEW_REQUIRED' }),
				makeHit({ number: 502, humanApprovals: ['person-2'], reviewDecision: 'APPROVED' }),
				makeHit({ number: 503, humanApprovals: ['person-2'], reviewDecision: '' }),
				makeHit({ number: 504, humanApprovals: ['person-2'] })
			],
			scopeReposSet: null,
			workspaceLinearTeams: [],
			teamKeys: [],
			factoryIssues: [],
			reviewSkips: new Set(),
			snoozesByAlias: new Map(),
			notesByAlias: new Map(),
			linearUrlById: new Map(),
			linearOrgSlug: null,
			now: NOW
		})
		const stateOf = (n: number) => queue.find((r) => r.prs[0]!.number === n)!.prs[0]!.state
		expect(stateOf(501)).toBe('review')
		expect(stateOf(502)).toBe('approved')
		expect(stateOf(503)).toBe('approved')
		expect(stateOf(504)).toBe('approved')
	})

	test('buildReviewQueue attaches Factory review T3 threadLink, running status, and pendingReviewSummary', () => {
		const hit = makeHit({ number: 601, title: 'Fix billing cache' })
		const queue = buildReviewQueue({
			reviewHits: [hit],
			scopeReposSet: null,
			workspaceLinearTeams: [],
			teamKeys: [],
			factoryIssues: [{
				id: 'rev-601', title: hit.title, repo: hit.repo, pipeline: 'review', stage: 'review',
				prUrl: hit.url, prStackUrls: [], threadLink: 'https://app.t3.codes/threads/local/rev-601',
				running: false, needsYou: true, actionLabel: 'Submit review',
				openDecisionIds: [], pendingReviewRoundIds: ['r1'],
				pendingReviewSummary: { count: 1, blocking: 1, comments: 3, recommend: 'request_changes' },
				hasMergeDecision: false, mergeGateHeld: false, updatedAt: NOW
			}],
			threads: [{
				environmentId: 'local', environmentLabel: 'Local', isLocal: true, threadId: 'rev-601',
				title: 'Review #601', repo: hit.repo, branch: null, link: 'https://app.t3.codes/threads/local/rev-601',
				status: 'running', running: true, settled: false, snoozed: false,
				pendingRequestCount: 0, pendingBackgroundTasks: 0, blockedOnThreadWait: false,
				pullRequests: [{ repository: hit.repo, number: 601, url: hit.url, state: 'open', watching: false }],
				updatedAt: NOW
			}],
			reviewSkips: new Set(), snoozesByAlias: new Map(), notesByAlias: new Map(),
			linearUrlById: new Map(), linearOrgSlug: null, now: NOW
		})
		expect(queue[0]).toMatchObject({
			factoryIssueId: 'rev-601',
			threadId: 'rev-601',
			threadLink: 'https://app.t3.codes/threads/local/rev-601',
			threadRunning: true,
			threadIsLocal: true,
			factoryReviewSummary: { count: 1, blocking: 1, comments: 3, recommend: 'request_changes' }
		})
		expect(queue[0]!.prs[0]).toMatchObject({
			threadId: 'rev-601',
			threadLink: 'https://app.t3.codes/threads/local/rev-601',
			threadRunning: true
		})
	})
})
