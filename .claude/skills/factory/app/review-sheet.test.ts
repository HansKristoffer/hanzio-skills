import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

// Runs the page's real openReviewSheet in a sandbox with a minimal DOM: enough to build the drawer, open it, and
// find its controls by class. The page has no bundler or DOM library, so this slices the script like
// self-update.test.ts does.
const html = readFileSync(join(import.meta.dir, 'page.html'), 'utf8')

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
	append(...nodes: (FakeNode | string)[]) {
		for (const n of nodes) this.appendChild(typeof n === 'string' ? new FakeText(n) : n)
	}
	removeChild(child: FakeNode) {
		this.childNodes = this.childNodes.filter((c) => c !== child)
		child.parentNode = null
	}
	replaceChildren(...nodes: FakeNode[]) {
		for (const c of [...this.childNodes]) this.removeChild(c)
		this.append(...nodes)
	}
	get textContent(): string {
		return this.childNodes.map((c) => c.textContent).join('')
	}
	set textContent(value: string) {
		this.replaceChildren(new FakeText(String(value)))
	}
}
class FakeText extends FakeNode {
	constructor(public data: string) { super() }
	override get textContent() { return this.data }
}
class FakeFragment extends FakeNode {}
class FakeElement extends FakeNode {
	className = ''
	attrs = new Map<string, string>()
	listeners = new Map<string, ((e: unknown) => void)[]>()
	style: Record<string, string> = {}
	open = false
	disabled = false
	value = ''
	scrollTop = 0
	constructor(public tagName: string) { super() }
	setAttribute(k: string, v: unknown) {
		if (k === 'disabled') this.disabled = true
		else if (k === 'value') this.value = String(v)
		this.attrs.set(k, String(v))
	}
	getAttribute(k: string) { return this.attrs.get(k) ?? null }
	addEventListener(type: string, fn: (e: unknown) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
	}
	click() {
		if (this.disabled) return
		for (const fn of this.listeners.get('click') ?? []) fn({ target: this, preventDefault() {}, stopPropagation() {} })
	}
	showModal() { this.open = true }
	close() {
		this.open = false
		for (const fn of this.listeners.get('close') ?? []) fn({ target: this })
	}
	focus() {}
	get classList() {
		const names = () => this.className.split(/\s+/).filter(Boolean)
		return {
			contains: (c: string) => names().includes(c),
			add: (c: string) => { if (!names().includes(c)) this.className = [...names(), c].join(' ') },
			remove: (c: string) => { this.className = names().filter((n) => n !== c).join(' ') },
			toggle: (c: string, on?: boolean) => {
				const want = on ?? !names().includes(c)
				this.className = want ? [...new Set([...names(), c])].join(' ') : names().filter((n) => n !== c).join(' ')
				return want
			}
		}
	}
	descendants(): FakeElement[] {
		const out: FakeElement[] = []
		const walk = (n: FakeNode) => {
			for (const c of n.childNodes) {
				if (c instanceof FakeElement) { out.push(c); walk(c) }
			}
		}
		walk(this)
		return out
	}
	// Class selectors and descendant combinators only, such as '.rv-pr-tabs .tab-btn'.
	querySelectorAll(selector: string) {
		const parts = selector.trim().split(/\s+/).map((p) => p.replace(/^\./, ''))
		let scope: FakeElement[] = [this]
		for (const cls of parts) {
			const next = new Set<FakeElement>()
			for (const s of scope) for (const d of s.descendants()) if (d.classList.contains(cls)) next.add(d)
			scope = [...next]
		}
		return scope
	}
	querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null }
}

const body = new FakeElement('body')
const document = {
	body,
	createElement: (tag: string) => new FakeElement(tag),
	createTextNode: (text: string) => new FakeText(text),
	createDocumentFragment: () => new FakeFragment()
}

const pr = (n: number) => `https://github.com/acme/api/pull/${n}`
const entry = (n: number, reviewId: number) => ({
	name: `#${n}`,
	number: n,
	title: `PR ${n}`,
	r: { reviewId, round: 1, prUrl: pr(n), reviewUrl: `${pr(n)}#review`, recommend: 'approve', state: 'pending' }
})
const detail = (reviewId: number, n: number) => ({
	reviewId,
	round: 1,
	state: 'PENDING',
	prState: 'OPEN',
	head: 'aaaaaaa',
	prHead: 'aaaaaaa',
	body: `Review of #${n}`,
	comments: [],
	files: []
})

