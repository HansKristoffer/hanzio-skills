// Runs the whole page.html app script in a vm with a small fake DOM, so page tests call the page's real functions
// without cutting its source at text markers. Top-level functions are properties of `page.window`; top-level
// `const`/`let` bindings are read and written with `page.run('name')` / `page.run('name = value')`.
//
// The fake DOM covers what the page's renderers use: element trees, attributes, classList, dataset, events that
// bubble, dialogs and popovers, and a selector engine for tag, #id, .class, [attr], [attr="v"] compounds joined by
// descendant or child combinators. Network calls go to `opts.fetch` (default: never answers), so the boot code's
// reads stay pending unless a test answers them.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../../.claude/skills/factory/app/env.ts'

const HTML = readFileSync(join(APP_DIR, 'page.html'), 'utf8')
const BODY = HTML.slice(HTML.indexOf('<body>'), HTML.lastIndexOf('<script>'))
const SCRIPT = HTML.slice(HTML.lastIndexOf('<script>') + '<script>'.length, HTML.lastIndexOf('</script>'))

type Listener = (e: FakeEvent) => void

export class FakeEvent {
	defaultPrevented = false
	propagationStopped = false
	target: FakeNode | null = null
	currentTarget: unknown = null
	constructor(public type: string, init: Record<string, unknown> = {}) {
		Object.assign(this, init)
	}
	preventDefault() { this.defaultPrevented = true }
	stopPropagation() { this.propagationStopped = true }
	stopImmediatePropagation() { this.propagationStopped = true }
}

class Listeners {
	map = new Map<string, Listener[]>()
	addEventListener(type: string, fn: Listener) {
		if (typeof fn !== 'function') return
		this.map.set(type, [...(this.map.get(type) ?? []), fn])
	}
	removeEventListener(type: string, fn: Listener) {
		this.map.set(type, (this.map.get(type) ?? []).filter((f) => f !== fn))
	}
	fire(e: FakeEvent, self: unknown) {
		e.currentTarget = self
		for (const fn of [...(this.map.get(e.type) ?? [])]) fn(e)
	}
}

