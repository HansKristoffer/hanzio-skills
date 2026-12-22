import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Footage, probeClip } from '../../.claude/skills/product-video/footage.ts'
import { openPrepared, planBlur, prepareComposition, seekFast } from '../../.claude/skills/product-video/video.ts'

const UNIT = 40
const BITS = 8

/** A clip whose every frame shows its own number as black and white squares. */
async function numbered(file: string, { fps = 30, seconds = 3, keyEvery = 300 } = {}) {
	const squares = Array.from({ length: BITS }, (_, bit) => `drawbox=x=${UNIT * (bit + 1)}:y=40:w=${UNIT}:h=${UNIT}:color=white:t=fill:enable='eq(mod(floor(n/${2 ** bit}),2),1)'`)
	const filter = [`drawbox=x=0:y=30:w=640:h=60:color=black:t=fill`, ...squares].join(',')
	await $`ffmpeg -v error -y -f lavfi -i ${`testsrc2=s=640x360:r=${fps}:d=${seconds}`} -vf ${filter} -c:v libx264 -preset ultrafast -crf 16 -g ${keyEvery} -pix_fmt yuv420p ${file}`
}

/** The number in a 640 px wide picture of the clip that starts at `left`, `top`. */
async function readNumber(png: Uint8Array, left: number, top: number) {
	const raw = new Uint8Array(await new Response(Bun.spawn(['ffmpeg', '-v', 'error', '-f', 'png_pipe', '-i', '-', '-vf', `crop=${UNIT * (BITS + 2)}:1:${left}:${top + 60},format=gray`, '-f', 'rawvideo', '-'], { stdin: png, stdout: 'pipe' }).stdout).arrayBuffer())
	let number = 0
	for (let bit = 0; bit < BITS; bit++) if (raw[Math.round(UNIT * (bit + 1.5))] > 127) number |= 1 << bit
	return number
}

describe.skipIf(!Bun.which('ffmpeg'))('clips in a film', () => {
	let dir: string
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'pv-footage-'))
		await mkdir(join(dir, 'assets'))
		// One keyframe for the whole clip, as recorders write them: the hardest to seek.
		await numbered(join(dir, 'assets/clip.mp4'))
	})
	afterAll(() => rm(dir, { recursive: true, force: true }))

	test('shows exactly the clip frame that belongs to each film time, also right after a cut and going back', async () => {
		await writeFile(
			join(dir, 'film.html'),
			`<!doctype html><html><head><meta name="film-size" content="1280x360"><style>video { position: absolute; top: 0; width: 640px } #a { left: 0 } #b { left: 640px }</style></head><body>
<video id="a" src="assets/clip.mp4" data-start="1" data-from="0.5" data-rate="2" data-until="2.5" muted></video>
<video id="b" src="assets/clip.mp4" data-start="0" muted></video>
<script>Film.create({ duration: 3, build(film) { Film.show(film.tl, '#a', 1); Film.show(film.tl, '#b', 0, 1) } })</script></body></html>`
		)
		const prep = await prepareComposition(join(dir, 'film.html'))
		const { page, browser } = await openPrepared(prep, 1)
		try {
			const at = async (t: number, left: number) => {
				await seekFast(page, t, prep.footage)
				return readNumber(await page.screenshot(), left, 0)
			}
			expect(await at(0, 640)).toBe(0)
			expect(await at(0.4, 640)).toBe(12)
			// First frame after the switch: clip time 0.5, which nothing had asked for before.
			expect(await at(1, 0)).toBe(15)
			expect(await at(1.5, 0)).toBe(45)
			// It holds its `data-until` frame, and an earlier time is right again afterwards.
			expect(await at(2.9, 0)).toBe(75)
			expect(await at(0.4, 640)).toBe(12)
		} finally {
			await browser.close()
		}
	}, 30_000)

	test('reads a varying frame rate onto an even grid, and a changed clip into a folder of its own', async () => {
		const file = join(dir, 'assets/vary.mov')
		await $`ffmpeg -v error -y -i ${join(dir, 'assets/clip.mp4')} -vf ${"select='not(eq(mod(n,7),3))'"} -fps_mode vfr -c:v libx264 -preset ultrafast ${file}`
		const vary = await probeClip(file)
		expect(vary.constant).toBe(false)
		expect(vary.fps).toBe(60)
		const before = await probeClip(join(dir, 'assets/clip.mp4'))
		expect([before.fps, before.frames, before.width, before.height]).toEqual([30, 90, 640, 360])
		await numbered(join(dir, 'assets/clip.mp4'), { seconds: 2 })
		const after = await probeClip(join(dir, 'assets/clip.mp4'))
		expect(after.frames).toBe(60)
		expect(after.folder).not.toBe(before.folder)
		// A draft is drawn from smaller frames, kept apart from the full ones.
		expect((await probeClip(join(dir, 'assets/clip.mp4'), 320)).folder).not.toBe(after.folder)
	}, 30_000)

	test('keeps no frames of an earlier version of a clip, and none past the limit', async () => {
		const file = join(dir, 'assets/once.mp4')
		await numbered(file, { seconds: 1 })
		const first = await new Footage(5).add('once', file)
		await numbered(file, { seconds: 2 })
		const footage = new Footage(5)
		const [second, small] = [await footage.add('once', file), await new Footage(5).add('once', file, 320)]
		expect(existsSync(first.folder)).toBe(false)
		// The draft's smaller frames of the same version stay beside the full ones.
		expect([existsSync(second.folder), existsSync(small.folder)]).toEqual([true, true])
		await footage.trim(10)
		expect([existsSync(second.folder), existsSync(small.folder)]).toEqual([false, true])
	}, 30_000)

	test('names a clip that is missing', async () => {
		await writeFile(join(dir, 'gone.html'), '<!doctype html><html><head></head><body><video src="assets/gone.mp4" data-start="0"></video><script>Film.create({ duration: 1, build() {} })</script></body></html>')
		expect(prepareComposition(join(dir, 'gone.html'))).rejects.toThrow('assets/gone.mp4')
	})

	test('leaves no half-written frames behind', async () => {
		const folders = (await readdir(join(dir, 'assets/.seek'))).filter((name) => !name.startsWith('.'))
		for (const folder of folders) expect((await readdir(join(dir, 'assets/.seek', folder))).filter((name) => name.startsWith('.part'))).toEqual([])
	})
})

describe('planBlur', () => {
	test('exposes only frames that travel far, more often the farther they go', () => {
		const plan = planBlur([[10, 4], [11, 30], [12, 200], [13, 4000]], 180, 1080)
		expect([...plan.keys()]).toEqual([11, 12, 13])
		expect(plan.get(11)).toBe(3)
		expect(plan.get(12)).toBeGreaterThan(plan.get(11)!)
		expect(plan.get(13)).toBe(16)
	})

	test('measures travel against the size of the frame, and a closed shutter blurs nothing', () => {
		expect(planBlur([[1, 20]], 180, 1080).size).toBe(1)
		expect(planBlur([[1, 20]], 180, 2160).size).toBe(0)
		expect(planBlur([[1, 500]], 0, 1080).size).toBe(0)
	})
})
