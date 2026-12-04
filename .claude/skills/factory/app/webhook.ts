// The webhook the service posts to when something changes, above all when a person has to act. Each post is
// kept in an outbox table until the receiver answers 2xx, so a receiver that is down, or a restart of the
// service, loses nothing; a post is given up after MAX_ATTEMPTS.
import type { Database } from 'bun:sqlite'
import { createHmac, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readJsonSetting, writeJsonSetting } from './db.ts'

/** What the webhook can be told. `decision` and `stuck` are the ones a person has to act on. `follow` is news on a
 * thread he takes part in but does not own (a Cockpit follow), and has no issue. */
export const WEBHOOK_EVENTS = ['decision', 'question', 'stuck', 'started', 'pr', 'closed', 'follow', 'test'] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]
export const DEFAULT_EVENTS: WebhookEvent[] = ['decision', 'stuck']

/** `events` is `['*']` for every event, including any added later. `headers` are sent with every post, such as
 * the `Authorization` a receiver asks for. Their values are secrets, kept like `secret` and never shown. */
export type WebhookConfig = {
	url: string
	events: (WebhookEvent | '*')[]
	secret: string
	headers?: Record<string, string>
	createdAt: number
	/** False when registered by a non-loopback caller, so DNS resolution to loopback is also refused at delivery. */
	allowLoopback?: boolean
}

export type DeliveryRow = {
	id: string
	event: string
	issue_id: string | null
	payload: string
	attempts: number
	next_at: number
	state: 'pending' | 'sent' | 'failed'
	last_status: number | null
	last_error: string | null
	created_at: number
	sent_at: number | null
}

export const SIGNATURE_HEADER = 'x-factory-signature-256'
/** Waits between tries: the first try is at once, the last about four hours after the event. */
const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 3 * 60 * 60_000]
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1
const TIMEOUT_MS = 10_000
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const SCOPE = 'webhook'

/** Headers the service sets itself, so a header of the same name would break the post or its signature. */
const RESERVED_HEADERS = ['content-type', 'content-length', 'host']
const RESERVED_PREFIX = 'x-factory-'
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_HEADERS = 20
const MAX_HEADER_VALUE = 8000

export const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
export const newSecret = () => randomBytes(32).toString('hex')

export type ParseWebhookOptions = {
	now?: number
	/** Whether the caller is on loopback; remote callers cannot register loopback webhook targets. */
	loopback?: boolean
	/** Host[:port] values served by this factory instance; webhooks may never target the service itself. */
	selfHosts?: ReadonlySet<string>
}

/** Normalizes a URL hostname or IP literal (unwrapping IPv6 brackets, trailing dots, and IPv4-mapped IPv6 forms). */
function normalizeHost(hostname: string): string {
	const raw = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
	const dottedMapped = raw.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/)
	if (dottedMapped) return dottedMapped[1]!
	const hexMapped = raw.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
	if (hexMapped) {
		const hi = parseInt(hexMapped[1]!, 16)
		const lo = parseInt(hexMapped[2]!, 16)
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
	}
	return raw
}

function isLoopbackHost(hostname: string) {
	const h = normalizeHost(hostname)
	return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('127.')
}

function isBlockedMetadataOrZeroHost(hostname: string) {
	const h = normalizeHost(hostname)
	return (
		h === '0.0.0.0' ||
		h.startsWith('0.') ||
		h === '::' ||
		h === '0:0:0:0:0:0:0:0' ||
		h.startsWith('169.254.') ||
		h === 'fd00:ec2::254' ||
		/^fe[89ab][0-9a-f]:/.test(h)
	)
}

function normalizedHostPort(parsed: URL): string {
	const host = normalizeHost(parsed.hostname)
	const formatted = host.includes(':') ? `[${host}]` : host
	return parsed.port ? `${formatted}:${parsed.port}` : formatted
}

async function assertDeliveryTargetSafe(url: string, allowLoopback: boolean) {
	const parsed = new URL(url)
	if (isBlockedMetadataOrZeroHost(parsed.hostname)) throw new Error('webhook target resolves to a disallowed address')
	if (!allowLoopback && isLoopbackHost(parsed.hostname)) throw new Error('webhook target resolves to a loopback address')
	const host = normalizeHost(parsed.hostname)
	// Skip DNS lookup for literal IPs (already validated above).
	if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return
	let addrs: { address: string }[]
	try {
		addrs = await lookup(host, { all: true })
	} catch {
		return
	}
	for (const { address } of addrs) {
		if (isBlockedMetadataOrZeroHost(address)) throw new Error('webhook target resolves to a disallowed address')
		if (!allowLoopback && isLoopbackHost(address)) throw new Error('webhook target resolves to a loopback address')
	}
}

