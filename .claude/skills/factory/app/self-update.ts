// Keeps an Agentgate-synced factory server on the latest skill files:
// - When `.agentgate-rev` exists at startup, checks it periodically and on `/` and `/health`,
//   and triggers a serialized, bounded-timeout reload when it changes.
// - On `/` and `/health`, runs `agentgate skills update factory` in the background,
//   debounced to at most once a minute, ignoring failures silently.
// Dev checkouts have no `.agentgate-rev`, so neither self-update nor self-restart runs there.
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { APP_DIR, DEFAULT_PORT, SERVER_ENV_KEYS, SKILL_DIR, hasSystemdAsync, shAsync } from './env.ts'

export const REV_FILE = '.agentgate-rev'
export const DEFAULT_REV_CHECK_MS = 5_000
export const DEFAULT_UPDATE_DEBOUNCE_MS = 60_000
export const DEFAULT_UPDATE_TIMEOUT_MS = 30_000
export const DEFAULT_RELOAD_TIMEOUT_MS = 30_000
export const DEFAULT_RELOAD_BACKOFF_MS = 15_000
export const DEFAULT_MAX_RELOAD_BACKOFF_MS = 5 * 60_000

const RELOAD_ENV_KEYS = SERVER_ENV_KEYS.filter((key) => key !== 'FACTORY_VERSION')

export type SelfUpdateOptions = {
	home: string
	port: number
	skillDir?: string
	appDir?: string
	/** How often `.agentgate-rev` is polled in the background; 0 disables the periodic timer. */
	revCheckEveryMs?: number
	/** Minimum interval between `agentgate skills update factory` attempts. */
	updateDebounceMs?: number
	/** Timeout for `agentgate skills update factory`. */
	updateTimeoutMs?: number
	/** Timeout for the reload subprocess (`bun <APP_DIR>/cli.ts board`). */
	reloadTimeoutMs?: number
	/** Initial backoff after a failed reload; doubles per consecutive failure up to `maxReloadBackoffMs`. */
	reloadBackoffMs?: number
	maxReloadBackoffMs?: number
	now?: () => number
	resolveAgentgate?: () => string | null
	runUpdate?: (ctx: { bin: string; timeoutMs: number }) => Promise<void>
	runReload?: (ctx: { targetRev: string; timeoutMs: number }) => Promise<boolean>
}

export type SelfUpdater = {
	readonly enabled: boolean
	readonly startupRev: string | null
	onOpen: () => void
	checkRev: () => Promise<void> | null
	maybeUpdate: () => Promise<void> | null
	waitIdle: () => Promise<void>
	stop: () => void
}

/** Reads `.agentgate-rev` from the skill root, or null when absent or empty. */
export function readRev(skillDir = SKILL_DIR): string | null {
	try {
		const rev = readFileSync(join(skillDir, REV_FILE), 'utf8').trim()
		return rev.length > 0 ? rev : null
	} catch {
		return null
	}
}

/** Finds `agentgate` on PATH or at `~/.config/agentgate/bin/agentgate`, or null when absent. */
export function resolveAgentgate(options: { path?: string; homeDir?: string } = {}): string | null {
	const fromPath = Bun.which('agentgate', options.path !== undefined ? { PATH: options.path } : undefined)
	if (fromPath) return fromPath
	const fallback = join(options.homeDir ?? homedir(), '.config', 'agentgate', 'bin', 'agentgate')
	try {
		if (!statSync(fallback).isFile()) return null
		accessSync(fallback, constants.X_OK)
		return fallback
	} catch {
		return null
	}
}

