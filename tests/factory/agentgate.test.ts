import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'
import { readAgentgateHealth } from '../../.claude/skills/factory/app/agentgate.ts'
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

// The shape agentgate 0.55 (apiVersion 5) serves, with secrets beside the fields the reader keeps.
const STATUS = {
	apiVersion: 5,
	daemon: { version: '0.55.0-test', token: 'secret-daemon-token-do-not-leak' },
	accounts: [{ provider: 'provider-a', email: 'synthetic-hidden@example.invalid', apiKey: ['sk', 'synthetic-secret-never-return'].join('-') }],
	shellVars: { vars: { SECRET_VAR: 'top-secret-value' }, setup: true },
	nodes: [
		{ id: 'node-west-1', url: 'http://10.0.0.2:7878', alwaysOn: true, online: false },
		{ id: 'laptop-ephemeral', alwaysOn: false, online: false },
		{ id: 'node-east-1', alwaysOn: true, online: true }
	]
}

const serving = (body: unknown) => async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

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

	test('keeps the daemon version and an alert per offline always-on node, and nothing else from the reply', async () => {
		const health = await readAgentgateHealth(serving(STATUS))
		expect(health).toMatchObject({ reachable: true, version: '0.55.0-test', providers: [] })
		expect(health!.alerts).toEqual([
			{ severity: 'bad', kind: 'node', title: 'Always-on node offline: node-west-1', detail: 'Node is unreachable from Agentgate.', command: 'agentgate nodes' }
		])

		const serialized = JSON.stringify(health)
		for (const secret of ['secret-daemon-token', 'sk-synthetic-secret', 'top-secret-value', 'example.invalid']) expect(serialized).not.toContain(secret)
	})

	test('returns null cleanly when unreachable or answering an error, and GET /api/cockpit has zero error banners', async () => {
		expect(
			await readAgentgateHealth(async () => {
				throw new Error('ECONNREFUSED')
			})
		).toBeNull()
		expect(await readAgentgateHealth(async () => new Response('nope', { status: 503 }))).toBeNull()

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
		const shown = pillModel(await readAgentgateHealth(serving(STATUS)))
		expect(shown).toMatchObject({ tone: 'bad', count: 1 })
	})
})
