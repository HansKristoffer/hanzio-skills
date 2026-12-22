import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { beginFrameStart, buildStaticFrameSet, captionCues, chooseCapture, chunkEncodeArgs, contactSheets, defaultWorkers, elevenLabsKey, estimateWords, frameWatchdog, judderStretches, misheard, parseVtt, planReviewTimes, probeBeginFrame, resolveSafeZone, respell, stillStretches, stillTimes, toVtt, waitForFilm, withoutCuts, wordsFromAlignment } from '../../.claude/skills/product-video/video.ts'

describe('stillTimes', () => {
	test('defaults to every 0.5 s clamped to duration', () => {
		expect(stillTimes({}, 1.5)).toEqual([0, 0.5, 1, 1.5])
	})

	test('steps 13 frames around a transition', () => {
		const times = stillTimes({ around: '2.0' }, 5)
		expect(times.length).toBe(13)
		expect(times[0]).toBe(1.7)
		expect(times[6]).toBe(2)
		expect(times[12]).toBe(2.3)
	})

	test('deduplicates and clamps --at values', () => {
		expect(stillTimes({ at: '-1,0,2.5,2.5,99' }, 10)).toEqual([0, 2.5, 10])
	})
})

describe('planReviewTimes', () => {
	test('samples settled beat frames and seams around section boundaries', () => {
		const plan = planReviewTimes(18, [
			{ id: 'hook', from: 0, to: 3 },
			{ id: 'ui', from: 3, to: 10 },
			{ id: 'cta', from: 10, to: null }
		])
		expect(plan.beats[0]).toBe(0)
		expect(plan.beats.at(-1)).toBe(17.9)
		expect(plan.beats.some((t) => t > 0.5 && t < 3)).toBe(true)
		expect(plan.beats.some((t) => t > 3.5 && t < 10)).toBe(true)
		expect(plan.seams).toContain(2.92)
		expect(plan.seams).toContain(3)
		expect(plan.seams).toContain(3.18)
		expect(plan.seams).toContain(9.92)
		expect(plan.seams).toContain(10)
		expect(plan.seams).toContain(10.18)
		expect(plan.phone).toEqual(plan.beats)
	})

	test('falls back to even sampling when a video has no declared sections', () => {
		const plan = planReviewTimes(20, [])
		expect(plan.beats.length).toBeGreaterThanOrEqual(4)
		expect(plan.beats[0]).toBe(0)
		expect(plan.beats.at(-1)).toBe(19.9)
		expect(plan.seams).toEqual([])
	})
})

describe('buildStaticFrameSet', () => {
	test('marks only frames strictly outside active spans and cuts, keeping a landing cushion', () => {
		// 10 fps over 2 s = 20 frames (0.0s .. 1.9s).
		// Active span [0.2, 0.5] and cut at 1.2.
		const dup = buildStaticFrameSet({ eligible: true, spans: [[0.2, 0.5]], cuts: [0, 1.2] }, 10, 20)
		// Frame 0 is never a duplicate; frame 1 (0.1s) borders cut at 0, so captured;
		// frame 2..6 cover span [0.2, 0.5] plus 1-frame landing cushion at 0.6s.
		expect(dup[0]).toBe(0)
		expect(dup[2]).toBe(0)
		expect(dup[5]).toBe(0)
		expect(dup[6]).toBe(0)
		// Frame 7..11 (0.7s..1.1s) are completely static holds.
		expect(dup[7]).toBe(1)
		expect(dup[10]).toBe(1)
		expect(dup[11]).toBe(1)
		// Cut at 1.2s forces frame 12 (1.2s) and 13 (1.3s) fresh; 14+ are static again.
		expect(dup[12]).toBe(0)
		expect(dup[13]).toBe(0)
		expect(dup[14]).toBe(1)
		expect(dup[19]).toBe(1)
	})

	test('marks nothing duplicate when the composition is ineligible', () => {
		const dup = buildStaticFrameSet({ eligible: false, spans: [], cuts: [] }, 30, 60)
		expect(dup.every((v) => v === 0)).toBe(true)
	})
})