/** Runs a background command with a bounded timeout, unref'd so it never blocks shutdown. */
export async function spawnTimed(
	args: string[],
	options: {
		cwd: string
		env?: Record<string, string | undefined>
		timeoutMs: number
		detached?: boolean
		onTimeout?: () => void
	}
): Promise<{ ok: boolean; timedOut: boolean; exitCode: number | null }> {
	let proc: ReturnType<typeof Bun.spawn>
	try {
		proc = Bun.spawn(args, {
			cwd: options.cwd,
			env: options.env,
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			...(options.detached && { detached: true })
		})
	} catch {
		return { ok: false, timedOut: false, exitCode: null }
	}
	proc.unref()

	const signalProc = (sig: NodeJS.Signals) => {
		try {
			if (options.detached && proc.pid) process.kill(-proc.pid, sig)
			else proc.kill(sig)
		} catch {
			try {
				proc.kill(sig)
			} catch {
				// Already exited.
			}
		}
	}

	let timedOut = false
	let settled = false
	let timeoutTimer: Timer | null = null
	let killTimer: Timer | null = null

	return await new Promise((resolvePromise) => {
		const finish = (result: { ok: boolean; timedOut: boolean; exitCode: number | null }) => {
			if (settled) return
			settled = true
			if (timeoutTimer) clearTimeout(timeoutTimer)
			if (!result.timedOut && killTimer) clearTimeout(killTimer)
			resolvePromise(result)
		}

		if (options.timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				timedOut = true
				signalProc('SIGTERM')
				try {
					options.onTimeout?.()
				} catch {
					// Ignore cleanup errors.
				}
				killTimer = setTimeout(() => signalProc('SIGKILL'), 1000)
				killTimer.unref?.()
				finish({ ok: false, timedOut: true, exitCode: null })
			}, options.timeoutMs)
			timeoutTimer.unref?.()
		}

		proc.exited
			.then((exitCode) => {
				if (killTimer) clearTimeout(killTimer)
				finish({ ok: !timedOut && exitCode === 0, timedOut, exitCode })
			})
			.catch(() => {
				if (killTimer) clearTimeout(killTimer)
				finish({ ok: false, timedOut, exitCode: null })
			})
	})
}

const defaultFactoryHome = (baseEnv: NodeJS.ProcessEnv = process.env) =>
	resolve(join(baseEnv.XDG_DATA_HOME || join(baseEnv.HOME || homedir(), '.local', 'share'), 'factory'))

/** Builds the reload helper's environment so `cli.ts` uses the installed unit when running on default home/port. */
export function buildReloadEnv(home: string, port: number, baseEnv: NodeJS.ProcessEnv = process.env) {
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value !== undefined && key !== 'FACTORY_VERSION') env[key] = value
	}
	env.FACTORY_PORT = String(port)
	if (resolve(home) === defaultFactoryHome(baseEnv) && port === DEFAULT_PORT) {
		delete env.FACTORY_HOME
	} else {
		env.FACTORY_HOME = home
	}
	return env
}

const stableCwd = (home: string) => (existsSync(home) ? home : homedir())

async function defaultRunUpdate(home: string, bin: string, timeoutMs: number): Promise<void> {
	await spawnTimed([bin, 'skills', 'update', 'factory'], {
		cwd: stableCwd(home),
		env: { ...process.env },
		timeoutMs
	})
}

async function defaultRunReload(home: string, port: number, appDir: string, timeoutMs: number): Promise<boolean> {
	const cwd = stableCwd(home)
	const env = buildReloadEnv(home, port)
	const cliPath = join(appDir, 'cli.ts')
	if (await hasSystemdAsync()) {
		// Run the reloader in its own transient unit so stopping this server's cgroup never kills the reloader mid-restart.
		const unit = `factory-reload-${port}-${Date.now()}-${process.pid}`
		const setenv = RELOAD_ENV_KEYS.filter((key) => env[key]).map((key) => `--setenv=${key}=${env[key]}`)
		const result = await spawnTimed(
			[
				'systemd-run',
				'--user',
				'--quiet',
				'--collect',
				'--wait',
				`--unit=${unit}`,
				`--working-directory=${cwd}`,
				...setenv,
				'--',
				process.execPath,
				cliPath,
				'board'
			],
			{
				cwd,
				env,
				timeoutMs,
				detached: true,
				onTimeout: () => {
					void shAsync(['systemctl', '--user', 'stop', unit]).catch(() => {})
				}
			}
		)
		return result.ok
	}
	const result = await spawnTimed([process.execPath, cliPath, 'board'], {
		cwd,
		env,
		timeoutMs,
		detached: true
	})
	return result.ok
}

