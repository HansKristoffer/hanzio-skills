// Reusable synthetic Linear GraphQL test server. Never contains real client/org data.

export type FakeLinearTeam = {
	id: string
	key: string
	name: string
	states: { id: string; name: string; type: string; position: number }[]
}

export type FakeLinearIssue = {
	id: string
	identifier: string
	teamKey: string
	title: string
	url: string
	stateName: string
	stateType: 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
	slaBreachesAt?: string | null
	dueDate?: string | null
	priorityLabel?: string | null
	project?: string | null
	labels?: (string | { name: string; color?: string | null; group?: string | null })[]
	assigneeId?: string | null
	assigneeName?: string | null
	assigneeEmail?: string | null
	assignedToMe?: boolean
	creatorId?: string | null
	creatorEmail?: string | null
	createdByMe?: boolean
	startedAt?: string | null
	completedAt?: string | null
	canceledAt?: string | null
	history?: {
		createdAt: string
		fromState?: { name: string; type: string } | null
		toState?: { name: string; type: string } | null
		toAssigneeIsMe?: boolean
		toAssigneeId?: string | null
		toAssigneeName?: string | null
	}[]
	blockedBy?: { identifier: string; title: string; url: string; stateName: string; stateType: string; assigneeName?: string | null }[]
	attachments?: { url: string; sourceType?: string; title?: string }[]
	updatedAt?: string
	createdAt?: string
	completedAt?: string | null
	/** The viewer is subscribed to it (the Following's discovery read). */
	subscribed?: boolean
	creatorName?: string
	/** Oldest first; the fake answers them newest first, as Linear does with `orderBy: createdAt`. */
	children?: string[]
	comments?: FakeLinearComment[]
}

/** A comment on an issue. `byMe`: the viewer wrote it. `tags`: user ids its rich body mentions ('viewer-1' is the viewer). */
export type FakeLinearComment = {
	id: string
	parentId?: string
	externalThread?: { url: string; subType: string; isConnected: boolean }
	body: string
	createdAt: string
	editedAt?: string | null
	userName?: string
	byMe?: boolean
	app?: boolean
	bot?: boolean
	externalName?: string
	tags?: string[]
	/** It answers a comment by the viewer. */
	replyToMine?: boolean
}

export type FakeLinearNotification = {
	id: string
	type: string
	createdAt: string
	readAt?: string | null
	snoozedUntilAt?: string | null
	actorName?: string | null
	issue?: { identifier: string; title: string; url: string } | null
	comment?: { body: string; url: string } | null
}

export type FakeLinearOptions = {
	apiKey?: string
	readOnly?: boolean
	viewerName?: string
	orgName?: string
	orgUrlKey?: string
	teams?: FakeLinearTeam[]
	issues?: FakeLinearIssue[]
	users?: { id: string; name: string; displayName?: string; email?: string | null; isMe?: boolean }[]
	notifications?: FakeLinearNotification[]
	failLinkUrls?: string[]
	failNotifications?: boolean
}

/** Linear refuses a query above this many complexity points with a 400 "Query too complex". */
export const LINEAR_MAX_COMPLEXITY = 10_000

/**
 * A query's complexity by Linear's documented rule: a scalar costs 0.1, an object 1, and a connection (a field
 * with `nodes` under it) multiplies what is under it by its `first` or `last`, 50 when it gives neither.
 * Linear counts some fields lower (labels and attachments under an issue are not multiplied), never higher in
 * what was measured on 2026-12-03: the teams query 3,567 there and here, the attachment lookup 826 and 826, the
 * old core query 15,841 there and 18,022 here. So a query that passes here passed there, and one that nests
 * large pages fails in tests as it does against Linear.
 */
