import type { Database } from 'bun:sqlite'
import { readJsonSetting, writeJsonSetting } from './db.ts'
import { fail } from './http-error.ts'

// A reply permalink may point into the same conversation as the attached root message.
export function slackRoot(url?: string | null) {
	const m = url?.match(/^(https:\/\/[a-z0-9-]+\.slack\.com\/archives\/([CG][A-Z0-9]+)\/p)(\d{16})(?:\?thread_ts=(\d{10})\.(\d{6})(?:&cid=\2)?)?$/)
	return m ? m[1]! + (m[4] ? m[4] + m[5] : m[3]) : null
}

type ExternalThread = { url: string | null; isConnected: boolean; subType: string | null }
export type LinearReply = {
	id: string; url?: string; createdAt: string; editedAt?: string; body: string; parentId?: string; externalThread?: ExternalThread
	user?: { name: string; isMe: boolean; app: boolean }; botActor?: { id: string }; externalUser?: { name: string }
}
export type Conversation = {
	ticket: string
	slackUrl: string
	sync: 'connected' | 'disconnected' | 'manual'
	root?: string
	commentId?: string
	turnKey?: string
	commentUrl?: string
	contact?: string
	others?: string[]
	to?: string
	at?: number
	mine?: boolean
	turn?: 'review' | 'reply' | 'waiting' | 'done'
	queued?: boolean
}

type Notice = { ticket: string; from: string; commentUrl: string; root?: string }
export type ReplyCursor = {
	since: number; ids: string[]; pending: (Notice | string)[]; conversations?: Conversation[]
}
export const replyScope = (id: string) => 'ninja:comments:' + id
export const replyCursor = (db: Database, id: string) => readJsonSetting<ReplyCursor>(db, replyScope(id))
const priority = (c: Conversation) => c.turn === 'reply' ? 2 : c.turn === 'review' ? 1 : 0
export const needsReply = (c: Conversation) => priority(c) > 0

// Order new evidence or a different recipient after previous proposals, even within one millisecond.
export function markReplyChange(db: Database, id: string) {
	db.query('update issues set source_seen = max(?, updated_at + 1, coalesce(source_seen, 0) + 1) where id = ?').run(Date.now(), id)
}

// Retry from the current route. Legacy failed deliveries have just the report ID.
export function replyNotice(cursor: ReplyCursor) {
	const lines = new Map<string, string>()
	for (const n of cursor.pending) {
		if (typeof n === 'string') {
			lines.set(n, n)
			continue
		}
		const thread = n.root && cursor.conversations?.find((c) => c.ticket === n.ticket && c.root === n.root)
		const slack = thread ? ' · [Slack' + (thread.sync === 'connected' ? '' : ' (sync stopped)') + '](' + thread.slackUrl + ')' : ''
		lines.set(n.root || n.commentUrl, n.from + ' · [' + n.ticket + ' in Linear](' + n.commentUrl + ')' + slack)
	}
	return [...lines.values()].map((line) => '- ' + line).join('\n')
}

export function conversations(db: Database, id?: string, ticket?: string, links: (string | undefined)[] = [], paused = false) {
	const cursor = id ? replyCursor(db, id) : null
	// A batch parent can attach the same Slack message that a child actually mirrors.
	const byUrl = new Map<string, Conversation>()
	const rank = { connected: 2, disconnected: 1, manual: 0 }
	for (const c of cursor?.conversations ?? []) {
		const prior = byUrl.get(c.slackUrl)
		if (!prior || rank[c.sync] > rank[prior.sync] || (c.sync === prior.sync && (c.at ?? 0) > (prior.at ?? 0))) byUrl.set(c.slackUrl, c)
	}
	const rows = [...byUrl.values()]
	if (ticket) addLinks(rows, ticket, links)
	// Retain the exchange as context after reassignment without suggesting a reply.
	if (paused) return rows.map(({ turn, to, queued, ...rest }): Conversation => rest)
	for (const c of rows) {
		if (c.root && cursor?.pending.some((n) => typeof n !== 'string' && n.root === c.root && n.ticket === c.ticket)) c.queued = true
	}
	const only = rows.length === 1 && rows[0]
	if (id && only && only.mine && !only.turn && db.query("select 1 from ticket_waits where issue_id = ? and kind = 'reply'").get(id)) only.turn = 'waiting'
	return rows.sort((a, b) => priority(b) - priority(a) || (b.at ?? 0) - (a.at ?? 0) || a.slackUrl.localeCompare(b.slackUrl))
}

