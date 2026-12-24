// Shared test setup: a temp FACTORY_HOME, a free port, a scratch repository with a bare origin,
// and the fake `t3`. Tests never touch port 4440 or the machine's real T3 Code.
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type ServerOptions } from '../../../.claude/skills/factory/app/server.ts'

export const DEFAULT_THREAD_FLAGS = ['--provider', 'codex', '--model', 'gpt-6.3-astra', '--option', 'reasoningEffort=high']
export const FAKE_T3 = join(import.meta.dir, 'fake-t3.ts')
export const FAKE_GH = join(import.meta.dir, 'fake-gh.ts')
export const FAKE_BUNCARGO = join(import.meta.dir, 'fake-buncargo.ts')
for (const fake of [FAKE_T3, FAKE_GH, FAKE_BUNCARGO]) chmodSync(fake, 0o755)

// Units a test starts get a time limit from this folder's systemd-run, so a test run killed before its cleanup leaks
// nothing for good. It lives here and not in the app, so the machine's own service can never get the limit.
process.env.PATH = `${join(import.meta.dir, 'bin')}:${process.env.PATH}`

// While a test server runs, the CLIs a test spawns must agree with it on the version. Without the pin, an edit to the
// app during a test makes the CLI replace the server with a systemd unit that close() does not know about.
let pins = 0
let unpinned: string | undefined

function pinVersion() {
	if (pins++ > 0) return
	unpinned = process.env.FACTORY_VERSION
	process.env.FACTORY_VERSION = 'test'
}

function unpinVersion() {
	if (--pins > 0) return
	if (unpinned === undefined) delete process.env.FACTORY_VERSION
	else process.env.FACTORY_VERSION = unpinned
}

export function freePort() {
	const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
	const port = probe.port as number
	probe.stop(true)
	return port
}

export function tempDir(name = 'factory-test-') {
	return mkdtempSync(join(tmpdir(), name))
}

