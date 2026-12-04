// The dev environment a reviewer tries the change in. It runs in the thread's checkout and has to outlive
// the thread's session. buncargo's detached run does that by itself. Any other project's start command
// runs here as a unit of its own, so it lasts as long, and `preview down` can stop it.
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { factoryHome, factoryPort, hasSystemd, sh } from './env.ts'
import { LOOPBACK, onHost, parseRun, parseUrlLines, primaryFirst, type PreviewUrl } from './evidence.ts'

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

/** FACTORY_BUNCARGO points at another binary, which is what the tests use. */
const buncargo = () => (process.env.FACTORY_BUNCARGO ? [process.env.FACTORY_BUNCARGO] : ['bunx', 'buncargo'])

export const usesBuncargo = (top: string) => existsSync(join(top, 'dev.config.ts'))

/** What `dev` starts: the apps asked for, the profile asked for, or the settings' profile. buncargo refuses
 * `--apps` with `--profile`, so asking for both is refused here, before anything starts. */
export function devSelection(asked: { apps?: string; profile?: string }, previewProfile = '') {
	if (asked.apps && asked.profile) throw new Error('preview up: give --apps or --profile, not both (buncargo takes one)')
	if (asked.apps) return [`--apps=${asked.apps}`]
	const profile = asked.profile || previewProfile
	return profile ? [`--profile=${profile}`] : []
}

/** Starts this checkout's buncargo run in the background and returns its URLs as buncargo prints them, the
 * primary app first, and when buncargo stops the run for idling. */
export function buncargoUp(top: string, selection: string[] = []) {
	const started = sh([...buncargo(), 'dev', '--detach', ...selection], { cwd: top })
	const listed = sh([...buncargo(), 'url'], { cwd: top })
	const run = listed.ok ? parseRun(sh([...buncargo(), 'status', '--json'], { cwd: top }).out) : {}
	const urls = listed.ok ? primaryFirst(parseUrlLines(listed.out), run.primary) : []
	const output = tail(`${started.out}\n${started.err}`)
	return {
		urls,
		ok: started.ok,
		output: started.ok ? '' : output || tail(listed.err),
		stopsAt: run.idleMs ? Date.now() + run.idleMs : null
	}
}

export function buncargoDown(top: string) {
	const stopped = sh([...buncargo(), 'stop', '--all'], { cwd: top })
	return { ok: stopped.ok, output: stopped.ok ? '' : tail(`${stopped.out}\n${stopped.err}`) }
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

/** Variables a shell keeps read-only: assigning one would end the shell that starts the command. */
const SHELL_OWNED = new Set(['UID', 'EUID', 'PPID', 'BASHOPTS', 'SHELLOPTS'])

const slug = (issue: string) => {
	const cleaned = issue.replace(/[^a-zA-Z0-9]+/g, '-')
	if (cleaned.length <= 51) return cleaned
	const suffix = createHash('sha256').update(issue).digest('hex').slice(0, 8)
	return `${cleaned.slice(0, 51)}-${suffix}`
}
const ownDir = () => join(factoryHome(), 'preview')
const ownFile = (issue: string) => join(ownDir(), `${slug(issue)}.json`)
const ownEnvFile = (issue: string) => join(ownDir(), `${slug(issue)}.env`)

export function ownRead(issue: string): Own | null {
	try {
		return JSON.parse(readFileSync(ownFile(issue), 'utf8')) as Own
	} catch {
		return null
	}
}

export function ownAlive(own: Own) {
	if (own.unit) return sh(['systemctl', '--user', 'is-active', '--quiet', own.unit]).ok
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
	let own: Own
	if (hasSystemd()) {
		const unit = `factory-${factoryPort()}-preview-${slug(issue)}`
		sh(['systemctl', '--user', 'reset-failed', unit])
		// The environment goes through a file only this user reads, never the unit's command line, which
		// every user of the machine can list.
		const envFile = ownEnvFile(issue)
		const exports = Object.entries(process.env)
			.filter(([key, value]) => value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !SHELL_OWNED.has(key))
			.map(([key, value]) => `export ${key}='${value!.replaceAll("'", "'\\''")}'`)
		writeFileSync(envFile, `${exports.join('\n')}\n`, { mode: 0o600 })
		chmodSync(envFile, 0o600)
		const started = sh([
			'systemd-run',
			'--user',
			'--quiet',
			'--collect',
			`--unit=${unit}`,
			`--working-directory=${top}`,
			`--property=StandardOutput=append:${log}`,
			`--property=StandardError=append:${log}`,
			'--',
			'/bin/sh',
			'-c',
			'. "$0"; rm -f "$0"; exec "$@"',
			envFile,
			...command
		])
		if (!started.ok) {
			rmSync(envFile, { force: true })
			throw new Error(`systemd-run could not start the command: ${started.err}`)
		}
		own = { unit, log, command }
	} else {
		const out = openSync(log, 'a')
		try {
			const child = Bun.spawn(command, { cwd: top, env: { ...process.env }, stdio: ['ignore', out, out], detached: true })
			child.unref()
			own = { pid: child.pid, log, command }
		} finally {
			closeSync(out)
		}
	}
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
	rmSync(ownEnvFile(issue), { force: true })
	return { ok: !output, output }
}
