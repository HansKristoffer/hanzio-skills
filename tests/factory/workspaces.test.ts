import { afterEach, describe, expect, test } from 'bun:test'
import { setup, type Harness } from './fixtures/harness.ts'
import {
	DEFAULT_COCKPIT_CONFIG,
	formatScope,
	isValidTimezone,
	normalizeCockpitConfig,
	normalizeWorkspaces,
	parseScope,
	scopeRepos,
	validateCockpitConfigPatch,
	validateNewWorkspace,
	validateWorkspacePatch,
	WorkspaceValidationError
} from '../../.claude/skills/factory/app/workspaces.ts'

describe('workspaces pure validation and scope helpers', () => {
	test('parseScope and formatScope preserve raw owner/name alongside ws:<id> and multi-repo lists', () => {
		expect(parseScope('')).toEqual({ kind: 'all' })
		expect(parseScope(null)).toEqual({ kind: 'all' })
		expect(parseScope('Acme/API')).toEqual({ kind: 'repo', repo: 'acme/api' })
		expect(parseScope('ws:ws_1234abcd')).toEqual({ kind: 'workspace', id: 'ws_1234abcd' })
		expect(parseScope('ws:')).toEqual({ kind: 'all' })
		expect(parseScope('Acme/Web, acme/api, ACME/WEB')).toEqual({ kind: 'repos', repos: ['acme/api', 'acme/web'] })
		expect(parseScope('acme/api, acme/api')).toEqual({ kind: 'repo', repo: 'acme/api' })
		expect(parseScope('acme/api,not-a-slug')).toEqual({ kind: 'all' })
		expect(parseScope(',,,')).toEqual({ kind: 'all' })

		expect(formatScope({ kind: 'all' })).toBe('')
		expect(formatScope({ kind: 'repo', repo: 'Acme/API' })).toBe('acme/api')
		expect(formatScope({ kind: 'repos', repos: ['Acme/Web', 'acme/api', 'acme/web'] })).toBe('acme/api,acme/web')
		expect(formatScope({ kind: 'workspace', id: 'ws_1234abcd' })).toBe('ws:ws_1234abcd')

		expect([...(scopeRepos({ kind: 'repos', repos: ['Acme/Web', 'acme/api'] }, []) ?? [])]).toEqual(['acme/web', 'acme/api'])
	})

	test('validateNewWorkspace and validateWorkspacePatch normalize slugs, team keys, and reject invalid fields', () => {
		const created = validateNewWorkspace(
			{
				name: '  Core Product  ',
				repos: ['Acme/App', 'acme/api', 'acme/app'],
				linearTeams: ['team', 'CORE', 'team'],
				linearOrg: 'AcmeOrg',
				requireLinearOnPr: true,
				requireReviewToMerge: false,
				standupTime: '09:30',
				standupTimezone: 'Europe/Copenhagen'
			},
			[]
		)
		expect(created.id).toMatch(/^ws_[0-9a-f]{8}$/)
		expect(created.name).toBe('Core Product')
		expect(created.repos).toEqual(['acme/app', 'acme/api'])
		expect(created.linearTeams).toEqual(['TEAM', 'CORE'])
		expect(created.linearOrg).toBe('acmeorg')
		expect(created.requireLinearOnPr).toBe(true)
		expect(created.requireReviewToMerge).toBe(false)
		expect(created.standupTime).toBe('09:30')
		expect(created.standupTimezone).toBe('Europe/Copenhagen')

		const repos = scopeRepos({ kind: 'workspace', id: created.id }, [created])
		expect([...(repos ?? [])]).toEqual(['acme/app', 'acme/api'])

		expect(() => validateNewWorkspace({ name: 'core product' }, [created])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', repos: ['not-a-slug'] }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', linearTeams: ['bad team!'] }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', standupTime: '25:00' }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', standupTimezone: 'Mars/Phobos' }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', agentgateUrl: 'http://evil' }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'Bad', digestCmd: 'sh -c id' }, [])).toThrow(WorkspaceValidationError)

		const patched = validateWorkspacePatch({ name: 'Renamed', linearOrg: '' }, created, [created])
		expect(patched.name).toBe('Renamed')
		expect(patched.linearOrg).toBeUndefined()
		expect(patched.repos).toEqual(['acme/app', 'acme/api'])
	})

	test('validateCockpitConfigPatch enforces bounds and rejects URL or command keys', () => {
		const updated = validateCockpitConfigPatch(
			{
				includeLinkedMachines: false,
				maxThreadReadsPerPass: 20,
				digest: { enabled: true, model: 'claude-haiku-5-5', morningAuto: false, maxItemsPerPass: 10 }
			},
			DEFAULT_COCKPIT_CONFIG
		)
		expect(updated.includeLinkedMachines).toBe(false)
		expect(updated.maxThreadReadsPerPass).toBe(20)
		expect(updated.digest).toEqual({ enabled: true, model: 'claude-haiku-5-5', morningAuto: false, maxItemsPerPass: 10 })

		expect(() => validateCockpitConfigPatch({ maxThreadReadsPerPass: 51 }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ agentgateUrl: 'http://127.0.0.1:7878' }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ digest: { cmd: '/bin/sh' } }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ digest: { maxItemsPerPass: 0 } }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)

		expect(isValidTimezone('Europe/Copenhagen')).toBe(true)
		expect(isValidTimezone('Not/AZone')).toBe(false)
		expect(normalizeWorkspaces('bad')).toEqual([])
		expect(normalizeCockpitConfig('bad')).toEqual(DEFAULT_COCKPIT_CONFIG)
	})

	test('following.push takes off, direct or all; off by default, and a config saved before it reads as off', () => {
		expect(DEFAULT_COCKPIT_CONFIG.following).toEqual({ push: 'off' })
		for (const push of ['off', 'direct', 'all'] as const) {
			expect(validateCockpitConfigPatch({ following: { push } }, DEFAULT_COCKPIT_CONFIG).following).toEqual({ push })
		}
		// Leaving it out of a patch keeps what is there.
		const all = validateCockpitConfigPatch({ following: { push: 'all' } }, DEFAULT_COCKPIT_CONFIG)
		expect(validateCockpitConfigPatch({ maxThreadReadsPerPass: 3 }, all).following).toEqual({ push: 'all' })

		expect(() => validateCockpitConfigPatch({ following: { push: 'loud' } }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ following: { push: true } }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ following: { url: 'http://127.0.0.1' } }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ following: 'all' }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)

		const saved = { includeLinkedMachines: true, maxThreadReadsPerPass: 15, digest: { enabled: false, model: 'claude-haiku-5-5', morningAuto: true, maxItemsPerPass: 12 } }
		expect(normalizeCockpitConfig(saved).following).toEqual({ push: 'off' })
		expect(normalizeCockpitConfig({ ...saved, following: { push: 'loud' } }).following).toEqual({ push: 'off' })
		expect(normalizeCockpitConfig({ ...saved, following: { push: 'direct' } }).following).toEqual({ push: 'direct' })
	})
})

