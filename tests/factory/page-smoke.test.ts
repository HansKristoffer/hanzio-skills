// The page booted on every route against a real service (fake gh and T3): each view draws from the service's answers
// without throwing.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { loadPage } from './fixtures/page.ts'

let h: Harness

beforeAll(async () => {
	h = setup()
	const { work } = scratchRepo(h.dir)
	await h.as('t1')('POST', '/api/issue/start', { cwd: work, title: 'Pick a colour' })
	await h.as('t1')('POST', '/api/issue/ask', { kind: 'question', question: 'Blue or green?', recommend: 'Blue', options: ['Blue', 'Green'] })
})
afterAll(() => h.close())

async function boot(hash: string) {
	const page = loadPage({ hash, fetch: (url, init) => fetch(`http://127.0.0.1:${h.port}${url}`, init as RequestInit) })
	const main = page.document.getElementById('main')!
	for (let i = 0; i < 60 && !/\w/.test(main.textContent); i++) await new Promise((r) => setTimeout(r, 50))
	await new Promise((r) => setTimeout(r, 300))
	return main.textContent
}

test.each([
	['#/board', 'Pick a colour'],
	['#/issue/t1', 'Blue or green?'],
	['#/done', 'Done'],
	['#/', 'React now'],
	['#/kanban', 'React now'],
	['#/reviews', 'Reviews'],
	['#/standup', 'Standup'],
	['#/following', 'Following'],
	['#/dashboard', 'Delivery & code pace'],
	['#/dashboard/reviews', 'Inline comment outcomes'],
	['#/dashboard/flow', 'Work flow and time per step'],
	['#/intake', 'Add source'],
	['#/settings', 'All projects']
])('%s draws', async (hash, text) => {
	expect(await boot(hash)).toContain(text)
})