/** Checks what the MCP or the API gives as the webhook. Throws with every field that is wrong. */
export function parseWebhook(
	input: Record<string, unknown>,
	before: WebhookConfig | null,
	nowOrOpts: number | ParseWebhookOptions = Date.now()
): WebhookConfig {
	const opts: ParseWebhookOptions = typeof nowOrOpts === 'number' ? { now: nowOrOpts } : nowOrOpts
	const now = opts.now ?? Date.now()
	const problems: string[] = []
	const url = input.url ?? before?.url
	if (typeof url !== 'string' || !url) problems.push('url is required')
	else {
		let parsed: URL | null = null
		try {
			parsed = new URL(url)
		} catch {
			problems.push(`url: ${url} is not a URL`)
		}
		if (parsed && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') problems.push(`url: ${url} is not http or https`)
		if (parsed && isBlockedMetadataOrZeroHost(parsed.hostname)) {
			problems.push(`url: ${url} targets a disallowed address`)
		}
		if (parsed && (opts.selfHosts?.has(parsed.host.toLowerCase()) || opts.selfHosts?.has(normalizedHostPort(parsed)))) {
			problems.push(`url: ${url} cannot target the factory server itself`)
		}
		if (parsed && opts.loopback === false && isLoopbackHost(parsed.hostname)) {
			problems.push(`url: loopback webhook targets can only be configured from the factory's own machine`)
		}
		if (url.length > 2000) problems.push('url is longer than 2000 characters')
	}
	let events: WebhookConfig['events'] = before?.events ?? DEFAULT_EVENTS
	if (input.events !== undefined) {
		if (!Array.isArray(input.events) || !input.events.length) problems.push('events: give a list of at least one event')
		else {
			const unknown = input.events.filter((e) => e !== '*' && (e === 'test' || !WEBHOOK_EVENTS.includes(e as WebhookEvent)))
			if (unknown.length) problems.push(`events: ${unknown.map(String).join(', ')} is not one of ${WEBHOOK_EVENTS.filter((e) => e !== 'test').join(', ')} or *`)
			events = input.events.includes('*') ? ['*'] : [...new Set(input.events as WebhookEvent[])].filter((e) => e !== 'test')
		}
	}
	let headers = before?.headers ?? {}
	if (input.headers !== undefined) headers = parseHeaders(input.headers, problems)
	let secret = before?.secret
	if (input.secret !== undefined) {
		if (typeof input.secret !== 'string' || input.secret.length < 16) problems.push('secret: give at least 16 characters, or leave it out for a new one')
		else secret = input.secret
	} else if (!secret || input.rotateSecret === true) {
		secret = newSecret()
	}
	if (problems.length) throw new Error(problems.join('; '))
	const allowLoopback = opts.loopback === false ? false : before?.allowLoopback
	return {
		url: url as string,
		events,
		secret: secret!,
		headers,
		createdAt: before?.createdAt ?? now,
		...(allowLoopback === false ? { allowLoopback: false } : {})
	}
}

/** Checks the extra headers. `{}` clears them. Problems name the header, never its value. */
function parseHeaders(input: unknown, problems: string[]) {
	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		problems.push('headers: give an object of header names and values, such as { "Authorization": "Bearer <key>" }, or {} for none')
		return {}
	}
	const entries = Object.entries(input)
	if (entries.length > MAX_HEADERS) problems.push(`headers: give at most ${MAX_HEADERS}`)
	const seen = new Set<string>()
	const headers: Record<string, string> = {}
	for (const [name, value] of entries) {
		const lower = name.toLowerCase()
		if (!HEADER_NAME.test(name)) problems.push(`headers: ${JSON.stringify(name)} is not a header name`)
		else if (RESERVED_HEADERS.includes(lower) || lower.startsWith(RESERVED_PREFIX))
			problems.push(`headers: ${name} is set by the factory itself, as are Content-Type, Content-Length, Host and x-factory-*`)
		else if (seen.has(lower)) problems.push(`headers: ${name} is given twice`)
		if (typeof value !== 'string') problems.push(`headers: the value of ${name} must be a string`)
		else if (/[\r\n\0]/.test(value)) problems.push(`headers: the value of ${name} holds a line break or NUL`)
		else if (value.length > MAX_HEADER_VALUE) problems.push(`headers: the value of ${name} is longer than ${MAX_HEADER_VALUE} characters`)
		seen.add(lower)
		headers[name] = value as string
	}
	return headers
}