describe('workspaces and cockpit config HTTP routes', () => {
	let h: Harness | null = null
	afterEach(() => {
		h?.close()
		h = null
	})

	test('CRUD persists across restarts, updates /api/board, and rejects invalid payloads with 400', async () => {
		h = setup()
		const initial = await h.call('GET', '/api/workspaces')
		expect(initial.status).toBe(200)
		expect(initial.body.workspaces).toEqual([])
		expect(initial.body.config).toEqual(DEFAULT_COCKPIT_CONFIG)

		const created = await h.call('POST', '/api/workspaces', {
			name: 'Platform',
			repos: ['acme/app', 'acme/api'],
			linearTeams: ['TEAM'],
			requireLinearOnPr: true,
			requireReviewToMerge: true,
			standupTime: '09:40',
			standupTimezone: 'Europe/Copenhagen'
		})
		expect(created.status).toBe(201)
		const id = created.body.id as string
		expect(id).toMatch(/^ws_[0-9a-f]{8}$/)

		const badUrl = await h.call('POST', '/api/workspaces', { name: 'Evil', agentgateUrl: 'http://169.254.169.254' })
		expect(badUrl.status).toBe(400)

		const badCfg = await h.call('PUT', '/api/cockpit/config', { digestCmd: 'echo nope' })
		expect(badCfg.status).toBe(400)

		const cfgRes = await h.call('PUT', '/api/cockpit/config', { maxThreadReadsPerPass: 10 })
		expect(cfgRes.status).toBe(200)
		expect(cfgRes.body.maxThreadReadsPerPass).toBe(10)

		const updated = await h.call('PUT', `/api/workspaces/${id}`, { name: 'Platform Core', requireReviewToMerge: false })
		expect(updated.status).toBe(200)
		expect(updated.body.name).toBe('Platform Core')
		expect(updated.body.requireReviewToMerge).toBe(false)

		const board = await h.call('GET', '/api/board')
		expect(board.status).toBe(200)
		expect(board.body.workspaces).toHaveLength(1)
		expect(board.body.workspaces[0].name).toBe('Platform Core')

		// Survives server restart via SQLite settings.
		h.restart()
		const afterRestart = await h.call('GET', '/api/workspaces')
		expect(afterRestart.status).toBe(200)
		expect(afterRestart.body.workspaces).toHaveLength(1)
		expect(afterRestart.body.workspaces[0].id).toBe(id)
		expect(afterRestart.body.config.maxThreadReadsPerPass).toBe(10)

		const deleted = await h.call('DELETE', `/api/workspaces/${id}`)
		expect(deleted.status).toBe(200)
		expect((await h.call('GET', '/api/workspaces')).body.workspaces).toEqual([])
		expect((await h.call('DELETE', `/api/workspaces/${id}`)).status).toBe(404)

		// Minimal saved list payload (name + repos) works with sensible defaults.
		const quickList = await h.call('POST', '/api/workspaces', { name: 'Kanpla Core', repos: ['kanpla/backend', 'kanpla/kanpla'] })
		expect(quickList.status).toBe(201)
		expect(quickList.body.name).toBe('Kanpla Core')
		expect(quickList.body.repos).toEqual(['kanpla/backend', 'kanpla/kanpla'])
		expect(quickList.body.linearTeams).toEqual([])
		expect(quickList.body.requireReviewToMerge).toBe(true)
	})
})
