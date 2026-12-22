import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPrepared, prepareComposition, seekFast } from '../../.claude/skills/product-video/video.ts'

const SKILL_DIR = join(import.meta.dir, '../../.claude/skills/product-video')
type Box = { x: number; y: number; width: number; height: number }

/**
 * A film on the sample product's three shots. `build` is the composition's own code; the result
 * measures it: `box` reads an element, or a part of a shot, at a film time, in frame pixels.
 */
async function film(build: string, { duration = 6, body = '', timing }: { duration?: number; body?: string; timing?: unknown } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'pv-moves-'))
	await mkdir(join(dir, 'assets'))
	await cp(join(SKILL_DIR, 'templates/ui'), join(dir, 'assets/ui'), { recursive: true })
	if (timing) {
		await mkdir(join(dir, 'film'))
		await writeFile(join(dir, 'film/timing.json'), JSON.stringify(timing))
	}
	const file = join(dir, 'film.html')
	await writeFile(
		file,
		`<!doctype html><html><head><meta name="film-size" content="1920x1080"><style>
* { box-sizing: border-box } body { background: #eee; font: 700 60px sans-serif }
.scene { position: absolute; inset: 0; background: #fff } #next { background: #24f; color: #fff }
#cam, .shot { position: absolute; inset: 0 } #label { white-space: nowrap; background: #000; color: #fff; padding: 20px }
</style></head><body>
<section class="scene" id="app"><div id="cam"><div class="shot" id="week" data-ui="assets/ui/week"></div><div class="shot" id="choose" data-ui="assets/ui/choose"></div><div class="shot" id="done" data-ui="assets/ui/done"></div></div><div id="label">Free all day</div></section>
<section class="scene" id="next"><h1>Next</h1><div id="box" style="position:absolute;left:300px;top:300px;width:900px;height:400px;background:#fff"></div></section>${body}
<script>Film.create({ duration: ${duration}, build(film) { const { tl } = film; ${build} } })</script></body></html>`
	)
	const prep = await prepareComposition(file)
	const opened = await openPrepared(prep, 1).catch(async (error) => {
		await rm(dir, { recursive: true, force: true })
		throw error
	})
	return {
		film: opened.film,
		box: async (selector: string, t: number): Promise<Box & { opacity: number }> => {
			await seekFast(opened.page, t, prep.footage)
			return opened.page.evaluate((target: string) => {
				const el = (window as unknown as { Film: { ui(s: string): Element } }).Film.ui(target)
				const { x, y, width, height } = el.getBoundingClientRect()
				let opacity = 1
				for (let node: Element | null = el; node; node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null)) opacity *= getComputedStyle(node).visibility === 'hidden' ? 0 : Number(getComputedStyle(node).opacity)
				return { x, y, width, height, opacity }
			}, selector)
		},
		run: <T>(t: number, fn: () => T): Promise<T> => seekFast(opened.page, t, prep.footage).then(() => opened.page.evaluate(fn)),
		close: async () => {
			await opened.browser.close()
			await rm(dir, { recursive: true, force: true })
		}
	}
}
const centre = ({ x, y, width, height }: Box) => ({ x: x + width / 2, y: y + height / 2 })

