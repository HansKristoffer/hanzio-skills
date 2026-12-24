import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { sh, startOutside } from '../../.claude/skills/factory/app/env.ts'
import { renderPlist, renderUnit } from '../../.claude/skills/factory/app/service.ts'
import { freePort, setup, tempDir } from './fixtures/harness.ts'

const command = ['/home/me/.bun/bin/bun', '/home/me/.claude/skills/factory/app/cli.ts', 'serve']
const env = { FACTORY_HOME: '/home/me/.local/share/factory', PATH: '/home/me/.bun/bin:/usr/bin' }

test('the systemd unit runs serve with the absolute bun path and restarts it', () => {
	const unit = renderUnit(command, env, '/home/me/.local/share/factory/server.log')
	expect(unit).toContain('ExecStart="/home/me/.bun/bin/bun" "/home/me/.claude/skills/factory/app/cli.ts" "serve"')
	expect(unit).toContain('Environment="PATH=/home/me/.bun/bin:/usr/bin"')
	expect(unit).toContain('Restart=always')
	expect(unit).toContain('WantedBy=default.target')
	expect(unit).toContain('StandardOutput=append:/home/me/.local/share/factory/server.log')
})

test('the launchd agent keeps it alive with the same command', () => {
	const plist = renderPlist(command, env, '/tmp/server.log')
	expect(plist).toContain('<string>/home/me/.bun/bin/bun</string>')
	expect(plist).toContain('<key>KeepAlive</key>\n\t<true/>')
	expect(plist).toContain('<key>FACTORY_HOME</key>')
})

const linuxSystemd =
	process.platform === 'linux' &&
	Bun.spawnSync(['systemctl', '--user', 'show-environment'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0

test.skipIf(!linuxSystemd)('systemd ends a unit a test starts, should the test run be killed first', () => {
	const unit = `factory-${freePort()}`
	const dir = tempDir()
	try {
		startOutside({ unit, command: ['sleep', '60'], env: {}, log: join(dir, 'server.log') })
		expect(sh(['systemctl', '--user', 'show', unit, '-p', 'RuntimeMaxUSec']).out).toBe('RuntimeMaxUSec=15min')
	} finally {
		sh(['systemctl', '--user', 'stop', unit])
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the harness pins one version for its server and the CLIs a test spawns, until the last one closes', async () => {
	const before = process.env.FACTORY_VERSION
	const first = setup()
	const second = setup()
	expect((await first.call('GET', '/health')).body.version).toBe(process.env.FACTORY_VERSION!)
	first.close()
	expect(process.env.FACTORY_VERSION).toBe('test')
	second.close()
	expect(process.env.FACTORY_VERSION).toBe(before)
})
