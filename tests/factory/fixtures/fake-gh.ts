#!/usr/bin/env bun
// A stand-in for GitHub's `gh` in tests. It records each call (arguments and stdin) as a JSON line in
// FAKE_GH_LOG. Reads are answered from FAKE_GH_PR, a RawPr as `readPr` returns it (paged as `--paginate
// --slurp` pages them); anything else from FAKE_GH_REPLY: { <key>: { code?, out?, err?, gate? } }, err going to stderr.
// A reply with `gate` answers once that file exists.
// A `<key> <api path>` entry answers that path alone.
// The Cockpit lists its open pull requests (`cockpit-open`) and reads their details by id (`cockpit-pr-details`).
// A test gives the full nodes once, under `cockpit-open`: each gets an id made from its url when it has none, and
// the details are answered from the same nodes unless a `cockpit-pr-details` reply says otherwise.
// A GitHub intake source lists its open issues over GraphQL (`intake-issues`), one page per call.
// A Cockpit merge reads the pull request right before merging (`cockpit-merge-check`, as
// `{ data: { repository: { pullRequest } } }`) and right after (`cockpit-merge-result`). It merges through REST
// `PUT .../merge-async` (`merge-async`) and polls `GET .../merge-async/<uuid>` (`merge-async-result`) while pending.
// A Cockpit rebase reads the PR, its merged base PR and the default branch in one query (`cockpit-rebase-check`), then
// points the PR at the default branch with REST `PATCH .../pulls/<n>` (`pr-retarget`).
// The Following reads the viewer's comments (`cockpit-my-comments`), then each thread lightly (`cockpit-follow-light`)
// and, when it moved, in full (`cockpit-follow-details`). A test gives the full thread nodes once, under
// `cockpit-follow-details` as `{ data: { nodes } }`: both reads answer the ids they ask for from them, and a lookup of
// an id by repository and number (`cockpit-follow-resolve`) finds it among them. It also reads the notifications
// (`cockpit-notifications`, REST `notifications?...`), which answer an empty list unless a test gives one.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const stdin = args.includes('-') ? await Bun.stdin.text() : null
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args, stdin })}\n`)

const read = (path?: string) => (path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
const pr = read(process.env.FAKE_GH_PR) as Record<string, any> | null
const replies = (read(process.env.FAKE_GH_REPLY) ?? {}) as Record<string, { code?: number; out?: unknown; err?: string; gate?: string }>

const query = args.find((a) => a.startsWith('query=')) ?? ''
const qParam = args.find((a) => a.startsWith('q='))?.slice(2) ?? ''
const path = args[0] === 'api' ? (args.find((a) => a.startsWith('repos/')) ?? '') : ''
const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET'
// The first key whose test holds. The review keys come before `reviews` and `compare`, which match more broadly.
const isCockpitSearch = query.includes('search(') && query.includes('rateLimit')
const detailIds = query.match(/\bnodes\(ids: \[([^\]]*)\]\)/)
const prIds = [...query.matchAll(/pr(\d+): node\(id: "([^"]+)"\)/g)]
const mergeabilityIds = [...query.matchAll(/m(\d+): node\(id: "([^"]+)"\)/g)]
const isFollowRead = !!detailIds && query.includes('viewerSubscription')
const keys: [string, boolean][] = [
	['cockpit-follow-details', isFollowRead && query.includes('timelineItems(')],
	['cockpit-follow-light', isFollowRead],
	['cockpit-follow-resolve', query.includes('issueOrPullRequest(')],
	['cockpit-my-comments', query.includes('issueComments(')],
	['cockpit-notifications', args[0] === 'api' && (args[1] ?? '').startsWith('notifications')],
	['thread-comments', !!detailIds && query.includes('on PullRequestReviewThread')],
	['review-nodes', !!detailIds && query.includes('on PullRequestReview')],
	['cockpit-pr-mergeability', !!mergeabilityIds.length],
	['cockpit-pr-details', !!prIds.length],
	['intake-issues', query.includes('issues(states: OPEN')],
	['cockpit-rebase-check', query.includes('parent: pullRequest(')],
	['cockpit-merge-check', query.includes('pullRequest(number:') && query.includes('isInMergeQueue') && query.includes('headRefOid')],
	['cockpit-merge-result', query.includes('pullRequest(number:') && query.includes('isInMergeQueue')],
	[args[1]!, args[0] === 'pr'],
	[`issue-${args[1]}`, args[0] === 'issue'],
	['dashboard-exact-counts', query.includes('c7: search(')],
	['dashboard-contributors', query.includes('search(') && query.includes('reviews(last: 10)') && !query.includes('READY_FOR_REVIEW_EVENT')],
	['dashboard-team-merged', isCockpitSearch && query.includes('recentReviews:') && !qParam.includes('author:@me') && qParam.includes('is:merged')],
	['dashboard-team-created', isCockpitSearch && query.includes('recentReviews:') && !qParam.includes('author:@me')],
	['dashboard-team-older-reviews', isCockpitSearch && query.includes('reviews(last: 30)') && !qParam.includes('reviewed-by:@me')],
	['dashboard-authored-merged', isCockpitSearch && query.includes('recentReviews:') && qParam.includes('is:merged')],
	['dashboard-authored-created', isCockpitSearch && query.includes('recentReviews:')],
	['dashboard-reviews-given', isCockpitSearch && query.includes('reviews(last: 30)') && qParam.includes('reviewed-by:@me')],
	['cockpit-open', isCockpitSearch && qParam.includes('is:open author:@me')],
	['cockpit-merged', isCockpitSearch && qParam.includes('is:merged author:@me')],
	['cockpit-mentions', isCockpitSearch && qParam.includes('mentions:@me')],
	['cockpit-given', isCockpitSearch && qParam.includes('reviewed-by:@me')],
	['cockpit-delegating-teams', query.includes('reviewRequestDelegationEnabled')],
	['cockpit-team-candidates', isCockpitSearch && qParam.includes('review:required')],
	['cockpit-team-details', !!detailIds && query.includes('REVIEW_REQUEST_REMOVED_EVENT')],
	['cockpit-reviews-direct', isCockpitSearch && qParam.includes('user-review-requested:@me')],
	['cockpit-reviews-team', isCockpitSearch && qParam.includes('team-review-requested:')],
	['cockpit-reviews-any', isCockpitSearch && qParam.includes('review-requested:@me')],
	['cockpit-live-search', isCockpitSearch && query.includes('... on Issue')],
	['search-reviews', query.includes('search(')],
	['merge-async', method === 'PUT' && /\/pulls\/\d+\/merge-async$/.test(path)],
	['merge-async-result', /\/pulls\/\d+\/merge-async\/[^/]+$/.test(path)],
	['update-branch', method === 'PUT' && /\/pulls\/\d+\/update-branch$/.test(path)],
	['pr-retarget', method === 'PATCH' && /\/pulls\/\d+$/.test(path)],
	['review-comment-delete', query.includes('deletePullRequestReviewComment')],
	['review-pr', query.includes('pending: reviews(')],
	['review-detail', query.includes('on PullRequestReview')],
	['review-state', query.includes('timelineItems(')],
	['review-compare', path.includes('/compare/') && args.some((a) => a.includes('.commits[].parents | length'))],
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
	// The broad review search finds nothing unless a test says otherwise.
	'cockpit-delegating-teams': { data: { viewer: { organizations: { nodes: [] } } } },
	'cockpit-reviews-any': { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { issueCount: 0, nodes: [] } } },
	// The viewer commented on nothing unless a test says otherwise.
	'cockpit-my-comments': { data: { rateLimit: { cost: 1, remaining: 4800 }, viewer: { issueComments: { nodes: [] } } } },
	'cockpit-notifications': [],
	'pr-files': [],
	'review-comment-delete': { data: { d0: { pullRequestReview: { id: 'PRR_1' } } } },
	// A PR with more reviews than the pending-and-recent read holds: the review is found through REST
	// (`review-by-id`, whose `node_id` names it) and read by node (`review-detail`).
	'review-pr': { data: { repository: { pullRequest: { pending: { nodes: [] }, recent: { totalCount: 100, nodes: [] } } } } },
	// A review node GitHub no longer has.
	'review-detail': { data: { node: null } },
	reply: { data: { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${Date.now()}`, url: 'https://github.com/acme/api/pull/1#r' } } } }
}

