// The Intake page's sources: GitHub issues read with the service's own `gh`, and Linear issues read with an
// API key kept on this machine. A source lists open items, and starting one reads it again in full (its text
// and comments), so the thread gets what the tracker holds now rather than what the page showed.
import { randomBytes } from 'node:crypto'
import { gh, ghGraphQl } from './gh.ts'

export const SOURCE_KINDS = ['github', 'linear'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

/** Where items come from, and the factory repository whose checkout a started thread works in. */
export type IntakeSource = {
	id: string
	kind: SourceKind
	name: string
	repo: string
	/** `label` narrows the list to items with that label; the page filters further. */
	github?: { repo: string; label?: string }
	linear?: { team: string; label?: string; project?: string }
	/** Holds the merge of every item started from this source, whatever the project's setting. */
	merge?: 'ask' | 'never'
}

/** One open item as the page lists it. `key` is what the start call names: the number, or Linear's identifier. */
export type IntakeItem = {
	key: string
	ref: string
	url: string
	title: string
	state: string
	labels: string[]
	assignees: string[]
	author: string | null
	priority: string | null
	project: string | null
	/** The open items this one waits on (GitHub's blocked-by, Linear's blocked-by relation), as refs. */
	blockedBy: string[]
	createdAt: number
	updatedAt: number
}

/** An item read in full for a thread: `body` holds its text, its facts and its comments. */
export type FullItem = { title: string; url: string; body: string }

const GH_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TEAM_KEY = /^[A-Za-z0-9_-]{1,20}$/
const LIST_LIMIT = 200
const COMMENTS_MAX = 50
const TIMEOUT_MS = 15_000

export const linearUrl = () => process.env.FACTORY_LINEAR_URL || 'https://api.linear.app/graphql'

export class IntakeError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message)
	}
}
const fail = (status: number, message: string): never => {
	throw new IntakeError(status, message)
}

const str = (value: unknown, name: string, max: number, problems: string[]) => {
	if (value === undefined || value === null || value === '') return undefined
	if (typeof value !== 'string') {
		problems.push(`${name}: give text`)
		return undefined
	}
	const trimmed = value.trim()
	if (trimmed.length > max) problems.push(`${name}: at most ${max} characters`)
	return trimmed || undefined
}

/** Checks a source the page sends. `repos` are the repositories the factory knows a checkout of. */
export function parseSource(input: Record<string, unknown>, before: IntakeSource | null, repos: string[]): IntakeSource {
	const problems: string[] = []
	const kind = (input.kind ?? before?.kind) as SourceKind
	if (!SOURCE_KINDS.includes(kind)) problems.push(`kind: give ${SOURCE_KINDS.join(' or ')}`)
	const repo = (str(input.repo, 'repo', 200, problems) ?? before?.repo)?.toLowerCase()
	if (!repo) problems.push('repo: name the factory repository the threads start in')
	else if (!repos.includes(repo)) {
		problems.push(`repo: the factory has no checkout of ${repo}; it knows ${repos.join(', ') || 'no repository yet'}`)
	}
	const merge = input.merge === undefined ? before?.merge : input.merge || undefined
	if (merge !== undefined && merge !== 'ask' && merge !== 'never') problems.push('merge: give ask, never, or leave it empty')

	const source: IntakeSource = {
		id: before?.id ?? `src_${randomBytes(4).toString('hex')}`,
		kind,
		name: '',
		repo: repo ?? '',
		...(merge && { merge: merge as 'ask' | 'never' })
	}
	if (kind === 'github') {
		const given = (input.github ?? {}) as Record<string, unknown>
		const ghRepo = (str(given.repo, 'github.repo', 200, problems) ?? repo)?.toLowerCase()
		if (!ghRepo || !GH_REPO.test(ghRepo)) problems.push('github.repo: give <owner/name>')
		const label = str(given.label, 'github.label', 100, problems)
		source.github = { repo: ghRepo ?? '', ...(label && { label }) }
		source.name = str(input.name, 'name', 80, problems) ?? `${ghRepo}${label ? ` · ${label}` : ''}`
	} else if (kind === 'linear') {
		const given = (input.linear ?? {}) as Record<string, unknown>
		const team = str(given.team, 'linear.team', 20, problems)?.toUpperCase()
		if (!team || !TEAM_KEY.test(team)) problems.push('linear.team: give the team key, such as ENG')
		const label = str(given.label, 'linear.label', 100, problems)
		const project = str(given.project, 'linear.project', 200, problems)
		source.linear = { team: team ?? '', ...(label && { label }), ...(project && { project }) }
		source.name = str(input.name, 'name', 80, problems) ?? `Linear ${team}${label ? ` · ${label}` : ''}${project ? ` · ${project}` : ''}`
	}
	if (problems.length) fail(400, problems.join('; '))
	return source
}