/** A header value as it may be shown: its scheme, such as `Bearer`, and nothing of the secret. */
export const maskHeader = (value: string) => {
	const scheme = /^([A-Za-z][\w-]*) +\S/.exec(value)
	return scheme ? `${scheme[1]} ***` : '***'
}

/** A receiver's answer may echo what it was sent. Header values and their credential tokens are cut out before it is kept. */
function redact(text: string, hook: WebhookConfig) {
	let out = text
	const secrets = new Set<string>()
	for (const value of Object.values(hook.headers ?? {})) {
		if (value.length >= 4) secrets.add(value)
		for (const part of value.split(/\s+/)) {
			if (part.length >= 6) secrets.add(part)
		}
	}
	// Replace longest matches first so a shorter token never leaves partial remnants of a longer value.
	for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
		out = out.replaceAll(secret, '***')
	}
	return out
}

const MAX_ERROR_BODY_BYTES = 4096

async function readBoundedText(res: Response, maxBytes = MAX_ERROR_BODY_BYTES) {
	if (!res.body) return ''
	const reader = res.body.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read()
			if (done) break
			if (!value?.byteLength) continue
			const take = Math.min(value.byteLength, maxBytes - total)
			chunks.push(take === value.byteLength ? value : value.subarray(0, take))
			total += take
		}
	} catch {
		// Return whatever was read before the stream errored.
	} finally {
		await reader.cancel().catch(() => {})
	}
	const buf = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		buf.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(buf)
}

