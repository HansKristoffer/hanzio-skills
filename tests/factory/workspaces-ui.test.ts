import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'

const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')

function slice(from: string, to: string) {
	const start = html.indexOf(from)
	const end = html.indexOf(to, start)
	expect(start).toBeGreaterThan(-1)
	expect(end).toBeGreaterThan(start)
	return html.slice(start, end)
}

class FakeNode {
	childNodes: FakeNode[] = []
	parentNode: FakeNode | null = null
	appendChild(child: FakeNode) {
		if (child instanceof FakeFragment) {
			for (const c of [...child.childNodes]) this.appendChild(c)
			child.childNodes = []
			return child
		}
		child.parentNode?.removeChild(child)
		child.parentNode = this
		this.childNodes.push(child)
		return child
	}
	removeChild(child: FakeNode) {
		this.childNodes = this.childNodes.filter((c) => c !== child)
		child.parentNode = null
	}
	replaceChildren(...nodes: FakeNode[]) {
		for (const c of [...this.childNodes]) this.removeChild(c)
		for (const n of nodes) this.appendChild(n)
	}
	get textContent(): string {
		return this.childNodes.map((c) => c.textContent).join('')
	}
}
class FakeText extends FakeNode {
	constructor(public data: string) {
		super()
	}
	override get textContent() {
		return this.data
	}
}
class FakeFragment extends FakeNode {}
class FakeElement extends FakeNode {
	className = ''
	hidden = false
	attrs = new Map<string, string>()
	listeners = new Map<string, ((e: unknown) => void)[]>()
	constructor(public tagName: string) {
		super()
	}
	setAttribute(name: string, value: string) {
		this.attrs.set(name, value)
		if (name === 'class') this.className = value
	}
	addEventListener(name: string, fn: (e: unknown) => void) {
		const list = this.listeners.get(name) ?? []
		list.push(fn)
		this.listeners.set(name, list)
	}
	queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
		const out: FakeElement[] = []
		const walk = (n: FakeNode) => {
			if (n instanceof FakeElement && pred(n)) out.push(n)
			for (const c of n.childNodes) walk(c)
		}
		walk(this)
		return out
	}
}

function loadHelpers(opts: { embed?: boolean; initialScope?: string; workspaces?: unknown[]; repos?: string[]; issues?: unknown[] } = {}) {
	const stored = new Map<string, string>()
	const posted: unknown[] = []
	const embedBar = new FakeElement('div')
	const ctx: Record<string, unknown> = {
		Node: FakeNode,
		EMBED: opts.embed ?? false,
		repoScope: opts.initialScope ?? '',
		scopeMenuOpen: true,
		sidebarCollapsed: false,
		sseConnected: true,
		themePref: 'system',
		boardVersion: 1,
		renderedIssueShellId: null,
		currentIssueData: null,
		embedWsBarEl: embedBar,
		workspacesMeta: { workspaces: opts.workspaces ?? [] },
		board: {
			open: (opts.issues ?? []).length,
			needsYou: (opts.issues ?? []).filter((i: any) => i.needsYou).length,
			needsByRepo: {},
			repos: opts.repos ?? ['acme/app', 'acme/api', 'acme/other'],
			workspaces: opts.workspaces ?? [],
			issues: opts.issues ?? [],
			done: []
		},
		location: { hash: '#/' },
		document: {
			createElement: (tag: string) => new FakeElement(tag),
			createTextNode: (t: string) => new FakeText(t),
			createDocumentFragment: () => new FakeFragment()
		},
		writeStore: (k: string, v: string) => stored.set(k, v),
		postParent: (msg: unknown) => posted.push(msg),
		repoShort: (r: string) => String(r).split('/').pop() || r,
		icon: (name: string) => new FakeElement(`ic-${name}`),
		route: () => ({ page: 'board', id: null, tab: 'overview' }),
		drawSidebar: () => {},
		draw: () => {},
		toggleSidebar: () => {},
		openShortcuts: () => {},
		applyTheme: () => {}
	}
	const code = [
		slice('function appendNodes(parent, item) {', 'function showSheet(el) {'),
		slice('function fill(el, ...nodes) {', 'function render(...nodes) {'),
		slice('// ---- Scope & Workspace helpers ----', '// ---- End Scope & Workspace helpers ----'),
		slice('function buildSidebarContent(onNavigate, isMobile = false) {', 'function drawSidebar() {'),
		slice('function notifyHostState() {', 'let lastBoardJson =')
	].join('\n\n')
	vm.runInNewContext(code, ctx)
	return { ctx: ctx as Record<string, any>, stored, posted, embedBar }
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
		const { ctx, stored } = loadHelpers({
			initialScope: 'ws:ws_a1b2c3d4',
			workspaces: [ws],
			issues: [
				{ repo: 'acme/app', needsYou: true },
				{ repo: 'acme/other', needsYou: true }
			]
		})
		const nodes = ctx.buildSidebarContent(null, false) as FakeElement[]
		expect(ctx.repoScope).toBe('ws:ws_a1b2c3d4')
		expect(stored.has('factory-repo-scope')).toBe(false)
		const text = nodes.map((n) => n.textContent).join(' ')
		expect(text).toContain('Core Team')
		expect(text).toContain('Workspaces')
	})

	test('buildSidebarContent resets stale ws:<id> when the workspace was deleted', () => {
		const { ctx, stored } = loadHelpers({
			initialScope: 'ws:ws_deadbeef',
			workspaces: [ws]
		})
		ctx.buildSidebarContent(null, false)
		expect(ctx.repoScope).toBe('')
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
		const pills = embed.embedBar.queryAll((el) => el.className.includes('embed-ws-pill'))
		expect(pills.map((p) => p.textContent)).toEqual(['All', 'Core Team'])
		expect(pills[1]!.className).toContain('on')
	})
})
