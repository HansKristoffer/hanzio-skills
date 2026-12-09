import { describe, expect, test } from 'bun:test'
import { allElements, type FakeElement, loadPage } from './fixtures/page.ts'

function loadHelpers(opts: { embed?: boolean; initialScope?: string; workspaces?: unknown[]; repos?: string[]; issues?: unknown[] } = {}) {
	const page = loadPage({ hash: '#/board', search: opts.embed ? '?embed=1' : '', storage: { 'factory-repo-scope': opts.initialScope ?? '' } })
	const issues = opts.issues ?? []
	page.window.__testBoard = {
		open: issues.length,
		needsYou: issues.filter((i: any) => i.needsYou).length,
		needsByRepo: {},
		repos: opts.repos ?? ['acme/app', 'acme/api', 'acme/other'],
		workspaces: opts.workspaces ?? [],
		issues,
		done: []
	}
	page.run('board = __testBoard; workspacesMeta = { ...workspacesMeta, workspaces: board.workspaces }; scopeMenuOpen = true')
	const stored = page.window.localStorage.map as Map<string, string>
	stored.delete('factory-repo-scope')
	const embedBar = page.document.getElementById('embed-ws-bar') as FakeElement
	return { ctx: page.window, page, stored, posted: page.posted, embedBar }
}

