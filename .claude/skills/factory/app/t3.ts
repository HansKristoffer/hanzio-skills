// Runs T3 Code's own `t3` command. The running server's binary is preferred over a `t3` on PATH,
// which can be an older launcher. FACTORY_T3 points at another binary, which is what the tests use.
//
// Observed on 0.1.9-nightly: `t3 thread show --json` prints { thread, messages }; `thread.status` is
// `running` while a turn works and `completed` or `interrupted` once it ended, and
// `thread.pendingRequestCount` counts questions waiting for a person. 0.1.10-nightly adds
// `pendingBackgroundTasks` (a list), `blockedOnThreadWait` and `snoozed`, and each message is
// { role, runId, text }. Later builds add `idle` (never ran), `cancelled` (stopped by hand) and
// `rolled_back`, so an unknown status counts as ended: a stopped thread must not read as working.
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Target } from './settings.ts'

/** Statuses of a turn still in progress. `waiting` is a turn held open by its background tasks. */
const ACTIVE = new Set(['preparing', 'queued', 'starting', 'running', 'waiting'])

export const isActiveStatus = (status: string) => ACTIVE.has(status)

export const t3Home = () => process.env.T3CODE_HOME || join(homedir(), '.t3')

export const t3WorkflowsDir = () => process.env.T3CODE_WORKFLOWS || join(t3Home(), 'workflows')

export function t3Binary() {
	if (process.env.FACTORY_T3) return process.env.FACTORY_T3
	const home = t3Home()
	try {
		const state = JSON.parse(readFileSync(join(home, 'runtime', 'service-state.json'), 'utf8'))
		const binary = join(home, 'runtime', 'versions', String(state.activeVersion), 't3')
		if (state.activeVersion && existsSync(binary)) return binary
	} catch {
		// No service state: fall back to PATH.
	}
	return 't3'
}

const T3_CMD_TIMEOUT_MS = 30_000

async function run(args: string[], stdin?: string, timeoutMs = T3_CMD_TIMEOUT_MS) {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn([t3Binary(), ...args], {
			stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
			env: { ...process.env },
			stdout: 'pipe',
			stderr: 'pipe'
		})
	} catch (error) {
		return { ok: false, out: '', err: `T3 Code's t3 command could not run: ${(error as Error).message}` }
	}
	let timedOut = false
	const timer = setTimeout(() => {
		timedOut = true
		try {
			proc.kill('SIGTERM')
		} catch {}
	}, timeoutMs)
	try {
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited
		])
		if (timedOut) return { ok: false, out: out.trim(), err: `t3 ${args[0] ?? ''} timed out after ${timeoutMs}ms` }
		return { ok: code === 0, out: out.trim(), err: err.trim() }
	} finally {
		clearTimeout(timer)
	}
}

/** Gives the thread a message as its next turn. A busy thread is not interrupted. */
export async function threadSend(threadId: string, message: string) {
	const result = await run(['thread', 'send', threadId, '-'], message)
	if (!result.ok) throw new Error(result.err || result.out || `t3 thread send ${threadId} failed`)
}

export type ThreadMessage = { role: string; text: string }

export type ThreadState = {
	status: string
	link?: string
	pendingRequests: number
	/** Background tasks the thread waits on, such as a build it started. */
	backgroundTasks: number
	/** The thread waits on another thread, such as a child it delegated to. */
	waitsOnThread: boolean
	/** Someone snoozed it in T3 Code. */
	snoozed: boolean
	/** The latest messages, oldest first, when `threadShow` was asked for them. */
	messages: ThreadMessage[]
}

export async function threadShow(threadId: string, messages = 0): Promise<ThreadState | null> {
	const result = await run(['thread', 'show', threadId, '--json', '--messages', String(messages)])
	if (!result.ok) return null
	try {
		const parsed = JSON.parse(result.out)
		const thread = parsed.thread
		const background = thread.pendingBackgroundTasks
		return {
			status: String(thread.status),
			link: thread.link,
			pendingRequests: Number(thread.pendingRequestCount ?? 0),
			backgroundTasks: Array.isArray(background) ? background.length : Number(background ?? 0) || 0,
			waitsOnThread: thread.blockedOnThreadWait === true,
			snoozed: thread.snoozed === true,
			messages: (Array.isArray(parsed.messages) ? parsed.messages : []).map((m: Record<string, unknown>) => ({
				role: String(m.role ?? ''),
				text: String(m.text ?? '')
			}))
		}
	} catch {
		return null
	}
}

/** A project's thread ids, empty when T3 Code gives no list. On 0.1.18-nightly the list has no paging but leaves
 * out archived threads and subagents, so an id missing here can still exist. */
export async function threadIds(project: string) {
	const { out } = await run(['thread', 'list', '--project', project, '--json'])
	try {
		return new Set((JSON.parse(out) as { threadId: string }[]).map((thread) => thread.threadId))
	} catch {
		return new Set<string>()
	}
}

export const isWorking = (state: ThreadState) => isActiveStatus(state.status)

/** The turn ended, but the thread still waits on something that will wake it. */
export const isWaiting = (state: ThreadState) =>
	state.pendingRequests > 0 || state.backgroundTasks > 0 || state.waitsOnThread || state.snoozed

/**
 * Where the running T3 Code server listens, such as `http://127.0.0.1:3773`, or null when none runs here.
 * FACTORY_T3_URL points at another, which is what the tests use. Observed on 0.1.12-nightly:
 * `userdata/server-runtime.json` holds the server's `origin`, a loopback address even when it also listens on
 * other interfaces.
 */
