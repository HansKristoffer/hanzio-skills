// How a rendered film moves, read from its pixels: how much changes from frame to frame, where it
// stands still, single frames that do not belong, and one picture of it all against the scenes,
// the voice and the sounds. An agent cannot play a film; this is how it sees its pacing.
import { readdir, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'

/** What `render` writes beside a film (`timeline.json`), so `check` can name what it sees. */
export type FilmTimeline = {
	duration: number
	sections: { id: string; from: number; to: number | null; how?: string }[]
	cues: { t: number; sound: string }[]
	words: { text: string; start: number }[]
}
export type Motion = {
	/** Mean change of a pixel (0-255) from each frame to the next, one number per frame. */
	energy: number[]
	/** Frame numbers whose picture differs from both neighbours while those two agree. */
	flashes: number[]
	/** The same change as `energy`, from the second frame on, measured on a larger picture: fine enough to tell a stall. */
	steps: number[]
	/** Every `every`th frame, back to back, for finding holds. */
	samples: Uint8Array
	width: number
	height: number
	/** Small pictures of the film at even steps, for the strip. */
	thumbs: string[]
}

const CELL = 8

/**
 * Reads a film frame by frame as small grayscale pictures. `every` keeps that many frames apart
 * for `samples`. Decoding is most of the work, so everything `check` reads from the pictures comes
 * out of one pass: each frame at two sizes, one above the other, and into `strip.dir` a thumbnail
 * every twelfth of a row.
 */
export async function readMotion(video: string, size: { width: number; height: number }, every: number, strip?: { duration: number; dir: string }): Promise<Motion> {
	const width = 160
	const height = Math.round((width * size.height) / size.width / 2) * 2
	const length = width * height
	const wide = 480
	const tall = Math.round((wide * size.height) / size.width)
	const large = wide * tall
	const graph = [
		`[0:v]split=${strip ? 3 : 2}[a][b]${strip ? '[c]' : ''}`,
		`[a]scale=${wide}:${tall},format=gray[large]`,
		`[b]scale=${width}:${height}:flags=area,format=gray,pad=${wide}:${height}:0:0[small]`,
		'[large][small]vstack[both]',
		...(strip ? [`[c]fps=1/${rowSeconds(strip.duration) / 12}:start_time=0:round=up,scale=320:-2:in_color_matrix=bt709:out_color_matrix=smpte170m:out_range=full,format=yuvj420p[thumbs]`] : [])
	]
	const decoder = Bun.spawn(
		['ffmpeg', '-v', 'error', '-y', '-threads', String(Math.min(32, availableParallelism())), '-i', video, '-filter_complex', graph.join(';'), '-map', '[both]', '-f', 'rawvideo', '-', ...(strip ? ['-map', '[thumbs]', '-q:v', '3', join(strip.dir, '%04d.jpg')] : [])],
		{ stdout: 'pipe', stderr: 'ignore' }
	)
	const energy: number[] = [0]
	const flashes: number[] = []
	const steps: number[] = []
	const kept: Uint8Array[] = []
	const columns = Math.ceil(width / CELL)
	const cells = columns * Math.ceil(height / CELL)
	const cellOf = Uint16Array.from({ length }, (_, i) => ((i / width / CELL) | 0) * columns + (((i % width) / CELL) | 0))
	const change = (a: Uint8Array, b: Uint8Array) => {
		const sums = new Float32Array(cells)
		let total = 0
		for (let i = 0; i < length; i++) {
			const off = Math.abs(a[i] - b[i])
			total += off
			sums[cellOf[i]] += off
		}
		for (let cell = 0; cell < cells; cell++) sums[cell] /= CELL * CELL
		return { mean: total / length, sums }
	}
	const difference = (a: Uint8Array, b: Uint8Array) => {
		if (Buffer.compare(a, b) === 0) return 0
		let total = 0
		for (let i = 0; i < large; i++) total += Math.abs(a[i] - b[i])
		return total / large
	}
	/** The small picture of a frame, from its corner of the two. */
	const small = (both: Uint8Array) => {
		const picture = new Uint8Array(length)
		for (let row = 0; row < height; row++) picture.set(both.subarray(large + row * wide, large + row * wide + width), row * width)
		return picture
	}

	let [older, old]: (Uint8Array | null)[] = [null, null]
	let into: ReturnType<typeof change> | null = null
	let frame = 0
	const whole = large + wide * height
	let [buffer, spare] = [new Uint8Array(whole), new Uint8Array(whole)]
	let filled = 0
	for await (const chunk of decoder.stdout) {
		for (let at = 0; at < chunk.length; ) {
			const take = Math.min(whole - filled, chunk.length - at)
			buffer.set(chunk.subarray(at, at + take), filled)
			filled += take
			at += take
			if (filled < whole) continue
			const now = small(buffer)
			if (old) steps.push(difference(spare.subarray(0, large), buffer.subarray(0, large)))
			if (frame % every === 0) kept.push(now)
			if (old) {
				const step = change(old, now)
				energy.push(step.mean)
				if (older && into) {
					// In, out again, and the frames on either side alike: over enough of the frame that
					// it is not a pointer passing.
					const across = change(older, now)
					let odd = 0
					for (let cell = 0; cell < cells; cell++) if (into.sums[cell] > 14 && step.sums[cell] > 14 && across.sums[cell] < 4) odd++
					if (odd >= cells * 0.03) flashes.push(frame - 1)
				}
				into = step
			}
			;[older, old] = [old, now]
			;[buffer, spare] = [spare, buffer]
			filled = 0
			frame++
		}
	}
	const samples = new Uint8Array(kept.length * length)
	for (const [index, picture] of kept.entries()) samples.set(picture, index * length)
	// Evenly spaced rows scrolling past look alike every other frame: only a jump in a calm stretch is stray.
	const calm = flashes.filter((at) => {
		const jump = Math.min(energy[at], energy[at + 1])
		return (energy[at - 1] ?? 0) < jump * 0.4 && (energy[at + 2] ?? 0) < jump * 0.4
	})
	await decoder.exited
	const thumbs = strip ? (await readdir(strip.dir)).sort().map((file) => join(strip.dir, file)) : []
	return { energy, flashes: calm, steps, samples, width, height, thumbs }
}

/** The share of the film's tenths of a second in which something visibly moves. */
export function movingShare(energy: number[], rate: number) {
	const tenths = perTenth(energy, rate)
	return tenths.filter((value) => value > 0.05).length / Math.max(1, tenths.length)
}

/** The strongest change within each tenth of a second. */
export function perTenth(energy: number[], rate: number) {
	const out: number[] = []
	for (const [frame, value] of energy.entries()) {
		const at = Math.floor((frame / rate) * 10 + 1e-6)
		out[at] = Math.max(out[at] ?? 0, value)
	}
	return Array.from(out, (value) => value ?? 0)
}

/** One row of the strip covers this many seconds: enough width per second for the words. */
const rowSeconds = (duration: number) => (duration <= 12 ? 12 : duration <= 60 ? 15 : duration <= 120 ? 20 : 30)

const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`)

/** The strip as a page: rows of thumbnails with the motion, the scenes, the voice and the sounds under them. */
export function stripHtml({ duration, thumbs, tenths, holds, flashes, timeline, aspect }: { duration: number; thumbs: string[]; tenths: number[]; holds: [number, number][]; flashes: number[]; timeline: FilmTimeline | null; aspect: number }) {
	const seconds = rowSeconds(duration)
	const width = 1880
	const per = width / seconds
	const count = 12
	const tile = { width: width / count, height: Math.round(width / count / aspect) }
	const graph = 54
	const rows = Math.ceil(duration / seconds - 1e-6)
	const x = (t: number, row: number) => (t - row * seconds) * per
	const html = Array.from({ length: rows }, (_, row) => {
		const inRow = (t: number) => t >= row * seconds - 1e-6 && t < (row + 1) * seconds
		const pictures = thumbs.slice(row * count, (row + 1) * count).map((file) => `<img src="${file}" style="width:${tile.width}px;height:${tile.height}px">`)
		const bars = tenths.slice(row * seconds * 10, (row + 1) * seconds * 10).map((value, i) => {
			const t = row * seconds + i / 10
			const dead = holds.some(([from, to]) => to - from > 2.5 && t >= from && t < to)
			// A curve on a log scale: a word arriving is visible beside a whole scene moving.
			const tall = value <= 0.05 ? 2 : Math.min(graph, 6 + (Math.log1p(value * 4) / Math.log(1 + 40 * 4)) * (graph - 6))
			return `<i style="left:${(i / 10) * per}px;width:${per / 10 - 1}px;height:${tall.toFixed(1)}px;background:${dead ? '#ff4d4d' : value <= 0.05 ? '#444' : '#5ab0ff'}"></i>`
		})
		const lanes: string[] = []
		for (const section of timeline?.sections ?? []) {
			if (!inRow(section.from)) continue
			lanes.push(`<b style="left:${x(section.from, row)}px">${escape(section.id)}${section.how ? ` <em>${section.how}</em>` : ''}</b>`)
		}
		// Words that would run into the one before drop to a second line.
		const last = [-1, -1]
		const words = (timeline?.words ?? []).filter(({ start }) => inRow(start)).map(({ text, start }) => {
			const left = x(start, row)
			const line = left >= last[0] ? 0 : left >= last[1] ? 1 : last[0] <= last[1] ? 0 : 1
			last[line] = left + text.length * 7.2 + 5
			return `<span style="left:${left}px;top:${line * 15}px">${escape(text)}</span>`
		})
		const sounds = (timeline?.cues ?? []).filter(({ t }) => inRow(t)).map(({ t, sound }, i) => `<u style="left:${x(t, row)}px;top:${(i % 2) * 13}px">${escape(sound)}</u>`)
		const odd = flashes.filter(inRow).map((t) => `<s style="left:${x(t, row) - 1}px"></s>`)
		const ruler = Array.from({ length: seconds + 1 }, (_, i) => `<q style="left:${i * per}px">${row * seconds + i}</q>`)
		return `<section style="height:${16 + tile.height + graph + 20 + (words.length ? 32 : 0) + (sounds.length ? 28 : 0) + 14}px"><div class="ruler">${ruler.join('')}</div><div class="shots">${pictures.join('')}</div><div class="graph" style="height:${graph}px">${bars.join('')}${odd.join('')}</div><div class="scenes">${lanes.join('')}</div>${words.length ? `<div class="words">${words.join('')}</div>` : ''}${sounds.length ? `<div class="sounds">${sounds.join('')}</div>` : ''}</section>`
	})
	return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:14px 20px;width:${width}px;background:#141416;color:#ddd;font:12px/14px ui-monospace,Menlo,Consolas,monospace}
section{position:relative;margin-bottom:12px;border-bottom:1px solid #333}section>div{position:relative}
.ruler{height:16px;color:#888}.shots{display:flex}.shots img{display:block;object-fit:cover}
.ruler q,.scenes b,.words span,.sounds u{position:absolute;white-space:nowrap;quotes:none;text-decoration:none;font-style:normal}
.graph{overflow:hidden}.graph i{position:absolute;bottom:0}.graph s{position:absolute;top:0;bottom:0;width:4px;background:#ffd23d}
.scenes{height:20px}.scenes b{color:#fff;font-weight:700;padding-left:4px;border-left:2px solid #fff}.scenes em{color:#9fd3ff;font-style:normal;font-weight:400}
.words{height:32px;color:#c9c9c9}.sounds{height:28px;color:#7fe0a3}</style>${html.join('')}`
}

/** Draws the strip to `out` on `page`. */
export async function drawStrip(page: { setViewportSize(size: { width: number; height: number }): Promise<void>; goto(url: string): Promise<unknown>; evaluate<T>(fn: () => T): Promise<T>; screenshot(options: { path: string }): Promise<unknown> }, html: string, out: string) {
	const file = resolve(`${out}.html`)
	await writeFile(file, html)
	await page.setViewportSize({ width: 1920, height: 100 })
	await page.goto(`file://${file}`)
	await page.setViewportSize({ width: 1920, height: await page.evaluate(() => document.documentElement.scrollHeight) })
	await page.screenshot({ path: out })
	await rm(file, { force: true })
	return out
}
