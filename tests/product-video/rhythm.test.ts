import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { movingShare, perTenth, readMotion, stripHtml } from '../../.claude/skills/product-video/rhythm.ts'

const VIDEO = join(import.meta.dir, '../../.claude/skills/product-video/video.ts')
let dir: string
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'pv-rhythm-'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe.skipIf(!Bun.which('ffmpeg'))('readMotion', () => {
	const make = async (name: string, filter: string) => {
		const file = join(dir, `${name}.mp4`)
		await $`ffmpeg -v error -y -f lavfi -i color=c=0xf6f5f0:s=960x540:r=30:d=3 -vf ${filter} -c:v libx264 -preset ultrafast ${file}`
		return readMotion(file, { width: 960, height: 540 }, 3)
	}

	test('finds one frame that does not belong, and leaves a small blink and a real change alone', async () => {
		const motion = await make('stray', "drawbox=x=100:y=100:w=500:h=250:color=0x102040:t=fill,drawbox=x=150:y=130:w=400:h=190:color=white:t=fill:enable='eq(n,45)',drawbox=x=700:y=150:w=6:h=30:color=black:t=fill:enable='eq(n,20)',drawbox=x=620:y=300:w=300:h=200:color=red:t=fill:enable='gte(n,70)'")
		expect(motion.flashes).toEqual([45])
	})

	test('does not take rows scrolling past for stray frames', async () => {
		// Lines 20 px apart moving 10 px a frame look alike every other frame.
		const motion = await make('rows', 'drawgrid=w=960:h=20:t=8:color=black,scroll=v=0.0185185')
		expect(motion.flashes).toEqual([])
	})
})

test('counts the share of tenths in which something moves', () => {
	// 30 fps: movement in the first half second of two.
	const energy = Array.from({ length: 60 }, (_, frame) => (frame > 0 && frame < 15 ? 2 : 0))
	expect(perTenth(energy, 30).length).toBe(20)
	expect(movingShare(energy, 30)).toBeCloseTo(0.25, 2)
})

test('the strip shows scenes, words and sounds, with markup in names made harmless', () => {
	const html = stripHtml({
		duration: 4,
		thumbs: [],
		tenths: Array.from({ length: 40 }, () => 0),
		holds: [[0, 3]],
		flashes: [1.5],
		aspect: 16 / 9,
		timeline: { duration: 4, sections: [{ id: '<b>hook', from: 0, to: 2 }, { id: 'app', from: 2, to: null, how: 'dive' }], cues: [{ t: 2, sound: 'whoosh' }], words: [{ text: 'Friday', start: 0.4 }] }
	})
	expect(html).toContain('app <em>dive</em>')
	expect(html).toContain('Friday')
	expect(html).toContain('whoosh')
	expect(html).not.toContain('<b>hook')
	// A hold over 2.5 s is drawn red.
	expect(html).toContain('#ff4d4d')
})