export class FakeNode extends Listeners {
	childNodes: FakeNode[] = []
	parentNode: FakeNode | null = null
	ownerDocument: FakeDocument | null = null
	get firstChild() { return this.childNodes[0] ?? null }
	get lastChild() { return this.childNodes.at(-1) ?? null }
	get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null }
	get nextSibling() { return this.siblingAt(1) }
	get previousSibling() { return this.siblingAt(-1) }
	private siblingAt(d: number) {
		const list = this.parentNode?.childNodes
		return list ? (list[list.indexOf(this) + d] ?? null) : null
	}
	get isConnected(): boolean {
		let n: FakeNode | null = this
		while (n) {
			if (n instanceof FakeDocument) return true
			n = n.parentNode
		}
		return false
	}
	private adopt(nodes: (FakeNode | string)[]): FakeNode[] {
		const out: FakeNode[] = []
		for (const n of nodes) {
			if (n === null || n === undefined) continue
			const node = n instanceof FakeNode ? n : new FakeText(String(n))
			if (node instanceof FakeFragment) {
				out.push(...node.childNodes)
				for (const c of node.childNodes) c.parentNode = null
				node.childNodes = []
			} else {
				node.parentNode?.removeChild(node)
				out.push(node)
			}
		}
		return out
	}
	insertBefore(child: FakeNode, ref: FakeNode | null) {
		const nodes = this.adopt([child])
		for (const n of nodes) n.parentNode = this
		const at = ref ? this.childNodes.indexOf(ref) : -1
		this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, ...nodes)
		return child
	}
	appendChild(child: FakeNode) { return this.insertBefore(child, null) }
	append(...nodes: (FakeNode | string)[]) { for (const n of this.adopt(nodes)) this.insertBefore(n, null) }
	prepend(...nodes: (FakeNode | string)[]) {
		const first = this.firstChild
		for (const n of this.adopt(nodes)) this.insertBefore(n, first)
	}
	removeChild(child: FakeNode) {
		this.childNodes = this.childNodes.filter((c) => c !== child)
		child.parentNode = null
		return child
	}
	remove() { this.parentNode?.removeChild(this) }
	replaceChildren(...nodes: (FakeNode | string)[]) {
		const adopted = this.adopt(nodes)
		for (const c of [...this.childNodes]) this.removeChild(c)
		for (const n of adopted) this.insertBefore(n, null)
	}
	replaceWith(...nodes: (FakeNode | string)[]) {
		const parent = this.parentNode
		if (!parent) return
		const adopted = this.adopt(nodes)
		const next = this.nextSibling
		parent.removeChild(this)
		for (const n of adopted) parent.insertBefore(n, next)
	}
	before(...nodes: (FakeNode | string)[]) {
		const parent = this.parentNode
		if (parent) for (const n of this.adopt(nodes)) parent.insertBefore(n, this)
	}
	after(...nodes: (FakeNode | string)[]) {
		const parent = this.parentNode
		if (!parent) return
		const next = this.nextSibling
		for (const n of this.adopt(nodes)) parent.insertBefore(n, next)
	}
	contains(n: FakeNode | null): boolean {
		for (let c = n; c; c = c.parentNode) if (c === this) return true
		return false
	}
	get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
	set textContent(value: string) { this.replaceChildren(...(value === '' || value == null ? [] : [new FakeText(String(value))])) }
	get children(): FakeElement[] { return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement) }
	get firstElementChild() { return this.children[0] ?? null }
	get lastElementChild() { return this.children.at(-1) ?? null }
	get childElementCount() { return this.children.length }
	descendants(): FakeElement[] {
		const out: FakeElement[] = []
		const walk = (n: FakeNode) => {
			for (const c of n.childNodes) if (c instanceof FakeElement) { out.push(c); walk(c) }
		}
		walk(this)
		return out
	}
	querySelectorAll(selector: string): FakeElement[] {
		const sel = parseSelector(selector)
		return this.descendants().filter((el) => sel.some((s) => matchComplex(el, s, this)))
	}
	querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null }
	dispatchEvent(e: FakeEvent) {
		if (!e.target) e.target = this
		for (let n: FakeNode | null = this; n && !e.propagationStopped; n = n.parentNode) {
			n.fire(e, n)
			if (n instanceof FakeDocument && !e.propagationStopped) n.defaultView?.listeners.fire(e, n.defaultView)
		}
		return !e.defaultPrevented
	}
	cloneNode(deep = false): FakeNode {
		const copy = this.shallowClone()
		if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true))
		return copy
	}
	protected shallowClone(): FakeNode { return new FakeFragment() }
}

export class FakeText extends FakeNode {
	constructor(public data: string) { super() }
	override get textContent() { return this.data }
	override set textContent(v: string) { this.data = String(v) }
	get nodeValue() { return this.data }
	protected override shallowClone() { return new FakeText(this.data) }
}

export class FakeFragment extends FakeNode {}

