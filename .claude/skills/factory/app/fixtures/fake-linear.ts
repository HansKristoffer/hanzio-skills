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
	priorityLabel?: string | null
	project?: string | null
	labels?: string[]
	assigneeName?: string | null
	assignedToMe?: boolean
	blockedBy?: { identifier: string; title: string; url: string; stateName: string; stateType: string; assigneeName?: string | null }[]
	attachments?: { url: string; sourceType?: string; title?: string }[]
	updatedAt?: string
	createdAt?: string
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
	notifications?: FakeLinearNotification[]
	failLinkUrls?: string[]
	failNotifications?: boolean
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
	const calls: { query: string; variables: Record<string, unknown>; mutation: boolean }[] = []
	let nextNum = 500

	const toGraphIssue = (i: FakeLinearIssue) => ({
		id: i.id,
		identifier: i.identifier,
		title: i.title,
		url: i.url,
		createdAt: i.createdAt ?? '2026-12-01T08:00:00Z',
		updatedAt: i.updatedAt ?? '2026-12-02T09:00:00Z',
		priorityLabel: i.priorityLabel ?? 'Medium',
		state: { name: i.stateName, type: i.stateType },
		team: { key: i.teamKey },
		labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
		assignee: i.assigneeName ? { name: i.assigneeName } : null,
		project: i.project ? { name: i.project } : null,
		attachments: { nodes: (i.attachments ?? []).map((a) => ({ url: a.url, sourceType: a.sourceType ?? 'github', title: a.title ?? a.url })) },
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
				const assigned = issues.filter((i) => i.assignedToMe !== false && i.stateType !== 'completed' && i.stateType !== 'canceled')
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

			if (query.includes('attachments(first: 50, filter:')) {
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

			if (query.includes('issues(')) {
				const filter = (variables.filter ?? {}) as Record<string, any>
				const orList = Array.isArray(filter.or) ? filter.or : null
				const matched = orList
					? issues.filter((i) =>
							orList.some((clause: any) => {
								const key = clause?.team?.key?.eq
								const num = clause?.number?.eq
								return key === i.teamKey && Number(i.identifier.split('-')[1]) === num
							})
						)
					: issues
				return Response.json({ data: { issues: { nodes: matched.map(toGraphIssue), pageInfo: { hasNextPage: false, endCursor: null } } } })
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
		mutations() {
			return calls.filter((c) => c.mutation)
		},
		stop: () => server.stop(true)
	}
}
