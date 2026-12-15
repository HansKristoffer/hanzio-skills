// Where the service keeps its data, which port it uses, and which version of the app is running.
// The CLI and the server read these the same way, so a CLI can tell when the server runs older code.
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const APP_DIR = import.meta.dir
export const SKILL_DIR = join(APP_DIR, '..')
export const DEFAULT_PORT = 4440

/** The variables a server started by the CLI or a reload gets from the process that starts it. */
export const SERVER_ENV_KEYS = [
	'FACTORY_HOME',
	'FACTORY_PORT',
	'FACTORY_VERSION',
	'FACTORY_T3',
	'FACTORY_T3_URL',
	'FACTORY_GH',
	'FACTORY_GH_API_URL',
	'FACTORY_T3_EVENTS',
	'FACTORY_LINEAR_URL',
	'FACTORY_AGENTGATE_URL',
	'FACTORY_DIGEST_CMD',
	'FACTORY_BUNCARGO',
	'T3CODE_HOME',
	'T3CODE_WORKFLOWS',
	'GH_CONFIG_DIR',
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'PATH',
	'HOME'
] as const

/** Where an install keeps its data when FACTORY_HOME does not say. */
export const defaultHome = () => resolve(join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'factory'))

export const factoryHome = () => (process.env.FACTORY_HOME ? resolve(process.env.FACTORY_HOME) : defaultHome())

/** The machine's own install, the one `factory service install` keeps up: default port and default home. */
export const isDefaultInstall = (port: number) => port === DEFAULT_PORT && factoryHome() === defaultHome()

/** What a server started for this port is given: its home and port, and the variables in SERVER_ENV_KEYS this
 * process has. */
export function serverEnv(port: number): Record<string, string> {
	const env: Record<string, string> = {}
	for (const key of SERVER_ENV_KEYS) if (process.env[key]) env[key] = process.env[key]!
	return { ...env, FACTORY_HOME: factoryHome(), FACTORY_PORT: String(port) }
}

export function factoryPort() {
	const raw = process.env.FACTORY_PORT
	if (!raw) return DEFAULT_PORT
	const port = Number(raw)
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`FACTORY_PORT: ${raw} is not a port`)
	return port
}

/** Runs a command and never throws: Bun throws when the program is not installed, and Tailscale, systemd or
 * git can be missing on a machine. */
export function sh(args: string[], options: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}) {
	try {
		const result = Bun.spawnSync(args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdin: options.stdin === undefined ? 'ignore' : Buffer.from(options.stdin),
			stdout: 'pipe',
			stderr: 'pipe'
		})
		return { ok: result.exitCode === 0, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() }
	} catch (error) {
		return { ok: false, out: '', err: `${args[0]} is not installed: ${(error as Error).message}` }
	}
}

/** Async version of `sh` for HTTP handlers so subprocesses never block the event loop. */
export async function shAsync(args: string[], options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}) {
	try {
		const proc = Bun.spawn(args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe'
		})
		let timedOut = false
		const timer = options.timeoutMs
			? setTimeout(() => {
					timedOut = true
					try {
						proc.kill()
					} catch {}
				}, options.timeoutMs)
			: null
		try {
			const [out, err, code] = await Promise.all([
				new Response(proc.stdout as ReadableStream).text(),
				new Response(proc.stderr as ReadableStream).text(),
				proc.exited
			])
			if (timedOut) return { ok: false, out: out.trim(), err: `command timed out after ${options.timeoutMs}ms` }
			return { ok: code === 0, out: out.trim(), err: err.trim() }
		} finally {
			if (timer) clearTimeout(timer)
		}
	} catch (error) {
		return { ok: false, out: '', err: `${args[0]} is not installed: ${(error as Error).message}` }
	}
}

let cachedSystemd: { path: string; ok: boolean } | null = null