export function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(['git', ...args], {
		cwd,
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'test',
			GIT_AUTHOR_EMAIL: 'test@example.com',
			GIT_COMMITTER_NAME: 'test',
			GIT_COMMITTER_EMAIL: 'test@example.com',
			GIT_TERMINAL_PROMPT: '0'
		}
	})
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`)
	return result.stdout.toString().trim()
}

/**
 * A checkout of `acme/api` with a bare origin, a deleted file, a renamed file, and a local default
 * branch behind its remote, as the repository's AGENTS.md asks of every command a skill runs.
 */
export function scratchRepo(dir: string, name = 'acme/api') {
	const bare = join(dir, 'remote', `${name}.git`)
	mkdirSync(bare, { recursive: true })
	git(bare, 'init', '--bare', '-q', '-b', 'main')
	const work = join(dir, 'work', name.split('/')[1]!)
	mkdirSync(work, { recursive: true })
	git(work, 'init', '-q', '-b', 'main')
	writeFileSync(join(work, 'a.txt'), 'a\n')
	writeFileSync(join(work, 'gone.txt'), 'gone\n')
	writeFileSync(join(work, 'old-name.txt'), 'moved\n')
	git(work, 'add', '.')
	git(work, 'commit', '-q', '-m', 'first')
	git(work, 'rm', '-q', 'gone.txt')
	git(work, 'mv', 'old-name.txt', 'new-name.txt')
	git(work, 'commit', '-q', '-m', 'delete and rename')
	git(work, 'remote', 'add', 'origin', bare)
	git(work, 'push', '-q', '-u', 'origin', 'main')
	git(work, 'remote', 'set-head', 'origin', 'main')
	// Move origin ahead of the local main.
	const other = join(dir, 'other')
	git(dir, 'clone', '-q', bare, other)
	writeFileSync(join(other, 'b.txt'), 'b\n')
	git(other, 'add', '.')
	git(other, 'commit', '-q', '-m', 'ahead')
	git(other, 'push', '-q', 'origin', 'main')
	return { bare, work, other }
}

/** Commits a file to origin's default branch through the `other` clone. */
export function pushFile(other: string, path: string, content: string | null) {
	git(other, 'pull', '-q', '--rebase', 'origin', 'main')
	if (content === null) git(other, 'rm', '-q', path)
	else {
		writeFileSync(join(other, path), content)
		git(other, 'add', path)
	}
	git(other, 'commit', '-q', '-m', `change ${path}`)
	git(other, 'push', '-q', 'origin', 'main')
}

export type Harness = ReturnType<typeof setup>

export function setup(options: Partial<ServerOptions> = {}) {
	const dir = tempDir()
	const home = join(dir, 'home')
	const port = freePort()
	const log = join(dir, 't3.log')
	const reply = join(dir, 't3-reply.json')
	const ghLog = join(dir, 'gh.log')
	const ghPr = join(dir, 'gh-pr.json')
	const ghReply = join(dir, 'gh-reply.json')
	const t3Home = join(dir, 't3-home')
	writeFileSync(log, '')
	writeFileSync(ghLog, '')
	const prevSsh = process.env.GIT_SSH_COMMAND
	// Never contact external SSH hosts or prompt for host keys during tests.
	process.env.GIT_SSH_COMMAND = 'false'
	process.env.FACTORY_T3 = FAKE_T3
	// T3 Code's projects are read from its database: a scratch one, never this machine's.
	process.env.T3CODE_HOME = t3Home
	process.env.FAKE_T3_LOG = log
	process.env.FAKE_T3_REPLY = reply
	process.env.FACTORY_GH = FAKE_GH
	process.env.FAKE_GH_LOG = ghLog
	process.env.FAKE_GH_PR = ghPr
	process.env.FAKE_GH_REPLY = ghReply
	pinVersion()
	let closed = false
	let server = startServer({ home, port, timers: false, t3Events: false, onShutdown: () => {}, ...options })

	const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const res = await fetch(`http://127.0.0.1:${port}${path}`, {
			method,
			headers: { 'content-type': 'application/json', ...headers },
			...(body !== undefined && { body: JSON.stringify(body) })
		})
		return { status: res.status, body: (await res.json()) as Record<string, any> }
	}
	const as = (thread: string) => (method: string, path: string, body?: unknown) =>
		call(method, path, body, { 'x-factory-thread': thread })
	/** Calls one of the MCP server's tools and parses its JSON answer; `error` is the text of a tool that failed. */
	const tool = async (name: string, args: Record<string, unknown> = {}) => {
		const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
		})
		const result = ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result
		return result.isError ? { error: result.content[0]!.text } : (JSON.parse(result.content[0]!.text) as Record<string, any>)
	}

	return {
		dir,
		home,
		port,
		get server() {
			return server
		},
		call,
		as,
		tool,
		replies(value: Record<string, unknown>) {
			writeFileSync(reply, JSON.stringify(value))
		},
		/** The projects T3 Code has, written to its database as T3 Code keeps them. */
		projects(rows: { id: string; title: string; root: string; archived?: boolean; deleted?: boolean; model?: Record<string, string> }[]) {
			mkdirSync(join(t3Home, 'userdata'), { recursive: true })
			const db = new Database(join(t3Home, 'userdata', 'statev2.sqlite'), { create: true })
			db.run(`create table if not exists projection_projects (project_id text primary key, title text not null, workspace_root text not null,
				scripts_json text not null, created_at text not null, updated_at text not null, deleted_at text, default_model_selection_json text, archived_at text)`)
			db.run('delete from projection_projects')
			const now = new Date().toISOString()
			for (const row of rows) {
				db.query('insert into projection_projects values (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
					row.id, row.title, row.root, '[]', now, now, row.deleted ? now : null, row.model ? JSON.stringify(row.model) : null, row.archived ? now : null
				)
			}
			db.close()
		},
		calls(): { args: string[]; stdin: string | null }[] {
			return readFileSync(log, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		},
		/** What the fake `gh` reads as the PR, and its answers to anything else. */
		gh: {
			pr(raw: unknown) {
				writeFileSync(ghPr, JSON.stringify(raw))
			},
			/** A reply with `gate` waits to answer until that file exists: a read the test holds open. */
			replies(value: Record<string, { code?: number; out?: unknown; err?: string; gate?: string }>) {
				writeFileSync(ghReply, JSON.stringify(value))
			},
			calls(): { args: string[]; stdin: string | null }[] {
				return readFileSync(ghLog, 'utf8')
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line))
			},
			env: { FACTORY_GH: FAKE_GH, FAKE_GH_LOG: ghLog, FAKE_GH_PR: ghPr, FAKE_GH_REPLY: ghReply }
		},
		restart() {
			server.stop()
			server = startServer({ home, port, timers: false, t3Events: false, onShutdown: () => {}, ...options })
		},
		close() {
			server.stop()
			if (!closed) unpinVersion()
			closed = true
			if (prevSsh === undefined) delete process.env.GIT_SSH_COMMAND
			else process.env.GIT_SSH_COMMAND = prevSsh
			rmSync(dir, { recursive: true, force: true })
		}
	}
}
