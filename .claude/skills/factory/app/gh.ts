// Runs GitHub's `gh`. The CLI runs it in the thread's environment for every read and write, so the
// identity is always the thread's; the service runs only the read, with its own login, while an issue
// waits. FACTORY_GH points at another binary, which is what the tests use.
//
// For latency-sensitive GitHub API calls (review panel open/submit, login, review state), the module
// uses direct keep-alive `fetch` with the token from `gh auth token` (cached in memory, invalidated if
// `hosts.yml` changes or on HTTP 401), falling back to spawning `gh` whenever FACTORY_GH is set or no
// token can be resolved.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const ghBinary = () => process.env.FACTORY_GH || 'gh'

const TOKEN_TTL_MS = 5 * 60 * 1000
const TOKEN_FAIL_TTL_MS = 60 * 1000
const LOGIN_TTL_MS = 10 * 60 * 1000
const PR_FILES_TTL_MS = 10 * 60 * 1000
const REVIEW_NODE_CACHE_MAX = 500
const PR_FILES_CACHE_MAX = 100
const API_TIMEOUT_MS = 30_000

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
	if (process.env.FACTORY_GH_API_URL) return `${process.env.FACTORY_GH_API_URL.replace(/\/+$/, '')}/graphql`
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

type TokenEntry = { token: string | null; mtime: number; fetchedAt: number }
type LoginEntry = { login: string; token: string; fetchedAt: number }
type PrFilesEntry = { head: string; etag: string | null; files: ReviewFile[]; fetchedAt: number }
const tokenCache = new Map<string, TokenEntry>()
const tokenInflight = new Map<string, Promise<string | null>>()
const loginCache = new Map<string, LoginEntry>()
const loginInflight = new Map<string, Promise<string>>()
const reviewNodeIds = new Map<string, string>()
const prFilesCache = new Map<string, PrFilesEntry>()

const reviewNodeKey = (pr: string, reviewId: number) => `${pr.toLowerCase()}#${reviewId}`

export function clearGhCache() {
	tokenCache.clear()
	tokenInflight.clear()
	loginCache.clear()
	loginInflight.clear()
	reviewNodeIds.clear()
	prFilesCache.clear()
}

export function forgetReviewNode(pr: string, reviewId: number) {
	reviewNodeIds.delete(reviewNodeKey(pr, reviewId))
}

function invalidateAuth(host: string) {
	tokenCache.delete(host)
	loginCache.delete(host)
}

function cachedTokenSync(host: string): string | null {
	const envTok = envTokenFor(host)
	if (envTok) return envTok
	const entry = tokenCache.get(host)
	if (!entry || !entry.token) return null
	if (Date.now() - entry.fetchedAt >= TOKEN_TTL_MS) return null
	if (ghHostsMtime() !== entry.mtime) return null
	return entry.token
}

async function resolveToken(host = 'github.com'): Promise<string | null> {
	if (!useDirectApi()) return null
	const envTok = envTokenFor(host)
	if (envTok) return envTok
	const mtime = ghHostsMtime()
	const now = Date.now()
	const entry = tokenCache.get(host)
	if (entry && entry.mtime === mtime && now - entry.fetchedAt < (entry.token ? TOKEN_TTL_MS : TOKEN_FAIL_TTL_MS)) {
		return entry.token
	}
	const pending = tokenInflight.get(host)
	if (pending) return pending
	const args = host === 'github.com' ? ['auth', 'token'] : ['auth', 'token', '--hostname', host]
	const req = gh(args)
		.then((res) => {
			const token = res.ok && res.out ? res.out : null
			tokenCache.set(host, { token, mtime: ghHostsMtime(), fetchedAt: Date.now() })
			return token
		})
		.finally(() => {
			if (tokenInflight.get(host) === req) tokenInflight.delete(host)
		})
	tokenInflight.set(host, req)
	return req
}

export function cachedLogin(host = 'github.com'): string | null {
	if (!useDirectApi()) return null
	const token = cachedTokenSync(host)
	if (!token) return null
	const entry = loginCache.get(host)
	if (!entry || entry.token !== token) return null
	if (Date.now() - entry.fetchedAt >= LOGIN_TTL_MS) return null
	return entry.login
}

