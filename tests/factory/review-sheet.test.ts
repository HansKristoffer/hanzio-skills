import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'

// Runs the page's real openReviewSheet in a sandbox with a minimal DOM: enough to build the drawer, open it, and
// find its controls by class. The page has no bundler or DOM library, so this slices the script like
// self-update.test.ts does.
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

function loadSheet() {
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
			return detail(n * 10, n)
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

	test('stale cached detail renders immediately while revalidating and preserves user edits', async () => {
		body.replaceChildren()
		const apiCalls: string[] = []
		let resolveReval!: (v: unknown) => void
		const revalPromise = new Promise((r) => { resolveReval = r })
		const sandbox: Record<string, unknown> = {
			document,
			Node: FakeNode,
			setTimeout,
			clearTimeout,
			encodeURIComponent,
			api: async (method: string, path: string) => {
				apiCalls.push(`${method} ${path}`)
				if (path.includes('&revalidate=1')) return revalPromise
				return { ...detail(10, 1), body: 'Stale summary', stale: true }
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
		vm.runInContext(`${domHelpers}\n${sheet}\nthis.openReviewSheet = openReviewSheet`, sandbox)
		const open = sandbox.openReviewSheet as (issue: unknown, entries: unknown[], opts: unknown) => void
		open({ id: 'i_swr' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		// Immediately shows cached content while revalidation is in flight, and keeps Submit disabled until fresh.
		const textarea = dialog().querySelector('rv-body-input') as FakeElement
		expect(textarea.textContent).toBe('Stale summary')
		expect(submitButton().disabled).toBe(true)
		expect(dialog().textContent).toContain('Refreshing from GitHub...')
		// Simulate the user editing the summary before revalidation completes.
		for (const fn of textarea.listeners.get('input') ?? []) fn({ target: { value: 'My live edit' } })
		resolveReval({ ...detail(10, 1), body: 'Fresh summary from GitHub' })
		await settle()
		expect(apiCalls).toEqual([
			`GET /api/issues/i_swr/review?pr=${encodeURIComponent(pr(1))}`,
			`GET /api/issues/i_swr/review?pr=${encodeURIComponent(pr(1))}&revalidate=1`
		])
		expect(submitButton().disabled).toBe(false)
		expect((dialog().querySelector('rv-body-input') as FakeElement).textContent).toBe('My live edit')
	})

	test('collapsed file diffs render lazily on toggle instead of on every drawer redraw', async () => {
		body.replaceChildren()
		const manyFiles = Array.from({ length: 8 }, (_, idx) => ({
			path: `src/f${idx}.ts`,
			previousPath: null,
			status: 'modified',
			additions: 2,
			deletions: 1,
			patch: '@@ -1,2 +1,3 @@\n a\n+b'
		}))
		const sandbox: Record<string, unknown> = {
			document,
			Node: FakeNode,
			setTimeout,
			clearTimeout,
			encodeURIComponent,
			api: async () => ({ ...detail(10, 1), files: manyFiles }),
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
		vm.runInContext(`${domHelpers}\n${sheet}\nthis.openReviewSheet = openReviewSheet`, sandbox)
		const open = sandbox.openReviewSheet as (issue: unknown, entries: unknown[], opts: unknown) => void
		open({ id: 'i_lazy' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		// 8 files (> 5) start collapsed, so zero file diffs are rendered initially.
		const files = dialog().querySelectorAll('rv-file')
		expect(files).toHaveLength(8)
		expect(dialog().querySelectorAll('rv-file-diff')).toHaveLength(0)
		// Opening the first file lazily mounts its diff without redrawing the other 7.
		const first = files[0]!
		first.open = true
		for (const fn of first.listeners.get('toggle') ?? []) fn({ target: first })
		expect(first.querySelectorAll('rv-file-diff')).toHaveLength(1)
		expect(dialog().querySelectorAll('rv-file-diff')).toHaveLength(1)
	})

	test('shows private Needs your eyes box only when reviewerNotes is present', async () => {
		const h = loadSheet()
		h.open({ id: 'i_no_notes' }, [entry(1, 10)], { multi: false, submit: h.submit })
		await settle()
		expect(dialog().querySelectorAll('rv-eyes')).toHaveLength(0)

		body.replaceChildren()
		const sandbox: Record<string, unknown> = {
			document,
			Node: FakeNode,
			setTimeout,
			clearTimeout,
			encodeURIComponent,
			api: async () => ({ ...detail(10, 1), reviewerNotes: '- Confirm domain boundary between X and Y.' }),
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
		vm.runInContext(`${domHelpers}\n${sheet}\nthis.openReviewSheet = openReviewSheet`, sandbox)
		const open = sandbox.openReviewSheet as (issue: unknown, entries: unknown[], opts: unknown) => void
		open({ id: 'i_notes' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		const box = dialog().querySelector('rv-eyes') as FakeElement
		expect(box).not.toBeNull()
		expect(box.textContent).toContain('Needs your eyes')
		expect(box.textContent).toContain('Not posted to GitHub')
		expect(box.textContent).toContain('Confirm domain boundary between X and Y.')
	})
})

// The cockpit's Submit review button fetches the issue and opens the same drawer. A single-PR issue has no stack,
// so the entry comes from the issue's own PR URL.
describe('cockpit Submit review', () => {
	function loadCockpitOpener(data: unknown, { submitted = [] as unknown[], reviewQueue = [] as unknown[] } = {}) {
		const opened: { issue: unknown; entries: unknown[]; opts: Record<string, unknown> }[] = []
		const toasts: string[] = []
		const navigated: string[] = []
		const draws: number[] = []
		const cockpitState = { data: { reviewQueue }, etag: 'W/"before"', contentKey: '', rev: 0 }
		const sandbox: Record<string, unknown> = {
			encodeURIComponent,
			api: async (method: string, path: string) => (method === 'POST' && path.endsWith('/review/submit') ? { submitted } : data),
			toast: (m: string) => toasts.push(m),
			navigateHash: (href: string) => navigated.push(href),
			scheduleCockpitRefetch: () => {},
			openReviewSheet: (issue: unknown, entries: unknown[], opts: Record<string, unknown>) => opened.push({ issue, entries, opts }),
			cockpitState,
			cockpitReadSeq: 0,
			cockpitShownSeq: 0,
			cockpitContentSignature: (d: { reviewQueue: unknown[] }) => `rows:${d.reviewQueue.length}`,
			route: () => ({ page: 'cockpit' }),
			drawCockpit: () => draws.push(1)
		}
		vm.createContext(sandbox)
		const code = [
			slice('const prNumber = (url)', '\n'),
			slice('async function openCockpitReviewSheet(', '\nconst cockpitDialog')
		].join('\n')
		vm.runInContext(`${code}\nthis.openCockpitReviewSheet = openCockpitReviewSheet`, sandbox)
		return { open: sandbox.openCockpitReviewSheet as (id: string) => Promise<void>, opened, toasts, navigated, draws, cockpitState, sandbox }
	}

	test('opens the drawer for a single-PR issue with a pending review', async () => {
		const r = { reviewId: 10, round: 1, prUrl: pr(7), state: 'pending', recommend: 'approve' }
		const c = loadCockpitOpener({ issue: { id: 'i_7', title: 'Fix login', prUrl: pr(7) }, reviews: [r] })
		await c.open('i_7')
		expect(c.toasts).toEqual([])
		expect(c.navigated).toEqual([])
		expect(c.opened).toHaveLength(1)
		expect(c.opened[0].entries).toEqual([{ r, name: '#7', title: 'Fix login', number: '7' }])
		expect(c.opened[0].opts.multi).toBe(false)
	})

	// On 2026-12-03 a submitted stack kept its Submit review row for seconds after the drawer closed.
	test('a submit takes the reviewed PRs out of the shown rows at once, and drops a row with none left', async () => {
		const stack = [1, 2].map((n) => ({ url: pr(n), number: n, title: `Layer ${n}`, state: 'open' }))
		const reviews = [1, 2].map((n) => ({ reviewId: n * 10, round: 1, prUrl: pr(n), state: 'pending', recommend: 'approve' }))
		const row = (key: string, issueId: string, ns: number[]) => ({ key, factoryIssueId: issueId, factoryReviewState: 'pending', prs: ns.map((n) => ({ number: n, url: pr(n) })) })
		const other = row('rev:other', 'i_other', [9])
		const c = loadCockpitOpener(
			{ issue: { id: 'i_1', title: 'Stack', prUrl: pr(1) }, stack, reviews },
			{ submitted: [{ pr: pr(1) }], reviewQueue: [row('rev:stack', 'i_1', [1, 2]), other] }
		)
		await c.open('i_1')
		const submit = c.opened[0]!.opts.submit as (payload: unknown) => Promise<{ ok: boolean }>
		expect((await submit({ event: 'recommended', all: true })).ok).toBe(true)
		const shown = () => (c.cockpitState.data.reviewQueue as { key: string; prs: { number: number }[] }[]).map((r) => [r.key, r.prs.map((p) => p.number)])
		expect(shown()).toEqual([
			['rev:stack', [2]],
			['rev:other', [9]]
		])
		// The next read skips the ETag, and reads that started before the submit are dropped when they answer.
		expect(c.cockpitState.etag).toBe('')
		expect(c.sandbox.cockpitShownSeq).toBe(1)
		expect(c.draws).toHaveLength(1)

		c.sandbox.api = async (method: string, path: string) => (method === 'POST' && path.endsWith('/review/submit') ? { submitted: [{ pr: pr(2) }] } : { issue: { id: 'i_1', title: 'Stack', prUrl: pr(1) }, stack, reviews })
		await c.open('i_1')
		expect((await (c.opened[1]!.opts.submit as (payload: unknown) => Promise<{ ok: boolean }>)({})).ok).toBe(true)
		expect(shown()).toEqual([['rev:other', [9]]])
	})

	test('skips closed stack PRs and opens the issue when nothing is pending', async () => {
		const stack = [{ url: pr(1), number: 1, title: 'One', state: 'merged' }]
		const r = { reviewId: 10, round: 1, prUrl: pr(1), state: 'pending', recommend: 'approve' }
		const c = loadCockpitOpener({ issue: { id: 'i_1', title: 'Stack', prUrl: pr(1) }, stack, reviews: [r] })
		await c.open('i_1')
		expect(c.opened).toEqual([])
		expect(c.navigated).toEqual(['#/issue/i_1'])
	})
})