describe('pointing at the product', () => {
	let shown: Awaited<ReturnType<typeof film>>
	beforeAll(async () => {
		shown = await film(`
			Film.show(tl, '#app', 0)
			Film.become(tl, '#week', '#choose', 1.5)
			Film.become(tl, '#choose', '#done', 4, { dur: 0.6 })
			Film.focus(tl, '#cam', '#choose #give', 1.6, { fill: 0.7 })
			Film.ring(tl, '#choose text=Elif', 2.8, { out: 3.8 })
			Film.callout(tl, '#label', '#choose text=Elif', 2.8, { out: 3.8 })
			Film.focus(tl, '#cam', null, 4.6)
			Film.cursor(tl, [{ at: 1.4, to: '#week #friday', click: true }, { at: 3.9, to: '#choose text=Elif', click: true }])
		`)
	}, 30_000)
	afterAll(() => shown.close())

	test('text finds the control it labels, not the bare words', async () => {
		const row = await shown.box('#choose text=Elif', 3)
		const named = await shown.box('#choose [data-to=Elif]', 3)
		// "Elif Free all day" is the button; "Elif" alone is a word in it and in the week's own list.
		expect(row.width).toBeLessThan(named.width)
	})

	test('the camera centres a target and fills the frame as asked, clear of the edges', async () => {
		const panel = await shown.box('#choose #give', 3)
		expect(Math.max(panel.width / 1920, panel.height / 1080)).toBeCloseTo(0.7, 1)
		expect(Math.abs(centre(panel).x - 960)).toBeLessThan(2)
		const page = await shown.box('#choose', 3)
		expect(page.x).toBeLessThanOrEqual(0.5)
		expect(page.y).toBeLessThanOrEqual(0.5)
		expect(page.x + page.width).toBeGreaterThanOrEqual(1919.5)
	})

	test('the ring sits around its target, also while the camera moves on', async () => {
		for (const t of [3.2, 3.7]) {
			const [ring, target] = [await shown.box('.film-ring', t), await shown.box('#choose text=Elif', t)]
			expect(ring.opacity).toBe(1)
			expect(Math.abs(centre(ring).x - centre(target).x)).toBeLessThan(2)
			expect(Math.abs(centre(ring).y - centre(target).y)).toBeLessThan(2)
			expect(ring.width).toBeGreaterThan(target.width)
		}
	})

	test('the callout stands beside its target, inside the frame', async () => {
		const [label, target] = [await shown.box('#label', 3.5), await shown.box('#choose text=Elif', 3.5)]
		const apart = label.x >= target.x + target.width || label.x + label.width <= target.x || label.y >= target.y + target.height || label.y + label.height <= target.y
		expect(apart).toBe(true)
		expect(label.x).toBeGreaterThanOrEqual(0)
		expect(label.x + label.width).toBeLessThanOrEqual(1920)
	})

	test('the pointer is on the target when it clicks, and the click sounds by itself', async () => {
		for (const [t, selector] of [[1.4, '#week #friday'], [3.9, '#choose text=Elif']] as const) {
			const [tip, target] = [await shown.box('.film-cursor', t), await shown.box(selector, t)]
			expect(tip.x).toBeGreaterThan(target.x)
			expect(tip.x).toBeLessThan(target.x + target.width)
			expect(tip.y).toBeGreaterThan(target.y)
			expect(tip.y).toBeLessThan(target.y + target.height)
		}
		expect(shown.film.cues.filter(({ sound }) => sound === 'click').map(({ t }) => t)).toEqual([1.4, 3.9])
	})

	test('a new state moves only what differs: the shift slides, its neighbours stay', async () => {
		const [start, middle, end] = [await shown.box('#done #friday', 4.01), await shown.box('#done #friday', 4.1), await shown.box('#done #friday', 5.9)]
		// It leaves from where the shift before it was, one row up, and lands in its own cell.
		expect(middle.y).toBeGreaterThan(start.y)
		expect(end.opacity).toBe(1)
		const still = await Promise.all([4.01, 4.2].map((t) => shown.box('#done text=Marek', t)))
		expect(still[1].y).toBeCloseTo(still[0].y, 0)
		expect(still[0].opacity).toBe(1)
	})
})