export function primeLogin(loginValue: string, host = 'github.com') {
	if (!useDirectApi() || !loginValue) return
	const token = cachedTokenSync(host)
	if (!token) return
	loginCache.set(host, { login: loginValue, token, fetchedAt: Date.now() })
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

type RestResponse = { status: number; ok: boolean; text: string; etag: string | null }

async function ghRest(
	host: string,
	path: string,
	opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<RestResponse | null> {
	let token = await resolveToken(host)
	if (!token) return null
	const url = `${apiBase(host)}/${path.replace(/^\/+/, '')}`
	const method = opts.method ?? 'GET'
	const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)
	const send = async (tok: string): Promise<RestResponse> => {
		const res = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${tok}`,
				Accept: 'application/vnd.github+json',
				'X-GitHub-Api-Version': '2022-11-28',
				'User-Agent': 'hanzio-factory',
				...(payload !== undefined && { 'Content-Type': 'application/json' }),
				...opts.headers
			},
			...(payload !== undefined && { body: payload }),
			signal: AbortSignal.timeout(API_TIMEOUT_MS)
		})
		const text = res.status === 204 || res.status === 304 ? '' : await res.text()
		return { status: res.status, ok: res.ok, text, etag: res.headers.get('etag') }
	}
	let res = await send(token)
	if (res.status === 401 && !envTokenFor(host)) {
		invalidateAuth(host)
		const fresh = await resolveToken(host)
		if (fresh && fresh !== token) {
			token = fresh
			res = await send(token)
		}
	}
	return res
}

async function ghGraphql<T>(
	host: string,
	query: string,
	variables: Record<string, unknown>,
	opts: { allowNodeNotFound?: boolean; allowIgnorableNodeErrors?: boolean } = {}
): Promise<T | null> {
	let token = await resolveToken(host)
	if (!token) return null
	const url = graphqlUrl(host)
	const payload = JSON.stringify({ query, variables })
	const send = async (tok: string) => {
		const res = await fetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${tok}`,
				Accept: 'application/vnd.github+json',
				'Content-Type': 'application/json',
				'User-Agent': 'hanzio-factory'
			},
			body: payload,
			signal: AbortSignal.timeout(API_TIMEOUT_MS)
		})
		const text = await res.text()
		return { status: res.status, ok: res.ok, text }
	}
	let res = await send(token)
	if (res.status === 401 && !envTokenFor(host)) {
		invalidateAuth(host)
		const fresh = await resolveToken(host)
		if (fresh && fresh !== token) {
			token = fresh
			res = await send(token)
		}
	}
	if (!res.ok) throw new Error(`gh api graphql: ${formatApiError(res.status, res.text)}`)
	const parsed = JSON.parse(res.text) as { data?: T; errors?: { type?: string; message?: string }[] }
	if (parsed.errors?.length) {
		const ignoreTypes = opts.allowIgnorableNodeErrors
			? (t?: string) => t === 'NOT_FOUND' || t === 'FORBIDDEN'
			: opts.allowNodeNotFound
				? (t?: string) => t === 'NOT_FOUND'
				: null
		if (ignoreTypes && parsed.errors.every((e) => ignoreTypes(e.type)) && parsed.data) {
			return parsed.data
		}
		throw new Error(`gh api graphql: ${parsed.errors.map((e) => e.message || e.type || 'GraphQL error').join('; ')}`)
	}
	if (parsed.data === undefined || parsed.data === null) {
		throw new Error('gh api graphql: empty data in HTTP 200 response')
	}
	return parsed.data
}

/** Transient GitHub gateway/network errors that are safe to retry on read-only GraphQL/REST calls. */
export const TRANSIENT_GH_RE =
	/HTTP 50[234]|timed? ?out|ECONNRESET|connection reset|unexpected EOF|TLS handshake|Something went wrong while executing/i
export const GH_RETRY_DELAYS_MS = [400, 1200]

/**
 * Runs a GitHub GraphQL query via direct keep-alive HTTP when available (falling back to `gh api graphql`
 * when `FACTORY_GH` is set or no token resolves) with automatic transient-error retries.
 */