// ---- GitHub ----

type GhIssue = {
	number: number
	title: string
	url: string
	state?: string
	body?: string
	labels?: { name: string }[]
	assignees?: { login: string }[]
	author?: { login: string } | null
	createdAt?: string
	updatedAt?: string
	comments?: { author?: { login: string } | null; body: string; createdAt: string }[]
	blockedBy?: { nodes: { number: number; state: string; url: string }[] }
}

const time = (iso?: string | null) => (iso ? Date.parse(iso) || 0 : 0)

async function ghJson<T>(args: string[], what: string): Promise<T> {
	const res = await gh(args)
	if (!res.ok) fail(502, `gh could not read ${what}: ${res.err || res.out || 'it failed'}`)
	try {
		return JSON.parse(res.out) as T
	} catch {
		return fail(502, `gh gave something other than JSON for ${what}`)
	}
}

type GqlIssue = Omit<GhIssue, 'labels' | 'assignees'> & { labels?: { nodes: { name: string }[] }; assignees?: { nodes: { login: string }[] } }

// GraphQL rather than `gh issue list --json`: older gh releases reject `blockedBy` as an unknown JSON field.
async function githubList(source: IntakeSource): Promise<IntakeItem[]> {
	const { repo, label } = source.github!
	const [owner, name] = repo.split('/') as [string, string]
	const labels = label ? `, labels: [${JSON.stringify(label)}]` : ''
	const query = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
  issues(states: OPEN, first: 100, after: $after${labels}, orderBy: { field: CREATED_AT, direction: DESC }) {
    pageInfo { hasNextPage endCursor }
    nodes { number title url state createdAt updatedAt author { login } labels(first: 50) { nodes { name } }
      assignees(first: 20) { nodes { login } } blockedBy(first: 50) { nodes { number state url } } }
  }
} }`
	type Page = { repository?: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlIssue[] } } | null }
	const issues: GhIssue[] = []
	let after: string | null = null
	while (issues.length < LIST_LIMIT) {
		let page: Page
		try {
			page = await ghGraphQl<Page>(query, { owner, name, after })
		} catch (error) {
			return fail(502, `gh could not read the issues of ${repo}: ${(error as Error).message}`)
		}
		const conn = page.repository?.issues
		if (!conn) return fail(502, `gh could not read the issues of ${repo}: repository not found`)
		for (const i of conn.nodes) issues.push({ ...i, labels: i.labels?.nodes ?? [], assignees: i.assignees?.nodes ?? [] })
		if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break
		after = conn.pageInfo.endCursor
	}
	return issues.slice(0, LIST_LIMIT).map((i) => ({
		key: String(i.number),
		ref: `#${i.number}`,
		url: i.url,
		title: i.title,
		state: (i.state ?? 'OPEN').toLowerCase(),
		labels: (i.labels ?? []).map((l) => l.name),
		assignees: (i.assignees ?? []).map((a) => a.login),
		author: i.author?.login ?? null,
		priority: null,
		project: null,
		blockedBy: (i.blockedBy?.nodes ?? [])
			.filter((b) => b.state.toUpperCase() === 'OPEN')
			.map((b) => {
				const other = b.url.match(GH_ISSUE_URL)?.[1]
				return other && other.toLowerCase() !== repo.toLowerCase() ? `${other}#${b.number}` : `#${b.number}`
			}),
		createdAt: time(i.createdAt),
		updatedAt: time(i.updatedAt)
	}))
}

