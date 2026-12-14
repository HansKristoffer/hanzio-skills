// Runs GitHub's `gh` and calls GitHub's API. The CLI runs in the thread's environment for every read and write, so
// the identity is always the thread's; the service runs only the reads, with its own login, while an issue waits.
//
// API calls go over keep-alive `fetch` with the token from `gh auth token` (cached, dropped when `hosts.yml` changes
// or GitHub answers 401). Without a token, or when FACTORY_GH points at another binary as the tests do, the same
// call goes through `gh api`: `request` is the one place that picks.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ghBinary = () => process.env.FACTORY_GH || 'gh'

const TOKEN_TTL_MS = 5 * 60 * 1000
const TOKEN_FAIL_TTL_MS = 60 * 1000
const LOGIN_TTL_MS = 10 * 60 * 1000
const PR_FILES_TTL_MS = 10 * 60 * 1000
const REVIEW_NODE_CACHE_MAX = 500
const PR_FILES_CACHE_MAX = 100
const API_TIMEOUT_MS = 30_000
const GH_TIMEOUT_MS = 60_000

const useDirectApi = () => !!process.env.FACTORY_GH_API_URL || !process.env.FACTORY_GH
export const isDirectApiEnabled = useDirectApi

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
	if (map.has(key)) map.delete(key)
	map.set(key, value)
	if (map.size > max) {
		const oldest = map.keys().next().value
		if (oldest !== undefined) map.delete(oldest)
	}
}

