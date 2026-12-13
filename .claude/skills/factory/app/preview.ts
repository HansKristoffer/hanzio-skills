// The dev environment a reviewer tries the change in. It runs in the thread's checkout and has to outlive
// the thread's session. buncargo's detached run does that by itself. Any other project's start command
// runs here as a unit of its own, so it lasts as long, and `preview down` can stop it.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { factoryHome, factoryPort, sh, startOutside, unitActive } from './env.ts'
import { LOOPBACK, onHost, parseRuns, primaryFirst, readyApps, type PreviewUrl } from './evidence.ts'

/** buncargo puts the cause and the next command at the end of its output, in a block of up to 40 lines. */
const tail = (text: string, lines = 40) => text.trim().split('\n').slice(-lines).join('\n')

/** Whether anything listens at the address. Any answer counts, a 404 or a self-signed certificate included. */
export async function answers(url: string, ms = 2500) {
	try {
		await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms), tls: { rejectUnauthorized: false } })
		return true
	} catch {
		return false
	}
}

// ---- buncargo ----

type Launcher = { command: string[]; waitSeed: boolean }

/** Match only the checkout's exact GitHub origin. Let buncargo load the config and keep its worktree state. */
export function buncargoFor(top: string): Launcher | null {
	const override = process.env.FACTORY_BUNCARGO
	const native = { command: override ? [override] : ['bunx', 'buncargo'], waitSeed: false }
	const config = (dir: string) => ['ts', 'js'].some((ext) => existsSync(join(dir, 'dev.config.' + ext)))
	if (config(top)) return native
	const origin = sh(['git', 'remote', 'get-url', 'origin'], { cwd: top }).out.toLowerCase()
	const repo = origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w-][\w.-]*?)(?:\.git)?\/?$/)?.[1]
	if (!repo) return null
	const base = join(homedir(), '.buncargo', 'configs')
	const name = repo.slice(repo.indexOf('/') + 1)
	for (const dir of [join(base, 'github.com', repo), join(base, repo)]) {
		if (config(dir)) {
			// Only the matching installation can supply a launcher. Never run a remote-derived name from PATH.
			const wrapper = Bun.which(join(dir, name + '-buncargo'))
			return wrapper ? { command: [override || wrapper], waitSeed: true } : native
		}
		if (existsSync(dir + '.ts') || existsSync(dir + '.js')) return native
	}
	return null
}

/** What `dev` starts: the apps asked for, the profile asked for, or the settings' profile. buncargo refuses
 * `--apps` with `--profile`, so asking for both is refused here, before anything starts. */
export function devSelection(asked: { apps?: string; profile?: string }, previewProfile = '') {
	if (asked.apps && asked.profile) throw new Error('preview up: give --apps or --profile, not both (buncargo takes one)')
	if (asked.apps) return [`--apps=${asked.apps}`]
	const profile = asked.profile || previewProfile
	return profile ? [`--profile=${profile}`] : []
}

function runs(top: string, launcher: Launcher) {
	const status = sh([...launcher.command, 'status', '--fast', '--json'], { cwd: top })
	return status.ok ? parseRuns(status.out, top) : null
}

const sessionFile = (top: string, issue: string) =>
	join(ownDir(), createHash('sha256').update(JSON.stringify([top, issue])).digest('hex') + '.run')

type Launch = {
	pid: number
	outcome: string
	apps: unknown
	failures?: { code: string }[]
	seed?: { status: string }
}

