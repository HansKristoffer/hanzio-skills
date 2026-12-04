// Where the service keeps its data, which port it uses, and which version of the app is running.
// The CLI and the server read these the same way, so a CLI can tell when the server runs older code.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const APP_DIR = import.meta.dir
export const SKILL_DIR = join(APP_DIR, '..')
export const DEFAULT_PORT = 4440

/** Environment variables forwarded when spawning or reloading the factory server via systemd. */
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
	'GH_CONFIG_DIR',
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'PATH',
	'HOME'
] as const

export function factoryHome() {
	if (process.env.FACTORY_HOME) return resolve(process.env.FACTORY_HOME)
	const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
	return resolve(join(data, 'factory'))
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
export function sh(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
	try {
		const result = Bun.spawnSync(args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdin: 'ignore',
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

/** Async version of `hasSystemd` for background timers and HTTP paths. */
export async function hasSystemdAsync() {
	if (process.platform !== 'linux') return false
	const path = process.env.PATH ?? ''
	if (cachedSystemd && cachedSystemd.path === path) return cachedSystemd.ok
	const ok = (await shAsync(['systemctl', '--user', 'show-environment'])).ok
	cachedSystemd = { path, ok }
	return ok
}

/** The SHA-256 of the app's source, so a synced skill update is noticed. FACTORY_VERSION overrides it, for tests. */
export function appVersion() {
	if (process.env.FACTORY_VERSION) return process.env.FACTORY_VERSION
	const hash = createHash('sha256')
	const files = readdirSync(APP_DIR, { withFileTypes: true })
		.filter((d) => d.isFile() && (d.name.endsWith('.ts') || d.name.endsWith('.html')) && !d.name.endsWith('.test.ts'))
		.map((d) => d.name)
		.sort()
	for (const name of files) {
		hash.update(name)
		hash.update('\0')
		hash.update(readFileSync(join(APP_DIR, name)))
		hash.update('\0')
	}
	return hash.digest('hex').slice(0, 16)
}
