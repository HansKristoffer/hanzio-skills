import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { issueFilterFor, type CockpitLinearIssue, type GitHubCockpitSnapshot, type LinearCockpitSnapshot } from './cockpit-sources.ts'
import { readJsonSetting, writeJsonSetting, type DecisionRow, type IssueRow } from './db.ts'
import { fail } from './http-error.ts'
import { linearRequest, linearSource, type ItemComment } from './intake.ts'
import type { PrState } from './pr.ts'
import { chunked } from './source-helpers.ts'
import type { T3CockpitSnapshot } from './t3mcp.ts'
import { receipts, situation, ticketWaits } from './tickets.ts'

export const ninjaKey = (url?: string | null) => url?.match(/^https:\/\/linear\.app\/kanpla\/issue\/(NINJ-\d+)(?:[/?#]|$)/i)?.[1]?.toUpperCase()
const urgent = (priority?: string | null, labels: string[] = []) => /^(urgent|p[01])$/i.test(priority ?? '') || labels.some((label) => /^p[01]\b/i.test(label))
const skip = (labels: string[]) => labels.some((label) => /^(shift-handover|reference|example)$/i.test(label))
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const interval = 15 * 60_000
const day = 24 * 60 * 60_000
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' })
const limit = 3

function canResume(issue: Pick<TicketReplies, 'assignee' | 'state' | 'labels'>) {
	return issue.assignee?.isMe && issue.state.type === 'started' && !/^(triage|investigating)$/i.test(issue.state.name)
		&& !skip(issue.labels.nodes.map((l) => l.name))
}

// Check the authenticated account after checkout preparation and just before a worker starts.
export async function verifyNinjaOwner(key: string | null, ticket: string, operation: 'pickup' | 'resume') {
	if (!key) fail(409, 'Connect Linear in Factory to verify Ninja ownership before dispatch')
	const filter = issueFilterFor([ticket])
	const data = await linearRequest<{ issues: { nodes: {
		url: string; assignee: { isMe: boolean; name: string } | null; state: { name: string; type: string }
		priorityLabel: string; labels: { nodes: { name: string }[] }
	}[] } }>(key, `query($filter: IssueFilter!) { issues(first: 1, filter: $filter) {
		nodes { url assignee { isMe name } state { name type } priorityLabel labels(first: 50) { nodes { name } } }
	} }`, { filter })
	const issue = data.issues.nodes[0]
	if (!issue || ninjaKey(issue.url) !== ticket || !canResume(issue) || (operation === 'pickup' && !/^in progress$/i.test(issue.state.name))) {
		const state = issue && ninjaKey(issue.url) === ticket ? `${issue.assignee?.name || 'Unassigned'} · ${issue.state.name}` : 'Unavailable'
		fail(409, `${ticket} is ineligible for ${operation}. ${state}. Verify the connected Linear user and state.`)
	}
	return { urgent: urgent(issue.priorityLabel, issue.labels.nodes.map((l) => l.name)) }
}

type TicketReplies = {
	url: string
	assignee: { isMe: boolean } | null
	labels: { nodes: { name: string }[] }
	state: { name: string; type: string }
	comments: { nodes: { id: string; body: string; createdAt: string; user?: { isMe: boolean; app: boolean }; botActor?: { id: string }; externalUser?: { name: string } }[] }
}

// Keep the per-ticket read window, but fetch a shift in batches. External Slack replies can arrive through an app.
export async function readNinjaReplies(db: Database, apiKey: string | null, ids: string[], now: number) {
	const results = new Map<string, ItemComment[]>()
	if (!ids.length || !apiKey) return results
	let failed = false
	for (const batch of chunked(ids, 10)) {
		try {
			const data = await linearRequest<{ issues: { nodes: TicketReplies[] } }>(apiKey,
				`query($filter: IssueFilter!) { issues(first: 10, filter: $filter) {
					nodes { url assignee { isMe } state { name type } labels(first: 10) { nodes { name } }
						comments(last: 50) { nodes { id body createdAt user { isMe app } botActor { id } externalUser { name } } }
					}
				} }`, { filter: issueFilterFor(batch) })
			for (const ticket of data.issues.nodes) {
				const key = ninjaKey(ticket.url)
				if (!key || !batch.includes(key) || !canResume(ticket)) continue
				results.set(key, ticket.comments.nodes.filter((c) => c.externalUser || (!c.botActor && !c.user?.app))
					.map((c) => ({ id: c.id, at: c.createdAt, body: c.body, own: c.user?.isMe, who: 'Support' })))
			}
		} catch {
			failed = true
		}
	}
	const last = readJsonSetting<{ at: number | null }>(db, 'ninja:replies')
	writeJsonSetting(db, 'ninja:replies', { at: failed ? last?.at ?? null : now, failed })
	return results
}

export type ShiftSources = { linear: LinearCockpitSnapshot | null; github: GitHubCockpitSnapshot | null; t3: T3CockpitSnapshot | null }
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
const actions = ['pause', 'resume', 'seen', 'checked']
const checkpoint = (monitor: boolean) => monitor ? 'ninja:monitor' : 'ninja:seen'

export function shiftView(db: Database, sources: ShiftSources, pageUrl: (id: string) => string, now = Date.now()) {
	const { linear, github, t3 } = sources
	const seen = readJsonSetting<Saved>(db, checkpoint(false))
	const monitored = readJsonSetting<Saved>(db, checkpoint(true))
	const paused = readJsonSetting<boolean>(db, 'ninja:paused') === true
	const tickets = new Map<string, CockpitLinearIssue>()
	for (const item of linear?.issues ?? []) {
		const key = ninjaKey(item.url)
		if (key) tickets.set(key, item)
	}
	type Case = Pick<IssueRow, 'id' | 'source' | 'title' | 'state' | 'closed_at' | 'outcome' | 'updated_at' | 'source_seen' |
		'thread_link' | 'thread_missing' | 'pr_state' | 'pr_url' | 'pr_read_error'>
	const cases = new Map<string, Case>()
	const issues = db.query(`select id, source, title, state, closed_at, outcome, updated_at, source_seen,
		thread_link, thread_missing, pr_state, pr_url, pr_read_error
		from issues where pipeline = 'resolve' and source like 'https://linear.app/kanpla/issue/NINJ-%'
		order by state = 'open' desc, created_at desc`).all() as Case[]
	for (const issue of issues) {
		const key = ninjaKey(issue.source)
		if (key && !cases.has(key)) cases.set(key, issue)
	}
	const prs = new Map([...(github?.mergedPrs ?? []), ...(github?.openPrs ?? [])].map((p) => [p.url.toLowerCase(), p]))
	const threads = new Map(t3?.threads.filter((t) => t.isLocal).map((t) => [t.threadId, t]))
	const today = localDate.format(now)
	const tomorrow = new Date(Date.parse(today) + day).toISOString().slice(0, 10)
	const health = Object.entries({ linear, github, t3 }).map(([name, source]) => ({
		name, lastSync: source?.fetchedAt || null, stale: !source?.ok || !!source.error || now - source.fetchedAt > interval || (name === 'linear' && !linear?.connected)
	}))
	const replies = readJsonSetting<{ at: number | null; failed: boolean }>(db, 'ninja:replies')
	if (issues.some((i) => i.state === 'open')) health.push({ name: 'replies', lastSync: replies?.at ?? null, stale: !replies?.at || replies.failed || now - replies.at > interval })
	const outages = health.filter((s) => s.stale).map((s) => s.name)
	const revisions: Record<string, Snapshot> = {}
	const rows = []
	for (const key of new Set([...cases.keys(), ...tickets.keys()])) {
		const issue = cases.get(key)
		const ticket = tickets.get(key)
		if (skip(ticket?.labels ?? []) || (!issue && !ticket?.assignedToMe)) continue
		const closed = issue?.state === 'closed'
		if (closed && !ticket && now - (issue.closed_at ?? 0) > 14 * day) continue
		const done = ticket?.stateType === 'completed' || ticket?.stateType === 'canceled'
		const ownerMismatch = !!issue && !closed && (!ticket?.assignedToMe || ticket.stateType !== 'started' ||
			/^(triage|investigating)$/i.test(ticket.stateName) || !!ticket.stale || health[0]!.stale)
		const { facts, changedAt, revision }: ReturnType<typeof situation> = issue ? situation(db, issue.id) : { facts: {}, changedAt: null, revision: 0 }
		const waits = issue && !done ? ticketWaits(db, issue.id).filter((w) => !closed || w.kind === 'reply') : []
		const history = issue ? receipts(db, issue.id) : []
		// The last observation per source drives alerts. Rechecking an unchanged message adds evidence only.
		const readbacks = [...new Map(history.reverse().map((r) => [r.source, r])).values()]
		const discrepancy = readbacks.some((r) => r.result !== 'present')
		const thread = issue && threads.get(issue.id)
		const pr = issue?.pr_state ? JSON.parse(issue.pr_state) as PrState : null
		const urls = new Set([...(ticket?.linkedPrUrls ?? []), ...(issue?.pr_url ? [issue.pr_url] : [])])
		for (const p of prs.values()) if (p.linearIds.includes(key)) urls.add(p.url)
		const changes = [...urls].sort().map((url) => {
			const local = pr?.url === url ? pr : null
			const cached = prs.get(url.toLowerCase())
			const p = local && local.syncedAt > (github?.fetchedAt ?? 0) ? undefined : cached
			return {
				url, state: p?.state ?? local?.state ?? 'unknown', draft: p?.isDraft ?? local?.draft ?? null,
				head: p?.headOid ?? local?.head ?? null, checks: p?.checksState ?? local?.checks.state ?? null,
				approvals: (p?.approvedBy ?? local?.approvedBy ?? []).map((a) => a.login).sort(),
				review: p?.reviewDecision ?? local?.reviewDecision ?? null, feedback: p?.unresolvedHumanThreads ?? null,
				stale: p ? !!p.stale || !github?.ok || now - github.fetchedAt > interval : !local || !!issue?.pr_read_error || now - local.syncedAt > interval
			}
		})
		const questions = issue && !closed ? (db.query(`select id, question, recommendation, asked_at, head, ticket_revision from decisions
			where issue_id = ? and answer is null and superseded_by is null order by asked_at`).all(issue.id) as DecisionRow[]).map((d) => ({
			id: d.id, question: d.question, recommendation: d.recommendation, since: d.asked_at,
			stale: (d.ticket_revision != null && revision !== d.ticket_revision) ||
				(!!d.head && !changes.some((p) => p.url === issue.pr_url && p.state === 'open' && p.head === d.head && !p.stale))
		})) : []
		const support = ticket?.stateName.toLowerCase() === 'waiting for reply' || waits.some((w) => w.kind === 'reply')
		const draft = changes.some((p) => p.draft && p.state === 'open')
		const active = !!issue && !closed && !waits.length && !questions.length && !facts.decision && !facts.held && !support && !draft && !done
		const stalled = !!issue && !closed && (thread?.status === 'failed' || issue.thread_missing > 0 ||
			(active && !thread?.running && now - issue.updated_at > interval))
		const checkAt = waits.reduce<number | null>((at, w) => w.until && (at === null || w.until < at) ? w.until : at, null)
		const due = checkAt !== null && checkAt <= now
		// Linear's date has no time of day. Preserve both clocks even after the first deadline passes.
		const dueDate = ticket?.dueDate ?? null
		const calendar = !done && dueDate && dueDate <= tomorrow ? dueDate < today ? 'overdue' : dueDate === today ? 'today' : 'tomorrow' : null
		const cutoff = facts.cutoff ? Date.parse(facts.cutoff) : null
		const sla = ticket?.slaBreachesAt ?? null
		const deadlines = [sla, cutoff].filter((v): v is number => v !== null)
		const deadline = deadlines.length ? Math.min(...deadlines) : null
		const incident = !done && (urgent(ticket?.priority, ticket?.labels) || !!facts.incident) && !['recovered', 'transferred'].includes(facts.incidentStatus ?? '')
		const untracked = !issue && ticket?.stateName === 'In Progress'
		const deadlineStatus = done ? null : urgency(deadline, now)
		const stale = questions.some((q) => q.stale) || changes.some((p) => p.state === 'open' && p.draft && p.stale)
		const risk = incident || ownerMismatch || discrepancy || stalled || untracked || (!done && (stale || due ||
			!!calendar || (deadline !== null && deadline <= now + day) || !!facts.impact))
		// Held actions are excluded from implicit prompts. A different explicit proposal can still need a decision.
		const suggestDraft = draft && !support ? 'Move the draft to review or keep it in draft?' : null
		const proposal = facts.decision || (!facts.held ? questions[0]?.question || suggestDraft : null)
		const decide = !done && !closed && !ownerMismatch && !stale && !discrepancy && !!proposal
		const running = !!thread?.running && !closed
		const nextMove = (): [string | null, string] => {
			if (ownerMismatch) return ['Ninja', 'Verify Linear ownership and state before continuing']
			if (untracked) return ['Ninja', 'Verify pickup and start the missing investigation']
			if (discrepancy) return ['Ninja', 'Check conflicting delivery evidence before any resend']
			if (done) return [null, 'Closed in Linear']
			if (stale) return ['Ninja', 'Refresh the proposal against the current revision']
			if (decide) return ['You', proposal!]
			if (facts.actor && facts.next) return [facts.actor, facts.next]
			if (support) return ['Support', waits.find((w) => w.kind === 'reply')?.note || 'Check for an answer to the last question']
			if (closed) return ['Ninja', 'Check the remaining Linear follow-up']
			if (stalled) return ['Ninja', 'Check why the investigation stopped']
			if (waits[0]) return [waits[0].kind === 'review' ? 'Reviewer' : 'Ninja', waits[0].note || 'Waiting on ' + waits[0].kind]
			return running ? ['Factory', 'Investigation in progress'] : ['Ninja', 'Verify the next step']
		}
		const [actor, next] = nextMove()
		const group = risk ? 'watch' : done ? 'done' : decide ? 'decide' : active ? 'working' : 'waiting'
		const row = {
			key, title: facts.symptom || ticket?.title || issue?.title || key, source: linearSource(ticket?.url || issue!.source!),
			owner: ticket?.assigneeName ?? null, linear: ticket?.stateName ?? null, priority: ticket?.priority ?? null,
			sla, cutoff, dueDate, calendar, deadline, deadlineStatus, checkAt, incident, group, decide, active, stalled, due,
			factory: issue ? pageUrl(issue.id) : null, closed, outcome: issue?.outcome ?? null,
			thread: issue?.thread_link || thread?.link || null, running, worker: thread?.status ?? null,
			facts, actor, next, waits, changes, questions, readbacks, discrepancy, ownerMismatch, stale, done,
			verifiedAt: changedAt, sourceAt: issue?.source_seen ?? null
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
			Waits: fingerprint([due, waits.map((w) => [w.kind, w.note, w.since]).sort()]),
			Reply: fingerprint([row.sourceAt, readbacks.map((r) => [r.source, r.mirror, r.result])]),
			PR: fingerprint(changes)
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
	const backlog = rows.filter((r) => !r.factory && !r.done).length
	const limitedUntil = Math.max(0, ...rows.flatMap((r) => r.waits.filter((w) => w.kind === 'limit').map((w) => w.until ?? 0)))
	const alerts = health.filter((s) => s.stale !== !!monitored?.outages.includes(s.name))
	return { rows, health, alerts, revisions, token: fingerprint([revisions, outages]), lastSeen: seen?.at ?? null, lastCheck: monitored?.at ?? null,
		capacity: { paused, limit, used, backlog, available: paused || limitedUntil > now ? 0 : Math.max(0, limit - used), limitedUntil: limitedUntil > now ? limitedUntil : null } }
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

/** One row per ticket. Show the real changes and decisions, without copying private reports into the conversation. */
export function shiftSlice(shift: Shift, view: unknown = 'brief', key?: unknown) {
	const { rows, revisions: _revisions, ...header } = shift
	const counts = { total: rows.length, linearDone: rows.filter((r) => r.done).length, casesClosed: rows.filter((r) => r.closed).length,
		running: rows.filter((r) => r.running).length, needsYou: rows.filter((r) => r.decide).length,
		watch: rows.filter((r) => r.group === 'watch').length, changed: rows.filter((r) => r.changed).length,
		waiting: rows.filter((r) => r.group === 'waiting').length }
	if (key) {
		const item = rows.find((r) => r.key === String(key).toUpperCase()) ?? fail(404, 'No such ticket in this shift')
		return { ...header, counts, item }
	}
	if (view === 'handover') return { ...header, counts, draft: handover(rows) }
	if (view === 'all') return { ...header, counts, rows }
	if (view !== 'brief' && view !== 'changes' && view !== 'monitor') fail(400, 'Unknown Ninja view')
	const selected = rows.filter((r) => view === 'changes' ? r.changed : view === 'monitor' ? r.sinceCheck.length :
		r.changed || r.decide || r.group === 'watch' || r.active || r.running || r.facts.held)
	return { ...header, counts, rows: selected.map((r) => ({
		key: r.key, title: r.title, group: r.group, owner: r.owner, linear: r.linear, priority: r.priority, worker: r.worker, running: r.running,
		impact: r.facts.impact, coverage: r.facts.coverage, finding: r.facts.finding, workingOn: r.facts.workingOn, held: r.facts.held,
		incident: r.incident, deadlineStatus: r.deadlineStatus, closed: r.closed, done: r.done, decide: r.decide, stale: r.stale,
		changeSummary: view === 'monitor' ? r.sinceCheck : r.sinceRead,
		sla: r.sla, cutoff: r.cutoff, dueDate: r.dueDate, calendar: r.calendar,
		changed: r.changed, actor: r.actor, next: r.next, deadline: r.deadline, checkAt: r.checkAt, verifiedAt: r.verifiedAt,
		stalled: r.stalled, due: r.due, discrepancy: r.discrepancy, ownerMismatch: r.ownerMismatch,
		source: r.source, factory: r.factory, thread: r.thread, prs: r.changes.map((p) => p.url)
	})) }
}

function handover(rows: Shift['rows']) {
	const cell = (value: string | null | undefined) => value?.replace(/[\r\n|]/g, ' ').trim() || 'To fill'
	const open = rows.filter((r) => !r.done && !r.facts.handoff)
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
		.map((p) => [r.key, p.url, p.draft ? 'draft' : p.state, p.approvals.length + ' approvals', r.facts.prevention || r.next].map(cell).join(' · '))))
	for (const [heading, field] of [['Approved, not yet run', 'approvedPending'], ['Handed to a team, not yet picked up', 'handoff'],
		['Watch', 'impact'], ['Incidents this shift', 'incident'], ['Docs written or gaps flagged', 'docs']] as const) {
		section(heading, rows.filter((r) => r.facts[field]).map((r) => r.key + ' · ' + cell(r.facts[field])))
	}
	section('Shift feedback', [])
	return lines.join('\n')
}