export async function ghGraphQl<T = Record<string, any>>(
	query: string,
	vars: Record<string, string | null> = {},
	opts: { host?: string; retryDelaysMs?: number[]; allowIgnorableNodeErrors?: boolean } = {}
): Promise<T> {
	const delays = opts.retryDelaysMs ?? GH_RETRY_DELAYS_MS
	let args: string[] | null = null
	for (let attempt = 0; ; attempt++) {
		if (useDirectApi()) {
			try {
				const cleanVars: Record<string, unknown> = {}
				for (const [k, v] of Object.entries(vars)) {
					if (v !== null && v !== undefined) cleanVars[k] = v
				}
				const direct = await ghGraphql<T>(opts.host ?? 'github.com', query, cleanVars, {
					allowIgnorableNodeErrors: opts.allowIgnorableNodeErrors
				})
				if (direct !== null) return direct
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				if (attempt >= delays.length || !TRANSIENT_GH_RE.test(message)) throw error
				await Bun.sleep(delays[attempt]!)
				continue
			}
		}
		if (!args) {
			args = ['api', 'graphql', '-f', `query=${query}`]
			for (const [k, v] of Object.entries(vars)) {
				if (v !== null) args.push('-f', `${k}=${v}`)
			}
		}
		const res = await gh(args)
		type GraphQlWire = { data?: T | null; errors?: { message: string; type?: string }[] }
		let parsed: GraphQlWire | null = null
		try {
			parsed = res.out ? (JSON.parse(res.out) as GraphQlWire) : null
		} catch {
			parsed = null
		}
		const errors = parsed?.errors
		const onlyIgnorable =
			opts.allowIgnorableNodeErrors === true &&
			!!errors?.length &&
			errors.every((e) => e.type === 'NOT_FOUND' || e.type === 'FORBIDDEN')
		if (parsed?.data && (res.ok || onlyIgnorable)) return parsed.data
		const message = errors?.length ? errors.map((e) => e.message).join('; ') : res.err || res.out || 'GitHub GraphQL call failed'
		if (attempt >= delays.length || !TRANSIENT_GH_RE.test(message)) throw new Error(message)
		await Bun.sleep(delays[attempt]!)
	}
}

/**
 * Direct keep-alive REST GET when direct API mode is enabled and a token resolves, returning `null`
 * so callers fall back to spawning `gh api <path>`.
 */
export async function ghRestGetDirect(
	path: string,
	host = 'github.com'
): Promise<{ ok: boolean; status: number; text: string } | null> {
	if (!useDirectApi()) return null
	const res = await ghRest(host, path)
	if (!res) return null
	return { ok: res.ok, status: res.status, text: res.text }
}

export type GhResult = { ok: boolean; out: string; err: string }