const camelToData = (k: string) => `data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
const dataToCamel = (k: string) => k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())

export class FakeElement extends FakeNode {
	attrs = new Map<string, string>()
	style: Record<string, unknown>
	open = false
	disabled = false
	checked = false
	hidden = false
	value = ''
	scrollTop = 0
	scrollLeft = 0
	selectionStart = 0
	selectionEnd = 0
	popoverOpen = false
	readonly tagName: string
	constructor(tag: string) {
		super()
		this.tagName = tag.toUpperCase()
		const props: Record<string, string> = {}
		this.style = Object.assign(props, {
			setProperty: (k: string, v: string) => { props[k] = v },
			removeProperty: (k: string) => { delete props[k] },
			getPropertyValue: (k: string) => props[k] ?? ''
		})
	}
	get localName() { return this.tagName.toLowerCase() }
	get nodeName() { return this.tagName }
	get className() { return this.attrs.get('class') ?? '' }
	set className(v: string) { this.attrs.set('class', String(v)) }
	get id() { return this.attrs.get('id') ?? '' }
	set id(v: string) { this.attrs.set('id', String(v)) }
	get href() { return this.attrs.get('href') ?? '' }
	set href(v: string) { this.attrs.set('href', String(v)) }
	get title() { return this.attrs.get('title') ?? '' }
	set title(v: string) { this.attrs.set('title', String(v)) }
	get type() { return this.attrs.get('type') ?? '' }
	set type(v: string) { this.attrs.set('type', String(v)) }
	get tabIndex() { return Number(this.attrs.get('tabindex') ?? -1) }
	set tabIndex(v: number) { this.attrs.set('tabindex', String(v)) }
	setAttribute(k: string, v: unknown) {
		const value = String(v)
		this.attrs.set(k, value)
		if (k === 'disabled') this.disabled = true
		else if (k === 'checked') this.checked = true
		else if (k === 'hidden') this.hidden = true
		else if (k === 'open') this.open = true
		else if (k === 'value') this.value = value
	}
	getAttribute(k: string) {
		if (k === 'hidden') return this.hidden ? '' : null
		if (k === 'disabled') return this.disabled ? '' : null
		return this.attrs.get(k) ?? null
	}
	hasAttribute(k: string) { return this.getAttribute(k) !== null }
	removeAttribute(k: string) {
		this.attrs.delete(k)
		if (k === 'disabled') this.disabled = false
		else if (k === 'hidden') this.hidden = false
		else if (k === 'open') this.open = false
	}
	toggleAttribute(k: string, force?: boolean) {
		const on = force ?? !this.hasAttribute(k)
		if (on) this.setAttribute(k, '')
		else this.removeAttribute(k)
		return on
	}
	get dataset(): Record<string, string | undefined> {
		return new Proxy({} as Record<string, string | undefined>, {
			get: (_, k) => (typeof k === 'string' ? (this.attrs.get(camelToData(k)) ?? undefined) : undefined),
			set: (_, k, v) => { this.attrs.set(camelToData(String(k)), String(v)); return true },
			deleteProperty: (_, k) => { this.attrs.delete(camelToData(String(k))); return true },
			has: (_, k) => this.attrs.has(camelToData(String(k))),
			ownKeys: () => [...this.attrs.keys()].filter((k) => k.startsWith('data-')).map(dataToCamel),
			getOwnPropertyDescriptor: (_, k) => {
				const v = this.attrs.get(camelToData(String(k)))
				return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: true }
			}
		})
	}
	get classList() {
		const names = () => this.className.split(/\s+/).filter(Boolean)
		const set = (list: string[]) => { this.className = [...new Set(list)].join(' ') }
		return {
			contains: (c: string) => names().includes(c),
			add: (...cs: string[]) => set([...names(), ...cs]),
			remove: (...cs: string[]) => set(names().filter((n) => !cs.includes(n))),
			toggle: (c: string, on?: boolean) => {
				const want = on ?? !names().includes(c)
				set(want ? [...names(), c] : names().filter((n) => n !== c))
				return want
			},
			get length() { return names().length },
			[Symbol.iterator]: () => names()[Symbol.iterator]()
		}
	}
	set innerHTML(html: string) {
		// The page only assigns markup it builds itself (icon SVG templates, chart SVG). Keep the outer tag so code that
		// reads `firstChild` gets an element.
		const tag = /^\s*<([a-zA-Z][\w-]*)/.exec(html)?.[1]
		this.replaceChildren(...(tag ? [new FakeElement(tag)] : html ? [new FakeText(html.replace(/<[^>]*>/g, ''))] : []))
	}
	get innerHTML() { return this.textContent }
	get innerText() { return this.textContent }
	set innerText(v: string) { this.textContent = v }
	protected override shallowClone() {
		const el = new FakeElement(this.localName)
		for (const [k, v] of this.attrs) el.attrs.set(k, v)
		return el
	}
	matches(selector: string) { return parseSelector(selector).some((s) => matchComplex(this, s, null)) }
	closest(selector: string): FakeElement | null {
		for (let n: FakeNode | null = this; n; n = n.parentNode) if (n instanceof FakeElement && n.matches(selector)) return n
		return null
	}
	click() {
		if (this.disabled) return
		this.dispatchEvent(new FakeEvent('click', { bubbles: true, button: 0 }))
	}
	focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this }
	blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body }
	select() {}
	setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b }
	scrollIntoView() {}
	scrollTo() {}
	showModal() { this.open = true }
	show() { this.open = true }
	close() {
		if (!this.open) return
		this.open = false
		this.dispatchEvent(new FakeEvent('close'))
	}
	showPopover() { this.popoverOpen = true }
	hidePopover() {
		if (!this.popoverOpen) return
		this.popoverOpen = false
		this.dispatchEvent(new FakeEvent('toggle', { newState: 'closed' }))
	}
	togglePopover(force?: boolean) {
		const on = force ?? !this.popoverOpen
		if (on) this.showPopover()
		else this.hidePopover()
		return on
	}
	getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
	getClientRects() { return [] }
	animate() { return { finished: Promise.resolve(), cancel() {}, onfinish: null } }
	get offsetWidth() { return 0 }
	get offsetHeight() { return 0 }
	get clientWidth() { return 0 }
	get clientHeight() { return 0 }
	get scrollHeight() { return 0 }
	get scrollWidth() { return 0 }
}

export class FakeDocument extends FakeNode {
	documentElement = new FakeElement('html')
	head = new FakeElement('head')
	body = new FakeElement('body')
	activeElement: FakeElement | null = null
	visibilityState = 'visible'
	hidden = false
	defaultView: { listeners: Listeners } | null = null
	constructor() {
		super()
		this.appendChild(this.documentElement)
		this.documentElement.append(this.head, this.body)
		this.activeElement = this.body
		for (const el of [this.documentElement, this.head, this.body]) el.ownerDocument = this
	}
	createElement(tag: string) {
		const el = new FakeElement(tag)
		el.ownerDocument = this
		return el
	}
	createElementNS(_ns: string, tag: string) { return this.createElement(tag) }
	createTextNode(text: string) { return new FakeText(text) }
	createDocumentFragment() { return new FakeFragment() }
	getElementById(id: string) { return this.descendants().find((el) => el.id === id) ?? null }
	hasFocus() { return true }
	execCommand() { return true }
	getSelection() { return { removeAllRanges() {}, addRange() {}, toString: () => '' } }
}

// ---- Selectors ----

type Compound = { tag: string | null; id: string | null; classes: string[]; attrs: { name: string; op: string; value: string }[]; pseudo: string[] }
type Complex = { parts: Compound[]; combinators: string[] }

function parseSelector(selector: string): Complex[] {
	return selector.split(',').map((one) => {
		const tokens = one.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean)
		const parts: Compound[] = []
		const combinators: string[] = []
		let pending = ' '
		for (const t of tokens) {
			if (t === '>') { pending = '>'; continue }
			if (parts.length) combinators.push(pending)
			pending = ' '
			parts.push(parseCompound(t))
		}
		return { parts, combinators }
	})
}

function parseCompound(token: string): Compound {
	const c: Compound = { tag: null, id: null, classes: [], attrs: [], pseudo: [] }
	const re = /^(\*|[a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([~^$*|]?=)"?([^\]"]*)"?)?\]|::?([\w-]+(?:\([^)]*\))?)/g
	for (const m of token.matchAll(re)) {
		if (m[1] && m[1] !== '*') c.tag = m[1].toUpperCase()
		else if (m[2]) c.id = m[2]
		else if (m[3]) c.classes.push(m[3])
		else if (m[4]) c.attrs.push({ name: m[4], op: m[5] ?? '', value: m[6] ?? '' })
		else if (m[7]) c.pseudo.push(m[7])
	}
	return c
}

function matchCompound(el: FakeElement, c: Compound): boolean {
	if (c.tag && el.tagName !== c.tag) return false
	if (c.id && el.id !== c.id) return false
	for (const cls of c.classes) if (!el.classList.contains(cls)) return false
	for (const a of c.attrs) {
		const v = el.getAttribute(a.name)
		if (v === null) return false
		if (a.op === '=' && v !== a.value) return false
		if (a.op === '^=' && !v.startsWith(a.value)) return false
		if (a.op === '$=' && !v.endsWith(a.value)) return false
		if (a.op === '*=' && !v.includes(a.value)) return false
		if (a.op === '~=' && !v.split(/\s+/).includes(a.value)) return false
	}
	for (const p of c.pseudo) {
		if (p === 'scope') continue
		if (p === 'popover-open') { if (!el.popoverOpen) return false; continue }
		if (p === 'checked') { if (!el.checked) return false; continue }
		if (p === 'disabled') { if (!el.disabled) return false; continue }
		if (p.startsWith('not(')) { if (el.matches(p.slice(4, -1))) return false; continue }
		return false
	}
	return true
}

function matchComplex(el: FakeElement, s: Complex, root: FakeNode | null): boolean {
	const match = (node: FakeElement, i: number): boolean => {
		if (!matchCompound(node, s.parts[i]!)) return false
		if (i === 0) return true
		const comb = s.combinators[i - 1]
		for (let p = node.parentNode; p && p !== root; p = p.parentNode) {
			if (!(p instanceof FakeElement)) break
			if (match(p, i - 1)) return true
			if (comb === '>') return false
		}
		return false
	}
	return s.parts.length > 0 && match(el, s.parts.length - 1)
}

// ---- Window ----

class FakeStorage {
	map = new Map<string, string>()
	constructor(init: Record<string, string> = {}) { for (const [k, v] of Object.entries(init)) this.map.set(k, v) }
	get length() { return this.map.size }
	key(i: number) { return [...this.map.keys()][i] ?? null }
	getItem(k: string) { return this.map.get(k) ?? null }
	setItem(k: string, v: string) { this.map.set(k, String(v)) }
	removeItem(k: string) { this.map.delete(k) }
	clear() { this.map.clear() }
}

const unref = <T>(t: T) => { (t as { unref?: () => void }).unref?.(); return t }
class Noop { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }

export type PageOptions = {
	/** The hash the page boots on. Default '#/intake', whose boot only starts reads. */
	hash?: string
	/** `?embed=1` for the agentgate embed. */
	search?: string
	/** localStorage before boot, such as `{ 'factory-repo-scope': 'acme/app' }`. */
	storage?: Record<string, string>
	/** sessionStorage before boot, such as another page's `window.sessionStorage.map` (a reload in the same tab). */
	session?: Map<string, string>
	/** Answers the page's fetches. Default: never answers. */
	fetch?: (url: string, init?: Record<string, unknown>) => Promise<unknown>
	/** Extra globals set before the script runs. */
	globals?: Record<string, unknown>
}

export type Page = {
	/** The page's global scope. Assigning a property rebinds that global inside the page, functions included. */
	window: Record<string, any>
	document: FakeDocument
	/** Evaluates code in the page's global scope (reads and assigns top-level `let`/`const` bindings). */
	run: (code: string) => any
	/** Messages the page posted to its parent frame. */
	posted: unknown[]
	fetches: string[]
	/** Toast texts the page showed. */
	toasts: string[]
}

export function loadPage(opts: PageOptions = {}): Page {
	const document = new FakeDocument()
	for (const m of BODY.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) {
		const el = document.createElement(m[1]!)
		el.id = m[2]!
		document.body.appendChild(el)
	}
	const posted: unknown[] = []
	const fetches: string[] = []
	const toasts: string[] = []
	const listeners = new Listeners()
	document.defaultView = { listeners }
	const hash = opts.hash ?? '#/intake'
	const location = {
		hash,
		search: opts.search ?? '',
		pathname: '/',
		protocol: 'http:',
		host: '127.0.0.1:4440',
		hostname: '127.0.0.1',
		origin: 'http://127.0.0.1:4440',
		get href() { return `http://127.0.0.1:4440/${this.search}${this.hash}` },
		replace(h: string) { this.hash = h },
		assign(h: string) { this.hash = h },
		reload() {}
	}
	const parent = { postMessage: (msg: unknown) => posted.push(msg) }
	const sandbox: Record<string, any> = {
		console, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, Blob, Headers, Response,
		structuredClone, queueMicrotask, performance, atob, btoa, crypto,
		setTimeout: (fn: () => void, ms?: number, ...a: unknown[]) => unref(setTimeout(fn, ms, ...a)),
		setInterval: (fn: () => void, ms?: number, ...a: unknown[]) => unref(setInterval(fn, ms, ...a)),
		clearTimeout, clearInterval,
		requestAnimationFrame: () => 0,
		cancelAnimationFrame: () => {},
		document,
		location,
		history: { replaceState() {}, pushState() {}, back() {} },
		navigator: { clipboard: { writeText: async () => {} }, platform: 'Linux', userAgent: 'page-test', connection: null },
		localStorage: new FakeStorage(opts.storage),
		sessionStorage: new FakeStorage(Object.fromEntries(opts.session ?? [])),
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		getComputedStyle: () => ({ getPropertyValue: () => '' }),
		CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&'), supports: () => true },
		ResizeObserver: Noop, IntersectionObserver: Noop, MutationObserver: Noop,
		EventSource: class { close() {} addEventListener() {} },
		Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, Event: FakeEvent, CustomEvent: FakeEvent, KeyboardEvent: FakeEvent,
		fetch: (url: string, init?: Record<string, unknown>) => {
			fetches.push(String(url))
			return opts.fetch ? opts.fetch(String(url), init) : new Promise(() => {})
		},
		parent,
		innerWidth: 1280,
		innerHeight: 800,
		devicePixelRatio: 1,
		scrollTo() {},
		open: () => null,
		addEventListener: (t: string, fn: Listener) => listeners.addEventListener(t, fn),
		removeEventListener: (t: string, fn: Listener) => listeners.removeEventListener(t, fn),
		dispatchEvent: (e: FakeEvent) => { listeners.fire(e, sandbox); return !e.defaultPrevented },
		...opts.globals
	}
	sandbox.window = sandbox
	sandbox.self = sandbox
	sandbox.globalThis = sandbox
	vm.createContext(sandbox)
	vm.runInContext(SCRIPT, sandbox, { filename: 'page.html' })
	const run = (code: string) => vm.runInContext(code, sandbox)
	// Assigning a global from outside the context does not rebind a function the script declared, so writes run inside.
	const window = new Proxy(sandbox, {
		set(target, key, value) {
			if (typeof key !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(key)) return Reflect.set(target, key, value)
			target.__pageSet = value
			run(`${key} = __pageSet`)
			return true
		}
	})
	const realToast = sandbox.toast
	window.toast = (msg: string, ...rest: unknown[]) => { toasts.push(String(msg)); return realToast(msg, ...rest) }
	return { window, document, run, posted, fetches, toasts }
}

/** A JSON fetch answer as the page's `fetch` callers read it. */
export function jsonResponse(body: unknown, { status = 200, etag = '' }: { status?: number; etag?: string } = {}) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? etag : k.toLowerCase() === 'content-type' ? 'application/json' : null) },
		json: async () => body,
		text: async () => JSON.stringify(body)
	}
}

/** Every element under `root` (itself included) as a flat list, for `find`-style assertions. */
export function allElements(root: FakeNode | null | undefined): FakeElement[] {
	if (!root) return []
	return [...(root instanceof FakeElement ? [root] : []), ...root.descendants()]
}
