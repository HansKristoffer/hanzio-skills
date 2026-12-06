import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR, DEFAULT_PORT, SKILL_DIR } from '../../.claude/skills/factory/app/env.ts'
import {
	REV_FILE,
	buildReloadEnv,
	createSelfUpdater,
	readRev,
	resolveAgentgate,
	spawnTimed
} from '../../.claude/skills/factory/app/self-update.ts'
import { freePort, setup, tempDir } from './fixtures/harness.ts'

const dirs: string[] = []
function makeDir(prefix = 'factory-self-update-') {
	const d = tempDir(prefix)
	dirs.push(d)
	return d
}

afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('self-update helpers', () => {
	test('readRev returns trimmed revision or null when absent or empty', () => {
		const dir = makeDir()
		expect(readRev(dir)).toBeNull()
		writeFileSync(join(dir, REV_FILE), '   \n')
		expect(readRev(dir)).toBeNull()
		writeFileSync(join(dir, REV_FILE), 'abc123def\n')
		expect(readRev(dir)).toBe('abc123def')
	})

	test('resolveAgentgate checks PATH first, then ~/.config/agentgate/bin/agentgate', () => {
		const dir = makeDir()
		const pathDir = join(dir, 'bin')
		const fakeHome = join(dir, 'home')
		const fallbackDir = join(fakeHome, '.config', 'agentgate', 'bin')
		mkdirSync(pathDir, { recursive: true })
		mkdirSync(fallbackDir, { recursive: true })

		expect(resolveAgentgate({ path: pathDir, homeDir: fakeHome })).toBeNull()

		// Non-executable fallback is ignored.
		const fallback = join(fallbackDir, 'agentgate')
		writeFileSync(fallback, '#!/bin/sh\nexit 0\n')
		chmodSync(fallback, 0o644)
		expect(resolveAgentgate({ path: pathDir, homeDir: fakeHome })).toBeNull()

		chmodSync(fallback, 0o755)
		expect(resolveAgentgate({ path: pathDir, homeDir: fakeHome })).toBe(fallback)

		// PATH takes precedence over fallback.
		const onPath = join(pathDir, 'agentgate')
		writeFileSync(onPath, '#!/bin/sh\nexit 0\n')
		chmodSync(onPath, 0o755)
		expect(resolveAgentgate({ path: pathDir, homeDir: fakeHome })).toBe(onPath)
	})

	test('spawnTimed bounds hung processes and ignores missing binaries', async () => {
		const dir = makeDir()
		const missing = await spawnTimed(['/nonexistent/binary/agentgate-missing'], { cwd: dir, timeoutMs: 500 })
		expect(missing).toEqual({ ok: false, timedOut: false, exitCode: null })

		const ok = await spawnTimed(['/bin/sh', '-c', 'exit 0'], { cwd: dir, timeoutMs: 2000 })
		expect(ok).toEqual({ ok: true, timedOut: false, exitCode: 0 })

		const fail = await spawnTimed(['/bin/sh', '-c', 'exit 7'], { cwd: dir, timeoutMs: 2000 })
		expect(fail).toEqual({ ok: false, timedOut: false, exitCode: 7 })

		const started = Date.now()
		const hung = await spawnTimed(['/bin/sh', '-c', 'sleep 30'], { cwd: dir, timeoutMs: 120, detached: true })
		expect(hung).toEqual({ ok: false, timedOut: true, exitCode: null })
		expect(Date.now() - started).toBeLessThan(2000)
	})

	test('buildReloadEnv strips FACTORY_VERSION and preserves usesUnit semantics on default home/port', () => {
		const defaultHome = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'factory')
		const onDefault = buildReloadEnv(defaultHome, DEFAULT_PORT, {
			PATH: '/usr/bin',
			FACTORY_HOME: defaultHome,
			FACTORY_VERSION: 'old-version'
		})
		expect(onDefault.FACTORY_HOME).toBeUndefined()
		expect(onDefault.FACTORY_VERSION).toBeUndefined()
		expect(onDefault.FACTORY_PORT).toBe(String(DEFAULT_PORT))

		const onCustom = buildReloadEnv('/tmp/custom-home', 4499, {
			PATH: '/usr/bin',
			FACTORY_VERSION: 'old-version'
		})
		expect(onCustom.FACTORY_HOME).toBe('/tmp/custom-home')
		expect(onCustom.FACTORY_PORT).toBe('4499')
		expect(onCustom.FACTORY_VERSION).toBeUndefined()
	})
})

