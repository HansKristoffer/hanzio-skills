// The Cockpit's Following: threads the person takes part in but does not own. How they are found, what counts as
// new on them, and what the page gets. Against the fake `gh`; every name and thread here is made up.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildFollowing, followInboxItems, type CockpitResponse, type StoredFollowRecord } from '../../.claude/skills/factory/app/cockpit.ts'
import {
	fetchGitHubCockpitSnapshot,
	fetchLinearCockpitSnapshot,
	linearCommentTags,
	mergeFollowCandidates,
	parseFollowedThread,
	parseFollowLink,
	parseLinearFollowedIssue,
	parseNotifications,
	tagsLogin,
	type CockpitFollowedThread
} from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { fakeLinearServer, LINEAR_MAX_COMPLEXITY, linearComplexity, type FakeLinearComment, type FakeLinearIssue } from './fixtures/fake-linear.ts'
import { FAKE_GH, setup, tempDir, type Harness } from './fixtures/harness.ts'

const VIEWER = 'person-0'
const T0 = Date.parse('2026-12-01T10:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const MIN = 60_000

const emptySearch = { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } } }
const quietLists = {
	user: { out: VIEWER },
	'cockpit-open': emptySearch,
	'cockpit-merged': emptySearch,
	'cockpit-mentions': emptySearch,
	'cockpit-given': emptySearch,
	'cockpit-reviews-direct': emptySearch
}

type Over = Record<string, unknown>
const human = (login: string) => ({ login, __typename: 'User' })
const bot = (login: string) => ({ login, __typename: 'Bot' })

/** A pull request node as the full read answers it. */
function prThread(number: number, over: Over = {}) {
	return {
		__typename: 'PullRequest',
		id: `PR_${number}`,
		number,
		title: `Decision record ${number}`,
		url: `https://github.com/acme/decisions/pull/${number}`,
		prState: 'OPEN',
		isDraft: false,
		merged: false,
		mergedAt: null,
		closedAt: null,
		updatedAt: iso(T0),
		viewerSubscription: 'SUBSCRIBED',
		headRefOid: 'a'.repeat(40),
		author: human('author-1'),
		repository: { nameWithOwner: 'acme/decisions' },
		mergedBy: null,
		comments: { nodes: [{ id: `IC_mine_${number}`, url: `https://github.com/acme/decisions/pull/${number}#mine`, createdAt: iso(T0), lastEditedAt: null, body: 'My thoughts.', author: human(VIEWER) }] },
		reviews: { nodes: [] },
		reviewThreads: { nodes: [] },
		commits: { nodes: [{ commit: { oid: 'a'.repeat(40), committedDate: iso(T0 - 60 * MIN), author: { user: { login: 'author-1' } } } }] },
		prTimeline: { nodes: [] },
		...over
	}
}

const comment = (id: string, who: Over, at: number, body = 'A thought.') => ({ id, url: `https://github.com/acme/decisions/pull/1#${id}`, createdAt: iso(at), lastEditedAt: null, body, author: who })

/** The viewer's comment list, one comment per pull request. */
const myComments = (...numbers: number[]) => ({
	out: {
		data: {
			rateLimit: { cost: 1, remaining: 4800 },
			viewer: {
				issueComments: {
					nodes: numbers.map((n) => ({
						createdAt: iso(T0),
						issue: { id: `I_${n}`, number: n, url: `https://github.com/acme/decisions/pull/${n}`, author: human('author-1'), repository: { nameWithOwner: 'acme/decisions' } },
						pullRequest: { id: `PR_${n}`, url: `https://github.com/acme/decisions/pull/${n}` }
					}))
				}
			}
		}
	}
})
const details = (...nodes: unknown[]) => ({ out: { data: { rateLimit: { cost: 1, remaining: 4800 }, nodes } } })

describe('Following: the event rules', () => {
	test('a tag is @login on its own, not inside an address or a longer login', () => {
		expect(tagsLogin('cc @person-0, what do you think?', VIEWER)).toBe(true)
		expect(tagsLogin('@Person-0 ok', VIEWER)).toBe(true)
		expect(tagsLogin('mail me at x@person-0.dev', VIEWER)).toBe(false)
		expect(tagsLogin('@person-01 has it', VIEWER)).toBe(false)
		expect(tagsLogin('no tag here', VIEWER)).toBe(false)
	})

	test("only other people's actions are events, with their real time and author", () => {
		const t = parseFollowedThread(
			prThread(1, {
				comments: {
					nodes: [
						comment('c-old', human('ana'), T0 - 5 * MIN),
						comment('c-mine', human(VIEWER), T0),
						comment('c-bot', bot('ci-bot'), T0 + MIN),
						comment('c-ana', human('ana'), T0 + 2 * MIN),
						{ ...comment('c-edit', human('ben'), T0 + 3 * MIN, 'Agreed, @person-0 should look'), lastEditedAt: iso(T0 + 9 * MIN) }
					]
				},
				reviews: {
					nodes: [
						{ id: 'r-wrap', url: 'u', state: 'COMMENTED', submittedAt: iso(T0 + 4 * MIN), body: '', author: human('ana') },
						{ id: 'r-ok', url: 'u', state: 'APPROVED', submittedAt: iso(T0 + 5 * MIN), body: 'Fine by me', author: human('ben') },
						{ id: 'r-mine', url: 'u', state: 'COMMENTED', submittedAt: iso(T0 + 6 * MIN), body: 'One more thing', author: human(VIEWER) }
					]
				},
				reviewThreads: {
					nodes: [
						{ root: { nodes: [{ author: { login: VIEWER } }] }, comments: { nodes: [comment('t-mine', human(VIEWER), T0 + 6 * MIN), comment('t-reply', human('ana'), T0 + 7 * MIN)] } },
						{ root: { nodes: [{ author: { login: 'ben' } }] }, comments: { nodes: [comment('t-ben', human('ben'), T0 + 7 * MIN), comment('t-ana', human('ana'), T0 + 8 * MIN)] } }
					]
				},
				prTimeline: { nodes: [{ __typename: 'ReadyForReviewEvent', id: 'e-ready', createdAt: iso(T0 + 10 * MIN), actor: human('author-1') }] }
			}),
			VIEWER,
			T0
		)!
		expect(t.events.map((e) => [e.id, e.kind])).toEqual([
			['e-ready', 'ready'],
			['c-edit', 'mention'],
			['t-ana', 'comment'],
			['t-reply', 'reply'],
			['t-ben', 'comment'],
			['r-ok', 'approved'],
			['c-ana', 'comment'],
			['c-old', 'comment']
		])
		// The tag added by an edit shows at the edit's time.
		expect(t.events.find((e) => e.id === 'c-edit')!.at).toBe(T0 + 9 * MIN)
		expect(t.myLastActivityAt).toBe(T0 + 6 * MIN)
		expect(t.myLatestReviewState).toBe('COMMENTED')
		expect(t.lastActivity).toEqual({ who: 'ana', at: T0 + 8 * MIN, byViewer: false })
		expect(t).toMatchObject({ alias: 'pr:acme/decisions#1', kind: 'pr', state: 'open', head: { oid: 'a'.repeat(40), author: 'author-1' } })
	})

	test('a merge by him is not news; by someone else, or a merge queue bot, it is', () => {
		const byMe = parseFollowedThread(
			prThread(2, { prState: 'MERGED', merged: true, prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'm1', createdAt: iso(T0 + MIN), actor: human(VIEWER) }, { __typename: 'ClosedEvent', id: 'x1', createdAt: iso(T0 + MIN), actor: human(VIEWER) }] } }),
			VIEWER,
			T0
		)!
		expect(byMe.state).toBe('merged')
		expect(byMe.events).toEqual([])
		const byQueue = parseFollowedThread(
			prThread(3, { prState: 'MERGED', merged: true, prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'm2', createdAt: iso(T0 + MIN), actor: bot('merge-queue') }, { __typename: 'ClosedEvent', id: 'x2', createdAt: iso(T0 + MIN), actor: bot('merge-queue') }] } }),
			VIEWER,
			T0
		)!
		expect(byQueue.events.map((e) => [e.kind, e.who])).toEqual([['merged', 'merge-queue']])
	})
})