// One worker can finish a conversation without clearing a sibling or a reply that just came in.
export function setTurns(db: Database, id: string, patch: unknown) {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail(400, 'Key turns by the latest Linear comment ID')
	const cursor = replyCursor(db, id)
	let changed = false
	let redirected = false
	for (const [key, value] of Object.entries(patch)) {
		const c = cursor?.conversations?.find((c) => (c.turnKey ?? c.commentId) === key)
		if (!c) fail(409, 'Conversation changed. Check ticket.conversations again')
		const turn = typeof value === 'string' ? value : value?.turn
		const to = value?.to
		if (turn !== 'reply' && turn !== 'waiting' && turn !== 'done') fail(400, 'Give reply, waiting or done')
		if (to !== undefined && (turn === 'done' || ![c.contact, ...c.others ?? []].includes(to))) fail(400, 'Choose a participant in this conversation')
		if (turn !== c.turn || to !== c.to) {
			redirected ||= turn === 'reply' && (c.to ?? c.contact) !== (to ?? c.contact)
			c.turn = turn
			c.to = to
			changed = true
		}
	}
	if (redirected) markReplyChange(db, id)
	if (changed) writeJsonSetting(db, replyScope(id), cursor)
	return changed
}

export type Report = { ticket: string; comments: LinearReply[]; links: string[] }
const contact = (value?: string) => value && /^[\p{L}\p{M} .'\u2019-]{1,64}$/u.test(value) ? value.trim() : ''

// The external thread on the Linear parent establishes the route. An attachment alone or a URL
// pasted in a comment cannot establish a sync. Bodies are transient and never enter the cursor.
export function readReport(report: Report, previous: Conversation[], inspect: (c: LinearReply, notice: Notice, key: string) => 'mine' | 'fresh' | 'seen') {
	const { ticket, comments, links } = report
	const roots = new Map<string, Conversation>()
	for (const c of comments) {
		const thread = c.externalThread
		const slackUrl = slackRoot(thread?.url)
		if (!thread || !slackUrl || (thread.subType && thread.subType.toLowerCase() !== 'slack')) continue
		const root = c.parentId || c.id
		if (!/^[\w-]{1,100}$/.test(root)) continue
		if (!c.parentId || !roots.has(root)) roots.set(root, { ticket, root, slackUrl, sync: thread.isConnected ? 'connected' : 'disconnected' })
	}
	const time = (c: LinearReply) => Date.parse(c.editedAt || c.createdAt)
	for (const c of comments.sort((a, b) => time(a) - time(b))) {
		const at = time(c)
		if (roots.has(c.id) || (!c.externalUser && (c.botActor || c.user?.app)) || !/^[\w-]{1,100}$/.test(c.id) || !Number.isFinite(at)) continue
		const turnKey = c.editedAt ? c.id + '@' + at : undefined
		const thread = c.parentId && roots.get(c.parentId)
		const who = contact(c.externalUser?.name) || contact(c.user?.name)
		const anchor = c.url?.match(/#comment-([\w-]{8,100})$/)?.[1]
		const commentUrl = 'https://linear.app/kanpla/issue/' + ticket + '#comment-' + (anchor && c.id.startsWith(anchor) ? anchor : c.id)
		const result = inspect(c, { ticket, from: who || 'Unknown', commentUrl, root: thread ? thread.root : undefined }, turnKey ?? c.id)
		if (!thread) continue
		const mine = result === 'mine'
		if (!mine && who !== thread.contact) {
			const others = [thread.contact, ...thread.others ?? []].filter((n): n is string => !!n && n !== who)
			thread.others = others.length ? others.slice(0, 5) : undefined
			thread.contact = who || undefined
		}
		Object.assign(thread, { mine, commentId: c.id, commentUrl, at, turnKey, turn: result === 'fresh' ? 'review' : undefined })
	}
	const rows = [...roots.values()]
	for (const c of rows) {
		const prior = previous.find((p) => p.root === c.root && p.slackUrl === c.slackUrl && p.commentId === c.commentId && p.at === c.at && p.mine === c.mine)
		if (prior && (!prior.to || [c.contact, ...c.others ?? []].includes(prior.to))) {
			c.turn = prior.turn
			c.to = prior.to
		}
	}
	addLinks(rows, ticket, links)
	return rows
}

function addLinks(rows: Conversation[], ticket: string, links: (string | undefined)[]) {
	for (const url of links) {
		const slackUrl = slackRoot(url)
		if (slackUrl && !rows.some((r) => r.slackUrl === slackUrl)) rows.push({ ticket, slackUrl, sync: 'manual' })
	}
}