async function githubRead(source: IntakeSource, key: string): Promise<FullItem> {
	if (!/^\d+$/.test(key)) fail(400, `item: ${key} is not an issue number`)
	const { repo } = source.github!
	const i = await ghJson<GhIssue>(
		['issue', 'view', key, '-R', repo, '--json', 'number,title,url,state,body,labels,assignees,author,comments'],
		`${repo}#${key}`
	)
	if (i.state && i.state.toUpperCase() !== 'OPEN') fail(409, `${repo}#${key} is ${i.state.toLowerCase()}`)
	return {
		title: i.title,
		url: i.url,
		body: compose({
			text: i.body,
			facts: [
				['Issue', `${repo}#${i.number}`],
				['Opened by', i.author?.login],
				['Labels', (i.labels ?? []).map((l) => l.name).join(', ')],
				['Assignees', (i.assignees ?? []).map((a) => a.login).join(', ')]
			],
			comments: (i.comments ?? []).map((c) => ({ who: c.author?.login ?? 'someone', at: c.createdAt, body: c.body }))
		})
	}
}

/** Who the service's `gh` is signed in as, or why it cannot read GitHub. */
export async function githubViewer(): Promise<{ ok: true; login: string } | { ok: false; error: string }> {
	const res = await gh(['api', 'user', '--jq', '.login'])
	if (!res.ok) return { ok: false, error: res.err || res.out || 'gh is not signed in' }
	return { ok: true, login: res.out }
}

// ---- Linear ----

export class LinearApiError extends Error {
	constructor(
		public readonly status: number,
		message: string
	) {
		super(message)
		this.name = 'LinearApiError'
	}
}

/** Shared Linear GraphQL request helper distinguishing 401 (invalid key) from 403 (missing write scope). */
export async function linearRequest<T>(key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
	let res: Response
	try {
		res = await fetch(linearUrl(), {
			method: 'POST',
			// A personal API key goes in as it is; an OAuth token already starts with `Bearer`.
			headers: { 'content-type': 'application/json', authorization: key },
			body: JSON.stringify({ query, variables }),
			signal: AbortSignal.timeout(TIMEOUT_MS)
		})
	} catch (error) {
		throw new LinearApiError(502, `Linear could not be reached: ${(error as Error).message}`)
	}
	const json = (await res.json().catch(() => null)) as {
		data?: T
		errors?: { message: string; extensions?: { code?: string; statusCode?: number; userPresentableMessage?: string } }[]
	} | null
	if (res.status === 401) throw new LinearApiError(401, 'Linear refused the API key; connect it again')
	if (res.status === 403) throw new LinearApiError(403, 'Linear API key lacks write permission for this action')
	const forbiddenErr = json?.errors?.find((e) => e.extensions?.code === 'FORBIDDEN' || e.extensions?.statusCode === 403 || /forbidden|permission/i.test(e.message))
	if (forbiddenErr) throw new LinearApiError(403, `Linear API key lacks permission: ${forbiddenErr.message}`)
	if (!res.ok || !json || json.errors?.length || !json.data) {
		// Linear's own sentence says more than its message: "Query too complex" there names the complexity and the limit.
		const said = json?.errors?.map((e) => e.extensions?.userPresentableMessage || e.message).join('; ')
		throw new LinearApiError(502, `Linear answered ${res.status}: ${said || 'no data'}`)
	}
	return json.data
}

async function linear<T>(key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
	try {
		return await linearRequest<T>(key, query, variables)
	} catch (error) {
		if (error instanceof LinearApiError) {
			if (error.status === 401) fail(401, 'Linear refused the API key; connect it again')
			fail(error.status, error.message)
		}
		throw error
	}
}

const LINEAR_ISSUE = `id identifier title url createdAt updatedAt priorityLabel
	state { name type } labels { nodes { name } } assignee { name } creator { name } project { name }
	inverseRelations(first: 50) { nodes { type issue { identifier state { type } } } }`

type LinearIssue = {
	identifier: string
	title: string
	url: string
	createdAt: string
	updatedAt: string
	priorityLabel?: string | null
	state?: { name: string; type: string } | null
	labels?: { nodes: { name: string }[] }
	assignee?: { name: string } | null
	creator?: { name: string } | null
	project?: { name: string } | null
	description?: string | null
	comments?: { nodes: { body: string; createdAt: string; user?: { name: string } | null }[] }
	/** Relations whose target is this issue: for `blocks`, `issue` blocks this one. */
	inverseRelations?: { nodes: { type: string; issue?: { identifier: string; state?: { type: string } | null } | null }[] }
}