// `<key> <path>`, `<key> <qParam>`, `<key> #<pr>`, or `<key> <jsonFields>` answers one specific target before `<key>` answers them all.
const prParam = args.find((a) => a.startsWith('pr='))?.slice(3) ?? ''
const jsonFields = args.includes('--json') ? (args[args.indexOf('--json') + 1] ?? '') : ''
const reply =
	replies[`${key} ${path}`] ??
	replies[`${key} ${qParam}`] ??
	(prParam ? replies[`${key} #${prParam}`] : undefined) ??
	(jsonFields ? replies[`${key} ${jsonFields}`] : undefined) ??
	replies[key]

const nodeId = (node: Record<string, any>) => String(node.id ?? `PR_${Buffer.from(String(node.url ?? '')).toString('base64url')}`)
const openNodes = (): Record<string, any>[] => {
	const out = replies['cockpit-open']?.out as { data?: { search?: { nodes?: Record<string, any>[] } } } | undefined
	return (out?.data?.search?.nodes ?? []).map((node) => ({ ...node, id: nodeId(node) }))
}
if (key === 'cockpit-open' && reply && typeof reply.out === 'object' && reply.out !== null && !reply.code) {
	const out = reply.out as { data?: { search?: Record<string, unknown> } }
	console.log(JSON.stringify({ ...out, data: { ...out.data, search: { ...out.data?.search, nodes: openNodes() } } }))
	process.exit(0)
}
const followNodes = (): Record<string, any>[] => {
	const out = replies['cockpit-follow-details']?.out as { data?: { nodes?: Record<string, any>[] } } | undefined
	return (out?.data?.nodes ?? []).filter((n) => n && typeof n === 'object')
}
if ((key === 'cockpit-follow-details' || (key === 'cockpit-follow-light' && !reply)) && !replies[key]?.code && !replies['cockpit-follow-details']?.code) {
	const wanted = JSON.parse(`[${detailIds![1]}]`) as string[]
	const byId = new Map(followNodes().map((node) => [String(node.id), node]))
	console.log(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4800 }, nodes: wanted.map((id) => byId.get(id) ?? null) } }))
	process.exit(0)
}
// An id lookup by repository and number is answered from the same thread nodes, unless a test says otherwise.
if (key === 'cockpit-follow-resolve' && !reply) {
	const data: Record<string, unknown> = {}
	for (const m of query.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/g)) {
		const [, alias, owner, name, number] = m
		const node = followNodes().find(
			(n) => String(n.repository?.nameWithOwner ?? '').toLowerCase() === `${owner}/${name}`.toLowerCase() && Number(n.number) === Number(number)
		)
		data[alias!] = { issueOrPullRequest: node ? { id: String(node.id) } : null }
	}
	console.log(JSON.stringify({ data }))
	process.exit(0)
}
// Reviews read by node id in one query are each answered with the `review-detail` node.
if (key === 'review-nodes' && !reply) {
	const node = (replies['review-detail']?.out as { data?: { node?: unknown } } | undefined)?.data?.node ?? null
	console.log(JSON.stringify({ data: { nodes: (JSON.parse(`[${detailIds![1]}]`) as string[]).map(() => node) } }))
	process.exit(0)
}
if (key === 'cockpit-pr-mergeability' && !reply) {
	const byId = new Map(openNodes().map((node) => [node.id as string, node]))
	const data = Object.fromEntries(mergeabilityIds.map(([, i, id]) => [`m${i}`, byId.get(id!) ?? null]))
	console.log(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4800 }, ...data } }))
	process.exit(0)
}
if (key === 'cockpit-pr-details' && !reply) {
	const byId = new Map(openNodes().map((node) => [node.id as string, node]))
	const data = Object.fromEntries(prIds.map(([, i, id]) => [`pr${i}`, byId.get(id!) ?? null]))
	console.log(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4800 }, ...data } }))
	process.exit(0)
}
// `gh api user` prints the user as JSON; a test gives just the login.
// A compare a test gives as just its commits' parent counts is a branch ahead by those commits.
const shaped = (out: unknown) =>
	key === 'user' && typeof out === 'string' && !out.startsWith('{')
		? { login: out }
		: key === 'review-compare' && Array.isArray(out)
			? { status: 'ahead', total_commits: out.length, parents: out }
			: out
if (reply) {
	while (reply.gate && !existsSync(reply.gate)) await Bun.sleep(10)
	const out = shaped(reply.out)
	if (out !== undefined) console.log(typeof out === 'string' ? out : JSON.stringify(out))
	if (reply.err !== undefined) console.error(reply.err)
	process.exit(reply.code ?? 0)
}
if (key === 'rules' && pr && pr.rules === null) {
	console.error('HTTP 403: Upgrade to GitHub Pro')
	process.exit(1)
}
const answer = shaped(fromPr[key]?.() ?? defaults[key])
if (answer !== undefined) console.log(typeof answer === 'string' ? answer : JSON.stringify(answer))
process.exit(0)