export function linearComplexity(query: string): number {
	const tokens = query.replace(/#[^\n]*/g, '').match(/\.\.\.|[A-Za-z_]\w*|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|\S/g) ?? []
	let i = 0
	/** Steps over a parenthesized argument list and returns its `first` or `last`, when it has one as a number. */
	const args = (): number | null => {
		let depth = 0
		let page: number | null = null
		do {
			const token = tokens[i]
			if (token === '(') depth++
			else if (token === ')') depth--
			else if (depth === 1 && (token === 'first' || token === 'last') && tokens[i + 1] === ':' && /^\d+$/.test(tokens[i + 2] ?? '')) page = Number(tokens[i + 2])
			i++
		} while (depth > 0 && i < tokens.length)
		return page
	}
	const selection = (): { cost: number; connection: boolean } => {
		i++
		let cost = 0
		let connection = false
		while (i < tokens.length && tokens[i] !== '}') {
			if (tokens[i] === '...') {
				// An inline fragment costs what is in it.
				i += tokens[i + 1] === 'on' ? 3 : 1
				if (tokens[i] === '{') cost += selection().cost
				continue
			}
			const name = tokens[i]
			i++
			if (tokens[i] === ':') i += 2
			const page = tokens[i] === '(' ? args() : null
			if (tokens[i] !== '{') {
				cost += 0.1
				continue
			}
			if (name === 'nodes' || name === 'edges') connection = true
			const under = selection()
			cost += under.connection ? (page ?? 50) * under.cost : 1 + under.cost
		}
		i++
		return { cost, connection }
	}
	// The operation's own header (its name and variables) costs nothing.
	while (i < tokens.length && tokens[i] !== '{') {
		if (tokens[i] === '(') args()
		else i++
	}
	return i < tokens.length ? Math.ceil(selection().cost) : 0
}

export function fakeLinearServer(options: FakeLinearOptions = {}) {
	const apiKey = options.apiKey ?? 'lin_api_test'
	let readOnly = options.readOnly ?? false
	const viewerName = options.viewerName ?? 'person-0'
	const orgName = options.orgName ?? 'Acme'
	const orgUrlKey = options.orgUrlKey ?? 'acme'
	const teams: FakeLinearTeam[] = options.teams ?? [
		{
			id: 'team-1',
			key: 'TEAM',
			name: 'Core Team',
			states: [
				{ id: 'st-todo', name: 'Todo', type: 'unstarted', position: 1 },
				{ id: 'st-prog', name: 'In Progress', type: 'started', position: 2 },
				{ id: 'st-done', name: 'Done', type: 'completed', position: 1 },
				{ id: 'st-ship', name: 'Released', type: 'completed', position: 2 }
			]
		},
		{
			id: 'team-2',
			key: 'PROJ',
			name: 'Other Team',
			states: [
				{ id: 'st-p-todo', name: 'Todo', type: 'unstarted', position: 1 },
				{ id: 'st-p-done', name: 'Done', type: 'completed', position: 1 }
			]
		}
	]
	const issues: FakeLinearIssue[] = [...(options.issues ?? [])]
	const notifications: FakeLinearNotification[] = [...(options.notifications ?? [])]
	const failLinkUrls = new Set(options.failLinkUrls ?? [])
	let failNotifications = options.failNotifications ?? false
	/** A query matching this is answered 500, as when Linear is down for one kind of read. */
	let failQueries: RegExp | null = null
	const calls: { query: string; variables: Record<string, unknown>; mutation: boolean }[] = []
	let nextNum = 500

	const toGraphComment = (i: FakeLinearIssue, c: FakeLinearComment) => ({
		id: c.id,
		parentId: c.parentId ?? null,
		externalThread: c.externalThread ?? null,
		url: `${i.url}#comment-${c.id}`,
		createdAt: c.createdAt,
		editedAt: c.editedAt ?? null,
		body: c.body,
		bodyData: JSON.stringify({
			type: 'doc',
			content: [{ type: 'paragraph', content: [...(c.tags ?? []).map((id) => ({ type: 'suggestion_userMentions', attrs: { id, label: id } })), { type: 'text', text: c.body }] }]
		}),
		parent: c.replyToMine ? { user: { isMe: true } } : null,
		user: c.bot || c.externalName ? null : { id: c.byMe ? 'viewer-1' : `user-${c.userName ?? 'x'}`, name: c.byMe ? viewerName : (c.userName ?? 'person-1'), isMe: !!c.byMe, app: !!c.app },
		botActor: c.bot ? { id: 'bot-1' } : null,
		externalUser: c.externalName ? { name: c.externalName } : null
	})

	const toGraphIssue = (i: FakeLinearIssue) => ({
		id: i.id,
		identifier: i.identifier,
		title: i.title,
		url: i.url,
		createdAt: i.createdAt ?? '2026-12-01T08:00:00Z',
		updatedAt: i.updatedAt ?? '2026-12-02T09:00:00Z',
		startedAt: i.startedAt ?? null,
		completedAt: i.completedAt !== undefined ? i.completedAt : i.stateType === 'completed' ? (i.updatedAt ?? '2026-12-02T09:00:00Z') : null,
		canceledAt: i.canceledAt ?? null,
		slaBreachesAt: i.slaBreachesAt,
		dueDate: i.dueDate,
		priorityLabel: i.priorityLabel ?? 'Medium',
		state: { name: i.stateName, type: i.stateType },
		team: { key: i.teamKey },
		labels: {
			nodes: (i.labels ?? []).map((l) =>
				typeof l === 'string'
					? { name: l, color: null, parent: null }
					: { name: l.name, color: l.color ?? null, parent: l.group ? { name: l.group } : null }
			)
		},
		assignee:
			i.assigneeId || i.assigneeName || i.assignedToMe
				? {
						id: i.assigneeId ?? (i.assignedToMe ? 'viewer-1' : `u-${(i.assigneeName ?? 'unknown').toLowerCase().replace(/\W+/g, '-')}`),
						name: i.assigneeName ?? viewerName,
						displayName: i.assigneeName ?? viewerName,
						email: i.assigneeEmail ?? null,
						isMe: i.assignedToMe === true
					}
				: null,
		creator: {
			id: i.creatorId ?? (i.createdByMe ? 'viewer-1' : `u-${(i.creatorName ?? 'person-9').toLowerCase().replace(/\W+/g, '-')}`),
			name: i.creatorName ?? (i.createdByMe ? viewerName : 'person-9'),
			displayName: i.creatorName ?? (i.createdByMe ? viewerName : 'person-9'),
			email: i.creatorEmail ?? null,
			isMe: i.createdByMe === true
		},
		history: {
			nodes: (i.history ?? []).map((h) => ({
				createdAt: h.createdAt,
				fromState: h.fromState ?? null,
				toState: h.toState ?? null,
				toAssignee:
					h.toAssigneeIsMe || h.toAssigneeId || h.toAssigneeName
						? {
								id: h.toAssigneeId ?? (h.toAssigneeIsMe ? 'viewer-1' : `u-${(h.toAssigneeName ?? 'unknown').toLowerCase().replace(/\W+/g, '-')}`),
								name: h.toAssigneeName ?? (h.toAssigneeIsMe ? viewerName : null),
								displayName: h.toAssigneeName ?? (h.toAssigneeIsMe ? viewerName : null),
								email: null,
								isMe: h.toAssigneeIsMe === true
							}
						: null
			}))
		},
		children: { nodes: (i.children ?? []).map((url) => ({ url })), pageInfo: { hasNextPage: false } },
		comments: { nodes: [...(i.comments ?? [])].reverse().map((c) => toGraphComment(i, c)) },
		project: i.project ? { name: i.project } : null,
		attachments: { nodes: (i.attachments ?? []).map((a) => ({ url: a.url, sourceType: a.sourceType ?? 'github', title: a.title ?? a.url })), pageInfo: { hasNextPage: false } },
		inverseRelations: {
			nodes: (i.blockedBy ?? []).map((b) => ({
				type: 'blocks',
				issue: {
					identifier: b.identifier,
					title: b.title,
					url: b.url,
					state: { name: b.stateName, type: b.stateType },
					assignee: b.assigneeName ? { name: b.assigneeName } : null
				}
			}))
		}
	})

	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const { query, variables = {} } = (await req.json()) as { query: string; variables?: Record<string, unknown> }
			const isMutation = /\bmutation\b/.test(query)
			calls.push({ query, variables, mutation: isMutation })
			const auth = req.headers.get('authorization')
			if (auth !== apiKey) {
				return Response.json({ errors: [{ message: 'Authentication required' }] }, { status: 401 })
			}
			if (isMutation && readOnly) {
				return Response.json({ errors: [{ message: 'Forbidden: API key lacks write scope', extensions: { code: 'FORBIDDEN' } }] }, { status: 403 })
			}
			if (failQueries?.test(query)) {
				return Response.json({ errors: [{ message: 'Internal server error' }] }, { status: 500 })
			}
			const complexity = linearComplexity(query)
			if (complexity > LINEAR_MAX_COMPLEXITY) {
				return Response.json(
					{
						errors: [
							{
								message: 'Query too complex',
								extensions: {
									code: 'INPUT_ERROR',
									statusCode: 400,
									userPresentableMessage: `The query is too complex. Complexity: ${complexity}. Maximum allowed complexity: ${LINEAR_MAX_COMPLEXITY}.`
								}
							}
						]
					},
					{ status: 400 }
				)
			}

			if (query.includes('issueCreate')) {
				const input = (variables.input ?? {}) as Record<string, unknown>
				const team = teams.find((t) => t.id === input.teamId) ?? teams[0]!
				const num = ++nextNum
				const identifier = `${team.key}-${num}`
				const created: FakeLinearIssue = {
					id: `lin-${num}`,
					identifier,
					teamKey: team.key,
					title: String(input.title ?? 'Untitled'),
					url: `https://linear.app/${orgUrlKey}/issue/${identifier}`,
					stateName: 'Todo',
					stateType: 'unstarted',
					assigneeName: input.assigneeId ? viewerName : null,
					assignedToMe: !!input.assigneeId,
					attachments: [],
					updatedAt: new Date().toISOString()
				}
				issues.push(created)
				return Response.json({ data: { issueCreate: { success: true, issue: toGraphIssue(created) } } })
			}

			if (query.includes('attachmentLinkGitHubPR')) {
				const url = String(variables.url ?? '')
				const issueId = String(variables.issueId ?? '')
				if (failLinkUrls.has(url)) {
					return Response.json({ errors: [{ message: `Failed to link ${url}` }] }, { status: 200 })
				}
				const issue = issues.find((i) => i.id === issueId || i.identifier === issueId)
				if (!issue) return Response.json({ errors: [{ message: `Issue ${issueId} not found` }] }, { status: 200 })
				issue.attachments = [...(issue.attachments ?? []), { url, sourceType: 'github', title: String(variables.title ?? url) }]
				return Response.json({ data: { attachmentLinkGitHubPR: { success: true, attachment: { id: `att-${Date.now()}`, url } } } })
			}

			if (query.includes('commentCreate')) {
				return Response.json({ data: { commentCreate: { success: true, comment: { id: `cmt-${Date.now()}` } } } })
			}

			if (query.includes('issueUpdate')) {
				const id = String(variables.id ?? '')
				const input = (variables.input ?? {}) as Record<string, unknown>
				const issue = issues.find((i) => i.id === id)
				if (!issue) return Response.json({ errors: [{ message: `Issue ${id} not found` }] }, { status: 200 })
				if (typeof input.stateId === 'string') {
					const team = teams.find((t) => t.key === issue.teamKey)
					const st = team?.states.find((s) => s.id === input.stateId)
					if (st) {
						issue.stateName = st.name
						issue.stateType = st.type as FakeLinearIssue['stateType']
					}
				}
				issue.updatedAt = new Date().toISOString()
				return Response.json({ data: { issueUpdate: { success: true, issue: toGraphIssue(issue) } } })
			}

			if (query.includes('notificationUpdate')) {
				const id = String(variables.id ?? '')
				const input = (variables.input ?? {}) as Record<string, unknown>
				const notif = notifications.find((n) => n.id === id)
				if (notif && typeof input.readAt === 'string') notif.readAt = input.readAt
				return Response.json({ data: { notificationUpdate: { success: true } } })
			}

			const readIssue = (i: FakeLinearIssue) => {
				const data = toGraphIssue(i)
				if (!query.includes('externalThread {') && !query.includes('issue(id: $id)')) return data
				const paged = { ...data }
				for (const key of ['comments', 'attachments', 'children'] as const) {
					const size = Number(query.match(new RegExp(key + '\\(first: (\\d+)'))?.[1])
					if (!size) continue
					const start = Number(variables.after ?? 0)
					const nodes = data[key].nodes.slice(start, start + size)
					const hasNextPage = start + size < data[key].nodes.length
					Object.assign(paged, { [key]: { nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + size) : null } } })
				}
				return paged
			}
			if (query.includes('issue(id: $id)') && /(?:comments|children|attachments)\(first:/.test(query)) {
				const issue = issues.find((i) => i.identifier === variables.id)
				return Response.json({ data: { issue: issue ? readIssue(issue) : null } })
			}

			if (query.includes('notifications(')) {
				if (failNotifications) {
					return Response.json({ errors: [{ message: 'Notifications temporarily unavailable' }] }, { status: 500 })
				}
				const filter = (variables.filter ?? {}) as Record<string, any>
				const allowedTypes = Array.isArray(filter?.type?.in) ? new Set<string>(filter.type.in) : null
				const sinceMs = typeof filter?.createdAt?.gte === 'string' ? Date.parse(filter.createdAt.gte) : 0
				const nodes = notifications
					.filter((n) => (!allowedTypes || allowedTypes.has(n.type)) && (!sinceMs || Date.parse(n.createdAt) >= sinceMs))
					.map((n) => ({
						__typename: 'IssueNotification',
						id: n.id,
						type: n.type,
						createdAt: n.createdAt,
						readAt: n.readAt ?? null,
						snoozedUntilAt: n.snoozedUntilAt ?? null,
						actor: n.actorName ? { name: n.actorName } : null,
						externalUserActor: null,
						issue: n.issue ?? null,
						comment: n.comment ?? null
					}))
				return Response.json({ data: { notifications: { nodes } } })
			}

			if (query.includes('assignedIssues(')) {
				const isCompletedQuery = query.includes('completedAt:') || typeof variables.since === 'string'
				const sinceMs = typeof variables.since === 'string' ? Date.parse(variables.since) : 0
				const assigned = isCompletedQuery
					? issues.filter((i) => {
							if (i.assignedToMe === false || i.stateType !== 'completed') return false
							const doneAt = Date.parse(i.completedAt ?? i.updatedAt ?? '')
							return !sinceMs || (Number.isFinite(doneAt) && doneAt >= sinceMs)
						})
					: issues.filter((i) => i.assignedToMe !== false && i.stateType !== 'completed' && i.stateType !== 'canceled')
				return Response.json({
					data: {
						viewer: {
							id: 'viewer-1',
							name: viewerName,
							assignedIssues: { nodes: assigned.map(toGraphIssue) }
						},
						teams: {
							nodes: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, states: { nodes: t.states } }))
						}
					}
				})
			}

			if (/\battachments\(first: \d+, filter:/.test(query)) {
				const urls = new Set<string>(Array.isArray(variables.urls) ? (variables.urls as string[]) : [])
				const nodes: { url: string; issue: ReturnType<typeof toGraphIssue> }[] = []
				for (const issue of issues) {
					for (const att of issue.attachments ?? []) {
						if (urls.has(att.url)) nodes.push({ url: att.url, issue: toGraphIssue(issue) })
					}
				}
				return Response.json({ data: { attachments: { nodes } } })
			}

			if (query.includes('searchIssues(')) {
				const term = String(variables.term ?? '').trim().toLowerCase()
				const filter = (variables.filter ?? {}) as Record<string, any>
				const allowedTeams = Array.isArray(filter?.team?.key?.in)
					? new Set<string>(filter.team.key.in.map((k: string) => k.toUpperCase()))
					: null
				const matched = issues.filter((i) => {
					if (allowedTeams && !allowedTeams.has(i.teamKey.toUpperCase())) return false
					return !term || `${i.identifier} ${i.title} ${i.stateName} ${i.project ?? ''}`.toLowerCase().includes(term)
				})
				return Response.json({
					data: { searchIssues: { nodes: matched.slice(0, 8).map(toGraphIssue) } }
				})
			}

			if (query.includes('issues(') && (variables.filter as Record<string, any> | undefined)?.subscribers) {
				// The Following's discovery: subscribed, not assigned to him, open.
				const matched = issues.filter((i) => i.subscribed && i.assignedToMe !== true && i.stateType !== 'completed' && i.stateType !== 'canceled')
				return Response.json({ data: { issues: { nodes: matched.map((i) => ({ identifier: i.identifier, url: i.url })) } } })
			}

			if (query.includes('users(')) {
				const rawUsers = options.users ?? [{ id: 'viewer-1', name: viewerName, displayName: viewerName, email: null, isMe: true }]
				return Response.json({
					data: {
						users: {
							nodes: rawUsers.map((u) => ({
								id: u.id,
								name: u.name,
								displayName: u.displayName ?? u.name,
								email: u.email ?? null,
								isMe: u.isMe === true
							}))
						}
					}
				})
			}

			if (query.includes('issues(')) {
				const filter = (variables.filter ?? {}) as Record<string, any>
				const orList = Array.isArray(filter.or) ? filter.or : null
				const teamIn: string[] | null = Array.isArray(filter.team?.key?.in) ? filter.team.key.in.map((k: string) => k.toUpperCase()) : null
				// As Linear does: an `and` element needs every part; a flat `{ team, number }` element matches either field.
				const part = (c: any, i: FakeLinearIssue): boolean | null => {
					if (Array.isArray(c?.and)) return c.and.every((x: any) => part(x, i) !== false)
					if (c?.assignee?.isMe?.eq === true) {
						if (i.assignedToMe !== true) return false
						if (c?.state?.type?.nin && Array.isArray(c.state.type.nin)) {
							return !c.state.type.nin.includes(i.stateType)
						}
						if (typeof c?.updatedAt?.gte === 'string') {
							return Date.parse(i.updatedAt ?? '2026-12-02T09:00:00Z') >= Date.parse(c.updatedAt.gte)
						}
						return true
					}
					if (c?.creator?.isMe?.eq === true) {
						if (i.createdByMe !== true) return false
						if (typeof c?.createdAt?.gte === 'string') {
							return Date.parse(i.createdAt ?? '2026-12-01T08:00:00Z') >= Date.parse(c.createdAt.gte)
						}
						return true
					}
					if (typeof c?.updatedAt?.gte === 'string') {
						return Date.parse(i.updatedAt ?? '2026-12-02T09:00:00Z') >= Date.parse(c.updatedAt.gte)
					}
					if (c?.state?.type?.nin && Array.isArray(c.state.type.nin)) {
						return !c.state.type.nin.includes(i.stateType)
					}
					if (typeof c?.state?.type?.eq === 'string') {
						return i.stateType === c.state.type.eq
					}
					const key = c?.team?.key?.eq
					const num = c?.number?.eq
					if (key === undefined && num === undefined) return null
					return (key !== undefined && key === i.teamKey) || (num !== undefined && Number(i.identifier.split('-')[1]) === num)
				}
				let matched = orList ? issues.filter((i) => orList.some((clause: any) => part(clause, i) === true)) : [...issues]
				if (typeof filter.updatedAt?.gte === 'string') {
					const since = Date.parse(filter.updatedAt.gte)
					matched = matched.filter((i) => Date.parse(i.updatedAt ?? '2026-12-02T09:00:00Z') >= since)
				}
				if (teamIn) matched = matched.filter((i) => teamIn.includes(i.teamKey.toUpperCase()))
				const firstMatch = query.match(/\bissues\([^)]*\bfirst:\s*(\d+)/)
				const pageSize = firstMatch ? Number(firstMatch[1]) : 50
				const hasAfter = query.includes('$after') || variables.after !== undefined
				if (hasAfter && matched.length > pageSize) {
					matched.sort((a, b) => Date.parse(b.updatedAt ?? '2026-12-02T09:00:00Z') - Date.parse(a.updatedAt ?? '2026-12-02T09:00:00Z'))
					const offset = typeof variables.after === 'string' && /^\d+$/.test(variables.after) ? Number(variables.after) : 0
					const slice = matched.slice(offset, offset + pageSize)
					const nextOffset = offset + slice.length
					const hasNextPage = nextOffset < matched.length
					return Response.json({
						data: {
							viewer: { id: 'viewer-1' },
							issues: {
								nodes: slice.map(toGraphIssue),
								pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null }
							}
						}
					})
				}
				return Response.json({ data: { viewer: { id: 'viewer-1' }, issues: { nodes: matched.map(readIssue), pageInfo: { hasNextPage: false, endCursor: null } } } })
			}

			if (query.includes('viewer')) {
				return Response.json({
					data: {
						viewer: { id: 'viewer-1', name: viewerName },
						organization: { name: orgName, urlKey: orgUrlKey },
						teams: { nodes: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, states: { nodes: t.states } })) }
					}
				})
			}

			return Response.json({
				data: { teams: { nodes: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, states: { nodes: t.states } })) } }
			})
		}
	})

	return {
		url: `http://127.0.0.1:${server.port}/graphql`,
		calls,
		issues,
		notifications,
		setReadOnly(v: boolean) {
			readOnly = v
		},
		setFailNotifications(v: boolean) {
			failNotifications = v
		},
		setFailQueries(matching: RegExp | null) {
			failQueries = matching
		},
		mutations() {
			return calls.filter((c) => c.mutation)
		},
		stop: () => server.stop(true)
	}
}