describe('contactSheets', () => {
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'video-sheet-'))
	})
	afterEach(() => rm(dir, { recursive: true, force: true }))

	/** Two white 1920x1080 frames with a black badge in the top-left corner, where a label once sat. */
	async function badgeFrames() {
		const frames = [0.5, 1].map((t) => ({ t, file: join(dir, `${t}.png`) }))
		for (const { file } of frames) await $`ffmpeg -v error -y -f lavfi -i color=white:s=1920x1080 -frames:v 1 -vf drawbox=x=0:y=0:w=240:h=80:color=black:t=fill ${file}`
		return frames
	}
	/** The sheet's size and the colour of one pixel, as `[r, g, b]`. */
	async function inspect(sheet: string, x: number, y: number) {
		const [width, height] = (await $`ffprobe -v error -show_entries stream=width,height -of csv=p=0 ${sheet}`.text()).trim().split(',').map(Number)
		const pixel = [...new Uint8Array(await $`ffmpeg -v error -i ${sheet} -vf crop=1:1:${x}:${y} -f rawvideo -pix_fmt rgb24 -`.arrayBuffer())]
		return { width, height, pixel }
	}

	for (const [name, safe] of [['ffmpeg', undefined], ['browser', 'title']] as const) {
		test.skipIf(!Bun.which('ffmpeg'))(`labels each tile above its frame, leaving the corner visible (${name})`, async () => {
			const [sheet] = await contactSheets(await badgeFrames(), join(dir, 'sheet'), { width: 1920, height: 1080 }, { tileWidth: 360, safe })
			// A 360 px tile is 203 px of frame under a 26 px strip.
			const { width, height, pixel } = await inspect(sheet, 4, 26 + 4)
			expect([width, height]).toEqual([720, 26 + 203])
			expect(Math.max(...pixel)).toBeLessThan(90)
		}, 30_000)
	}
})

describe('lint', () => {
	test('judges word-by-word captions as lines, not as words flashing by', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'video-lint-'))
		const part = join(dir, 'captions.html')
		// Unspoken words sit at 0.45 opacity, under lint's readable bar, so the last word of a line
		// is readable only from when it is spoken until the line leaves.
		await writeFile(
			part,
			`<!doctype html><html><head><style>
body { background: #fff; color: #111; font: 600 44px/1.3 sans-serif }
h1 { position: absolute; left: 120px; top: 120px; margin: 0; font-size: 72px }
#captions { position: absolute; left: 120px; right: 120px; bottom: 80px }
.caption-word { opacity: calc(0.45 + 0.55 * var(--spoken)) }
</style></head><body data-hold><h1>Every order, one list</h1><div id="captions"></div><script>
Film.create({ duration: 3, build(film) {
	const text = 'Every order now lands in one list'
	const words = text.split(' ').map((word, i) => ({ text: word, start: 0.2 + i * 0.32 }))
	Film.captions(film.tl, [{ start: 0.2, end: 2.4, text, words }], '#captions', { words: true })
}})
</script></body></html>`
		)
		try {
			const output = await $`bun ${join(import.meta.dir, '../../.claude/skills/product-video/video.ts')} lint ${part}`.text()
			expect(output).toContain('lint: clean')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	}, 60_000)
})

describe('chunkEncodeArgs', () => {
	test('uses ultrafast and skips Lanczos scaling for 1x drafts', () => {
		const args = chunkEncodeArgs({ draft: true, hw: false, threads: 2, gpu: null, width: 1920, height: 1080, resize: false })
		expect(args.vf).not.toContain('lanczos')
		expect(args.codec).toContain('ultrafast')
		expect(args.codec).toContain('-threads')
		expect(args.codec).toContain('2')
	})

	test('uses fast CRF 14 and Lanczos downscaling for full 2x renders', () => {
		const args = chunkEncodeArgs({ draft: false, hw: false, threads: 3, gpu: null, width: 1920, height: 1080, resize: true })
		expect(args.vf).toContain('scale=1920:1080:flags=lanczos')
		expect(args.codec).toContain('fast')
		expect(args.codec).toContain('14')
	})

	test('places vaapi device before input when using VAAPI', () => {
		const args = chunkEncodeArgs({ draft: true, hw: true, threads: 2, gpu: 'h264_vaapi', width: 1920, height: 1080, resize: false })
		expect(args.pre).toEqual(['-vaapi_device', '/dev/dri/renderD128'])
		expect(args.vf).toContain('hwupload')
		expect(args.codec).toContain('h264_vaapi')
	})
})