describe('createSelfUpdater', () => {
	test('dev checkouts without .agentgate-rev never self-update or self-restart', async () => {
		const skillDir = makeDir()
		let updates = 0
		let reloads = 0
		const updater = createSelfUpdater({
			home: skillDir,
			port: 4440,
			skillDir,
			revCheckEveryMs: 20,
			resolveAgentgate: () => '/usr/bin/agentgate',
			runUpdate: async () => {
				updates++
			},
			runReload: async () => {
				reloads++
				return true
			}
		})
		try {
			expect(updater.enabled).toBe(false)
			expect(updater.startupRev).toBeNull()
			// Writing .agentgate-rev later does not activate a dev checkout server.
			writeFileSync(join(skillDir, REV_FILE), 'rev-later\n')
			updater.onOpen()
			await updater.checkRev()
			await updater.maybeUpdate()
			await Bun.sleep(60)
			expect(updates).toBe(0)
			expect(reloads).toBe(0)
		} finally {
			updater.stop()
		}
	})

	test('debounces self-update to once per minute, runs non-blocking, and ignores failures', async () => {
		const skillDir = makeDir()
		writeFileSync(join(skillDir, REV_FILE), 'rev-1\n')
		let clock = 1_000_000
		const updateCalls: string[] = []
		let finishFirst!: () => void
		let firstPending = true

		const updater = createSelfUpdater({
			home: skillDir,
			port: 4440,
			skillDir,
			revCheckEveryMs: 0,
			updateDebounceMs: 60_000,
			now: () => clock,
			resolveAgentgate: () => '/opt/agentgate',
			runUpdate: async ({ bin }) => {
				updateCalls.push(bin)
				if (firstPending) {
					firstPending = false
					await new Promise<void>((r) => {
						finishFirst = r
					})
					throw new Error('offline')
				}
			},
			runReload: async () => true
		})
		try {
			expect(updater.enabled).toBe(true)
			expect(updater.startupRev).toBe('rev-1')

			// First call starts update in background; immediate second call does not overlap.
			updater.onOpen()
			updater.onOpen()
			expect(updateCalls).toEqual(['/opt/agentgate'])

			finishFirst()
			await updater.waitIdle()

			// Within the 60s debounce window, further opens are ignored.
			clock += 59_999
			updater.onOpen()
			await updater.waitIdle()
			expect(updateCalls).toHaveLength(1)

			// Once 60s has elapsed, the next open runs update again.
			clock += 1
			updater.onOpen()
			await updater.waitIdle()
			expect(updateCalls).toHaveLength(2)
		} finally {
			updater.stop()
		}
	})

	test('serializes reloads, backs off on failures, and resets backoff when a newer rev arrives', async () => {
		const skillDir = makeDir()
		writeFileSync(join(skillDir, REV_FILE), 'rev-1\n')
		let clock = 10_000
		const attempts: string[] = []
		let nextResult = false
		let releaseFirst: (() => void) | null = null

		const updater = createSelfUpdater({
			home: skillDir,
			port: 4440,
			skillDir,
			revCheckEveryMs: 0,
			reloadBackoffMs: 10_000,
			maxReloadBackoffMs: 30_000,
			now: () => clock,
			resolveAgentgate: () => null,
			runReload: async ({ targetRev }) => {
				attempts.push(targetRev)
				if (attempts.length === 1) {
					await new Promise<void>((r) => {
						releaseFirst = r
					})
				}
				return nextResult
			}
		})
		try {
			// Change on-disk rev and call checkRev multiple times concurrently: only one reload runs.
			writeFileSync(join(skillDir, REV_FILE), 'rev-2\n')
			const p1 = updater.checkRev()
			expect(updater.checkRev()).toBeNull()
			expect(attempts).toEqual(['rev-2'])

			releaseFirst!()
			await p1

			// First failure sets 10s backoff.
			clock += 9_999
			expect(updater.checkRev()).toBeNull()
			expect(attempts).toEqual(['rev-2'])

			// At 10s, retry runs and fails again -> 20s backoff.
			clock += 1
			await updater.checkRev()
			expect(attempts).toEqual(['rev-2', 'rev-2'])

			clock += 19_999
			expect(updater.checkRev()).toBeNull()

			// At 20s, retry runs and fails again -> capped at 30s backoff.
			clock += 1
			await updater.checkRev()
			expect(attempts).toEqual(['rev-2', 'rev-2', 'rev-2'])

			clock += 29_999
			expect(updater.checkRev()).toBeNull()

			// A newer rev clears backoff immediately so a fix reloads without waiting.
			writeFileSync(join(skillDir, REV_FILE), 'rev-3\n')
			nextResult = true
			await updater.checkRev()
			expect(attempts).toEqual(['rev-2', 'rev-2', 'rev-2', 'rev-3'])

			// A no-op exit-0 reload advances currentRev so rev-3 does not re-trigger.
			clock += 60_000
			expect(updater.checkRev()).toBeNull()
			expect(attempts).toEqual(['rev-2', 'rev-2', 'rev-2', 'rev-3'])

			// Missing or empty rev file never triggers a reload.
			rmSync(join(skillDir, REV_FILE))
			expect(updater.checkRev()).toBeNull()
		} finally {
			updater.stop()
		}
	})

	test('periodic check detects .agentgate-rev changes without HTTP traffic, and update immediately triggers reload', async () => {
		const skillDir = makeDir()
		writeFileSync(join(skillDir, REV_FILE), 'rev-1\n')
		const reloads: string[] = []
		const updater = createSelfUpdater({
			home: skillDir,
			port: 4440,
			skillDir,
			revCheckEveryMs: 25,
			resolveAgentgate: () => '/usr/bin/agentgate',
			runUpdate: async () => {
				writeFileSync(join(skillDir, REV_FILE), 'rev-3\n')
			},
			runReload: async ({ targetRev }) => {
				reloads.push(targetRev)
				return true
			}
		})
		try {
			writeFileSync(join(skillDir, REV_FILE), 'rev-2\n')
			const until = Date.now() + 2000
			while (reloads.length === 0 && Date.now() < until) await Bun.sleep(15)
			expect(reloads).toEqual(['rev-2'])

			// Running update that writes rev-3 triggers reload immediately in finally.
			await updater.maybeUpdate()
			await updater.waitIdle()
			expect(reloads).toEqual(['rev-2', 'rev-3'])
		} finally {
			updater.stop()
		}
	})
})