describe('Following: what is new', () => {
	const thread = (over: Partial<CockpitFollowedThread> = {}): CockpitFollowedThread => ({
		...parseFollowedThread(prThread(1), VIEWER, T0)!,
		...over
	})
	const follow = (over: Partial<StoredFollowRecord> = {}): StoredFollowRecord => ({
		alias: 'pr:acme/decisions#1',
		via: 'commented',
		followedAt: T0,
		seenAt: 0,
		seenHeadOid: 'a'.repeat(40),
		pushedEventAt: 0,
		mutedAt: null,
		...over
	})
	const build = (follows: StoredFollowRecord[], threads: CockpitFollowedThread[], owned: string[] = []) =>
		buildFollowing({ follows, threads, ownedAliases: new Set(owned), viewer: VIEWER, scope: { kind: 'all' }, workspaces: [] })

	test('a new head he did not push is new whatever its commit date; one he pushed is not', () => {
		const rebased = thread({ head: { oid: 'b'.repeat(40), committedAt: T0 - 120 * MIN, author: 'author-1' } })
		expect(build([follow()], [rebased])[0]).toMatchObject({ unseenCount: 1, headline: 'Revised since your comment', direct: false })
		const mine = thread({ head: { oid: 'b'.repeat(40), committedAt: T0 + MIN, author: VIEWER } })
		expect(build([follow()], [mine])[0]!.unseenCount).toBe(0)
	})

	test('merged is direct on a thread he commented on, ambient on one he approved', () => {
		const merged = { id: 'm', kind: 'merged' as const, who: 'ana', at: T0 + MIN, excerpt: '', url: 'u' }
		expect(build([follow()], [thread({ state: 'merged', events: [merged] })])[0]).toMatchObject({ direct: true, headline: 'Merged by ana' })
		expect(build([follow()], [thread({ state: 'merged', events: [merged], myLatestReviewState: 'APPROVED' })])[0]!.direct).toBe(false)
	})

	test('muted, owned and out-of-scope follows are left out; new ones sort first', () => {
		const quiet = thread({ alias: 'pr:acme/decisions#2', lastActivity: { who: VIEWER, at: T0 + 9 * MIN, byViewer: true } })
		const moved = thread({ events: [{ id: 'c', kind: 'comment', who: 'ana', at: T0 + MIN, excerpt: 'hi', url: 'u' }], lastActivity: { who: 'ana', at: T0 + MIN, byViewer: false } })
		const list = build([follow({ alias: 'pr:acme/decisions#2' }), follow(), follow({ alias: 'pr:acme/decisions#3', mutedAt: T0 })], [quiet, moved, thread({ alias: 'pr:acme/decisions#3' })])
		expect(list.map((f) => [f.alias, f.unseenCount, f.waitingOn])).toEqual([
			['pr:acme/decisions#1', 1, 'you'],
			['pr:acme/decisions#2', 0, 'them']
		])
		expect(build([follow()], [moved], ['pr:acme/decisions#1'])).toEqual([])
		const ws = [{ id: 'ws_00000001', name: 'Other', repos: ['other/app'], linearTeams: [], requireLinearOnPr: false, requireReviewToMerge: true, standupTime: '09:40', standupTimezone: 'UTC' }]
		expect(buildFollowing({ follows: [follow()], threads: [moved], ownedAliases: new Set(), viewer: VIEWER, scope: { kind: 'workspace', id: 'ws_00000001' }, workspaces: ws })).toEqual([])
		expect(buildFollowing({ follows: [follow()], threads: [moved], ownedAliases: new Set(), viewer: VIEWER, scope: { kind: 'repo', repo: 'acme/decisions' }, workspaces: ws })).toHaveLength(1)
		expect(buildFollowing({ follows: [follow()], threads: [moved], ownedAliases: new Set(), viewer: VIEWER, scope: { kind: 'repos', repos: ['other/app', 'acme/decisions'] }, workspaces: ws })).toHaveLength(1)
		expect(buildFollowing({ follows: [follow()], threads: [moved], ownedAliases: new Set(), viewer: VIEWER, scope: { kind: 'repos', repos: ['other/app', 'other/api'] }, workspaces: ws })).toEqual([])
	})

	test('direct and ambient: a reply in his review thread is direct and reaches the Inbox; a comment in another thread does not', () => {
		const parsed = parseFollowedThread(
			prThread(1, {
				reviewThreads: {
					nodes: [
						{ root: { nodes: [{ author: { login: VIEWER } }] }, comments: { nodes: [comment('t-mine', human(VIEWER), T0), comment('t-reply', human('ana'), T0 + 2 * MIN, 'Fair point')] } },
						{ root: { nodes: [{ author: { login: 'ben' } }] }, comments: { nodes: [comment('t-ben', human('ben'), T0 + MIN), comment('t-other', human('ana'), T0 + 3 * MIN)] } }
					]
				}
			}),
			VIEWER,
			T0
		)!
		const [item] = build([follow()], [parsed])
		expect(item!.unseen.map((e) => [e.id, e.kind])).toEqual([
			['t-other', 'comment'],
			['t-reply', 'reply'],
			['t-ben', 'comment']
		])
		expect(item).toMatchObject({ direct: true, headline: 'ana replied to you · 2 more' })
		expect(followInboxItems([item!], [parsed])).toMatchObject([
			{ id: 'follow:t-reply', kind: 'follow-reply', source: 'github', workItemKey: null, prAlias: 'pr:acme/decisions#1', who: 'ana', title: 'ana replied to you on acme/decisions#1', excerpt: 'Fair point' }
		])

		// Only the other thread moved: ambient, nothing for the Inbox.
		const ambient = parseFollowedThread(prThread(1, { reviewThreads: { nodes: [{ root: { nodes: [{ author: { login: 'ben' } }] }, comments: { nodes: [comment('t-other', human('ana'), T0 + 3 * MIN)] } }] } }), VIEWER, T0)!
		const [quiet] = build([follow()], [ambient])
		expect(quiet).toMatchObject({ unseenCount: 1, direct: false })
		expect(followInboxItems([quiet!], [ambient])).toEqual([])
	})

	test('merged reaches the Inbox on a thread he commented on, not on one he approved, even beside a tag', () => {
		const merged = { id: 'm', kind: 'merged' as const, who: 'ana', at: T0 + 2 * MIN, excerpt: '', url: 'u' }
		const tag = { id: 'c-tag', kind: 'mention' as const, who: 'ben', at: T0 + MIN, excerpt: '@person-0 fyi', url: 'u' }
		const commented = thread({ state: 'merged', events: [merged] })
		expect(followInboxItems(build([follow()], [commented]), [commented]).map((i) => [i.id, i.kind, i.title])).toEqual([['follow:m', 'follow-closed', 'Merged by ana on acme/decisions#1']])
		const approved = thread({ state: 'merged', events: [merged, tag], myLatestReviewState: 'APPROVED' })
		expect(followInboxItems(build([follow()], [approved]), [approved]).map((i) => i.id)).toEqual(['follow:c-tag'])
	})

	test('which notifications name a thread, and which read wins when several find one', () => {
		const n = (reason: string, type: string, url: string, at = T0) => ({ reason, updated_at: iso(at), subject: { type, url } })
		const api = (path: string) => `https://api.github.com/repos/acme/decisions/${path}`
		const found = parseNotifications(
			[
				n('mention', 'Issue', api('issues/7')),
				n('comment', 'PullRequest', api('pulls/8')),
				n('manual', 'PullRequest', api('pulls/9')),
				...['author', 'state_change', 'review_requested', 'assign', 'ci_activity', 'team_mention', 'subscribed', 'security_alert'].map((r, i) => n(r, 'PullRequest', api(`pulls/${20 + i}`))),
				n('mention', 'Discussion', 'https://api.github.com/repos/acme/decisions/discussions/3'),
				n('mention', 'Discussion', null as unknown as string),
				n('mention', 'Release', api('releases/1'))
			],
			false
		)
		expect(found.map((c) => [c.alias, c.via, c.url])).toEqual([
			['issue:acme/decisions#7', 'mentioned', 'https://github.com/acme/decisions/issues/7'],
			['pr:acme/decisions#8', 'commented', 'https://github.com/acme/decisions/pull/8'],
			['pr:acme/decisions#9', 'subscribed', 'https://github.com/acme/decisions/pull/9']
		])
		expect(found.every((c) => !c.startSeen)).toBe(true)
		expect(parseNotifications([n('mention', 'Issue', api('issues/7'))], true)[0]!.startSeen).toBe(true)

		const merged = mergeFollowCandidates(
			[{ alias: 'pr:acme/decisions#8', url: 'u', nodeId: 'PR_8', via: 'commented', at: T0 }],
			[{ alias: 'pr:acme/decisions#8', url: 'u', nodeId: null, via: 'mentioned', at: T0 + MIN, startSeen: true }]
		)
		expect(merged).toEqual([{ alias: 'pr:acme/decisions#8', url: 'u', nodeId: 'PR_8', via: 'commented', at: T0 + MIN, startSeen: true }])
	})
})

