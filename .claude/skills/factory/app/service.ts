// Keeps the service up across reboots: a systemd user unit on Linux, a launchd agent on macOS.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { sh } from './env.ts'

export const UNIT = 'factory'
const LABEL = 'dev.factory.service'

export const unitPath = () =>
	join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', `${UNIT}.service`)
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)

export const unitInstalled = () => existsSync(process.platform === 'darwin' ? plistPath() : unitPath())

function cleanLine(value: string, label: string) {
	if (/[\r\n]/.test(value)) throw new Error(`${label} cannot contain line breaks`)
	return value
}
const quote = (value: string) =>
	`"${cleanLine(value, 'systemd value').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
const unitPathValue = (value: string) => cleanLine(value, 'systemd path').replaceAll('%', '%%')
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function renderUnit(command: string[], env: Record<string, string>, log: string) {
	const safeLog = unitPathValue(log)
	return [
		'[Unit]',
		'Description=Factory service: the live board for T3 Code factory threads',
		'',
		'[Service]',
		`ExecStart=${command.map(quote).join(' ')}`,
		...Object.entries(env).map(([key, value]) => `Environment=${quote(`${cleanLine(key, 'env key')}=${value}`)}`),
		`StandardOutput=append:${safeLog}`,
		`StandardError=append:${safeLog}`,
		'Restart=always',
		'RestartSec=1',
		'',
		'[Install]',
		'WantedBy=default.target',
		''
	].join('\n')
}

export function renderPlist(command: string[], env: Record<string, string>, log: string) {
	const strings = (values: string[]) => values.map((value) => `\t\t<string>${xml(value)}</string>`).join('\n')
	const vars = Object.entries(env)
		.map(([key, value]) => `\t\t<key>${xml(key)}</key>\n\t\t<string>${xml(value)}</string>`)
		.join('\n')
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${strings(command)}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
${vars}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${xml(log)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
</dict>
</plist>
`
}

function must(args: string[]) {
	const result = sh(args)
	if (!result.ok) throw new Error(`${args.join(' ')}: ${result.err || result.out}`)
	return result
}

export function install(command: string[], env: Record<string, string>, log: string, transientUnit: string) {
	const warnings: string[] = []
	if (process.platform === 'darwin') {
		mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
		const plist = plistPath()
		writeFileSync(plist, renderPlist(command, env, log), { mode: 0o600 })
		chmodSync(plist, 0o600)
		sh(['launchctl', 'unload', plist])
		must(['launchctl', 'load', '-w', plist])
		return { installed: plist, warnings }
	}
	mkdirSync(join(unitPath(), '..'), { recursive: true })
	const unitFile = unitPath()
	writeFileSync(unitFile, renderUnit(command, env, log), { mode: 0o600 })
	chmodSync(unitFile, 0o600)
	must(['systemctl', '--user', 'daemon-reload'])
	sh(['systemctl', '--user', 'stop', transientUnit])
	must(['systemctl', '--user', 'enable', UNIT])
	must(['systemctl', '--user', 'restart', UNIT])
	const user = process.env.USER || (() => {
		try {
			return userInfo().username
		} catch {
			return ''
		}
	})()
	if (user) {
		const linger = sh(['loginctl', 'show-user', user, '-p', 'Linger'])
		if (linger.out !== 'Linger=yes') {
			warnings.push(`Linger is off, so the unit starts only when you log in. Turn it on with: loginctl enable-linger ${user}`)
		}
	}
	return { installed: unitFile, warnings }
}

export function uninstall() {
	if (process.platform === 'darwin') {
		sh(['launchctl', 'unload', '-w', plistPath()])
		rmSync(plistPath(), { force: true })
		return { removed: plistPath() }
	}
	sh(['systemctl', '--user', 'disable', '--now', UNIT])
	rmSync(unitPath(), { force: true })
	sh(['systemctl', '--user', 'daemon-reload'])
	return { removed: unitPath() }
}