describe('server integration', () => {
	test('GET / (200 and 304) and GET /health trigger update and rev check only when .agentgate-rev existed at startup', async () => {
		const devDir = makeDir('factory-dev-')
		let devUpdates = 0
		let devReloads = 0
		const dev = setup({
			selfUpdate: {
				skillDir: devDir,
				revCheckEveryMs: 0,
				resolveAgentgate: () => '/usr/bin/agentgate',
				runUpdate: async () => {
					devUpdates++
				},
				runReload: async () => {
					devReloads++
					return true
				}
			}
		})
		try {
			await fetch(`http://127.0.0.1:${dev.port}/`)
			await fetch(`http://127.0.0.1:${dev.port}/health`)
			await dev.server.selfUpdater?.waitIdle()
			expect(devUpdates).toBe(0)
			expect(devReloads).toBe(0)
		} finally {
			dev.close()
		}

		const syncedDir = makeDir('factory-synced-')
		writeFileSync(join(syncedDir, REV_FILE), 'rev-a\n')
		let clock = 50_000
		let updates = 0
		const reloads: string[] = []
		const synced = setup({
			selfUpdate: {
				skillDir: syncedDir,
				revCheckEveryMs: 0,
				updateDebounceMs: 60_000,
				now: () => clock,
				resolveAgentgate: () => '/usr/bin/agentgate',
				runUpdate: async () => {
					updates++
				},
				runReload: async ({ targetRev }) => {
					reloads.push(targetRev)
					return true
				}
			}
		})
		try {
			const page = await fetch(`http://127.0.0.1:${synced.port}/`)
			expect(page.status).toBe(200)
			const etag = page.headers.get('etag')!
			await synced.server.selfUpdater?.waitIdle()
			expect(updates).toBe(1)
			expect(reloads).toEqual([])

			// 304 on / still checks rev and debounces update.
			writeFileSync(join(syncedDir, REV_FILE), 'rev-b\n')
			const cached = await fetch(`http://127.0.0.1:${synced.port}/`, { headers: { 'if-none-match': etag } })
			expect(cached.status).toBe(304)
			await synced.server.selfUpdater?.waitIdle()
			expect(updates).toBe(1)
			expect(reloads).toEqual(['rev-b'])

			// After 60s, /health kicks off update again and catches an already-changed rev.
			clock += 60_000
			writeFileSync(join(syncedDir, REV_FILE), 'rev-c\n')
			const health = await fetch(`http://127.0.0.1:${synced.port}/health`)
			expect(health.status).toBe(200)
			await synced.server.selfUpdater?.waitIdle()
			expect(reloads).toEqual(['rev-b', 'rev-c'])
		} finally {
			synced.close()
		}
	})

	test('real server restarts onto new code after atomic rename(temp, dir) updates .agentgate-rev', async () => {
		const root = makeDir('factory-e2e-')
		const home = join(root, 'home')
		const skillDir = join(root, 'skill')
		const stagedDir = join(root, 'skill-new')
		const oldDir = join(root, 'skill-old')
		const port = freePort()
		const linuxSystemd =
			process.platform === 'linux' &&
			Bun.spawnSync(['systemctl', '--user', 'show-environment'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0

		cpSync(SKILL_DIR, skillDir, { recursive: true })
		writeFileSync(join(skillDir, REV_FILE), 'rev-1\n')

		const env = {
			...process.env,
			FACTORY_HOME: home,
			FACTORY_PORT: String(port),
			FACTORY_T3_EVENTS: '0'
		}
		delete env.FACTORY_VERSION

		const readHealth = async () => {
			try {
				const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
				return res.ok ? ((await res.json()) as { version: string; pid: number }) : null
			} catch {
				return null
			}
		}

		const proc = Bun.spawn([process.execPath, join(skillDir, 'app', 'cli.ts'), 'serve'], {
			cwd: skillDir,
			env,
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore'
		})

		try {
			const startUntil = Date.now() + 8000
			let first = await readHealth()
			while (!first && Date.now() < startUntil) {
				await Bun.sleep(100)
				first = await readHealth()
			}
			expect(first).toBeTruthy()

			// Prepare updated skill copy with changed app code + new .agentgate-rev, then swap via rename.
			cpSync(skillDir, stagedDir, { recursive: true })
			const pagePath = join(stagedDir, 'app', 'page.html')
			writeFileSync(pagePath, `${readFileSync(pagePath, 'utf8')}\n<!-- synced-rev-2 -->\n`)
			writeFileSync(join(stagedDir, REV_FILE), 'rev-2\n')
			renameSync(skillDir, oldDir)
			renameSync(stagedDir, skillDir)

			// Trigger immediate rev check via /health, then wait for replacement server with new version and PID.
			const reloadUntil = Date.now() + 15_000
			let after = await readHealth()
			while ((!after || after.version === first!.version) && Date.now() < reloadUntil) {
				await Bun.sleep(150)
				after = await readHealth()
			}
			expect(after).toBeTruthy()
			expect(after!.version).not.toBe(first!.version)
			expect(after!.pid).not.toBe(first!.pid)
		} finally {
			await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			}).catch(() => {})
			try {
				proc.kill()
			} catch {
				// Already replaced.
			}
			if (linuxSystemd) {
				Bun.spawnSync(['systemctl', '--user', 'stop', `factory-${port}`], { stdout: 'ignore', stderr: 'ignore' })
			}
		}
	}, 25_000)
})

