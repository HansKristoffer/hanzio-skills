import { afterEach, describe, expect, test } from 'bun:test'
import { setup, type Harness } from './fixtures/harness.ts'
import {
	botLoginsForScope,
	DEFAULT_COCKPIT_CONFIG,
	formatScope,
	isValidTimezone,
	normalizeCockpitConfig,
	normalizeWorkspaces,
	parseScope,
	scopeRepos,
	scoreExcludedReposForScope,
	teamsForScope,
	validateCockpitConfigPatch,
	validateNewWorkspace,
	validateNewWorkspaceTeam,
	validateWorkspacePatch,
	validateWorkspaceTeamPatch,
	workspacesForScope,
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
		expect(patched.scoreExcludedRepos).toBeUndefined()
		expect(patched.botLogins).toBeUndefined()

		const withExclusions = validateWorkspacePatch(
			{ scoreExcludedRepos: ['Acme/Auto-Docs', 'acme/auto-docs'], botLogins: ['@DocsBot', 'release-pat', 'docsbot'] },
			patched,
			[patched]
		)
		expect(withExclusions.scoreExcludedRepos).toEqual(['acme/auto-docs'])
		expect(withExclusions.botLogins).toEqual(['docsbot', 'release-pat'])
		expect([...scoreExcludedReposForScope({ kind: 'workspace', id: withExclusions.id }, [withExclusions])]).toEqual(['acme/auto-docs'])
		expect([...scoreExcludedReposForScope({ kind: 'all' }, [withExclusions])]).toEqual(['acme/auto-docs'])
		// Explicit single-repo selection keeps that repo inspectable instead of excluding it
		expect([...scoreExcludedReposForScope({ kind: 'repo', repo: 'acme/auto-docs' }, [withExclusions])]).toEqual([])
		expect([...botLoginsForScope({ kind: 'workspace', id: withExclusions.id }, [withExclusions])]).toEqual(['docsbot', 'release-pat'])
		expect(() => validateNewWorkspace({ name: 'BadExcl', scoreExcludedRepos: ['not-a-slug'] }, [])).toThrow(WorkspaceValidationError)
		expect(() => validateNewWorkspace({ name: 'BadBot', botLogins: ['bad login!'] }, [])).toThrow(WorkspaceValidationError)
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

		const withCoord = validateCockpitConfigPatch({ coordinatorThreadId: 'th-pa-1' }, DEFAULT_COCKPIT_CONFIG)
		expect(withCoord.coordinatorThreadId).toBe('th-pa-1')
		expect(validateCockpitConfigPatch({ coordinatorThreadId: null }, withCoord).coordinatorThreadId).toBeNull()
		expect(() => validateCockpitConfigPatch({ coordinatorThreadId: 'has spaces' }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)
		expect(() => validateCockpitConfigPatch({ coordinatorThreadId: 123 }, DEFAULT_COCKPIT_CONFIG)).toThrow(WorkspaceValidationError)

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
		const quickList = await h.call('POST', '/api/workspaces', { name: 'Globex Core', repos: ['globex/backend', 'globex/web'] })
		expect(quickList.status).toBe(201)
		expect(quickList.body.name).toBe('Globex Core')
		expect(quickList.body.repos).toEqual(['globex/backend', 'globex/web'])
		expect(quickList.body.teams).toEqual([])
		expect(quickList.body.linearTeams).toEqual([])
		expect(quickList.body.requireReviewToMerge).toBe(true)
	})

	test('teams live under workspaces: per-workspace uniqueness, scope resolution, move between workspaces, and cascade delete', async () => {
		const tm1 = validateNewWorkspaceTeam({ name: 'Platform', logins: ['@Alice', 'bob'] }, [])
		expect(tm1.id).toMatch(/^tm_[0-9a-f]{8}$/)
		expect(tm1.logins).toEqual(['alice', 'bob'])
		expect(() => validateNewWorkspaceTeam({ name: 'platform', logins: ['carol'] }, [tm1])).toThrow(WorkspaceValidationError)
		const tm1Patched = validateWorkspaceTeamPatch({ name: 'Core Platform', logins: ['alice'] }, tm1, [tm1])
		expect(tm1Patched.name).toBe('Core Platform')
		expect(tm1Patched.logins).toEqual(['alice'])

		const wsA = validateNewWorkspace({ name: 'Acme', repos: ['acme/web', 'acme/api'], teams: [{ name: 'Platform', logins: ['alice', 'bob'] }] }, [])
		const wsB = validateNewWorkspace({ name: 'Beta', repos: ['beta/app'], teams: [{ name: 'Platform', logins: ['sam'] }] }, [wsA])
		expect(workspacesForScope(parseScope(`ws:${wsA.id}`), [wsA, wsB]).map((w) => w.name)).toEqual(['Acme'])
		expect(workspacesForScope(parseScope('acme/api'), [wsA, wsB]).map((w) => w.name)).toEqual(['Acme'])
		expect(teamsForScope(parseScope('acme/api'), [wsA, wsB]).map((t) => `${t.workspaceName}/${t.name}`)).toEqual(['Acme/Platform'])
		expect(teamsForScope(parseScope(''), [wsA, wsB]).map((t) => `${t.workspaceName}/${t.name}`)).toEqual(['Acme/Platform', 'Beta/Platform'])

		h = setup()
		const a = await h.call('POST', '/api/workspaces', { name: 'Acme', repos: ['acme/web', 'acme/api'] })
		const b = await h.call('POST', '/api/workspaces', { name: 'Beta', repos: ['beta/app'] })
		expect(a.status).toBe(201)
		expect(b.status).toBe(201)

		// Same team name is allowed in two different workspaces, rejected in the same workspace
		const aPlat = await h.call('POST', `/api/workspaces/${a.body.id}/teams`, { name: 'Platform', logins: ['@Alice', 'bob'] })
		expect(aPlat.status).toBe(201)
		expect(aPlat.body.workspaceId).toBe(a.body.id)
		expect(aPlat.body.workspaceName).toBe('Acme')
		expect((await h.call('POST', `/api/workspaces/${a.body.id}/teams`, { name: 'platform', logins: ['carol'] })).status).toBe(400)

		const bPlat = await h.call('POST', `/api/workspaces/${b.body.id}/teams`, { name: 'Platform', logins: ['sam'] })
		expect(bPlat.status).toBe(201)
		expect(bPlat.body.workspaceName).toBe('Beta')

		const aProd = await h.call('POST', '/api/teams', { workspaceId: a.body.id, name: 'Product', logins: ['carol'] })
		expect(aProd.status).toBe(201)
		expect(aProd.body.workspaceId).toBe(a.body.id)

		// Move Product from Acme -> Beta via PUT /api/teams/:id
		const moved = await h.call('PUT', `/api/teams/${aProd.body.id}`, { workspaceId: b.body.id, name: 'Product Core', logins: ['carol', 'dave'] })
		expect(moved.status).toBe(200)
		expect(moved.body.workspaceId).toBe(b.body.id)
		expect(moved.body.workspaceName).toBe('Beta')

		h.restart()
		const wsList = await h.call('GET', '/api/workspaces')
		expect(wsList.status).toBe(200)
		const acmeAfter = wsList.body.workspaces.find((w: any) => w.id === a.body.id)
		const betaAfter = wsList.body.workspaces.find((w: any) => w.id === b.body.id)
		expect(acmeAfter.teams.map((t: any) => t.name)).toEqual(['Platform'])
		expect(betaAfter.teams.map((t: any) => t.name)).toEqual(['Platform', 'Product Core'])

		// Deleting Beta cascades its teams
		expect((await h.call('DELETE', `/api/workspaces/${b.body.id}`)).status).toBe(200)
		const remaining = await h.call('GET', '/api/teams')
		expect(remaining.body.teams.map((t: any) => `${t.workspaceName}/${t.name}`)).toEqual(['Acme/Platform'])
	})
})