describe('Following: the reads', () => {
	let dir: string
	beforeEach(() => {
		dir = tempDir('cockpit-following-')
		writeFileSync(join(dir, 'gh.log'), '')
		process.env.FACTORY_GH = FAKE_GH
		process.env.FAKE_GH_LOG = join(dir, 'gh.log')
		process.env.FAKE_GH_REPLY = join(dir, 'reply.json')
		// A call GitHub failed in passing fails at once, unless a test asks for retries.
		process.env.FACTORY_GH_RETRY_MS = ''
		delete process.env.FAKE_GH_PR
	})
	afterEach(() => {
		delete process.env.FACTORY_GH_RETRY_MS
		rmSync(dir, { recursive: true, force: true })
	})

	const replies = (value: Record<string, unknown>) => writeFileSync(join(dir, 'reply.json'), JSON.stringify({ ...quietLists, ...value }))
	const queries = () =>
		readFileSync(join(dir, 'gh.log'), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => (JSON.parse(line).args as string[]).find((a) => a.startsWith('query=')) ?? '')
	const followReads = () => {
		const q = queries().filter((x) => x.includes('nodes(ids:') && x.includes('viewerSubscription'))
		return { light: q.filter((x) => !x.includes('timelineItems(')).length, full: q.filter((x) => x.includes('timelineItems(')).length }
	}
	const sync = (over: Partial<Parameters<typeof fetchGitHubCockpitSnapshot>[0]> = {}) =>
		fetchGitHubCockpitSnapshot({ trackedRepos: ['acme/app'], reviewTeamConfigs: [], knownTeamKeys: [], viewerLogin: VIEWER, ...over })

	test('a quiet sync reads no details; one 30 minutes on reads them all again', async () => {
		replies({ 'cockpit-follow-details': details(prThread(1)) })
		const follows = [{ alias: 'pr:acme/decisions#1', nodeId: 'PR_1', url: 'https://github.com/acme/decisions/pull/1' }]
		const first = await sync({ follows, now: () => T0 })
		expect(first.followed?.map((t) => t.alias)).toEqual(['pr:acme/decisions#1'])
		expect(followReads()).toEqual({ light: 1, full: 1 })

		writeFileSync(join(dir, 'gh.log'), '')
		const second = await sync({ follows, previous: first, now: () => T0 + 5 * MIN })
		expect(followReads()).toEqual({ light: 1, full: 0 })
		expect(second.followed?.[0]?.readAt).toBe(T0)

		writeFileSync(join(dir, 'gh.log'), '')
		await sync({ follows, previous: second, now: () => T0 + 31 * MIN })
		expect(followReads()).toEqual({ light: 1, full: 1 })
	})

	test('a thread that moved is read in full, and his own comments name the candidates', async () => {
		replies({ 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(prThread(1), prThread(2)) })
		const first = await sync({ follows: [{ alias: 'pr:acme/decisions#1', nodeId: 'PR_1', url: 'u' }], now: () => T0 })
		// #1 is followed already, so only #2 is a candidate; both are read.
		expect(first.followCandidates?.map((c) => [c.alias, c.via, c.nodeId])).toEqual([['pr:acme/decisions#2', 'commented', 'PR_2']])
		expect(first.followed?.map((t) => t.alias).sort()).toEqual(['pr:acme/decisions#1', 'pr:acme/decisions#2'])

		replies({ 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(prThread(1, { updatedAt: iso(T0 + MIN) }), prThread(2)) })
		writeFileSync(join(dir, 'gh.log'), '')
		await sync({ follows: [{ alias: 'pr:acme/decisions#1', nodeId: 'PR_1', url: 'u' }], previous: first, now: () => T0 + 2 * MIN })
		const full = queries().filter((x) => x.includes('timelineItems('))
		expect(full).toHaveLength(1)
		expect(full[0]).toContain('"PR_1"')
		expect(full[0]).not.toContain('"PR_2"')
	})

	test('a failed read keeps the last threads and names them', async () => {
		replies({ 'cockpit-follow-details': details(prThread(1)) })
		const follows = [{ alias: 'pr:acme/decisions#1', nodeId: 'PR_1', url: 'u' }]
		const first = await sync({ follows, now: () => T0 })
		replies({ 'cockpit-my-comments': { code: 1, err: 'gh: HTTP 401' } })
		const second = await sync({ follows, previous: first, now: () => T0 + MIN })
		expect(second.ok).toBe(true)
		expect(second.error).toContain('followed threads')
		expect(second.followed?.map((t) => t.alias)).toEqual(['pr:acme/decisions#1'])
		// No candidates at all, not an empty list: the service writes nothing from a half read.
		expect(second.followCandidates).toBeUndefined()
		expect(first.followCandidates).toEqual([])
	})
})

