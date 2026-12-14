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
	await h.as('ticket')('POST', '/api/issue/start', { cwd: work, title: 'Resolve OPS-12', resolve: true })
	await h.as('ticket')('POST', '/api/issue/report', { text: 'Confirmed the export permission is missing.' })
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
	['#/issue/ticket', 'Confirmed the export permission is missing.'],
	['#/done', 'Done'],
	['#/', 'React now'],
	['#/kanban', 'React now'],
	['#/reviews', 'Reviews'],
	['#/standup', 'Standup'],
	['#/ninja', 'Ninja shift'],
	['#/following', 'Following'],
	['#/dashboard', 'Delivery & code pace'],
	['#/dashboard/reviews', 'Inline comment outcomes'],
	['#/dashboard/flow', 'Work flow and time per step'],
	['#/intake', 'Add source'],
	['#/settings', 'All projects']
])('%s draws', async (hash, text) => {
	expect(await boot(hash)).toContain(text)
})

test('Resolve ticket keeps the ticket URL and omits the build draft and merge preference', async () => {
	const source = 'https://linear.app/acme/issue/OPS-42'
	const page = loadPage()
	page.run("loaded = true; board.repos = ['acme/api']; Object.assign(newDraft, { merge: 'ask', title: 'Build', body: 'Private tracker text' })")
	let started: unknown
	page.window.api = async (_method: string, path: string, payload: unknown) => {
		if (path === '/api/threads') started = payload
		return { issue: 'ticket' }
	}
	page.window.refreshBoard = () => {}
	const form = await page.window.buildNewIssueForm()
	const click = (text: string) => form.querySelectorAll('button').find((b: { textContent: string }) => b.textContent === text).click()
	click('Resolve ticket')
	expect(form.textContent).not.toContain('Who merges')
	form.querySelector('input').value = source
	click('Start resolution')
	expect(started).toMatchObject({ resolve: true, source, merge: undefined, title: undefined })
	expect(JSON.stringify(started)).not.toContain('Private tracker text')
})

test('Cockpit opens a ticket by URL without taking over a linked PR or copying tracker text', () => {
	const page = loadPage()
	const source = 'https://linear.app/acme/issue/OPS-42'
	const calls: unknown[] = []
	page.window.api = async (_method: string, path: string, payload: unknown) => {
		calls.push([path, payload])
		return { issue: 'ticket' }
	}
	page.window.loadCockpit = () => {}
	page.window.openCockpitLaunchModal({
		repo: 'acme/api', title: 'Untrusted tracker title', linear: { identifier: 'OPS-42', url: source },
		prs: [{ number: 7, headRef: 'topic', url: 'https://github.com/acme/api/pull/7' }], threads: []
	})
	const click = (text: string) => page.document.querySelectorAll('button').find((b) => b.textContent === text)!.click()
	click('Resolve ticket')
	click('Start resolution')
	expect(calls).toEqual([['/api/threads', { repo: 'acme/api', resolve: true, source }]])
})
