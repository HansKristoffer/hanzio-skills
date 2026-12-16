import { afterEach, describe, expect, test } from 'bun:test'
import { commitChecks } from './fixtures/ci.ts'
import type { CockpitResponse } from '../../.claude/skills/factory/app/cockpit.ts'
import { openDatabase } from '../../.claude/skills/factory/app/db.ts'
import { fakeLinearServer } from './fixtures/fake-linear.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'

describe('cockpit actions: inline Linear create/link/wrapup and inbox acks', () => {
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

	function makeEmptyT3() {
		return fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
	}

	function setupOpenAndMergedPrs(harness: Harness, opts: { includeOpen?: boolean; includeMerged?: boolean } = {}) {
		const includeOpen = opts.includeOpen !== false
		const includeMerged = opts.includeMerged !== false
		harness.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4800, resetAt: '2026-12-03T00:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: includeOpen
								? [
										{
											number: 101,
											url: 'https://github.com/acme/app/pull/101',
											title: 'Add billing retry queue',
											body: 'Synthetic PR without Linear key',
											isDraft: false,
											baseRefName: 'main',
											headRefName: 'feat/billing-retry',
											headRefOid: 'a'.repeat(40),
											additions: 12,
											deletions: 3,
											changedFiles: 2,
											createdAt: '2026-12-02T08:00:00Z',
											updatedAt: '2026-12-02T10:00:00Z',
											reviewDecision: 'APPROVED',
											mergeStateStatus: 'CLEAN',
											mergeable: 'MERGEABLE',
											isInMergeQueue: false,
											viewerCanUpdateBranch: false,
											autoMergeRequest: null,
											repository: {
												nameWithOwner: 'acme/app',
												defaultBranchRef: { name: 'main' },
												squashMergeAllowed: true,
												mergeCommitAllowed: false,
												rebaseMergeAllowed: false,
												viewerDefaultMergeMethod: 'SQUASH',
												deleteBranchOnMerge: true
											},
											commits: commitChecks(),
											reviewRequests: { nodes: [] },
											latestOpinionatedReviews: {
												nodes: [
													{
														state: 'APPROVED',
														submittedAt: '2026-12-02T09:50:00Z',
														author: { login: 'person-1', __typename: 'User' }
													}
												]
											},
											reviews: {
												nodes: [
													{
														id: 'rev-101',
														state: 'APPROVED',
														body: 'Looks clean, ready to ship!',
														submittedAt: '2026-12-02T09:50:00Z',
														url: 'https://github.com/acme/app/pull/101#pullrequestreview-101',
														author: { login: 'person-1', __typename: 'User' },
														comments: { totalCount: 0 }
													}
												]
											},
											reviewThreads: { nodes: [] }
										}
									]
								: []
						}
					}
				}
			},
			'cockpit-merged': {
				out: {
					data: {
						rateLimit: { cost: 1, remaining: 4799, resetAt: '2026-12-03T00:00:00Z' },
						search: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: includeMerged
								? [
										{
											number: 99,
											url: 'https://github.com/acme/app/pull/99',
											title: 'Ship TEAM-42 invoice guard',
											body: '',
											baseRefName: 'main',
											headRefName: 'feat/team-42',
											headRefOid: 'b'.repeat(40),
											createdAt: '2026-12-01T08:00:00Z',
											updatedAt: '2026-12-02T09:00:00Z',
											mergedAt: '2026-12-02T09:00:00Z',
											repository: { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } }
										}
									]
								: []
						}
					}
				}
			},
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4798 }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4797 }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4796 }, search: { issueCount: 0, nodes: [] } } } }
		})
	}

	test('linear/create creates issue, links PRs with partial linkErrors, clears Missing Linear, and preserves key on 403', async () => {
		lin = fakeLinearServer({
			failLinkUrls: ['https://github.com/acme/app/pull/102'],
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Invoice guard',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			]
		})
		t3 = makeEmptyT3()
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		const ws = await h.call('POST', '/api/workspaces', {
			name: 'Core',
			repos: ['acme/app'],
			linearTeams: ['TEAM'],
			requireLinearOnPr: true,
			requireReviewToMerge: true,
			standupTime: '09:40',
			standupTimezone: 'Europe/Copenhagen'
		})
		setupOpenAndMergedPrs(h)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		// Initially PR #101 is flagged missingLinear: 'required'.
		const before = (await h.call('GET', `/api/cockpit?scope=ws:${ws.body.id}`)).body as CockpitResponse
		const missingBefore = before.buckets.react.find((w) => w.prs.some((p) => p.number === 101))
		expect(missingBefore?.missingLinear).toBe('required')

		// Read-only key returns HTTP 403 and does NOT clear or invalidate stored Linear key.
		lin.setReadOnly(true)
		const denied = await h.call('POST', '/api/cockpit/linear/create', {
			teamKey: 'TEAM',
			title: 'Billing retry queue',
			prUrls: ['https://github.com/acme/app/pull/101']
		})
		expect(denied.status).toBe(403)
		expect(String(denied.body.error)).toContain('read-only')
		const linearStatus = await h.call('GET', '/api/intake')
		expect(linearStatus.body.linear.connected).toBe(true)

		// Writable key creates issue AND reports partial linkErrors without losing created issue.
		lin.setReadOnly(false)
		const created = await h.call('POST', '/api/cockpit/linear/create', {
			teamKey: 'TEAM',
			title: 'Billing retry queue',
			assignToMe: true,
			prUrls: ['https://github.com/acme/app/pull/101', 'https://github.com/acme/app/pull/102']
		})
		expect(created.status).toBe(200)
		expect(created.body.issue.identifier).toMatch(/^TEAM-\d+$/)
		expect(created.body.linked).toEqual(['https://github.com/acme/app/pull/101'])
		expect(created.body.linkErrors).toHaveLength(1)
		expect(created.body.linkErrors[0].url).toBe('https://github.com/acme/app/pull/102')

		// Missing Linear clears immediately in Cockpit without waiting for another poll.
		const after = (await h.call('GET', `/api/cockpit?scope=ws:${ws.body.id}`)).body as CockpitResponse
		const joined = after.buckets.react.find((w) => w.prs.some((p) => p.number === 101))
		expect(joined?.linear?.identifier).toBe(created.body.issue.identifier)
		expect(joined?.missingLinear).toBeNull()
	})

	test('linear/link attaches existing ticket and linear/wrapup picks lowest-position completed state & persists alias acks', async () => {
		lin = fakeLinearServer({
			teams: [
				{
					id: 'team-1',
					key: 'TEAM',
					name: 'Core',
					states: [
						{ id: 'st-prog', name: 'In Progress', type: 'started', position: 1 },
						// Deliberately unsorted so lowest position must be selected rather than first in array.
						{ id: 'st-rel', name: 'Released', type: 'completed', position: 5 },
						{ id: 'st-done', name: 'Done', type: 'completed', position: 1 }
					]
				}
			],
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Invoice guard',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				},
				{
					id: 'lin-77',
					identifier: 'TEAM-77',
					teamKey: 'TEAM',
					title: 'Retry worker',
					url: 'https://linear.app/acme/issue/TEAM-77',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			]
		})
		t3 = makeEmptyT3()
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		setupOpenAndMergedPrs(h)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		// Link existing TEAM-77 to PR #101.
		const linked = await h.call('POST', '/api/cockpit/linear/link', {
			identifier: 'TEAM-77',
			prUrls: ['https://github.com/acme/app/pull/101']
		})
		expect(linked.status).toBe(200)
		expect(linked.body.linked).toEqual(['https://github.com/acme/app/pull/101'])
		const viewAfterLink = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		const linkedItem = viewAfterLink.buckets.react.find((w) => w.prs.some((p) => p.number === 101))
		expect(linkedItem?.linear?.identifier).toBe('TEAM-77')
		expect(linkedItem?.prs.find((p) => p.number === 101)?.size).toEqual({ additions: 12, deletions: 3, changedFiles: 2 })

		// Wrap up merged PR #99 / TEAM-42 -> comments + picks lowest-position completed state ('Done', NOT 'Released').
		const wrapupBefore = viewAfterLink.buckets.wrapup.find((w) => w.key === 'linear:TEAM-42')
		expect(wrapupBefore).toBeDefined()
		const wrapped = await h.call('POST', '/api/cockpit/linear/wrapup', {
			identifier: 'TEAM-42',
			aliases: wrapupBefore!.aliases,
			comment: 'Merged and verified.',
			markDone: true
		})
		expect(wrapped.status).toBe(200)
		expect(wrapped.body.commentPosted).toBe(true)
		expect(wrapped.body.stateName).toBe('Done')

		// Item is cleared from wrapup bucket and survives even if Linear state were reverted (alias ack stored).
		const afterWrap = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(afterWrap.buckets.wrapup.some((w) => w.key === 'linear:TEAM-42')).toBe(false)
		expect(lin.issues.find((i) => i.identifier === 'TEAM-42')?.stateName).toBe('Done')
	})

	test('inbox/ack rejects empty ids, syncs Linear readAt with 403 graceful fallback, and prunes closed-PR acks after refresh', async () => {
		const now = Date.now()
		lin = fakeLinearServer({
			issues: [
				{
					id: 'lin-42',
					identifier: 'TEAM-42',
					teamKey: 'TEAM',
					title: 'Invoice guard',
					url: 'https://linear.app/acme/issue/TEAM-42',
					stateName: 'In Progress',
					stateType: 'started',
					assignedToMe: true
				}
			],
			notifications: [
				{
					id: 'n-1',
					type: 'issueCommentMention',
					createdAt: new Date(now - 3_600_000).toISOString(),
					actorName: 'person-2',
					issue: { identifier: 'TEAM-42', title: 'Invoice guard', url: 'https://linear.app/acme/issue/TEAM-42' },
					comment: { body: 'Can we check edge case?', url: 'https://linear.app/acme/issue/TEAM-42#c1' }
				},
				{
					id: 'n-2',
					type: 'issueMention',
					createdAt: new Date(now - 3_000_000).toISOString(),
					actorName: 'person-3',
					issue: { identifier: 'TEAM-42', title: 'Invoice guard', url: 'https://linear.app/acme/issue/TEAM-42' },
					comment: { body: 'FYI', url: 'https://linear.app/acme/issue/TEAM-42#c2' }
				}
			]
		})
		t3 = makeEmptyT3()
		process.env.FACTORY_LINEAR_URL = lin.url
		process.env.FACTORY_T3_URL = t3.url

		h = setup({ t3Events: false, cockpitManualCooldownMs: 0 })
		await h.call('PUT', '/api/intake/linear', { apiKey: 'lin_api_test' })
		setupOpenAndMergedPrs(h)
		await h.call('POST', '/api/cockpit/refresh', { force: true })

		// Reject empty ids (no blind markAll).
		const bad = await h.call('POST', '/api/cockpit/inbox/ack', { ids: [] })
		expect(bad.status).toBe(400)

		const before = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(before.inbox.map((i) => i.id).sort()).toEqual(['gh-rev:rev-101', 'lin-notif:n-1', 'lin-notif:n-2'])

		// Ack GitHub approval-with-comment + Linear n-1 with writable key.
		const ack1 = await h.call('POST', '/api/cockpit/inbox/ack', {
			ids: ['gh-rev:rev-101', 'lin-notif:n-1'],
			linearNotificationIds: ['n-1']
		})
		expect(ack1.status).toBe(200)
		expect(ack1.body.linearSynced).toBe(1)
		expect(ack1.body.linearError).toBeUndefined()
		expect(lin.notifications.find((n) => n.id === 'n-1')?.readAt).toBeTruthy()

		// Ack Linear n-2 while key is read-only -> local ack still succeeds, returns linearError.
		lin.setReadOnly(true)
		const ack2 = await h.call('POST', '/api/cockpit/inbox/ack', {
			ids: ['lin-notif:n-2'],
			linearNotificationIds: ['n-2']
		})
		expect(ack2.status).toBe(200)
		expect(ack2.body.ok).toBe(true)
		expect(ack2.body.linearSynced).toBe(0)
		expect(String(ack2.body.linearError)).toContain('read-only')

		const afterAck = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(afterAck.inbox).toHaveLength(0)

		// Verify gh-rev:rev-101 row exists with pr_alias = pr:acme/app#101, then simulate PR #101 leaving open+72h window -> pruned!
		const db = openDatabase(h.home)
		try {
			const rowsBefore = db.query(`select item_id, pr_alias from cockpit_acks where item_id = 'gh-rev:rev-101'`).all() as {
				item_id: string
				pr_alias: string | null
			}[]
			expect(rowsBefore).toEqual([{ item_id: 'gh-rev:rev-101', pr_alias: 'pr:acme/app#101' }])

			setupOpenAndMergedPrs(h, { includeOpen: false, includeMerged: false })
			await h.call('POST', '/api/cockpit/refresh', { sources: ['github'], force: true })
			const rowsAfter = db.query(`select item_id from cockpit_acks where item_id = 'gh-rev:rev-101'`).all()
			expect(rowsAfter).toHaveLength(0)
		} finally {
			db.close()
		}
	})
})