describe('page.html workspace scope helpers', () => {
	const ws = { id: 'ws_a1b2c3d4', name: 'Core Team', repos: ['acme/app', 'acme/api'] }

	test('inScope filters by workspace repos, multi-repo selections, and raw repo slugs', () => {
		const { ctx } = loadHelpers({ initialScope: 'ws:ws_a1b2c3d4', workspaces: [ws] })
		expect(ctx.inScope({ repo: 'acme/app' })).toBe(true)
		expect(ctx.inScope({ repo: 'acme/api' })).toBe(true)
		expect(ctx.inScope({ repo: 'acme/other' })).toBe(false)
		expect(ctx.inScope({ repo: 'acme/other' }, 'acme/other')).toBe(true)
		expect(ctx.inScope({ repo: 'acme/app' }, 'acme/api,acme/app')).toBe(true)
		expect(ctx.inScope({ repo: 'acme/api' }, 'acme/api,acme/app')).toBe(true)
		expect(ctx.inScope({ repo: 'acme/other' }, 'acme/api,acme/app')).toBe(false)
		expect(ctx.inScope({ repo: 'acme/other' }, '')).toBe(true)
	})

	test('buildSidebarContent retains valid ws:<id> scope instead of resetting it to empty', () => {
		const { ctx, page, stored } = loadHelpers({
			initialScope: 'ws:ws_a1b2c3d4',
			workspaces: [ws],
			issues: [
				{ repo: 'acme/app', needsYou: true },
				{ repo: 'acme/other', needsYou: true }
			]
		})
		const nodes = ctx.buildSidebarContent(null, false) as FakeElement[]
		expect(page.run('repoScope')).toBe('ws:ws_a1b2c3d4')
		expect(stored.has('factory-repo-scope')).toBe(false)
		const text = nodes.map((n) => n.textContent).join(' ')
		expect(text).toContain('Core Team')
		expect(text).toContain('Saved lists')
	})

	test('multi-repo selection toggles checkboxes, keeps menu open, formats labels, and shows save form', () => {
		const { ctx, page, stored } = loadHelpers({
			initialScope: 'acme/app',
			repos: ['acme/api', 'acme/app', 'acme/other', 'acme/web'],
			workspaces: []
		})
		// Toggle second repo -> combines into sorted comma-separated scope and keeps dropdown open.
		ctx.toggleScopeRepo('acme/api')
		expect(page.run('repoScope')).toBe('acme/api,acme/app')
		expect(page.run('scopeMenuOpen')).toBe(true)
		expect(stored.get('factory-repo-scope')).toBe('acme/api,acme/app')
		expect(ctx.scopeLabel('acme/api,acme/app')).toBe('api, app')

		// Toggle third repo -> label becomes "3 repos".
		ctx.toggleScopeRepo('acme/web')
		expect(page.run('repoScope')).toBe('acme/api,acme/app,acme/web')
		expect(ctx.scopeLabel('acme/api,acme/app,acme/web')).toBe('3 repos')

		const nodes = ctx.buildSidebarContent(null, false) as FakeElement[]
		const all = nodes.flatMap((n) => allElements(n))
		const saveInput = all.find((el) => el.className.includes('scope-save-inp'))
		expect(saveInput).toBeTruthy()
		expect(saveInput?.getAttribute('placeholder')).toBe('Save 3 repos as list...')
		const checkedBoxes = all.filter((el) => el.className.includes('scope-chk') && el.getAttribute('aria-checked') === 'true')
		expect(checkedBoxes).toHaveLength(3)

		// Unchecking down to 1 repo collapses back to single repo slug; unchecking last returns to All repos.
		ctx.toggleScopeRepo('acme/api')
		ctx.toggleScopeRepo('acme/web')
		expect(page.run('repoScope')).toBe('acme/app')
		ctx.toggleScopeRepo('acme/app')
		expect(page.run('repoScope')).toBe('')
	})

	test('toggling a checkbox while a saved list is active expands its repos into an editable selection', () => {
		const { ctx, page } = loadHelpers({
			initialScope: 'ws:ws_a1b2c3d4',
			repos: ['acme/api', 'acme/app', 'acme/other'],
			workspaces: [ws]
		})
		ctx.toggleScopeRepo('acme/other')
		expect(page.run('repoScope')).toBe('acme/api,acme/app,acme/other')
		expect(page.run('scopeMenuOpen')).toBe(true)
	})

	test('saveScopeList creates a workspace and activates it; deleteScopeList removes it and keeps its repos selected', async () => {
		const { ctx, page } = loadHelpers({
			initialScope: 'acme/api,acme/app',
			repos: ['acme/api', 'acme/app', 'acme/other'],
			workspaces: []
		})
		const calls: { method: string; url: string; body?: unknown }[] = []
		page.window.api = async (method: string, url: string, body?: unknown) => {
			calls.push({ method, url, body })
			if (method === 'POST' && url === '/api/workspaces') {
				return { id: 'ws_11223344', name: (body as any).name, repos: (body as any).repos, linearTeams: [] }
			}
			if (method === 'DELETE' && url === '/api/workspaces/ws_11223344') {
				return { ok: true }
			}
			return {}
		}

		const ok = await ctx.saveScopeList('Backend Pair', ['acme/app', 'acme/api'])
		expect(ok).toBe(true)
		expect(calls[0]).toEqual({ method: 'POST', url: '/api/workspaces', body: { name: 'Backend Pair', repos: ['acme/api', 'acme/app'] } })
		expect(page.run('repoScope')).toBe('ws:ws_11223344')
		expect(page.run('scopeMenuOpen')).toBe(true)
		expect(ctx.scopeLabel('ws:ws_11223344')).toBe('Backend Pair')
		expect(page.run('board.workspaces.length')).toBe(1)

		await ctx.deleteScopeList({ id: 'ws_11223344', name: 'Backend Pair', repos: ['acme/api', 'acme/app'], linearTeams: [] })
		expect(calls[1]).toEqual({ method: 'DELETE', url: '/api/workspaces/ws_11223344', body: undefined })
		expect(page.run('board.workspaces.length')).toBe(0)
		// Deleting the active saved list keeps its repos selected as a multi-repo scope.
		expect(page.run('repoScope')).toBe('acme/api,acme/app')
		expect(page.run('scopeMenuOpen')).toBe(true)
	})

	test('scope dropdown shows live repository filter when more than 6 repositories exist', () => {
		const repos = ['acme/a', 'acme/b', 'acme/c', 'acme/d', 'acme/e', 'acme/f', 'kanpla/backend']
		const { ctx } = loadHelpers({ repos })
		const nodes = ctx.buildSidebarContent(null, false) as FakeElement[]
		const all = nodes.flatMap((n) => allElements(n))
		const search = all.find((el) => el.className.includes('scope-search'))
		expect(search).toBeTruthy()
		search!.value = 'kanpla'
		search!.dispatchEvent({ type: 'input', target: search })
		const list = all.find((el) => el.className.includes('scope-list'))!
		const rows = allElements(list).filter((el) => el.className.includes('scope-repo-row'))
		expect(rows).toHaveLength(1)
		expect(rows[0]!.textContent).toContain('kanpla/backend')
	})

	test('buildSidebarContent does not reset ws:<id> while showing stale session-cached board data', () => {
		const { ctx, page, stored } = loadHelpers({
			initialScope: 'ws:ws_fresh123',
			workspaces: []
		})
		page.run("readSlot('board').dirty = true")
		ctx.buildSidebarContent(null, false)
		expect(page.run('repoScope')).toBe('ws:ws_fresh123')
		expect(stored.has('factory-repo-scope')).toBe(false)
	})

	test('buildSidebarContent resets stale ws:<id> when the workspace was deleted', () => {
		const { ctx, page, stored } = loadHelpers({
			initialScope: 'ws:ws_deadbeef',
			workspaces: [ws]
		})
		ctx.buildSidebarContent(null, false)
		expect(page.run('repoScope')).toBe('')
		expect(stored.get('factory-repo-scope')).toBe('')
	})

	test('notifyHostState posts repoScope empty + workspace id for workspace scope, and raw owner/name for repo scope', () => {
		const wsEnv = loadHelpers({ embed: true, initialScope: 'ws:ws_a1b2c3d4', workspaces: [ws] })
		wsEnv.ctx.notifyHostState()
		expect(wsEnv.posted[0]).toMatchObject({ type: 'factory:state', repoScope: '', workspace: 'ws_a1b2c3d4' })

		const repoEnv = loadHelpers({ embed: true, initialScope: 'acme/api', workspaces: [ws] })
		repoEnv.ctx.notifyHostState()
		expect(repoEnv.posted[0]).toMatchObject({ type: 'factory:state', repoScope: 'acme/api', workspace: null })
	})

	test('drawEmbedWorkspaceBar renders workspace pills only when EMBED is true', () => {
		const nonEmbed = loadHelpers({ embed: false, workspaces: [ws] })
		nonEmbed.ctx.drawEmbedWorkspaceBar()
		expect(nonEmbed.embedBar.hidden).toBe(true)

		const embed = loadHelpers({ embed: true, initialScope: 'ws:ws_a1b2c3d4', workspaces: [ws] })
		embed.ctx.drawEmbedWorkspaceBar()
		expect(embed.embedBar.hidden).toBe(false)
		const pills = allElements(embed.embedBar).filter((el) => el.className.includes('embed-ws-pill'))
		expect(pills.map((p) => p.textContent)).toEqual(['All', 'Core Team'])
		expect(pills[1]!.className).toContain('on')
	})
})