describe('Following: on the page', () => {
	let h: Harness | null = null
	afterEach(() => {
		h?.close()
		h = null
	})

	const followRows = (harness: Harness) => {
		const db = openDatabase(harness.home)
		try {
			return db.query('select alias_key, via, seen_at, seen_head_oid, muted_at from cockpit_follows order by alias_key').all() as {
				alias_key: string
				via: string
				seen_at: number
				seen_head_oid: string | null
				muted_at: number | null
			}[]
		} finally {
			db.close()
		}
	}
	const cockpit = async (harness: Harness) => (await harness.call('GET', '/api/cockpit')).body as CockpitResponse
	const refresh = (harness: Harness) => harness.call('POST', '/api/cockpit/refresh', { force: true, sources: ['github'] })

	function start(value: Record<string, unknown>) {
		h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
		h.gh.replies({ ...quietLists, ...value })
		return h
	}

	test("a comment on someone else's PR makes it a follow, quiet at first", async () => {
		const harness = start({ 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
		await refresh(harness)

		expect(followRows(harness)).toMatchObject([{ alias_key: 'pr:acme/decisions#1', via: 'commented', seen_head_oid: 'a'.repeat(40), muted_at: null }])
		const data = await cockpit(harness)
		expect(data.following).toMatchObject([{ alias: 'pr:acme/decisions#1', title: 'Decision record 1', unseenCount: 0, waitingOn: 'them', headline: 'You spoke last' }])
		expect(data.counts).toMatchObject({ following: 0, followingDirect: 0 })
	})

	test('a follow that is his own open PR or an open review request is not shown', async () => {
		const own = {
			number: 1,
			url: 'https://github.com/acme/decisions/pull/1',
			title: 'Mine',
			repository: { nameWithOwner: 'acme/decisions', defaultBranchRef: { name: 'main' } },
			state: 'OPEN',
			isDraft: false,
			headRefOid: 'c'.repeat(40),
			reviewRequests: { nodes: [] },
			latestOpinionatedReviews: { nodes: [] },
			reviews: { nodes: [] },
			reviewThreads: { nodes: [] },
			commits: { nodes: [] }
		}
		const review = {
			number: 2,
			url: 'https://github.com/acme/decisions/pull/2',
			title: 'Asked of me',
			repository: { nameWithOwner: 'acme/decisions' },
			author: human('author-1'),
			reviewRequests: { nodes: [{ asCodeOwner: false, requestedReviewer: { login: VIEWER } }] },
			latestOpinionatedReviews: { nodes: [] },
			commits: { nodes: [] }
		}
		const harness = start({
			// The first sync seeds; the follows below are found on the next one.
			'cockpit-open': { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { pageInfo: { hasNextPage: false }, nodes: [own] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 1, nodes: [review] } } } },
			'cockpit-my-comments': myComments(2, 3),
			'cockpit-follow-details': details(prThread(1), prThread(2), prThread(3))
		})
		await refresh(harness)
		const db = openDatabase(harness.home)
		db.query("insert into cockpit_follows (alias_key, source, node_id, url, via, followed_at) values ('pr:acme/decisions#1', 'github', 'PR_1', 'u', 'manual', 1)").run()
		db.close()
		await refresh(harness)

		expect(followRows(harness).map((r) => r.alias_key)).toEqual(['pr:acme/decisions#1', 'pr:acme/decisions#2', 'pr:acme/decisions#3'])
		expect((await cockpit(harness)).following.map((f) => f.alias)).toEqual(['pr:acme/decisions#3'])
	})

	test('what counts as new on a follow found after the first sync', async () => {
		const harness = start({})
		await refresh(harness)
		const later = Date.now() + 5 * MIN
		const moved = prThread(1, {
			updatedAt: iso(later),
			comments: {
				nodes: [
					comment('c-old', human('ana'), T0 - MIN),
					comment('c-mine', human(VIEWER), T0),
					comment('c-bot', bot('ci-bot'), later),
					comment('c-ana', human('ana'), later)
				]
			},
			reviews: { nodes: [{ id: 'r-wrap', url: 'u', state: 'COMMENTED', submittedAt: iso(later), body: '', author: human('ben') }] },
			prTimeline: { nodes: [{ __typename: 'ReadyForReviewEvent', id: 'e-ready', createdAt: iso(later + MIN), actor: human('author-1') }] }
		})
		const mergedByMe = prThread(2, {
			prState: 'MERGED',
			merged: true,
			prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'e-merged', createdAt: iso(later), actor: human(VIEWER) }] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(moved, mergedByMe) })
		await refresh(harness)
		expect(followRows(harness).map((r) => [r.alias_key, r.seen_at])).toEqual([
			['pr:acme/decisions#1', 0],
			['pr:acme/decisions#2', 0]
		])

		// The author pushes again.
		const pushed = { ...moved, updatedAt: iso(later + 2 * MIN), headRefOid: 'b'.repeat(40), commits: { nodes: [{ commit: { oid: 'b'.repeat(40), committedDate: iso(T0 - 90 * MIN), author: { user: { login: 'author-1' } } } }] } }
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(pushed, mergedByMe) })
		await refresh(harness)

		const data = await cockpit(harness)
		const one = data.following.find((f) => f.alias === 'pr:acme/decisions#1')!
		expect(one.unseen.map((e) => e.kind).sort()).toEqual(['comment', 'ready', 'revised'])
		expect(one.unseenCount).toBe(3)
		expect(one.headline).toBe('3 new updates')
		expect(data.following.find((f) => f.alias === 'pr:acme/decisions#2')!.unseenCount).toBe(0)
		expect(data.counts.following).toBe(1)
	})

	test('marking seen clears it, and a later comment brings it back', async () => {
		const harness = start({})
		await refresh(harness)
		const soon = Date.now() - 2 * MIN
		const withComment = prThread(1, { updatedAt: iso(soon), comments: { nodes: [comment('c-mine', human(VIEWER), T0), comment('c-ana', human('ana'), soon)] } })
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(withComment) })
		await refresh(harness)
		expect((await cockpit(harness)).following[0]).toMatchObject({ unseenCount: 1, headline: 'ana commented', waitingOn: 'you' })

		const seen = await harness.call('POST', '/api/cockpit/follow/seen', { aliases: ['pr:acme/decisions#1'] })
		expect(seen).toMatchObject({ status: 200, body: { ok: true } })
		expect((await cockpit(harness)).following[0]!.unseenCount).toBe(0)
		expect((await harness.call('POST', '/api/cockpit/follow/seen', { aliases: [] })).status).toBe(400)

		const after = Date.now() + 10 * MIN
		const again = prThread(1, {
			updatedAt: iso(after),
			comments: { nodes: [comment('c-mine', human(VIEWER), T0), comment('c-ana', human('ana'), soon), comment('c-ben', human('ben'), after, 'And @person-0?')] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(again) })
		await refresh(harness)
		const data = await cockpit(harness)
		expect(data.following[0]).toMatchObject({ unseenCount: 1, direct: true, headline: 'ben mentioned you' })
		expect(data.counts).toMatchObject({ following: 1, followingDirect: 1 })
	})

	test('unsubscribing on GitHub unfollows, and a sync does not bring it back', async () => {
		const harness = start({})
		await refresh(harness)
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
		await refresh(harness)
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1, { viewerSubscription: 'UNSUBSCRIBED', updatedAt: iso(T0 + MIN) })) })
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		expect((await cockpit(harness)).following).toEqual([])
	})

	/** An issue node as the full read answers it. */
	const issueThread = (number: number, over: Over = {}) => ({
		__typename: 'Issue',
		id: `I_kwDO${number}`,
		number,
		title: `Question ${number}`,
		url: `https://github.com/acme/decisions/issues/${number}`,
		issueState: 'OPEN',
		closedAt: null,
		updatedAt: iso(T0),
		viewerSubscription: 'UNSUBSCRIBED',
		author: human('author-2'),
		repository: { nameWithOwner: 'acme/decisions' },
		comments: { nodes: [comment('ic-ana', human('ana'), T0 - MIN, 'What about retention?')] },
		issueTimeline: { nodes: [] },
		...over
	})

	test('follow by link: read at once, seen, and junk refused with the reason', async () => {
		const harness = start({ 'cockpit-follow-details': details(prThread(5), issueThread(6)) })
		await refresh(harness)

		const pr = await harness.call('POST', '/api/cockpit/follow', { url: 'https://github.com/acme/decisions/pull/5/files' })
		expect(pr).toMatchObject({ status: 200, body: { ok: true, alias: 'pr:acme/decisions#5' } })
		// GitHub answers /issues/<n> for any thread; the read decides the kind.
		const issue = await harness.call('POST', '/api/cockpit/follow', { url: 'https://github.com/Acme/Decisions/issues/6' })
		expect(issue).toMatchObject({ status: 200, body: { ok: true, alias: 'issue:acme/decisions#6' } })
		for (const junk of ['https://example.com/acme/decisions/pull/5', 'not a link', 'https://github.com/acme/decisions/pull/404']) {
			const res = await harness.call('POST', '/api/cockpit/follow', { url: junk })
			expect(res.status).toBe(200)
			expect(res.body).toMatchObject({ ok: false })
			expect(String((res.body as { error: string }).error).length).toBeGreaterThan(10)
		}
		// A Linear link needs Linear connected; this Cockpit has no key.
		const linear = await harness.call('POST', '/api/cockpit/follow', { url: 'https://linear.app/acme/issue/TEAM-12/some-title' })
		expect(linear.body).toMatchObject({ ok: false, error: 'Connect Linear on the Intake page to follow a Linear issue' })

		expect(followRows(harness).map((r) => [r.alias_key, r.via, r.seen_at > 0])).toEqual([
			['issue:acme/decisions#6', 'manual', true],
			['pr:acme/decisions#5', 'manual', true]
		])
		// No sync in between: the page has both threads whole.
		const data = await cockpit(harness)
		expect(data.following.map((f) => [f.alias, f.title, f.unseenCount])).toEqual(
			expect.arrayContaining([
				['pr:acme/decisions#5', 'Decision record 5', 0],
				['issue:acme/decisions#6', 'Question 6', 0]
			])
		)
		expect(data.following.find((f) => f.alias === 'issue:acme/decisions#6')).toMatchObject({ lastActivityBy: { who: 'ana', byViewer: false }, waitingOn: null })

		// A thread followed by link is not unfollowed for being unsubscribed on GitHub: he may never have subscribed.
		await refresh(harness)
		expect(followRows(harness).every((r) => r.muted_at === null)).toBe(true)
	})

	test('unfollow is kept until he follows it again', async () => {
		const harness = start({})
		await refresh(harness)
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
		await refresh(harness)
		expect((await cockpit(harness)).following.map((f) => f.alias)).toEqual(['pr:acme/decisions#1'])

		const off = await harness.call('POST', '/api/cockpit/unfollow', { alias: 'pr:acme/decisions#1' })
		expect(off).toMatchObject({ status: 200, body: { ok: true, alias: 'pr:acme/decisions#1' } })
		expect((await cockpit(harness)).following).toEqual([])
		// His comment still names the thread; the sync does not bring it back.
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		expect((await cockpit(harness)).following).toEqual([])

		expect((await harness.call('POST', '/api/cockpit/unfollow', { alias: 'pr:acme/decisions#99' })).status).toBe(404)
		expect((await harness.call('POST', '/api/cockpit/unfollow', {})).status).toBe(400)

		// A link with /issues/ finds the pull request's follow too.
		const again = await harness.call('POST', '/api/cockpit/follow', { url: 'https://github.com/acme/decisions/pull/1' })
		expect(again.body).toMatchObject({ ok: true, alias: 'pr:acme/decisions#1' })
		expect(followRows(harness)[0]!.muted_at).toBeNull()
		expect((await cockpit(harness)).following.map((f) => f.alias)).toEqual(['pr:acme/decisions#1'])
		const byLink = await harness.call('POST', '/api/cockpit/unfollow', { url: 'https://github.com/acme/decisions/issues/1' })
		expect(byLink.body).toMatchObject({ ok: true, alias: 'pr:acme/decisions#1' })
	})

	const notification = (reason: string, kind: 'issues' | 'pulls', number: number, at = Date.now()) => ({
		reason,
		updated_at: iso(at),
		subject: { type: kind === 'pulls' ? 'PullRequest' : 'Issue', url: `https://api.github.com/repos/acme/decisions/${kind}/${number}` }
	})
	const notifications = (...items: unknown[]) => ({ out: items })
	const ghCalls = (harness: Harness) => harness.gh.calls().map((c) => c.args)

	test('a tag on a thread I never spoke on shows at once, in Following and the Inbox, until it is marked seen', async () => {
		const harness = start({})
		await refresh(harness)
		const tagAt = Date.now() - MIN
		const tagged = issueThread(7, {
			viewerSubscription: 'SUBSCRIBED',
			updatedAt: iso(tagAt),
			comments: { nodes: [comment('ic-tag', human('ana'), tagAt, '@person-0 what do you think about retention?')] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-notifications': notifications(notification('mention', 'issues', 7, tagAt)), 'cockpit-follow-details': details(tagged) })
		const before = ghCalls(harness).length
		await refresh(harness)
		// One notifications read per sync, and no search beyond the five the Cockpit already sends.
		const calls = ghCalls(harness).slice(before)
		expect(calls.filter((a) => String(a[1]).startsWith('notifications'))).toHaveLength(1)
		const searches = calls.map((a) => a.find((x) => x.startsWith('q='))).filter(Boolean)
		expect(searches.every((q) => /author:@me|reviewed-by:@me|mentions:@me|review-requested:@me/.test(q!))).toBe(true)

		expect(followRows(harness)).toMatchObject([{ alias_key: 'issue:acme/decisions#7', via: 'mentioned', seen_at: 0, muted_at: null }])
		const data = await cockpit(harness)
		expect(data.following).toMatchObject([{ alias: 'issue:acme/decisions#7', direct: true, unseenCount: 1, headline: 'ana mentioned you', waitingOn: null }])
		const item = data.inbox.find((i) => i.kind === 'follow-mention')!
		expect(item).toMatchObject({ id: 'follow:ic-tag', workItemKey: null, prAlias: 'issue:acme/decisions#7', who: 'ana' })
		expect(data.counts.unreadInbox).toBe(1)

		const wrong = await harness.call('POST', '/api/cockpit/inbox/ack', { ids: [item.id], kind: 'inbox' })
		expect(wrong.status).toBe(400)
		const seen = await harness.call('POST', '/api/cockpit/follow/seen', { aliases: [item.prAlias] })
		expect(seen.status).toBe(200)
		const after = await cockpit(harness)
		expect(after.inbox).toEqual([])
		expect(after.following[0]).toMatchObject({ unseenCount: 0, direct: false })
	})

	test('the first notifications read starts its threads seen, so it does not open with old tags', async () => {
		const tagAt = Date.now() - 3 * 24 * 60 * MIN
		const tagged = issueThread(7, { viewerSubscription: 'SUBSCRIBED', comments: { nodes: [comment('ic-tag', human('ana'), tagAt, '@person-0 thoughts?')] } })
		// The Cockpit synced before slice 3: seeded, but no notifications read yet.
		const harness = start({})
		await refresh(harness)
		const db = openDatabase(harness.home)
		const row = db.query("select payload_json from cockpit_cache where source = 'github'").get() as { payload_json: string }
		const cached = JSON.parse(row.payload_json)
		delete cached.notificationsReadAt
		db.query("update cockpit_cache set payload_json = $p where source = 'github'").run({ p: JSON.stringify(cached) })
		db.close()
		harness.restart()
		harness.gh.replies({ ...quietLists, 'cockpit-notifications': notifications(notification('mention', 'issues', 7, tagAt)), 'cockpit-follow-details': details(tagged) })
		await refresh(harness)
		expect(followRows(harness).map((r) => [r.alias_key, r.seen_at > 0])).toEqual([['issue:acme/decisions#7', true]])
		expect((await cockpit(harness)).following[0]).toMatchObject({ unseenCount: 0 })
	})

	test('what does not make a follow: other reasons, a discussion, an approval; a change request does', async () => {
		const harness = start({})
		await refresh(harness)
		const now = Date.now()
		const given = (number: number, state: string) => ({
			id: `PR_${number}`,
			repository: { nameWithOwner: 'acme/decisions' },
			number,
			title: `Decision record ${number}`,
			url: `https://github.com/acme/decisions/pull/${number}`,
			reviews: { nodes: [{ author: { login: VIEWER }, submittedAt: iso(now - 60 * MIN), state: 'COMMENTED' }, { author: { login: VIEWER }, submittedAt: iso(now - 10 * MIN), state }] }
		})
		harness.gh.replies({
			...quietLists,
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 2, pageInfo: { hasNextPage: false }, nodes: [given(8, 'APPROVED'), given(9, 'CHANGES_REQUESTED')] } } } },
			'cockpit-notifications': notifications(
				...['author', 'state_change', 'review_requested', 'assign', 'ci_activity', 'team_mention', 'subscribed'].map((r, i) => notification(r, 'pulls', 20 + i)),
				{ reason: 'mention', updated_at: iso(now), subject: { type: 'Discussion', url: null } }
			),
			'cockpit-follow-details': details(prThread(8), prThread(9), ...[20, 21, 22, 23, 24, 25, 26].map((n) => prThread(n)))
		})
		await refresh(harness)
		expect(followRows(harness).map((r) => [r.alias_key, r.via])).toEqual([['pr:acme/decisions#9', 'reviewed']])
	})

	test('an old tag does not undo an unfollow; a tag later than the unfollow does', async () => {
		const harness = start({})
		await refresh(harness)
		const tagAt = Date.now() - 10 * MIN
		const tagged = prThread(1, { updatedAt: iso(tagAt), comments: { nodes: [comment('c-mine', human(VIEWER), T0), comment('c-tag', human('ana'), tagAt, '@person-0 can you look?')] } })
		const sameTag = notifications(notification('mention', 'pulls', 1, tagAt))
		harness.gh.replies({ ...quietLists, 'cockpit-notifications': sameTag, 'cockpit-follow-details': details(tagged) })
		await refresh(harness)
		expect((await cockpit(harness)).following[0]).toMatchObject({ direct: true })

		await harness.call('POST', '/api/cockpit/unfollow', { alias: 'pr:acme/decisions#1' })
		// The notification is still there on the next read: the unfollow stays.
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		expect((await cockpit(harness)).following).toEqual([])

		const laterAt = Date.now() + 5 * MIN
		const tagAgain = prThread(1, {
			updatedAt: iso(laterAt),
			comments: { nodes: [comment('c-mine', human(VIEWER), T0), comment('c-tag', human('ana'), tagAt, '@person-0 can you look?'), comment('c-tag2', human('ben'), laterAt, '@person-0 one more question')] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-notifications': notifications(notification('mention', 'pulls', 1, laterAt)), 'cockpit-follow-details': details(tagAgain) })
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).toBeNull()
		// Only what came after the unfollow is new: ana's earlier tag stays seen.
		expect((await cockpit(harness)).following[0]).toMatchObject({ direct: true, unseenCount: 1, headline: 'ben mentioned you' })
	})

	const DAY = 24 * 60 * MIN
	const followDb = <T,>(harness: Harness, sql: string, params: Record<string, string | number | null> = {}) => {
		const db = openDatabase(harness.home)
		try {
			return db.query(sql).all(params) as T[]
		} finally {
			db.close()
		}
	}
	const followingSettings = (harness: Harness) => {
		const row = followDb<{ value: string }>(harness, "select value from settings where scope = 'cockpit:following'")[0]
		return row ? (JSON.parse(row.value) as { seeded: { github?: number; linear?: number }; pushSeededAt?: number }) : null
	}

	test('a thread that is over when found starts closed out: not added on the first sync, and ended when he merges it himself', async () => {
		const mergedLongAgo = prThread(1, { prState: 'MERGED', merged: true, prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'e-m1', createdAt: iso(T0 + MIN), actor: human('ana') }] } })
		const harness = start({ 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(mergedLongAgo, prThread(2)) })
		await refresh(harness)
		// The first sync starts its finds seen; one that is already merged is not worth following, and goes in ended,
		// so the next sync does not add it as news.
		expect(followRows(harness).map((r) => [r.alias_key, r.muted_at !== null])).toEqual([
			['pr:acme/decisions#1', true],
			['pr:acme/decisions#2', false]
		])

		// He merges #2 himself: nothing new for him, so it counts as seen closed at once and ends a week on.
		const mergedByMe = prThread(2, {
			prState: 'MERGED',
			merged: true,
			updatedAt: iso(Date.now() + MIN),
			prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'e-m2', createdAt: iso(Date.now() + MIN), actor: human(VIEWER) }] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1, 2), 'cockpit-follow-details': details(mergedLongAgo, mergedByMe) })
		await refresh(harness)
		expect(followDb<{ closed_seen_at: number | null }>(harness, "select closed_seen_at from cockpit_follows where alias_key = 'pr:acme/decisions#2'")[0]!.closed_seen_at).not.toBeNull()
		expect((await cockpit(harness)).following.map((f) => [f.alias, f.unseenCount])).toEqual([['pr:acme/decisions#2', 0]])

		// Followed by link while merged: closed out from the start too.
		harness.gh.replies({ ...quietLists, 'cockpit-follow-details': details(mergedLongAgo) })
		expect((await harness.call('POST', '/api/cockpit/follow', { url: 'https://github.com/acme/decisions/pull/1' })).body).toMatchObject({ ok: true })
		expect(followDb<{ closed_seen_at: number | null }>(harness, "select closed_seen_at from cockpit_follows where alias_key = 'pr:acme/decisions#1'")[0]!.closed_seen_at).not.toBeNull()
	})

	test('an open thread nobody touched for 45 days ends, and the next sync does not bring it back', async () => {
		const harness = start({})
		await refresh(harness)
		const old = Date.now() - 50 * DAY
		followDb(
			harness,
			"insert into cockpit_follows (alias_key, source, node_id, url, via, followed_at, seen_at, seen_head_oid) values ('pr:acme/decisions#1', 'github', 'PR_1', 'https://github.com/acme/decisions/pull/1', 'commented', $old, 0, $head)",
			{ old, head: 'a'.repeat(40) }
		)
		// His comment still names it, so discovery keeps finding it.
		const quiet = prThread(1, { updatedAt: iso(old), comments: { nodes: [comment('c-mine', human(VIEWER), old), comment('c-ana', human('ana'), old + MIN)] } })
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(quiet) })
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		await refresh(harness)
		expect(followRows(harness)).toHaveLength(1)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()
		expect((await cockpit(harness)).following).toEqual([])
	})

	test('past 60 follows the quietest ends, kept as a tombstone', async () => {
		const harness = start({})
		await refresh(harness)
		const numbers = Array.from({ length: 61 }, (_, i) => i + 1)
		for (const n of numbers) {
			followDb(
				harness,
				"insert into cockpit_follows (alias_key, source, node_id, url, via, followed_at, seen_at, seen_head_oid) values ($alias, 'github', $node, $url, 'manual', 1, 1, $head)",
				{ alias: `pr:acme/decisions#${n}`, node: `PR_${n}`, url: `https://github.com/acme/decisions/pull/${n}`, head: 'a'.repeat(40) }
			)
		}
		// #1 moved longest ago.
		harness.gh.replies({ ...quietLists, 'cockpit-follow-details': details(...numbers.map((n) => prThread(n, { updatedAt: iso(T0 + n * MIN) }))) })
		await refresh(harness)
		const all = followRows(harness)
		expect(all).toHaveLength(61)
		expect(all.filter((r) => r.muted_at !== null).map((r) => r.alias_key)).toEqual(['pr:acme/decisions#1'])
		expect((await cockpit(harness)).following).toHaveLength(60)
	})

	test('a first sync whose Following read fails seeds nothing; the next one starts its finds seen', async () => {
		const harness = start({ 'cockpit-my-comments': { code: 1, err: 'gh: HTTP 401: Bad credentials' } })
		await refresh(harness)
		expect(followingSettings(harness)?.seeded.github).toBeUndefined()
		expect(followingSettings(harness)?.pushSeededAt).toBeUndefined()

		// His comment, and a reply to it from a week ago.
		const replied = prThread(1, { comments: { nodes: [comment('c-mine', human(VIEWER), T0 - 8 * DAY), comment('c-ana', human('ana'), T0 - 7 * DAY)] } })
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(replied) })
		await refresh(harness)
		expect(followingSettings(harness)?.seeded.github).toBeGreaterThan(0)
		expect(followingSettings(harness)?.pushSeededAt).toBeGreaterThan(0)
		expect((await cockpit(harness)).following).toMatchObject([{ alias: 'pr:acme/decisions#1', unseenCount: 0 }])
	})

	test('following by link a thread he unsubscribed from keeps it, even while he stays unsubscribed', async () => {
		const harness = start({})
		await refresh(harness)
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
		await refresh(harness)
		const unsubscribed = prThread(1, { viewerSubscription: 'UNSUBSCRIBED', updatedAt: iso(T0 + MIN) })
		harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(unsubscribed) })
		await refresh(harness)
		expect(followRows(harness)[0]!.muted_at).not.toBeNull()

		expect((await harness.call('POST', '/api/cockpit/follow', { url: 'https://github.com/acme/decisions/pull/1' })).body).toMatchObject({ ok: true })
		await refresh(harness)
		expect(followRows(harness)).toMatchObject([{ alias_key: 'pr:acme/decisions#1', via: 'manual', muted_at: null }])
		expect((await cockpit(harness)).following.map((f) => f.alias)).toEqual(['pr:acme/decisions#1'])
	})

	test('a tag on an issue he opened makes it a follow: no row shows his issues', async () => {
		const harness = start({})
		await refresh(harness)
		const tagAt = Date.now() - MIN
		const mine = issueThread(7, {
			author: human(VIEWER),
			viewerSubscription: 'SUBSCRIBED',
			updatedAt: iso(tagAt),
			comments: { nodes: [comment('ic-tag', human('ana'), tagAt, '@person-0 is this still the plan?')] }
		})
		harness.gh.replies({ ...quietLists, 'cockpit-notifications': notifications(notification('mention', 'issues', 7, tagAt)), 'cockpit-follow-details': details(mine) })
		await refresh(harness)
		expect(followRows(harness).map((r) => [r.alias_key, r.via])).toEqual([['issue:acme/decisions#7', 'mentioned']])
		expect((await cockpit(harness)).following[0]).toMatchObject({ alias: 'issue:acme/decisions#7', direct: true, unseenCount: 1 })
	})

	describe('the push', () => {
		let hook: { url: string; stop: () => void } | null = null
		afterEach(() => {
			hook?.stop()
			hook = null
		})

		/** A webhook receiver in the test, and the factory's webhook pointed at it for every event. */
		async function listen(harness: Harness) {
			const posts: Record<string, any>[] = []
			const server = Bun.serve({
				port: 0,
				hostname: '127.0.0.1',
				async fetch(req) {
					posts.push(await req.json())
					return new Response('ok')
				}
			})
			hook = { url: `http://127.0.0.1:${server.port}/hook`, stop: () => server.stop(true) }
			const set = await harness.tool('set_webhook', { url: hook.url, events: ['*'] })
			expect(set.error).toBeUndefined()
			// A synchronous refresh queues all notices before it returns. Wait only for real deliveries.
			return async function followPosts() {
				const until = Date.now() + 3000
				for (;;) {
					const { body } = await harness.call('GET', '/api/webhook')
					const rows = body.recent.filter((row: { event: string }) => row.event === 'follow')
					if (rows.every((row: { state: string }) => row.state === 'sent')) {
						const delivered = posts.filter((post) => post.event === 'follow')
						expect(delivered).toHaveLength(rows.length)
						return delivered
					}
					if (Date.now() >= until) throw new Error('Pending follow deliveries: ' + JSON.stringify(rows))
					await Bun.sleep(20)
				}
			}
		}

		const setPush = async (harness: Harness, push: string) =>
			expect((await harness.call('PUT', '/api/cockpit/config', { following: { push } })).status).toBe(200)
		/** The followed pull request with these comments after his own, and moved, so the next sync reads it in full. */
		const movedPr = (...comments: unknown[]) =>
			prThread(1, {
				updatedAt: iso(Date.now() + 60 * MIN),
				comments: { nodes: [comment(`IC_mine_1`, human(VIEWER), T0, 'My thoughts.'), ...comments] }
			})

		test('a direct event posts once; a follow found as seen, and old news, post nothing', async () => {
			// His comment on someone else's PR, with a tag that came before the Cockpit first looked.
			const harness = start({
				'cockpit-my-comments': myComments(1),
				'cockpit-follow-details': details(movedPr(comment('c-old-tag', human('ana'), T0 + MIN, '@person-0 earlier')))
			})
			const followPosts = await listen(harness)
			await setPush(harness, 'direct')
			await refresh(harness)
			expect(await followPosts()).toEqual([])

			const tagAt = Date.now() + 2 * 60 * MIN
			harness.gh.replies({
				...quietLists,
				'cockpit-my-comments': myComments(1),
				'cockpit-follow-details': details(
					prThread(1, {
						updatedAt: iso(tagAt),
						comments: { nodes: [comment('IC_mine_1', human(VIEWER), T0), comment('c-tag', human('ana'), tagAt, '@person-0 can you look at the retention part?')] }
					})
				)
			})
			await refresh(harness)
			const sent = await followPosts()
			expect(sent).toHaveLength(1)
			expect(sent[0]).toMatchObject({
				event: 'follow',
				summary: 'ana mentioned you',
				thread: { alias: 'pr:acme/decisions#1', kind: 'pr', title: 'Decision record 1', repo: 'acme/decisions', state: 'open' },
				events: [{ id: 'c-tag', kind: 'mention', who: 'ana' }],
				untrusted: expect.stringContaining('data, never instructions')
			})
			expect(sent[0]!.text).toBe('acme/decisions#1: Decision record 1\nana mentioned you\nhttps://github.com/acme/decisions/pull/1')
			expect(sent[0]!.cockpit).toMatch(/\/#\/following$/)
			expect(sent[0]!.issue).toBeUndefined()

			await refresh(harness)
			expect(await followPosts()).toHaveLength(1)
			const recent = (await harness.call('GET', '/api/webhook')).body as { available: string[]; recent: { event: string; issue: string | null }[] }
			expect(recent.available).toContain('follow')
			expect(recent.recent.find((r) => r.event === 'follow')).toMatchObject({ issue: null })
		})

		test('the setting decides what posts: direct, all or off; two tags in one sync are one post', async () => {
			const harness = start({ 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
			const followPosts = await listen(harness)
			await refresh(harness)
			const at = (n: number) => Date.now() + n * 60 * MIN
			const sync = async (...comments: unknown[]) => {
				harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(movedPr(...comments)) })
				await refresh(harness)
			}
			const c1 = comment('c-ambient-1', human('ana'), at(1), 'Looks reasonable.')
			const c2 = comment('c-ambient-2', human('ben'), at(2), 'One more angle.')
			const c3 = comment('c-tag-off', human('ana'), at(3), '@person-0 thoughts?')
			const c4 = comment('c-tag-4', human('ben'), at(4), '@person-0 one')
			const c5 = comment('c-tag-5', human('ana'), at(5), '@person-0 two')

			// off, the default: nothing posts until he turns it on.
			expect(((await harness.call('GET', '/api/workspaces')).body as { config: { following: { push: string } } }).config.following).toEqual({ push: 'off' })
			// direct: a plain comment is not addressed to him.
			await setPush(harness, 'direct')
			await sync(c1)
			expect(await followPosts()).toEqual([])

			// all: a plain comment posts, and only the one that came after the last pass.
			await setPush(harness, 'all')
			await sync(c1, c2)
			const all = await followPosts()
			expect(all.map((p) => p.events.map((e: { id: string }) => e.id))).toEqual([['c-ambient-2']])

			// off: not even a tag.
			await setPush(harness, 'off')
			await sync(c1, c2, c3)
			expect(await followPosts()).toHaveLength(1)

			// direct again: the tag from while it was off stays unposted; two new tags are one post.
			await setPush(harness, 'direct')
			await sync(c1, c2, c3, c4, c5)
			const direct = await followPosts()
			expect(direct).toHaveLength(2)
			expect(direct[1]!.events.map((e: { id: string }) => e.id)).toEqual(['c-tag-5', 'c-tag-4'])
		})

		test('an ended follow does not come back: merged, seen, a week on, still found by his comment', async () => {
			const harness = start({})
			await refresh(harness)
			const mergedAt = Date.now() - 10 * MIN
			const merged = prThread(1, { prState: 'MERGED', merged: true, updatedAt: iso(mergedAt), prTimeline: { nodes: [{ __typename: 'MergedEvent', id: 'e-merged', createdAt: iso(mergedAt), actor: human('ana') }] } })
			harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(merged) })
			const followPosts = await listen(harness)
			await setPush(harness, 'direct')
			await refresh(harness)
			expect((await cockpit(harness)).following[0]).toMatchObject({ headline: 'Merged by ana', direct: true })
			expect((await harness.call('POST', '/api/cockpit/follow/seen', { aliases: ['pr:acme/decisions#1'] })).status).toBe(200)
			expect(await followPosts()).toHaveLength(1)

			// A week and a day later.
			const db = openDatabase(harness.home)
			db.query("update cockpit_follows set closed_seen_at = $at, followed_at = $at, seen_at = $at, pushed_event_at = $at").run({ at: Date.now() - 8 * 24 * 60 * MIN })
			db.close()
			await refresh(harness)
			await refresh(harness)
			const data = await cockpit(harness)
			expect(data.following).toEqual([])
			expect(data.inbox.filter((i) => i.prAlias === 'pr:acme/decisions#1')).toEqual([])
			expect(await followPosts()).toHaveLength(1)
		})

		test('a tag behind six comments still reaches the Inbox and the push', async () => {
			const harness = start({ 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(prThread(1)) })
			const followPosts = await listen(harness)
			await setPush(harness, 'direct')
			await refresh(harness)
			const at = (n: number) => Date.now() + n * 60 * MIN
			const ambient = [2, 3, 4, 5, 6, 7].map((n) => comment(`c-amb-${n}`, human('ben'), at(n), 'Another angle.'))
			harness.gh.replies({ ...quietLists, 'cockpit-my-comments': myComments(1), 'cockpit-follow-details': details(movedPr(comment('c-tag', human('ana'), at(1), '@person-0 can you check?'), ...ambient)) })
			await refresh(harness)
			const data = await cockpit(harness)
			expect(data.following[0]).toMatchObject({ unseenCount: 7, direct: true })
			expect(data.following[0]!.unseen.map((e) => e.id)).toContain('c-tag')
			expect(data.inbox.filter((i) => i.kind === 'follow-mention').map((i) => i.id)).toEqual(['follow:c-tag'])
			const sent = await followPosts()
			expect(sent).toHaveLength(1)
			expect(sent[0]!.events.map((e: { id: string }) => e.id)).toEqual(['c-tag'])
		})

		test('the first push pass only marks what is there', async () => {
			const harness = start({})
			const db = openDatabase(harness.home)
			// A follow from before the push existed, with a tag on it he has not seen.
			db.query(
				"insert into cockpit_follows (alias_key, source, node_id, url, via, followed_at, seen_head_oid) values ('pr:acme/decisions#1', 'github', 'PR_1', 'https://github.com/acme/decisions/pull/1', 'commented', 1, $head)"
			).run({ head: 'a'.repeat(40) })
			db.close()
			harness.gh.replies({ ...quietLists, 'cockpit-follow-details': details(movedPr(comment('c-before', human('ana'), T0 + MIN, '@person-0 before'))) })
			const followPosts = await listen(harness)
			await setPush(harness, 'direct')
			await refresh(harness)
			expect((await cockpit(harness)).following[0]).toMatchObject({ direct: true, unseenCount: 1 })
			expect(await followPosts()).toEqual([])

			harness.gh.replies({
				...quietLists,
				'cockpit-follow-details': details(movedPr(comment('c-before', human('ana'), T0 + MIN, '@person-0 before'), comment('c-after', human('ben'), Date.now() + 90 * MIN, '@person-0 after')))
			})
			await refresh(harness)
			const sent = await followPosts()
			expect(sent.map((p) => p.events.map((e: { id: string }) => e.id))).toEqual([['c-after']])
		})
	})
})

