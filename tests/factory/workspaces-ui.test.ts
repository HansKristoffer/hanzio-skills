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

	test('inScope filters by workspace repos and raw repo slugs', () => {
		const { ctx } = loadHelpers({ initialScope: 'ws:ws_a1b2c3d4', workspaces: [ws] })
		expect(ctx.inScope({ repo: 'acme/app' })).toBe(true)
		expect(ctx.inScope({ repo: 'acme/api' })).toBe(true)
		expect(ctx.inScope({ repo: 'acme/other' })).toBe(false)
		expect(ctx.inScope({ repo: 'acme/other' }, 'acme/other')).toBe(true)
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
		expect(text).toContain('Workspaces')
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