/** A detached start can adopt an existing run. Also, `url` lists configured apps that never started. */
export function buncargoUp(top: string, issue: string, launcher: Launcher, selection: string[]) {
	const failed = (output: string) => ({ urls: [] as PreviewUrl[], output, stopsAt: null })
	const before = runs(top, launcher)
	if (!before) return failed('Cannot identify existing buncargo sessions in this checkout. Check status --fast --json.')
	const wait = launcher.waitSeed ? ['--wait-seed'] : []
	const started = sh([...launcher.command, 'dev', '--detach', ...wait, '--json', ...selection], { cwd: top })
	let launch: Launch
	try {
		launch = JSON.parse(started.out)
	} catch {
		return failed(tail(started.err) || 'buncargo dev returned no launch report')
	}
	const run = runs(top, launcher)?.find((r) => r.pid === launch?.pid)
	// A failed start can leave some apps alive. Keep the handle so preview down can clean those up too.
	if (run?.detached === true && !before.some((r) => r.sessionId === run.sessionId)) {
		mkdirSync(ownDir(), { recursive: true })
		writeFileSync(sessionFile(top, issue), run.sessionId)
	}
	// The full JSON includes service credentials. Only the failure codes belong on the page.
	if (!started.ok || launch?.outcome !== 'up' || (launcher.waitSeed && launch.seed?.status !== 'succeeded')) {
		const codes = Array.isArray(launch?.failures) ? launch.failures.map((f) => f.code).join(', ') : ''
		return failed(codes || tail(started.err) || 'buncargo did not finish starting the apps and seed')
	}
	if (!run || !Array.isArray(launch.apps)) return failed('No matching buncargo run in this checkout after startup')
	return {
		urls: primaryFirst(readyApps(launch.apps), run.primaryApp),
		output: '',
		stopsAt: run.detached && run.idleLimitMs ? Date.now() + run.idleLimitMs : null
	}
}

export function buncargoDown(top: string, issue: string) {
	const file = sessionFile(top, issue)
	if (!existsSync(file)) return null
	const id = readFileSync(file, 'utf8')
	const launcher = buncargoFor(top)
	const live = launcher && runs(top, launcher)
	if (!launcher || !live) return { ok: false, output: 'Cannot verify the buncargo session. Retry preview down from the original checkout.' }
	if (live.some((run) => run.sessionId === id && run.detached === true)) {
		const stopped = sh([...launcher.command, 'stop', `--run=${id}`], { cwd: top })
		if (!stopped.ok) return { ok: false, output: tail(stopped.err || stopped.out) }
	}
	rmSync(file, { force: true })
	return { ok: true, output: '' }
}

// ---- where the reader opens it ----

const hostOf = (url: string) => {
	try {
		return new URL(url).hostname
	} catch {
		return null
	}
}

const portOf = (url: string) => {
	const parsed = new URL(url)
	return parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
}

/**
 * Each address as the page's reader opens it: a loopback address moves to the page's host when the app
 * answers there. An app that answers on this machine only keeps its loopback address, with a note and one
 * `ssh -L` line that forwards every such port from the reader's machine. Addresses on other hosts stay as
 * they are, and a page read on this machine needs no move.
 */
