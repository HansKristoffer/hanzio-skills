// The review pipeline's GitHub reads and pending-review writes, against the fake `gh` answering with
// fixtures recorded from a real repository (fixtures/record-gh.ts --reviews).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	deletePendingReview,
	onlyMergeCommits,
	reviewById,
	reviewState,
	searchReviewRequests,
	searchTeamReviewRequests,
	submitPendingReview
} from '../../.claude/skills/factory/app/gh.ts'
import { FAKE_GH, tempDir } from './fixtures/harness.ts'

const PR = 'https://github.com/acme/api/pull/11019'
const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'gh', `${name}.json`), 'utf8'))

let dir: string
beforeEach(() => {
	dir = tempDir('gh-reviews-')
	writeFileSync(join(dir, 'gh.log'), '')
	process.env.FACTORY_GH = FAKE_GH
	process.env.FAKE_GH_LOG = join(dir, 'gh.log')
	process.env.FAKE_GH_REPLY = join(dir, 'reply.json')
	delete process.env.FAKE_GH_PR
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const replies = (value: Record<string, { code?: number; out?: unknown; err?: string }>) => writeFileSync(join(dir, 'reply.json'), JSON.stringify(value))
const calls = () =>
	readFileSync(join(dir, 'gh.log'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line).args as string[])

test('the searches parse PRs asking a user or a team, each sending its own qualifier', async () => {
	// The direct search came back empty when recorded; one reply serves both queries anyway.
	replies({ 'search-reviews': { out: fixture('reviews-search').teams['team-1'] } })

	const direct = await searchReviewRequests('Acme/API', 'person-2')
	const team = await searchTeamReviewRequests('Acme/API', 'platform-team')

	expect(direct).toEqual(team)
	expect(direct).toHaveLength(26)
	expect(direct[0]).toEqual({
		repo: 'acme/api',
		number: 11019,
		title: 'title ID_1',
		url: PR,
		createdAt: '2026-12-01T11:35:10Z',
		updatedAt: '2026-12-01T11:50:06Z',
		isDraft: false,
		head: 'ccccccccccccccccccccccccccccccccccccccc2',
		author: 'person-1',
		requested: [{ team: 'team-1' }, { login: 'person-2' }, { login: 'person-3' }, { login: 'person-4' }]
	})
	const queries = calls().map((args) => args.find((a) => a.startsWith('q=')))
	expect(queries).toEqual([
		'q=is:pr is:open draft:false repo:Acme/API user-review-requested:person-2',
		'q=is:pr is:open draft:false repo:Acme/API team-review-requested:Acme/platform-team'
	])
})

test('searchReviewRequests preserves reviewDecision when present and omits it when absent', async () => {
	replies({
		'search-reviews': {
			out: {
				data: {
					search: {
						nodes: [
							{
								number: 1,
								title: 'Approved PR',
								url: 'https://github.com/acme/api/pull/1',
								createdAt: '2026-12-01T12:00:00Z',
								updatedAt: '2026-12-01T12:00:00Z',
								isDraft: false,
								headRefOid: 'a'.repeat(40),
								reviewDecision: 'APPROVED',
								author: { login: 'alice' },
								reviewRequests: { nodes: [] }
							},
							{
								number: 2,
								title: 'Unprotected PR',
								url: 'https://github.com/acme/api/pull/2',
								createdAt: '2026-12-01T12:00:00Z',
								updatedAt: '2026-12-01T12:00:00Z',
								isDraft: false,
								headRefOid: 'b'.repeat(40),
								reviewDecision: null,
								author: { login: 'bob' },
								reviewRequests: { nodes: [] }
							}
						]
					}
				}
			}
		}
	})
	const found = await searchReviewRequests('acme/api', 'person-2')
	expect(found.map((f) => [f.number, f.reviewDecision])).toEqual([
		[1, 'APPROVED'],
		[2, undefined]
	])
	expect('reviewDecision' in found[1]!).toBe(false)
})

test('reviewById reads a review, calls a 404 missing and throws on any other failure', async () => {
	replies({ 'review-by-id': { out: { state: 'COMMENTED', submitted_at: '2026-12-01T12:00:00Z', user: { login: 'person-2' } } } })
	expect(await reviewById(PR, 77)).toEqual({ missing: false, state: 'COMMENTED', submittedAt: '2026-12-01T12:00:00Z', login: 'person-2' })
	expect(calls()[0]).toEqual(['api', 'repos/acme/api/pulls/11019/reviews/77'])

	// A pending review has no submitted_at.
	replies({ 'review-by-id': { out: { state: 'PENDING', user: { login: 'person-2' } } } })
	expect(await reviewById(PR, 77)).toEqual({ missing: false, state: 'PENDING', submittedAt: null, login: 'person-2' })

	// What `gh api` prints for a pending review read under another login.
	replies({ 'review-by-id': { code: 1, out: '{"message":"Not Found"}', err: 'gh: Not Found (HTTP 404)' } })
	expect(await reviewById(PR, 77)).toEqual({ missing: true })

	replies({ 'review-by-id': { code: 1, err: 'gh: Bad credentials (HTTP 401)' } })
	await expect(reviewById(PR, 77)).rejects.toThrow('HTTP 401')
})

test('reviewState gives the head, who is asked now and every request oldest first', async () => {
	replies({ 'review-state': { out: fixture('reviews-state') } })

	const state = await reviewState(PR)

	expect(state.state).toBe('OPEN')
	expect(state.head).toBe('ccccccccccccccccccccccccccccccccccccccc2')
	expect(state.requested).toEqual([{ team: 'team-1' }, { login: 'person-2' }, { login: 'person-3' }, { login: 'person-4' }])
	expect(state.requests.slice(0, 2)).toEqual([
		{ at: '2026-12-01T11:35:11Z', reviewer: { team: 'team-4' } },
		{ at: '2026-12-01T11:35:11Z', reviewer: { login: 'person-5' } }
	])
	const times = state.requests.map((request) => request.at)
	expect(times).toEqual([...times].sort())
	expect(calls()[0]).toContain('pr=11019')
})

test('onlyMergeCommits holds only when every new commit has two parents', async () => {
	replies({ 'review-compare': { out: { status: 'ahead', total_commits: 2, parents: [2, 2] } } })
	expect(await onlyMergeCommits(PR, 'aaa', 'bbb')).toBe(true)
	expect(calls()[0]![1]).toBe('repos/acme/api/compare/aaa...bbb')

	replies({ 'review-compare': { out: { status: 'ahead', total_commits: 3, parents: [2, 1, 2] } } })
	expect(await onlyMergeCommits(PR, 'aaa', 'bbb')).toBe(false)
})

test('submitting and deleting a pending review send the method, path and event GitHub expects', async () => {
	replies({ 'review-events': { out: { html_url: `${PR}#pullrequestreview-77`, submitted_at: '2026-12-01T12:00:00Z' } } })
	expect(await submitPendingReview(PR, 77, 'REQUEST_CHANGES')).toEqual({ url: `${PR}#pullrequestreview-77`, submittedAt: '2026-12-01T12:00:00Z' })

	await deletePendingReview(PR, 78)

	expect(calls()).toEqual([
		['api', '-X', 'POST', 'repos/acme/api/pulls/11019/reviews/77/events', '-f', 'event=REQUEST_CHANGES'],
		['api', '-X', 'DELETE', 'repos/acme/api/pulls/11019/reviews/78']
	])
})