describe('helpers', () => {
	test('resolves platform safe-zone aliases', () => {
		expect(resolveSafeZone('ig')).toBe('reels')
		expect(resolveSafeZone('Instagram')).toBe('reels')
		expect(resolveSafeZone('yt-shorts')).toBe('shorts')
		expect(resolveSafeZone('tiktok')).toBe('tiktok')
	})

	test('finds judder runs', () => {
		expect(judderStretches([10, 13, 16])).toEqual([{ frames: [10, 16], count: 3, gaps: [3, 3] }])
		expect(judderStretches([10, 13])).toEqual([])
	})

	describe('stillStretches', () => {
		/** 160x90 white frames at 10 fps; `paint(frame, set)` darkens pixels in a frame by `set(x, y, level)`. */
		const frames = (count: number, paint: (frame: number, set: (x: number, y: number, level: number) => void) => void = () => {}) => {
			const pixels = new Uint8Array(160 * 90 * count).fill(255)
			for (let frame = 0; frame < count; frame++) paint(frame, (x, y, level) => (pixels[frame * 160 * 90 + y * 160 + x] = level))
			return pixels
		}
		const box = (set: (x: number, y: number, level: number) => void, x0: number, y0: number, w: number, h: number, level: number) => {
			for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) set(x, y, level)
		}

		test('a still film is one hold', () => {
			expect(stillStretches(frames(40), 160, 90, 10)).toEqual([[0, 3.9]])
		})

		test('a full-width row highlight stepping down a list ends each hold', () => {
			// A 5 px row (60 px at 1920) tinted 13 levels: about 0.7 levels over the whole frame.
			const pixels = frames(40, (frame, set) => box(set, 0, 16 + 5 * Math.floor(frame / 10), 160, 5, 242))
			expect(stillStretches(pixels, 160, 90, 10)).toEqual([[0, 0.9], [1, 1.9], [2, 2.9], [3, 3.9]])
		})

		test('a small chip appearing ends the hold', () => {
			const pixels = frames(40, (frame, set) => frame >= 20 && box(set, 50, 40, 10, 3, 225))
			expect(stillStretches(pixels, 160, 90, 10)).toEqual([[0, 1.9], [2, 3.9]])
		})

		test('a soft fade adds up across frames instead of passing as still', () => {
			// The tint grows 2 levels a frame, under the threshold every step, for 8 frames.
			const pixels = frames(40, (frame, set) => box(set, 0, 40, 160, 8, 255 - 2 * Math.min(8, Math.max(0, frame - 15))))
			const holds = stillStretches(pixels, 160, 90, 10)
			expect(holds[0]).toEqual([0, 1.6])
			expect(holds.at(-1)).toEqual([2.3, 3.9])
		})

		test('a blinking caret alone leaves the hold dead', () => {
			// A 2x24 px caret at 1920 wide, scaled down to 160: one sixth of a pixel column, 2 px tall.
			const pixels = frames(40, (frame, set) => frame % 10 < 5 && box(set, 80, 40, 1, 2, 212))
			expect(stillStretches(pixels, 160, 90, 10)).toEqual([[0, 3.9]])
		})
	})

	test('subtracts cuts cleanly from scene intervals', () => {
		expect(withoutCuts(0, 10, [{ start: 2, end: 4 }, { start: 7, end: 8 }])).toEqual([
			[0, 2],
			[4, 7],
			[8, 10]
		])
	})
})

describe('BeginFrame capture', () => {
	/** A JPEG header that says it is `width` pixels wide, enough for the probe's width check. */
	const jpeg = (width: number) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, width >> 8, width & 0xff, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64')

	/**
	 * Chrome under BeginFrame control, as the renderer sees it: a frame sent without a time is
	 * stamped with the monotonic clock, and a frame not later than the last one drawn gets the
	 * old picture back.
	 */
	function fakeChrome() {
		let last = -Infinity
		let drawn = 0
		const pictures: string[] = []
		const cdp = {
			async send(_method: string, params: Record<string, unknown> = {}) {
				const at = typeof params.frameTimeTicks === 'number' ? params.frameTimeTicks : Number(process.hrtime.bigint() / 1_000_000n)
				if (at > last) {
					last = at
					drawn++
				}
				pictures.push(`picture ${drawn}`)
				return { screenshotData: jpeg(200) }
			}
		}
		return { cdp, pictures }
	}

	test('starts above Chrome\'s monotonic clock', () => {
		expect(beginFrameStart()).toBeGreaterThan(Number(process.hrtime.bigint() / 1_000_000n))
		expect(beginFrameStart()).toBeGreaterThan(uptime() * 1000)
		expect(beginFrameStart(12.3456)).toBe(12_346 + 60_000)
	})

	test('the first rendered frame is a new picture, not the probe\'s', async () => {
		const chrome = fakeChrome()
		const start = beginFrameStart()
		expect(await probeBeginFrame(chrome.cdp, { width: 100, height: 50 }, 2, 90, start)).toBe(true)
		// The render loop moves its time on by one frame before each beginFrame.
		await chrome.cdp.send('HeadlessExperimental.beginFrame', { frameTimeTicks: start + 1000 / 60 })
		expect(chrome.pictures).toEqual(['picture 1', 'picture 2'])
	})

	test('the probe sends its frame time', async () => {
		const sent: Record<string, unknown>[] = []
		const cdp = { send: async (_method: string, params: Record<string, unknown> = {}) => (sent.push(params), { screenshotData: jpeg(100) }) }
		expect(await probeBeginFrame(cdp, { width: 50, height: 50 }, 2, 90, 123_456)).toBe(true)
		expect(sent[0].frameTimeTicks).toBe(123_456)
	})
})

