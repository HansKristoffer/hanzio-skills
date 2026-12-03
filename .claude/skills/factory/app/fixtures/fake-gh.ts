#!/usr/bin/env bun
// A stand-in for GitHub's `gh` in tests. It records each call (arguments and stdin) as a JSON line in
// FAKE_GH_LOG. Reads are answered from FAKE_GH_PR, a RawPr as `readPr` returns it (paged as `--paginate
// --slurp` pages them); anything else from FAKE_GH_REPLY: { <key>: { code?, out?, err? } }, err going to stderr.
// A `<key> <api path>` entry answers that path alone.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const stdin = args.includes('-') ? await Bun.stdin.text() : null
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args, stdin })}\n`)

const read = (path?: string) => (path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
const pr = read(process.env.FAKE_GH_PR) as Record<string, any> | null
const replies = (read(process.env.FAKE_GH_REPLY) ?? {}) as Record<string, { code?: number; out?: unknown; err?: string }>

const query = args.find((a) => a.startsWith('query=')) ?? ''
const qParam = args.find((a) => a.startsWith('q='))?.slice(2) ?? ''
const path = args[0] === 'api' ? (args.find((a) => a.startsWith('repos/')) ?? '') : ''
const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET'
// The first key whose test holds. The review keys come before `reviews` and `compare`, which match more broadly.
const isCockpitSearch = query.includes('search(') && query.includes('rateLimit')
const keys: [string, boolean][] = [
	[args[1]!, args[0] === 'pr'],
	[`issue-${args[1]}`, args[0] === 'issue'],
	['cockpit-open', isCockpitSearch && qParam.includes('is:open author:@me')],
	['cockpit-merged', isCockpitSearch && qParam.includes('is:merged author:@me')],
	['cockpit-mentions', isCockpitSearch && qParam.includes('mentions:@me')],
	['cockpit-given', isCockpitSearch && qParam.includes('reviewed-by:@me')],
	['cockpit-reviews-direct', isCockpitSearch && qParam.includes('user-review-requested:@me')],
	['cockpit-reviews-team', isCockpitSearch && qParam.includes('team-review-requested:')],
	['cockpit-live-search', isCockpitSearch && query.includes('... on Issue')],
	['search-reviews', query.includes('search(')],
	['update-branch', method === 'PUT' && /\/pulls\/\d+\/update-branch$/.test(path)],
	['review-comment-delete', query.includes('deletePullRequestReviewComment')],
	['review-detail', query.includes('on PullRequestReview')],
	['review-state', query.includes('timelineItems(')],
	['review-compare', path.includes('/compare/') && args.includes('[.commits[].parents | length]')],
	['review-events', method === 'POST' && /\/reviews\/\d+\/events$/.test(path)],
	['review-delete', method === 'DELETE' && /\/reviews\/\d+$/.test(path)],
	['review-by-id', /\/pulls\/\d+\/reviews\/\d+$/.test(path)],
	['pr-files', /\/pulls\/\d+\/files/.test(path)],
	['reply', query.includes('addPullRequestReviewThreadReply')],
	['resolve', query.includes('resolveReviewThread')],
	['threads', query.includes('reviewThreads(')],
	['reviews', query.includes('reviews(')],
	['comments', query.includes('comments(')],
	['user', args[1] === 'user'],
	['rules', args.some((a) => a.includes('/rules/branches/'))],
	['workflows', args.some((a) => a.includes('/actions/workflows'))],
	['compare', args.some((a) => a.includes('/compare/'))],
	['rerequest', args.some((a) => a.endsWith('/requested_reviewers'))],
	['repo', args[0] === 'api' && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? '')]
]
const key = keys.find(([, matches]) => matches)?.[0] ?? 'other'

function pages(nodes: unknown[], size: number, connection: string) {
	const out = []
	for (let i = 0; i === 0 || i < nodes.length; i += size) {
		out.push({ data: { repository: { pullRequest: { [connection]: { nodes: nodes.slice(i, i + size), pageInfo: {} } } } } })
	}
	return out
}

const fromPr: Record<string, () => unknown> = pr
	? {
			view: () => (args.includes('body') ? { body: pr.body ?? '' } : pr.view),
			checks: () => pr.required,
			rules: () => pr.rules,
			workflows: () => String(pr.workflows ?? 3),
			threads: () => pages(pr.threads, 50, 'reviewThreads'),
			reviews: () => pages(pr.reviews, 100, 'reviews'),
			comments: () => pages(pr.comments, 100, 'comments')
		}
	: {}
const defaults: Record<string, unknown> = {
	user: 'factory-user',
	// `--jq .private` of a public repository.
	repo: 'false',
	compare: 'ahead',
	'pr-files': [],
	'review-comment-delete': { data: { deletePullRequestReviewComment: { pullRequestReview: { id: 'PRR_1' } } } },
	reply: { data: { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${Date.now()}`, url: 'https://github.com/acme/api/pull/1#r' } } } }
}

// `<key> <path>`, `<key> <qParam>`, or `<key> <jsonFields>` answers one specific target before `<key>` answers them all.
const jsonFields = args.includes('--json') ? (args[args.indexOf('--json') + 1] ?? '') : ''
const reply = replies[`${key} ${path}`] ?? replies[`${key} ${qParam}`] ?? (jsonFields ? replies[`${key} ${jsonFields}`] : undefined) ?? replies[key]
if (reply) {
	if (reply.out !== undefined) console.log(typeof reply.out === 'string' ? reply.out : JSON.stringify(reply.out))
	if (reply.err !== undefined) console.error(reply.err)
	process.exit(reply.code ?? 0)
}
if (key === 'rules' && pr && pr.rules === null) {
	console.error('HTTP 403: Upgrade to GitHub Pro')
	process.exit(1)
}
const answer = fromPr[key]?.() ?? defaults[key]
if (answer !== undefined) console.log(typeof answer === 'string' ? answer : JSON.stringify(answer))
process.exit(0)