export function createWebhook(db: Database, fetcher: typeof fetch = globalThis.fetch) {
	let flushing: Promise<void> | null = null

	const config = () => readJsonSetting<WebhookConfig>(db, SCOPE)

	function set(next: WebhookConfig | null) {
		writeJsonSetting(db, SCOPE, next)
		if (!next) {
			// Nothing is left to send them to.
			db.run(`update webhook_deliveries set state = 'failed', last_error = 'the webhook was removed' where state = 'pending'`)
		}
	}

	/** Queues a post when the webhook takes this event, and starts sending. */
	function enqueue(event: WebhookEvent, issueId: string | null, payload: Record<string, unknown>, now = Date.now()) {
		const hook = config()
		if (!hook || (event !== 'test' && !hook.events.includes('*') && !hook.events.includes(event))) return null
		const id = `wh_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
		const body = { id, event, at: now, ...payload }
		db.query(
			`insert into webhook_deliveries (id, event, issue_id, payload, next_at, created_at)
			values ($id, $event, $issue, $payload, $now, $now)`
		).run({ id, event, issue: issueId, payload: JSON.stringify(body), now })
		void flush().catch(() => {})
		return id
	}

	async function attempt(row: DeliveryRow, hook: WebhookConfig, now: number) {
		let status: number | null = null
		let error: string | null = null
		try {
			// Verify resolved IP at delivery time when using real fetch so DNS rebinding cannot hit metadata or loopback.
			if (fetcher === globalThis.fetch) {
				await assertDeliveryTargetSafe(hook.url, hook.allowLoopback !== false)
			}
			// The extra headers go first, so they can replace the user agent but none of the headers the post
			// and its signature need. Headers.set matches names without regard to case.
			const headers = new Headers({ 'user-agent': 'factory-webhook' })
			for (const [name, value] of Object.entries(hook.headers ?? {})) headers.set(name, value)
			headers.set('content-type', 'application/json')
			headers.set('x-factory-event', row.event)
			headers.set('x-factory-delivery', row.id)
			headers.set(SIGNATURE_HEADER, sign(hook.secret, row.payload))
			const res = await fetcher(hook.url, {
				method: 'POST',
				headers,
				body: row.payload,
				redirect: 'manual',
				signal: AbortSignal.timeout(TIMEOUT_MS)
			})
			status = res.status
			if (res.ok) await res.body?.cancel().catch(() => {})
			else error = `answered ${res.status}: ${redact(await readBoundedText(res), hook).slice(0, 300)}`
		} catch (e) {
			error = redact((e as Error).message, hook).slice(0, 300)
		}
		const attempts = row.attempts + 1
		if (!error) {
			db.query(`update webhook_deliveries set state = 'sent', attempts = $attempts, last_status = $status, last_error = null, sent_at = $now where id = $id`).run({
				attempts,
				status,
				now,
				id: row.id
			})
			return
		}
		const done = attempts >= MAX_ATTEMPTS
		db.query(
			`update webhook_deliveries set state = $state, attempts = $attempts, last_status = $status, last_error = $error, next_at = $next where id = $id and state = 'pending'`
		).run({
			state: done ? 'failed' : 'pending',
			attempts,
			status,
			error,
			next: done ? row.next_at : now + BACKOFF_MS[attempts - 1]!,
			id: row.id
		})
	}

	/** Sends every post that is due, oldest first, one at a time. A refused post waits for its next try
	 * without holding back the posts behind it. */
	async function sendDue(now: () => number) {
		db.query(`delete from webhook_deliveries where created_at < $before and state != 'pending'`).run({ before: now() - KEEP_MS })
		for (;;) {
			const hook = config()
			if (!hook) return
			const due = db
				.query(`select * from webhook_deliveries where state = 'pending' and next_at <= $now order by created_at, rowid limit 1`)
				.get({ now: now() }) as DeliveryRow | null
			if (!due) return
			await attempt(due, hook, now())
		}
	}

	/** One send at a time: a call while one runs waits for it. `.finally` runs after the assignment, so
	 * `flushing` is cleared even when there was nothing to send. */
	function flush(now = () => Date.now()): Promise<void> {
		if (flushing) return flushing
		flushing = sendDue(now).finally(() => {
			flushing = null
		})
		return flushing
	}

	/** Sends a post that was given up again, from its first try. */
	function retry(id: string) {
		const row = db.query('select state from webhook_deliveries where id = $id').get({ id }) as { state: string } | null
		if (!row) throw new Error(`no webhook post ${id}`)
		if (row.state !== 'failed') throw new Error(`webhook post ${id} is ${row.state}, not failed: only a post that was given up is sent again`)
		db.query(`update webhook_deliveries set state = 'pending', attempts = 0, next_at = $now where id = $id`).run({ now: Date.now(), id })
		void flush().catch(() => {})
		return true
	}

	/** One post as it was sent, for debugging a receiver. */
	function delivery(id: string) {
		const row = db.query('select * from webhook_deliveries where id = $id').get({ id }) as DeliveryRow | null
		if (!row) throw new Error(`no webhook post ${id}`)
		return { id: row.id, event: row.event, state: row.state, attempts: row.attempts, lastStatus: row.last_status, lastError: row.last_error, body: JSON.parse(row.payload) }
	}

	/** The webhook as the MCP shows it: never the secret, which is shown only when it is set or rotated, and
	 * the extra headers by name only, with their values masked. */
	function view(limit = 20, issue?: string) {
		const hook = config()
		const recent = db
			.query('select * from webhook_deliveries where $issue is null or issue_id = $issue order by created_at desc, rowid desc limit $limit')
			.all({ limit, issue: issue ?? null }) as DeliveryRow[]
		return {
			webhook: hook
				? {
						url: hook.url,
						events: hook.events,
						headers: Object.fromEntries(Object.entries(hook.headers ?? {}).map(([name, value]) => [name, maskHeader(value)])),
						signatureHeader: SIGNATURE_HEADER,
						createdAt: hook.createdAt
					}
				: null,
			available: WEBHOOK_EVENTS.filter((e) => e !== 'test'),
			pending: (db.query(`select count(*) as n from webhook_deliveries where state = 'pending'`).get() as { n: number }).n,
			recent: recent.map((r) => ({
				id: r.id,
				event: r.event,
				issue: r.issue_id,
				state: r.state,
				attempts: r.attempts,
				lastStatus: r.last_status,
				lastError: r.last_error,
				createdAt: r.created_at,
				sentAt: r.sent_at,
				...(r.state === 'pending' && { nextAt: r.next_at })
			}))
		}
	}

	return { config, set, enqueue, flush, retry, delivery, view }
}

export type Webhook = ReturnType<typeof createWebhook>