export function t3Origin(): string | null {
	if (process.env.FACTORY_T3_URL) return process.env.FACTORY_T3_URL.replace(/\/+$/, '')
	try {
		const runtime = JSON.parse(readFileSync(join(t3Home(), 'userdata', 'server-runtime.json'), 'utf8'))
		return typeof runtime.origin === 'string' ? runtime.origin.replace(/\/+$/, '') : null
	} catch {
		return null
	}
}

/**
 * A one-time code that approves one MCP sign-in, from `t3 auth pairing create`. Only the host can mint
 * one, so a service on the host can sign itself in with no browser.
 */
export async function pairingCode(label: string, scopes: readonly string[] = ['orchestration:read']) {
	const scopeArgs = scopes.flatMap((scope) => ['--scope', scope])
	const result = await run(['auth', 'pairing', 'create', ...scopeArgs, '--ttl', '5m', '--label', label, '--json'])
	if (!result.ok) throw new Error(result.err || result.out || 't3 auth pairing create failed')
	const credential = (JSON.parse(result.out) as { credential?: unknown }).credential
	if (typeof credential !== 'string' || !credential) throw new Error('t3 auth pairing create printed no credential')
	return credential
}

export type T3Project = {
	id: string
	title: string
	root: string
	archived: boolean
	/** The project's own default model in T3 Code, as provider and model, when it has one. */
	defaultModel: { provider: string; model: string } | null
}

/**
 * The projects T3 Code has on this machine. The `t3` command has no `project list`, so this reads T3 Code's
 * own database, read-only. Observed on 0.1.10-nightly: `userdata/statev2.sqlite` (older versions:
 * `state.sqlite`) has `projection_projects` with `project_id`, `title`, `workspace_root`, `deleted_at`,
 * `archived_at` and `default_model_selection_json` ({ instanceId or provider, model }).
 */
export function projectList(): T3Project[] {
	const userdata = join(t3Home(), 'userdata')
	const file = ['statev2.sqlite', 'state.sqlite'].map((name) => join(userdata, name)).find((path) => existsSync(path))
	if (!file) throw new Error(`T3 Code keeps no projects here: no state database in ${userdata}`)
	let db: Database | undefined
	try {
		db = new Database(file, { readonly: true })
		const columns = new Set((db.query('pragma table_info(projection_projects)').all() as { name: string }[]).map((c) => c.name))
		if (!columns.has('project_id') || !columns.has('workspace_root')) throw new Error('it has no projection_projects table')
		const archived = columns.has('archived_at') ? 'archived_at' : 'null'
		const model = columns.has('default_model_selection_json') ? 'default_model_selection_json' : 'null'
		const rows = db
			.query(`select project_id, title, workspace_root, ${archived} as archived_at, ${model} as model from projection_projects where deleted_at is null order by lower(title)`)
			.all() as { project_id: string; title: string; workspace_root: string; archived_at: string | null; model: string | null }[]
		return rows.map((row) => ({
			id: row.project_id,
			title: row.title,
			root: row.workspace_root,
			archived: row.archived_at !== null,
			defaultModel: parseModel(row.model)
		}))
	} catch (error) {
		throw new Error(`cannot read T3 Code's projects from ${file}: ${(error as Error).message}`)
	} finally {
		db?.close()
	}
}

function parseModel(json: string | null) {
	if (!json) return null
	try {
		const parsed = JSON.parse(json) as Record<string, unknown>
		const provider = parsed.instanceId ?? parsed.providerInstanceId ?? parsed.provider
		return typeof provider === 'string' && typeof parsed.model === 'string' ? { provider, model: parsed.model } : null
	} catch {
		return null
	}
}

export type StartArgs = {
	/** A project id, or a path inside the project. */
	root: string
	title?: string
	message: string
	target: Target
	/** The ref a new worktree starts from; without it the thread works in the project's folder. */
	worktree?: string
	branch?: string
}

/** Starts a thread, in a new worktree when given one, and returns its id and link. */
export async function threadStart(args: StartArgs) {
	const flags: string[] = []
	if (args.title) flags.push('--title', args.title)
	if (args.worktree) flags.push('--worktree', args.worktree, ...(args.branch ? ['--branch', args.branch] : []))
	flags.push('--json')
	const { provider, model, options } = args.target
	if (provider && model) {
		flags.push('--provider', provider, '--model', model)
		for (const [id, value] of Object.entries(options ?? {})) flags.push('--option', `${id}=${value}`)
	}
	const result = await run(['thread', 'start', args.root, '-', ...flags], args.message)
	if (!result.ok) throw new Error(result.err || result.out || 't3 thread start failed')
	return parseStarted(result.out)
}

/** `t3 thread start --json` output is not documented; accept the shapes `thread show` uses, or a bare id. */
export function parseStarted(out: string): { threadId: string; link?: string } {
	try {
		const parsed = JSON.parse(out)
		const thread = parsed.thread ?? parsed
		const threadId = thread.threadId ?? thread.id
		if (typeof threadId === 'string' && threadId.trim().length > 0) return { threadId: threadId.trim(), link: thread.link }
	} catch {
		// Not JSON: a bare id.
	}
	const id = out.split(/\s+/).find((word) => /^[0-9a-f-]{8,}$/i.test(word))
	if (!id) throw new Error(`t3 thread start printed no thread id: ${out.slice(0, 200)}`)
	return { threadId: id }
}
