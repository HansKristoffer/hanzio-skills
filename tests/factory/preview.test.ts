import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buncargoFor, devSelection, reach } from '../../.claude/skills/factory/app/preview.ts'
import { FAKE_BUNCARGO, freePort, git, scratchRepo, tempDir } from './fixtures/harness.ts'

test('the installed wrapper runs only for its origin, waits for seed and leaves an adopted session alone', () => {
	const home = tempDir()
	try {
		const { work } = scratchRepo(home)
		const log = join(home, 'calls')
		const config = join(home, '.buncargo/configs/shop/store')
		mkdirSync(config, { recursive: true })
		writeFileSync(join(config, 'dev.config.ts'), '')
		const wrapper = join(config, 'store-buncargo')
		symlinkSync(FAKE_BUNCARGO, wrapper)
		const probe = () => {
			const result = Bun.spawnSync(['bun', '-e', `
				import { buncargoFor, buncargoUp, buncargoDown } from ${JSON.stringify(join(import.meta.dir, '../../.claude/skills/factory/app/preview.ts'))}
				const top = process.cwd(), cmd = buncargoFor(top)
				if (cmd?.waitSeed) {
					if (!buncargoUp(top, 'issue', cmd, []).urls.length) throw Error('no ready app')
					buncargoDown(top, 'issue')
				}
				console.log(JSON.stringify(cmd))
			`], { cwd: work, env: { ...process.env, HOME: home, FACTORY_HOME: home, PATH: config + ':' + process.env.PATH,
				FACTORY_BUNCARGO: '', FAKE_BUNCARGO_LOG: log } })
			if (result.exitCode) throw Error(result.stderr.toString())
			return JSON.parse(result.stdout.toString())
		}
		expect(buncargoFor(work)).toBeNull()
		for (const url of ['git@elsewhere.test:Shop/store.git', 'https://github.com/fork/store', 'https://github.com/Shop/store/extra']) {
			git(work, 'remote', 'set-url', 'origin', url)
			expect(probe()).toBeNull()
		}
		git(work, 'remote', 'set-url', 'origin', 'git@github.com:Shop/store.git')
		writeFileSync(log + '.run', 'borrowed')
		expect(probe()).toEqual({ command: [wrapper], waitSeed: true })
		const calls = readFileSync(log, 'utf8')
		expect(calls).toContain('"dev","--detach","--wait-seed","--json"')
		expect(calls).not.toContain('"stop"')
		writeFileSync(join(work, 'dev.config.ts'), '')
		expect(probe()).toEqual({ command: ['bunx', 'buncargo'], waitSeed: false })
		rmSync(join(work, 'dev.config.ts'))
		git(work, 'remote', 'set-url', 'origin', 'https://github.com/Shop/backend.git')
		const backend = join(home, '.buncargo/configs/shop/backend')
		mkdirSync(backend, { recursive: true })
		writeFileSync(join(backend, 'dev.config.ts'), '')
		expect(probe()).toEqual({ command: ['bunx', 'buncargo'], waitSeed: false })
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

describe('devSelection', () => {
	test('apps win over the settings profile, a profile asked for wins over it, and both at once is refused', () => {
		expect(devSelection({}, '')).toEqual([])
		expect(devSelection({}, 'lite')).toEqual(['--profile=lite'])
		expect(devSelection({ apps: 'admin' }, 'lite')).toEqual(['--apps=admin'])
		expect(devSelection({ profile: 'full' }, 'lite')).toEqual(['--profile=full'])
		expect(() => devSelection({ apps: 'admin', profile: 'full' })).toThrow('--apps or --profile, not both')
	})
})

// 127.0.0.2 stands in for the machine's tailnet address: a loopback address the page treats as another
// host, which a server bound to 127.0.0.1 does not answer and one bound to 0.0.0.0 does. Linux routes all of
// 127/8 to loopback; macOS does not without an alias.
describe.skipIf(process.platform !== 'linux')('reach', () => {
	const PAGE = '127.0.0.2'
	const serve = (hostname: string) => Bun.serve({ port: 0, hostname, fetch: () => new Response('app') })
	const local = serve('127.0.0.1')
	const open = serve('0.0.0.0')
	const dead = freePort()
	afterAll(() => {
		local.stop(true)
		open.stop(true)
	})

	test('an app listening everywhere moves to the page host, with no note', async () => {
		const { urls, notes } = await reach([{ name: 'web', url: `http://localhost:${open.port}/app` }], PAGE)
		expect(urls).toEqual([{ name: 'web', url: `http://${PAGE}:${open.port}/app` }])
		expect(notes).toEqual([])
	})

	test('an app bound to loopback keeps its address, and the note forwards each such port once', async () => {
		const { urls, notes } = await reach(
			[
				{ name: 'admin', url: `http://127.0.0.1:${local.port}` },
				{ name: 'admin again', url: `http://localhost:${local.port}/t` }
			],
			PAGE
		)
		expect(urls).toEqual([
			{ name: 'admin', url: `http://127.0.0.1:${local.port}` },
			{ name: 'admin again', url: `http://localhost:${local.port}/t` }
		])
		expect(notes[0]).toContain('on this machine only')
		expect(notes.at(-1)).toBe(`From another machine, forward first and open the address above: ssh -N -L ${local.port}:127.0.0.1:${local.port} ${PAGE}`)
	})

	test("an address on the page host that only loopback answers is swapped for loopback's", async () => {
		const { urls, notes } = await reach([{ name: 'admin', url: `http://${PAGE}:${local.port}/t` }], PAGE)
		expect(urls).toEqual([{ name: 'admin', url: `http://127.0.0.1:${local.port}/t` }])
		expect(notes.at(-1)).toContain(`-L ${local.port}:127.0.0.1:${local.port}`)
	})

	test('an address nothing answers at stays, with a note; other hosts and a page read here are left alone', async () => {
		const silent = await reach([{ name: 'api', url: `http://localhost:${dead}` }], PAGE)
		expect(silent.urls).toEqual([{ name: 'api', url: `http://localhost:${dead}` }])
		expect(silent.notes).toEqual([`api does not answer at http://localhost:${dead}.`])
		const elsewhere = [{ name: 'shop', url: 'https://admin.example.test/store' }]
		expect(await reach(elsewhere, PAGE)).toEqual({ urls: elsewhere, notes: [] })
		const here = [{ name: 'admin', url: `http://127.0.0.1:${local.port}` }]
		expect(await reach(here, 'localhost')).toEqual({ urls: here, notes: [] })
	})
})
