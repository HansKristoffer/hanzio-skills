import { describe, expect, test } from 'bun:test'
import { type FakeElement, FakeEvent, jsonResponse, loadPage, type Page } from './fixtures/page.ts'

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

type Open = (issue: unknown, entries: unknown[], opts: unknown) => void
let page: Page

/** The page with `api` answered by `answer`; returns the page's real openReviewSheet. */
function loadDrawer(answer: (method: string, path: string) => Promise<unknown>) {
	page = loadPage()
	const apiCalls: string[] = []
	page.window.api = async (method: string, path: string) => {
		apiCalls.push(`${method} ${path}`)
		return answer(method, path)
	}
	return { open: page.window.openReviewSheet as Open, apiCalls }
}

function loadSheet() {
	const submits: unknown[] = []
	const { open, apiCalls } = loadDrawer(async (_method, path) => {
		const n = Number(decodeURIComponent(path).match(/pull\/(\d+)/)?.[1])
		return detail(n * 10, n)
	})
	return { open, apiCalls, submits, submit: async (payload: unknown) => { submits.push(payload); return { ok: true } } }
}

const settle = () => new Promise((r) => setTimeout(r, 0))
const dialog = () => page.document.body.querySelector('.rv-sheet') as FakeElement
const submitButton = () => dialog().querySelector('.sheet-foot .primary') as FakeElement