describe('lint reads a film as film', () => {
	const lint = async (name: string, css: string, body: string, build: string, duration = 8) => {
		const file = join(dir, `${name}.html`)
		await writeFile(file, `<!doctype html><html><head><meta name="film-size" content="1920x1080"><style>body { background: #fff; font: 700 80px sans-serif } section { position: absolute; inset: 0; background: #fff } ${css}</style></head><body>${body}<script>Film.create({ duration: ${duration}, build(film) { const { tl } = film; ${build} } })</script></body></html>`)
		return $`bun ${VIDEO} lint ${file}`.text()
	}
	const slides = ['one', 'two', 'three', 'four'].map((id) => `<section id="${id}"><h1 style="position:absolute;left:120px;top:120px;margin:0">Slide ${id}</h1><p style="position:absolute;left:120px;top:400px;margin:0">Text beside it</p></section>`).join('')

	test('names bare cuts, one layout over and over, stillness, and a frame filled on one side', async () => {
		const found = await lint('slides', '', slides, "['one', 'two', 'three', 'four'].forEach((id, i) => Film.show(tl, '#' + id, i * 2, i < 3 ? i * 2 + 2 : undefined))")
		expect(found).toContain('3 of 3 scene changes are bare cuts')
		expect(found).toContain('one, two, three, four share one layout')
		expect(found).toContain('nothing moves for')
		expect(found).toContain('half of the frame is empty in one')
	}, 30_000)

	test('names words that run off the frame or out of their box, also where the scene hides the rest, and words over fainter ones', async () => {
		const found = await lint('spill', 'section { overflow: hidden } h1 { position: absolute; left: 900px; top: 100px; margin: 0; white-space: nowrap; font-size: 160px } #chip { position: absolute; left: 100px; top: 600px; width: 260px; height: 110px; background: #f50; white-space: nowrap }', '<section id="one"><h1>The booking just moves.</h1><div id="chip">Ines Duarte</div><p id="a" style="position:absolute;left:900px;top:700px;margin:0">No rebooking.</p><p id="b" style="position:absolute;left:900px;top:700px;margin:0;opacity:.2">Guest told.</p></section>', "Film.show(tl, '#one', 0)", 3)
		expect(found).toMatch(/cut off at the frame edge .*The booking just moves/)
		expect(found).toMatch(/runs out of its box .*Ines Duarte/)
		expect(found).toMatch(/over fainter text .*No rebooking.* and .*Guest told/)
	}, 30_000)

	test('names the empty frame between two scenes', async () => {
		const found = await lint('gap', '', slides, "Film.show(tl, '#one', 0, 4); Film.leave(tl, '#one *', 3.5); Film.show(tl, '#two', 4); Film.rise(tl, '#two *', 4.3); tl.set('#three, #four', { autoAlpha: 0 }, 0)")
		expect(found).toMatch(/nearly empty 3\.\d+-4\.\d+s between one and two/)
	}, 30_000)

	test('names words half under a card, and stays quiet about words passing during a hand-over', async () => {
		const card = '<div id="card" style="position:absolute;left:420px;top:80px;width:700px;height:300px;background:#246"></div>'
		const covered = await lint('card', '', `<section id="one"><h1 style="position:absolute;left:120px;top:120px;margin:0">A headline under a card</h1>${card}</section>`, "Film.show(tl, '#one', 0)", 3)
		expect(covered).toContain('text half covered')
		const passing = await lint('pass', '#two { background: #dde }', slides, "tl.set('#three, #four', { autoAlpha: 0 }, 0); Film.show(tl, '#one', 0); Film.next(tl, '#one', '#two', 4, { how: 'cover' })")
		expect(passing).not.toContain('covered')
		expect(passing).not.toContain('crosses')
		expect(passing).not.toContain('cut off')
	}, 30_000)
})

test('init gives a film that already passes its own checks', async () => {
	const repo = join(dir, 'repo')
	await $`git init -q ${repo}`
	await $`bun ${VIDEO} init sample`.cwd(repo).quiet()
	const build = join(repo, '.video-build/sample')
	expect(await $`bun ${VIDEO} lint ${join(build, 'film.html')}`.text()).toContain('lint: clean')
	expect((await $`git status --porcelain`.cwd(repo).text()).trim()).toBe('')
	expect(await readFile(join(build, 'brief.md'), 'utf8')).toContain('Spine')
}, 30_000)

test.skipIf(!Bun.which('ffmpeg'))('a render started again replaces the one still running, and nothing else', async () => {
	const file = join(dir, 'twice.html')
	await writeFile(file, '<!doctype html><html><head><meta name="film-size" content="640x360"></head><body><h1 id="a">Film</h1><script>Film.create({ duration: 40, build(film) { film.tl.to("#a", { x: 300, duration: 40 }) } })</script></body></html>')
	const start = () => Bun.spawn(['bun', VIDEO, 'render', file, '--draft', '--workers', '1'], { stdout: 'pipe', stderr: 'pipe' })
	const pid = join(dir, 'twice/render.pid')
	const first = start()
	while (!(await Bun.file(pid).exists())) await Bun.sleep(50)
	const second = start()
	expect(await first.exited).not.toBe(0)
	const said = second.stdout.getReader()
	expect(new TextDecoder().decode((await said.read()).value)).toContain(`still running (process ${first.pid})`)
	second.kill()
	await second.exited
}, 40_000)
