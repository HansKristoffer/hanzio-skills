import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { fail } from './http-error.ts'
import type { ItemComment } from './intake.ts'
import { setTurns, slackRoot } from './support.ts'

export type TicketWait = { kind: string; note: string | null; since: number; until: number | null; notified: number | null }

export function ticketWaits(db: Database, id: string) {
	return db.query(`select kind, note, since, until, notified from ticket_waits where issue_id = ?
		order by kind = 'limit' desc, notified is not null, until is null, until, since, kind`).all(id) as TicketWait[]
}

// The existing scheduler reads one wake_at. A delivered check stays visible until cleared or rescheduled.
function updateWaits(db: Database, id: string, change: () => void) {
	db.transaction(() => {
		change()
		const first = ticketWaits(db, id).find((w) => !w.notified || w.kind !== 'reply')
		const limit = first?.kind === 'limit'
		db.query(`update issues set waiting_on = ?, waiting_note = ?, waiting_since = ?, wake_at = ?, limit_note = ?
			where id = ? and state = 'open'`).run(limit ? null : first?.kind ?? null, limit ? null : first?.note ?? null,
			first?.since ?? null, first?.notified ? null : first?.until ?? null, limit ? first?.note ?? null : null, id)
	})()
}

export function setTicketWait(db: Database, id: string, kind: string, note: string | null, until: number | null) {
	updateWaits(db, id, () => {
		db.query(`insert into ticket_waits (issue_id, kind, note, since, until) values (?, ?, ?, ?, ?)
			on conflict (issue_id, kind) do update set note = excluded.note, until = excluded.until, notified = null`)
			.run(id, kind, note, Date.now(), until)
		if (kind === 'deploy') db.query("update issues set pr_end_known = 'merged' where id = ?").run(id)
	})
}

export function clearTicketWait(db: Database, id: string, kind?: string) {
	const pending = ticketWaits(db, id)
	if (!kind && pending.length > 1) fail(409, 'Choose the completed wait with --clear --on <kind>')
	const target = kind ?? pending[0]?.kind
	if (!target) return
	if (kind && !pending.some((w) => w.kind === kind)) fail(409, 'No such outstanding wait')
	updateWaits(db, id, () => db.query('delete from ticket_waits where issue_id = ? and kind = ?').run(id, target))
}

export function checkedTicket(db: Database, id: string, due: TicketWait[], now: number) {
	updateWaits(db, id, () => {
		// A send can race a replacement wait. Acknowledge only the obligations in that wake.
		for (const { kind, until, since } of due) {
			if (kind === 'limit') db.query("delete from ticket_waits where issue_id = ? and kind = 'limit' and until = ? and since = ?").run(id, until, since)
			else db.query("update ticket_waits set notified = ? where issue_id = ? and kind = ? and until = ? and since = ? and notified is null")
				.run(now, id, kind, until, since)
		}
	})
}

const fields = ['symptom', 'reason', 'finding', 'workingOn', 'next', 'actor', 'cutoff', 'impact', 'coverage', 'recovery',
	'prevention', 'followUp', 'decision', 'recommendation', 'risk', 'held', 'approvedPending', 'takenBy', 'handoff', 'docs', 'incident', 'incidentStatus', 'related', 'supportUrl'] as const
export type TicketFacts = Partial<Record<typeof fields[number], string>>
type Situation = { facts: TicketFacts; revision: number; changedAt: number | null }

export function situation(db: Database, id: string): Situation {
	const row = db.query('select facts, revision, changed_at from ticket_facts where issue_id = ?').get(id) as
		{ facts: string; revision: number; changed_at: number } | null
	return row ? { facts: JSON.parse(row.facts), revision: row.revision, changedAt: row.changed_at } : { facts: {}, revision: 0, changedAt: null }
}