/** Linear's URL ends in a slug of the title, which changes with it, and can carry a comment's anchor or a query; the
 * factory keys items without them, and with the identifier as Linear writes it. Any other text comes back as it is. */
export function linearSource(url: string) {
	const match = url.match(LINEAR_ISSUE_URL)
	return match ? `https://linear.app/${match[1]}/issue/${match[2]!.toUpperCase()}` : url
}

const linearItem = (i: LinearIssue): IntakeItem => ({
	key: i.identifier,
	ref: i.identifier,
	url: linearSource(i.url),
	title: i.title,
	state: i.state?.name ?? '',
	labels: (i.labels?.nodes ?? []).map((l) => l.name),
	assignees: i.assignee ? [i.assignee.name] : [],
	author: i.creator?.name ?? null,
	priority: i.priorityLabel && i.priorityLabel !== 'No priority' ? i.priorityLabel : null,
	project: i.project?.name ?? null,
	blockedBy: (i.inverseRelations?.nodes ?? [])
		.filter((r) => r.type === 'blocks' && r.issue && !['completed', 'canceled'].includes(r.issue.state?.type ?? ''))
		.map((r) => r.issue!.identifier),
	createdAt: time(i.createdAt),
	updatedAt: time(i.updatedAt)
})

async function linearList(source: IntakeSource, key: string): Promise<IntakeItem[]> {
	const { team, label, project } = source.linear!
	const filter: Record<string, unknown> = {
		team: { key: { eq: team } },
		// Done and canceled items are not work; triage, backlog, todo and started ones are.
		state: { type: { nin: ['completed', 'canceled'] } }
	}
	if (label) filter.labels = { name: { eqIgnoreCase: label } }
	if (project) filter.project = { name: { eqIgnoreCase: project } }
	const items: IntakeItem[] = []
	let after: string | null = null
	do {
		const data: { issues: { nodes: LinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await linear(
			key,
			`query($filter: IssueFilter, $after: String) { issues(first: 100, after: $after, filter: $filter, orderBy: updatedAt) {
				nodes { ${LINEAR_ISSUE} } pageInfo { hasNextPage endCursor } } }`,
			{ filter, after }
		)
		items.push(...data.issues.nodes.map(linearItem))
		after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null
	} while (after && items.length < LIST_LIMIT)
	return items.slice(0, LIST_LIMIT)
}

type LinearFull = LinearIssue & { team?: { key: string } }

async function linearIssue(key: string, apiKey: string): Promise<LinearFull> {
	if (!/^[A-Za-z][A-Za-z0-9_-]*-\d+$/.test(key)) fail(400, `item: ${key} is not a Linear identifier such as ENG-12`)
	const data = await linear<{ issue: LinearFull | null }>(
		apiKey,
		`query($id: String!) { issue(id: $id) { ${LINEAR_ISSUE} description team { key }
			comments(last: ${COMMENTS_MAX}) { nodes { body createdAt user { name } } } } }`,
		{ id: key }
	)
	return data.issue ?? fail(404, `Linear has no issue ${key}`)
}

/** The title and the text a thread starts with: the description, what Linear knows about the issue, its comments. */
function linearFull(i: LinearFull): FullItem {
	const item = linearItem(i)
	return {
		title: i.title,
		url: item.url,
		body: compose({
			text: i.description ?? '',
			facts: [
				['Issue', i.identifier],
				['State', i.state?.name],
				['Priority', item.priority],
				['Project', item.project],
				['Labels', item.labels.join(', ')],
				['Opened by', item.author],
				['Assignee', item.assignees.join(', ')]
			],
			comments: (i.comments?.nodes ?? [])
				.slice()
				.sort((a, b) => time(a.createdAt) - time(b.createdAt))
				.map((c) => ({ who: c.user?.name ?? 'someone', at: c.createdAt, body: c.body }))
		})
	}
}

async function linearRead(source: IntakeSource, key: string, apiKey: string): Promise<FullItem> {
	const i = await linearIssue(key, apiKey)
	// The key alone could name an item of another team, which this source does not list.
	if (i.team && i.team.key.toUpperCase() !== source.linear!.team) fail(400, `${key} is not in team ${source.linear!.team}`)
	if (i.state && ['completed', 'canceled'].includes(i.state.type)) fail(409, `${key} is ${i.state.name.toLowerCase()}`)
	return linearFull(i)
}

/** A Linear issue someone pasted on New issue. Unlike an intake read, it may be closed or in any team. */
export async function readLinearUrl(url: string, apiKey: string | null) {
	const key = url.match(LINEAR_ISSUE_URL)?.[2]?.toUpperCase() ?? fail(400, 'url: give a Linear issue URL')
	const i = await linearIssue(key, needsKey(apiKey))
	return { ...linearFull(i), ref: i.identifier, team: i.team?.key.toUpperCase() ?? null, state: i.state?.name ?? '', author: i.creator?.name ?? null }
}

/** Who the key belongs to, so the page shows the connection is good before it is saved. */
export async function linearViewer(key: string) {
	const data = await linear<{ viewer: { name: string; email?: string }; organization: { name: string; urlKey: string } }>(
		key,
		'{ viewer { name email } organization { name urlKey } }'
	)
	return { name: data.viewer.name, organization: data.organization.name }
}

export async function linearTeams(key: string) {
	const data = await linear<{ teams: { nodes: { key: string; name: string }[] } }>(key, '{ teams(first: 100) { nodes { key name } } }')
	return data.teams.nodes.map((t) => ({ key: t.key, name: t.name })).sort((a, b) => a.key.localeCompare(b.key))
}

// ---- Both ----

/** A comment on an item, as the service reads it again while the factory works the item. */
export type ItemComment = { who: string; at: string; body: string }

const GH_ISSUE_URL = /^https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i
export const LINEAR_ISSUE_URL = /^https:\/\/linear\.app\/([^/?#]+)\/issue\/([A-Za-z][A-Za-z0-9_-]*-\d+)(?:[/?#].*)?$/i

/** The comments on the item an issue came from, oldest first, or null for a source the service cannot read: a
 * GitHub issue through `gh`, a Linear issue with the key the Intake page keeps. */
export async function itemComments(source: string, linearKey: string | null): Promise<ItemComment[] | null> {
	const trimmed = source.trim()
	const github = trimmed.match(GH_ISSUE_URL)
	if (github) {
		const i = await ghJson<GhIssue>(['issue', 'view', github[2]!, '-R', github[1]!, '--json', 'comments'], trimmed)
		return (i.comments ?? []).map((c) => ({ who: c.author?.login ?? 'someone', at: c.createdAt, body: c.body }))
	}
	const key = trimmed.match(LINEAR_ISSUE_URL)?.[2]?.toUpperCase()
	if (!key || !linearKey) return null
	const data = await linear<{ issue: Pick<LinearIssue, 'comments'> | null }>(
		linearKey,
		`query($id: String!) { issue(id: $id) { comments(last: ${COMMENTS_MAX}) { nodes { body createdAt user { name } } } } }`,
		{ id: key }
	)
	return (data.issue?.comments?.nodes ?? [])
		.map((c) => ({ who: c.user?.name ?? 'someone', at: c.createdAt, body: c.body }))
		.sort((a, b) => time(a.at) - time(b.at))
}

export const commentText = (c: ItemComment) => `**${c.who}** on ${c.at.slice(0, 10)}:\n\n${c.body.trim()}`

/** The item's text, then what the tracker knows about it, then its comments oldest first. */
function compose(item: { text?: string | null; facts: [string, string | null | undefined][]; comments: { who: string; at: string; body: string }[] }) {
	const parts = [(item.text ?? '').trim() || '(The item has no description.)']
	const facts = item.facts.filter(([, value]) => value).map(([name, value]) => `- ${name}: ${value}`)
	if (facts.length) parts.push(facts.join('\n'))
	if (item.comments.length) {
		parts.push(
			`Comments (${item.comments.length}):`,
			...item.comments.map(commentText)
		)
	}
	return parts.join('\n\n')
}

const needsKey = (key: string | null) => key ?? fail(409, 'Linear is not connected: add its API key on the Intake page')

export function listItems(source: IntakeSource, linearKey: string | null) {
	return source.kind === 'github' ? githubList(source) : linearList(source, needsKey(linearKey))
}

export function readItem(source: IntakeSource, key: string, linearKey: string | null) {
	return source.kind === 'github' ? githubRead(source, key) : linearRead(source, key, needsKey(linearKey))
}
