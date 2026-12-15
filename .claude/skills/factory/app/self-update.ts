// Keeps an Agentgate-synced factory server on the latest skill files:
// - When `.agentgate-rev` exists at startup, checks it periodically and on `/` and `/health`,
//   and triggers a serialized, bounded-timeout reload when it changes.
// - On `/` and `/health`, runs `agentgate skills update factory` in the background,
//   debounced to at most once a minute, ignoring failures silently.
// Dev checkouts have no `.agentgate-rev`, so neither self-update nor self-restart runs there.
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { APP_DIR, SKILL_DIR, codeVersion, hasSystemd, serverEnv, shAsync, systemdRun } from './env.ts'

export const REV_FILE = '.agentgate-rev'
const DEFAULT_REV_CHECK_MS = 5_000
const DEFAULT_UPDATE_DEBOUNCE_MS = 60_000
const DEFAULT_UPDATE_TIMEOUT_MS = 30_000
const DEFAULT_RELOAD_TIMEOUT_MS = 30_000
const DEFAULT_RELOAD_BACKOFF_MS = 15_000
const DEFAULT_MAX_RELOAD_BACKOFF_MS = 5 * 60_000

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
	/** Runs when `.agentgate-rev` changed and no server restart happened (e.g. workflow-only updates). */
	onRevApplied?: () => Promise<void> | void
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

const stableCwd = (home: string) => (existsSync(home) ? home : homedir())

async function defaultRunUpdate(home: string, bin: string, timeoutMs: number): Promise<void> {
	await spawnTimed([bin, 'skills', 'update', 'factory'], {
		cwd: stableCwd(home),
		env: { ...process.env },
		timeoutMs
	})
}

/** Runs `cli.ts board`, whose version check shuts this server down and starts one on the new code, unless the code
 * is the one this server started on (only files outside app/ changed). The CLI runs in a unit of its own, so stopping
 * this server's cgroup never kills it mid-restart, and without FACTORY_VERSION, so it computes the new code's version. */
async function defaultRunReload(o: { home: string; port: number; appDir: string; startedOn: string; timeoutMs: number }): Promise<boolean> {
	if (codeVersion(o.appDir) === o.startedOn) return true
	const cwd = stableCwd(o.home)
	const env: Record<string, string> = { ...serverEnv(o.port), FACTORY_HOME: o.home }
	delete env.FACTORY_VERSION
	const command = [process.execPath, join(o.appDir, 'cli.ts'), 'board']
	if (hasSystemd()) {
		const unit = `factory-reload-${o.port}-${Date.now()}-${process.pid}`
		const run = systemdRun({ unit, command, env, log: join(o.home, 'server.log'), cwd, wait: true })
		const result = await spawnTimed(run.args, {
			cwd,
			timeoutMs: o.timeoutMs,
			detached: true,
			onTimeout: () => void shAsync(['systemctl', '--user', 'stop', unit])
		})
		rmSync(run.envFile, { force: true })
		return result.ok
	}
	const { FACTORY_VERSION: _inherited, ...inherited } = process.env
	return (await spawnTimed(command, { cwd, env: { ...inherited, ...env }, timeoutMs: o.timeoutMs, detached: true })).ok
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
	const startedOn = codeVersion(appDir)
	const runReload = options.runReload ?? (({ timeoutMs }) => defaultRunReload({ home: options.home, port: options.port, appDir, startedOn, timeoutMs }))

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
				if (ok && options.onRevApplied) await options.onRevApplied()
			} catch {
				ok = false
			}
			if (stopped) return
			if (ok) {
				// Still running: the code under app/ did not change, so there was nothing to restart onto.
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