describe('chooseCapture', () => {
	/** A render browser, started with BeginFrame flags or without, that records being closed. */
	const browser = (beginFrame: boolean, log: string[]) => ({ beginFrame, browser: { close: async () => void log.push(`closed ${beginFrame ? 'beginFrame' : 'plain'}`) } })

	test('keeps a BeginFrame browser whose probe gets a picture', async () => {
		const log: string[] = []
		const first = browser(true, log)
		const chosen = await chooseCapture(first, async () => true, async () => browser(false, log))
		expect(chosen).toEqual({ first, useBeginFrame: true })
		expect(log).toEqual([])
	})

	test('opens the first browser again without BeginFrame flags when the probe fails', async () => {
		// Page.captureScreenshot never returns on a page started with --enable-begin-frame-control.
		const log: string[] = []
		const chosen = await chooseCapture(browser(true, log), async () => false, async () => (log.push('opened plain'), browser(false, log)))
		expect(chosen.useBeginFrame).toBe(false)
		expect(chosen.first.beginFrame).toBe(false)
		expect(log).toEqual(['closed beginFrame', 'opened plain'])
	})

	test('neither probes nor reopens a browser started without BeginFrame flags', async () => {
		const log: string[] = []
		const first = browser(false, log)
		const chosen = await chooseCapture(first, async () => (log.push('probed'), true), async () => (log.push('opened'), browser(false, log)))
		expect(chosen).toEqual({ first, useBeginFrame: false })
		expect(log).toEqual([])
	})
})

describe('frameWatchdog', () => {
	test('fails naming the frame, chunk and capture mode of a browser that stops finishing frames', async () => {
		const watchdog = frameWatchdog(2, 100, 10)
		watchdog.doing(1, 'frame 60 of chunk 4, capturing with Page.captureScreenshot')
		const ticking = setInterval(() => watchdog.progress(0), 20)
		const started = Date.now()
		try {
			await expect(watchdog.stalled).rejects.toThrow('no frame finished in 0.1s: browser 2 is stuck on frame 60 of chunk 4, capturing with Page.captureScreenshot')
		} finally {
			clearInterval(ticking)
			watchdog.stop()
		}
		expect(Date.now() - started).toBeLessThan(1000)
	})

	test('points a stuck BeginFrame capture at --no-beginframe', async () => {
		const watchdog = frameWatchdog(1, 50, 10)
		watchdog.doing(0, 'frame 3 of chunk 0, capturing with BeginFrame')
		await expect(watchdog.stalled).rejects.toThrow('--no-beginframe')
		watchdog.stop()
	})

	test('stays quiet while every browser makes progress or has finished', async () => {
		const watchdog = frameWatchdog(2, 60, 10)
		watchdog.finish(1)
		const ticking = setInterval(() => watchdog.progress(0), 15)
		let failed = false
		watchdog.stalled.catch(() => (failed = true))
		await Bun.sleep(250)
		clearInterval(ticking)
		watchdog.stop()
		expect(failed).toBe(false)
	})
})

