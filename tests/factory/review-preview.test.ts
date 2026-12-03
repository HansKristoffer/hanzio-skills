// Which PR a review issue's dev environment runs, as the page reads it: the top open PR of a stack, and the newest
// head the service saw there, so the card says when the environment fell behind. Slices the page's real function.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { APP_DIR } from '../../.claude/skills/factory/app/env.ts'

const html = readFileSync(join(APP_DIR, 'page.html'), 'utf8')
const start = html.indexOf('function reviewPreviewTarget(')
const end = html.indexOf('function previewCard(', start)
const context: Record<string, unknown> = {}
vm.runInNewContext(`${html.slice(start, end)}\nthis.reviewPreviewTarget = reviewPreviewTarget`, context)
const target = context.reviewPreviewTarget as (data: unknown) => { head: string | null; note: string | null }

const url = (n: number) => `https://github.com/acme/api/pull/${n}`
const round = (n: number, r: number, head: string, headSeen: string | null = null) => ({ prUrl: url(n), round: r, head, headSeen })

test('a stack runs on its top open PR, at the newest head seen there', () => {
	const data = {
		issue: { prUrl: url(1) },
		stack: [
			{ number: 1, url: url(1), state: 'open' },
			{ number: 2, url: url(2), state: 'open' },
			{ number: 3, url: url(3), state: 'closed' }
		],
		reviews: [round(1, 1, 'a1'), round(2, 1, 'b1'), round(2, 2, 'b2', 'b3')]
	}
	expect(target(data)).toEqual({ head: 'b3', note: 'Starts the app on the top PR, #2, which holds every layer of the stack.' })
})

test('one PR uses its own newest round, and no round yet gives no head', () => {
	expect(target({ issue: { prUrl: url(7) }, reviews: [round(7, 1, 'c1'), round(7, 2, 'c2')] })).toEqual({ head: 'c2', note: null })
	expect(target({ issue: { prUrl: url(7) }, reviews: [] })).toEqual({ head: null, note: null })
})
