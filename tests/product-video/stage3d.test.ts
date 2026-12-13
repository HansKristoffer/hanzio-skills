import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchBrowser } from '../../.claude/skills/product-video/video.ts'

const SKILL_DIR = join(import.meta.dir, '../../.claude/skills/product-video')

/** Loads stage3d.js's pure math helpers directly in Bun without launching a browser. */
async function loadStage3dMath() {
	const src = await readFile(join(SKILL_DIR, 'stage3d.js'), 'utf8')
	const win: Record<string, unknown> = {}
	new Function('window', src)(win)
	return (win.Film as { _stage3dMath: Record<string, (...args: unknown[]) => unknown> })._stage3dMath
}

/** Reads the mean RGB [0..255] of the center crop of a PNG via ffmpeg. */
async function centerRgb(pngPath: string): Promise<[number, number, number]> {
	const raw = new Uint8Array(
		await $`ffmpeg -v error -i ${pngPath} -vf crop=64:64:iw/2-32:ih/2-32 -f rawvideo -pix_fmt rgb24 -`.arrayBuffer()
	)
	let r = 0
	let g = 0
	let b = 0
	const n = raw.length / 3
	for (let i = 0; i < raw.length; i += 3) {
		r += raw[i]
		g += raw[i + 1]
		b += raw[i + 2]
	}
	return [r / n, g / n, b / n]
}

describe('stage3d optical math', () => {
	test('converts hex sRGB and linear arrays cleanly', async () => {
		const m = await loadStage3dMath()
		const parse = m.parseColorLinear as (input: unknown, fallback: number[]) => number[]
		expect(parse('#ffffff', [0, 0, 0]).map((v) => Math.round(v * 100))).toEqual([100, 100, 100])
		expect(parse('#000000', [1, 1, 1])).toEqual([0, 0, 0])
		// Mid-gray sRGB #808080 (~0.502) is ~0.216 in linear light.
		const mid = parse('#808080', [0, 0, 0])
		expect(mid[0]).toBeGreaterThan(0.2)
		expect(mid[0]).toBeLessThan(0.23)
		expect(parse([0.1, 0.2, 0.3], [0, 0, 0])).toEqual([0.1, 0.2, 0.3])
	})

	test('computes thin-lens signed CoC, UV focus depth, fit distance, and near-plane clipping', async () => {
		const m = await loadStage3dMath()
		const coc = m.computeSignedCocRadiusPx as (d: number, f: number, n: number, s1: number, h: number, max: number) => number
		// Zero CoC right at focus distance; negative in front, positive behind.
		expect(Math.abs(coc(0.9, 0.085, 1.8, 0.9, 1080, 46))).toBeLessThan(1e-5)
		expect(coc(0.5, 0.085, 1.8, 0.9, 1080, 46)).toBeLessThan(-1)
		expect(coc(2.0, 0.085, 1.8, 0.9, 1080, 46)).toBeGreaterThan(1)
		expect(coc(50.0, 0.085, 1.4, 0.5, 1080, 32)).toBeCloseTo(32, 3)

		const focusUv = m.focusDistanceForUv as (eye: number[], target: number[], roll: number, uv: number[], pw: number, ph: number) => number
		// Straight-on camera at z=2.0 looking at origin -> center UV (0.5, 0.5) is exactly 2.0 m away.
		expect(focusUv([0, 0, 2.0], [0, 0, 0], 0, [0.5, 0.5], 1.6, 0.9)).toBeCloseTo(2.0, 4)

		const fit = m.fitDistance as (pw: number, ph: number, f: number, aspect: number, fill: number) => number
		// Portrait 9:16 requires a further Z than 16:9 to fit a wide 16:9 display.
		expect(fit(1.6, 0.9, 85, 9 / 16, 0.85)).toBeGreaterThan(fit(1.6, 0.9, 85, 16 / 9, 0.85))

		const lookAt = m.lookAtWithRoll as (eye: number[], target: number[], roll: number) => { view: Float32Array }
		const clip = m.clipQuadToNearPlane as (pw: number, ph: number, view: Float32Array) => Float32Array
		// Unclipped quad = 2 triangles = 6 verts = 24 floats.
		expect(clip(1.6, 0.9, lookAt([0, 0, 2.0], [0, 0, 0], 0).view).length).toBe(24)
		// Camera right behind the plane -> completely clipped (0 verts).
		expect(clip(1.6, 0.9, lookAt([0, 0, -1.0], [0, 0, -2.0], 0).view).length).toBe(0)
	})
})

