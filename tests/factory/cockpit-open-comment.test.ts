import { describe, expect, test } from 'bun:test'
import { prAliasOf } from '../../.claude/skills/factory/app/cockpit.ts'
import { joinCockpit } from './fixtures/cockpit.ts'
import { parseOpenPrNode, type CockpitPr } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import type { Workspace } from '../../.claude/skills/factory/app/workspaces.ts'

const NOW = Date.parse('2026-12-04T11:00:00Z')

const WS: Workspace = {
	id: 'ws_11223344',
	name: 'Core Workspace',
	repos: ['acme/app'],
	linearTeams: ['TEAM'],
	requireLinearOnPr: false,
	requireReviewToMerge: true,
	standupTime: '09:40',
	standupTimezone: 'Europe/Copenhagen'
}

const user = (login: string) => ({ login, __typename: 'User' })

function prNode(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'PR_node',
		number: 202,
		url: 'https://github.com/acme/app/pull/202',
		title: 'TEAM-7 add the request',
		body: '',
		isDraft: false,
		headRefName: 'feat/request',
		baseRefName: 'feat/base',
		headRefOid: 'b'.repeat(40),
		createdAt: '2026-12-01T09:00:00Z',
		updatedAt: '2026-12-04T10:43:31Z',
		reviewDecision: 'APPROVED',
		mergeStateStatus: 'CLEAN',
		mergeable: 'MERGEABLE',
		repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' }, squashMergeAllowed: true, viewerDefaultMergeMethod: 'SQUASH' },
		commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
		latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-12-04T10:43:31Z', author: user('person-1') }] },
		reviews: {
			nodes: [
				{ id: 'PRR_lgtm', url: 'https://github.com/acme/app/pull/202#pullrequestreview-1', state: 'APPROVED', submittedAt: '2026-12-04T10:43:31Z', body: 'LGTM! 🚀', author: user('person-1'), comments: { totalCount: 1 } }
			]
		},
		reviewRequests: { nodes: [] },
		reviewThreads: {
			nodes: [
				{ isResolved: false, isOutdated: false, comments: { nodes: [{ author: user('person-1'), body: '**nit**: the hook name reads oddly', createdAt: '2026-12-04T10:43:19Z', url: 'https://github.com/acme/app/pull/202#discussion_r9' }] } },
				// Answered by him last, resolved, or on old code: none of these wait on him.
				{ isResolved: false, isOutdated: false, comments: { nodes: [{ author: user('person-0'), body: 'Done', createdAt: '2026-12-04T10:50:00Z', url: 'https://github.com/acme/app/pull/202#discussion_r8' }] } },
				{ isResolved: true, isOutdated: false, comments: { nodes: [{ author: user('person-2'), body: 'Later one, resolved', createdAt: '2026-12-04T10:55:00Z', url: 'https://github.com/acme/app/pull/202#discussion_r7' }] } },
				{ isResolved: false, isOutdated: true, comments: { nodes: [{ author: user('person-2'), body: 'Later one, outdated', createdAt: '2026-12-04T10:56:00Z', url: 'https://github.com/acme/app/pull/202#discussion_r6' }] } }
			]
		},
		comments: { nodes: [] },
		...over
	}
}

function join(openPrs: CockpitPr[], acked: string[]) {
	return joinCockpit({
		scope: { kind: 'workspace', id: WS.id },
		workspaces: [WS],
		github: {
			ok: true,
			fetchedAt: NOW,
			error: null,
			login: 'person-0',
			rateRemaining: 4500,
			rateResetAt: null,
			reviewsTruncated: false,
			openPrs,
			mergedPrs: [],
			mentions: [],
			reviewsGiven: [],
			reviewHits: []
		},
		linear: null,
		t3: null,
		factoryIssues: [],
		reviewSkips: new Set(),
		unconfiguredReviewRepos: [],
		ackedIds: new Set(acked),
		snoozes: [],
		agentgate: null,
		digestEnabled: false,
		cold: false,
		refreshing: false,
		now: NOW
	})
}

describe('an approval that came with an inline comment', () => {
	test('the approval note says it has an inline comment, and the open thread is the newest one waiting on him', () => {
		const pr = parseOpenPrNode(prNode(), 'person-0', ['TEAM'])
		expect(pr.approvalComments.map((a) => a.excerpt)).toEqual(['LGTM! 🚀 · 1 inline comment'])
		expect(pr.unresolvedHumanThreads).toBe(1)
		expect(pr.latestOpenThread).toEqual({
			who: 'person-1',
			at: Date.parse('2026-12-04T10:43:19Z'),
			excerpt: '**nit**: the hook name reads oddly',
			url: 'https://github.com/acme/app/pull/202#discussion_r9'
		})
	})

	test('an approval with only inline comments still gets a note', () => {
		const node = prNode()
		;(node.reviews as { nodes: Record<string, unknown>[] }).nodes[0]!.body = ''
		expect(parseOpenPrNode(node, 'person-0', ['TEAM']).approvalComments.map((a) => a.excerpt)).toEqual(['1 inline comment'])
	})

	test('after Mark read, a row stacked on another row\'s PR says which comment still waits on a reply', () => {
		const base = parseOpenPrNode(
			prNode({ id: 'PR_base', number: 201, url: 'https://github.com/acme/app/pull/201', title: 'TEAM-6 the base on its own row', headRefName: 'feat/base', baseRefName: 'main', reviews: { nodes: [] }, reviewThreads: { nodes: [] } }),
			'person-0',
			['TEAM']
		)
		const head = parseOpenPrNode(prNode(), 'person-0', ['TEAM'])
		const rowOf = (res: ReturnType<typeof join>) => Object.values(res.buckets).flat().find((w) => w.aliases.includes(prAliasOf('acme/app', 202)))!

		const unread = rowOf(join([base, head], []))
		expect(unread.nextStep).toBe('Read approval comment')
		expect(unread.unreadUpdates.map((u) => u.excerpt)).toEqual(['LGTM! 🚀 · 1 inline comment'])

		expect(unread.stackedOn?.number).toBe(201)

		const read = rowOf(join([base, head], ['gh-rev:PRR_lgtm']))
		expect(read.unreadUpdates).toEqual([])
		expect(read.reasons).toContain('unresolved-comments')
		expect(read.nextStep).toBe('Reply to review comments')
		expect(read.openComment).toEqual({
			prNumber: 202,
			who: 'person-1',
			at: Date.parse('2026-12-04T10:43:19Z'),
			excerpt: '**nit**: the hook name reads oddly',
			url: 'https://github.com/acme/app/pull/202#discussion_r9'
		})
	})
})