/** Whether this user has a systemd manager to run a unit that outlives the caller's session. */
export function hasSystemd() {
	if (process.platform !== 'linux') return false
	const path = process.env.PATH ?? ''
	if (cachedSystemd && cachedSystemd.path === path) return cachedSystemd.ok
	const ok = sh(['systemctl', '--user', 'show-environment']).ok
	cachedSystemd = { path, ok }
	return ok
}

/** Variables a shell keeps read-only: assigning one would end the shell that starts the command. */
const SHELL_OWNED = new Set(['UID', 'EUID', 'PPID', 'BASHOPTS', 'SHELLOPTS'])

/**
 * The command line that runs `command` as a transient user unit, which outlives the caller: a process started from a
 * thread dies with the thread's systemd scope. The environment goes through a file only this user reads, which the
 * unit deletes as it starts, never the unit's command line, which every user of the machine can list.
 */
export function systemdRun(o: { unit: string; command: string[]; env: Record<string, string | undefined>; log: string; cwd?: string; wait?: boolean }) {
	const envFile = join(dirname(o.log), `${o.unit}.env`)
	const exports = Object.entries(o.env)
		.filter(([key, value]) => value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !SHELL_OWNED.has(key))
		.map(([key, value]) => `export ${key}='${value!.replaceAll("'", "'\\''")}'`)
	writeFileSync(envFile, `${exports.join('\n')}\n`, { mode: 0o600 })
	chmodSync(envFile, 0o600)
	return {
		envFile,
		args: [
			'systemd-run', '--user', '--quiet', '--collect',
			...(o.wait ? ['--wait'] : []),
			`--unit=${o.unit}`,
			...(o.cwd ? [`--working-directory=${o.cwd}`] : []),
			`--property=StandardOutput=append:${o.log}`,
			`--property=StandardError=append:${o.log}`,
			'--', '/bin/sh', '-c', '. "$0"; rm -f "$0"; exec "$@"', envFile, ...o.command
		]
	}
}

/** Starts `command` outside this session, appending its output to `log`: a transient unit given exactly `env` where
 * the user has systemd, otherwise a detached process group with this process's environment plus `env` (macOS, some
 * containers, or `detached`), which lasts until the session ends. */
export function startOutside(o: { unit: string; command: string[]; env: Record<string, string | undefined>; log: string; cwd?: string; detached?: boolean }): { unit: string } | { pid: number } {
	if (!o.detached && hasSystemd()) {
		sh(['systemctl', '--user', 'reset-failed', o.unit])
		const run = systemdRun(o)
		const started = sh(run.args)
		if (started.ok) return { unit: o.unit }
		rmSync(run.envFile, { force: true })
		throw new Error(`systemd-run could not start ${o.unit}: ${started.err}`)
	}
	const out = openSync(o.log, 'a')
	try {
		const child = Bun.spawn(o.command, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ['ignore', out, out], detached: true })
		child.unref()
		return { pid: child.pid }
	} finally {
		closeSync(out)
	}
}

/** Whether a unit `startOutside` started still runs. */
export const unitActive = (unit: string) => sh(['systemctl', '--user', 'is-active', '--quiet', unit]).ok

/** A hash of the app's source, so a synced skill update is noticed. */
export function codeVersion(appDir = APP_DIR) {
	const hash = createHash('sha256')
	const files = readdirSync(appDir, { withFileTypes: true })
		.filter((d) => d.isFile() && (d.name.endsWith('.ts') || d.name.endsWith('.html')) && !d.name.endsWith('.test.ts'))
		.map((d) => d.name)
		.sort()
	for (const name of files) {
		hash.update(name)
		hash.update('\0')
		hash.update(readFileSync(join(appDir, name)))
		hash.update('\0')
	}
	return hash.digest('hex').slice(0, 16)
}

/** The version the CLI and the server compare: the code's hash, or FACTORY_VERSION, which tests set. */
export const appVersion = () => process.env.FACTORY_VERSION || codeVersion()
