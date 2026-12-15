// Listens to T3 Code's MCP events (SEP-3415) for `thread.run_settled`, so the service hears the moment a thread's
// turn ends instead of finding out on its next sweep. The sweep stays as the safety net: when the stream is down,
// nothing is lost but speed.
//
// T3 Code serves events only to an MCP client signed in with OAuth. The service signs itself in with no browser:
// it registers a client, mints a one-time read-only code with `t3 auth pairing create` (which only the host can
// do), approves its own request with it, and exchanges the code for a token. T3 Code gives no refresh token and
// the session lasts 30 days, so the service signs in again before it runs out, or when T3 Code says the token is
// no longer good. Observed on 0.1.12-nightly.20261123: the endpoints below, and events only on the stateless
// protocol revision (2026-07-28), with `Mcp-Name` required.
import type { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { readJsonSetting, writeJsonSetting } from './db.ts'
import { pairingCode, t3Origin } from './t3.ts'

const SCOPE = 't3-events'
const WRITER_SCOPE = 't3-workflow-writer'
const VERSION = '2026-07-28'
const EVENT = 'thread.run_settled'
const LABEL = 'Factory service'
const WRITER_LABEL = 'Factory workflow writer'
/** Sign in again when the session has less than this left. */
const RENEW_MS = 3 * 24 * 60 * 60 * 1000
const HEARTBEAT_MS = 30_000
/** Waits between tries after a failure, doubling up to the cap. */
const RETRY_MS = { first: 1_000, max: 60_000 }
/** A T3 Code that serves no events is asked again this often, since an update can add them. */
const UNSUPPORTED_RETRY_MS = 10 * 60 * 1000

type Stored = {
	origin: string
	clientId: string
	redirectUri: string
	token: string | null
	expiresAt: number | null
	cursor: string | null
}

/** What the stream tells the service: a turn ended in this thread, a child of `parentThreadId` when it has one. */
export type Settled = { threadId: string | null; parentThreadId: string | null; outcome: string; occurredAt: string }

export type T3EventsState = 'off' | 'starting' | 'live' | 'retrying' | 'unsupported'
type T3EventsStatus = { state: T3EventsState; since: number; error: string | null; signedInUntil: number | null; lastEventAt: number | null }
/** `data` is the tool's result: its structured content, or the JSON in its first text block. */
export type T3McpCallResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; unsupported?: boolean }

/** The reason in a tool's error result: its first text block, or that block's JSON `message`. */
function toolErrorMessage(content: unknown): string | null {
	if (!Array.isArray(content)) return null
	const block = content.find((c) => c && typeof c === 'object' && (c as { type?: unknown }).type === 'text') as { text?: unknown } | undefined
	const text = typeof block?.text === 'string' ? block.text.trim() : ''
	if (!text) return null
	try {
		const parsed = JSON.parse(text) as { message?: unknown }
		if (typeof parsed?.message === 'string' && parsed.message) return parsed.message
	} catch {
		// Plain-text reason.
	}
	return text.slice(0, 300)
}

/** A tool's result as data: its structured content, else the JSON of its first text block that holds JSON. */
function toolPayload(result: unknown): Record<string, unknown> {
	if (!result || typeof result !== 'object') return {}
	const r = result as { structuredContent?: unknown; content?: unknown }
	if (r.structuredContent && typeof r.structuredContent === 'object') return r.structuredContent as Record<string, unknown>
	for (const item of Array.isArray(r.content) ? r.content : []) {
		if (item?.type !== 'text' || typeof item.text !== 'string') continue
		try {
			const parsed = JSON.parse(item.text)
			if (parsed && typeof parsed === 'object') return parsed
		} catch {
			// Not JSON; try the next block.
		}
	}
	return result as Record<string, unknown>
}

class Unauthorized extends Error {
	constructor(
		message: string,
		public readonly failedToken: string | null = null
	) {
		super(message)
	}
}
class Unsupported extends Error {}