describe('review drawer', () => {
	test('an unsubmitted blocker on a merged layer has a local follow-up control, and only the open layer offers Submit', () => {
		const page = loadPage()
		page.window.prefetchReviewIssue = () => {}
		const view = page.window.reviewView({
			issue: { id: 'i_2', state: 'open', prUrl: pr(1) },
			stack: [1, 2].map((number) => ({ number, url: pr(number), state: number === 1 ? 'merged' : 'open' })),
			reviews: [entry(1, 10).r, entry(2, 20).r],
			followups: [{ roundId: 'r1', number: 1, blocking: 2 }]
		}, {})
		expect(view.textContent).toContain('#1 merged with 2 unsubmitted blocking findings')
		const controls = view.querySelectorAll('button').map((button: FakeElement) => button.getAttribute('aria-label'))
		expect(controls).toContain('Mark follow-up on #1 handled')
		expect(controls).not.toContain('Submit review of #1')
		expect(controls).toContain('Submit review of #2')
	})

	test('Submit on one PR opens the drawer with its verdict and Submit controls', async () => {
		const h = loadSheet()
		h.open({ id: 'i_1' }, [entry(1, 10)], { multi: false, submit: h.submit })
		expect(dialog().open).toBe(true)
		await settle()
		expect(h.apiCalls).toEqual([`GET /api/issues/i_1/review?pr=${encodeURIComponent(pr(1))}`])
		expect(dialog().querySelectorAll('.rv-verdict')).toHaveLength(1)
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
		expect(dialog().querySelectorAll('.rv-pr-tabs .tab-btn')).toHaveLength(3)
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
		let resolveReval!: (v: unknown) => void
		const revalPromise = new Promise((r) => { resolveReval = r })
		const { open, apiCalls } = loadDrawer(async (_method, path) => {
			if (path.includes('&revalidate=1')) return revalPromise
			return { ...detail(10, 1), body: 'Stale summary', stale: true }
		})
		open({ id: 'i_swr' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		// Immediately shows cached content while revalidation is in flight, and keeps Submit disabled until fresh.
		const textarea = dialog().querySelector('.rv-body-input') as FakeElement
		expect(textarea.textContent).toBe('Stale summary')
		expect(submitButton().disabled).toBe(true)
		expect(dialog().textContent).toContain('Refreshing from GitHub...')
		// Simulate the user editing the summary before revalidation completes.
		textarea.value = 'My live edit'
		textarea.dispatchEvent(new FakeEvent('input'))
		resolveReval({ ...detail(10, 1), body: 'Fresh summary from GitHub' })
		await settle()
		expect(apiCalls).toEqual([
			`GET /api/issues/i_swr/review?pr=${encodeURIComponent(pr(1))}`,
			`GET /api/issues/i_swr/review?pr=${encodeURIComponent(pr(1))}&revalidate=1`
		])
		expect(submitButton().disabled).toBe(false)
		expect((dialog().querySelector('.rv-body-input') as FakeElement).textContent).toBe('My live edit')
	})

	test('collapsed file diffs render lazily on toggle instead of on every drawer redraw', async () => {
		const manyFiles = Array.from({ length: 8 }, (_, idx) => ({
			path: `src/f${idx}.ts`,
			previousPath: null,
			status: 'modified',
			additions: 2,
			deletions: 1,
			patch: '@@ -1,2 +1,3 @@\n a\n+b'
		}))
		const { open } = loadDrawer(async () => ({ ...detail(10, 1), files: manyFiles }))
		open({ id: 'i_lazy' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		// 8 files (> 5) start collapsed, so zero file diffs are rendered initially.
		const files = dialog().querySelectorAll('.rv-file')
		expect(files).toHaveLength(8)
		expect(dialog().querySelectorAll('.rv-file-diff')).toHaveLength(0)
		// Opening the first file lazily mounts its diff without redrawing the other 7.
		const first = files[0]!
		first.open = true
		first.dispatchEvent(new FakeEvent('toggle'))
		expect(first.querySelectorAll('.rv-file-diff')).toHaveLength(1)
		expect(dialog().querySelectorAll('.rv-file-diff')).toHaveLength(1)
	})

	test('Drop asks first, then drops the open tab and moves to the next PR still pending', async () => {
		const h = loadSheet()
		const drops: unknown[] = []
		const drop = async (payload: unknown) => { drops.push(payload); return { ok: true } }
		h.open({ id: 'i_drop' }, [entry(1, 10), entry(2, 20)], { multi: true, submit: h.submit, drop })
		await settle()
		const dropButton = () => dialog().querySelector('.sheet-foot .danger') as FakeElement
		const confirm = (answer: string) => {
			const ask = page.document.body.querySelector('.ask') as FakeElement
			;(ask.querySelectorAll('button').find((b) => b.textContent === answer) as FakeElement).click()
		}

		dropButton().click()
		await settle()
		confirm('Cancel')
		await settle()
		expect(drops).toEqual([])

		dropButton().click()
		await settle()
		confirm('Drop review')
		await settle()
		expect(drops).toEqual([{ pr: pr(1), reviewId: 10 }])
		expect(dialog().open).toBe(true)
		const tabs = dialog().querySelectorAll('.rv-pr-tabs .tab-btn')
		expect(tabs[0]!.textContent).toContain('Dropped')
		expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
		expect(submitButton().textContent).toBe('Submit #2')

		dropButton().click()
		await settle()
		confirm('Drop review')
		await settle()
		expect(drops).toEqual([{ pr: pr(1), reviewId: 10 }, { pr: pr(2), reviewId: 20 }])
		expect(dialog().open).toBe(false)
		expect(h.submits).toEqual([])
	})

	test('a refused Drop keeps the drawer open with the error', async () => {
		const h = loadSheet()
		h.open({ id: 'i_drop_err' }, [entry(1, 10)], { multi: false, submit: h.submit, drop: async () => ({ ok: false, error: 'GitHub refused dropping the review on #1' }) })
		await settle()
		;(dialog().querySelector('.sheet-foot .danger') as FakeElement).click()
		await settle()
		;((page.document.body.querySelector('.ask') as FakeElement).querySelectorAll('button').find((b) => b.textContent === 'Drop review') as FakeElement).click()
		await settle()
		expect(dialog().open).toBe(true)
		expect(dialog().querySelector('.sheet-foot .error')!.textContent).toBe('GitHub refused dropping the review on #1')
	})

	test('shows private Needs your eyes box only when reviewerNotes is present', async () => {
		const h = loadSheet()
		h.open({ id: 'i_no_notes' }, [entry(1, 10)], { multi: false, submit: h.submit })
		await settle()
		expect(dialog().querySelectorAll('.rv-eyes')).toHaveLength(0)

		const { open } = loadDrawer(async () => ({ ...detail(10, 1), reviewerNotes: '- Confirm domain boundary between X and Y.' }))
		open({ id: 'i_notes' }, [entry(1, 10)], { multi: false, submit: async () => ({ ok: true }) })
		await settle()
		const box = dialog().querySelector('.rv-eyes') as FakeElement
		expect(box).not.toBeNull()
		expect(box.textContent).toContain('Needs your eyes')
		expect(box.textContent).toContain('Not posted to GitHub')
		expect(box.textContent).toContain('Confirm domain boundary between X and Y.')
	})

	test('issue page stack review shows Redo controls only for PRs with new commits and Redoing while running', async () => {
		const page = loadPage()
		const calls: { method: string; path: string; body: unknown }[] = []
		page.window.prefetchReviewIssue = () => {}
		page.window.refreshBoard = async () => {}
		page.window.drawIssue = async () => {}
		page.window.api = async (method: string, path: string, body?: unknown) => {
			calls.push({ method, path, body })
			return { redone: [{ pr: pr(2), round: 1, next: 2 }, { pr: pr(3), round: 1, next: 2 }] }
		}
		const r1 = { ...entry(1, 10).r, head: 'aaaaaaa', headSeen: null }
		const r2 = { ...entry(2, 20).r, head: 'aaaaaaa', headSeen: 'bbbbbbb' }
		const r3 = { ...entry(3, 30).r, head: 'aaaaaaa', headSeen: 'ccccccc' }
		const view = page.window.reviewView({
			issue: { id: 'i_stack', state: 'open', prUrl: pr(1) },
			stack: [1, 2, 3].map((number) => ({ number, url: pr(number), title: `PR ${number}`, state: 'open' })),
			reviews: [r1, r2, r3]
		}, { running: false })
		const buttons = view.querySelectorAll('button') as FakeElement[]
		const labels = buttons.map((b) => b.getAttribute('aria-label') || b.textContent)
		expect(labels).toContain('Redo 2 updated')
		expect(labels).not.toContain('Redo review of #1')
		expect(labels).toContain('Redo review of #2')
		expect(labels).toContain('Redo review of #3')

		const redoAll = buttons.find((b) => b.textContent === 'Redo 2 updated')!
		redoAll.click()
		await settle()
		expect(calls[0]).toEqual({ method: 'POST', path: '/api/issues/i_stack/review/redo', body: { stale: true } })

		const redoOne = buttons.find((b) => b.getAttribute('aria-label') === 'Redo review of #2')!
		redoOne.click()
		await settle()
		expect(calls[1]).toEqual({ method: 'POST', path: '/api/issues/i_stack/review/redo', body: { pr: pr(2), reviewId: 20 } })

		// While running, discarded rounds marked redoing show Redoing and hide Redo controls.
		const runningView = page.window.reviewView({
			issue: { id: 'i_stack', state: 'open', prUrl: pr(1) },
			stack: [1, 2].map((number) => ({ number, url: pr(number), title: `PR ${number}`, state: 'open' })),
			reviews: [r1, { ...r2, state: 'discarded', redoing: true }]
		}, { running: true })
		expect(runningView.textContent).toContain('Redoing')
		expect(runningView.querySelectorAll('button').map((b: FakeElement) => b.textContent)).not.toContain('Redo updated')
	})

	test('review drawer offers Redo review inside the new-commits notice and advances to the next tab', async () => {
		const redos: unknown[] = []
		const { open } = loadDrawer(async (_method, path) => {
			const n = Number(decodeURIComponent(path).match(/pull\/(\d+)/)?.[1])
			return { ...detail(n * 10, n), prHead: n === 1 ? 'bbbbbbb' : 'aaaaaaa' }
		})
		open({ id: 'i_redo' }, [entry(1, 10), entry(2, 20)], {
			multi: true,
			submit: async () => ({ ok: true }),
			redo: async (payload: unknown) => { redos.push(payload); return { ok: true } }
		})
		await settle()
		const redoBtn = (dialog().querySelectorAll('button') as FakeElement[]).find((b) => b.getAttribute('aria-label') === 'Redo review of #1')
		expect(redoBtn).toBeDefined()
		redoBtn!.click()
		await settle()
		expect(redos).toEqual([{ pr: pr(1), reviewId: 10 }])
		expect(dialog().open).toBe(true)
		const tabs = dialog().querySelectorAll('.rv-pr-tabs .tab-btn')
		expect(tabs[0]!.textContent).toContain('Redoing')
		expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
	})

	test('issue page single-PR review shows Redo review when latest pending round has new commits', async () => {
		const page = loadPage()
		const calls: { method: string; path: string; body: unknown }[] = []
		page.window.prefetchReviewIssue = () => {}
		page.window.refreshBoard = async () => {}
		page.window.drawIssue = async () => {}
		page.window.api = async (method: string, path: string, body?: unknown) => {
			calls.push({ method, path, body })
			return { redone: [{ pr: pr(7), round: 1, next: 2 }] }
		}
		const view = page.window.reviewView({
			issue: { id: 'i_7', state: 'open', prUrl: pr(7), title: 'Single PR' },
			reviews: [{ ...entry(7, 70).r, head: 'aaaaaaa', headSeen: 'bbbbbbb' }]
		}, { running: false })
		const redoBtn = (view.querySelectorAll('button') as FakeElement[]).find((b) => b.getAttribute('aria-label') === 'Redo review of round 1')
		expect(redoBtn).toBeDefined()
		expect(redoBtn!.textContent).toBe('Redo review')
		redoBtn!.click()
		await settle()
		expect(calls).toEqual([{ method: 'POST', path: '/api/issues/i_7/review/redo', body: { pr: pr(7), reviewId: 70 } }])
	})
})

// The cockpit's Submit review button fetches the issue and opens the same drawer. A single-PR issue has no stack,
// so the entry comes from the issue's own PR URL.
describe('cockpit Submit review', () => {
	function loadCockpitOpener(data: unknown, { submitted = [] as unknown[], reviewQueue = [] as unknown[] } = {}) {
		const opened: { issue: unknown; entries: unknown[]; opts: Record<string, unknown> }[] = []
		const navigated: string[] = []
		const draws: number[] = []
		const issue = { data }
		// Cockpit reads wait until the test answers them.
		const cockpitReads: { init?: Record<string, any>; answer: (body: unknown) => void }[] = []
		const page = loadPage({
			fetch: async (url, init) => {
				if (url.startsWith('/api/issues/')) return jsonResponse(issue.data)
				if (url.startsWith('/api/cockpit?')) return new Promise((resolve) => cockpitReads.push({ init, answer: (body) => resolve(jsonResponse(body, { etag: 'W/"read"' })) }))
				return new Promise(() => {})
			}
		})
		page.window.location.hash = '#/'
		const w = page.window
		w.api = async (method: string, path: string) => (method === 'POST' && path.endsWith('/review/submit') ? { submitted } : null)
		w.navigateHash = (href: string) => navigated.push(href)
		w.scheduleCockpitRefetch = () => {}
		w.openReviewSheet = (issueArg: unknown, entries: unknown[], opts: Record<string, unknown>) => opened.push({ issue: issueArg, entries, opts })
		w.drawCockpit = () => draws.push(1)
		w.drawSidebar = () => {}
		const cockpitState = page.run('cockpitState')
		cockpitState.data = { reviewQueue, counts: {} }
		return { open: w.openCockpitReviewSheet as (id: string) => Promise<void>, opened, toasts: page.toasts, navigated, draws, cockpitState, page, cockpitReads }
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
		const firstRead = c.page.window.loadCockpit({ force: true })
		c.cockpitReads[0]!.answer(structuredClone(c.cockpitState.data))
		await firstRead
		c.draws.length = 0
		const before = structuredClone(c.cockpitState.data)
		const readBeforeSubmit = c.page.window.loadCockpit({ force: true })
		expect(c.cockpitReads[1]!.init?.headers?.['if-none-match']).toBe('W/"read"')
		const submit = c.opened[0]!.opts.submit as (payload: unknown) => Promise<{ ok: boolean }>
		expect((await submit({ event: 'recommended', all: true })).ok).toBe(true)
		const shown = () => (c.cockpitState.data.reviewQueue as { key: string; prs: { number: number }[] }[]).map((r) => [r.key, r.prs.map((p) => p.number)])
		expect(shown()).toEqual([
			['rev:stack', [2]],
			['rev:other', [9]]
		])
		expect(c.draws).toHaveLength(1)
		// A read that started before the submit is dropped when it answers, and the next read asks for the whole view.
		c.cockpitReads[1]!.answer(before)
		await readBeforeSubmit
		expect(shown()).toEqual([
			['rev:stack', [2]],
			['rev:other', [9]]
		])
		expect(c.draws).toHaveLength(1)
		void c.page.window.loadCockpit({ force: true })
		expect(c.cockpitReads[2]!.init?.headers?.['if-none-match']).toBeUndefined()

		c.page.window.api = async (method: string, path: string) => (method === 'POST' && path.endsWith('/review/submit') ? { submitted: [{ pr: pr(2) }] } : null)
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