describe('waitForFilm', () => {
	/**
	 * A page under BeginFrame control: `requestAnimationFrame` never fires, so only polling on a
	 * timer sees the composition become ready, after `readyAfter` ms.
	 */
	function beginFramePage(readyAfter: number) {
		const opened = Date.now()
		return {
			async waitForFunction(fn: () => unknown, _arg: undefined, { timeout, polling }: { timeout: number; polling: number | 'raf' }) {
				const ready = () => Date.now() - opened >= readyAfter
				if (ready()) return true
				if (polling === 'raf' || polling === undefined) {
					await Bun.sleep(timeout)
					throw new Error(`waiting for ${fn} timed out`)
				}
				const deadline = opened + timeout
				while (Date.now() < deadline) {
					await Bun.sleep(polling)
					if (ready()) return true
				}
				throw new Error('timed out')
			}
		}
	}

	test('sees a composition that becomes ready after the first check', async () => {
		expect(await waitForFilm(beginFramePage(250), 2000)).toBe(true)
	})
})

describe('elevenLabsKey', () => {
	// Every test passes its own agentgate (or none), so the machine's real agentgate and key are never read.
	const saved = process.env.ELEVENLABS_API_KEY
	let dir = ''
	let envFile = ''

	/** A fake agentgate: prints `value` for `env get`, or exits 1 the way a missing variable does. */
	async function fakeAgentgate(value?: string) {
		const bin = join(dir, 'agentgate')
		const body = value === undefined ? 'echo "No shell variable $3"; exit 1' : `echo "${value}"`
		await writeFile(bin, `#!/bin/sh\n${body}\n`)
		await chmod(bin, 0o755)
		return bin
	}

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'video-key-'))
		envFile = join(dir, '.env')
		delete process.env.ELEVENLABS_API_KEY
	})

	afterEach(async () => {
		if (saved === undefined) delete process.env.ELEVENLABS_API_KEY
		else process.env.ELEVENLABS_API_KEY = saved
		await rm(dir, { recursive: true, force: true })
	})

	test('the environment variable wins', async () => {
		process.env.ELEVENLABS_API_KEY = 'from-env'
		expect(await elevenLabsKey(envFile, await fakeAgentgate('from-agentgate'))).toBe('from-env')
	})

	test('asks agentgate before the skill .env', async () => {
		await writeFile(envFile, 'ELEVENLABS_API_KEY=from-file\n')
		expect(await elevenLabsKey(envFile, await fakeAgentgate('from-agentgate'))).toBe('from-agentgate')
	})

	test('falls back to the skill .env when agentgate has no key', async () => {
		await writeFile(envFile, 'ELEVENLABS_API_KEY="from-file"\n')
		expect(await elevenLabsKey(envFile, await fakeAgentgate())).toBe('from-file')
	})

	test('reads the skill .env without agentgate installed', async () => {
		await writeFile(envFile, 'ELEVENLABS_API_KEY=from-file\n')
		expect(await elevenLabsKey(envFile, null)).toBe('from-file')
	})

	test('returns undefined when nothing has a key', async () => {
		expect(await elevenLabsKey(envFile, await fakeAgentgate())).toBeUndefined()
	})
})

describe('captions', () => {
	/** ElevenLabs' character alignment for `text`, one character every 0.05 s. */
	const alignment = (text: string) => ({
		characters: [...text],
		character_start_times_seconds: [...text].map((_, i) => i * 0.05),
		character_end_times_seconds: [...text].map((_, i) => (i + 1) * 0.05)
	})

	test('reads words and their times from the character alignment', () => {
		expect(wordsFromAlignment(alignment('Hi there.'))).toEqual([
			{ text: 'Hi', start: 0, end: 0.1 },
			{ text: 'there.', start: 0.15, end: 0.45 }
		])
	})

	test('spreads estimated word times over the spoken length', () => {
		const words = estimateWords('a bbb', 3)
		expect(words.map((word) => word.text)).toEqual(['a', 'bbb'])
		expect(words[0]).toEqual({ text: 'a', start: 0, end: 1 })
		expect(words[1].end).toBe(3)
	})

	test('breaks lines after sentences, splits long clauses where a phrase ends, never across scenes', () => {
		const one = wordsFromAlignment(alignment('Open the inbox. Pick any one of the eleven open threads today'))
		const two = wordsFromAlignment(alignment('Done.'))
		const cues = captionCues(
			[
				{ id: 'a', audio: '', dur: 4, words: one },
				{ id: 'b', audio: '', dur: 2, words: two }
			],
			undefined,
			{ maxWords: 7 }
		)
		expect(cues.map((cue) => cue.text)).toEqual(['Open the inbox.', 'Pick any one of the eleven', 'open threads today', 'Done.'])
		// The second scene's words sit after the first scene's 4 s on the film clock.
		expect(cues[3].start).toBe(4)
		// A line stays until the next starts, or half a second past its last word.
		expect(cues[0].end).toBe(cues[1].start)
		expect(cues[3].end).toBe(4.25 + 0.5)
	})

	test('lays words over recorded scene lengths and drops words past a scene end', () => {
		const words = wordsFromAlignment(alignment('One two three four'))
		const cues = captionCues([{ id: 'a', audio: '', dur: 3, words }], [0.5])
		expect(cues.map((cue) => cue.text)).toEqual(['One two three'])
		expect(cues[0].words.at(-1)?.end).toBe(0.5)
	})

	test('writes WebVTT that reads back', () => {
		const cues = [
			{ start: 1.2, end: 3.456, text: 'First line' },
			{ start: 3661.5, end: 3662, text: 'An hour in' }
		]
		const vtt = toVtt(cues)
		expect(vtt).toStartWith('WEBVTT\n\n1\n00:00:01.200 --> 00:00:03.456\nFirst line\n')
		expect(vtt).toContain('01:01:01.500 --> 01:01:02.000')
		expect(parseVtt(vtt)).toEqual(cues)
	})
})