describe('aiming', () => {
	const show = "Film.show(tl, '#app', 0); tl.set('#choose, #done', { autoAlpha: 0 }, 0);"
	const inside = (inner: Box, outer: Box) => inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1

	test('a pointer written before the camera still rides with it', async () => {
		const shown = await film(`${show} Film.cursor(tl, [{ at: 1, to: '#week #friday', click: true }], { stay: true }); Film.focus(tl, '#cam', '#week #friday', 1.05, { scale: 2 })`)
		try {
			for (const t of [1, 1.4, 2.5]) {
				const tip = await shown.box('.film-cursor', t)
				expect(inside({ ...tip, width: 0, height: 0 }, await shown.box('#week #friday', t))).toBe(true)
			}
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('a pointer with nothing to do steps out of the picture', async () => {
		const shown = await film(`${show} Film.cursor(tl, [{ at: 1, to: '#week #friday', click: true }, { at: 5, to: '#week text=Publish', click: true }])`)
		try {
			expect((await shown.box('.film-cursor', 1.2)).opacity).toBe(1)
			expect((await shown.box('.film-cursor', 3)).opacity).toBe(0)
			expect((await shown.box('.film-cursor', 5)).opacity).toBe(1)
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('avoid keeps a target clear of what lies over the picture, place puts it where asked', async () => {
		const shown = await film(`${show} tl.set('#label', { position: 'absolute', left: 60, bottom: 60 }, 0)
			Film.focus(tl, '#cam', ['#week text=Marek', '#week #friday'], 1, { fill: 0.95, avoid: '#label', dur: 0.5 })
			Film.focus(tl, '#cam', '#week #friday', 3, { scale: 2, place: [0.45, 0.4], dur: 0.5 })`)
		try {
			const [name, label] = [await shown.box('#week text=Marek', 2), await shown.box('#label', 2)]
			expect(name.y + name.height <= label.y || name.x >= label.x + label.width).toBe(true)
			expect(inside(await shown.box('#week #friday', 2), { x: 0, y: 0, width: 1920, height: 1080 })).toBe(true)
			const shift = centre(await shown.box('#week #friday', 4))
			expect(shift.x / 1920).toBeCloseTo(0.45, 2)
			expect(shift.y / 1080).toBeCloseTo(0.4, 2)
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('fill never pulls back past the edges of the picture', async () => {
		const shown = await film(`${show} Film.focus(tl, '#cam', '#week', 1, { fill: 0.9, dur: 0.4 }); Film.focus(tl, '#cam', { x: 900, y: 500, width: 400, height: 200 }, 2.5, { fill: 0.5, dur: 0.4 })`)
		try {
			const page = await shown.box('#week', 2)
			expect([page.x, page.y, page.width].map(Math.round)).toEqual([0, 0, 1920])
			// A box is where things are before the camera moves: its centre lands in the middle.
			const after = await shown.box('#week', 4)
			const zoom = after.width / 1920
			expect(zoom).toBeCloseTo(2.4, 1)
			expect(after.x + 1100 * zoom).toBeCloseTo(960, 0)
			expect(after.y + 600 * zoom).toBeCloseTo(540, 0)
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('a drag takes the element along with the pointer and leaves it there', async () => {
		const shown = await film(`${show} Film.focus(tl, '#cam', '#week .grid', 0.2, { scale: 1.3, dur: 0.3 })
			Film.cursor(tl, [{ at: 1, to: '#week #friday' }, { at: 2.5, to: '#week text=Publish', drag: '#week #friday' }], { stay: true })`)
		try {
			const [start, middle, end, goal] = [await shown.box('#week #friday', 1.2), await shown.box('#week #friday', 2.2), await shown.box('#week #friday', 3), await shown.box('#week text=Publish', 3)]
			expect(middle.x).toBeGreaterThan(start.x)
			expect(middle.x).toBeLessThan(end.x)
			const tip = await shown.box('.film-cursor', 3)
			// The pointer is on its target, and still on the card it carried there.
			expect(inside({ ...tip, width: 0, height: 0 }, goal)).toBe(true)
			expect(inside({ ...tip, width: 0, height: 0 }, end)).toBe(true)
			expect((await shown.box('#week #friday', 0.9)).x).toBeCloseTo(start.x, 0)
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('a list of targets is framed as one, and words in a cell are the words, not the cell', async () => {
		const shown = await film(`${show} Film.focus(tl, '#cam', ['#week text=Ada', '#week text=Teo'], 1, { fill: 0.5, dur: 0.4 }); Film.strike(tl, '#week text=Marek', 2)`)
		try {
			const [ada, teo] = [await shown.box('#week text=Ada', 2), await shown.box('#week text=Teo', 2)]
			expect(Math.abs((ada.y + teo.y + teo.height) / 2 - 540)).toBeLessThan(3)
			const [line, words] = [await shown.box('.film-strike', 3), await shown.box('#week text=Marek', 3)]
			expect(line.x).toBeLessThan(words.x)
			expect(line.width).toBeLessThan(words.width * 1.4)
			expect(line.y).toBeGreaterThan(words.y)
			expect(line.y).toBeLessThan(words.y + words.height)
		} finally {
			await shown.close()
		}
	}, 30_000)
})

describe('hand-overs', () => {
	for (const how of ['push', 'cover', 'dive', 'morph', 'iris', 'wipe', 'cut']) {
		test(`${how}: no frame between the scenes is empty, and the next one lands whole`, async () => {
			const shown = await film(`
				Film.show(tl, '#app', 0)
				tl.set('#choose, #done, #label', { autoAlpha: 0 }, 0)
				Film.next(tl, '#app', '#next', 2, { how: '${how}', into: '#week #friday', from: '#week #friday' })
			`)
			try {
				for (const t of [2.02, 2.2, 2.4, 2.7]) {
					// Wherever the ground of the page would show, one of the scenes covers it.
					const bare = await shown.run(t, () => {
						const points = Array.from({ length: 60 }, (_, i) => [((i % 10) + 0.5) * 192, (Math.floor(i / 10) + 0.5) * 180])
						return points.filter(([x, y]) => !document.elementsFromPoint(x, y).some((el) => el.classList.contains('scene') && Number(getComputedStyle(el).opacity) > 0.3)).length
					})
					expect(bare).toBe(0)
				}
				const landed = await shown.box('#next', 3.5)
				expect([landed.x, landed.y, landed.width, landed.height, landed.opacity].map(Math.round)).toEqual([0, 0, 1920, 1080, 1])
				expect((await shown.box('#app', 3.5)).opacity).toBe(0)
			} finally {
				await shown.close()
			}
		}, 30_000)
	}

	test('a morph never shows the words of both scenes at once, and moves one thing, not two', async () => {
		const shown = await film(`Film.show(tl, '#app', 0); tl.set('#choose, #done', { autoAlpha: 0 }, 0); Film.next(tl, '#app', '#next', 2, { how: 'morph', from: '#label', to: '#box' })`)
		try {
			// The next scene's ground fades in; it never flashes first.
			const ground = await shown.run(2.02, () => getComputedStyle(document.getElementById('next')!).backgroundColor)
			expect(ground).toMatch(/, 0(\.0\d*)?\)$/)
			for (const t of [2.05, 2.2, 2.35, 2.5, 2.7]) {
				const [before, after] = await shown.run(t, () => {
					const seen = (el: Element) => {
						let opacity = 1
						for (let node: Element | null = el; node; node = node.parentElement) {
							const style = getComputedStyle(node)
							opacity *= style.visibility === 'hidden' ? 0 : Number(style.opacity) * Number(style.filter.match(/opacity\(([\d.]+)\)/)?.[1] ?? 1)
						}
						return opacity
					}
					return [seen(document.getElementById('cam')!), seen(document.querySelector('#next h1')!)]
				})
				expect(Math.min(before, after)).toBeLessThan(0.1)
				expect((await shown.box('#label', t)).opacity).toBe(0)
			}
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('what grows keeps its outer edge on the way, and takes the corners of what it grew from', async () => {
		const shown = await film(`Film.show(tl, '#app', 0); tl.set('#choose, #done', { autoAlpha: 0 }, 0); Film.next(tl, '#app', '#next', 2, { how: 'morph', from: '#label', to: '#box' })`, { body: '<style>#label { border-radius: 20% } #box { box-shadow: 0 0 0 8px #000 }</style>' })
		try {
			const clip = (t: number) => shown.run(t, () => getComputedStyle(document.getElementById('box')!).clipPath.match(/-?[\d.]+(?=px)/g)!.map(Number))
			const label = await shown.box('#label', 1)
			const [start, late] = [await clip(2.001), await clip(2.7)]
			const scale = label.height / (400 - 2 * start[0])
			// 20 % of the label's short side, as it looks on screen.
			expect(start.at(-1)! * scale).toBeCloseTo(label.height * 0.2, 0)
			// Before it stands, the clip already leaves room for the ring around it.
			expect(Math.max(late[0], late[1])).toBeLessThan(-8)
		} finally {
			await shown.close()
		}
	}, 30_000)

	// The toast is as wide as it is tall times the frame's own shape, plus a rounding error: the case
	// that once put 1.1e-13px into the clip.
	for (const into of ['#week #friday', '#toast']) test(`a dive opens exactly out of its target: ${into}`, async () => {
		const shown = await film(`Film.show(tl, '#app', 0); tl.set('#choose, #done, #label', { autoAlpha: 0 }, 0); Film.next(tl, '#app', '#next', 2, { how: 'dive', into: '${into}' })`, { body: '<style>#toast { position: absolute; left: 611.3px; top: 703.7px; width: 577.7777778px; height: 325px; background: #000 }</style><div id="toast"></div>' })
		try {
			const target = await shown.box(into, 1.9)
			const opening = await shown.run(2.001, () => {
				const el = document.getElementById('next')!
				const rect = el.getBoundingClientRect()
				const [top, side] = getComputedStyle(el).clipPath.match(/[\d.]+(?=px)/g)!.map(Number)
				const scale = rect.width / el.offsetWidth
				return { x: rect.x + side * scale, y: rect.y + top * scale, width: rect.width - 2 * side * scale, height: rect.height - 2 * top * scale }
			})
			for (const key of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(opening[key] - target[key])).toBeLessThan(4)
		} finally {
			await shown.close()
		}
	}, 30_000)
})

describe('words', () => {
	const timing = [
		{ id: 'a', audio: '', dur: 3, words: [{ text: 'The', start: 0.1, end: 0.2 }, { text: 'shift,', start: 0.4, end: 0.8 }, { text: 'the', start: 1, end: 1.1 }, { text: 'week.', start: 1.2, end: 1.6 }] },
		{ id: 'b', audio: '', dur: 3, words: [{ text: 'The', start: 0.5, end: 0.6 }, { text: 'week', start: 0.7, end: 1 }, { text: 'adds', start: 1.1, end: 1.4 }, { text: 'up.', start: 1.5, end: 1.8 }] }
	]
	test('said gives the time of a phrase, in any scene or one, and says what it heard when it finds none', async () => {
		const shown = await film(`window.times = [Film.said('the week', { lead: 0 }), Film.said('The week', { scene: 'b', lead: 0 }), Film.said('week', { nth: 2, lead: 0 }), Film.said('adds up', { end: true })]; try { Film.said('the month') } catch (error) { window.wrong = error.message }`, { timing })
		try {
			const { times, wrong } = await shown.run(0, () => ({ times: (window as unknown as { times: number[] }).times, wrong: (window as unknown as { wrong: string }).wrong }))
			expect(times).toEqual([1, 3.5, 3.7, 4.8])
			expect(wrong).toContain('the voice never says "the month"')
			expect(wrong).toContain('The shift, the week.')
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('speak lands each word as it is said', async () => {
		const shown = await film(`Film.show(tl, '#next', 0); Film.speak(tl, '#line', { scene: 'b' })`, { timing, body: '<p id="line" style="position:absolute;left:0;top:0;z-index:9">The week still adds up.</p>' })
		try {
			const visible = (t: number) => shown.run(t, () => [...document.querySelectorAll('#line div')].filter((el) => Number(getComputedStyle(el).opacity) > 0.9 && getComputedStyle(el).visibility === 'visible').map((el) => el.textContent))
			expect(await visible(3.45)).toEqual([])
			expect(await visible(3.75)).toEqual(['The', 'week'])
			// "still" is not said: it comes between its neighbours.
			expect(await visible(4.9)).toEqual(['The', 'week', 'still', 'adds', 'up.'])
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('captions can be asked for some scenes only, and film.draw follows the time', async () => {
		const shown = await film(`window.some = Film.voiceCues('b').map((cue) => cue.text); window.all = Film.voiceCues().length; film.draw(0, 6, (t) => { document.getElementById('label').dataset.t = t.toFixed(1) })`, { timing })
		try {
			const { some, all } = await shown.run(0, () => ({ some: (window as unknown as { some: string[] }).some, all: (window as unknown as { all: number }).all }))
			expect(some).toEqual(['The week adds up.'])
			expect(all).toBeGreaterThan(1)
			expect(await shown.run(2.5, () => document.getElementById('label')!.dataset.t)).toBe('2.5')
		} finally {
			await shown.close()
		}
	}, 30_000)

	test('type fills in letter by letter and ends where it says', async () => {
		const shown = await film(`Film.show(tl, '#next', 0); window.end = Film.type(tl, '#field', 'Friday', 1, { cps: 10 })`, { body: '<input id="field" style="position:absolute;left:100px;top:100px;font:40px sans-serif;z-index:9" value="x">' })
		try {
			const value = (t: number) => shown.run(t, () => (document.getElementById('field') as HTMLInputElement).value)
			expect(await value(0.5)).toBe('x')
			const half = await value(1.35)
			expect('Friday'.startsWith(half)).toBe(true)
			expect(half.length).toBeGreaterThan(0)
			expect(half.length).toBeLessThan(6)
			expect(await value(await shown.run(0, () => (window as unknown as { end: number }).end + 0.05))).toBe('Friday')
		} finally {
			await shown.close()
		}
	}, 30_000)
})

test('a part that is not there names what is, at once', async () => {
	const started = Date.now()
	const failed = await film(`Film.ring(tl, '#choose text=Elf', 1)`).then(() => '', (error) => String(error))
	expect(failed).toContain('no "#choose text=Elf"')
	expect(failed).toContain('text=Elif')
	expect(Date.now() - started).toBeLessThan(8000)
}, 30_000)