function loadSheet({ prHead = 'aaaaaaa', failPr = 0 } = {}) {
	body.replaceChildren()
	const apiCalls: string[] = []
	const submits: unknown[] = []
	const sandbox: Record<string, unknown> = {
		document,
		Node: FakeNode,
		setTimeout,
		clearTimeout,
		encodeURIComponent,
		api: async (method: string, path: string) => {
			apiCalls.push(`${method} ${path}`)
			const n = Number(decodeURIComponent(path).match(/pull\/(\d+)/)?.[1])
			if (n === failPr) throw new Error(`GitHub could not read #${n}`)
			return { ...detail(n * 10, n), prHead }
		},
		icon: () => new FakeElement('svg'),
		out: (_url: string, label: string) => Object.assign(new FakeElement('a'), { className: 'btn sm' }, { textContent: label }),
		chip: (label: string) => { const el = new FakeElement('span'); el.textContent = label; return el },
		count: (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`,
		cap: (s: string) => s.charAt(0).toUpperCase() + s.slice(1),
		shortSha: (s: string) => s.slice(0, 7),
		md: (text: string) => { const el = new FakeElement('div'); el.textContent = text; return el }
	}
	vm.createContext(sandbox)
	const domHelpers = slice('function appendNodes(parent, item)', '\nfunction render(')
	const sheet = slice('const RECOMMEND_NAMES =', '\n/** A review issue\'s view')
	// Top-level const and function declarations stay visible to later vm scripts through the context's global scope.
	vm.runInContext(`${domHelpers}\n${sheet}\nthis.openReviewSheet = openReviewSheet`, sandbox)
	const open = sandbox.openReviewSheet as (issue: unknown, entries: unknown[], opts: unknown) => void
	return { open, apiCalls, submits, submit: async (payload: unknown) => { submits.push(payload); return { ok: true } } }
}

const settle = () => new Promise((r) => setTimeout(r, 0))
const dialog = () => body.querySelector('rv-sheet') as FakeElement
const submitButton = () => dialog().querySelector('sheet-foot').querySelector('primary') as FakeElement

const byText = (root: FakeElement, text: string) => root.descendants().find((el) => el.tagName === 'button' && el.textContent === text) ?? null

describe('review drawer', () => {
	test('Submit on one PR opens the drawer with its verdict and Submit controls', async () => {
		const h = loadSheet()
		h.open({ id: 'i_1' }, [entry(1, 10)], { multi: false, submit: h.submit })
		expect(dialog().open).toBe(true)
		await settle()
		expect(h.apiCalls).toEqual([`GET /api/issues/i_1/review?pr=${encodeURIComponent(pr(1))}`])
		expect(dialog().querySelectorAll('rv-verdict')).toHaveLength(1)
		expect(submitButton().textContent).toBe('Submit review')
		expect(submitButton().disabled).toBe(false)
		submitButton().click()
		await settle()
		expect(h.submits).toEqual([{ event: 'approve', pr: pr(1), reviewIds: [10] }])
		expect(dialog().open).toBe(false)
	})

	test('Submit all reads every PR in the stack and enables once all are read', async () => {
		const h = loadSheet()
		h.open({ id: 'i_2' }, [entry(1, 10), entry(2, 20), entry(3, 30)], { multi: true, submit: h.submit })
		expect(dialog().open).toBe(true)
		expect(dialog().querySelectorAll('rv-pr-tabs tab-btn')).toHaveLength(3)
		expect(submitButton().disabled).toBe(true)
		await settle()
		expect(h.apiCalls).toHaveLength(3)
		expect(submitButton().textContent).toBe('Submit all 3')
		expect(submitButton().disabled).toBe(false)
		submitButton().click()
		await settle()
		expect(h.submits).toEqual([{ event: 'recommended', all: true, reviewIds: [10, 20, 30] }])
	})

	test('a PR that moved on offers Redo on new head, which closes the drawer once the redo went in', async () => {
		const h = loadSheet({ prHead: 'bbbbbbb' })
		const redone: unknown[] = []
		h.open({ id: 'i_3' }, [entry(1, 10)], { multi: false, submit: h.submit, redo: async (e: unknown) => { redone.push(e); return { ok: true } } })
		await settle()
		const button = byText(dialog(), 'Redo on new head')!
		expect(button.parentNode?.textContent).toContain('The PR has new commits since this review')
		button.click()
		await settle()
		expect(redone).toMatchObject([{ name: '#1', r: { reviewId: 10 } }])
		expect(dialog().open).toBe(false)
	})

	test('a PR that has not moved, or a drawer without redo, shows no Redo', async () => {
		const h = loadSheet()
		h.open({ id: 'i_4' }, [entry(1, 10)], { multi: false, submit: h.submit, redo: async () => ({ ok: true }) })
		await settle()
		expect(byText(dialog(), 'Redo on new head')).toBeNull()
		const moved = loadSheet({ prHead: 'bbbbbbb' })
		moved.open({ id: 'i_5' }, [entry(1, 10)], { multi: false, submit: moved.submit })
		await settle()
		expect(byText(dialog(), 'Redo on new head')).toBeNull()
	})

	test('a Redo GitHub refuses keeps the drawer open with the error, and holds Submit while it runs', async () => {
		const h = loadSheet({ prHead: 'bbbbbbb' })
		let finish: (v: unknown) => void = () => {}
		h.open({ id: 'i_6' }, [entry(1, 10)], { multi: false, submit: h.submit, redo: () => new Promise((r) => { finish = r }) })
		await settle()
		byText(dialog(), 'Redo on new head')!.click()
		expect(submitButton().disabled).toBe(true)
		expect(byText(dialog(), 'Redoing...')!.disabled).toBe(true)
		finish({ ok: false, error: 'GitHub refused deleting the pending review on #1' })
		await settle()
		expect(dialog().open).toBe(true)
		expect(dialog().querySelector('error')!.textContent).toBe('GitHub refused deleting the pending review on #1')
		expect(submitButton().disabled).toBe(false)
	})

	test('a stack tab that failed to read says Error, since it holds Submit all back', async () => {
		const h = loadSheet({ failPr: 2 })
		h.open({ id: 'i_7' }, [entry(1, 10), entry(2, 20)], { multi: true, submit: h.submit })
		await settle()
		const badges = dialog().querySelectorAll('rv-pr-tabs rv-tab-verdict').map((b) => b.textContent)
		expect(badges).toEqual(['Approve', 'Error'])
		expect(submitButton().disabled).toBe(true)
	})
})
