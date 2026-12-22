// The clips a composition plays, as image files. A browser does not reliably show the frame a
// <video> was seeked to: the seek can resolve before the frame is decoded, which puts a stale
// picture in the film, and BeginFrame draws nothing at all while a video is on screen. So a
// render never plays a clip. FFmpeg writes the frames the film asks for, and `film.js` shows
// each as the video's poster, which paints like any other image.
import { $ } from 'bun'
import { existsSync, statSync } from 'node:fs'
import { link, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** What `film.js` needs to pick a clip's frame: `dir` is relative to the composition. */
export type ClipInfo = { width: number; height: number; fps: number; frames: number; duration: number; dir: string; ext: 'jpg' | 'png' }
/** A frame the page asked for that is not on disk yet. */
export type MissingFrame = { src: string; frame: number }

type Clip = ClipInfo & { file: string; folder: string; constant: boolean; matrix: string; decoder: string[] }

const name = (frame: number, ext: string) => `${String(frame).padStart(6, '0')}.${ext}`

/** Reads a clip's size, rate, length, colours and transparency. `maxWidth` caps the frames' width. */
export async function probeClip(file: string, maxWidth = Number.POSITIVE_INFINITY): Promise<Clip> {
	const probe = await $`ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_packets,color_space,duration:stream_tags=alpha_mode:stream_side_data=rotation:format=duration -of json ${file}`.nothrow().quiet()
	const parsed = probe.exitCode === 0 ? JSON.parse(probe.stdout.toString()) : {}
	const stream = parsed.streams?.[0]
	if (!stream) throw new Error(`${file} has no video ffmpeg can read`)

	const rate = (text: string) => {
		const [num, den] = String(text ?? '0/1').split('/').map(Number)
		return num / (den || 1) || 0
	}
	const declared = rate(stream.r_frame_rate)
	const average = rate(stream.avg_frame_rate) || declared
	// A screen or phone recording often varies its rate; its frames are laid on a 60 fps grid.
	const constant = declared > 0 && declared <= 240 && Math.abs(declared - average) < declared * 0.02
	const fps = constant ? declared : 60
	const duration = Number(stream.duration ?? parsed.format?.duration) || Number(parsed.format?.duration) || 0
	const frames = Math.max(1, constant ? Number(stream.nb_read_packets) || Math.round(duration * fps) : Math.round(duration * fps))

	const turned = (stream.side_data_list ?? []).some((data: { rotation?: number }) => Math.abs(Number(data.rotation ?? 0)) % 180 === 90)
	const [sourceWidth, sourceHeight] = turned ? [stream.height, stream.width] : [stream.width, stream.height]
	const ratio = Math.min(1, maxWidth / sourceWidth)
	const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
	const alpha = stream.tags?.alpha_mode === '1'
	const ext = alpha ? 'png' : 'jpg'
	const { size, mtimeMs } = statSync(file)
	const folder = join(dirname(file), '.seek', `${basename(file)}-${Bun.hash(`${size}:${mtimeMs}`).toString(36)}-${ratio < 1 ? even(sourceWidth * ratio) : sourceWidth}`)
	return {
		file,
		folder,
		dir: folder,
		ext,
		constant,
		width: ratio < 1 ? even(sourceWidth * ratio) : sourceWidth,
		height: ratio < 1 ? even(sourceHeight * ratio) : sourceHeight,
		fps,
		frames,
		duration: duration || frames / fps,
		// Players take untagged HD as BT.709, and an image file is always BT.601: without the
		// conversion, reds and greens shift the moment a clip becomes images.
		matrix: ['bt709', 'smpte170m', 'bt470bg', 'bt2020nc'].includes(stream.color_space) ? stream.color_space : sourceHeight >= 720 ? 'bt709' : 'smpte170m',
		decoder: alpha && stream.codec_name === 'vp9' ? ['-c:v', 'libvpx-vp9'] : []
	}
}

/**
 * The frames of a composition's clips. `draw` writes the ones a page is missing, a block of
 * `block` frames at a time (a render asks for the neighbours next; a still needs only its own),
 * into `.seek/` beside the clip, where later renders of the same clip find them.
 */
export class Footage {
	readonly clips = new Map<string, Clip>()
	private readonly pending = new Map<string, Promise<void>>()
	private running = 0
	private readonly waiting: (() => void)[] = []

	constructor(private readonly block: number) {}

	async add(src: string, file: string, maxWidth?: number) {
		const clip = await probeClip(file, maxWidth)
		this.clips.set(src, clip)
		await mkdir(clip.folder, { recursive: true })
		// The frames of an earlier version of this clip are of no use to anyone now.
		const version = basename(clip.folder).slice(0, basename(clip.folder).lastIndexOf('-'))
		for (const other of await readdir(dirname(clip.folder))) {
			if (/-[0-9a-z]+-\d+$/.test(other) && other.startsWith(`${basename(file)}-`) && !other.startsWith(`${version}-`)) await rm(join(dirname(clip.folder), other), { recursive: true, force: true })
		}
		// The first frame gives the element its size before the film asks for any other.
		if (!existsSync(join(clip.folder, name(0, clip.ext)))) await this.cut(clip, 0, 1)
		return clip
	}

	/** Writes every missing frame, each with the rest of its block. */
	async draw(missing: MissingFrame[]) {
		const blocks = new Map<string, Promise<void>>()
		for (const { src, frame } of missing) {
			const clip = this.clips.get(src)
			if (!clip) throw new Error(`no clip ${src} in this composition`)
			const start = Math.floor(Math.min(frame, clip.frames - 1) / this.block) * this.block
			const key = `${clip.folder}:${start}`
			let work = this.pending.get(key)
			if (!work) {
				const count = Math.min(this.block, clip.frames - start)
				work = this.cut(clip, start, count)
					.then(() => this.fill(clip, src, start, count))
					.finally(() => this.pending.delete(key))
				this.pending.set(key, work)
			}
			blocks.set(key, work)
		}
		await Promise.all(blocks.values())
	}

	private async cut(clip: Clip, start: number, count: number) {
		// A few at once: each decodes from the keyframe before its block, on several threads.
		if (this.running >= Math.max(2, Math.floor(availableParallelism() / 6))) await new Promise<void>((resolve) => this.waiting.push(resolve))
		this.running++
		const part = await mkdtemp(join(clip.folder, '.part-'))
		try {
			// Half a frame early, so rounding never lands on the frame after the one asked for.
			const from = clip.constant ? Math.max(0, (start - 0.5) / clip.fps) : start / clip.fps
			const size = `scale=${clip.width}:${clip.height}:flags=lanczos`
			const picture = clip.ext === 'png' ? `${size},format=rgba` : `${size}:in_color_matrix=${clip.matrix}:out_color_matrix=smpte170m:out_range=full,format=yuvj420p`
			const filter = clip.constant ? picture : `fps=${clip.fps},${picture}`
			await $`ffmpeg -v error -y ${clip.decoder} -ss ${from} -i ${clip.file} -an -vf ${filter} -frames:v ${count} -q:v 2 -start_number ${start} ${join(part, `%06d.${clip.ext}`)}`.quiet()
			for (const file of await readdir(part)) await rename(join(part, file), join(clip.folder, file))
		} finally {
			await rm(part, { recursive: true, force: true })
			this.running--
			this.waiting.shift()?.()
		}
	}

	/** Removes the frames of clips that take more than `limit` bytes; the next render writes them again. */
	async trim(limit = 3e9) {
		for (const { folder, file } of this.clips.values()) {
			let bytes = 0
			for (const name of await readdir(folder)) bytes += statSync(join(folder, name), { throwIfNoEntry: false })?.size ?? 0
			if (bytes <= limit) continue
			await rm(folder, { recursive: true, force: true })
			console.log(`removed ${(bytes / 1e9).toFixed(1)} GB of frames cut from ${basename(file)}`)
		}
	}

	/** A container can promise a frame or two more than it holds: those repeat the last one. */
	private async fill(clip: Clip, src: string, start: number, count: number) {
		for (let frame = start; frame < start + count; frame++) {
			const target = join(clip.folder, name(frame, clip.ext))
			if (existsSync(target)) continue
			const before = join(clip.folder, name(frame - 1, clip.ext))
			if (frame === 0) throw new Error(`${clip.file}: ffmpeg wrote no frame`)
			if (!existsSync(before)) await this.draw([{ src, frame: frame - 1 }])
			await link(before, target).catch(() => {})
		}
	}
}
