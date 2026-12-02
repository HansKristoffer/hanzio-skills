// Runs GitHub's `gh`. The CLI runs it in the thread's environment for every read and write, so the
// identity is always the thread's; the service runs only the read, with its own login, while an issue
// waits. FACTORY_GH points at another binary, which is what the tests use.

export const ghBinary = () => process.env.FACTORY_GH || 'gh'

export type GhResult = { ok: boolean; out: string; err: string }

export async function gh(args: string[], stdin?: string): Promise<GhResult> {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([ghBinary(), ...args], {
			stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
			env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
			stdout: 'pipe',
			stderr: 'pipe'
		})
	} catch (error) {
		return { ok: false, out: '', err: `gh could not run: ${(error as Error).message}` }
	}
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout as ReadableStream).text(),
		new Response(proc.stderr as ReadableStream).text(),
		proc.exited
	])
	return { ok: code === 0, out: out.trim(), err: err.trim() }
}

async function must(args: string[], stdin?: string) {
	const result = await gh(args, stdin)
	if (!result.ok) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${result.err || result.out || 'failed'}`)
	return result.out
}

export type PrRef = { owner: string; name: string; number: number; url: string }

export function parsePrUrl(url: string): PrRef {
	const match = url.match(/^https:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
	if (!match) throw new Error(`${url} is not a pull request URL`)
	return { owner: match[1]!, name: match[2]!, number: Number(match[3]), url }
}

export const VIEW_FIELDS =
	'number,url,state,isDraft,headRefOid,baseRefName,author,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,latestReviews,reviewRequests,mergedAt,mergedBy,additions,deletions,changedFiles'

const PAGED = (connection: string, size: number, nodes: string) => `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
    ${connection}(first: ${size}, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { ${nodes} } }
  } }
}`

const AUTHOR = 'authorAssociation author { login __typename }'
export const QUERIES = {
	threads: PAGED(
		'reviewThreads',
		50,
		`id isResolved isOutdated path line comments(first: 100) { totalCount nodes { id body url createdAt lastEditedAt ${AUTHOR} } }`
	),
	reviews: PAGED('reviews', 100, `id state body url submittedAt lastEditedAt commit { oid } ${AUTHOR}`),
	comments: PAGED('comments', 100, `id body url createdAt lastEditedAt ${AUTHOR}`)
}

/** Everything `pr sync` reads, as `gh` returned it. `pr.ts` turns it into state. */
export type RawPr = {
	view: Record<string, any>
	required: { name: string; bucket: string }[] | null
	/** How many workflows the repository has, read only when the head reports no check. null: not read. */
	workflows?: number | null
	rules: { type: string; parameters?: Record<string, unknown> }[] | null
	threads: Record<string, any>[]
	reviews: Record<string, any>[]
	comments: Record<string, any>[]
}

async function paged(ref: PrRef, key: keyof typeof QUERIES) {
	const out = await must([
		'api',
		'graphql',
		'--paginate',
		'--slurp',
		'-f',
		`query=${QUERIES[key]}`,
		'-f',
		`owner=${ref.owner}`,
		'-f',
		`name=${ref.name}`,
		'-F',
		`pr=${ref.number}`
	])
	const pages = JSON.parse(out) as { data: { repository: { pullRequest: Record<string, { nodes: unknown[] }> } } }[]
	const connection = { threads: 'reviewThreads', reviews: 'reviews', comments: 'comments' }[key]
	return pages.flatMap((page) => page.data.repository.pullRequest[connection]?.nodes ?? []) as Record<string, any>[]
}

/** Reads the PR with its checks, rules, conversations, reviews and comments. Throws when the PR cannot be read. */
export async function readPr(url: string): Promise<RawPr> {
	const ref = parsePrUrl(url)
	const view = JSON.parse(await must(['pr', 'view', url, '--json', VIEW_FIELDS])) as Record<string, any>
	const repo = `${ref.owner}/${ref.name}`
	const [checks, rules, threads, reviews, comments] = await Promise.all([
		// Exits non-zero both when checks are pending and when none are required: read the JSON when there is some.
		gh(['pr', 'checks', String(ref.number), '--repo', repo, '--required', '--json', 'name,bucket']),
		gh(['api', `repos/${repo}/rules/branches/${encodeURIComponent(view.baseRefName)}`]),
		paged(ref, 'threads'),
		paged(ref, 'reviews'),
		paged(ref, 'comments')
	])
	const required = parseList<{ name: string; bucket: string }>(checks.out)
	// A head with no check at all is either still starting its workflows, or in a repository that runs none
	// (GitHub Actions off, or no workflow file). Only the second can never turn green, so tell them apart.
	let workflows: number | null = null
	if (!required?.length && !(view.statusCheckRollup ?? []).length) {
		const counted = await gh(['api', `repos/${repo}/actions/workflows?per_page=1`, '--jq', '.total_count'])
		if (counted.ok && /^\d+$/.test(counted.out)) workflows = Number(counted.out)
	}
	return {
		view,
		required,
		workflows,
		rules: rules.ok ? parseList(rules.out) : null,
		threads,
		reviews,
		comments
	}
}

function parseList<T>(out: string): T[] | null {
	try {
		const parsed = JSON.parse(out)
		return Array.isArray(parsed) ? parsed : null
	} catch {
		return null
	}
}

/** Whether only the repository's members can read it (private or internal). False when GitHub does not say. */
export async function isPrivate(ref: PrRef) {
	const repo = await gh(['api', `repos/${ref.owner}/${ref.name}`, '--jq', '.private'])
	return repo.ok && repo.out === 'true'
}

// ---- writes, made by the CLI in the thread ----

export const login = async () => must(['api', 'user', '--jq', '.login'])

/** Marks a draft ready; a PR that is ready already, such as one the issue took in, is left as it is. */
export async function markReady(url: string) {
	const view = JSON.parse(await must(['pr', 'view', url, '--json', 'isDraft'])) as { isDraft?: boolean }
	if (view.isDraft === false) return ''
	return must(['pr', 'ready', url])
}

/** One review that comments, neither approving nor requesting changes. */
export const review = (url: string, body: string) => must(['pr', 'review', url, '--comment', '--body-file', '-'], body)

export const prBody = async (url: string) => (JSON.parse(await must(['pr', 'view', url, '--json', 'body'])) as { body: string }).body

export const setBody = (url: string, body: string) => must(['pr', 'edit', url, '--body-file', '-'], body)

export const addReviewers = (url: string, reviewers: string[]) => must(['pr', 'edit', url, '--add-reviewer', reviewers.join(',')])

/** Asks again someone who already reviewed; `gh pr edit --add-reviewer` may skip them. */
export const requestAgain = (ref: PrRef, reviewer: string) =>
	must(['api', '-X', 'POST', `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/requested_reviewers`, '-f', `reviewers[]=${reviewer}`])

/** A comment on a pull request or an issue, whichever the URL is. */
export const comment = (url: string, body: string) =>
	must([/\/issues\/\d+/.test(url) ? 'issue' : 'pr', 'comment', url, '--body-file', '-'], body)

export async function replyInThread(threadId: string, body: string) {
	const out = await must([
		'api',
		'graphql',
		'-F',
		`thread=${threadId}`,
		'-f',
		`body=${body}`,
		'-f',
		'query=mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $thread, body: $body}) { comment { id url } } }'
	])
	return (JSON.parse(out) as { data: { addPullRequestReviewThreadReply: { comment: { id: string } } } }).data.addPullRequestReviewThreadReply
		.comment.id
}

export const resolveThread = (threadId: string) =>
	must([
		'api',
		'graphql',
		'-F',
		`thread=${threadId}`,
		'-f',
		'query=mutation($thread: ID!) { resolveReviewThread(input: {threadId: $thread}) { thread { isResolved } } }'
	])

/** Whether `commit` is in the history of `head`, asked of GitHub so no fetch is needed. */
export async function contains(ref: PrRef, head: string, commit: string) {
	const result = await gh(['api', `repos/${ref.owner}/${ref.name}/compare/${commit}...${head}`, '--jq', '.status'])
	return result.ok && (result.out === 'ahead' || result.out === 'identical')
}

// ---- review requests on other people's PRs ----

export type Reviewer = { login: string } | { team: string }

export type ReviewRequestHit = {
	/** 'owner/name', lower case */
	repo: string
	number: number
	title: string
	url: string
	createdAt: string
	updatedAt: string
	isDraft: boolean
	/** headRefOid */
	head: string
	/** Base branch name (e.g. `main` or a parent PR's branch for a stacked PR). */
	baseRef?: string
	/** Head branch name of this PR. */
	headRef?: string
	author: string
	/** Who is asked right now */
	requested: Reviewer[]
}

const REVIEWER = 'requestedReviewer { ... on User { login } ... on Team { slug } }'
const REQUESTS = `reviewRequests(first: 20) { nodes { ${REVIEWER} } }`
const SEARCH = `query($q: String!) { search(type: ISSUE, first: 50, query: $q) { nodes { ... on PullRequest {
  number title url createdAt updatedAt isDraft headRefOid baseRefName headRefName author { login } ${REQUESTS}
} } } }`
const STATE = `query($owner: String!, $name: String!, $pr: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
  state headRefOid baseRefName ${REQUESTS}
  timelineItems(last: 30, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { createdAt ${REVIEWER} } } }
} } }`

/** The raw GraphQL reads behind the searches and `reviewState`, which the fixture recorder saves as they come. */
export const reviewReads = {
	search: async (q: string) => JSON.parse(await must(['api', 'graphql', '-f', `query=${SEARCH}`, '-f', `q=${q}`])),
	state: async (pr: string) => {
		const ref = parsePrUrl(pr)
		return JSON.parse(
			await must(['api', 'graphql', '-f', `query=${STATE}`, '-f', `owner=${ref.owner}`, '-f', `name=${ref.name}`, '-F', `pr=${ref.number}`])
		)
	}
}

type RawReviewer = { login?: string; slug?: string } | null

// A reviewer GitHub can no longer name (a deleted account, a mannequin) is dropped.
const reviewers = (nodes: { requestedReviewer: RawReviewer }[]) =>
	nodes.flatMap(({ requestedReviewer: r }): Reviewer[] => (r?.login ? [{ login: r.login }] : r?.slug ? [{ team: r.slug }] : []))

async function searchPrs(repo: string, qualifier: string): Promise<ReviewRequestHit[]> {
	const raw = await reviewReads.search(`is:pr is:open draft:false repo:${repo} ${qualifier}`)
	const nodes = raw.data.search.nodes as Record<string, any>[]
	return nodes.map((node) => ({
		repo: repo.toLowerCase(),
		number: node.number,
		title: node.title,
		url: node.url,
		createdAt: node.createdAt,
		updatedAt: node.updatedAt,
		isDraft: node.isDraft,
		head: node.headRefOid,
		...(node.baseRefName && { baseRef: String(node.baseRefName) }),
		...(node.headRefName && { headRef: String(node.headRefName) }),
		// A deleted author comes back as null; GitHub shows it as ghost.
		author: node.author?.login ?? 'ghost',
		requested: reviewers(node.reviewRequests.nodes)
	}))
}

/** PRs in `repo` that ask `login` itself to review. A team request does not match. */
export const searchReviewRequests = (repo: string, login: string) => searchPrs(repo, `user-review-requested:${login}`)

/** PRs in `repo` that ask the team `team` (its slug, in the repo's organization) to review. */
export const searchTeamReviewRequests = (repo: string, team: string) =>
	searchPrs(repo, `team-review-requested:${repo.split('/')[0]}/${team}`)

export type ReviewById =
	| { missing: true }
	| {
			missing: false
			state: 'PENDING' | 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
			submittedAt: string | null
			login: string
	  }

const reviewPath = (pr: string, reviewId: number) => {
	const ref = parsePrUrl(pr)
	return `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/reviews/${reviewId}`
}

/** One review. A pending review is visible only to its author, so another login reads it as missing, not as an error. */
export async function reviewById(pr: string, reviewId: number): Promise<ReviewById> {
	const path = reviewPath(pr, reviewId)
	const result = await gh(['api', path])
	if (!result.ok && /HTTP 404/.test(result.err)) return { missing: true }
	if (!result.ok) throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
	const review = JSON.parse(result.out) as {
		state: Extract<ReviewById, { missing: false }>['state']
		submitted_at?: string | null
		user: { login: string }
	}
	return { missing: false, state: review.state, submittedAt: review.submitted_at ?? null, login: review.user.login }
}

export type ReviewComment = {
	id: string
	path: string
	line: number | null
	startLine: number | null
	outdated: boolean
	hunk: string
	body: string
}
export type ReviewFile = {
	path: string
	previousPath: string | null
	status: string
	additions: number
	deletions: number
	patch: string | null
}
export type ReviewDetail =
	| { missing: true }
	| {
			missing: false
			state: string
			body: string
			comments: ReviewComment[]
			more: number
			files: ReviewFile[]
			moreFiles: number
			prState: string
			prHead: string
			prTitle: string
	  }

/** The diff lines GitHub shows above an inline comment: the last few of its hunk. */
const HUNK_TAIL = 6

/** What a pending review holds: its summary and each inline comment. A different fingerprint means someone edited,
 * added or removed a comment since it was taken. */
export function reviewFingerprint(detail: Extract<ReviewDetail, { missing: false }>): string {
	const comments = detail.comments.map((c) => `${c.id}\u0000${c.body}`).sort()
	return new Bun.CryptoHasher('sha256').update(JSON.stringify([detail.body, detail.more, comments])).digest('hex').slice(0, 32)
}

/** A review's summary, inline comments, and PR file diffs, for inspecting and editing a pending review before it is
 * submitted. REST gives no line numbers for review comments, so comments come from GraphQL by the review's node id
 * while changed files come from REST in parallel. With `files: false` it skips the file diffs and returns none, for a
 * caller that only fingerprints the review. */
export async function reviewDetail(pr: string, reviewId: number, { files: withFiles = true } = {}): Promise<ReviewDetail> {
	const path = reviewPath(pr, reviewId)
	const result = await gh(['api', path])
	if (!result.ok && /HTTP 404/.test(result.err)) return { missing: true }
	if (!result.ok) throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
	const { node_id } = JSON.parse(result.out) as { node_id: string }
	const ref = parsePrUrl(pr)
	const query = `query($id: ID!) { node(id: $id) { ... on PullRequestReview { state body pullRequest { state headRefOid title changedFiles }
		comments(first: 100) { totalCount nodes { id path line startLine originalLine originalStartLine outdated diffHunk body } } } } }`
	const [out, filesRes] = await Promise.all([
		must(['api', 'graphql', '-f', `id=${node_id}`, '-f', `query=${query}`]),
		withFiles ? gh(['api', `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/files?per_page=100`]) : null
	])
	type Node = {
		id?: string | null
		path: string
		line: number | null
		startLine: number | null
		originalLine: number | null
		originalStartLine: number | null
		outdated: boolean
		diffHunk: string | null
		body: string | null
	}
	const review = (
		JSON.parse(out) as {
			data: {
				node: {
					state: string
					body: string | null
					pullRequest: { state: string; headRefOid: string; title?: string | null; changedFiles?: number | null }
					comments: { totalCount: number; nodes: Node[] }
				} | null
			}
		}
	).data.node
	// Gone between the two reads.
	if (!review) return { missing: true }
	// An outdated comment has no line on the current diff, only the one it was written on.
	const comments = review.comments.nodes.map((c) => ({
		id: c.id ?? '',
		path: c.path,
		line: c.line ?? c.originalLine,
		startLine: c.startLine ?? c.originalStartLine,
		outdated: c.outdated,
		hunk: (c.diffHunk ?? '').split('\n').slice(-HUNK_TAIL).join('\n'),
		body: c.body ?? ''
	}))
	let files: ReviewFile[] = []
	if (filesRes?.ok && filesRes.out.trim()) {
		try {
			const rawFiles = JSON.parse(filesRes.out) as Record<string, unknown>[]
			if (Array.isArray(rawFiles)) {
				files = rawFiles.map((f) => ({
					path: String(f.filename ?? ''),
					previousPath: typeof f.previous_filename === 'string' && f.previous_filename ? f.previous_filename : null,
					status: String(f.status ?? 'modified'),
					additions: Number(f.additions ?? 0),
					deletions: Number(f.deletions ?? 0),
					patch: typeof f.patch === 'string' ? f.patch : null
				}))
			}
		} catch {}
	}
	const changedFiles = typeof review.pullRequest.changedFiles === 'number' ? review.pullRequest.changedFiles : files.length
	return {
		missing: false,
		state: review.state,
		body: review.body ?? '',
		comments,
		more: review.comments.totalCount - comments.length,
		files,
		moreFiles: Math.max(0, changedFiles - files.length),
		prState: review.pullRequest.state,
		prHead: review.pullRequest.headRefOid,
		prTitle: review.pullRequest.title ?? ''
	}
}

/** The comment node IDs currently attached to a pending review, used to verify deletions before running them. */
export async function reviewCommentIds(
	pr: string,
	reviewId: number
): Promise<{ missing: true } | { missing: false; state: string; ids: Set<string> }> {
	const path = reviewPath(pr, reviewId)
	const result = await gh(['api', path])
	if (!result.ok && /HTTP 404/.test(result.err)) return { missing: true }
	if (!result.ok) throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
	const { node_id } = JSON.parse(result.out) as { node_id: string }
	const query = `query($id: ID!) { node(id: $id) { ... on PullRequestReview { state comments(first: 100) { nodes { id } } } } }`
	const out = await must(['api', 'graphql', '-f', `id=${node_id}`, '-f', `query=${query}`])
	const review = (JSON.parse(out) as { data: { node: { state: string; comments: { nodes: { id?: string | null }[] } } | null } }).data.node
	if (!review) return { missing: true }
	return {
		missing: false,
		state: review.state,
		ids: new Set(review.comments.nodes.map((c) => c.id).filter((id): id is string => typeof id === 'string' && id.length > 0))
	}
}

/** Deletes one inline comment from a pending review before submitting. */
export async function deleteReviewComment(commentId: string) {
	const query = 'mutation($id: ID!) { deletePullRequestReviewComment(input: { id: $id }) { pullRequestReview { id } } }'
	await must(['api', 'graphql', '-f', `id=${commentId}`, '-f', `query=${query}`])
}

export type ReviewState = {
	state: 'OPEN' | 'CLOSED' | 'MERGED'
	head: string
	baseRef?: string
	requested: Reviewer[]
	/** Every time a review was asked for, of the last 30, oldest first */
	requests: { at: string; reviewer: Reviewer }[]
}

export async function reviewState(pr: string): Promise<ReviewState> {
	const pull = (await reviewReads.state(pr)).data.repository.pullRequest
	const events = pull.timelineItems.nodes as { createdAt: string; requestedReviewer: RawReviewer }[]
	return {
		state: pull.state,
		head: pull.headRefOid,
		...(pull.baseRefName && { baseRef: String(pull.baseRefName) }),
		requested: reviewers(pull.reviewRequests.nodes),
		requests: events.flatMap((event) => reviewers([event]).map((reviewer) => ({ at: event.createdAt, reviewer })))
	}
}

/**
 * Deterministic fingerprint of a unified PR diff that ignores blob index hashes and hunk line numbers,
 * while keeping file headers, changed lines, and surrounding hunk context. Identical across a clean rebase
 * or stack retarget onto an updated base, and different whenever the PR's edits or adjacent context change.
 */
export function diffFingerprint(diff: string): string {
	const sections: string[] = []
	let current: string[] = []
	for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
		if (line.startsWith('diff --git ')) {
			if (current.length) sections.push(current.join('\n'))
			current = [line]
			continue
		}
		if (line.startsWith('index ') || line.startsWith('@@ ')) continue
		current.push(line)
	}
	if (current.length) sections.push(current.join('\n'))
	sections.sort()
	return new Bun.CryptoHasher('sha256').update(sections.join('\n')).digest('hex').slice(0, 32)
}

/** Fingerprint of a PR's current GitHub diff against its base branch; null when unavailable or empty. */
export async function prDiffHash(pr: string): Promise<string | null> {
	const result = await gh(['pr', 'diff', pr])
	if (!result.ok || !result.out.trim()) return null
	return diffFingerprint(result.out)
}

export type StackPr = {
	number: number
	title: string
	url: string
	isDraft: boolean
	baseRef: string
	headRef: string
	createdAt: number
	head: string
}

/** Open PRs by `author` in `repo`, used to resolve the full stack chained from any PR in it. */
export async function openAuthorPrs(repo: string, author: string): Promise<StackPr[]> {
	const result = await gh([
		'pr',
		'list',
		'--repo',
		repo,
		'--state',
		'open',
		'--author',
		author,
		'--limit',
		'100',
		'--json',
		'number,title,url,isDraft,baseRefName,headRefName,createdAt,headRefOid'
	])
	if (!result.ok || !result.out.trim()) return []
	const rows = JSON.parse(result.out) as Record<string, any>[]
	return rows.map((r) => ({
		number: Number(r.number),
		title: String(r.title ?? ''),
		url: String(r.url ?? ''),
		isDraft: r.isDraft === true,
		baseRef: String(r.baseRefName ?? ''),
		headRef: String(r.headRefName ?? ''),
		createdAt: Date.parse(String(r.createdAt ?? '')) || 0,
		head: String(r.headRefOid ?? '')
	}))
}

/**
 * Whether every commit from `since` to `head` merges (has more than one parent), as when the author
 * only brought the base branch in: such a push asks nothing new of the reviewer. No new commit at all holds too.
 */
export async function onlyMergeCommits(pr: string, since: string, head: string) {
	const ref = parsePrUrl(pr)
	const result = await gh(['api', `repos/${ref.owner}/${ref.name}/compare/${since}...${head}`, '--jq', '[.commits[].parents | length]'])
	// A force push can leave GitHub without the old head: the push cannot be shown to be merges only, so it counts.
	if (!result.ok && /HTTP 404/.test(result.err)) return false
	if (!result.ok) throw new Error(`gh api compare: ${result.err || result.out || 'failed'}`)
	return (JSON.parse(result.out) as number[]).every((parents) => parents > 1)
}

// The CLI submits and deletes under the thread's login, which owns the pending review.

/** Sends no body when omitted: GitHub keeps the pending review's summary and inline comments (tried on a real PR,
 * 2026-12-01). When `body` is given, GitHub replaces the pending review's summary with it. */
export async function submitPendingReview(
	pr: string,
	reviewId: number,
	event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
	body?: string
) {
	const out =
		body === undefined
			? await must(['api', '-X', 'POST', `${reviewPath(pr, reviewId)}/events`, '-f', `event=${event}`])
			: await must(['api', '-X', 'POST', `${reviewPath(pr, reviewId)}/events`, '--input', '-'], JSON.stringify({ event, body }))
	const review = JSON.parse(out) as { html_url: string; submitted_at: string }
	return { url: review.html_url, submittedAt: review.submitted_at }
}

/** Only a pending review can be deleted; GitHub refuses a submitted one. */
export async function deletePendingReview(pr: string, reviewId: number) {
	await must(['api', '-X', 'DELETE', reviewPath(pr, reviewId)])
}