// Null explicitly retires one fact. Omitted fields survive resumes.
export function saveSituation(db: Database, id: string, patch: Record<string, unknown>, changedAt: number) {
	return db.transaction(() => {
		const previous = situation(db, id)
		if (patch.revision !== previous.revision) fail(409, 'Read factory status again and patch the current ticket revision')
		const facts = { ...previous.facts }
		const changed = patch.turns !== undefined && setTurns(db, id, patch.turns)
		for (const [key, value] of Object.entries(patch)) {
			if (key === 'revision' || key === 'turns') continue
			const field = fields.find((f) => f === key) ?? fail(400, 'Unknown ticket field ' + key)
			if (value === null) delete facts[field]
			else {
				if (typeof value !== 'string' || !value.trim() || value.length > (field === 'symptom' ? 140 : 500)) fail(400, 'Invalid ' + field)
				if (field === 'incidentStatus' && !['active', 'recovered', 'transferred'].includes(value)) fail(400, 'Give active, recovered or transferred')
				if (field === 'supportUrl' && !slackRoot(value.trim())) fail(400, 'Give the original Slack message permalink')
				if (field === 'cutoff' && (!Number.isFinite(Date.parse(value)) || !/(Z|[+-]\d\d:\d\d)$/.test(value))) fail(400, 'Give the service cutoff with a time zone')
				facts[field] = value.trim()
			}
		}
		if (!facts.symptom || !facts.finding || !facts.actor || !facts.next) fail(400, 'Give symptom, finding, actor and next')
		const json = JSON.stringify(facts)
		if (!changed && json === JSON.stringify(previous.facts)) return previous
		const revision = previous.revision + 1
		// Track the same proposal through changes to the next actor or conversation status.
		// Changing the evidence, clearing the proposal or receiving a reply breaks continuity.
		if (facts.decision) db.query(`update decisions set ticket_revision = ? where issue_id = ? and ticket_revision = ?
			and proposal_digest = ? and evidence_digest = ? and superseded_by is null
			and asked_at >= coalesce((select source_seen from issues where id = ?), 0)`)
			.run(revision, id, previous.revision, proposalDigest(facts), evidenceDigest(facts), id)
		db.query(`insert into ticket_facts values (?, ?, ?, ?) on conflict (issue_id) do update set
			revision = excluded.revision, changed_at = excluded.changed_at, facts = excluded.facts`).run(id, revision, changedAt, json)
		db.query('update issues set title = ? where id = ?').run(facts.symptom, id)
		return { facts, revision, changedAt }
	})()
}

export type Receipt = { source: string; mirror: string | null; approval: string | null; digest: string; checkedAt: number; result: 'present' | 'missing' | 'changed' }
export function receipts(db: Database, id: string) {
	return db.query(`select source_id as source, mirror_id as mirror, approval_id as approval, digest, checked_at as checkedAt, result
		from ticket_receipts where issue_id = ? order by rowid desc`).all(id) as Receipt[]
}

export function messageDigest(body: string) {
	return createHash('sha256').update(body.replace(/\s+/g, ' ').trim()).digest('hex')
}

export function receipt(db: Database, id: string, data: Record<string, unknown>) {
	const { source, mirror, approval, digest, result } = data
	const valid = (v: unknown): v is string => typeof v === 'string' && /^[\w.:-]{1,160}$/.test(v)
	if (!valid(source) || (mirror != null && !valid(mirror)) || (approval != null && !valid(approval)) ||
		typeof result !== 'string' || !['present', 'missing', 'changed'].includes(result)) fail(400, 'Give the message ID and readback result')
	const prior = receipts(db, id).find((r) => r.source === source)
	if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || (prior && digest !== prior.digest)) fail(400, 'Use the digest of the original approved message')
	if (prior?.mirror && mirror && mirror !== prior.mirror) fail(409, 'Mirror ID changed. Record a discrepancy on the original receipt')
	if (prior?.approval && approval && prior.approval !== approval) fail(409, 'Keep the original approval reference')
	db.query('insert into ticket_receipts values (?, ?, ?, ?, ?, ?, ?)')
		.run(id, source, mirror ?? prior?.mirror ?? null, approval ?? prior?.approval ?? null, digest, Date.now(), result)
	return receipts(db, id)[0]!
}

const evidenceFields = ['finding', 'impact', 'coverage', 'recovery', 'held', 'incident', 'incidentStatus', 'cutoff'] as const
const proposalFields = ['decision', 'recommendation', 'risk'] as const

export function evidenceDigest(facts: TicketFacts) {
	const values = evidenceFields.map((k) => facts[k] ?? '')
	// A different destination needs a fresh proposal. Preserve the digest of cases without a link.
	if (facts.supportUrl) values.push(facts.supportUrl)
	if (values.every((v) => !v)) return ''
	return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24)
}

export function proposalDigest(facts: TicketFacts) {
	const values = proposalFields.map((k) => facts[k] ?? '')
	if (values.every((v) => !v)) return ''
	return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24)
}

const COPY_WINDOW_MS = 10 * 60_000

export function isNewReply(comment: ItemComment, history: Receipt[]) {
	if (comment.own || /\[bot\]$/i.test(comment.who)) return false
	const digest = messageDigest(comment.body)
	const commentAt = Date.parse(comment.at)
	return !history.some((r) => {
		if (comment.id && (comment.id === r.mirror || comment.id === r.source)) return true
		// Only fall back to digest matching when identity is missing and timing matches a plausible mirror copy.
		if (!comment.id || !r.mirror) {
			if (r.digest === digest && (!Number.isFinite(commentAt) || Math.abs(commentAt - r.checkedAt) <= COPY_WINDOW_MS)) return true
		}
		return false
	})
}