describe('page.html embedded SSE transport', () => {
	const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')

	function loadConnectHarness({ embed, protocol }: { embed: boolean; protocol: string }) {
		const start = html.indexOf('function notifyHostState()')
		const end = html.indexOf('const overviewSheet =')
		expect(start).toBeGreaterThan(-1)
		expect(end).toBeGreaterThan(start)

		// Extract only the connection/state section from page.html so tests execute the real code.
		const section = html.slice(start, end)
		const notifySlice = section.slice(0, section.indexOf('/** Reads the board and says whether it changed.'))
		const varsSlice = section.slice(section.indexOf('let sseTimer'), section.indexOf('async function flushLiveUpdate'))
		const connectSlice = section.slice(section.indexOf('function connectLongPoll()'))

		const posted: Record<string, unknown>[] = []
		const sources: {
			url: string
			onopen: (() => void) | null
			onerror: (() => void) | null
			listeners: Map<string, ((e: { data: string }) => void)[]>
			addEventListener: (name: string, fn: (e: { data: string }) => void) => void
		}[] = []
		const apiCalls: { method: string; path: string }[] = []
		const flushCalls: boolean[] = []
		const timers: Timer[] = []

		class FakeEventSource {
			url: string
			onopen: (() => void) | null = null
			onerror: (() => void) | null = null
			listeners = new Map<string, ((e: { data: string }) => void)[]>()
			constructor(url: string) {
				this.url = url
				sources.push(this)
			}
			addEventListener(name: string, fn: (e: { data: string }) => void) {
				const list = this.listeners.get(name) ?? []
				list.push(fn)
				this.listeners.set(name, list)
			}
		}

		const parentWindow = {
			postMessage(msg: Record<string, unknown>) {
				posted.push(msg)
			}
		}
		const sandbox: Record<string, unknown> = {
			EMBED: embed,
			location: { protocol, hash: '#/' },
			window: { parent: parentWindow },
			postParent: (msg: Record<string, unknown>) => {
				if (embed) parentWindow.postMessage(msg)
			},
			route: () => ({ page: 'board', id: null, tab: null }),
			board: { open: 2, needsYou: 1, needsByRepo: { 'acme/api': 1 } },
			knownRepoList: () => ['acme/api'],
			repoScope: '',
			currentIssueData: null,
			sseConnected: false,
			drawSidebar: () => {},
			invalidateForEvent: () => {},
			flushLiveUpdate: async (forceAll = false) => {
				flushCalls.push(forceAll)
			},
			api: async (method: string, path: string) => {
				apiCalls.push({ method, path })
				return { seq: 1, events: [] }
			},
			EventSource: FakeEventSource,
			setTimeout: (fn: () => void, ms: number) => {
				const t = setTimeout(fn, ms)
				timers.push(t)
				return t
			},
			clearTimeout
		}
		vm.createContext(sandbox)
		vm.runInContext(`${notifySlice}\n${varsSlice}\n${connectSlice}`, sandbox)
		return {
			connect: sandbox.connect as () => void,
			posted,
			sources,
			apiCalls,
			flushCalls,
			cleanup: () => {
				for (const t of timers) clearTimeout(t)
			}
		}
	}

	for (const protocol of ['http:', 'https:']) {
		test(`uses EventSource('/api/stream') in embedded mode over ${protocol} and notifies host on open/error`, () => {
			const h = loadConnectHarness({ embed: true, protocol })
			try {
				h.connect()
				expect(h.sources).toHaveLength(1)
				expect(h.sources[0]!.url).toBe('/api/stream')
				expect(h.apiCalls).toHaveLength(0)

				// Initial open reports connected: true.
				h.sources[0]!.onopen!()
				expect(h.posted.at(-1)).toMatchObject({ type: 'factory:state', connected: true, open: 2, needsYou: 1 })
				expect(h.flushCalls).toEqual([])

				// Disconnect / server restart reports connected: false so host shows Reconnecting badge.
				h.sources[0]!.onerror!()
				expect(h.posted.at(-1)).toMatchObject({ type: 'factory:state', connected: false })

				// Reconnect reports connected: true again and forces a full refresh.
				h.sources[0]!.onopen!()
				expect(h.posted.at(-1)).toMatchObject({ type: 'factory:state', connected: true })
				expect(h.flushCalls).toEqual([true])
			} finally {
				h.cleanup()
			}
		})
	}

	test('keeps connectLongPoll() for non-HTTP embedded schemes such as factory:', async () => {
		const h = loadConnectHarness({ embed: true, protocol: 'factory:' })
		try {
			h.connect()
			await Bun.sleep(10)
			expect(h.sources).toHaveLength(0)
			expect(h.apiCalls[0]).toEqual({ method: 'GET', path: '/api/changes?after=0&wait=0' })
			expect(h.posted.at(-1)).toMatchObject({ type: 'factory:state', connected: true })
		} finally {
			h.cleanup()
		}
	})

	test('non-embedded http: uses EventSource without posting to parent', () => {
		const h = loadConnectHarness({ embed: false, protocol: 'http:' })
		try {
			h.connect()
			expect(h.sources).toHaveLength(1)
			expect(h.sources[0]!.url).toBe('/api/stream')
			h.sources[0]!.onopen!()
			h.sources[0]!.onerror!()
			expect(h.posted).toHaveLength(0)
		} finally {
			h.cleanup()
		}
	})
})