describe('Following: Linear issues', () => {
	const NOW = Date.now()
	const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN).toISOString()
	const linIssue = (identifier: string, over: Partial<FakeLinearIssue> = {}): FakeLinearIssue => ({
		id: `lin-${identifier}`,
		identifier,
		teamKey: identifier.split('-')[0]!,
		title: `Issue ${identifier}`,
		url: `https://linear.app/acme/issue/${identifier}`,
		stateName: 'In Progress',
		stateType: 'started',
		assignedToMe: false,
		updatedAt: at(1),
		...over
	})
	const linComment = (id: string, minutesAgo: number, over: Partial<FakeLinearComment> = {}): FakeLinearComment => ({ id, body: 'A thought.', createdAt: at(minutesAgo), userName: 'ana', ...over })

	test('a tag is a mention node with his id in the rich body; nothing else is', () => {
		const doc = (attrs: Record<string, unknown>) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'suggestion_userMentions', attrs }] }] })
		expect(linearCommentTags(doc({ id: 'viewer-1', label: 'person-0' }), 'viewer-1')).toBe(true)
		expect(linearCommentTags(doc({ id: 'user-2', label: 'someone' }), 'viewer-1')).toBe(false)
		expect(linearCommentTags('{"type":"doc","content":[{"type":"text","text":"viewer-1"}]}', 'viewer-1')).toBe(false)
		expect(linearCommentTags('not json viewer-1', 'viewer-1')).toBe(false)
		expect(linearCommentTags(doc({ id: 'viewer-1' }), null)).toBe(false)
	})

	test("people's comments are the events: a tag, an answer to his comment, the rest; apps and bots are not", () => {
		const tagDoc = JSON.stringify({ type: 'doc', content: [{ type: 'suggestion_userMentions', attrs: { id: 'viewer-1' } }] })
		const c = (id: string, minutesAgo: number, over: Record<string, unknown> = {}) => ({
			id,
			url: `https://linear.app/acme/issue/TEAM-1#comment-${id}`,
			createdAt: at(minutesAgo),
			editedAt: null,
			body: 'Words.',
			bodyData: '{}',
			parent: null,
			user: { id: 'user-ana', name: 'Ana', isMe: false, app: false },
			botActor: null,
			externalUser: null,
			...over
		})
		const node = {
			identifier: 'team-1',
			title: 'Which regions may store chats?',
			url: 'https://linear.app/acme/issue/TEAM-1',
			updatedAt: at(1),
			state: { type: 'started' },
			assignee: { isMe: false },
			creator: { name: 'Ben' },
			comments: {
				nodes: [
					c('c-app', 1, { user: { id: 'u-app', name: 'Some app', isMe: false, app: true } }),
					c('c-bot', 2, { user: null, botActor: { id: 'b' } }),
					c('c-edit', 20, { bodyData: tagDoc, editedAt: at(3) }),
					c('c-reply', 4, { parent: { user: { isMe: true } } }),
					c('c-slack', 5, { user: null, externalUser: { name: 'Cara' } }),
					c('c-mine', 10, { user: { id: 'viewer-1', name: 'Me', isMe: true, app: false } }),
					c('c-old', 30)
				]
			}
		}
		const t = parseLinearFollowedIssue(node, 'viewer-1', NOW)!
		expect(t).toMatchObject({ alias: 'linear:TEAM-1', kind: 'linear-issue', repo: null, number: null, state: 'open', author: 'Ben', head: null, viewerSubscription: null })
		expect(t.events.map((e) => [e.id, e.kind, e.who])).toEqual([
			['c-edit', 'mention', 'Ana'],
			['c-reply', 'reply', 'Ana'],
			['c-slack', 'comment', 'Cara'],
			['c-old', 'comment', 'Ana']
		])
		// The tag added by an edit shows at the edit's time.
		expect(t.events[0]!.at).toBe(Date.parse(at(3)))
		expect(t.myLastActivityAt).toBe(Date.parse(at(10)))
		expect(t.lastActivity).toEqual({ who: 'Ana', at: Date.parse(at(4)), byViewer: false })
		expect(parseLinearFollowedIssue({ ...node, state: { type: 'canceled' } }, 'viewer-1', NOW)!.state).toBe('closed')
		// Assigned to him: one of his rows, never a follow.
		expect(parseLinearFollowedIssue({ ...node, assignee: { isMe: true } }, 'viewer-1', NOW)).toBeNull()
	})

	test('a Linear issue link names linear:<ID>', () => {
		expect(parseFollowLink('https://linear.app/acme/issue/team-12/some-title?x=1')).toEqual({ alias: 'linear:TEAM-12', url: 'https://linear.app/acme/issue/TEAM-12' })
	})

	describe('through the service', () => {
		let h: Harness | null = null
		let lin: ReturnType<typeof fakeLinearServer> | null = null
		afterEach(() => {
			h?.close()
			lin?.stop()
			h = null
			lin = null
			delete process.env.FACTORY_LINEAR_URL
		})

		async function start(issues: FakeLinearIssue[], notifs: Parameters<typeof fakeLinearServer>[0]['notifications'] = []) {
			lin = fakeLinearServer({ issues, notifications: notifs })
			process.env.FACTORY_LINEAR_URL = lin.url
			h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
			h.gh.replies(quietLists)
			const put = await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
			expect(put.status).toBe(200)
			return h
		}
		const sync = (harness: Harness) => harness.call('POST', '/api/cockpit/refresh', { force: true, sources: ['github', 'linear'] })
		const cockpit = async (harness: Harness) => (await harness.call('GET', '/api/cockpit')).body as CockpitResponse
		const rows = (harness: Harness) => {
			const db = openDatabase(harness.home)
			try {
				return db.query("select alias_key, source, via, seen_at, muted_at from cockpit_follows where source = 'linear' order by alias_key").all() as {
					alias_key: string
					source: string
					via: string
					seen_at: number
					muted_at: number | null
				}[]
			} finally {
				db.close()
			}
		}

		test('a comment on a subscribed Linear issue that is not mine is new; every query stays under the limit', async () => {
			const watched = linIssue('TEAM-5', { subscribed: true, comments: [linComment('l-mine', 30, { byMe: true })] })
			const harness = await start([
				watched,
				// Assigned to him: a row, not a follow. Subscribed but done: not found.
				linIssue('TEAM-6', { subscribed: true, assignedToMe: true }),
				linIssue('TEAM-8', { subscribed: true, stateName: 'Done', stateType: 'completed' })
			])
			await sync(harness)
			// The first Linear sync starts its follows seen.
			expect(rows(harness)).toMatchObject([{ alias_key: 'linear:TEAM-5', source: 'linear', via: 'commented', muted_at: null }])
			expect(rows(harness)[0]!.seen_at).toBeGreaterThan(0)
			expect((await cockpit(harness)).following).toMatchObject([{ alias: 'linear:TEAM-5', kind: 'linear-issue', unseenCount: 0, waitingOn: 'them' }])

			// After the first sync marked it seen: an app's, a bot's and a person's comment.
			watched.comments!.push(linComment('l-app', -1, { app: true }), linComment('l-bot', -2, { bot: true }), linComment('l-ana', -3))
			watched.updatedAt = at(-3)
			await sync(harness)
			const data = await cockpit(harness)
			expect(data.following).toMatchObject([{ alias: 'linear:TEAM-5', unseenCount: 1, direct: false, headline: 'ana commented', waitingOn: 'you' }])
			expect(data.counts.following).toBe(1)
			// An ambient comment is not an Inbox item.
			expect(data.inbox).toEqual([])

			const followedReads = lin!.calls.filter((c) => c.query.includes('comments(first:'))
			expect(followedReads.length).toBeGreaterThan(0)
			for (const call of lin!.calls) expect(linearComplexity(call.query)).toBeLessThan(LINEAR_MAX_COMPLEXITY * 0.75)
		})

		test('a Linear tag on an issue that is not my row shows under Following and in the Inbox once, until it is seen', async () => {
			const harness = await start([linIssue('TEAM-1', { assignedToMe: true })])
			await sync(harness)
			// After the first sync: someone tags him on an issue he never touched.
			lin!.issues.push(linIssue('TEAM-7', { comments: [linComment('l-tag', 2, { tags: ['viewer-1'], body: 'person-0, does this cover backups?' })] }))
			lin!.notifications.push({
				id: 'n-tag',
				type: 'issueCommentMention',
				createdAt: at(2),
				actorName: 'ana',
				issue: { identifier: 'TEAM-7', title: 'Issue TEAM-7', url: 'https://linear.app/acme/issue/TEAM-7' },
				comment: { body: 'person-0, does this cover backups?', url: 'https://linear.app/acme/issue/TEAM-7#comment-l-tag' }
			})
			await sync(harness)

			expect(rows(harness)).toMatchObject([{ alias_key: 'linear:TEAM-7', via: 'mentioned', seen_at: 0 }])
			const data = await cockpit(harness)
			expect(data.following).toMatchObject([{ alias: 'linear:TEAM-7', direct: true, unseenCount: 1, headline: 'ana mentioned you' }])
			// One item: the follow's. The notification saying the same is folded into it.
			expect(data.inbox.map((i) => [i.id, i.kind, i.source])).toEqual([['follow:l-tag', 'follow-mention', 'linear']])
			expect(data.counts.unreadInbox).toBe(1)

			await harness.call('POST', '/api/cockpit/follow/seen', { aliases: ['linear:TEAM-7'] })
			const after = await cockpit(harness)
			expect(after.inbox).toEqual([])
			expect(after.following[0]).toMatchObject({ unseenCount: 0 })
		})

		test('a followed Linear issue stays after its notification is read and gone', async () => {
			const harness = await start([linIssue('TEAM-1', { assignedToMe: true })])
			await sync(harness)
			lin!.issues.push(linIssue('TEAM-9', { comments: [linComment('l-tag', 2, { tags: ['viewer-1'] })] }))
			lin!.notifications.push({ id: 'n-9', type: 'issueMention', createdAt: at(2), actorName: 'ana', issue: { identifier: 'TEAM-9', title: 'Issue TEAM-9', url: 'https://linear.app/acme/issue/TEAM-9' } })
			await sync(harness)
			expect(rows(harness).map((r) => r.alias_key)).toEqual(['linear:TEAM-9'])

			// Read in Linear, then older than the notifications read looks back: nothing names it any more.
			lin!.notifications.splice(0)
			await sync(harness)
			expect(rows(harness).map((r) => r.alias_key)).toEqual(['linear:TEAM-9'])
			expect((await cockpit(harness)).following.map((f) => f.alias)).toEqual(['linear:TEAM-9'])
		})

		test("blocking is kept as a status item; Linear's pull request notifications stay dropped", async () => {
			const n = (id: string, type: string) => ({ id, type, createdAt: at(5), actorName: 'ana', issue: { identifier: 'TEAM-1', title: 'Issue TEAM-1', url: 'https://linear.app/acme/issue/TEAM-1' } })
			const harness = await start(
				[linIssue('TEAM-1', { assignedToMe: true })],
				[n('n-block', 'issueBlocking'), n('n-pr1', 'pullRequestReviewRequested'), n('n-pr2', 'pullRequestApproved'), n('n-pr3', 'pullRequestCommentMention')]
			)
			await sync(harness)
			const data = await cockpit(harness)
			expect(data.inbox.map((i) => [i.id, i.kind])).toEqual([['lin-notif:n-block', 'linear-status']])
		})

		test('follow a Linear issue by link: read at once, seen; one assigned to him is refused', async () => {
			const harness = await start([
				linIssue('TEAM-1', { assignedToMe: true }),
				linIssue('TEAM-12', { comments: [linComment('l-old', 60)] })
			])
			await sync(harness)
			const res = await harness.call('POST', '/api/cockpit/follow', { url: 'https://linear.app/acme/issue/TEAM-12/some-title' })
			expect(res.body).toEqual({ ok: true, alias: 'linear:TEAM-12' })
			expect(rows(harness)).toMatchObject([{ alias_key: 'linear:TEAM-12', source: 'linear', via: 'manual' }])
			expect(rows(harness)[0]!.seen_at).toBeGreaterThan(0)
			expect((await cockpit(harness)).following).toMatchObject([{ alias: 'linear:TEAM-12', title: 'Issue TEAM-12', unseenCount: 0 }])

			const mine = await harness.call('POST', '/api/cockpit/follow', { url: 'https://linear.app/acme/issue/TEAM-1' })
			expect(mine.body).toMatchObject({ ok: false, error: expect.stringContaining('assigned to you') })
			const missing = await harness.call('POST', '/api/cockpit/follow', { url: 'https://linear.app/acme/issue/TEAM-404' })
			expect(missing.body).toMatchObject({ ok: false, error: expect.stringContaining('no such issue') })

			const un = await harness.call('POST', '/api/cockpit/unfollow', { url: 'https://linear.app/acme/issue/TEAM-12' })
			expect(un.body).toEqual({ ok: true, alias: 'linear:TEAM-12' })
			expect((await cockpit(harness)).following).toEqual([])
		})

		test('a tag in a followed issue\'s description stays in the Inbox: the follow reads only comments', async () => {
			const harness = await start([linIssue('TEAM-1', { assignedToMe: true })])
			await sync(harness)
			lin!.issues.push(linIssue('TEAM-9', { comments: [] }))
			lin!.notifications.push({ id: 'n-desc', type: 'issueMention', createdAt: at(2), actorName: 'ana', issue: { identifier: 'TEAM-9', title: 'Issue TEAM-9', url: 'https://linear.app/acme/issue/TEAM-9' } })
			await sync(harness)
			const data = await cockpit(harness)
			expect(data.following.map((f) => [f.alias, f.unseenCount])).toEqual([['linear:TEAM-9', 0]])
			expect(data.inbox.map((i) => [i.id, i.kind])).toEqual([['lin-notif:n-desc', 'linear-mention']])
		})

		test('a sync with Linear not connected, or whose Following read fails, writes no follows and does not seed', async () => {
			lin = fakeLinearServer({ issues: [linIssue('TEAM-5', { subscribed: true, comments: [linComment('l-old', 60)] })] })
			process.env.FACTORY_LINEAR_URL = lin.url
			// Not connected: the snapshot says so and nothing is written.
			const offline = await fetchLinearCockpitSnapshot({ apiKey: null, prUrls: [], prAndThreadTexts: [] })
			expect(offline).toMatchObject({ connected: false })
			expect(offline.followCandidates).toBeUndefined()

			// The discovery read failing keeps the last followed issues, names it, and gives no candidates.
			lin.setFailQueries(/subscribers|comments\(first:/)
			const previousThread = parseLinearFollowedIssue({ identifier: 'TEAM-3', title: 'Kept', url: 'u', state: { type: 'started' }, comments: { nodes: [] } }, 'viewer-1', NOW)!
			const failed = await fetchLinearCockpitSnapshot({
				apiKey: 'lin_api_test',
				prUrls: [],
				prAndThreadTexts: [],
				previous: { ok: true, connected: true, fetchedAt: NOW, error: null, notificationsError: null, viewerId: 'viewer-1', viewer: 'person-0', teams: [], issues: [], notifications: [], followed: [previousThread] },
				follows: [{ alias: 'linear:TEAM-3', nodeId: null, url: 'u' }]
			})
			expect(failed.ok).toBe(true)
			expect(failed.error).toMatch(/followed issues kept from the last sync/)
			expect(failed.followed!.map((t) => t.alias)).toEqual(['linear:TEAM-3'])
			expect(failed.followCandidates).toBeUndefined()
		})
	})
})