export const prHost = (url?: string) => url?.match(/^https:\/\/([^/]+)\//i)?.[1]?.toLowerCase() ?? 'github.com'

function apiBase(host: string) {
	if (process.env.FACTORY_GH_API_URL) return process.env.FACTORY_GH_API_URL.replace(/\/+$/, '')
	return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`
}

function graphqlUrl(host: string) {
	if (process.env.FACTORY_GH_API_URL) return `${apiBase(host)}/graphql`
	return host === 'github.com' ? 'https://api.github.com/graphql' : `https://${host}/api/graphql`
}

function envTokenFor(host: string) {
	if (host === 'github.com') return process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ''
	return process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN || ''
}

function ghHostsMtime() {
	const dir = process.env.GH_CONFIG_DIR || join(homedir(), '.config', 'gh')
	try {
		return statSync(join(dir, 'hosts.yml')).mtimeMs
	} catch {
		return 0
	}
}

// Every cache is keyed by the API it was read from, so a different API base (another host, or a test's fake) never
// sees another's entries.
type TokenEntry = { token: string | null; mtime: number; fetchedAt: number }
type LoginEntry = { login: string; token: string; fetchedAt: number }
type PrFilesEntry = { head: string; etag: string | null; files: ReviewFile[]; fetchedAt: number }
const tokenCache = new Map<string, TokenEntry>()
const tokenInflight = new Map<string, Promise<string | null>>()
const loginCache = new Map<string, LoginEntry>()
const loginInflight = new Map<string, Promise<string>>()
const reviewNodeIds = new Map<string, string>()
const prFilesCache = new Map<string, PrFilesEntry>()

// GraphQL can return HTTP 200 with a RATE_LIMIT error and no data. Its own response headers
// still give the reset time. Parallel responses can arrive out of order, and even report
// different active windows for one login. Respect the lowest remaining count until its reset.
type GraphQlBudget = { token: string; remaining: number; resetAt: number }
const graphQlBudgets = new Map<string, GraphQlBudget>()

function recordGraphQlBudget(host: string, token: string, headers: Headers) {
	const resetAt = Number(headers.get('x-ratelimit-reset')) * 1000
	const remaining = Number(headers.get('x-ratelimit-remaining'))
	if (!headers.has('x-ratelimit-remaining') || !Number.isFinite(remaining) || !(resetAt > Date.now())) return
	const key = apiBase(host)
	const last = graphQlBudgets.get(key)
	if (last?.token === token && last.resetAt > Date.now() && last.remaining <= remaining) return
	setBounded(graphQlBudgets, key, { token, remaining, resetAt }, 16)
}

export function graphQlPause(reserve: number, host = 'github.com', token = cachedTokenSync(host)): string | null {
	const budget = graphQlBudgets.get(apiBase(host))
	if (!budget || budget.token !== token || budget.remaining > reserve || Date.now() >= budget.resetAt) return null
	return `GitHub GraphQL has ${budget.remaining} points left. Reads paused until ${new Date(budget.resetAt).toISOString()}.`
}

const prKey = (pr: string) => `${apiBase(prHost(pr))} ${pr.toLowerCase()}`
const reviewNodeKey = (pr: string, reviewId: number) => `${prKey(pr)}#${reviewId}`

export function forgetReviewNode(pr: string, reviewId: number) {
	reviewNodeIds.delete(reviewNodeKey(pr, reviewId))
}

function cachedTokenSync(host: string): string | null {
	const envTok = envTokenFor(host)
	if (envTok) return envTok
	const entry = tokenCache.get(apiBase(host))
	if (!entry?.token || Date.now() - entry.fetchedAt >= TOKEN_TTL_MS || ghHostsMtime() !== entry.mtime) return null
	return entry.token
}

async function resolveToken(host: string): Promise<string | null> {
	if (!useDirectApi()) return null
	const envTok = envTokenFor(host)
	if (envTok) return envTok
	const key = apiBase(host)
	const mtime = ghHostsMtime()
	const entry = tokenCache.get(key)
	if (entry && entry.mtime === mtime && Date.now() - entry.fetchedAt < (entry.token ? TOKEN_TTL_MS : TOKEN_FAIL_TTL_MS)) return entry.token
	const pending = tokenInflight.get(key)
	if (pending) return pending
	const req = gh(['auth', 'token', ...hostFlags(host)])
		.then((res) => {
			const token = res.ok && res.out ? res.out : null
			tokenCache.set(key, { token, mtime: ghHostsMtime(), fetchedAt: Date.now() })
			return token
		})
		.finally(() => {
			if (tokenInflight.get(key) === req) tokenInflight.delete(key)
		})
	tokenInflight.set(key, req)
	return req
}

/** The login the current token belongs to, when it was read recently; null otherwise. */
export function cachedLogin(host = 'github.com'): string | null {
	const token = cachedTokenSync(host)
	const entry = loginCache.get(apiBase(host))
	if (!useDirectApi() || !token || !entry || entry.token !== token || Date.now() - entry.fetchedAt >= LOGIN_TTL_MS) return null
	return entry.login
}

function primeLogin(loginValue: string, host: string) {
	const token = cachedTokenSync(host)
	if (useDirectApi() && loginValue && token) loginCache.set(apiBase(host), { login: loginValue, token, fetchedAt: Date.now() })
}

function formatApiError(status: number, text: string) {
	let message = ''
	try {
		const parsed = JSON.parse(text) as { message?: string; errors?: { message?: string }[] }
		message = parsed.message || ''
		const extra = parsed.errors?.map((e) => e.message).filter(Boolean).join('; ')
		if (extra && !message.includes(extra)) message = message ? `${message}: ${extra}` : extra
	} catch {
		message = text.trim().slice(0, 200)
	}
	return message ? `${message} (HTTP ${status})` : `HTTP ${status}`
}

const hostFlags = (host: string) => (host && host !== 'github.com' ? ['--hostname', host] : [])

/** `error` says why when `ok` is false. `status` is 0 when `gh` failed without naming an HTTP status. */
type ApiResponse = { ok: boolean; status: number; text: string; etag: string | null; error: string }
type ApiInit = { method?: string; body?: Record<string, unknown>; headers?: Record<string, string>; reserve?: number }

/** One GitHub API call. `path` is a REST path, or `graphql` with `{ query, variables }` as the body. */
async function request(host: string, path: string, init: ApiInit = {}): Promise<ApiResponse> {
	const graphql = path === 'graphql'
	const method = init.method ?? (graphql ? 'POST' : 'GET')
	const token = await resolveToken(host)
	if (token) {
		const url = graphql ? graphqlUrl(host) : `${apiBase(host)}/${path.replace(/^\/+/, '')}`
		const payload = init.body === undefined ? undefined : JSON.stringify(init.body)
		const send = async (tok: string): Promise<ApiResponse> => {
			if (graphql && init.reserve !== undefined) {
				const pause = graphQlPause(init.reserve, host, tok)
				if (pause) throw new Error(pause)
			}
			const res = await fetch(url, {
				method,
				headers: {
					Authorization: `Bearer ${tok}`,
					Accept: 'application/vnd.github+json',
					'X-GitHub-Api-Version': '2022-11-28',
					'User-Agent': 'hanzio-factory',
					...(payload !== undefined && { 'Content-Type': 'application/json' }),
					...init.headers
				},
				...(payload !== undefined && { body: payload }),
				signal: AbortSignal.timeout(API_TIMEOUT_MS)
			})
			if (graphql) recordGraphQlBudget(host, tok, res.headers)
			const text = res.status === 204 || res.status === 304 ? '' : await res.text()
			const emptyGraphQl = graphql && res.ok && !text.trim()
			return {
				ok: res.ok,
				status: res.status,
				text,
				etag: res.headers.get('etag'),
				error: !res.ok ? formatApiError(res.status, text) : emptyGraphQl ? 'GitHub returned an empty 200 response' : ''
			}
		}
		const res = await send(token)
		if (res.status !== 401 || envTokenFor(host)) return res
		tokenCache.delete(apiBase(host))
		loginCache.delete(apiBase(host))
		const fresh = await resolveToken(host)
		return fresh && fresh !== token ? send(fresh) : res
	}

	const args = ['api', ...(graphql || method === 'GET' ? [] : ['-X', method]), ...hostFlags(host), path]
	let stdin: string | undefined
	if (graphql) {
		const { query, variables = {} } = init.body as { query: string; variables?: Record<string, unknown> }
		args.push('-f', `query=${query}`)
		for (const [k, v] of Object.entries(variables)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
	} else if (init.body) {
		const fields = Object.entries(init.body)
		if (fields.every(([, v]) => typeof v === 'string')) for (const [k, v] of fields) args.push('-f', `${k}=${v}`)
		else {
			args.push('--input', '-')
			stdin = JSON.stringify(init.body)
		}
	}
	for (const [k, v] of Object.entries(init.headers ?? {})) args.push('-H', `${k}: ${v}`)
	const res = await gh(args, stdin)
	const status = res.ok ? 200 : Number(res.err.match(/HTTP (\d{3})/)?.[1] ?? 0)
	return { ok: res.ok, status, text: res.out, etag: null, error: res.ok ? '' : res.err || res.out || 'gh api failed' }
}

/** Gateway and network errors a read can safely try again. */
const TRANSIENT_GH_RE = /HTTP 50[234]|timed? ?out|ECONNRESET|connection reset|unexpected EOF|TLS handshake|Something went wrong while executing|empty 200 response/i

/** Waits before each retry of a read GitHub failed in passing; FACTORY_GH_RETRY_MS (comma-separated ms) overrides them. */
const retryDelays = () => {
	const raw = process.env.FACTORY_GH_RETRY_MS
	return raw === undefined ? [400, 1200] : raw.split(',').filter(Boolean).map(Number)
}

async function withRetry<T>(attempt: () => Promise<T>, shouldRetry?: (message: string) => boolean): Promise<T> {
	const delays = retryDelays()
	for (let i = 0; ; i++) {
		try {
			return await attempt()
		} catch (error) {
			const msg = (error as Error).message ?? ''
			if (i >= delays.length || !TRANSIENT_GH_RE.test(msg) || (shouldRetry && !shouldRetry(msg))) throw error
			await Bun.sleep(delays[i]!)
		}
	}
}

/** A REST call; a GET is retried on transient failures. The caller reads `ok` and `status`. */
export async function ghRest(path: string, init: ApiInit & { host?: string } = {}): Promise<ApiResponse> {
	const call = () => request(init.host ?? 'github.com', path, init)
	if ((init.method ?? 'GET') !== 'GET') return call()
	return withRetry(async () => {
		const res = await call()
		if (!res.ok && TRANSIENT_GH_RE.test(res.error)) throw new Error(res.error)
		return res
	})
}

/**
 * A GraphQL query or mutation; a query is retried on transient failures. `partial` keeps the data when the only
 * errors are nodes the token cannot see (NOT_FOUND, FORBIDDEN, as in a SAML-protected org), which come back as null.
 */
export async function ghGraphQl<T = Record<string, any>>(
	query: string,
	variables: Record<string, unknown> = {},
	opts: { host?: string; partial?: boolean; retry?: boolean | ((message: string) => boolean); reserve?: number } = {}
): Promise<T> {
	const vars = Object.fromEntries(Object.entries(variables).filter(([, v]) => v !== null && v !== undefined))
	const mutation = /^\s*mutation\b/.test(query)
	const call = async () => {
		const res = await request(opts.host ?? 'github.com', 'graphql', {
			body: { query, variables: vars },
			reserve: mutation ? undefined : opts.reserve ?? 0
		})
		let parsed: { data?: T | null; errors?: { type?: string; message?: string }[] } | null = null
		try {
			parsed = res.text ? JSON.parse(res.text) : null
		} catch {
			parsed = null
		}
		const errors = parsed?.errors ?? []
		const ignorable = !!opts.partial && errors.every((e) => e.type === 'NOT_FOUND' || e.type === 'FORBIDDEN')
		if (parsed?.data && (!errors.length || ignorable)) return parsed.data
		throw new Error(errors.length ? errors.map((e) => e.message || e.type || 'GraphQL error').join('; ') : res.error || 'GitHub answered with no data')
	}
	if (mutation || opts.retry === false) return call()
	return withRetry(call, typeof opts.retry === 'function' ? opts.retry : undefined)
}

export type SearchPage = { nodes: Record<string, any>[]; issueCount: number; truncated: boolean }

/**
 * Pages a search (`search(query: $q, ..., after: $cursor) { issueCount pageInfo nodes }`) up to `max` nodes. Nodes the
 * token cannot see drop out instead of failing the search. `run` lets a caller note each answer (its rate limit).
 */
export async function ghSearch(
	query: string,
	q: string,
	max: number,
	run: (query: string, vars: Record<string, unknown>) => Promise<Record<string, any>> = (query, vars) => ghGraphQl(query, vars, { partial: true })
): Promise<SearchPage> {
	const nodes: Record<string, any>[] = []
	let cursor: string | null = null
	let issueCount = 0
	let hasMore = false
	while (nodes.length < max) {
		const search: Record<string, any> | undefined = (await run(query, { q, cursor })).search
		if (typeof search?.issueCount === 'number') issueCount = search.issueCount
		const page = Array.isArray(search?.nodes) ? search.nodes.filter((n: any) => n && typeof n === 'object' && n.number) : []
		nodes.push(...page)
		hasMore = Boolean(search?.pageInfo?.hasNextPage && search?.pageInfo?.endCursor && page.length)
		if (!hasMore) break
		cursor = String(search!.pageInfo.endCursor)
	}
	return { nodes: nodes.slice(0, max), issueCount: Math.max(issueCount, nodes.length), truncated: hasMore || issueCount > max }
}

export type GhResult = { ok: boolean; out: string; err: string }

export async function gh(args: string[], stdin?: string, opts: { cwd?: string } = {}): Promise<GhResult> {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([ghBinary(), ...args], {
			stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
			cwd: opts.cwd,
			env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
			stdout: 'pipe',
			stderr: 'pipe'
		})
	} catch (error) {
		return { ok: false, out: '', err: `gh could not run: ${(error as Error).message}` }
	}
	let timedOut = false
	const timer = setTimeout(() => {
		timedOut = true
		proc.kill()
	}, GH_TIMEOUT_MS)
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout as ReadableStream).text(),
		new Response(proc.stderr as ReadableStream).text(),
		proc.exited
	]).finally(() => clearTimeout(timer))
	if (timedOut) return { ok: false, out: out.trim(), err: `gh ${args.slice(0, 2).join(' ')} timed out after ${GH_TIMEOUT_MS / 1000} s` }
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

