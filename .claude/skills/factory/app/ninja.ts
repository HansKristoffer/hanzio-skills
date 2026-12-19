import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { issueFilterFor, type CockpitLinearIssue, type GitHubCockpitSnapshot, type LinearCockpitSnapshot } from './cockpit-sources.ts'
import { readJsonSetting, writeJsonSetting, type DecisionRow, type IssueRow } from './db.ts'
import { fail } from './http-error.ts'
import { linearRequest, linearSource, type ItemComment } from './intake.ts'
import type { PrState } from './pr.ts'
import { chunked } from './source-helpers.ts'
import { normalizeThreadLink, type T3CockpitSnapshot, type T3ThreadSummary } from './t3mcp.ts'
import { evidenceDigest, proposalDigest, receipts, situation, ticketWaits, type TicketFacts, type TicketWait } from './tickets.ts'

export const ninjaKey = (url?: string | null) => url?.match(/^https:\/\/linear\.app\/kanpla\/issue\/(NINJ-\d+)(?:[/?#]|$)/i)?.[1]?.toUpperCase()
export function canonicalPrUrl(url?: string | null): string | null {
	if (!url) return null
	const m = url.trim().match(/^https:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i)
	return m ? `https://github.com/${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}/pull/${m[3]!}` : url.trim().toLowerCase()
}
export const isMergedState = (name?: string | null) => /^merged$/i.test(name ?? '')
export const isTerminalState = (type?: string | null, name?: string | null) =>
	!isMergedState(name) && (type === 'completed' || type === 'canceled' || /^(duplicate|canceled|cancelled|resolved|done)$/i.test(name ?? ''))

const urgent = (priority?: string | null, labels: string[] = []) => /^(urgent|p[01])$/i.test(priority ?? '') || labels.some((label) => /^p[01]\b/i.test(label))
const skip = (labels: string[]) => labels.some((label) => /^(shift-handover|reference|example)$/i.test(label))
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const interval = 15 * 60_000
const hour = 60 * 60_000
const day = 24 * 60 * 60_000
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' })
const limit = 3

type VerifiedTicket = {
	url: string
	title: string | null
	assigneeName: string | null
	assignedToMe: boolean
	stateName: string
	stateType: string
	priority: string | null
	labels: string[]
	observedAt: number
	conflict: boolean
}

function readVerifiedMap(db: Database): Record<string, VerifiedTicket> {
	return readJsonSetting<Record<string, VerifiedTicket>>(db, 'ninja:verified') ?? {}
}

function saveVerified(db: Database, key: string, entry: VerifiedTicket, now: number) {
	const map = readVerifiedMap(db)
	const pruned: Record<string, VerifiedTicket> = {}
	for (const [k, v] of Object.entries(map)) {
		if (now - v.observedAt <= 7 * day) pruned[k] = v
	}
	pruned[key] = entry
	writeJsonSetting(db, 'ninja:verified', pruned)
}

function canResume(issue: Pick<TicketReplies, 'assignee' | 'state' | 'labels'>) {
	return !!issue.assignee?.isMe && (issue.state.type === 'started' || isMergedState(issue.state.name))
		&& !/^(triage|investigating)$/i.test(issue.state.name) && !skip(issue.labels.nodes.map((l) => l.name))
}

// Check the authenticated account after checkout preparation and just before a worker starts.
export async function verifyNinjaOwner(db: Database, key: string | null, ticket: string, operation: 'pickup' | 'resume', now = Date.now()) {
	if (!key) fail(409, 'Connect Linear in Factory to verify Ninja ownership before dispatch')
	const filter = issueFilterFor([ticket])
	const data = await linearRequest<{ issues: { nodes: {
		url: string; title?: string; assignee: { isMe: boolean; name: string } | null; state: { name: string; type: string }
		priorityLabel: string; labels: { nodes: { name: string }[] }
	}[] } }>(key, `query($filter: IssueFilter!) { issues(first: 1, filter: $filter) {
		nodes { url title assignee { isMe name } state { name type } priorityLabel labels(first: 50) { nodes { name } } }
	} }`, { filter })
	const issue = data.issues.nodes[0]
	const matched = !!issue && ninjaKey(issue.url) === ticket
	const labels = matched ? issue.labels.nodes.map((l) => l.name) : []
	const eligible = matched && canResume(issue) && (operation !== 'pickup' || /^in progress$/i.test(issue.state.name))
	if (matched) {
		saveVerified(db, ticket, {
			url: issue.url,
			title: issue.title ?? null,
			assigneeName: issue.assignee?.name ?? null,
			assignedToMe: !!issue.assignee?.isMe,
			stateName: issue.state.name,
			stateType: issue.state.type,
			priority: issue.priorityLabel || null,
			labels,
			observedAt: now,
			conflict: !eligible
		}, now)
	}
	if (!eligible) {
		const state = matched ? `${issue.assignee?.name || 'Unassigned'} · ${issue.state.name}` : 'Unavailable'
		fail(409, `${ticket} is ineligible for ${operation}. ${state}. Verify the connected Linear user and state.`)
	}
	return { urgent: urgent(issue.priorityLabel, labels) }
}

export function isPrDecisionFresh(
	decision: Pick<DecisionRow, 'head' | 'pr_url'>,
	issue: Pick<IssueRow, 'pr_url' | 'pr_state' | 'pr_read_error'>,
	github: GitHubCockpitSnapshot | null,
	now = Date.now()
) {
	if (!decision.head) return true
	const target = canonicalPrUrl(decision.pr_url) ?? canonicalPrUrl(issue.pr_url)
	if (!target || canonicalPrUrl(issue.pr_url) !== target || issue.pr_read_error) return false
	const rawLocal = issue.pr_state ? JSON.parse(issue.pr_state) as PrState : null
	const local = rawLocal && canonicalPrUrl(rawLocal.url) === target ? rawLocal : null
	const cached = [...(github?.openPrs ?? []), ...(github?.mergedPrs ?? [])].find((p) => canonicalPrUrl(p.url) === target) ?? null
	if (cached && (github?.fetchedAt ?? 0) >= (local?.syncedAt ?? 0)) {
		return !!github?.ok && !cached.stale && now - github.fetchedAt <= interval && cached.state === 'open' && cached.headOid === decision.head
	}
	if (!local) return false
	if (cached && !cached.stale && cached.state !== 'open') return false
	return now - local.syncedAt <= interval && local.state === 'open' && local.head === decision.head
}

type ProposalIssue = Pick<IssueRow, 'source' | 'source_seen' | 'pr_url' | 'pr_state' | 'pr_read_error'>

export function isResolveDecisionFresh(
	decision: Pick<DecisionRow, 'asked_at' | 'id' | 'head' | 'pr_url' | 'ticket_revision' | 'evidence_digest' | 'proposal_digest' | 'proposal_text'>,
	issue: ProposalIssue,
	current: { facts: TicketFacts; revision: number },
	openDecisions: Pick<DecisionRow, 'id' | 'proposal_digest'>[],
	github: GitHubCockpitSnapshot | null,
	now = Date.now()
) {
	if (ninjaKey(issue.source) && issue.source_seen && issue.source_seen > decision.asked_at) return false
	const curEvidence = evidenceDigest(current.facts)
	if (decision.evidence_digest != null) {
		if (decision.evidence_digest !== curEvidence) return false
	} else if (decision.ticket_revision != null && current.revision !== decision.ticket_revision) {
		return false
	}
	if (decision.proposal_text != null && decision.proposal_digest != null) {
		const curProposal = proposalDigest(current.facts)
		if (decision.proposal_digest !== curProposal && !openDecisions.some((o) => o.id !== decision.id && o.proposal_digest === curProposal)) {
			return false
		}
	}
	return isPrDecisionFresh(decision, issue, github, now)
}

// Check each proposal against the complete set. Independent questions can share the latest ticket summary.
export function staleResolveProposals(
	issue: ProposalIssue,
	current: ReturnType<typeof situation>,
	open: DecisionRow[],
	github: GitHubCockpitSnapshot | null,
	now: number
) {
	const stale = open.filter((d) => !isResolveDecisionFresh(d, issue, current, open, github, now))
	const draft = !!current.facts.decision && !open.length && (issue.source_seen ?? 0) > (current.changedAt ?? 0)
	return { stale, draft }
}

type TicketReplies = {
	url: string
	assignee: { isMe: boolean } | null
	labels: { nodes: { name: string }[] }
	state: { name: string; type: string }
	children: { nodes: { url: string }[]; pageInfo: { hasNextPage: boolean } }
	comments: { nodes: { id: string; body: string; createdAt: string; user?: { isMe: boolean; app: boolean }; botActor?: { id: string }; externalUser?: { name: string } }[] }
}

type NinjaReply = ItemComment & { id: string; ticket: string }

// Ownership gates the case. Its child reports can still receive replies while unassigned.
export async function readNinjaReplies(db: Database, apiKey: string | null, cases: Map<string, IssueRow>, now: number) {
	const results = new Map<string, NinjaReply[]>()
	if (!cases.size || !apiKey) return results
	const tickets = new Map<string, TicketReplies>()
	let failed = false
	const read = async (ids: string[]) => {
		for (const batch of chunked(ids, 10)) {
			try {
				const data = await linearRequest<{ issues: { nodes: TicketReplies[] } }>(apiKey,
					`query($filter: IssueFilter!) { issues(first: 10, filter: $filter) {
						nodes { url assignee { isMe } state { name type } labels(first: 10) { nodes { name } }
							children(first: 50) { nodes { url } pageInfo { hasNextPage } }
							comments(last: 50) { nodes { id body createdAt user { isMe app } botActor { id } externalUser { name } } }
						}
					} }`, { filter: issueFilterFor(batch) })
				for (const ticket of data.issues.nodes) {
					const key = ninjaKey(ticket.url)
					if (key && batch.includes(key)) tickets.set(key, ticket)
				}
				if (batch.some((id) => !tickets.has(id))) failed = true
			} catch {
				failed = true
			}
		}
	}
	await read([...cases.keys()])
	const reports = new Map<string, Set<string>>()
	const missing = new Set<string>()
	for (const [key, issue] of cases) {
		const parent = tickets.get(key)
		if (!parent || !canResume(parent)) continue
		const linked = new Set([key])
		if (parent.children.pageInfo.hasNextPage) failed = true
		for (const child of parent.children.nodes) {
			const id = ninjaKey(child.url)
			if (id) linked.add(id)
		}
		const { related } = situation(db, issue.id).facts
		for (const id of related?.toUpperCase().match(/\bNINJ-\d+\b/g) ?? []) linked.add(id)
		reports.set(key, linked)
		for (const id of linked) if (!tickets.has(id)) missing.add(id)
	}
	await read([...missing])
	for (const [key, linked] of reports) {
		const comments = new Map<string, NinjaReply>()
		for (const ticket of linked) {
			for (const c of tickets.get(ticket)?.comments.nodes ?? []) {
				if (!c.externalUser && (c.botActor || c.user?.app)) continue
				comments.set(c.id, { ticket, id: c.id, at: c.createdAt, body: c.body, own: c.user?.isMe, who: 'Support' })
			}
		}
		results.set(key, [...comments.values()])
	}
	const last = readJsonSetting<{ at: number | null }>(db, 'ninja:replies')
	writeJsonSetting(db, 'ninja:replies', { at: failed ? last?.at ?? null : now, failed })
	return results
}

export type ShiftSources = {
	linear: LinearCockpitSnapshot | null
	github: GitHubCockpitSnapshot | null
	t3: T3CockpitSnapshot | null
	lastSynced?: { linear?: number | null; github?: number | null; t3?: number | null }
}
type Snapshot = Record<string, string>
type Saved = { at: number; revisions: Record<string, Snapshot>; outages: string[] }

function differences(previous: Snapshot | undefined, current: Snapshot) {
	if (!previous) return ['New to shift']
	return Object.keys(current).filter((k) => previous[k] !== current[k])
}

function urgency(at: number | null, now: number) {
	if (at === null) return null
	const remaining = at - now
	if (remaining <= 0) return 'due'
	if (remaining <= 2 * interval) return 'within 30 min'
	if (remaining <= day) return 'within 24 h'
	return 'later'
}

function sourceLastSync(
	name: 'linear' | 'github' | 't3',
	source: LinearCockpitSnapshot | GitHubCockpitSnapshot | T3CockpitSnapshot | null,
	explicit?: number | null
) {
	if (explicit !== undefined) return explicit
	if (!source) return null
	if (source.ok) return source.fetchedAt || null
	// A failed first attempt has no cached data; only report a sync time if an earlier read succeeded.
	if (name === 'linear') {
		const l = source as LinearCockpitSnapshot
		return l.issues.length + l.teams.length > 0 ? l.fetchedAt || null : null
	}
	if (name === 'github') {
		const g = source as GitHubCockpitSnapshot
		return g.openPrs.length + g.mergedPrs.length + g.reviewHits.length > 0 ? g.fetchedAt || null : null
	}
	const t = source as T3CockpitSnapshot
	return t.threads.length > 0 ? t.fetchedAt || null : null
}

const actions = ['pause', 'resume', 'seen', 'checked']
const checkpoint = (monitor: boolean) => monitor ? 'ninja:monitor' : 'ninja:seen'
const terminalOutcomes = new Set(['duplicate', 'not-a-bug', 'already-fixed', 'dropped'])

export function shiftView(db: Database, sources: ShiftSources, pageUrl: (id: string) => string, now = Date.now()) {
	const { linear, github, t3 } = sources
	const seen = readJsonSetting<Saved>(db, checkpoint(false))
	const monitored = readJsonSetting<Saved>(db, checkpoint(true))
	const paused = readJsonSetting<boolean>(db, 'ninja:paused') === true
	const verifiedMap = readVerifiedMap(db)
	const tickets = new Map<string, CockpitLinearIssue>()
	for (const item of linear?.issues ?? []) {
		const key = ninjaKey(item.url)
		if (key) tickets.set(key, item)
	}
	type Case = Pick<IssueRow, 'id' | 'source' | 'title' | 'state' | 'created_at' | 'closed_at' | 'outcome' | 'updated_at' | 'source_seen' |
		'thread_link' | 'thread_missing' | 'pr_state' | 'pr_url' | 'pr_read_error'>
	const cases = new Map<string, Case>()
	const issues = db.query(`select id, source, title, state, created_at, closed_at, outcome, updated_at, source_seen,
		thread_link, thread_missing, pr_state, pr_url, pr_read_error
		from issues where pipeline = 'resolve' and source like 'https://linear.app/kanpla/issue/NINJ-%'
		order by state = 'open' desc, created_at desc`).all() as Case[]
	for (const issue of issues) {
		const key = ninjaKey(issue.source)
		if (key && !cases.has(key)) cases.set(key, issue)
	}
	const prs = new Map<string, NonNullable<GitHubCockpitSnapshot>['openPrs'][number]>()
	for (const p of [...(github?.mergedPrs ?? []), ...(github?.openPrs ?? [])]) {
		const canon = canonicalPrUrl(p.url)
		if (canon) prs.set(canon, p)
	}
	const localThreads = (t3?.threads ?? []).filter((t) => t.isLocal)
	const threads = new Map(localThreads.map((t) => [t.threadId, t]))
	const threadsByKey = new Map<string, T3ThreadSummary[]>()
	const threadsByPrUrl = new Map<string, T3ThreadSummary[]>()
	for (const t of localThreads) {
		const text = `${t.title} ${t.branch ?? ''} ${(t.linearUrls ?? []).join(' ')}`
		const mentioned = [...new Set((text.toUpperCase().match(/\bNINJ-\d+\b/g) ?? []))]
		// Skip multi-ticket coordinator threads (like a shared shift hub) from attaching to individual tickets.
		if (mentioned.length >= 3) continue
		for (const k of mentioned) {
			const list = threadsByKey.get(k) ?? []
			list.push(t)
			threadsByKey.set(k, list)
		}
		for (const tp of t.pullRequests) {
			const canon = canonicalPrUrl(tp.url)
			if (!canon) continue
			const list = threadsByPrUrl.get(canon) ?? []
			list.push(t)
			threadsByPrUrl.set(canon, list)
		}
	}
	const localEnvId = t3?.environments.find((e) => e.local)?.id ?? null
	const today = localDate.format(now)
	const tomorrow = new Date(Date.parse(today) + day).toISOString().slice(0, 10)
	const health: { name: string; lastSync: number | null; stale: boolean }[] = (['linear', 'github', 't3'] as const).map((name) => {
		const source = sources[name]
		const lastSync = sourceLastSync(name, source, sources.lastSynced?.[name])
		const stale = !source?.ok || !!source.error || !lastSync || now - lastSync > interval || (name === 'linear' && !linear?.connected)
		return { name, lastSync, stale }
	})
	const linearStale = health[0]!.stale
	const linearFetchedAt = sourceLastSync('linear', linear, sources.lastSynced?.linear) ?? 0
	const replies = readJsonSetting<{ at: number | null; failed: boolean }>(db, 'ninja:replies')
	const monitoredIssues = issues.filter((i) => i.state === 'open' || (i.closed_at ?? 0) > now - 14 * day)
	if (monitoredIssues.length) {
		const oldestOpen = Math.min(...monitoredIssues.map((i) => i.created_at))
		const replyStale = replies
			? replies.failed || !replies.at || now - replies.at > interval
			: now - oldestOpen > interval
		health.push({ name: 'replies', lastSync: replies?.at ?? null, stale: replyStale })
	}

	// Shared Factory board provider limits and multi-issue outages apply to Ninja pickups too.
	const boardLimitRow = db.query(`select max(wake_at) as until from issues where state = 'open' and waiting_on is null and wake_at > ?`).get(now) as { until: number | null } | null
	const boardFailingRow = db.query(`select count(distinct r.issue_id) as issues from runs r join issues i on i.id = r.issue_id
		where r.state = 'failed' and r.ended_at > ? and i.state = 'open'
		and not exists (select 1 from runs r2 where r2.issue_id = r.issue_id and r2.stage = r.stage
			and coalesce(r2.subject, '') = coalesce(r.subject, '') and r2.started_at > r.started_at)`).get(now - hour) as { issues: number } | null
	const providerOutage = (boardFailingRow?.issues ?? 0) >= 2

	const allKeys = new Set([...cases.keys(), ...tickets.keys()])
	for (const [k, v] of Object.entries(verifiedMap)) {
		if (now - v.observedAt <= day && (v.conflict || v.observedAt > linearFetchedAt)) allKeys.add(k)
	}

	const revisions: Record<string, Snapshot> = {}
	const rows = []
	for (const key of allKeys) {
		const issue = cases.get(key)
		const cachedTicket = tickets.get(key)
		const verified = verifiedMap[key]
		const useVerified = !!verified && (verified.observedAt > linearFetchedAt || (!cachedTicket && verified.conflict && now - verified.observedAt <= day))
		const ticket: CockpitLinearIssue | undefined = useVerified
			? {
				id: cachedTicket?.id ?? key,
				identifier: key,
				teamKey: cachedTicket?.teamKey ?? 'NINJ',
				title: verified.title ?? cachedTicket?.title ?? key,
				url: verified.url || cachedTicket?.url || `https://linear.app/kanpla/issue/${key}`,
				stateName: verified.stateName,
				stateType: verified.stateType as CockpitLinearIssue['stateType'],
				priority: verified.priority,
				slaBreachesAt: cachedTicket?.slaBreachesAt ?? null,
				dueDate: cachedTicket?.dueDate ?? null,
				project: cachedTicket?.project ?? null,
				labels: verified.labels,
				assigneeName: verified.assigneeName,
				assignedToMe: verified.assignedToMe,
				updatedAt: Math.max(cachedTicket?.updatedAt ?? 0, verified.observedAt),
				completedAt: cachedTicket?.completedAt ?? null,
				linkedPrUrls: cachedTicket?.linkedPrUrls ?? [],
				blockedBy: cachedTicket?.blockedBy ?? [],
				stale: false
			}
			: cachedTicket
		const verifiedConflict = !!verified?.conflict && (
			!cachedTicket || verified.observedAt > linearFetchedAt || !cachedTicket.assignedToMe ||
			!(cachedTicket.stateType === 'started' || isMergedState(cachedTicket.stateName)) ||
			/^(triage|investigating)$/i.test(cachedTicket.stateName)
		)
		if (skip(ticket?.labels ?? []) || (!issue && !ticket?.assignedToMe && !verifiedConflict)) continue
		const closed = issue?.state === 'closed'
		const currentSit = issue ? situation(db, issue.id) : { facts: {}, changedAt: null, revision: 0 }
		const { facts, changedAt } = currentSit
		const serviceFollowUp = closed && !!facts.cutoff
		if (closed && !serviceFollowUp && !ticket && now - (issue.closed_at ?? 0) > 14 * day) continue
		const trackerUnknown = !ticket
		const linearDone = ticket
			? isTerminalState(ticket.stateType, ticket.stateName)
			: closed && (!linearStale || (!!issue?.outcome && terminalOutcomes.has(issue.outcome)))
		const done = linearDone && !serviceFollowUp
		const ineligibleTicket = !!ticket && !linearDone && (!ticket.assignedToMe || !(ticket.stateType === 'started' || isMergedState(ticket.stateName)) ||
			/^(triage|investigating)$/i.test(ticket.stateName))
		// Keep last-known ownership facts during a Linear outage; surface one source warning instead of false reassignments.
		// Already-resolved/canceled Linear tickets belong under Done (with caseOpen if Factory is still open), not Owner mismatch.
		const ownerMismatch = !done && (verifiedConflict || (!!issue && !closed && (
			ineligibleTicket || (!ticket && !linearStale)
		)))
		const obligations = issue ? ticketWaits(db, issue.id) : []
		const waits = issue && !done ? obligations.filter((w) => !closed || w.kind === 'reply') : []
		const history = issue ? receipts(db, issue.id) : []
		// The last observation per source drives alerts. Rechecking an unchanged message adds evidence only.
		const readbacks = [...new Map(history.reverse().map((r) => [r.source, r])).values()]
		const discrepancy = readbacks.some((r) => r.result !== 'present')
		const pr = issue?.pr_state ? JSON.parse(issue.pr_state) as PrState : null
		const urlByCanon = new Map<string, string>()
		const addUrl = (u?: string | null) => {
			const c = canonicalPrUrl(u)
			if (c && !urlByCanon.has(c)) urlByCanon.set(c, u!)
		}
		for (const u of ticket?.linkedPrUrls ?? []) addUrl(u)
		addUrl(issue?.pr_url)
		for (const p of prs.values()) if (p.linearIds.includes(key)) addUrl(p.url)
		const matchedThreadMap = new Map<string, T3ThreadSummary>()
		const ownerThread = issue ? threads.get(issue.id) : undefined
		if (ownerThread) matchedThreadMap.set(ownerThread.threadId, ownerThread)
		for (const t of threadsByKey.get(key) ?? []) if (!matchedThreadMap.has(t.threadId)) matchedThreadMap.set(t.threadId, t)
		for (const canon of urlByCanon.keys()) {
			for (const t of threadsByPrUrl.get(canon) ?? []) if (!matchedThreadMap.has(t.threadId)) matchedThreadMap.set(t.threadId, t)
		}
		const matchedThreads = [...matchedThreadMap.values()].sort((a, b) =>
			Number(!!issue && b.threadId === issue.id) - Number(!!issue && a.threadId === issue.id) ||
			Number(b.running) - Number(a.running) ||
			b.updatedAt - a.updatedAt
		)
		const thread = ownerThread ?? matchedThreads[0]
		const changes = [...urlByCanon.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([canon, url]) => {
			const local = pr && canonicalPrUrl(pr.url) === canon ? pr : null
			const cached = prs.get(canon)
			const useLocal = !!local && local.syncedAt > (github?.fetchedAt ?? 0)
			const p = useLocal ? undefined : cached
			const head = p?.headOid ?? local?.head ?? null
			const feedback = p?.unresolvedHumanThreads ?? (cached && head && cached.headOid === head ? cached.unresolvedHumanThreads : null)
			const state = p?.state ?? local?.state ?? 'unknown'
			const draft = p?.isDraft ?? local?.draft ?? null
			const conflict = p?.hasConflict ?? (local ? local.mergeable === 'conflicting' || local.mergeState === 'DIRTY' : null)
			const approvals = (p?.approvedBy ?? local?.approvedBy ?? []).map((a) => a.login).sort()
			const requested = [...(p?.requestedReviewers ?? local?.requested ?? [])].sort()
			const reviewedBy = p ? p.reviewedBy : local?.reviewedBy
			const review = p?.reviewDecision ?? local?.reviewDecision ?? null
			const changesRequested = p?.changesRequestedBy ?? local?.changesRequestedBy ?? []
			const humanReview = state !== 'open' ? null : changesRequested.length || review === 'CHANGES_REQUESTED' ? 'Changes requested'
				: approvals.length && review !== 'REVIEW_REQUIRED' ? 'Approved' : requested.length ? 'Review requested' : 'Missing human approval'
			const reviewSince = state === 'open' && !draft && humanReview !== 'Approved' && canonicalPrUrl(issue?.pr_url) === canon
				? waits.find((w) => w.kind === 'review')?.since ?? null : null
			return {
				url, state, draft, conflict, head, checks: p?.checksState ?? local?.checks.state ?? null,
				approvals, requested, reviewedBy, review, humanReview, reviewSince, feedback,
				author: p ? github?.login : local?.author, openedAt: cached?.createdAt || null,
				stale: p ? !!p.stale || !github?.ok || now - github.fetchedAt > interval : !local || !!issue?.pr_read_error || now - local.syncedAt > interval
			}
		})
		const openDecisionRows = issue && !closed ? (db.query(`select id, question, recommendation, options, asked_at, head, pr_url, ticket_revision, evidence_digest, proposal_digest, proposal_text from decisions
			where issue_id = ? and answer is null and superseded_by is null order by asked_at`).all(issue.id) as DecisionRow[]) : []
		const outdated = issue ? staleResolveProposals(issue, currentSit, openDecisionRows, github, now) : null
		const questions = openDecisionRows.map((d) => {
			let parsedOptions: string[] = []
			try {
				const raw = d.options ? JSON.parse(d.options) : []
				if (Array.isArray(raw)) parsedOptions = raw.map(String)
			} catch {}
			return {
				id: d.id, question: d.question, recommendation: d.recommendation, options: parsedOptions, since: d.asked_at,
				stale: !!outdated?.stale.includes(d)
			}
		})
		const support = ticket?.stateName.toLowerCase() === 'waiting for reply' || waits.some((w) => w.kind === 'reply')
		const draft = changes.some((p) => p.draft && p.state === 'open')
		const running = matchedThreads.some((t) => t.running) && !closed
		// A hold on one outbound action leaves unrelated active investigation work counted against routine capacity.
		const active = !!issue && !closed && !done && (running || (!waits.length && !questions.length && !facts.decision && !support && !draft))
		const stalled = !!issue && !closed && !done && (ownerThread?.status === 'failed' || issue.thread_missing > 0 ||
			(active && !running && now - issue.updated_at > interval))
		const waitDue = (w: TicketWait) => w.until !== null && w.until <= now
		const due = waits.some(waitDue)
		const nextUnnotified = waits.reduce<number | null>((at, w) => !w.notified && w.until && (at === null || w.until < at) ? w.until : at, null)
		const anyCheckAt = waits.reduce<number | null>((at, w) => w.until && (at === null || w.until < at) ? w.until : at, null)
		const checkAt = nextUnnotified ?? anyCheckAt
		// Linear's date has no time of day. Preserve both clocks even after the first deadline passes.
		const dueDate = ticket?.dueDate ?? null
		const calendar = !done && dueDate && dueDate <= tomorrow ? dueDate < today ? 'overdue' : dueDate === today ? 'today' : 'tomorrow' : null
		const cutoff = facts.cutoff ? Date.parse(facts.cutoff) : null
		const sla = ticket?.slaBreachesAt ?? null
		const deadlines = [sla, cutoff].filter((v): v is number => v !== null)
		const deadline = deadlines.length ? Math.min(...deadlines) : null
		const incident = !done && (urgent(ticket?.priority, ticket?.labels) || !!facts.incident) && !['recovered', 'transferred'].includes(facts.incidentStatus ?? '')
		const untracked = !issue && !matchedThreads.length && !verifiedConflict && !!ticket?.assignedToMe && ticket.stateName === 'In Progress'
		const deadlineStatus = done ? null : urgency(deadline, now)
		const stale = !!outdated?.draft || questions.some((q) => q.stale) || changes.some((p) => p.state === 'open' && p.draft && p.stale)
		const risk = serviceFollowUp || incident || ownerMismatch || discrepancy || stalled || untracked || (!done && (stale || due ||
			!!calendar || (deadline !== null && deadline <= now + day)))
		// Held actions are excluded from implicit prompts. A different explicit proposal can still need a decision.
		const suggestDraft = draft && !support ? 'Move the draft to review or keep it in draft?' : null
		const proposal = facts.decision || (!facts.held ? questions[0]?.question || suggestDraft : null)
		const decide = !done && !closed && !ownerMismatch && !stale && !discrepancy && !!proposal
		const nextMove = (): [string | null, string] => {
			if (ownerMismatch) {
				return verifiedConflict
					? ['Ninja', `Ownership or state changed (${ticket?.assigneeName || 'Unassigned'} · ${ticket?.stateName || 'Unavailable'})`]
					: ['Ninja', 'Verify Linear ownership and state before continuing']
			}
			if (untracked) return ['Ninja', 'Assigned, no worker. Check T3 before retrying this ticket']
			if (discrepancy) return ['Ninja', 'Check conflicting delivery evidence before any resend']
			if (done) return [null, 'Closed in Linear']
			if (stale) return ['Ninja', 'Refresh the proposal against the current revision']
			if (decide) return ['You', proposal!]
			if (facts.actor && facts.next) return [facts.actor, facts.next]
			if (support) return ['Support', waits.find((w) => w.kind === 'reply')?.note || 'Check for an answer to the last question']
			if (closed) return ['Ninja', trackerUnknown ? 'Linear state unknown · verify before handover' : 'Check the remaining Linear follow-up']
			if (stalled) return ['Ninja', 'Check why the investigation stopped']
			if (waits[0]) return [waits[0].kind === 'review' ? 'Reviewer' : 'Ninja', waits[0].note || 'Waiting on ' + waits[0].kind]
			return running ? ['Factory', 'Investigation in progress'] : ['Ninja', 'Verify the next step']
		}
		const threadSettled = ownerThread ? ownerThread.settled : thread ? thread.settled : null
		const canSettle = !!issue && !running && !stalled && !!ownerThread && !ownerThread.settled &&
			(closed || done || ownerMismatch || waits.length > 0 || questions.length > 0 || decide)
		const [actor, next] = nextMove()
		const group = risk ? 'watch' : done ? 'done' : decide ? 'decide' : active || running ? 'working' : 'waiting'
		const primaryThreadId = issue?.id ?? thread?.threadId ?? null
		const primaryThreadHref = normalizeThreadLink(
			issue?.thread_link || thread?.link,
			thread?.environmentId ?? (localEnvId && localEnvId !== 'local' ? localEnvId : null),
			primaryThreadId
		) ?? issue?.thread_link ?? thread?.link ?? null
		const linkedThreads = matchedThreads.map((t) => ({
			threadId: t.threadId,
			title: t.title,
			link: t.link,
			status: t.status,
			running: t.running,
			settled: t.settled,
			isPrimary: t.threadId === primaryThreadId
		}))
		const row = {
			key, title: facts.symptom || ticket?.title || issue?.title || key, source: linearSource(ticket?.url || issue!.source!),
			owner: ticket?.assigneeName ?? null, linear: ticket?.stateName ?? null, priority: ticket?.priority ?? null,
			sla, cutoff, dueDate, calendar, deadline, deadlineStatus, checkAt, incident, group, decide, active, stalled, due,
			factory: issue ? pageUrl(issue.id) : null, factoryIssueId: issue?.id ?? null, closed, caseOpen: !!issue && !closed, outcome: issue?.outcome ?? null,
			threadId: primaryThreadId, thread: primaryThreadHref, threads: linkedThreads, threadSettled, canSettle, running, worker: thread?.status ?? null,
			facts, actor, next, waits, changes, questions, readbacks, discrepancy, ownerMismatch, stale, done, linearDone, trackerUnknown,
			sourceStale: linearStale,
			verifiedAt: changedAt, sourceAt: issue?.source_seen ?? null,
			// A timer or question can change without a new facts revision.
			actionToken: issue && !closed ? fingerprint([issue.id, currentSit.revision, issue.source_seen, obligations, questions, readbacks,
				ticket?.stateName, ticket?.assignedToMe, changes.map((p) => [p.url, p.head, p.state])]) : null
		}
		// Moving a routine check or reading a source again isn't a change to the user's work.
		const version = {
			Linear: fingerprint([row.linear, row.owner, row.priority, ownerMismatch]),
			Case: fingerprint([issue?.id, row.closed, row.outcome, row.stalled, facts.reason, facts.symptom, facts.related, facts.takenBy, facts.docs]),
			Deadline: fingerprint([dueDate, calendar, sla, cutoff, !done && urgency(sla, now), !done && urgency(cutoff, now)]),
			Impact: fingerprint([incident, facts.impact, facts.coverage, facts.incident, facts.incidentStatus]),
			Finding: fingerprint([facts.finding, facts.recovery, facts.prevention, facts.followUp]),
			'Next step': fingerprint([facts.workingOn, facts.actor, facts.next, facts.handoff]),
			Decision: fingerprint([questions, facts.decision, facts.recommendation, facts.risk, facts.held, facts.approvedPending]),
			Waits: fingerprint(waits.map((w) => [w.kind, w.note, w.since, waitDue(w), !!w.notified]).sort()),
			Reply: fingerprint([row.sourceAt, readbacks.map((r) => [r.source, r.mirror, r.result])]),
			PR: fingerprint(changes.map((p) => [canonicalPrUrl(p.url), p.state, p.draft, p.head, p.checks, p.conflict, p.requested, p.approvals, p.review, p.humanReview, p.feedback ?? 0]))
		}
		const sinceRead = differences(seen?.revisions[key], version)
		const sinceCheck = differences(monitored?.revisions[key], version)
		revisions[key] = version
		rows.push({ ...row, changed: !!sinceRead.length, sinceRead, sinceCheck })
	}
	rows.sort((a, b) => Number(b.incident) - Number(a.incident) || Number(b.group === 'watch') - Number(a.group === 'watch') ||
		Math.min(a.deadline ?? Infinity, a.checkAt ?? Infinity) - Math.min(b.deadline ?? Infinity, b.checkAt ?? Infinity) ||
		(a.dueDate || '9999-12-31').localeCompare(b.dueDate || '9999-12-31') || a.key.localeCompare(b.key))
	const used = rows.filter((r) => r.active && !r.incident).length
	const backlog = rows.filter((r) => !r.factory && !r.done && !r.ownerMismatch).length
	const ninjaLimitedUntil = Math.max(0, ...rows.flatMap((r) => r.waits.filter((w) => w.kind === 'limit').map((w) => w.until ?? 0)))
	const limitedUntil = Math.max(ninjaLimitedUntil, boardLimitRow?.until ?? 0)
	if (limitedUntil > now || providerOutage) health.push({ name: 'provider', lastSync: null, stale: true })
	const outages = health.filter((s) => s.stale).map((s) => s.name)
	const alerts = health.filter((s) => s.stale !== !!monitored?.outages.includes(s.name))
	return {
		rows, health, alerts, revisions, token: fingerprint([revisions, outages]), lastSeen: seen?.at ?? null, lastCheck: monitored?.at ?? null,
		capacity: {
			paused, limit, used, backlog, providerOutage,
			available: paused || limitedUntil > now || providerOutage ? 0 : Math.max(0, limit - used),
			limitedUntil: limitedUntil > now ? limitedUntil : null
		}
	}
}

export type Shift = ReturnType<typeof shiftView>

export function shiftControl(db: Database, shift: Shift, action: unknown, token: unknown) {
	if (typeof action !== 'string' || !actions.includes(action)) fail(400, 'Unknown Ninja action')
	if (action === 'resume' || action === 'pause') writeJsonSetting(db, 'ninja:paused', action === 'pause')
	else {
		if (token !== shift.token) fail(409, 'Tickets changed since that snapshot. Read the shift again.')
		writeJsonSetting(db, checkpoint(action === 'checked'), {
			at: Date.now(), revisions: shift.revisions,
			outages: shift.health.filter((s) => s.stale).map((s) => s.name)
		})
	}
	return { ok: true }
}

function missingReviews(rows: Shift['rows'], reviewer: unknown, key: unknown) {
	if (typeof reviewer !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(reviewer)) fail(400, 'Give a verified GitHub login')
	const requests = new Map<string, { ticket: string; url: string; head: string; reviewer: string }>()
	for (const row of rows) {
		if (key && row.key !== String(key).toUpperCase()) continue
		if (row.done || row.closed || row.ownerMismatch || row.sourceStale || row.stale || row.facts.held || row.discrepancy) continue
		for (const pr of row.changes) {
			if (pr.state !== 'open' || pr.draft !== false || pr.stale || !pr.head || !pr.author || !pr.reviewedBy ||
				pr.conflict !== false || pr.checks === 'failing' || pr.feedback || pr.humanReview === 'Changes requested') continue
			const known = [pr.author, ...pr.requested, ...pr.approvals, ...pr.reviewedBy]
			if (known.some((login) => login.toLowerCase() === reviewer.toLowerCase())) continue
			requests.set(canonicalPrUrl(pr.url)!, { ticket: row.key, url: pr.url, head: pr.head, reviewer })
		}
	}
	return [...requests.values()]
}

/** One row per ticket. Show the real changes and decisions, without copying private reports into the conversation. */
export function shiftSlice(shift: Shift, view: unknown = 'brief', key?: unknown, reviewer?: unknown) {
	const { rows, revisions: _revisions, ...snapshot } = shift
	const header = { ...snapshot, ...(reviewer !== undefined && { reviewRequests: missingReviews(rows, reviewer, key) }) }
	const counts = { total: rows.length, linearDone: rows.filter((r) => r.linearDone).length, casesClosed: rows.filter((r) => r.closed).length,
		running: rows.filter((r) => r.running).length, needsYou: rows.filter((r) => r.decide).length,
		watch: rows.filter((r) => r.group === 'watch').length, changed: rows.filter((r) => r.changed).length,
		waiting: rows.filter((r) => r.group === 'waiting').length }
	const settleable = rows
		.filter((r) => r.canSettle && r.threadId)
		.map((r) => ({
			key: r.key,
			threadId: r.threadId!,
			reason: r.closed ? 'closed' : r.done ? 'done' : r.ownerMismatch ? 'reassigned' : r.decide || r.questions.length ? 'decision' : 'waiting'
		}))
	if (key) {
		const item = rows.find((r) => r.key === String(key).toUpperCase()) ?? fail(404, 'No such ticket in this shift')
		return { ...header, counts, settleable, item }
	}
	if (view === 'handover') return { ...header, counts, settleable, draft: handover(rows) }
	if (view === 'all') return { ...header, counts, settleable, rows }
	if (view !== 'brief' && view !== 'changes' && view !== 'monitor') fail(400, 'Unknown Ninja view')
	const selected = rows.filter((r) => view === 'changes' ? r.changed : view === 'monitor' ? r.sinceCheck.length :
		r.changed || r.decide || r.group === 'watch' || r.active || r.running || r.facts.held || (r.closed && !r.done))
	return { ...header, counts, settleable, rows: selected.map((r) => ({
		key: r.key, title: r.title, group: r.group, owner: r.owner, linear: r.linear, priority: r.priority, worker: r.worker, running: r.running,
		impact: r.facts.impact, coverage: r.facts.coverage, finding: r.facts.finding, workingOn: r.facts.workingOn, held: r.facts.held,
		incident: r.incident, deadlineStatus: r.deadlineStatus, closed: r.closed, done: r.done, decide: r.decide, stale: r.stale,
		changeSummary: view === 'monitor' ? r.sinceCheck : r.sinceRead,
		sla: r.sla, cutoff: r.cutoff, dueDate: r.dueDate, calendar: r.calendar,
		changed: r.changed, actor: r.actor, next: r.next, deadline: r.deadline, checkAt: r.checkAt, verifiedAt: r.verifiedAt,
		stalled: r.stalled, due: r.due, discrepancy: r.discrepancy, ownerMismatch: r.ownerMismatch,
		source: r.source, factory: r.factory, factoryIssueId: r.factoryIssueId, caseOpen: r.caseOpen, threadId: r.threadId, thread: r.thread, threads: r.threads, threadSettled: r.threadSettled, canSettle: r.canSettle, questions: r.questions, prs: r.changes.map((p) => p.url), changes: r.changes
	})) }
}

function handover(rows: Shift['rows']) {
	const cell = (value: string | null | undefined) => value?.replace(/[\r\n|]/g, ' ').trim() || 'To fill'
	// A service cutoff remains actionable even if the tracker entry ages out.
	const open = rows.filter((r) => !r.done && !r.facts.handoff && !(r.closed && r.trackerUnknown && !r.cutoff))
	const lines = [
		'Handover: week __, Layer __', '', 'Shift, dates, staying and joining Ninjas | To fill',
		'Back on team work from Monday, unavailable for Ninja questions.', '',
		'Read it and reassign the tickets named for you to yourself. Close it once both of you have. Closing it confirms the handover was picked up.',
		'', '## Open, with next action', '| Ticket | Taken by | State | Next action |', '| --- | --- | --- | --- |'
	]
	for (const r of open) {
		const waits = r.waits.map((w) => w.kind + ' since ' + new Date(w.since).toISOString()).join(', ')
		const state = [r.linear, r.actor, waits, r.facts.held].filter(Boolean).join(' · ')
		lines.push('| ' + [r.key, r.facts.takenBy, state, [r.next, r.facts.cutoff, r.dueDate].filter(Boolean).join(' · ')].map(cell).join(' | ') + ' |')
	}
	const section = (name: string, entries: string[]) => lines.push('', '## ' + name, ...(entries.length ? entries : ['To fill']))
	section('Pull requests that change hands', open.flatMap((r) => r.changes.filter((p) => p.state === 'open' || p.state === 'unknown')
		.map((p) => [r.key, p.url, p.draft ? 'draft' : p.state, p.conflict ? 'merge conflict' : '', p.checks, p.humanReview, r.facts.prevention || r.next].filter(Boolean).map(cell).join(' · '))))
	for (const [heading, field] of [['Approved, not yet run', 'approvedPending'], ['Handed to a team, not yet picked up', 'handoff'],
		['Watch', 'impact'], ['Incidents this shift', 'incident'], ['Docs written or gaps flagged', 'docs']] as const) {
		section(heading, rows.filter((r) => r.facts[field]).map((r) => r.key + ' · ' + cell(r.facts[field])))
	}
	section('Shift feedback', [])
	return lines.join('\n')
}
