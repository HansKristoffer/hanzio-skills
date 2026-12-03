import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { parseAgentgateStatus, readAgentgateHealth } from '../../.claude/skills/factory/app/agentgate.ts'
import type { CockpitResponse } from '../../.claude/skills/factory/app/cockpit.ts'
import { fakeT3Server } from './fixtures/fake-t3-server.ts'
import { setup, type Harness } from './fixtures/harness.ts'

function sliceFn(source: string, name: string): string {
	const needle = `function ${name}(`
	const start = source.indexOf(needle)
	if (start < 0) throw new Error(`function ${name} not found`)
	let depth = 0
	let opened = false
	for (let i = start; i < source.length; i++) {
		const ch = source[i]
		if (ch === '{') {
			depth++
			opened = true
		} else if (ch === '}') {
			depth--
			if (opened && depth === 0) return source.slice(start, i + 1)
		}
	}
	throw new Error(`unclosed function ${name}`)
}

const SYNTHETIC_STATUS = {
	daemon: { version: '0.55.0-test', token: 'secret-daemon-token-do-not-leak' },
	providers: [
		{
			provider: 'provider-a',
			remainingPct: 10,
			resetsAt: '2026-12-02T16:00:00Z',
			// Synthetic placeholder value verified not to leak in parseAgentgateStatus output.
			apiKey: ['sk', 'synthetic-secret-never-return'].join('-')
		},
		{
			provider: 'provider-b',
			activeExhausted: true,
			remainingPct: 0,
			loginFailed: true,
			loginError: 'Refresh token expired',
			email: 'synthetic-hidden@example.invalid'
		}
	],
	mcp: [
		{ name: 'mcp-docs', needsLogin: true, accessToken: 'mcp-secret-token' },
		{ name: 'mcp-ok', needsLogin: false }
	],
	shellVars: { restartNeeded: true, env: { SECRET_VAR: 'top-secret-value' } },
	nodes: [
		{ label: 'node-west-1', alwaysOn: true, online: false, lastError: 'Connection refused' },
		{ label: 'laptop-ephemeral', alwaysOn: false, online: false }
	]
}

describe('agentgate: optional health reader and pill', () => {
	let h: Harness | null = null
	let t3: ReturnType<typeof fakeT3Server> | null = null

	afterEach(() => {
		h?.close()
		t3?.stop()
		h = null
		t3 = null
		delete process.env.FACTORY_T3_URL
		delete process.env.FACTORY_AGENTGATE_URL
	})

	test('extracts daemon.version and quota/login/mcp/restart/node alerts from synthetic /api/status without leaking secrets', () => {
		const health = parseAgentgateStatus(SYNTHETIC_STATUS, 1_700_000_000_000)
		expect(health).not.toBeNull()
		expect(health!.reachable).toBe(true)
		expect(health!.version).toBe('0.55.0-test')
		expect(health!.providers).toHaveLength(2)

		const kinds = health!.alerts.map((a) => a.kind).sort()
		expect(kinds).toEqual(['login', 'mcp', 'node', 'quota', 'quota', 'restart'])
		expect(health!.alerts.some((a) => a.title.includes('node-west-1'))).toBe(true)
		// Ephemeral (alwaysOn: false) offline node must NOT alert.
		expect(health!.alerts.some((a) => a.title.includes('laptop-ephemeral'))).toBe(false)

		const serialized = JSON.stringify(health)
		expect(serialized).not.toContain('secret-daemon-token')
		expect(serialized).not.toContain('sk-synthetic-secret')
		expect(serialized).not.toContain('mcp-secret-token')
		expect(serialized).not.toContain('top-secret-value')
		expect(serialized).not.toContain('example.invalid')
	})

	test('returns null cleanly when unreachable or timed out via injectable fetcher, and GET /api/cockpit has zero error banners', async () => {
		const failing = await readAgentgateHealth({
			url: 'http://127.0.0.1:1',
			fetcher: async () => {
				throw new Error('ECONNREFUSED')
			}
		})
		expect(failing).toBeNull()

		const timedOut = await readAgentgateHealth({
			url: 'http://127.0.0.1:7878',
			timeoutMs: 25,
			fetcher: async (_url, init) =>
				await new Promise<Response>((_res, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')))
				})
		})
		expect(timedOut).toBeNull()

		t3 = fakeT3Server({
			onTool(name) {
				if (name === 't3_environment_links') return { local: { environmentId: 'env-local', label: 'Local' }, links: [] }
				if (name === 't3_project_list') return { projects: [] }
				if (name === 't3_thread_list') return { threads: [] }
				return {}
			}
		})
		process.env.FACTORY_T3_URL = t3.url

		h = setup({
			t3Events: false,
			cockpitManualCooldownMs: 0,
			cockpitSnoozeTickMs: 0,
			agentgateFetcher: async () => {
				throw new Error('not installed')
			}
		})
		h.gh.replies({
			user: { out: 'person-0' },
			'cockpit-open': { out: { data: { rateLimit: { cost: 1, remaining: 4800 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-merged': { out: { data: { rateLimit: { cost: 1, remaining: 4799 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-given': { out: { data: { rateLimit: { cost: 1, remaining: 4798 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-mentions': { out: { data: { rateLimit: { cost: 1, remaining: 4797 }, search: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
			'cockpit-reviews-direct': { out: { data: { rateLimit: { cost: 1, remaining: 4796 }, search: { issueCount: 0, nodes: [] } } } }
		})

		await h.call('POST', '/api/cockpit/refresh', { force: true })
		const view = (await h.call('GET', '/api/cockpit')).body as CockpitResponse
		expect(view.sources.agentgate).toBeNull()
		expect(view.sources.github.ok).toBe(true)

		// Verify page.html agentgatePillModel hides pill on null or 0 alerts and renders pill on alerts.
		const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')
		const ctx = vm.createContext({})
		vm.runInContext(sliceFn(html, 'agentgatePillModel'), ctx)
		const pillModel = ctx.agentgatePillModel as (x: unknown) => Record<string, unknown> | null

		expect(pillModel(null)).toBeNull()
		expect(pillModel({ reachable: true, checkedAt: 1, version: '0.55.0', alerts: [], providers: [] })).toBeNull()
		const alerting = parseAgentgateStatus(SYNTHETIC_STATUS, 1)!
		const shown = pillModel(alerting)
		expect(shown).not.toBeNull()
		expect(shown!.tone).toBe('bad')
		expect(shown!.count).toBe(6)
	})
})