export async function reach(given: PreviewUrl[], pageHost: string) {
	if (LOOPBACK.has(pageHost.toLowerCase())) return { urls: given, notes: [] as string[] }
	const pageHostLower = pageHost.toLowerCase()
	const resolved = await Promise.all(
		given.map(async (entry): Promise<{ url: PreviewUrl; note?: string; forward?: string }> => {
			const host = hostOf(entry.url)?.toLowerCase()
			const there = onHost(entry.url, pageHost)
			if (there) {
				if (await answers(there)) return { url: { name: entry.name, url: there } }
				if (await answers(entry.url)) {
					return {
						url: { name: entry.name, url: entry.url },
						note: `${entry.name} answers at ${entry.url} on this machine only, so a reviewer on another machine cannot open it as it is.`,
						forward: portOf(entry.url)
					}
				}
				return { url: entry, note: `${entry.name} does not answer at ${entry.url}.` }
			}
			if (host === pageHostLower && !(await answers(entry.url))) {
				const loopback = entry.url.replace(/^(https?:\/\/)(?:\[[^\]]+\]|[^/:?#]+)/, (_, scheme: string) => `${scheme}127.0.0.1`)
				if (await answers(loopback)) {
					return {
						url: { name: entry.name, url: loopback },
						note: `${entry.name} answers at ${loopback} on this machine only, so a reviewer on another machine cannot open it as it is.`,
						forward: portOf(loopback)
					}
				}
				return { url: entry, note: `${entry.name} does not answer at ${entry.url}.` }
			}
			return { url: entry }
		})
	)
	const urls = resolved.map((r) => r.url)
	const notes = resolved.map((r) => r.note).filter((n): n is string => !!n)
	const forwards = resolved.map((r) => r.forward).filter((f): f is string => !!f)
	if (forwards.length) {
		const flags = [...new Set(forwards)].map((port) => `-L ${port}:127.0.0.1:${port}`).join(' ')
		notes.push(`From another machine, forward first and open the address above: ssh -N ${flags} ${pageHost}`)
	}
	return { urls, notes }
}

// ---- a project's own start command ----

/** What `preview up -- <command>` started for an issue: a systemd unit, or a process group where there is no
 * user systemd (macOS, some containers). */
export type Own = { unit?: string; pid?: number; log: string; command: string[] }

const slug = (issue: string) => {
	const cleaned = issue.replace(/[^a-zA-Z0-9]+/g, '-')
	if (cleaned.length <= 51) return cleaned
	const suffix = createHash('sha256').update(issue).digest('hex').slice(0, 8)
	return `${cleaned.slice(0, 51)}-${suffix}`
}
const ownDir = () => join(factoryHome(), 'preview')
const ownFile = (issue: string) => join(ownDir(), `${slug(issue)}.json`)

function ownRead(issue: string): Own | null {
	try {
		return JSON.parse(readFileSync(ownFile(issue), 'utf8')) as Own
	} catch {
		return null
	}
}

export function ownAlive(own: Own) {
	if (own.unit) return unitActive(own.unit)
	if (!own.pid) return false
	try {
		process.kill(-own.pid, 0)
		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EPERM') return true
		try {
			process.kill(own.pid, 0)
			return true
		} catch (inner) {
			return (inner as NodeJS.ErrnoException).code === 'EPERM'
		}
	}
}

export const ownLog = (own: Own) => (existsSync(own.log) ? tail(readFileSync(own.log, 'utf8')) : '')

/**
 * Runs the command in the checkout with this process's environment, outside the thread's session: a process
 * started from a thread dies with the thread's systemd scope. An earlier start for the issue is stopped first.
 */
export function ownStart(issue: string, top: string, command: string[]): Own {
	ownStop(issue)
	mkdirSync(ownDir(), { recursive: true })
	const log = join(ownDir(), `${slug(issue)}.log`)
	writeFileSync(log, '')
	const started = startOutside({ unit: `factory-${factoryPort()}-preview-${slug(issue)}`, command, env: process.env, log, cwd: top })
	const own: Own = { ...started, log, command }
	writeFileSync(ownFile(issue), JSON.stringify(own))
	return own
}

/** Stops what `ownStart` started for the issue. Null when it started nothing. */
export function ownStop(issue: string) {
	const own = ownRead(issue)
	if (!own) return null
	let output = ''
	if (own.unit) {
		const stopped = sh(['systemctl', '--user', 'stop', own.unit])
		if (!stopped.ok && ownAlive(own)) output = stopped.err
	} else if (ownAlive(own)) {
		const signal = (name: NodeJS.Signals) => {
			try {
				// The process leads a group of its own, so its children go with it.
				process.kill(-own.pid!, name)
			} catch {
				// Already gone.
			}
		}
		signal('SIGTERM')
		const until = Date.now() + 5000
		while (ownAlive(own) && Date.now() < until) Bun.sleepSync(100)
		if (ownAlive(own)) signal('SIGKILL')
	}
	rmSync(ownFile(issue), { force: true })
	// startOutside's environment file, should the unit never have started to delete it.
	if (own.unit) rmSync(join(ownDir(), `${own.unit}.env`), { force: true })
	return { ok: !output, output }
}