test('a busy machine gets fewer browsers, never none', () => {
	expect(defaultWorkers(0)).toBeGreaterThanOrEqual(defaultWorkers(1000))
	expect(defaultWorkers(1000)).toBeGreaterThanOrEqual(1)
	expect(defaultWorkers(0)).toBeLessThanOrEqual(24)
})

describe('narration', () => {
	test('names what the voice got wrong, and lets spelling pass', () => {
		expect(misheard('Rota moves the shift.', 'Rotor moves the shift')).toEqual([{ script: 'Rota', heard: 'Rotor' }])
		expect(misheard('Open the inbox, then reply.', 'open the in box then reply')).toEqual([])
		expect(misheard('Say it all', 'Say it')).toEqual([{ script: 'all', heard: '' }])
	})

	test('captions keep the script while the voice reads another spelling', () => {
		const spoken = [
			{ text: 'Row', start: 0, end: 0.2 },
			{ text: 'tah', start: 0.2, end: 0.5 },
			{ text: 'moves', start: 0.6, end: 0.9 },
			{ text: 'it.', start: 1, end: 1.2 }
		]
		expect(respell(spoken, 'Rota moves it.')).toEqual([
			{ text: 'Rota', start: 0, end: 0.5 },
			{ text: 'moves', start: 0.6, end: 0.9 },
			{ text: 'it.', start: 1, end: 1.2 }
		])
	})

	test.skipIf(!Bun.which('ffmpeg'))('voices only the scenes that changed', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'video-narrate-'))
		const video = join(import.meta.dir, '../../.claude/skills/product-video/video.ts')
		// A voice that counts how often it is asked, in place of the computer's own.
		const voice = process.platform === 'darwin' ? 'say' : 'espeak-ng'
		await writeFile(join(dir, voice), `#!/bin/sh\necho x >> "${join(dir, 'asked')}"\nwhile [ $# -gt 1 ]; do case "$1" in -w|-o) out="$2";; esac; shift; done\nffmpeg -v error -y -f lavfi -t 1 -i anullsrc=r=22050:cl=mono -f \${FORMAT:-wav} "$out"\n`)
		await chmod(join(dir, voice), 0o755)
		const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FORMAT: process.platform === 'darwin' ? 'aiff' : 'wav' }
		const run = async (scenes: object[]) => {
			await writeFile(join(dir, 'film.json'), JSON.stringify(scenes))
			await $`bun ${video} narrate film.json --say`.cwd(dir).env(env).quiet()
			return { asked: (await Bun.file(join(dir, 'asked')).text()).trim().split('\n').length, timing: await Bun.file(join(dir, 'film/timing.json')).json() }
		}
		try {
			const first = await run([{ id: 'a', text: 'One line.' }, { id: 'b', text: 'Another line.' }])
			expect(first.asked).toBe(2)
			const second = await run([{ id: 'a', text: 'One line.' }, { id: 'pause', dur: 2 }, { id: 'b', text: 'Another line, changed.', after: 1 }])
			expect(second.asked).toBe(3)
			expect(second.timing.map(({ id, dur }: { id: string; dur: number }) => [id, dur])).toEqual([['a', 1.45], ['pause', 2], ['b', 2]])
			expect(run([{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }])).rejects.toThrow()
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	}, 30_000)
})