const VIEW_FIELDS =
	'number,url,state,isDraft,headRefOid,baseRefName,author,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,latestReviews,reviewRequests,mergedAt,mergedBy,additions,deletions,changedFiles,files'

const PAGED = (connection: string, size: number, nodes: string) => `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
    ${connection}(first: ${size}, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { ${nodes} } }
  } }
}`

const AUTHOR = 'authorAssociation author { login __typename }'
const QUERIES = {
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
	const repo = `${ref.owner}/${ref.name}`
	const viewP = must(['pr', 'view', url, '--json', VIEW_FIELDS]).then((raw) => JSON.parse(raw) as Record<string, any>)
	// Launch base branch rules as soon as `pr view` resolves while checks and GraphQL pages run in parallel from t=0.
	const rulesP = viewP.then((view) => gh(['api', `repos/${repo}/rules/branches/${encodeURIComponent(view.baseRefName)}`]))
	const [view, checks, rules, threads, reviews, comments] = await Promise.all([
		viewP,
		// Exits non-zero both when checks are pending and when none are required: read the JSON when there is some.
		gh(['pr', 'checks', String(ref.number), '--repo', repo, '--required', '--json', 'name,bucket']),
		rulesP,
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

/** The login GitHub knows the service's `gh` by; cached per token. */
export async function login(host = 'github.com'): Promise<string> {
	const hit = cachedLogin(host)
	if (hit) return hit
	const key = apiBase(host)
	const inflight = loginInflight.get(key)
	if (inflight) return inflight
	const req = (async () => {
		const res = await ghRest('user', { host })
		if (!res.ok) throw new Error(`gh api user: ${res.error}`)
		const user = JSON.parse(res.text) as { login?: string }
		if (!user.login) throw new Error('gh api user: missing login')
		primeLogin(user.login, host)
		return user.login
	})().finally(() => {
		if (loginInflight.get(key) === req) loginInflight.delete(key)
	})
	loginInflight.set(key, req)
	return req
}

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
	/** GitHub's branch-protection review decision when present (`APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`). */
	reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'
	author: string
	/** Who is asked right now */
	requested: Reviewer[]
}

const REVIEWER = 'requestedReviewer { ... on User { login } ... on Team { slug } }'
const REQUESTS = `reviewRequests(first: 20) { nodes { ${REVIEWER} } }`

/** The review-request search and `reviewState`'s read. The fixture recorder saves their answers as they come. */
export const REVIEW_QUERIES = {
	search: `query($q: String!) { search(type: ISSUE, first: 50, query: $q) { nodes { ... on PullRequest {
  number title url createdAt updatedAt isDraft headRefOid baseRefName headRefName reviewDecision author { login } ${REQUESTS}
} } } }`,
	state: `query($owner: String!, $name: String!, $pr: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
  state headRefOid baseRefName ${REQUESTS}
  timelineItems(last: 30, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { createdAt ${REVIEWER} } } }
} } }`
}

type RawReviewer = { login?: string; slug?: string } | null

// A reviewer GitHub can no longer name (a deleted account, a mannequin) is dropped.
const reviewers = (nodes: { requestedReviewer: RawReviewer }[]) =>
	nodes.flatMap(({ requestedReviewer: r }): Reviewer[] => (r?.login ? [{ login: r.login }] : r?.slug ? [{ team: r.slug }] : []))

async function searchPrs(repo: string, qualifier: string): Promise<ReviewRequestHit[]> {
	const data = await ghGraphQl(REVIEW_QUERIES.search, { q: `is:pr is:open draft:false repo:${repo} ${qualifier}` }, { partial: true })
	const nodes = (Array.isArray(data.search?.nodes) ? (data.search.nodes as Record<string, any>[]) : []).filter(
		(n) => n && typeof n === 'object' && typeof n.number === 'number'
	)
	return nodes.map((node) => {
		const decision =
			node.reviewDecision === 'APPROVED' || node.reviewDecision === 'CHANGES_REQUESTED' || node.reviewDecision === 'REVIEW_REQUIRED'
				? node.reviewDecision
				: undefined
		return {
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
			...(decision && { reviewDecision: decision }),
			// A deleted author comes back as null; GitHub shows it as ghost.
			author: node.author?.login ?? 'ghost',
			requested: reviewers(Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : [])
		}
	})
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

/** One review over REST; null when GitHub has none the login can see. */
async function restReview(pr: string, reviewId: number): Promise<Record<string, any> | null> {
	const path = reviewPath(pr, reviewId)
	const res = await ghRest(path, { host: prHost(pr) })
	if (res.status === 404) return null
	if (!res.ok) throw new Error(`gh api ${path}: ${res.error}`)
	return JSON.parse(res.text)
}

/** One review. A pending review is visible only to its author, so another login reads it as missing, not as an error. */
export async function reviewById(pr: string, reviewId: number): Promise<ReviewById> {
	const review = await restReview(pr, reviewId)
	if (!review) return { missing: true }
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
	| { missing: true; viewerLogin?: string }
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
			viewerLogin?: string
	  }

/** The diff lines GitHub shows above an inline comment: the last few of its hunk. */
const HUNK_TAIL = 6

function parseReviewFiles(filesText: string): ReviewFile[] {
	try {
		const rawFiles = JSON.parse(filesText) as Record<string, unknown>[]
		if (!Array.isArray(rawFiles)) return []
		return rawFiles.map((f) => ({
			path: String(f.filename ?? ''),
			previousPath: typeof f.previous_filename === 'string' && f.previous_filename ? f.previous_filename : null,
			status: String(f.status ?? 'modified'),
			additions: Number(f.additions ?? 0),
			deletions: Number(f.deletions ?? 0),
			patch: typeof f.patch === 'string' ? f.patch : null
		}))
	} catch {
		return []
	}
}

type GqlCommentNode = {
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
type GqlPrMeta = { state: string; headRefOid: string; title?: string | null; changedFiles?: number | null }
type DetailNode = { state: string; body: string | null; pullRequest: GqlPrMeta; comments: { totalCount: number; nodes: GqlCommentNode[] } }
type IdsNode = { state: string; comments: { nodes: { id?: string | null }[] } }

const DETAIL_FIELDS = `state body pullRequest { state headRefOid title changedFiles }
	comments(first: 100) { totalCount nodes { id path line startLine originalLine originalStartLine outdated diffHunk body } }`
const IDS_FIELDS = 'state comments(first: 100) { nodes { id } }'

const sameReviewId = (node: { fullDatabaseId?: string | number | null }, reviewId: number) =>
	node.fullDatabaseId !== undefined && node.fullDatabaseId !== null && String(node.fullDatabaseId) === String(reviewId)

/**
 * A review's node with `fields`, found in as few round trips as GitHub allows: by its cached node id; else among the
 * PR's pending and last ten reviews, in one query; else, on a PR with more reviews, by the node id REST gives. Null
 * when the login can see no such review (a pending review is its author's alone).
 */
async function reviewNode<T>(pr: string, reviewId: number, fields: string): Promise<{ node: T | null; viewerLogin?: string }> {
	const host = prHost(pr)
	const key = reviewNodeKey(pr, reviewId)
	const byId = async (id: string) => {
		setBounded(reviewNodeIds, key, id, REVIEW_NODE_CACHE_MAX)
		const data = await ghGraphQl<{ viewer?: { login?: string }; node: T | null }>(
			`query($id: ID!) { viewer { login } node(id: $id) { ... on PullRequestReview { ${fields} } } }`,
			{ id },
			{ host, partial: true }
		)
		if (!data.node) reviewNodeIds.delete(key)
		return { node: data.node, viewerLogin: data.viewer?.login || undefined }
	}
	const cached = reviewNodeIds.get(key)
	if (cached) return byId(cached)

	const ref = parsePrUrl(pr)
	type Listed = { id?: string | null; fullDatabaseId?: string | number | null }
	const data = await ghGraphQl<{
		viewer?: { login?: string }
		repository?: {
			pullRequest?: (GqlPrMeta & { pending?: { nodes: (Listed & T)[] }; recent?: { totalCount?: number; nodes: Listed[] } }) | null
		} | null
	}>(
		`query($owner: String!, $name: String!, $pr: Int!) { viewer { login } repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
	state headRefOid title changedFiles
	pending: reviews(states: [PENDING], last: 10) { nodes { id fullDatabaseId ${fields} } }
	recent: reviews(last: 10) { totalCount nodes { id fullDatabaseId } }
} } }`,
		{ owner: ref.owner, name: ref.name, pr: ref.number },
		{ host, partial: true }
	)
	const viewerLogin = data.viewer?.login || undefined
	const pull = data.repository?.pullRequest
	if (!pull) return { node: null, viewerLogin }
	const pending = (pull.pending?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
	if (pending) {
		if (pending.id) setBounded(reviewNodeIds, key, pending.id, REVIEW_NODE_CACHE_MAX)
		const { state, headRefOid, title, changedFiles } = pull
		return { node: { pullRequest: { state, headRefOid, title, changedFiles }, ...pending }, viewerLogin }
	}
	const recent = (pull.recent?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
	if (recent?.id) return { ...(await byId(recent.id)), viewerLogin }
	if ((pull.recent?.totalCount ?? 0) <= 10) return { node: null, viewerLogin }
	const review = await restReview(pr, reviewId)
	return review?.node_id ? { ...(await byId(review.node_id)), viewerLogin } : { node: null, viewerLogin }
}

async function fetchPrFiles(host: string, ref: PrRef, etag: string | null) {
	const res = await ghRest(`repos/${ref.owner}/${ref.name}/pulls/${ref.number}/files?per_page=100`, {
		host,
		...(etag && { headers: { 'If-None-Match': etag } })
	})
	if (res.status === 304) return { ok: true, notModified: true, etag, files: null }
	if (!res.ok) return { ok: false, notModified: false, etag: null, files: null }
	return { ok: true, notModified: false, etag: res.etag, files: parseReviewFiles(res.text) }
}

/**
 * A review's summary, inline comments, and PR file diffs, for inspecting and editing a pending review before it is
 * submitted. The changed files are read beside the review (or reused when the head has not moved), so opening a PR
 * takes one round trip.
 */
export async function reviewDetail(
	pr: string,
	reviewId: number,
	opts: { expectedHead?: string; bypassFilesCache?: boolean } = {}
): Promise<ReviewDetail> {
	const host = prHost(pr)
	const ref = parsePrUrl(pr)
	const filesKey = prKey(pr)
	const cachedFiles = prFilesCache.get(filesKey)
	const reuseFiles =
		!!opts.expectedHead &&
		!opts.bypassFilesCache &&
		cachedFiles?.head === opts.expectedHead &&
		Date.now() - cachedFiles.fetchedAt < PR_FILES_TTL_MS
	const filesPromise = reuseFiles ? null : fetchPrFiles(host, ref, opts.bypassFilesCache ? null : (cachedFiles?.etag ?? null)).catch(() => null)

	const { node: review, viewerLogin } = await reviewNode<DetailNode>(pr, reviewId, DETAIL_FIELDS)
	if (viewerLogin) primeLogin(viewerLogin, host)
	if (!review) return { missing: true, ...(viewerLogin && { viewerLogin }) }
	const meta = review.pullRequest

	const keepFiles = (files: ReviewFile[], etag: string | null) =>
		setBounded(prFilesCache, filesKey, { head: meta.headRefOid, etag, files, fetchedAt: Date.now() }, PR_FILES_CACHE_MAX)
	let files: ReviewFile[] = []
	if (!filesPromise && cachedFiles?.head === meta.headRefOid) {
		files = cachedFiles.files
	} else {
		// Read beside the review, or now when the PR moved to a new head since the cached files.
		const res = await (filesPromise ?? fetchPrFiles(host, ref, null).catch(() => null))
		if (res?.notModified && cachedFiles) {
			files = cachedFiles.files
			keepFiles(files, res.etag)
		} else if (res?.files) {
			files = res.files
			keepFiles(files, res.etag)
		}
	}

	const comments: ReviewComment[] = review.comments.nodes.map((c) => ({
		id: c.id ?? '',
		path: c.path,
		// An outdated comment has no line on the current diff, only the one it was written on.
		line: c.line ?? c.originalLine,
		startLine: c.startLine ?? c.originalStartLine,
		outdated: c.outdated,
		hunk: (c.diffHunk ?? '').split('\n').slice(-HUNK_TAIL).join('\n'),
		body: c.body ?? ''
	}))
	const changedFiles = typeof meta.changedFiles === 'number' ? meta.changedFiles : files.length
	return {
		missing: false,
		state: review.state,
		body: review.body ?? '',
		comments,
		more: review.comments.totalCount - comments.length,
		files,
		moreFiles: Math.max(0, changedFiles - files.length),
		prState: meta.state,
		prHead: meta.headRefOid,
		prTitle: meta.title ?? '',
		...(viewerLogin && { viewerLogin })
	}
}

export type ReviewCommentIdsResult = { missing: true } | { missing: false; state: string; ids: Set<string> }

const idsOf = (node: IdsNode): ReviewCommentIdsResult => ({
	missing: false,
	state: node.state,
	ids: new Set(node.comments.nodes.map((c) => c.id).filter((id): id is string => !!id))
})

/** The comment node IDs currently attached to a pending review, used to verify deletions before running them. */
export async function reviewCommentIds(pr: string, reviewId: number): Promise<ReviewCommentIdsResult> {
	const { node } = await reviewNode<IdsNode>(pr, reviewId, IDS_FIELDS)
	return node ? idsOf(node) : { missing: true }
}

type IdsOutcome = { ok: true; value: ReviewCommentIdsResult } | { ok: false; error: Error }
const NODE_ID_RE = /^[A-Za-z0-9_=+/-]{4,200}$/

/** `reviewCommentIds` for several reviews: those whose node id is cached are read in one `nodes(ids:)` query per host. */
export async function reviewCommentIdsBatch(items: { url: string; reviewId: number }[]): Promise<Map<number, IdsOutcome>> {
	const out = new Map<number, IdsOutcome>()
	const settle = (reviewId: number, work: Promise<ReviewCommentIdsResult>) =>
		work.then(
			(value) => void out.set(reviewId, { ok: true, value }),
			(error) => void out.set(reviewId, { ok: false, error: error as Error })
		)
	const byHost = new Map<string, { url: string; reviewId: number; nodeId: string }[]>()
	const single: Promise<void>[] = []
	for (const item of items) {
		const nodeId = reviewNodeIds.get(reviewNodeKey(item.url, item.reviewId))
		if (!nodeId || !NODE_ID_RE.test(nodeId)) {
			single.push(settle(item.reviewId, reviewCommentIds(item.url, item.reviewId)))
			continue
		}
		const host = prHost(item.url)
		byHost.set(host, [...(byHost.get(host) ?? []), { ...item, nodeId }])
	}
	const batched = [...byHost].map(async ([host, batch]) => {
		// The ids go into the query text: `gh` has no portable way to pass a list variable.
		const read = ghGraphQl<{ nodes: (IdsNode | null)[] }>(
			`query { nodes(ids: [${batch.map((b) => JSON.stringify(b.nodeId)).join(', ')}]) { ... on PullRequestReview { ${IDS_FIELDS} } } }`,
			{},
			{ host, partial: true }
		)
		await Promise.all(
			batch.map((item, i) =>
				settle(
					item.reviewId,
					read.then((data) => {
						const node = data.nodes?.[i]
						if (node?.state) return idsOf(node)
						reviewNodeIds.delete(reviewNodeKey(item.url, item.reviewId))
						return { missing: true as const }
					})
				)
			)
		)
	})
	await Promise.all([...single, ...batched])
	return out
}

/** Deletes inline comments from a pending review, all in one GraphQL mutation. */
export async function deleteReviewComments(commentIds: string[], host = 'github.com') {
	if (!commentIds.length) return
	const vars: Record<string, string> = {}
	const defs: string[] = []
	const fields: string[] = []
	commentIds.forEach((id, i) => {
		vars[`c${i}`] = id
		defs.push(`$c${i}: ID!`)
		fields.push(`d${i}: deletePullRequestReviewComment(input: { id: $c${i} }) { pullRequestReview { id } }`)
	})
	await ghGraphQl(`mutation(${defs.join(', ')}) { ${fields.join(' ')} }`, vars, { host })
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
	const ref = parsePrUrl(pr)
	const data = await ghGraphQl(REVIEW_QUERIES.state, { owner: ref.owner, name: ref.name, pr: ref.number }, { host: prHost(pr) })
	const pull = data.repository.pullRequest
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
	const rawSections: string[][] = []
	let current: string[] = []
	for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
		if (line.startsWith('diff --git ')) {
			if (current.length) rawSections.push(current)
			current = [line]
			continue
		}
		if (line.startsWith('@@ ')) continue
		current.push(line)
	}
	if (current.length) rawSections.push(current)
	const sections = rawSections.map((lines) => {
		const isBinary = lines.some((l) => l.startsWith('Binary files ') || l === 'GIT binary patch')
		// Keep `index <old>..<new>` for binary diffs (which have no text hunks) so binary replacements change the hash.
		return (isBinary ? lines : lines.filter((l) => !l.startsWith('index '))).join('\n')
	})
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
	const host = prHost(pr)
	const result = await gh([
		'api',
		`repos/${ref.owner}/${ref.name}/compare/${since}...${head}`,
		...hostFlags(host),
		'--jq',
		'{status:.status,total_commits:.total_commits,parents:[.commits[].parents | length]}'
	])
	// A force push can leave GitHub without the old head: the push cannot be shown to be merges only, so it counts.
	if (!result.ok && /HTTP 404/.test(result.err)) return false
	if (!result.ok) throw new Error(`gh api compare: ${result.err || result.out || 'failed'}`)
	const parsed = JSON.parse(result.out) as { status?: string; total_commits?: number; parents?: number[] }
	const status = String(parsed.status ?? '')
	const parents = Array.isArray(parsed.parents) ? parsed.parents : []
	const total = typeof parsed.total_commits === 'number' ? parsed.total_commits : parents.length
	// A rewind (`behind`) or diverged force push returns empty commits or non-merge rewrites; never treat as merge-only.
	if (status !== 'identical' && status !== 'ahead') return false
	if (total !== parents.length) return false
	return parents.every((p) => p > 1)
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
	const res = await ghRest(`${reviewPath(pr, reviewId)}/events`, { host: prHost(pr), method: 'POST', body: body === undefined ? { event } : { event, body } })
	if (!res.ok) throw new Error(`gh api -X POST: ${res.error}`)
	const review = JSON.parse(res.text) as { html_url: string; submitted_at: string }
	return { url: review.html_url, submittedAt: review.submitted_at }
}

/** Only a pending review can be deleted; GitHub refuses a submitted one. */
export async function deletePendingReview(pr: string, reviewId: number) {
	const res = await ghRest(reviewPath(pr, reviewId), { host: prHost(pr), method: 'DELETE' })
	if (!res.ok) throw new Error(`gh api -X DELETE: ${res.error}`)
}
