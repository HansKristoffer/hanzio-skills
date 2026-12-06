// The page's reads (`load` in page.html): one GET per key with ETag revalidation, the <head> boot fetch, and the
// sessionStorage copy a reload paints from.
import { describe, expect, test } from 'bun:test'
import { jsonResponse, loadPage } from './fixtures/page.ts'

const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms))

describe('page reads', () => {
	test('a reload paints from the last answer and asks again with its ETag; a 304 keeps the same data', async () => {
		const pending = new Promise(() => {})
		const first = loadPage({ fetch: async (url) => (url === '/api/cockpit?scope=' ? jsonResponse({ rows: ['a'] }, { etag: 'W/"1"' }) : pending) })
		expect(await first.window.load('cockpit:', '/api/cockpit?scope=')).toEqual({ rows: ['a'] })
		await settle(120)

		const sent: (string | undefined)[] = []
		const reloaded = loadPage({
			session: first.window.sessionStorage.map,
			fetch: async (url, init) => {
				if (url !== '/api/cockpit?scope=') return pending
				sent.push(init?.headers?.['if-none-match'])
				return jsonResponse(null, { status: 304 })
			}
		})
		const slot = reloaded.window.readSlot('cockpit:')
		expect(slot.data).toEqual({ rows: ['a'] })
		expect(slot.dirty).toBe(true)
		const held = slot.data
		expect(await reloaded.window.load('cockpit:', '/api/cockpit?scope=')).toBe(held)
		expect(sent).toEqual(['W/"1"'])
		expect(slot.dirty).toBe(false)
	})

	test('the <head> fetch of the same URL is used once, and concurrent reads share one request', async () => {
		const page = loadPage({ fetch: async (url) => (url === '/api/mcp' ? jsonResponse({ from: 'network' }) : new Promise(() => {})) })
		page.window.__boot = { '/api/mcp': Promise.resolve(jsonResponse({ from: 'boot' })) }
		const before = page.fetches.length
		expect(await page.window.load('mcp', '/api/mcp')).toEqual({ from: 'boot' })
		expect(page.fetches.length).toBe(before)
		const [a, b] = await Promise.all([page.window.load('mcp', '/api/mcp'), page.window.load('mcp', '/api/mcp')])
		expect(a).toEqual({ from: 'network' })
		expect(b).toBe(a)
		expect(page.fetches.length).toBe(before + 1)
	})

	test('the Dashboard shows a failed read instead of loading forever', async () => {
		const page = loadPage({
			hash: '#/dashboard',
			fetch: async (url) => (url.startsWith('/api/dashboard/stats') ? jsonResponse({ error: 'stats store is locked' }, { status: 500 }) : new Promise(() => {}))
		})
		await settle(10)
		const main = page.document.getElementById('main')!
		expect(main.textContent).toContain('stats store is locked')
		expect(main.textContent).toContain('Try again')
	})
})