export type T3EventsOptions = {
	db: Database
	/** The service's own address, named as the sign-in's redirect; T3 Code never calls it. */
	redirectUri: string
	onSettled: (event: Settled) => void
	/** Events may have been missed: T3 Code restarted, or the stream was down longer than its buffer holds. */
	onGap: () => void
	fetcher?: typeof fetch
	now?: () => number
}

export function createT3Events(options: T3EventsOptions) {
	const fetcher = options.fetcher ?? globalThis.fetch
	const now = options.now ?? Date.now
	const { db } = options
	let status: T3EventsStatus = { state: 'off', since: now(), error: null, signedInUntil: null, lastEventAt: null }
	let stopped = true
	let abort: AbortController | null = null
	let wake: (() => void) | null = null
	let loopGen = 0
	let mcpCallId = 100

	const setState = (state: T3EventsState, error: string | null = null) => {
		if (status.state !== state || status.error !== error) status = { ...status, state, since: now(), error }
	}

	/** Shared OAuth sign-in and JSON-RPC caller for both the read-only stream session and the lazy workflow writer. */
	function createSession(cfg: {
		scope: string
		label: string
		pairingScopes: readonly string[]
		access: 'read-only' | 'full-access'
		onSave?: (stored: Stored) => void
	}) {
		let inflight: Promise<Stored> | null = null
		const load = () => readJsonSetting<Stored>(db, cfg.scope, true)
		const save = (stored: Stored) => {
			writeJsonSetting(db, cfg.scope, stored)
			cfg.onSave?.(stored)
		}
		/** Compare-and-clear so a stale 401 never wipes a newer token minted by another caller. */
		const clearTokenIf = (failedToken: string | null) => {
			const stored = load()
			if (!stored || !stored.token) return
			if (failedToken && stored.token !== failedToken) return
			save({ ...stored, token: null, expiresAt: null })
		}
		async function signIn(origin: string, before: Stored | null): Promise<Stored> {
			const json = async (res: Response, what: string) => {
				const text = await res.text()
				if (res.status === 404) throw new Unsupported(`T3 Code at ${origin} has no ${what}`)
				if (!res.ok) throw new Error(`${what} answered ${res.status}: ${text.slice(0, 200)}`)
				return JSON.parse(text) as Record<string, unknown>
			}
			const post = (path: string, body: unknown, form = false) =>
				fetcher(`${origin}${path}`, {
					method: 'POST',
					headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
					body: form ? new URLSearchParams(body as Record<string, string>) : JSON.stringify(body),
					signal: AbortSignal.timeout(15_000)
				})

			// A client the same T3 Code registered before is used again, so sign-ins do not pile up clients.
			let clientId = before?.redirectUri === options.redirectUri ? before.clientId : null
			const registerClient = async () => {
				const client = await json(
					await post('/oauth/mcp/register', { client_name: cfg.label, redirect_uris: [options.redirectUri], token_endpoint_auth_method: 'none' }),
					'MCP sign-in'
				)
				if (typeof client.client_id !== 'string' || !client.client_id) throw new Error('MCP sign-in returned no client_id')
				return client.client_id
			}
			if (!clientId) clientId = await registerClient()
			const runExchange = async (cid: string) => {
				const verifier = randomBytes(32).toString('base64url')
				const authorization = {
					response_type: 'code',
					client_id: cid,
					redirect_uri: options.redirectUri,
					code_challenge: createHash('sha256').update(verifier).digest('base64url'),
					code_challenge_method: 'S256',
					state: randomBytes(16).toString('base64url'),
					resource: `${origin}/mcp`
				}
				const code = await pairingCode(cfg.label, cfg.pairingScopes)
				const decided = await json(await post('/oauth/mcp/decision', { authorization, decision: { _tag: 'pairing-code', access: cfg.access, code } }), 'MCP approval')
				const redirect = new URL(String(decided.redirectTo))
				const granted = redirect.searchParams.get('code')
				if (!granted || redirect.searchParams.get('state') !== authorization.state) {
					throw new Error(`T3 Code did not approve the sign-in: ${redirect.searchParams.get('error') ?? 'no code came back'}`)
				}
				return json(
					await post(
						'/oauth/mcp/token',
						{ grant_type: 'authorization_code', code: granted, redirect_uri: options.redirectUri, client_id: cid, code_verifier: verifier, resource: authorization.resource },
						true
					),
					'MCP token'
				)
			}
			let token: Record<string, unknown>
			try {
				token = await runExchange(clientId)
			} catch (err) {
				// If a reused clientId was rejected (e.g. T3 Code cleared OAuth registrations on restart), register once and retry.
				if (before?.clientId === clientId && /answered 400\b/.test((err as Error).message)) {
					clientId = await registerClient()
					token = await runExchange(clientId)
				} else {
					throw err
				}
			}
			const accessToken = typeof token.access_token === 'string' && token.access_token ? token.access_token : null
			if (!accessToken) throw new Error('MCP token returned no access_token')
			const rawExpires = Number(token.expires_in)
			const expiresInSec = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 30 * 24 * 60 * 60
			const stored: Stored = {
				origin,
				clientId,
				redirectUri: options.redirectUri,
				token: accessToken,
				expiresAt: now() + expiresInSec * 1000,
				// A cursor from another T3 Code means nothing to this one.
				cursor: before?.origin === origin ? before.cursor : null
			}
			save(stored)
			// The session it replaces is ended, so T3 Code's list of sessions shows one for the service.
			if (before?.token) void post('/oauth/mcp/revoke', { token: before.token }, true).catch(() => {})
			return stored
		}
		/** A signed-in session with time left, coalescing concurrent sign-ins via one single-flight lock. */
		async function getSession(): Promise<Stored> {
			const origin = t3Origin()
			if (!origin) throw new Unsupported('T3 Code is not running on this machine')
			const stored = load()
			if (stored?.origin === origin && stored.token && stored.expiresAt && stored.expiresAt - now() > RENEW_MS) return stored
			if (inflight) return inflight
			const run = signIn(origin, stored?.origin === origin ? stored : null).finally(() => {
				if (inflight === run) inflight = null
			})
			inflight = run
			return run
		}
		async function callTool(name: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T3McpCallResult> {
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const stored = await getSession()
					return await invokeMcpTool(stored, name, args, timeoutMs)
				} catch (error) {
					if (error instanceof Unauthorized && attempt === 0) {
						clearTokenIf(error.failedToken)
						continue
					}
					if (error instanceof Unsupported) return { ok: false, error: error.message, unsupported: true }
					return { ok: false, error: (error as Error).message }
				}
			}
			return { ok: false, error: `T3 MCP ${name} unauthorized after re-sign-in` }
		}
		return { load, save, clearTokenIf, session: getSession, callTool }
	}

	const reader = createSession({
		scope: SCOPE,
		label: LABEL,
		pairingScopes: ['orchestration:read'],
		access: 'read-only',
		onSave: (stored) => {
			status = { ...status, signedInUntil: stored.token ? stored.expiresAt : null }
		}
	})
	const writer = createSession({
		scope: WRITER_SCOPE,
		label: WRITER_LABEL,
		pairingScopes: ['orchestration:read', 'orchestration:operate'],
		access: 'full-access'
	})
	const { load, save, clearTokenIf, session } = reader

	/** One MCP request on the stateless protocol revision, which T3 Code requires for events. */
	const mcpPost = (stored: Stored, method: string, name: string, params: Record<string, unknown>, capabilities: Record<string, unknown>, signal: AbortSignal) =>
		fetcher(`${stored.origin}/mcp`, {
			method: 'POST',
			signal,
			headers: {
				authorization: `Bearer ${stored.token}`,
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'mcp-protocol-version': VERSION,
				'mcp-method': method,
				'mcp-name': name
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: ++mcpCallId,
				method,
				params: {
					name,
					...params,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': VERSION,
						'io.modelcontextprotocol/clientCapabilities': capabilities,
						'io.modelcontextprotocol/clientInfo': { name: 'factory', version: '1' }
					}
				}
			})
		})

	/** Holds one stream open until it ends, fails, or goes silent for three heartbeats. */
	async function listen(stored: Stored, onLive: () => void) {
		abort = new AbortController()
		const controller = abort
		// Subagent threads too: a stage's child is one, and its turn ending is what wakes the issue's thread.
		const res = await mcpPost(
			stored,
			'events/stream',
			EVENT,
			{ arguments: { includeSubagentChildren: true }, cursor: stored.cursor, heartbeatMs: HEARTBEAT_MS },
			{ extensions: { 'io.modelcontextprotocol/events': {} } },
			controller.signal
		)
		if (res.status === 401 || res.status === 403) throw new Unauthorized(`T3 Code answered ${res.status} to the token`, stored.token)
		if (!(res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')) {
			const body = (await res.json().catch(() => ({}))) as { error?: { code?: number; message?: string } }
			const code = body.error?.code
			const message = body.error?.message ?? `answered ${res.status}`
			// No such method or event type, or not this protocol revision: this T3 Code serves no events.
			if (code === -32601 || code === -32023 || code === -32022 || res.status === 404) throw new Unsupported(`T3 Code serves no ${EVENT} events: ${message}`)
			if (code === -32024) throw new Unauthorized(message, stored.token)
			throw new Error(`events/stream: ${message}`)
		}
		if (!res.body) throw new Error('events/stream: empty response body')

		let heartbeat = HEARTBEAT_MS
		let watchdog: Timer | undefined
		const alive = () => {
			clearTimeout(watchdog)
			watchdog = setTimeout(() => controller.abort(), heartbeat * 3)
		}
		let lastSavedCursor = stored.cursor
		const keep = (cursor: unknown) => {
			if (typeof cursor !== 'string' && cursor !== null) return
			if (cursor === lastSavedCursor) return
			lastSavedCursor = cursor
			// Merge cursor onto the latest persisted row so a concurrent callTool() token renewal is never clobbered.
			const latest = load()
			if (latest && latest.origin === stored.origin) {
				save({ ...latest, cursor })
			} else {
				stored.cursor = cursor
				save(stored)
			}
		}
		alive()
		const stream = res.body.getReader()
		const decoder = new TextDecoder()
		let buffer = ''
		try {
			for (;;) {
				const { value, done } = await stream.read()
				if (done) return
				buffer += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n')
				for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
					const frame = buffer.slice(0, end)
					buffer = buffer.slice(end + 2)
					const data = frame
						.split('\n')
						.filter((line) => line.startsWith('data:'))
						.map((line) => line.slice(5).trimStart())
						.join('\n')
					if (!data) continue
					alive()
					const message = JSON.parse(data) as { method?: string; result?: unknown; params?: Record<string, unknown> }
					const params = message.params ?? {}
					switch (message.method) {
						case 'notifications/events/active':
							if (typeof params.heartbeatMs === 'number' && params.heartbeatMs > 0) heartbeat = params.heartbeatMs
							alive()
							keep(params.cursor)
							setState('live')
							onLive()
							if (params.truncated) options.onGap()
							break
						case 'notifications/events/event': {
							keep(params.cursor)
							status = { ...status, lastEventAt: now() }
							const event = (params.data ?? {}) as Record<string, unknown>
							const text = (key: string) => (typeof event[key] === 'string' ? (event[key] as string) : null)
							options.onSettled({ threadId: text('threadId'), parentThreadId: text('parentThreadId'), outcome: text('outcome') ?? '', occurredAt: text('occurredAt') ?? '' })
							break
						}
						case 'notifications/events/heartbeat':
							keep(params.cursor)
							break
						case 'notifications/events/terminated': {
							const error = params.error as { code?: number; message?: string } | undefined
							if (error?.code === -32024) throw new Unauthorized(error.message ?? 'Forbidden', stored.token)
							throw new Error(`T3 Code ended the stream: ${error?.message ?? 'no reason given'}`)
						}
						default:
							// notifications/events/error is a single failure T3 Code retries itself; the final result
							// frame comes right before the stream ends.
							break
					}
				}
			}
		} finally {
			clearTimeout(watchdog)
			void stream.cancel().catch(() => {})
		}
	}

	/** Waits `ms`, or less when stop() is called. */
	const pause = (ms: number) =>
		new Promise<void>((done) => {
			const timer = setTimeout(done, ms)
			wake = () => {
				clearTimeout(timer)
				done()
			}
		})

	async function loop(gen: number) {
		let retry = RETRY_MS.first
		while (!stopped && gen === loopGen) {
			try {
				if (status.state !== 'live') setState(status.state === 'off' ? 'starting' : status.state, status.error)
				const sess = await session()
				if (stopped || gen !== loopGen) break
				await listen(sess, () => {
					retry = RETRY_MS.first
				})
				// The stream ended cleanly, as when T3 Code restarts: connect again after a moment.
				retry = RETRY_MS.first
				if (stopped || gen !== loopGen) break
				setState('retrying', 'the stream ended')
				await pause(RETRY_MS.first)
			} catch (error) {
				if (stopped || gen !== loopGen) break
				const message = (error as Error).message
				if (error instanceof Unauthorized) {
					// Clear only when the stored token is still the one that failed, so a concurrent callTool sign-in is preserved.
					clearTokenIf(error.failedToken)
					setState('retrying', message)
					await pause(Math.min(retry, RETRY_MS.max))
					retry = Math.min(retry * 2, RETRY_MS.max)
					continue
				}
				if (error instanceof Unsupported) {
					setState('unsupported', message)
					await pause(UNSUPPORTED_RETRY_MS)
					continue
				}
				setState('retrying', (error as Error).name === 'AbortError' ? 'the stream went silent' : message)
				// Jitter, so a T3 Code restart does not bring every client back at the same moment.
				await pause(retry + Math.floor(Math.random() * retry * 0.5))
				retry = Math.min(retry * 2, RETRY_MS.max)
			}
		}
	}

	async function invokeMcpTool(stored: Stored, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<T3McpCallResult> {
		const res = await mcpPost(stored, 'tools/call', name, { arguments: args }, {}, AbortSignal.timeout(timeoutMs))
		if (res.status === 401 || res.status === 403) throw new Unauthorized(`T3 Code answered ${res.status}`, stored.token)
		if (res.status === 404) return { ok: false, error: `T3 Code at ${stored.origin} does not expose /mcp`, unsupported: true }
		const json = (await res.json().catch(() => null)) as { result?: unknown; error?: { code?: number; message?: string } } | null
		if (!res.ok || !json) return { ok: false, error: `T3 MCP ${name} answered ${res.status}` }
		if (json.error) {
			if (json.error.code === -32024) throw new Unauthorized(json.error.message ?? 'Forbidden', stored.token)
			const unsupported = json.error.code === -32601 || json.error.code === -32022
			return { ok: false, error: json.error.message ?? `T3 MCP ${name} failed`, ...(unsupported && { unsupported: true }) }
		}
		// A tool that refuses its arguments still answers 200, with the reason as text and `isError` set.
		const result = json.result as { isError?: unknown; content?: unknown } | undefined
		if (result?.isError === true) return { ok: false, error: toolErrorMessage(result.content) ?? `T3 MCP ${name} failed` }
		return { ok: true, data: toolPayload(json.result) }
	}

	return {
		start() {
			if (!stopped) return
			stopped = false
			const gen = ++loopGen
			void loop(gen)
		},
		stop() {
			stopped = true
			loopGen++
			abort?.abort()
			wake?.()
			setState('off')
		},
		status: () => status,
		callTool: reader.callTool,
		callWriteTool: writer.callTool
	}
}

export type T3Events = ReturnType<typeof createT3Events>