describe('stage3d end-to-end rendering', () => {
	let dir: string

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'product-video-stage3d-'))
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	test.skipIf(!Bun.which('ffmpeg'))(
		'renders macro stills, screen crossfade, passes mode, preview inlining, and passes lint cleanly',
		async () => {
			const imgA = join(dir, 'red.png')
			const imgB = join(dir, 'blue.png')
			await $`ffmpeg -v error -y -f lavfi -i color=c=0xe63946:s=1280x720 -frames:v 1 ${imgA}`
			await $`ffmpeg -v error -y -f lavfi -i color=c=0x1d4ed8:s=1280x720 -frames:v 1 ${imgB}`

			const html = join(dir, 'stage.html')
			await writeFile(
				html,
				`<!doctype html><html><head><meta name="film-size" content="1280x720"><style>
body { background: #0c0d10; margin: 0 }
#stage { position: absolute; inset: 0; width: 100%; height: 100% }
.src { display: none }
</style></head><body>
<img id="a" class="src" src="red.png">
<img id="b" class="src" src="blue.png">
<canvas id="stage" data-stage3d></canvas>
<script>
Film.create({
	duration: 3.0,
	build(film) {
		const s = Film.stage3d('#stage', {
			sources: { a: '#a', b: '#b' },
			initial: 'a',
			subpixel: 'oled',
			dofTaps: 24
		})
		s.preset(film.tl, 'macroReveal', 0, 3.0)
		s.cut(film.tl, 1.5, 'b', { dur: 0.2 })
	}
})
</script></body></html>`
			)

			const out = await $`bun ${join(SKILL_DIR, 'video.ts')} stills ${html} --at 0.2,2.8`.text()
			expect(out).toContain('lint: clean')

			const rgbStart = await centerRgb(join(dir, 'stage/stills/0000.20.png'))
			const rgbEnd = await centerRgb(join(dir, 'stage/stills/0002.80.png'))
			// At 0.2s the red display dominates; at 2.8s after cut to 'b', blue dominates.
			expect(rgbStart[0]).toBeGreaterThan(rgbStart[2] + 40)
			expect(rgbEnd[2]).toBeGreaterThan(rgbEnd[0] + 40)

			// preview inlines local images as data URLs so standalone file:// viewing works.
			await $`bun ${join(SKILL_DIR, 'video.ts')} preview ${html}`.quiet()
			const previewHtml = await readFile(join(dir, 'stage.preview.html'), 'utf8')
			expect(previewHtml).toContain('data:image/png;base64,')
			expect(previewHtml).toContain('stage3d.js')
		},
		60_000
	)

	test.skipIf(!Bun.which('ffmpeg'))(
		'updates WebGL texture frame-exact from a hidden <video data-start> clip',
		async () => {
			const clip = join(dir, 'clip.mp4')
			// 2 s video: first 1 s bright green, second 1 s bright blue.
			await $`ffmpeg -v error -y -f lavfi -i color=c=0x16a34a:s=640x360:d=1:r=30 -f lavfi -i color=c=0x2563eb:s=640x360:d=1:r=30 -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0[v]" -map "[v]" -c:v libx264 -pix_fmt yuv420p -g 1 ${clip}`

			const html = join(dir, 'vidstage.html')
			await writeFile(
				html,
				`<!doctype html><html><head><meta name="film-size" content="960x540"><style>
body { background: #0c0d10; margin: 0 }
#stage { position: absolute; inset: 0; width: 100%; height: 100% }
#clip { display: none }
</style></head><body>
<video id="clip" src="clip.mp4" data-start="0" muted></video>
<canvas id="stage" data-stage3d></canvas>
<script>
Film.create({
	duration: 2.0,
	build(film) {
		const s = Film.stage3d('#stage', {
			source: '#clip',
			subpixel: 'none',
			dofTaps: 16
		})
		s.preset(film.tl, 'flat', 0, 2.0)
	}
})
</script></body></html>`
			)

			const out = await $`bun ${join(SKILL_DIR, 'video.ts')} stills ${html} --at 0.3,1.5`.text()
			expect(out).toContain('lint: clean')
			const rgbGreen = await centerRgb(join(dir, 'vidstage/stills/0000.30.png'))
			const rgbBlue = await centerRgb(join(dir, 'vidstage/stills/0001.50.png'))
			expect(rgbGreen[1]).toBeGreaterThan(rgbGreen[2] + 35)
			expect(rgbBlue[2]).toBeGreaterThan(rgbBlue[1] + 35)
		},
		60_000
	)

	test('reports missing stage3d source in lint and keeps static-frame reuse eligible when grain is 0', async () => {
		const broken = join(dir, 'broken.html')
		await writeFile(
			broken,
			`<!doctype html><html><head><meta name="film-size" content="640x360"><style>
#stage { position: absolute; inset: 0; width: 100%; height: 100% }
</style></head><body data-hold><canvas id="stage" data-stage3d></canvas><script>
Film.create({ duration: 1, build() { Film.stage3d('#stage', { source: '#missing' }) } })
</script></body></html>`
		)
		const out = await $`bun ${join(SKILL_DIR, 'video.ts')} lint ${broken}`.text()
		expect(out).toContain('broken stage3d')

		// Verify managed stage3d canvases stay eligible for static-frame reuse during holds.
		const browser = await launchBrowser(['--allow-file-access-from-files'])
		try {
			const page = await browser.newPage()
			await page.goto(`file://${join(dir, '.broken.build.html')}`)
			await page.waitForFunction(() => (window as unknown as { film?: { ready: boolean } }).film?.ready)
			const spans = await page.evaluate(() => (window as unknown as { Film: { activeSpans(): { eligible: boolean; spans: [number, number][] } } }).Film.activeSpans())
			expect(spans.eligible).toBe(true)
			expect(spans.spans).toEqual([])
		} finally {
			await browser.close()
		}
	}, 60_000)
})