export async function gh(args: string[], stdin?: string, opts?: { cwd?: string }): Promise<GhResult> {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([ghBinary(), ...args], {
			stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
			...(opts?.cwd ? { cwd: opts.cwd } : {}),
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

const hostFlags = (host: string) => (host && host !== 'github.com' ? ['--hostname', host] : [])

export async function login(host = 'github.com'): Promise<string> {
	if (useDirectApi()) {
		const hit = cachedLogin(host)
		if (hit) return hit
		const token = await resolveToken(host)
		if (token) {
			const cached = loginCache.get(host)
			if (cached && cached.token === token && Date.now() - cached.fetchedAt < LOGIN_TTL_MS) return cached.login
			const inflight = loginInflight.get(host)
			if (inflight) return inflight
			const req = (async () => {
				const res = await ghRest(host, 'user')
				if (!res) return must(['api', ...hostFlags(host), 'user', '--jq', '.login'])
				if (!res.ok) throw new Error(`gh api user: ${formatApiError(res.status, res.text)}`)
				const user = JSON.parse(res.text) as { login: string }
				if (!user.login) throw new Error('gh api user: missing login')
				const currentTok = cachedTokenSync(host) ?? token
				loginCache.set(host, { login: user.login, token: currentTok, fetchedAt: Date.now() })
				return user.login
			})().finally(() => {
				if (loginInflight.get(host) === req) loginInflight.delete(host)
			})
			loginInflight.set(host, req)
			return req
		}
	}
	return must(['api', ...hostFlags(host), 'user', '--jq', '.login'])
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
	search: async (q: string) => {
		const data = await ghGraphql('github.com', SEARCH, { q })
		if (data !== null) return { data }
		return JSON.parse(await must(['api', 'graphql', '-f', `query=${SEARCH}`, '-f', `q=${q}`]))
	},
	state: async (pr: string) => {
		const ref = parsePrUrl(pr)
		const host = prHost(pr)
		const data = await ghGraphql(host, STATE, { owner: ref.owner, name: ref.name, pr: ref.number })
		if (data !== null) return { data }
		return JSON.parse(
			await must(['api', 'graphql', ...hostFlags(host), '-f', `query=${STATE}`, '-f', `owner=${ref.owner}`, '-f', `name=${ref.name}`, '-F', `pr=${ref.number}`])
		)
	}
}

type RawReviewer = { login?: string; slug?: string } | null

// A reviewer GitHub can no longer name (a deleted account, a mannequin) is dropped.
const reviewers = (nodes: { requestedReviewer: RawReviewer }[]) =>
	nodes.flatMap(({ requestedReviewer: r }): Reviewer[] => (r?.login ? [{ login: r.login }] : r?.slug ? [{ team: r.slug }] : []))

async function searchPrs(repo: string, qualifier: string): Promise<ReviewRequestHit[]> {
	const raw = await reviewReads.search(`is:pr is:open draft:false repo:${repo} ${qualifier}`)
	const rawNodes = Array.isArray(raw?.data?.search?.nodes) ? (raw.data.search.nodes as Record<string, any>[]) : []
	const nodes = rawNodes.filter((n) => n && typeof n === 'object' && typeof n.number === 'number')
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
		requested: reviewers(Array.isArray(node.reviewRequests?.nodes) ? node.reviewRequests.nodes : [])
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
	const host = prHost(pr)
	const direct = await ghRest(host, path)
	let raw: string
	if (direct) {
		if (direct.status === 404) return { missing: true }
		if (!direct.ok) throw new Error(`gh api ${path}: ${formatApiError(direct.status, direct.text)}`)
		raw = direct.text
	} else {
		const result = await gh(['api', ...hostFlags(host), path])
		if (!result.ok && /HTTP 404/.test(result.err)) return { missing: true }
		if (!result.ok) throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
		raw = result.out
	}
	const review = JSON.parse(raw) as {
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
	if (!filesText.trim()) return []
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
type GqlReviewBody = {
	id?: string | null
	fullDatabaseId?: string | number | null
	databaseId?: number | null
	state: string
	body: string | null
	comments: { totalCount: number; nodes: GqlCommentNode[] }
}
type GqlPrMeta = { state: string; headRefOid: string; title?: string | null; changedFiles?: number | null }
type GqlReviewNode = (GqlReviewBody & { pullRequest: GqlPrMeta }) | null

const REVIEW_COMMENT_FIELDS = `totalCount nodes { id path line startLine originalLine originalStartLine outdated diffHunk body }`
const REVIEW_NODE_QUERY = `query($id: ID!) { viewer { login } node(id: $id) { ... on PullRequestReview { id state body pullRequest { state headRefOid title changedFiles } comments(first: 100) { ${REVIEW_COMMENT_FIELDS} } } } }`
const REVIEW_PR_QUERY = `query($owner: String!, $name: String!, $pr: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      state headRefOid title changedFiles
      pending: reviews(states: [PENDING], last: 10) {
        nodes { id fullDatabaseId state body comments(first: 100) { ${REVIEW_COMMENT_FIELDS} } }
      }
      recent: reviews(last: 10) {
        totalCount
        nodes { id fullDatabaseId state body }
      }
    }
  }
}`

const sameReviewId = (node: { fullDatabaseId?: string | number | null; databaseId?: number | null }, reviewId: number) => {
	const raw = node.fullDatabaseId ?? node.databaseId
	return raw !== undefined && raw !== null && String(raw) === String(reviewId)
}

function mapReviewComments(nodes: GqlCommentNode[]): ReviewComment[] {
	// An outdated comment has no line on the current diff, only the one it was written on.
	return nodes.map((c) => ({
		id: c.id ?? '',
		path: c.path,
		line: c.line ?? c.originalLine,
		startLine: c.startLine ?? c.originalStartLine,
		outdated: c.outdated,
		hunk: (c.diffHunk ?? '').split('\n').slice(-HUNK_TAIL).join('\n'),
		body: c.body ?? ''
	}))
}

async function fetchPrFilesDirect(host: string, ref: PrRef, etag?: string | null) {
	const res = await ghRest(host, `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/files?per_page=100`, {
		...(etag ? { headers: { 'If-None-Match': etag } } : {})
	})
	if (!res) return null
	if (res.status === 304) return { ok: true, notModified: true, etag: res.etag ?? etag ?? null, files: null as ReviewFile[] | null }
	if (!res.ok) return { ok: false, notModified: false, etag: null as string | null, files: [] as ReviewFile[] }
	return { ok: true, notModified: false, etag: res.etag, files: parseReviewFiles(res.text) }
}

/** A review's summary, inline comments, and PR file diffs, for inspecting and editing a pending review before it is
 * submitted. In direct HTTP mode, queries the pending review directly via GraphQL (or cached `node_id`) in parallel
 * with changed files so opening a PR takes a single round-trip instead of three sequential `gh` spawns. */
export async function reviewDetail(
	pr: string,
	reviewId: number,
	opts: { expectedHead?: string; bypassFilesCache?: boolean } = {}
): Promise<ReviewDetail> {
	const path = reviewPath(pr, reviewId)
	const host = prHost(pr)
	const ref = parsePrUrl(pr)
	const nodeKey = reviewNodeKey(pr, reviewId)
	const prKey = pr.toLowerCase()

	if (useDirectApi() && (await resolveToken(host))) {
		const cachedFiles = prFilesCache.get(prKey)
		const canReuseFiles =
			!!opts.expectedHead &&
			!opts.bypassFilesCache &&
			!!cachedFiles &&
			cachedFiles.head === opts.expectedHead &&
			Date.now() - cachedFiles.fetchedAt < PR_FILES_TTL_MS
		const filesPromise = canReuseFiles ? null : fetchPrFilesDirect(host, ref, opts.bypassFilesCache ? null : cachedFiles?.etag)

		let review: GqlReviewBody | null = null
		let prMeta: GqlPrMeta | null = null
		let viewerLogin: string | undefined

		const cachedNodeId = reviewNodeIds.get(nodeKey)
		if (cachedNodeId) {
			const gql = await ghGraphql<{ viewer?: { login?: string }; node: GqlReviewNode }>(
				host,
				REVIEW_NODE_QUERY,
				{ id: cachedNodeId },
				{ allowNodeNotFound: true }
			)
			viewerLogin = gql?.viewer?.login || undefined
			if (viewerLogin) primeLogin(viewerLogin, host)
			if (gql?.node) {
				review = gql.node
				prMeta = gql.node.pullRequest
			} else {
				reviewNodeIds.delete(nodeKey)
			}
		} else {
			type PrQueryData = {
				viewer?: { login?: string }
				repository?: {
					pullRequest?:
						| (GqlPrMeta & {
								pending?: { nodes: GqlReviewBody[] }
								recent?: { totalCount?: number; nodes: { id?: string | null; fullDatabaseId?: string | number | null; databaseId?: number | null; state: string; body: string | null }[] }
						  })
						| null
				} | null
			}
			const gql = await ghGraphql<PrQueryData>(host, REVIEW_PR_QUERY, { owner: ref.owner, name: ref.name, pr: ref.number })
			viewerLogin = gql?.viewer?.login || undefined
			if (viewerLogin) primeLogin(viewerLogin, host)
			const pull = gql?.repository?.pullRequest ?? null
			if (pull) {
				prMeta = { state: pull.state, headRefOid: pull.headRefOid, title: pull.title, changedFiles: pull.changedFiles }
				const pendingMatch = (pull.pending?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
				if (pendingMatch) {
					if (pendingMatch.id) setBounded(reviewNodeIds, nodeKey, pendingMatch.id, REVIEW_NODE_CACHE_MAX)
					review = pendingMatch
				} else {
					const recentMatch = (pull.recent?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
					if (recentMatch?.id) {
						setBounded(reviewNodeIds, nodeKey, recentMatch.id, REVIEW_NODE_CACHE_MAX)
						const nodeData = await ghGraphql<{ node: GqlReviewNode }>(
							host,
							REVIEW_NODE_QUERY,
							{ id: recentMatch.id },
							{ allowNodeNotFound: true }
						)
						if (nodeData?.node) {
							review = nodeData.node
							prMeta = nodeData.node.pullRequest
						}
					} else if ((pull.recent?.totalCount ?? 0) > 10) {
						const restRev = await ghRest(host, path)
						if (restRev && restRev.status !== 404) {
							if (!restRev.ok) throw new Error(`gh api ${path}: ${formatApiError(restRev.status, restRev.text)}`)
							const { node_id } = JSON.parse(restRev.text) as { node_id: string }
							if (node_id) {
								setBounded(reviewNodeIds, nodeKey, node_id, REVIEW_NODE_CACHE_MAX)
								const nodeData = await ghGraphql<{ node: GqlReviewNode }>(
									host,
									REVIEW_NODE_QUERY,
									{ id: node_id },
									{ allowNodeNotFound: true }
								)
								if (nodeData?.node) {
									review = nodeData.node
									prMeta = nodeData.node.pullRequest
								}
							}
						}
					}
				}
			}
		}

		if (!review || !prMeta) {
			// Avoid unhandled rejection if filesPromise was started.
			filesPromise?.catch(() => {})
			return { missing: true, ...(viewerLogin && { viewerLogin }) }
		}

		let files: ReviewFile[] = []
		if (filesPromise) {
			const filesRes = await filesPromise.catch(() => null)
			if (filesRes?.ok) {
				if (filesRes.notModified && cachedFiles) {
					files = cachedFiles.files
					setBounded(prFilesCache, prKey, { ...cachedFiles, head: prMeta.headRefOid, etag: filesRes.etag, fetchedAt: Date.now() }, PR_FILES_CACHE_MAX)
				} else if (filesRes.files) {
					files = filesRes.files
					setBounded(prFilesCache, prKey, { head: prMeta.headRefOid, etag: filesRes.etag, files, fetchedAt: Date.now() }, PR_FILES_CACHE_MAX)
				}
			}
		} else if (cachedFiles && cachedFiles.head === prMeta.headRefOid) {
			files = cachedFiles.files
		} else {
			// The PR moved to a new head since our cached files: fetch the fresh diff now.
			const filesRes = await fetchPrFilesDirect(host, ref, null).catch(() => null)
			if (filesRes?.ok && filesRes.files) {
				files = filesRes.files
				setBounded(prFilesCache, prKey, { head: prMeta.headRefOid, etag: filesRes.etag, files, fetchedAt: Date.now() }, PR_FILES_CACHE_MAX)
			}
		}

		const comments = mapReviewComments(review.comments.nodes)
		const changedFiles = typeof prMeta.changedFiles === 'number' ? prMeta.changedFiles : files.length
		return {
			missing: false,
			state: review.state,
			body: review.body ?? '',
			comments,
			more: review.comments.totalCount - comments.length,
			files,
			moreFiles: Math.max(0, changedFiles - files.length),
			prState: prMeta.state,
			prHead: prMeta.headRefOid,
			prTitle: prMeta.title ?? '',
			...(viewerLogin && { viewerLogin })
		}
	}

	// Fallback (`gh` CLI / tests with FACTORY_GH): start `/files` immediately in parallel with `review-by-id`.
	const query = `query($id: ID!) { node(id: $id) { ... on PullRequestReview { state body pullRequest { state headRefOid title changedFiles }
		comments(first: 100) { ${REVIEW_COMMENT_FIELDS} } } } }`
	const hf = hostFlags(host)
	const filesPromise = gh(['api', ...hf, `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/files?per_page=100`])
	const result = await gh(['api', ...hf, path])
	if (!result.ok && /HTTP 404/.test(result.err)) {
		filesPromise.catch(() => {})
		return { missing: true }
	}
	if (!result.ok) {
		filesPromise.catch(() => {})
		throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
	}
	const { node_id } = JSON.parse(result.out) as { node_id: string }
	const [out, filesRes] = await Promise.all([
		must(['api', 'graphql', ...hf, '-f', `id=${node_id}`, '-f', `query=${query}`]),
		filesPromise
	])
	const review = (JSON.parse(out) as { data: { node: GqlReviewNode } }).data.node
	// Gone between the two reads.
	if (!review) return { missing: true }
	const comments = mapReviewComments(review.comments.nodes)
	const files = filesRes.ok ? parseReviewFiles(filesRes.out) : []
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

export type ReviewCommentIdsResult = { missing: true } | { missing: false; state: string; ids: Set<string> }

const COMMENT_IDS_NODE_QUERY = `query($id: ID!) { node(id: $id) { ... on PullRequestReview { state comments(first: 100) { nodes { id } } } } }`
const COMMENT_IDS_NODES_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReview { id state comments(first: 100) { nodes { id } } } } }`
const COMMENT_IDS_PR_QUERY = `query($owner: String!, $name: String!, $pr: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      pending: reviews(states: [PENDING], last: 10) {
        nodes { id fullDatabaseId state comments(first: 100) { nodes { id } } }
      }
      recent: reviews(last: 10) {
        totalCount
        nodes { id fullDatabaseId state }
      }
    }
  }
}`

function toCommentIdSet(nodes: { id?: string | null }[]) {
	return new Set(nodes.map((c) => c.id).filter((id): id is string => typeof id === 'string' && id.length > 0))
}

/** The comment node IDs currently attached to a pending review, used to verify deletions before running them. */
export async function reviewCommentIds(pr: string, reviewId: number): Promise<ReviewCommentIdsResult> {
	const path = reviewPath(pr, reviewId)
	const host = prHost(pr)
	const nodeKey = reviewNodeKey(pr, reviewId)
	type ReviewIdsNode = { state: string; comments: { nodes: { id?: string | null }[] } } | null

	if (useDirectApi() && (await resolveToken(host))) {
		const cachedNodeId = reviewNodeIds.get(nodeKey)
		if (cachedNodeId) {
			const gql = await ghGraphql<{ node: ReviewIdsNode }>(host, COMMENT_IDS_NODE_QUERY, { id: cachedNodeId }, { allowNodeNotFound: true })
			if (!gql?.node) {
				reviewNodeIds.delete(nodeKey)
				return { missing: true }
			}
			return { missing: false, state: gql.node.state, ids: toCommentIdSet(gql.node.comments.nodes) }
		}
		const ref = parsePrUrl(pr)
		type PrIdsData = {
			repository?: {
				pullRequest?: {
					pending?: { nodes: { id?: string | null; fullDatabaseId?: string | number | null; databaseId?: number | null; state: string; comments: { nodes: { id?: string | null }[] } }[] }
					recent?: { totalCount?: number; nodes: { id?: string | null; fullDatabaseId?: string | number | null; databaseId?: number | null; state: string }[] }
				} | null
			} | null
		}
		const gql = await ghGraphql<PrIdsData>(host, COMMENT_IDS_PR_QUERY, { owner: ref.owner, name: ref.name, pr: ref.number })
		const pull = gql?.repository?.pullRequest ?? null
		if (pull) {
			const pendingMatch = (pull.pending?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
			if (pendingMatch) {
				if (pendingMatch.id) setBounded(reviewNodeIds, nodeKey, pendingMatch.id, REVIEW_NODE_CACHE_MAX)
				return { missing: false, state: pendingMatch.state, ids: toCommentIdSet(pendingMatch.comments.nodes) }
			}
			const recentMatch = (pull.recent?.nodes ?? []).find((n) => sameReviewId(n, reviewId))
			if (recentMatch) {
				if (recentMatch.id) setBounded(reviewNodeIds, nodeKey, recentMatch.id, REVIEW_NODE_CACHE_MAX)
				return { missing: false, state: recentMatch.state, ids: new Set() }
			}
			if ((pull.recent?.totalCount ?? 0) <= 10) return { missing: true }
		}
		const direct = await ghRest(host, path)
		if (direct) {
			if (direct.status === 404) return { missing: true }
			if (!direct.ok) throw new Error(`gh api ${path}: ${formatApiError(direct.status, direct.text)}`)
			const { node_id } = JSON.parse(direct.text) as { node_id: string }
			if (node_id) setBounded(reviewNodeIds, nodeKey, node_id, REVIEW_NODE_CACHE_MAX)
			const nodeGql = await ghGraphql<{ node: ReviewIdsNode }>(host, COMMENT_IDS_NODE_QUERY, { id: node_id }, { allowNodeNotFound: true })
			if (!nodeGql?.node) return { missing: true }
			return { missing: false, state: nodeGql.node.state, ids: toCommentIdSet(nodeGql.node.comments.nodes) }
		}
	}

	const hf = hostFlags(host)
	const result = await gh(['api', ...hf, path])
	if (!result.ok && /HTTP 404/.test(result.err)) return { missing: true }
	if (!result.ok) throw new Error(`gh api ${path}: ${result.err || result.out || 'failed'}`)
	const { node_id } = JSON.parse(result.out) as { node_id: string }
	const out = await must(['api', 'graphql', ...hf, '-f', `id=${node_id}`, '-f', `query=${COMMENT_IDS_NODE_QUERY}`])
	const review = (JSON.parse(out) as { data: { node: ReviewIdsNode } }).data.node
	if (!review) return { missing: true }
	return { missing: false, state: review.state, ids: toCommentIdSet(review.comments.nodes) }
}

/** Batch comment-ID lookup for multi-PR stack submits with removals: uses one `nodes(ids: [...])` query for
 * reviews with cached node IDs on the same host, falling back to parallel individual lookups for the rest. */
export async function reviewCommentIdsBatch(
	items: { url: string; reviewId: number }[]
): Promise<Map<number, { ok: true; value: ReviewCommentIdsResult } | { ok: false; error: Error }>> {
	const out = new Map<number, { ok: true; value: ReviewCommentIdsResult } | { ok: false; error: Error }>()
	if (!items.length) return out
	const byHost = new Map<string, { url: string; reviewId: number; nodeId: string }[]>()
	const rest: { url: string; reviewId: number }[] = []
	if (useDirectApi()) {
		for (const item of items) {
			const nodeId = reviewNodeIds.get(reviewNodeKey(item.url, item.reviewId))
			if (nodeId) {
				const host = prHost(item.url)
				const list = byHost.get(host) ?? []
				list.push({ ...item, nodeId })
				byHost.set(host, list)
			} else {
				rest.push(item)
			}
		}
	} else {
		rest.push(...items)
	}
	const tasks: Promise<void>[] = []
	for (const [host, batch] of byHost) {
		if (batch.length === 1) {
			rest.push(batch[0]!)
			continue
		}
		tasks.push(
			(async () => {
				try {
					const data = await ghGraphql<{
						nodes: ({ id?: string; state?: string; comments?: { nodes: { id?: string | null }[] } } | null)[]
					}>(host, COMMENT_IDS_NODES_QUERY, { ids: batch.map((b) => b.nodeId) }, { allowNodeNotFound: true })
					if (!data) {
						await Promise.all(
							batch.map(async (item) => {
								try {
									out.set(item.reviewId, { ok: true, value: await reviewCommentIds(item.url, item.reviewId) })
								} catch (error) {
									out.set(item.reviewId, { ok: false, error: error as Error })
								}
							})
						)
						return
					}
					for (let i = 0; i < batch.length; i++) {
						const item = batch[i]!
						const node = data.nodes?.[i]
						if (!node?.state) {
							reviewNodeIds.delete(reviewNodeKey(item.url, item.reviewId))
							out.set(item.reviewId, { ok: true, value: { missing: true } })
						} else {
							out.set(item.reviewId, { ok: true, value: { missing: false, state: node.state, ids: toCommentIdSet(node.comments?.nodes ?? []) } })
						}
					}
				} catch (error) {
					for (const item of batch) out.set(item.reviewId, { ok: false, error: error as Error })
				}
			})()
		)
	}
	for (const item of rest) {
		tasks.push(
			reviewCommentIds(item.url, item.reviewId)
				.then((value) => {
					out.set(item.reviewId, { ok: true, value })
				})
				.catch((error) => {
					out.set(item.reviewId, { ok: false, error: error as Error })
				})
		)
	}
	await Promise.all(tasks)
	return out
}

/** Deletes one inline comment from a pending review before submitting. */
export async function deleteReviewComment(commentId: string, host = 'github.com') {
	const query = 'mutation($id: ID!) { deletePullRequestReviewComment(input: { id: $id }) { pullRequestReview { id } } }'
	const direct = await ghGraphql(host, query, { id: commentId })
	if (direct !== null) return
	await must(['api', 'graphql', ...hostFlags(host), '-f', `id=${commentId}`, '-f', `query=${query}`])
}

/** Deletes one or more inline comments from a pending review in a single GraphQL mutation. */
export async function deleteReviewComments(commentIds: string[], host = 'github.com') {
	if (!commentIds.length) return
	if (commentIds.length === 1) return deleteReviewComment(commentIds[0]!, host)
	const vars: Record<string, string> = {}
	const defs: string[] = []
	const fields: string[] = []
	const ghArgs = ['api', 'graphql', ...hostFlags(host)]
	for (let i = 0; i < commentIds.length; i++) {
		const k = `c${i}`
		vars[k] = commentIds[i]!
		defs.push(`$${k}: ID!`)
		fields.push(`d${i}: deletePullRequestReviewComment(input: { id: $${k} }) { pullRequestReview { id } }`)
		ghArgs.push('-f', `${k}=${commentIds[i]!}`)
	}
	const query = `mutation(${defs.join(', ')}) { ${fields.join(' ')} }`
	const direct = await ghGraphql(host, query, vars)
	if (direct !== null) return
	ghArgs.push('-f', `query=${query}`)
	await must(ghArgs)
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
	const parsed = JSON.parse(result.out) as
		| number[]
		| { status?: string; total_commits?: number; parents?: number[] }
	if (Array.isArray(parsed)) return parsed.every((parents) => parents > 1)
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
	const path = `${reviewPath(pr, reviewId)}/events`
	const host = prHost(pr)
	const direct = await ghRest(host, path, {
		method: 'POST',
		body: body === undefined ? { event } : { event, body }
	})
	let out: string
	if (direct) {
		if (!direct.ok) throw new Error(`gh api -X POST: ${formatApiError(direct.status, direct.text)}`)
		out = direct.text
	} else {
		const hf = hostFlags(host)
		out =
			body === undefined
				? await must(['api', '-X', 'POST', ...hf, path, '-f', `event=${event}`])
				: await must(['api', '-X', 'POST', ...hf, path, '--input', '-'], JSON.stringify({ event, body }))
	}
	const review = JSON.parse(out) as { html_url: string; submitted_at: string }
	return { url: review.html_url, submittedAt: review.submitted_at }
}

/** Only a pending review can be deleted; GitHub refuses a submitted one. */
export async function deletePendingReview(pr: string, reviewId: number) {
	const path = reviewPath(pr, reviewId)
	const host = prHost(pr)
	const direct = await ghRest(host, path, { method: 'DELETE' })
	if (direct) {
		if (!direct.ok) throw new Error(`gh api -X DELETE: ${formatApiError(direct.status, direct.text)}`)
		return
	}
	await must(['api', '-X', 'DELETE', ...hostFlags(host), path])
}