export function createSelfUpdater(options: SelfUpdateOptions): SelfUpdater {
	const skillDir = options.skillDir ?? SKILL_DIR
	const appDir = options.appDir ?? APP_DIR
	const revCheckEveryMs = options.revCheckEveryMs ?? DEFAULT_REV_CHECK_MS
	const updateDebounceMs = options.updateDebounceMs ?? DEFAULT_UPDATE_DEBOUNCE_MS
	const updateTimeoutMs = options.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS
	const reloadTimeoutMs = options.reloadTimeoutMs ?? DEFAULT_RELOAD_TIMEOUT_MS
	const reloadBackoffMs = options.reloadBackoffMs ?? DEFAULT_RELOAD_BACKOFF_MS
	const maxReloadBackoffMs = options.maxReloadBackoffMs ?? DEFAULT_MAX_RELOAD_BACKOFF_MS
	const now = options.now ?? (() => Date.now())
	const findAgentgate = options.resolveAgentgate ?? (() => resolveAgentgate())
	const runUpdate = options.runUpdate ?? (({ bin, timeoutMs }) => defaultRunUpdate(options.home, bin, timeoutMs))
	const runReload = options.runReload ?? (({ timeoutMs }) => defaultRunReload(options.home, options.port, appDir, timeoutMs))

	const startupRev = readRev(skillDir)
	const enabled = startupRev !== null
	let currentRev = startupRev
	let stopped = false
	let updating = false
	let reloading = false
	let lastUpdateAt: number | null = null
	let reloadFailures = 0
	let nextReloadAt = 0
	let lastFailedRev: string | null = null
	let timer: Timer | null = null
	let inflightUpdate: Promise<void> | null = null
	let inflightReload: Promise<void> | null = null

	function triggerReload(targetRev: string): Promise<void> {
		reloading = true
		const p = (async () => {
			let ok = false
			try {
				ok = await runReload({ targetRev, timeoutMs: reloadTimeoutMs })
			} catch {
				ok = false
			}
			if (stopped) return
			if (ok) {
				// The reload command succeeded without shutting down this server (for example,
				// only non-app files like SKILL.md changed so appVersion() stayed identical).
				currentRev = targetRev
				reloadFailures = 0
				nextReloadAt = 0
				lastFailedRev = null
			} else {
				reloadFailures++
				lastFailedRev = targetRev
				const delay = Math.min(reloadBackoffMs * 2 ** (reloadFailures - 1), maxReloadBackoffMs)
				nextReloadAt = now() + delay
			}
		})().finally(() => {
			reloading = false
			if (inflightReload === p) inflightReload = null
		})
		inflightReload = p
		return p
	}

	function checkRev(): Promise<void> | null {
		if (!enabled || stopped || reloading) return null
		const onDisk = readRev(skillDir)
		if (!onDisk || onDisk === currentRev) return null
		// A newer rev landed after a failed attempt: clear backoff immediately so the fix can apply.
		if (lastFailedRev !== null && onDisk !== lastFailedRev) {
			reloadFailures = 0
			nextReloadAt = 0
			lastFailedRev = null
		}
		if (now() < nextReloadAt) return null
		return triggerReload(onDisk)
	}

	function maybeUpdate(): Promise<void> | null {
		if (!enabled || stopped || updating || reloading) return null
		const t = now()
		if (lastUpdateAt !== null && t - lastUpdateAt < updateDebounceMs) return null
		lastUpdateAt = t
		const bin = findAgentgate()
		if (!bin) return null
		updating = true
		const p = (async () => {
			try {
				await runUpdate({ bin, timeoutMs: updateTimeoutMs })
			} catch {
				// Ignore failures silently if agentgate is absent, offline, or errors.
			}
		})().finally(() => {
			updating = false
			if (inflightUpdate === p) inflightUpdate = null
			if (!stopped) void checkRev()
		})
		inflightUpdate = p
		return p
	}

	function onOpen() {
		if (!enabled || stopped) return
		void checkRev()
		void maybeUpdate()
	}

	async function waitIdle() {
		while (inflightUpdate || inflightReload) {
			await Promise.all([inflightUpdate, inflightReload])
		}
	}

	if (enabled && revCheckEveryMs > 0) {
		timer = setInterval(() => {
			void checkRev()
		}, revCheckEveryMs)
		timer.unref?.()
	}

	function stop() {
		stopped = true
		if (timer) {
			clearInterval(timer)
			timer = null
		}
	}

	return { enabled, startupRev, onOpen, checkRev, maybeUpdate, waitIdle, stop }
}
