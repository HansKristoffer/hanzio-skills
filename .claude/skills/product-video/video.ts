#!/usr/bin/env bun
// Product videos: render HTML/GSAP compositions frame by frame, record live walkthroughs of
// the real product in Chrome, voice and score them with ElevenLabs, and join the parts.
// Usage is in SKILL.md.
import { $ } from 'bun'
import { existsSync, statSync } from 'node:fs'
import { appendFile, chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, homedir, loadavg, tmpdir, totalmem, uptime } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { KIT_SOUNDS, REFERENCE_LEVEL, analyzeBeats, atLevel, describeBeats, describeSound, kitSound, levelBetween, readAudio, soundCard, trimmed, wav, withoutRumble, type BeatAnalysis, type SoundCard, type Stereo } from './sound.ts'
import { Footage } from './footage.ts'
import { drawStrip, movingShare, perTenth, readMotion, stripHtml, type FilmTimeline } from './rhythm.ts'
import { UI_BASE, hideOverlays, loadShots, saveFonts, shooter } from './shot.ts'
import { addMarker, annotateMarkerFrame, buildReviewHtml, cleanDir, formatMarkerReport, readMarkers, removeMarkers, resolveCompositionFor, resolveMarkersPath, resolveVideoFor, startReviewServer, type MediaMeta } from './review.ts'

const SKILL_DIR = import.meta.dir
/** Silence after a scene's voice, unless the scene sets `after`: a breath, as the pictures carry the change. */
const PAD_SECONDS = 0.45
const SIZE = { width: 1920, height: 1080 }
/** Frame rate of recorded parts: scrolls and pointer glides are captured at it. */
const FPS = 60
/** Half-second chunks balance parallel worker load with fast `--from`/`--to` partial redraws. */
const CHUNK_SECONDS = 0.5
// Screen text survives a re-encode by X or YouTube only from a high-quality master. Colours are
// converted and tagged as BT.709, which players assume for HD; untagged, yellows and reds shift.
const COLOR = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']
const ENCODE = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '14', '-pix_fmt', 'yuv420p', ...COLOR]
const DRAFT_ENCODE = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', ...COLOR]
/** Scales to W:H with the sharpest filter, converting to BT.709; skips Lanczos when already at size. */
const scaleTo = (width: number, height: number, resize = true) =>
	resize
		? `scale=${width}:${height}:flags=lanczos:out_color_matrix=bt709:out_range=tv`
		: 'scale=out_color_matrix=bt709:out_range=tv'
const ELEVENLABS = 'https://api.elevenlabs.io/v1'

/** Platform UI overlay danger zones as fractions of frame size (top, bottom, left, right). */
const SAFE_ZONES: Record<string, { label: string; top: number; bottom: number; left: number; right: number }> = {
	tiktok: { label: 'TikTok', top: 0.1, bottom: 0.22, left: 0.05, right: 0.14 },
	reels: { label: 'Reels', top: 0.08, bottom: 0.2, left: 0.05, right: 0.12 },
	shorts: { label: 'Shorts', top: 0.06, bottom: 0.18, left: 0.05, right: 0.12 },
	title: { label: 'title-safe', top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 }
}
const SAFE_ALIASES: Record<string, string> = { ig: 'reels', instagram: 'reels', 'youtube-shorts': 'shorts', 'yt-shorts': 'shorts' }
const resolveSafeZone = (name?: string) => (name ? SAFE_ALIASES[name.toLowerCase()] ?? name.toLowerCase() : undefined)

/**
 * How every browser here draws type: letters at their true widths (font hinting on Linux rounds
 * each to whole pixels, which spaces words unevenly), without coloured edges, in sRGB.
 */
const TYPE_ARGS = ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb']

/** Flags enabling atomic BeginFrame composition capture in Playwright's headless Chromium. */
const BEGINFRAME_ARGS = [
	'--deterministic-mode',
	'--enable-begin-frame-control',
	'--run-all-compositor-stages-before-draw',
	'--disable-new-content-rendering-timeout',
	'--disable-threaded-animation',
	'--disable-threaded-scrolling',
	'--disable-checker-imaging',
	'--disable-image-animation-resync'
]

/**
 * `text` is what the captions show. `say` is what the voice reads when it needs another spelling
 * (a name, an abbreviation). `after` is the silence that follows. A scene without text is silent
 * and lasts `dur` seconds (1.5 by default), e.g. a pause.
 */
type Scene = { id: string; text?: string; say?: string; after?: number; dur?: number }
/** A spoken word, in seconds from the start of its scene's audio (or the film's, in a caption). */
type Word = { text: string; start: number; end: number }
/** `words` come from ElevenLabs' character alignment, or are estimated from word length with `--say`. */
type Timing = { id: string; audio: string; dur: number; words?: Word[] }[]
/** One caption on the film clock, with its words for a spoken-word highlight. */
type Caption = { start: number; end: number; text: string; words: Word[] }
type Box = { x: number; y: number; width: number; height: number }
type Recording = {
	frames: { file: string; t: number }[]
	scenes: { id: string; start: number; end: number }[]
	cuts?: { start: number; end: number }[]
	marks?: { name: string; t: number; box?: Box; point?: { x: number; y: number } }[]
	scale?: number
	/** The page's size in CSS pixels while it was recorded. */
	size?: { width: number; height: number }
}
/** Where things happen in a clip, in its own pixels and seconds: `<clip>.marks.json` beside the mp4. */
type ClipMarks = { width: number; height: number; marks: { name: string; t: number; box?: Box; point?: { x: number; y: number } }[] }

/**
 * Creates `<repo>/.video-build/<slug>/`, kept out of git through `.git/info/exclude`, with
 * a brief, `film.html` from the launch template (or the narrated explainer with
 * `--narrated`, which also writes `film.json`) and folders for assets and sound effects.
 * `--vertical` sets 1080x1920 (9:16); `--dark` starts in a dark graphite palette.
 */
async function init(...rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: { narrated: { type: 'boolean' }, vertical: { type: 'boolean' }, dark: { type: 'boolean' } }
	})
	const slug = positionals[0]
	if (!slug) throw new Error('usage: init <slug> [--narrated] [--vertical] [--dark]')

	const gitRoot = await $`git rev-parse --show-toplevel`.nothrow().quiet().text()
	const root = gitRoot.trim() || process.cwd()
	const build = join(root, '.video-build', slug)
	await mkdir(build, { recursive: true })

	if (gitRoot.trim()) {
		// `--git-path` finds the shared exclude file from a worktree too.
		const exclude = resolve(root, (await $`git rev-parse --git-path info/exclude`.cwd(root).text()).trim())
		const current = existsSync(exclude) ? await readFile(exclude, 'utf8') : ''
		const missing = ['/.video-build/', `/${slug}.mp4`, `/${slug}.vtt`, `/${slug}.markers*`, `/${slug}.stills*`].filter(
			(line) => !current.split('\n').includes(line)
		)
		if (missing.length > 0) {
			await mkdir(dirname(exclude), { recursive: true })
			await appendFile(exclude, `${current.endsWith('\n') || !current ? '' : '\n'}${missing.join('\n')}\n`)
		}
	}

	await mkdir(join(build, 'assets'), { recursive: true })
	await mkdir(join(build, 'sfx'), { recursive: true })
	if (!existsSync(join(build, 'brief.md'))) await copyFile(join(SKILL_DIR, 'templates/brief.md'), join(build, 'brief.md'))

	const narrated = Boolean(values.narrated)
	const filmPath = join(build, 'film.html')
	if (!existsSync(filmPath)) {
		// The template films a sample product with a typeface of its own, until yours replace them.
		await cp(join(SKILL_DIR, 'templates/ui'), join(build, 'assets/sample'), { recursive: true })
		await cp(join(SKILL_DIR, 'templates/fonts'), join(build, 'assets/fonts'), { recursive: true })
		let html = await readFile(join(SKILL_DIR, 'templates', narrated ? 'explainer.html' : 'launch.html'), 'utf8')
		if (values.vertical) html = html.replace('content="1920x1080"', 'content="1080x1920"')
		if (values.dark) {
			const night: Record<string, string> = { ground: '#101210', ink: '#f3f4ee', muted: '#a3a69a', accent: '#6d8bff', 'on-accent': '#0b0d14', field: '#1b1f1a', slab: '#f3f4ee', 'on-slab': '#101210' }
			html = html.replace(/--([\w-]+): [^;]+;/g, (token, name) => (night[name] ? `--${name}: ${night[name]};` : token))
		}
		await writeFile(filmPath, html)
	}
	if (narrated && !existsSync(join(build, 'film.json'))) {
		const example: Scene[] = [
			{ id: 'why', text: 'Noa needs Friday off. Until now, that took a group chat and a manager.' },
			{ id: 'how', text: 'Now she taps the shift, and sees who is free. One more tap, and Elif has it.' },
			{ id: 'result', text: 'Noa is off, Elif knows, and the week still adds up.' },
			{ id: 'end', text: 'Open any shift and try it.', after: 1 }
		]
		await writeFile(join(build, 'film.json'), `${JSON.stringify(example, null, 1)}\n`)
	}

	console.log(JSON.stringify({ root, build, output: join(root, `${slug}.mp4`) }, null, 1))
}

/**
 * Voices every scene of `<part>.json` into `<part>/audio/` and writes `<part>/timing.json`. A
 * scene is voiced again only when its words, the voice or its settings change, so adding one
 * leaves the others as they were heard. `--say` narrates locally without an ElevenLabs key.
 * `--check` listens back: it transcribes every scene and prints where the voice says something
 * else than the script.
 */
async function narrate(partFile: string, ...rest: string[]) {
	const { values } = parseArgs({ args: rest, options: { say: { type: 'boolean' }, check: { type: 'boolean' } } })
	const scenes: Scene[] = await Bun.file(partFile).json()
	const twice = scenes.find((scene, index) => scenes.findIndex((other) => other.id === scene.id) !== index)
	if (twice) throw new Error(`two scenes are called "${twice.id}": give each its own id`)
	// An all-silent part (a product clip timed by `dur`) needs no voice and no key.
	const speaks = scenes.some((scene) => scene.text?.trim())
	const key = (values.say && !values.check) || !speaks ? undefined : await elevenLabsKey()
	if (speaks && !key && !values.say) {
		console.error(
			'NO_ELEVENLABS_KEY: use secure secret input to set ELEVENLABS_API_KEY. ' +
				'Or rerun with --say to narrate with macOS `say` or espeak-ng.'
		)
		process.exit(2)
	}

	const dir = partDir(partFile)
	const audioDir = join(dir, 'audio')
	await mkdir(audioDir, { recursive: true })
	const settings = values.say ? ['say', process.env.SAY_VOICE] : [process.env.VOICE, process.env.MODEL, process.env.SPEED, process.env.LANGUAGE]

	const voice = async (scene: Scene): Promise<Timing[number] & { spoken: number }> => {
		const text = scene.text?.trim()
		if (!text) {
			const seconds = scene.dur ?? 1.5
			const audio = join(audioDir, `${scene.id}-silent-${seconds}.wav`)
			if (!existsSync(audio)) await $`ffmpeg -v error -y -f lavfi -t ${seconds} -i anullsrc=r=48000:cl=stereo ${audio}`
			return { id: scene.id, audio, dur: seconds, spoken: 0 }
		}
		const read = scene.say?.trim() ?? text
		const base = join(audioDir, `${scene.id}-${Bun.hash(JSON.stringify([read, settings])).toString(36)}`)
		type Voiced = { audio: string; words?: Word[] }
		let voiced: Voiced | null = existsSync(`${base}.json`) ? await Bun.file(`${base}.json`).json() : null
		const fresh = !voiced || !existsSync(voiced.audio)
		if (fresh) {
			voiced = values.say ? { audio: await speakSay(read, base) } : await speakElevenLabs(read, `${base}.mp3`, key!)
			await writeFile(`${base}.json`, JSON.stringify(voiced))
		}
		const spoken = await duration(voiced!.audio)
		const words = voiced!.words ?? estimateWords(read, spoken)
		const timed = { id: scene.id, audio: voiced!.audio, dur: round(spoken + (scene.after ?? PAD_SECONDS)), words: scene.say ? respell(words, text) : words, spoken }
		console.log(`${fresh ? 'narrated' : 'kept    '} ${scene.id} (${timed.dur}s)`)
		return timed
	}
	// A few at a time, in order: the smallest paid plan takes three requests at once.
	const voiced: (Timing[number] & { spoken: number })[] = []
	const queue = scenes.map((scene, index) => ({ scene, index }))
	await Promise.all(
		Array.from({ length: 3 }, async () => {
			for (let next = queue.shift(); next; next = queue.shift()) voiced[next.index] = await voice(next.scene)
		})
	)
	// Takes no scene uses any more.
	const used = new Set(voiced.flatMap(({ audio }) => [basename(audio), basename(audio).replace(/\.\w+$/, '.json')]))
	for (const file of await readdir(audioDir)) if (!used.has(file)) await rm(join(audioDir, file), { force: true })

	const timing: Timing = voiced.map(({ spoken: _, ...scene }) => scene)
	await writeFile(join(dir, 'timing.json'), JSON.stringify(timing, null, 1))
	const speaking = voiced.reduce((sum, { spoken }) => sum + spoken, 0)
	const count = scenes.reduce((sum, scene) => sum + (scene.text?.trim().split(/\s+/).length ?? 0), 0)
	const pace = speaking > 0 ? `, ${Math.round((count / speaking) * 60)} words per minute` : ''
	console.log(`total ${round(timing.reduce((sum, scene) => sum + scene.dur, 0))}s${pace}`)
	if (speaks) await writeCaptions(dir, timing, timing.map((scene) => scene.dur), values.say ? 'estimated from word length, as --say gives no word times' : 'timed to the voice')

	if (values.check && key) {
		let clean = true
		for (const [index, scene] of scenes.entries()) {
			if (!scene.text?.trim()) continue
			const odd = misheard(scene.text, await transcribe(voiced[index].audio, key))
			if (odd.length) clean = false
			for (const { script, heard } of odd) console.log(`heard in ${scene.id}: "${heard || 'nothing'}" where the script has "${script || 'nothing'}"`)
		}
		console.log(clean ? 'heard back: every word as written' : 'a number written another way is fine; for a name said wrong, give the scene a "say" with a spelling the voice reads right')
	}
}

/** What a transcription says a sound file holds. */
async function transcribe(audio: string, key: string) {
	for (const model of ['scribe_v3', 'scribe_v2']) {
		const form = new FormData()
		form.set('model_id', model)
		form.set('file', Bun.file(audio))
		if (process.env.LANGUAGE) form.set('language_code', process.env.LANGUAGE)
		const response = await fetch(`${ELEVENLABS}/speech-to-text`, { method: 'POST', headers: { 'xi-api-key': key }, body: form })
		if (response.ok) return String((await response.json()).text ?? '')
		if (response.status === 401) throw new Error('ElevenLabs returned 401 for speech-to-text. The key may lack access to it; narration itself is done.')
	}
	throw new Error('ElevenLabs could not transcribe the narration; the narration itself is done')
}

/** A word without its case, accents and punctuation. */
const bareWord = (word: string) => word.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '')

/** Index pairs of the words two lists share, in order: their longest common subsequence. */
function sharedWords(a: string[], b: string[]) {
	const best = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
	for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1])
	const pairs: [number, number][] = []
	for (let i = 0, j = 0; i < a.length && j < b.length; ) {
		if (a[i] === b[j]) pairs.push([i++, j++])
		else if (best[i + 1][j] >= best[i][j + 1]) i++
		else j++
	}
	return pairs
}

/** Where a transcription differs from the script, as the stretch of each between words they share. */
function misheard(script: string, heard: string) {
	const [a, b] = [script, heard].map((text) => text.split(/\s+/).filter((word) => bareWord(word)))
	const pairs: [number, number][] = [[-1, -1], ...sharedWords(a.map(bareWord), b.map(bareWord)), [a.length, b.length]]
	return pairs.slice(1).flatMap(([i, j], index) => {
		const [fromA, fromB] = pairs[index]
		const [said, got] = [a.slice(fromA + 1, i), b.slice(fromB + 1, j)]
		// The same letters split into words another way are not an error.
		return bareWord(said.join('')) === bareWord(got.join('')) ? [] : [{ script: said.join(' '), heard: got.join(' ') }]
	})
}

/** The script's own words with the times the voice said them, when it read another spelling. */
function respell(spoken: Word[], text: string) {
	const words = text.trim().split(/\s+/)
	if (words.length === spoken.length) return words.map((word, index) => ({ ...spoken[index], text: word }))
	const pairs: [number, number][] = [[-1, -1], ...sharedWords(words.map(bareWord), spoken.map(({ text: said }) => bareWord(said))), [words.length, spoken.length]]
	const out: Word[] = []
	for (const [index, [i, j]] of pairs.slice(1).entries()) {
		const [fromWord, fromSpoken] = pairs[index]
		const between = words.slice(fromWord + 1, i)
		const start = spoken[fromSpoken + 1]?.start ?? spoken.at(-1)?.end ?? 0
		const end = j > fromSpoken + 1 ? spoken[j - 1].end : start
		for (const [place, word] of between.entries()) out.push({ text: word, start: round(start + ((end - start) * place) / between.length), end: round(start + ((end - start) * (place + 1)) / between.length) })
		if (i < words.length) out.push({ ...spoken[j], text: words[i] })
	}
	return out
}

/**
 * Writes `<part>/captions.vtt` from the narration's word times, laid out over the part's real
 * scene lengths: `dur` for a composition, the recorded lengths for a live part.
 */
async function writeCaptions(dir: string, timing: Timing, durations: number[], how: string) {
	const cues = captionCues(timing, durations)
	if (cues.length === 0) return
	const file = join(dir, 'captions.vtt')
	await writeFile(file, toVtt(cues))
	console.log(`captions: ${file} (${cues.length} cues, ${how})`)
}

/** Words with their times from ElevenLabs' character alignment: each runs from its first character's start to its last one's end. */
function wordsFromAlignment(alignment: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }) {
	const words: Word[] = []
	let current: Word | undefined
	for (const [index, char] of alignment.characters.entries()) {
		if (/\s/.test(char)) {
			current = undefined
			continue
		}
		if (!current) {
			current = { text: '', start: round(alignment.character_start_times_seconds[index]), end: 0 }
			words.push(current)
		}
		current.text += char
		current.end = round(alignment.character_end_times_seconds[index])
	}
	return words
}

/** Word times spread over `seconds` by word length, for a voice that reports none (`say`, espeak-ng). */
function estimateWords(text: string, seconds: number) {
	const words = text.trim().split(/\s+/).filter(Boolean)
	const weights = words.map((word) => word.length + 1)
	const total = weights.reduce((sum, weight) => sum + weight, 0)
	let at = 0
	return words.map((word, index) => {
		const start = at
		at += (seconds * weights[index]) / total
		return { text: word, start: round(start), end: round(at) }
	})
}

/**
 * The narration as captions on the film clock. A clause ends after a sentence, or after a comma
 * once it holds 4 words; a clause longer than `maxWords` or `maxChars` splits where it reads
 * best (`breakLines`). Lines never cross scenes. Each stays up until the next
 * starts, or half a second past its last word. Words past a scene's end are dropped, as the
 * narration track cuts them too.
 */
function captionCues(timing: Timing, durations = timing.map((scene) => scene.dur), { maxWords = 7, maxChars = 42 } = {}) {
	const cues: Caption[] = []
	const say = (words: Word[]) => words.map((word) => word.text).join(' ')
	let offset = 0
	for (const [index, scene] of timing.entries()) {
		const length = durations[index] ?? scene.dur
		const clauses: Word[][] = [[]]
		for (const word of scene.words ?? []) {
			if (word.start >= length) break
			const clause = clauses[clauses.length - 1]
			clause.push({ text: word.text, start: round(offset + word.start), end: round(offset + Math.min(word.end, length)) })
			if (/[.!?…:;]["'”’)\]]*$/.test(word.text) || (/,$/.test(word.text) && clause.length >= 4)) clauses.push([])
		}
		for (const clause of clauses.filter((words) => words.length)) {
			for (const words of breakLines(clause, maxWords, maxChars)) cues.push({ start: words[0].start, end: words[words.length - 1].end, text: say(words), words })
		}
		offset += length
	}
	return cues.map((cue, index) => ({ ...cue, end: round(Math.min(cues[index + 1]?.start ?? Number.POSITIVE_INFINITY, cue.end + 0.5)) }))
}

/**
 * Splits a clause into as few lines as fit, about even in length, that end where a phrase does: a
 * short word ("the", "to", "of") belongs with what follows it, in most languages, so no line ends on one.
 */
function breakLines(clause: Word[], maxWords: number, maxChars: number) {
	const length = (from: number, to: number) => clause.slice(from, to).reduce((sum, word) => sum + word.text.length + 1, -1)
	const least = Math.max(Math.ceil(clause.length / maxWords), Math.ceil(length(0, clause.length) / maxChars))
	for (let lines = least; lines <= clause.length; lines++) {
		const even = length(0, clause.length) / lines
		const cost = (from: number, to: number) => {
			if (to - from > maxWords || (length(from, to) > maxChars && to - from > 1)) return Number.POSITIVE_INFINITY
			const last = clause[to - 1].text
			const loose = to === clause.length || /[,.;:!?]["'”’)]*$/.test(last) ? 0 : bareWord(last).length <= 3 ? 1 : 0.15
			return (length(from, to) / even - 1) ** 2 + loose
		}
		// The cheapest way to break the first `to` words into `line` lines.
		const best = Array.from({ length: lines + 1 }, () => Array.from({ length: clause.length + 1 }, () => ({ cost: Number.POSITIVE_INFINITY, from: 0 })))
		best[0][0].cost = 0
		for (let line = 1; line <= lines; line++) {
			for (let to = 1; to <= clause.length; to++) {
				for (let from = 0; from < to; from++) {
					const total = best[line - 1][from].cost + cost(from, to)
					if (total < best[line][to].cost) best[line][to] = { cost: total, from }
				}
			}
		}
		if (!Number.isFinite(best[lines][clause.length].cost)) continue
		const out: Word[][] = []
		for (let line = lines, to = clause.length; line > 0; line--) {
			const { from } = best[line][to]
			out.unshift(clause.slice(from, to))
			to = from
		}
		return out
	}
	return clause.map((word) => [word])
}

function vttTime(seconds: number) {
	const ms = Math.round(seconds * 1000)
	const pad = (value: number, size = 2) => String(value).padStart(size, '0')
	return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`
}

function toVtt(cues: { start: number; end: number; text: string }[]) {
	return `WEBVTT\n\n${cues.map((cue, index) => `${index + 1}\n${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${cue.text}\n`).join('\n')}`
}

/** Reads the cues of a WebVTT file, such as a part's `captions.vtt` after a hand fix. */
function parseVtt(text: string) {
	const seconds = (stamp: string) => stamp.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
	return text
		.replace(/\r/g, '')
		.split(/\n{2,}/)
		.flatMap((block) => {
			const lines = block.split('\n')
			const at = lines.findIndex((line) => line.includes('-->'))
			if (at === -1) return []
			const [start, end] = lines[at].split('-->').map((stamp) => seconds(stamp.trim().split(/\s+/)[0]))
			return [{ start, end, text: lines.slice(at + 1).join('\n').trim() }]
		})
		.filter((cue) => cue.text)
}

/**
 * The frames to look at, from `--at 1.2,4`, `--around 2.3` (every 0.05 s from 0.3 s before a
 * transition to 0.3 s after it) or `--every 0.5` (the default).
 */
function stillTimes(values: { every?: string; at?: string; around?: string }, seconds: number) {
	const inside = (times: number[]) => [...new Set(times.map((t) => round(Math.min(Math.max(t, 0), seconds))))]
	if (values.at) return inside(values.at.split(',').map(Number))
	if (values.around) return inside(values.around.split(',').flatMap((t) => Array.from({ length: 13 }, (_, i) => Number(t) - 0.3 + i * 0.05)))
	const every = Number(values.every ?? 0.5)
	return inside(Array.from({ length: Math.floor(seconds / every + 1e-6) + 1 }, (_, i) => i * every))
}

let cachedFfmpegFilters: Promise<string> | null = null
async function hasFfmpegFilter(name: string) {
	cachedFfmpegFilters ??= $`ffmpeg -hide_banner -filters`.nothrow().quiet().text()
	return new RegExp(`\\b${name}\\b`).test(await cachedFfmpegFilters)
}

/**
 * Contact sheets sized for reading: each at most 1920 px a side, which is what an agent sees
 * without the image being scaled down, with tiles as large as the number of frames allows (480 px
 * wide for a full sheet of 16:9) and each tile labelled with its time in a strip above the frame,
 * so the label never hides what sits in the frame's corner. Uses ffmpeg directly when
 * no browser page or safe-zone overlay is needed, avoiding an extra Chromium launch. Writes
 * `<base>.png`, or `<base>-1.png`, `<base>-2.png` when one sheet cannot hold them.
 */
async function contactSheets(
	frames: { file: string; t: number }[],
	base: string,
	size: { width: number; height: number },
	options: { tileWidth?: number; cols?: number; safe?: string; openPage?: { setViewportSize(size: { width: number; height: number }): Promise<void>; goto(url: string): Promise<unknown>; screenshot(opts: { path: string }): Promise<unknown> } } = {}
) {
	const folder = dirname(base)
	await mkdir(folder, { recursive: true })
	for (const old of await readdir(folder)) {
		if (old === `${basename(base)}.png` || (old.startsWith(`${basename(base)}-`) && /-\d+\.png$/.test(old))) await rm(join(folder, old))
	}
	if (frames.length === 0) return []

	const aspect = size.width / size.height
	let columns: number
	let width: number
	let height: number
	if (options.tileWidth) {
		width = options.tileWidth
		height = Math.round(width / aspect)
		const maxCols = Math.max(1, Math.floor(1920 / width))
		columns = Math.min(options.cols ?? maxCols, frames.length)
	} else {
		const most = Math.max(1, Math.floor(1920 / Math.round(Math.sqrt(480 * 270 * aspect))))
		columns = Math.min(options.cols ?? most, aspect < 1 ? Math.min(5, frames.length) : Math.ceil(Math.sqrt(frames.length)))
		width = Math.floor(1920 / columns)
		height = Math.round(width / aspect)
		if (height > 1860) [width, height] = [Math.round(1860 * aspect), 1860]
	}
	const fontSize = Math.max(16, Math.round(width / 22))
	const label = fontSize + 10
	const perSheet = columns * Math.max(1, Math.floor(1900 / (height + label)))
	const safeKey = resolveSafeZone(options.safe)
	const safeZone = safeKey ? SAFE_ZONES[safeKey] : undefined

	// Pure-ffmpeg path for rendered videos (`check`, `stills video.mp4`) without safe-zone overlays:
	// builds crisp labelled grids in ~250 ms without launching Chromium.
	if (!safeZone && !options.openPage && (await hasFfmpegFilter('drawtext'))) {
		try {
			const sheets: string[] = []
			for (let first = 0; first < frames.length; first += perSheet) {
				const tiles = frames.slice(first, first + perSheet)
				const rows = Math.ceil(tiles.length / columns)
				const inputs = tiles.flatMap(({ file }) => ['-i', file])
				const filters = tiles.map(
					({ t }, i) =>
						`[${i}:v]scale=${width}:${height}:flags=lanczos,pad=${width}:${height + label}:0:${label}:color=0x111111,drawtext=text='${t}s':x=8:y=(${label}-th)/2:fontsize=${fontSize}:fontcolor=white[t${i}]`
				)
				const joined = tiles.map((_, i) => `[t${i}]`).join('')
				const graph =
					tiles.length === 1
						? filters[0].replace('[t0]', '[out]')
						: `${filters.join(';')};${joined}concat=n=${tiles.length}:v=1:a=0,tile=${columns}x${rows}:color=0x808080[out]`
				const sheet = frames.length > perSheet ? `${base}-${sheets.length + 1}.png` : `${base}.png`
				await $`ffmpeg -v error -y ${inputs} -filter_complex ${graph} -map ${'[out]'} -frames:v 1 ${sheet}`
				sheets.push(sheet)
			}
			return sheets
		} catch {
			// Fall back to Playwright sheet rendering if drawtext lacks a default font.
		}
	}

	const ownBrowser = options.openPage ? null : await launchBrowser()
	const page = options.openPage ?? (await ownBrowser!.newPage())
	const sheets: string[] = []
	const html = `${base}.sheet.html`
	const safeOverlay = safeZone
		? `<div style="position:absolute;inset:0;pointer-events:none">` +
			`<div style="position:absolute;left:0;right:0;top:0;height:${(safeZone.top * 100).toFixed(1)}%;background:rgba(255,45,85,0.24)"></div>` +
			`<div style="position:absolute;left:0;right:0;bottom:0;height:${(safeZone.bottom * 100).toFixed(1)}%;background:rgba(255,45,85,0.24)"></div>` +
			`<div style="position:absolute;left:0;top:${(safeZone.top * 100).toFixed(1)}%;bottom:${(safeZone.bottom * 100).toFixed(1)}%;width:${(safeZone.left * 100).toFixed(1)}%;background:rgba(255,45,85,0.24)"></div>` +
			`<div style="position:absolute;right:0;top:${(safeZone.top * 100).toFixed(1)}%;bottom:${(safeZone.bottom * 100).toFixed(1)}%;width:${(safeZone.right * 100).toFixed(1)}%;background:rgba(255,45,85,0.24)"></div>` +
			`<div style="position:absolute;left:${(safeZone.left * 100).toFixed(1)}%;right:${(safeZone.right * 100).toFixed(1)}%;top:${(safeZone.top * 100).toFixed(1)}%;bottom:${(safeZone.bottom * 100).toFixed(1)}%;border:2px dashed rgba(255,45,85,0.85)"></div>` +
			`</div>`
		: ''
	for (let first = 0; first < frames.length; first += perSheet) {
		const tiles = frames.slice(first, first + perSheet)
		const rows = Math.ceil(tiles.length / columns)
		await writeFile(
			html,
			`<!doctype html><body style="margin:0;background:#808080;display:grid;grid-template-columns:repeat(${columns},${width}px);font:700 ${fontSize}px/${label}px monospace">${tiles
				.map(
					({ file, t }) =>
						`<div><div style="height:${label}px;padding:0 8px;background:#111;color:#fff;display:flex;justify-content:space-between"><span>${t}s</span>${safeZone ? `<span style="font-weight:400;color:#ff8aa5">${safeZone.label}</span>` : ''}</div><div style="position:relative;width:${width}px;height:${height}px;overflow:hidden"><img src="file://${resolve(file)}" style="width:100%;height:100%;display:block">${safeOverlay}</div></div>`
				)
				.join('')}</body>`
		)
		await page.setViewportSize({ width: columns * width, height: rows * (height + label) })
		await page.goto(`file://${resolve(html)}`)
		const sheet = frames.length > perSheet ? `${base}-${sheets.length + 1}.png` : `${base}.png`
		await page.screenshot({ path: sheet })
		sheets.push(sheet)
	}
	if (ownBrowser) await ownBrowser.close()
	await rm(html, { force: true })
	return sheets
}

/** Frames of a rendered video at the given times, at most 1920 px wide, into `dir`. */
async function videoFrames(video: string, times: number[], dir: string) {
	await rm(dir, { recursive: true, force: true })
	await mkdir(dir, { recursive: true })
	const frames = times.map((t) => ({ t, file: join(dir, `${t.toFixed(2).padStart(7, '0')}.jpg`) }))
	const queue = [...frames]
	const workers = Math.min(12, Math.max(1, frames.length))
	await Promise.all(
		Array.from({ length: workers }, async () => {
			for (let frame = queue.shift(); frame; frame = queue.shift()) {
				await $`ffmpeg -v error -y -ss ${frame.t} -i ${video} -frames:v 1 -vf ${"scale='min(1920,iw)':-2:in_color_matrix=bt709:out_color_matrix=smpte170m:out_range=full,format=yuvj420p"} -q:v 2 ${frame.file}`.nothrow()
			}
		})
	)
	return frames.filter(({ file }) => existsSync(file))
}

async function videoSize(video: string) {
	const [width, height] = (await $`ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 ${video}`.text()).trim().split(',').map(Number)
	return { width, height }
}

/**
 * How many browsers to draw frames with: half the cores that are free, or an eighth of them all on
 * a busy machine, capped by RAM (1.5 GB per worker) and at 24 so parallel Chromium + x264
 * processes do not thrash kernel scheduling on large servers.
 */
function defaultWorkers(load = loadavg()[0]) {
	const cores = availableParallelism()
	const byCpu = Math.max(1, Math.floor(Math.max(cores - load, cores / 4) / 2))
	const byMem = Math.max(1, Math.floor(totalmem() / (1.5 * 1024 ** 3)))
	return Math.min(24, byCpu, byMem)
}

/**
 * Picks key review timestamps for `--review`: one settled frame per beat (`beats`), a few frames
 * through every scene seam (`seams`), and the beat frames again for a 360 px mobile legibility
 * sheet (`phone`). Falls back to even sampling when a video or composition has no `Film.show` sections.
 */
function planReviewTimes(durationSeconds: number, sections: { id: string; from: number; to: number | null; how?: string; dur?: number }[], moments: { t: number }[] = []) {
	const clamp = (t: number) => round(Math.min(Math.max(t, 0), Math.max(0, durationSeconds - 0.01)))
	const uniq = (times: number[]) => [...new Set(times.map(clamp))].sort((a, b) => a - b)

	if (sections.length === 0 && moments.length === 0) {
		const count = Math.min(12, Math.max(4, Math.ceil(durationSeconds / 2.5)))
		const beats = uniq(Array.from({ length: count }, (_, i) => (i === 0 ? 0 : i === count - 1 ? durationSeconds - 0.1 : (i * durationSeconds) / (count - 1))))
		return { beats, seams: [] as number[], phone: beats }
	}

	const sorted = [...sections].sort((a, b) => a.from - b.from)
	const beatTimes: number[] = [0]
	const seamTimes: number[] = []
	for (const [i, section] of sorted.entries()) {
		const end = section.to ?? sorted[i + 1]?.from ?? durationSeconds
		const span = Math.max(0.2, end - section.from)
		// Settled moment inside the beat: past the entrance, before the exit.
		beatTimes.push(section.from + Math.max(section.dur ? section.dur + 0.2 : 0, Math.min(0.9, span * 0.55)))
		// A hand-over is followed through its whole move, a cut on both sides of it.
		if (section.from > 0.05) seamTimes.push(...(section.dur ? [0.15, 0.4, 0.65, 1].map((share) => section.from + section.dur! * share) : [-0.08, 0, 0.18].map((off) => section.from + off)))
		const next = sorted[i + 1]
		if (section.to !== null && section.to < durationSeconds - 0.05 && !(next && Math.abs(next.from - section.to) < 0.3)) seamTimes.push(...[-0.08, 0, 0.18].map((off) => section.to! + off))
	}
	beatTimes.push(Math.max(0, durationSeconds - 0.1))

	// What the film settles on in between: a camera landing, a new state, a callout. Of two close
	// together the later one shows both.
	let beats = uniq([...beatTimes, ...moments.map(({ t }) => t)]).filter((t, i, all) => i === 0 || i === all.length - 1 || all[i + 1] - t >= 0.4)
	while (beats.length > 24) {
		let drop = 1
		for (let i = 2; i < beats.length - 1; i++) if (beats[i + 1] - beats[i - 1] < beats[drop + 1] - beats[drop - 1]) drop = i
		beats = beats.filter((_, i) => i !== drop)
	}
	return { beats, seams: uniq(seamTimes).slice(0, 28), phone: beats }
}

/**
 * Frames to look at, as contact sheets with every tile labelled by its time, from a composition
 * (`<part>.html`, drawn in parallel without rendering the film, and linted) or from any rendered
 * video (`<video>.mp4`). `--every 0.5` is the default; `--at 1.2,4` picks moments; `--around 2.3`
 * steps through a transition, 13 frames 0.05 s apart; `--review` emits three targeted review
 * sheets (beats, seams, and a 360 px phone-width legibility sheet); `--safe tiktok|reels|shorts|title`
 * overlays platform safe-zone danger areas and enables safe-zone lint checks.
 */
async function stills(file: string, ...rest: string[]) {
	if (!file) throw new Error('usage: stills <part>.html|<video>.mp4 [--every 0.5 | --at 1,2.5 | --around 2.3 | --review] [--safe tiktok|reels|shorts|title]')
	const { values } = parseArgs({
		args: rest,
		options: { every: { type: 'string' }, at: { type: 'string' }, around: { type: 'string' }, review: { type: 'boolean' }, safe: { type: 'string' } }
	})
	const safe = resolveSafeZone(values.safe)
	if (safe && !SAFE_ZONES[safe]) throw new Error(`unknown --safe preset "${values.safe}"; choose one of: ${Object.keys(SAFE_ZONES).join(', ')}`)

	if (!file.endsWith('.html')) {
		const base = file.replace(/\.[^.]+$/, '.stills')
		const seconds = await duration(file)
		const size = await videoSize(file)
		if (values.review) {
			const plan = planReviewTimes(seconds, [])
			const frames = await videoFrames(file, plan.beats, base)
			const [beatSheets, phoneSheets] = await Promise.all([
				contactSheets(frames, `${base}-beats`, size, { safe }),
				contactSheets(frames, `${base}-phone`, size, { tileWidth: 360, safe })
			])
			console.log(`${[...beatSheets, ...phoneSheets].join('\n')}\n${frames.length} frames; full size in ${base}/`)
			return
		}
		const frames = await videoFrames(file, stillTimes(values, seconds), base)
		const sheets = await contactSheets(frames, base, size, { safe })
		console.log(`${sheets.join('\n')}\n${frames.length} frames; full size in ${base}/`)
		return
	}

	const dir = file.replace(/\.html$/, '')
	const out = join(dir, 'stills')
	await rm(out, { recursive: true, force: true })
	await mkdir(out, { recursive: true })

	const prep = await prepareComposition(file, { safe, renderMode: { stills: true, fps: 60 } })
	// The layout is read in a browser of its own, while the others draw.
	const reading = openPrepared(prep, 1).then(async ({ browser, page, film }) => {
		try {
			return await lintFindings(page, film)
		} finally {
			await browser.close()
		}
	})
	reading.catch(() => {})
	const first = await openPrepared(prep, 1)
	const plan = values.review ? planReviewTimes(first.film.duration, first.film.sections, first.film.moments) : null
	const times = plan ? [...new Set([...plan.beats, ...plan.seams])].sort((a, b) => a - b) : stillTimes(values, first.film.duration)
	const frames = times.map((t) => ({ t, file: join(out, `${t.toFixed(2).padStart(7, '0')}.png`) }))
	const byTime = new Map(frames.map((frame) => [frame.t, frame]))

	// Each browser takes the next frame until none is left: a still costs as much as a rendered frame.
	const queue = [...frames]
	const workers = Math.max(1, Math.min(defaultWorkers(), Math.ceil(frames.length / 3)))
	const others = await Promise.all(Array.from({ length: workers - 1 }, () => openPrepared(prep, 1)))
	const pages = [first, ...others]
	await Promise.all(
		pages.map(async ({ page }) => {
			for (let frame = queue.shift(); frame; frame = queue.shift()) {
				await seekFast(page, frame.t, prep.footage)
				await page.screenshot({ path: frame.file })
			}
		})
	)

	let sheets: string[] = []
	if (plan) {
		const pick = (list: number[]) => list.map((t) => byTime.get(t)).filter((f): f is { t: number; file: string } => Boolean(f))
		const jobs = [
			{ times: plan.beats, name: 'review-beats', tileWidth: undefined },
			...(plan.seams.length > 0 ? [{ times: plan.seams, name: 'review-seams', tileWidth: undefined }] : []),
			{ times: plan.phone, name: 'review-phone', tileWidth: 360 }
		]
		// Side by side on the browsers that are open; each page draws one sheet at a time.
		const made: string[][] = []
		await Promise.all(
			pages.slice(0, jobs.length).map(async ({ page }, at, using) => {
				for (let job = at; job < jobs.length; job += using.length) made[job] = await contactSheets(pick(jobs[job].times), join(dir, jobs[job].name), first.size, { tileWidth: jobs[job].tileWidth, safe, openPage: page })
			})
		)
		sheets = made.flat()
	} else {
		sheets = await contactSheets(frames, join(dir, 'stills'), first.size, { safe, openPage: first.page })
	}
	await Promise.all(pages.map(({ browser }) => browser.close()))
	const findings = await reading
	console.log(`${sheets.join('\n')}\n${frames.length} frames; full size in ${out}/`)
	printLint(findings)
}

/**
 * Reads the composition's layout through time, without drawing a frame, for what a viewer would
 * see as a defect: empty frames, text crossing text or cut off at the frame's edge, type too small
 * for a phone, reading time too short, low text contrast, portrait safe-zone collisions, overflow
 * clipping, broken images, unintended dead stretches, fighting tweens, and slow filters.
 * `lint <part>.html [--safe tiktok|reels|shorts|title]`; `stills` runs it too.
 */
async function lint(htmlFile: string, ...rest: string[]) {
	if (!htmlFile) throw new Error('usage: lint <part>.html [--safe tiktok|reels|shorts|title]')
	const { values } = parseArgs({ args: rest, options: { safe: { type: 'string' } } })
	const safe = resolveSafeZone(values.safe)
	if (safe && !SAFE_ZONES[safe]) throw new Error(`unknown --safe preset "${values.safe}"; choose one of: ${Object.keys(SAFE_ZONES).join(', ')}`)
	const prep = await prepareComposition(htmlFile, { safe, renderMode: { lint: true, fps: 60 } })
	const { browser, page, film } = await openPrepared(prep, 1)
	const findings = await lintFindings(page, film)
	await browser.close()
	printLint(findings)
}

async function lintFindings(page: { evaluate<T>(fn: () => Promise<T>): Promise<T> }, film: FilmState) {
	const findings = await page.evaluate(() => (window as unknown as { Film: { lint(): Promise<string[]> } }).Film.lint())
	// Sounds that land together at the same level stack into one loud event.
	const cues = film.cues.toSorted((a, b) => a.t - b.t)
	for (const [index, cue] of cues.entries()) {
		const next = cues[index + 1]
		if (next && next.sound === cue.sound && next.t - cue.t < 0.15 && next.gain >= cue.gain) findings.push(`${cue.sound} plays at ${cue.t}s and again at ${next.t}s: within 0.15 s they stack, so give the later one about -4 dB`)
	}
	return findings
}

function printLint(findings: string[]) {
	console.log(findings.length === 0 ? 'lint: clean' : `lint: ${findings.length} to look at (stills --at <time> shows each)\n${findings.map((line) => `  ${line}`).join('\n')}`)
}

/**
 * Writes a self-contained browser player beside `<part>.html` (`<part>.preview.html`) so a human
 * can scrub, play/pause, step frames, jump to sections, and toggle safe-zone overlays at 60 fps
 * without running a server or rendering an MP4. `preview <part>.html [--out path]`
 */
async function preview(htmlFile: string, ...rest: string[]) {
	if (!htmlFile) throw new Error('usage: preview <part>.html [--out path.html]')
	const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } })
	const prep = await prepareComposition(htmlFile, { renderMode: { preview: true, fps: 60 } })
	let built = await readFile(prep.built, 'utf8')
	if (prep.usesStage3d) {
		// Desktop browsers treat file:// sibling images as cross-origin for WebGL texImage2D;
		// inline local images as data URLs so double-clicking the preview HTML works without a server.
		const baseDir = dirname(resolve(htmlFile))
		const mimes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' }
		for (const match of [...built.matchAll(/<img\b[^>]*\ssrc="([^"]+)"/g)]) {
			const src = match[1]
			if (/^(?:data:|https?:|file:)/i.test(src)) continue
			const mime = mimes[extname(src).toLowerCase()]
			const full = join(baseDir, src)
			if (!mime || !existsSync(full)) continue
			const bytes = await readFile(full)
			if (bytes.length > 16 * 1024 * 1024) continue
			built = built.replaceAll(`src="${src}"`, `src="data:${mime};base64,${bytes.toString('base64')}"`)
		}
	}
	const out = resolve(values.out ?? htmlFile.replace(/\.html$/, '.preview.html'))
	const { width, height } = prep.size

	const hud = `
<style id="pv-style">
  html { background: #0c0c0e !important; width: 100vw !important; height: 100vh !important; overflow: hidden !important; }
  body { position: fixed !important; left: 50% !important; top: calc(50% - 34px) !important; transform-origin: center center !important; box-shadow: 0 24px 80px rgba(0,0,0,0.55); }
  #pv-safe { position: fixed; pointer-events: none; z-index: 2147483640; display: none; }
  #pv-safe .pv-band { position: absolute; background: rgba(255,45,85,0.22); }
  #pv-safe .pv-box { position: absolute; border: 2px dashed rgba(255,45,85,0.85); }
  #pv-hud { position: fixed; left: 0; right: 0; bottom: 0; height: 68px; background: rgba(16,16,18,0.96); border-top: 1px solid rgba(255,255,255,0.12); color: #f4f4f5; font: 500 13px/1 system-ui, -apple-system, sans-serif; display: flex; flex-direction: column; justify-content: center; gap: 6px; padding: 6px 18px; z-index: 2147483647; box-sizing: border-box; user-select: none; }
  #pv-row { display: flex; align-items: center; gap: 10px; }
  #pv-hud button, #pv-hud select { background: #222227; color: #f4f4f5; border: 1px solid rgba(255,255,255,0.14); border-radius: 6px; padding: 5px 10px; font: inherit; cursor: pointer; }
  #pv-hud button:hover { background: #2e2e35; }
  #pv-scrub { flex: 1; accent-color: #3b82f6; cursor: pointer; }
  #pv-time { font-variant-numeric: tabular-nums; min-width: 150px; text-align: right; color: #a1a1aa; }
  #pv-sections { display: flex; gap: 6px; overflow-x: auto; }
  #pv-sections button { padding: 3px 8px; font-size: 11px; color: #d4d4d8; }
</style>
<script>
(() => {
  const W = ${width}, H = ${height};
  const ZONES = ${JSON.stringify(SAFE_ZONES)};
  const hud = document.createElement('div');
  hud.id = 'pv-hud';
  hud.innerHTML = '<div id="pv-row"><button id="pv-play">Play</button><button id="pv-prev" title="Previous frame">&lt;</button><button id="pv-next" title="Next frame">&gt;</button><input id="pv-scrub" type="range" min="0" max="1" step="0.001" value="0"><span id="pv-time">0.00s / 0.00s</span><select id="pv-rate"><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.5">1.5x</option></select><select id="pv-zone"><option value="">Safe: Off</option><option value="tiktok">TikTok</option><option value="reels">Reels</option><option value="shorts">Shorts</option><option value="title">Title-safe</option></select></div><div id="pv-sections"></div>';
  const safeEl = document.createElement('div');
  safeEl.id = 'pv-safe';
  document.documentElement.appendChild(safeEl);
  document.documentElement.appendChild(hud);

  const fit = () => {
    const scale = Math.min((window.innerWidth - 32) / W, (window.innerHeight - 100) / H, 1);
    document.body.style.transform = 'translate(-50%, -50%) scale(' + scale + ')';
    const r = document.body.getBoundingClientRect();
    Object.assign(safeEl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  };
  window.addEventListener('resize', fit);
  fit();

  const playBtn = hud.querySelector('#pv-play');
  const scrub = hud.querySelector('#pv-scrub');
  const timeEl = hud.querySelector('#pv-time');
  const rateEl = hud.querySelector('#pv-rate');
  const zoneEl = hud.querySelector('#pv-zone');
  const secEl = hud.querySelector('#pv-sections');

  let playing = false, cur = 0, lastTs = 0, seeking = false;
  const drawSafe = () => {
    const z = ZONES[zoneEl.value];
    if (!z) { safeEl.style.display = 'none'; return; }
    safeEl.style.display = 'block';
    const pct = (n) => (n * 100).toFixed(1) + '%';
    safeEl.innerHTML =
      '<div class="pv-band" style="left:0;right:0;top:0;height:' + pct(z.top) + '"></div>' +
      '<div class="pv-band" style="left:0;right:0;bottom:0;height:' + pct(z.bottom) + '"></div>' +
      '<div class="pv-band" style="left:0;top:' + pct(z.top) + ';bottom:' + pct(z.bottom) + ';width:' + pct(z.left) + '"></div>' +
      '<div class="pv-band" style="right:0;top:' + pct(z.top) + ';bottom:' + pct(z.bottom) + ';width:' + pct(z.right) + '"></div>' +
      '<div class="pv-box" style="left:' + pct(z.left) + ';right:' + pct(z.right) + ';top:' + pct(z.top) + ';bottom:' + pct(z.bottom) + '"></div>';
  };
  zoneEl.addEventListener('change', drawSafe);

  const waitReady = setInterval(() => {
    if (!window.film?.ready) return;
    clearInterval(waitReady);
    fit();
    const dur = window.film.duration || 1;
    scrub.max = String(dur);
    for (const s of window.film.sections || []) {
      const btn = document.createElement('button');
      btn.textContent = s.id + ' (' + s.from.toFixed(1) + 's)';
      btn.onclick = () => go(s.from);
      secEl.appendChild(btn);
    }
    const go = async (t) => {
      cur = Math.min(Math.max(t, 0), dur);
      scrub.value = String(cur);
      timeEl.textContent = cur.toFixed(2) + 's / ' + dur.toFixed(2) + 's (f' + Math.round(cur * 60) + ')';
      if (seeking) return;
      seeking = true;
      await window.film.seek(cur);
      seeking = false;
    };
    const tick = (ts) => {
      if (playing) {
        const dt = lastTs ? ((ts - lastTs) / 1000) * Number(rateEl.value) : 0;
        lastTs = ts;
        const next = cur + dt;
        go(next >= dur ? 0 : next);
      } else { lastTs = 0; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const toggle = () => { playing = !playing; playBtn.textContent = playing ? 'Pause' : 'Play'; };
    playBtn.onclick = toggle;
    hud.querySelector('#pv-prev').onclick = () => { playing = false; playBtn.textContent = 'Play'; go(cur - 1 / 60); };
    hud.querySelector('#pv-next').onclick = () => { playing = false; playBtn.textContent = 'Play'; go(cur + 1 / 60); };
    scrub.oninput = () => { playing = false; playBtn.textContent = 'Play'; go(Number(scrub.value)); };
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); playing = false; playBtn.textContent = 'Play'; go(cur - (e.shiftKey ? 0.5 : 1 / 60)); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); playing = false; playBtn.textContent = 'Play'; go(cur + (e.shiftKey ? 0.5 : 1 / 60)); }
    });
    go(0);
  }, 30);
})();
</script>`

	await writeFile(out, built.replace(/<\/body>/i, `</body>${hud}`))
	console.log(`${out}\nOpen in Chrome to scrub, step frames (Left/Right), play (Space), and check safe zones.`)
}

let cachedGpuEncoder: Promise<string | null> | null = null

/** Probes for a working hardware H.264 encoder once per process (VideoToolbox, NVENC, VAAPI, QSV). */
async function detectGpuEncoder(): Promise<string | null> {
	cachedGpuEncoder ??= (async () => {
		const encoders = await $`ffmpeg -hide_banner -encoders`.nothrow().quiet().text()
		const candidates: { name: string; pre?: string[]; post?: string[] }[] =
			process.platform === 'darwin'
				? [{ name: 'h264_videotoolbox' }]
				: [
						{ name: 'h264_nvenc', post: ['-preset', 'p4'] },
						{ name: 'h264_vaapi', pre: ['-vaapi_device', '/dev/dri/renderD128'], post: ['-vf', 'format=nv12,hwupload'] },
						{ name: 'h264_qsv' }
					]
		for (const candidate of candidates) {
			if (!encoders.includes(candidate.name)) continue
			const proc = Bun.spawn(
				[
					'ffmpeg',
					'-v',
					'error',
					'-y',
					...(candidate.pre ?? []),
					'-f',
					'lavfi',
					'-i',
					'testsrc2=size=128x128:rate=30',
					'-frames:v',
					'1',
					'-c:v',
					candidate.name,
					...(candidate.post ?? []),
					'-f',
					'null',
					'-'
				],
				{ stdout: 'ignore', stderr: 'ignore' }
			)
			if ((await proc.exited) === 0) return candidate.name
		}
		return null
	})()
	return cachedGpuEncoder
}

/** Builds per-chunk ffmpeg encoding arguments with bounded thread count and optional hardware encoding. */
function chunkEncodeArgs({
	draft,
	preset,
	hw,
	threads,
	gpu,
	width,
	height,
	resize
}: {
	draft: boolean
	preset?: string
	hw: boolean
	threads: number
	gpu: string | null
	width: number
	height: number
	resize: boolean
}) {
	const vf = scaleTo(width, height, resize)
	if (gpu && (hw || (draft && !preset))) {
		if (gpu === 'h264_videotoolbox') {
			return { pre: [] as string[], vf, codec: ['-c:v', gpu, '-b:v', draft ? '6M' : '24M', '-pix_fmt', 'yuv420p', ...COLOR] }
		}
		if (gpu === 'h264_nvenc') {
			return { pre: [] as string[], vf, codec: ['-c:v', gpu, '-preset', draft ? 'p1' : 'p5', '-cq', draft ? '24' : '16', '-pix_fmt', 'yuv420p', ...COLOR] }
		}
		if (gpu === 'h264_vaapi') {
			return { pre: ['-vaapi_device', '/dev/dri/renderD128'], vf: `${vf},format=nv12,hwupload`, codec: ['-c:v', gpu, '-qp', draft ? '24' : '16', ...COLOR] }
		}
		if (gpu === 'h264_qsv') {
			return { pre: [] as string[], vf, codec: ['-c:v', gpu, '-global_quality', draft ? '24' : '16', '-pix_fmt', 'yuv420p', ...COLOR] }
		}
	}
	const codec = draft && !preset ? DRAFT_ENCODE : preset ? ['-c:v', 'libx264', '-preset', preset, '-crf', draft ? '23' : '14', '-pix_fmt', 'yuv420p', ...COLOR] : ENCODE
	return { pre: [] as string[], vf, codec: [...codec, '-threads', String(threads)] }
}

/**
 * Marks frames that are byte-identical to their immediate predecessor, so the renderer reuses the
 * previous JPEG instead of asking Chrome to re-rasterize static holds. Leaves a 1-frame safety
 * cushion after every tween and cut so endings never freeze early.
 */
function buildStaticFrameSet(activity: { eligible: boolean; spans: [number, number][]; cuts: number[] }, fps: number, totalFrames: number) {
	const duplicate = new Uint8Array(totalFrames)
	if (!activity.eligible) return duplicate
	const eps = 1e-4
	for (let frame = 1; frame < totalFrames; frame++) {
		const prev = (frame - 1) / fps
		const t = frame / fps
		let active = false
		for (const [start, end] of activity.spans) {
			if (prev <= end + eps && t >= start - eps) {
				active = true
				break
			}
		}
		if (active) continue
		for (const cut of activity.cuts) {
			if (cut >= prev - eps && cut <= t + eps) {
				active = true
				break
			}
		}
		if (!active) duplicate[frame] = 1
	}
	return duplicate
}

/**
 * The `frameTimeTicks` to start BeginFrame capture from, in ms on Chrome's monotonic clock.
 * Chrome only draws a frame later than the last one it drew, and a frame sent without a time
 * is stamped with that clock (about the machine's uptime), so every frame, the probe
 * included, is timed from a minute past it. `os.uptime` counts time asleep too, so it is never
 * behind Chrome's clock.
 */
function beginFrameStart(uptimeSeconds = uptime()) {
	return Math.ceil(uptimeSeconds * 1000) + 60_000
}

/** Tests once whether `HeadlessExperimental.beginFrame` returns a JPEG at the expected pixel width, drawing at `frameTimeTicks`. */
async function probeBeginFrame(
	cdp: { send(method: string, params?: Record<string, unknown>): Promise<{ screenshotData?: string }> },
	size: { width: number; height: number },
	scale: number,
	quality: number,
	frameTimeTicks: number
) {
	try {
		const result = await Promise.race([
			cdp.send('HeadlessExperimental.beginFrame', { frameTimeTicks, screenshot: { format: 'jpeg', quality, optimizeForSpeed: true } }),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
		])
		if (!result?.screenshotData) return false
		return jpegWidth(Buffer.from(result.screenshotData, 'base64')) === size.width * scale
	} catch {
		return false
	}
}

/**
 * Picks the capture mode and the first browser to draw with. BeginFrame is used only when the
 * first browser was started with `BEGINFRAME_ARGS` and the probe gets a picture back. Otherwise
 * that browser is closed and opened again without them: its compositor draws only when sent a
 * BeginFrame, so `Page.captureScreenshot` on it never returns.
 */
async function chooseCapture<T extends { beginFrame: boolean; browser: { close(): Promise<void> } }>(first: T, probe: (opened: T) => Promise<boolean>, reopen: () => Promise<T>) {
	if (!first.beginFrame) return { first, useBeginFrame: false }
	if (await probe(first)) return { first, useBeginFrame: true }
	await first.browser.close()
	return { first: await reopen(), useBeginFrame: false }
}

/**
 * The frames that travel far enough to blur, with how many exposures each needs: the picture
 * moves on by `travel` pixels a frame, and the shutter is open for `shutter` degrees of 360 of it.
 */
function planBlur(travels: [number, number][], shutter: number, height: number) {
	const unit = height / 1080
	return new Map(
		travels.flatMap(([frame, travel]) => {
			const smear = (travel / unit) * (shutter / 360)
			// Under about 9 px nobody sees it at 60 fps; exposures much over 7 px apart show as steps.
			return smear < 9 ? [] : [[frame, Math.min(16, Math.max(3, Math.ceil(smear / 7)))] as const]
		})
	)
}

/**
 * Draws the blurred frames into `dir`, each as the mean of its exposures. At the film's own size:
 * the blur hides what twice the pixels would add, at a quarter of the cost.
 */
async function drawBlur(prep: PreparedComposition, frames: Map<number, number>, { fps, shutter, dir, workers, cuts }: { fps: number; shutter: number; dir: string; workers: number; cuts: number[] }) {
	await mkdir(dir, { recursive: true })
	// Neighbours with as many exposures share an encoder, a few at a time, so no browser is left
	// with one long run at the end; the longest go first.
	const runs: { frames: number[]; exposures: number }[] = []
	for (const [frame, exposures] of [...frames].sort(([a], [b]) => a - b)) {
		const run = runs.at(-1)
		if (run && run.frames.at(-1) === frame - 1 && run.exposures === exposures && run.frames.length * exposures < 32) run.frames.push(frame)
		else runs.push({ frames: [frame], exposures })
	}
	const queue = runs.sort((a, b) => b.frames.length * b.exposures - a.frames.length * a.exposures)
	await Promise.all(
		Array.from({ length: Math.min(workers, runs.length) }, async () => {
			const { browser, page } = await openPrepared(prep, 1)
			try {
				const cdp = await page.context().newCDPSession(page)
				for (let run = queue.shift(); run; run = queue.shift()) {
					const { exposures } = run
					const mixer = Bun.spawn(
						['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', '-', '-vf', `tmix=frames=${exposures},select='not(mod(n+1,${exposures}))'`, '-fps_mode', 'passthrough', '-q:v', '2', '-start_number', String(run.frames[0]), join(dir, '%06d.jpg')],
						{ stdin: 'pipe' }
					)
					for (const frame of run.frames) {
						const t = frame / fps
						for (let i = 0; i < exposures; i++) {
							let at = t + ((i + 0.5) / exposures - 0.5) * (shutter / 360 / fps)
							// Both sides of a hard cut never share a frame.
							const cut = cuts.find((time) => (at < time) !== (t < time))
							if (cut !== undefined) at = t
							await seekFast(page, Math.max(0, at), prep.footage)
							const { data } = (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 92, optimizeForSpeed: true, captureBeyondViewport: false })) as { data: string }
							mixer.stdin.write(Buffer.from(data, 'base64'))
						}
						await mixer.stdin.flush()
					}
					mixer.stdin.end()
					if ((await mixer.exited) !== 0) throw new Error(`blurring frames ${run.frames[0]}-${run.frames.at(-1)} failed`)
				}
			} finally {
				await browser.close()
			}
		})
	)
}

/** How long one render browser may go without finishing a frame before the render fails. */
const FRAME_TIMEOUT_MS = 60_000

/**
 * Fails a render whose browsers stop drawing. Each worker sets `doing` before a step and calls
 * `progress` after each frame; `stalled` rejects once a worker that has not `finish`ed goes
 * `limitMs` without progress, naming what it was doing. A capture call that never returns then
 * ends the render with a reason instead of leaving it idle until something kills it.
 */
function frameWatchdog(workers: number, limitMs = FRAME_TIMEOUT_MS, checkEvery = Math.min(5000, limitMs / 4)) {
	const status = Array.from({ length: workers }, () => ({ last: Date.now(), doing: 'opening its browser', finished: false }))
	let timer: ReturnType<typeof setInterval> | undefined
	const stalled = new Promise<never>((_, reject) => {
		timer = setInterval(() => {
			const stuck = status.findIndex((worker) => !worker.finished && Date.now() - worker.last > limitMs)
			if (stuck < 0) return
			clearInterval(timer)
			const { doing } = status[stuck]
			const hint = doing.includes('BeginFrame') ? '; render with --no-beginframe (or PV_BEGINFRAME=0) to capture with screenshots instead' : ''
			reject(new Error(`no frame finished in ${round(limitMs / 1000)}s: browser ${stuck + 1} is stuck on ${doing}${hint}`))
		}, checkEvery)
	})
	stalled.catch(() => {})
	return {
		stalled,
		doing: (worker: number, what: string) => void (status[worker].doing = what),
		progress: (worker: number) => void (status[worker].last = Date.now()),
		finish: (worker: number) => void (status[worker].finished = true),
		stop: () => clearInterval(timer)
	}
}

/** Settles as `promise` does, or rejects with `error()` once it has taken `ms`. */
async function within<T>(promise: Promise<T>, ms: number, error: () => Error) {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(error()), ms)))])
	} finally {
		clearTimeout(timer)
	}
}

/** How long one `HeadlessExperimental.beginFrame` call may take before the frame is redrawn with screenshots. */
const BEGINFRAME_TIMEOUT_MS = 10_000

/**
 * `HeadlessExperimental.beginFrame` drew nothing or never answered, which some Chromium builds
 * do once a `<video>` is on screen, though the probe passed.
 */
class BeginFrameFailed extends Error {
	constructor(readonly frame: number, what: string) {
		super(`BeginFrame ${what} on frame ${frame}`)
	}
}

/**
 * Makes this process the one that renders into `dir`: an older render of the same film still
 * running is stopped first, as both would write the same files. Nothing else is touched, so
 * nobody has to go looking for processes to kill. Returns what to call when done.
 */
async function claimRender(dir: string) {
	const file = join(dir, 'render.pid')
	const running = Number(existsSync(file) ? await readFile(file, 'utf8') : 0)
	const alive = () => {
		try {
			return running > 0 && running !== process.pid && process.kill(running, 0)
		} catch {
			return false
		}
	}
	// A number left behind by a crash may belong to something else by now.
	const ours = alive() && /video\.ts\s+render/.test(await $`ps -o args= -p ${running}`.nothrow().quiet().text())
	if (ours) {
		console.log(`stopping the render of this film that is still running (process ${running})`)
		process.kill(running, 'SIGTERM')
		for (let waited = 0; alive() && waited < 5000; waited += 100) await Bun.sleep(100)
		if (alive()) process.kill(running, 'SIGKILL')
	}
	await writeFile(file, String(process.pid))
	return async () => {
		if (existsSync(file) && Number(await readFile(file, 'utf8')) === process.pid) await rm(file, { force: true })
	}
}

/**
 * Renders a composition frame by frame into `<part>/video.mp4` with its audio: narration
 * from `<part>.json`, the music and sound cues it declares. `render <part>.html [--draft]
 * [--from 9 --to 12.5] [--fps 60] [--scale 2] [--shutter 180] [--workers N] [--preset fast] [--hw]
 * [--audio-only] [--no-beginframe]`.
 * Frames are drawn at `--scale` times the pixels and scaled down, so text and footage stay
 * crisp and a large clip shown small does not shimmer. Frames in which a camera or a hand-over
 * travels fast get the motion blur of a `--shutter` that is open half of each frame (180 degrees,
 * 0 for none). `--draft` is 30 fps at scale 1, without blur, with ultrafast encoding for quick
 * pacing checks. The film is drawn in half-second chunks kept in
 * `<part>/chunks/`, by several browsers at once, while audio mixes in parallel; static hold
 * frames reuse the previous JPEG directly without re-rasterizing Chrome. Frames are captured
 * with BeginFrame when it works and with screenshots otherwise; `--no-beginframe` or
 * `PV_BEGINFRAME=0` skips BeginFrame, and a chunk where it draws nothing or stops answering
 * is redrawn with screenshots. A browser that finishes no frame for a minute fails the render.
 * Started again while an earlier render of the same film runs, it replaces that one.
 */
async function render(htmlFile: string, ...rest: string[]) {
	const dir = htmlFile.replace(/\.html$/, '')
	await mkdir(dir, { recursive: true })
	const release = await claimRender(dir)
	// Stopped by a newer render, or by hand: end at once, browsers included.
	process.once('SIGTERM', () => setTimeout(() => process.exit(143), 1500))
	try {
		await renderFilm(htmlFile, ...rest)
	} finally {
		await release()
	}
}

async function renderFilm(htmlFile: string, ...rest: string[]) {
	const { values } = parseArgs({
		args: rest,
		options: {
			fps: { type: 'string' },
			scale: { type: 'string' },
			workers: { type: 'string' },
			preset: { type: 'string' },
			hw: { type: 'boolean' },
			draft: { type: 'boolean' },
			from: { type: 'string' },
			to: { type: 'string' },
			'audio-only': { type: 'boolean' },
			'no-beginframe': { type: 'boolean' },
			shutter: { type: 'string' }
		}
	})
	const draft = Boolean(values.draft)
	const fps = Number(values.fps ?? (draft ? 30 : 60))
	const scale = Number(values.scale ?? (draft ? 1 : 2))
	const quality = draft ? 82 : 92
	const shutter = Number(values.shutter ?? (draft ? 0 : 180))
	const dir = htmlFile.replace(/\.html$/, '')
	await mkdir(dir, { recursive: true })

	const prep = await prepareComposition(htmlFile, { renderMode: { draft, scale, fps } })
	const wantBeginFrame = !values['no-beginframe'] && process.env.PV_BEGINFRAME !== '0'
	const opened = await openPrepared(prep, scale, { beginFrame: wantBeginFrame })
	const { film, size } = opened
	const silent = join(dir, 'frames.mp4')
	const chunkDir = join(dir, 'chunks')
	const manifestFile = join(chunkDir, 'manifest.json')
	type Manifest = { shape: string; sources: string[] }
	const previous: Manifest | null = existsSync(manifestFile) ? await Bun.file(manifestFile).json() : null
	const mixedNote = (sources: string[]) => (new Set(sources).size > 1 ? 'mixed: some chunks were drawn from an earlier version of the composition' : '')

	if (values['audio-only']) {
		await opened.browser.close()
		if (!existsSync(silent)) throw new Error(`${silent} is missing: render once without --audio-only`)
		return mux(silent, await mixAudio(htmlFile, film), join(dir, 'video.mp4'), mixedNote(previous?.sources ?? []))
	}

	const frames = Math.round(film.duration * fps)
	const chunkFrames = Math.max(1, Math.round(fps * CHUNK_SECONDS))
	const count = Math.ceil(frames / chunkFrames)
	const shape = JSON.stringify({ fps, scale, shutter, ...size, frames, chunkFrames })
	const ranged = values.from !== undefined || values.to !== undefined
	if (ranged && previous?.shape !== shape) {
		await opened.browser.close()
		throw new Error('--from and --to redraw part of the last render, and there is none with this length, --fps and --scale: render the film whole once, with the same flags')
	}
	const from = Math.max(0, Math.floor((Number(values.from ?? 0) * fps) / chunkFrames))
	const to = Math.min(count, Math.ceil((Number(values.to ?? film.duration) * fps) / chunkFrames))
	const wanted = Array.from({ length: count }, (_, index) => index).filter((index) => !ranged || (index >= from && index < to))
	const sources = ranged && previous ? previous.sources : Array.from({ length: count }, () => film.source)
	if (!ranged) await rm(chunkDir, { recursive: true, force: true })
	await mkdir(chunkDir, { recursive: true })
	const chunkFile = (index: number) => join(chunkDir, `${String(index).padStart(4, '0')}.mp4`)

	const [activity, gpu] = await Promise.all([
		opened.page.evaluate(() => (window as unknown as { Film?: { activeSpans?(): { eligible: boolean; spans: [number, number][]; cuts: number[] } } }).Film?.activeSpans?.() ?? { eligible: false, spans: [], cuts: [] }),
		values.hw || draft ? detectGpuEncoder() : Promise.resolve(null)
	])
	const staticFrames = buildStaticFrameSet(activity, fps, frames)

	const spoken = await opened.page.evaluate(() => {
		let offset = 0
		return ((window as unknown as { TIMING?: { dur: number; words?: { text: string; start: number }[] }[] }).TIMING ?? []).flatMap((scene) => {
			const words = (scene.words ?? []).map(({ text, start }) => ({ text, start: offset + start }))
			offset += scene.dur
			return words
		})
	})
	await writeFile(join(dir, 'timeline.json'), JSON.stringify({ duration: film.duration, sections: film.sections, cues: film.cues.map(({ t, sound }) => ({ t, sound })), words: spoken } satisfies FilmTimeline))

	// Start audio mixing in parallel with browser launches and frame capture so audio work hides
	// behind rendering; attach rejection handling immediately so an early frame error never leaks it.
	const audioPromise = mixAudio(htmlFile, film)
	audioPromise.catch(() => {})

	// Check once whether atomic BeginFrame capture works on this Playwright Chromium build;
	// otherwise fall back to Page.captureScreenshot with a calibrated device clip.
	const frameStart = beginFrameStart()
	const { first, useBeginFrame } = await chooseCapture(
		opened,
		async ({ page }) => probeBeginFrame(await page.context().newCDPSession(page), size, scale, quality, frameStart),
		() => openPrepared(prep, scale)
	)
	if (wantBeginFrame && !useBeginFrame) console.warn('BeginFrame capture does not work in this browser; capturing with screenshots')
	const firstCdp = await first.page.context().newCDPSession(first.page)
	// Measured once, from the first browser drawing without BeginFrame.
	let clip = useBeginFrame ? undefined : deviceClip(first.page, size, scale)
	await clip

	const workers = Math.max(1, Math.min(Number(values.workers ?? defaultWorkers()), wanted.length))
	const threads = Math.max(1, Math.min(4, Math.floor(availableParallelism() / workers)))
	const encode = chunkEncodeArgs({ draft, preset: values.preset, hw: Boolean(values.hw), threads, gpu, width: size.width, height: size.height, resize: scale !== 1 })

	// Fast moves are exposed first, while the audio mixes; the loop below picks their pictures up.
	const blurDir = join(dir, 'blur')
	await rm(blurDir, { recursive: true, force: true })
	const inWanted = new Set(wanted)
	const travels = shutter > 0 ? await first.page.evaluate((rate: number) => (window as unknown as { Film: { travels(fps: number): [number, number][] } }).Film.travels(rate), fps) : []
	const blurred = planBlur(travels.filter(([frame]) => frame < frames && inWanted.has(Math.floor(frame / chunkFrames))), shutter, Math.min(size.width, size.height))
	const exposing = Date.now()
	if (blurred.size > 0) await drawBlur(prep, blurred, { fps, shutter, dir: blurDir, workers, cuts: film.sections.filter((section) => !section.dur && section.from > 0).map((section) => section.from) })
	const exposed = round((Date.now() - exposing) / 1000)

	// The first browser is open already; the others load the same prepared composition in parallel.
	const pages = [first, ...(await Promise.all(Array.from({ length: workers - 1 }, () => openPrepared(prep, scale, { beginFrame: useBeginFrame }))))]

	const started = Date.now()
	const total = wanted.reduce((sum, index) => sum + Math.min(chunkFrames, frames - index * chunkFrames), 0)
	let done = 0
	let reused = 0
	let beginFrameFailed = false
	const browsers = pages.map(({ browser }) => browser)
	const watchdog = frameWatchdog(workers)
	// A page stuck in a capture call may never answer a polite close, so each browser gets a few seconds.
	const close = (browser: { close(): Promise<void> }) => Promise.race([browser.close().catch(() => {}), Bun.sleep(5000)])
	// Each browser takes the next chunk until none is left, so a heavy stretch never holds one back.
	const queue = [...wanted]
	const drawing = Promise.all(
		pages.map(async ({ page: firstPage }, workerIndex) => {
			let page = firstPage
			let cdp = workerIndex === 0 ? firstCdp : await page.context().newCDPSession(page)
			let beginFrame = useBeginFrame
			// Once BeginFrame draws nothing or stops answering, this browser is swapped for one without it, where screenshots work.
			const leaveBeginFrame = async () => {
				beginFrame = false
				watchdog.doing(workerIndex, 'opening a browser without BeginFrame')
				await close(browsers[workerIndex])
				const reopened = await openPrepared(prep, scale)
				browsers[workerIndex] = reopened.browser
				page = reopened.page
				clip ??= deviceClip(page, size, scale)
				cdp = await page.context().newCDPSession(page)
				watchdog.progress(workerIndex)
			}
			// The first frame is later than the probe, or Chrome keeps answering with the picture it drew then.
			let beginTime = frameStart
			for (let index = queue.shift(); index !== undefined; index = queue.shift()) {
				if (beginFrame && beginFrameFailed) await leaveBeginFrame()
				const draftFile = `${chunkFile(index)}.part`
				const encoder = Bun.spawn(
					['ffmpeg', '-v', 'error', '-y', ...encode.pre, '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-', '-vf', encode.vf, ...encode.codec, '-r', String(fps), '-f', 'mp4', draftFile],
					{ stdin: 'pipe' }
				)
				let lastJpeg: Buffer | null = null
				let drawnHere = 0
				let reusedHere = 0
				const startFrame = index * chunkFrames
				const endFrame = Math.min((index + 1) * chunkFrames, frames)
				try {
					for (let frame = startFrame; frame < endFrame; frame++) {
						let jpeg: Buffer
						if (blurred.has(frame)) {
							jpeg = await readFile(join(blurDir, `${String(frame).padStart(6, '0')}.jpg`))
							lastJpeg = null
						} else if (lastJpeg && staticFrames[frame]) {
							jpeg = lastJpeg
							reusedHere++
						} else {
							const mode = beginFrame ? 'BeginFrame' : 'Page.captureScreenshot'
							watchdog.doing(workerIndex, `frame ${frame} of chunk ${index}, seeking the film (capture mode ${mode})`)
							await seekFast(page, frame / fps, prep.footage)
							watchdog.doing(workerIndex, `frame ${frame} of chunk ${index}, capturing with ${mode}`)
							if (beginFrame) {
								beginTime += 1000 / fps
								const res = (await within(
									cdp.send('HeadlessExperimental.beginFrame', {
										frameTimeTicks: beginTime,
										interval: 1000 / fps,
										screenshot: { format: 'jpeg', quality, optimizeForSpeed: true }
									}),
									BEGINFRAME_TIMEOUT_MS,
									() => new BeginFrameFailed(frame, `did not answer in ${BEGINFRAME_TIMEOUT_MS / 1000}s`)
								)) as { screenshotData?: string }
								if (!res.screenshotData) throw new BeginFrameFailed(frame, 'drew nothing')
								jpeg = Buffer.from(res.screenshotData, 'base64')
							} else {
								const region = await clip
								const { data } = await cdp.send('Page.captureScreenshot', {
									format: 'jpeg',
									quality,
									optimizeForSpeed: true,
									fromSurface: true,
									captureBeyondViewport: false,
									...(region && { clip: region })
								})
								jpeg = Buffer.from(data, 'base64')
							}
							lastJpeg = jpeg
						}
						encoder.stdin.write(jpeg)
						await encoder.stdin.flush()
						drawnHere++
						watchdog.progress(workerIndex)
						if (++done % (fps * 5) === 0) console.log(`frame ${done}/${total}, about ${Math.max(1, Math.round(((Date.now() - started) / done) * (total - done) / 1000))}s left`)
					}
				} catch (error) {
					if (!(error instanceof BeginFrameFailed)) throw error
					// SIGKILL: an ffmpeg still waiting for its first picture ignores SIGTERM, and this part is thrown away.
					encoder.kill('SIGKILL')
					await encoder.exited
					await rm(draftFile, { force: true })
					done -= drawnHere
					reusedHere = 0
					if (!beginFrameFailed) console.warn(`${error.message} (chunk ${index}); redrawing that chunk and the rest with screenshots`)
					beginFrameFailed = true
					await leaveBeginFrame()
					queue.unshift(index)
					continue
				} finally {
					reused += reusedHere
				}
				encoder.stdin.end()
				if ((await encoder.exited) !== 0) throw new Error(`encoding chunk ${index} failed`)
				await rename(draftFile, chunkFile(index))
				sources[index] = film.source
			}
			watchdog.finish(workerIndex)
			await browsers[workerIndex].close()
		})
	)
	try {
		await Promise.race([drawing, watchdog.stalled])
	} catch (error) {
		await Promise.all(browsers.map(close))
		throw error
	} finally {
		watchdog.stop()
	}
	await writeFile(manifestFile, JSON.stringify({ shape, sources } satisfies Manifest))
	await rm(blurDir, { recursive: true, force: true })

	const list = join(chunkDir, 'chunks.txt')
	await writeFile(list, Array.from({ length: count }, (_, index) => `file '${basename(chunkFile(index))}'`).join('\n'))
	await $`ffmpeg -v error -y -f concat -safe 0 -i ${list} -c copy ${silent}`
	const stretch = ranged ? ` for ${round((from * chunkFrames) / fps)}-${round(Math.min(to * chunkFrames, frames) / fps)}s` : ''
	const dedup = `${reused > 0 ? `, ${reused} static frames reused` : ''}${blurred.size > 0 ? `, ${blurred.size} fast frames blurred in ${exposed}s` : ''}`
	const mode = useBeginFrame ? (beginFrameFailed ? ', beginFrame until it failed, then screenshots' : ', beginFrame') : ''
	console.log(`rendered ${total} frames${stretch} in ${round((Date.now() - started) / 1000)}s with ${workers} ${workers === 1 ? 'browser' : 'browsers'}${mode}${dedup}, ${size.width * scale}x${size.height * scale} scaled to ${size.width}x${size.height} at ${fps} fps`)
	const mixed = mixedNote(sources)
	if (mixed) console.warn('this render mixes chunks from more than one version of the composition: render it whole (no --from/--to) before delivering')

	await mux(silent, await audioPromise, join(dir, 'video.mp4'), mixed)
	await prep.footage.trim()
}

/**
 * The screenshot region that returns `scale` device pixels per CSS pixel, or none when a plain
 * screenshot already does (a browser drawing at that scale itself). Chrome builds differ in
 * whether a clip counts in CSS or device pixels, so test frames decide: without this, a 2x
 * render can silently come out at 1x.
 */
async function deviceClip(page: { context(): { newCDPSession(page: unknown): Promise<{ send(method: string, params: unknown): Promise<{ data: string }> }> } }, size: { width: number; height: number }, scale: number) {
	const cdp = await page.context().newCDPSession(page)
	const width = async (clip?: object) => jpegWidth(Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 50, ...(clip && { clip }) })).data, 'base64'))
	if ((await width()) === size.width * scale) return undefined
	const clip = { x: 0, y: 0, ...size, scale: 1 }
	const got = await width(clip)
	return { ...clip, scale: got > 0 ? (size.width * scale) / got : scale }
}

/** The pixel width of a JPEG, read from its frame header. */
function jpegWidth(data: Buffer) {
	for (let at = 2; at + 9 < data.length; ) {
		if (data[at] !== 0xff) return 0
		const marker = data[at + 1]
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return data.readUInt16BE(at + 7)
		at += 2 + data.readUInt16BE(at + 2)
	}
	return 0
}

/** Joins picture and encoded sound into the part's video; `comment` travels in the file for `check` to read. */
async function mux(video: string, audio: string, out: string, comment = '') {
	// What `check` and `stills` drew from the video this replaces would only mislead.
	const base = basename(out).replace(/\.[^.]+$/, '.stills')
	for (const old of await readdir(dirname(out))) if (old === base || (old.startsWith(base) && old.endsWith('.png'))) await rm(join(dirname(out), old), { recursive: true, force: true })
	await $`ffmpeg -v error -y -i ${video} -i ${audio} -map 0:v -map 1:a -c copy -shortest -metadata comment=${comment} -movflags +faststart ${out}`
	console.log(out)
}

/** Turns the frames `live.mjs` captured into `<part>/video.mp4` with the narration. */
async function live(partFile: string) {
	const dir = partDir(partFile)
	const timing = await readTiming(dir)
	const { frames, scenes, cuts = [], marks = [], scale = 1, size = SIZE }: Recording = await Bun.file(join(dir, 'recording.json')).json()

	const recordedIds = scenes.map((scene) => scene.id)
	const timingIds = timing.map((scene) => scene.id)
	if (recordedIds.join() !== timingIds.join()) {
		throw new Error(`recorded scenes [${recordedIds}] do not match the script [${timingIds}]`)
	}
	if (frames.length === 0) throw new Error('the recording has no frames')

	// The video keeps only time inside scenes, minus the cuts; waits between scenes drop out.
	const kept = scenes.map((scene) => withoutCuts(scene.start, scene.end, cuts))
	const durations = kept.map((intervals) => intervals.reduce((sum, [from, to]) => sum + to - from, 0))

	const narration = await buildNarration(dir, timing, durations)
	if (timing.some((scene) => scene.words?.length)) await writeCaptions(dir, timing, durations, 'over the recorded scene lengths')
	const out = join(dir, 'video.mp4')
	const total = durations.reduce((sum, seconds) => sum + seconds, 0)
	// The video keeps the recorded density (3840x2160 at scale 2), so crops stay sharp;
	// `concat` scales parts to the film size.
	const width = Math.round((size.width * scale) / 2) * 2
	const height = Math.round((size.height * scale) / 2) * 2
	const [frameWidth] = (await $`ffprobe -v error -show_entries stream=width,height -of csv=p=0 ${join(dir, 'frames', frames[0].file)}`.text()).trim().split(',').map(Number)
	if (frameWidth < width) console.warn(`frames are ${frameWidth} pixels wide, not ${width}: the footage is enlarged and will look soft`)

	// One recorded frame per 1/60 s of video, piped in order: a frame is stored only when the page
	// changed, so each holds until the next. Not the concat demuxer, which puts every image on a
	// 1/25 s clock and turns a 60 fps scroll into 25 fps steps.
	const intervals = kept.flat()
	console.log(`writing ${round(total)}s of ${width}x${height} video`)
	const encoder = Bun.spawn(
		['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-', '-i', narration, '-t', String(total), '-map', '0:v', '-map', '1:a',
			'-vf', `${scaleTo(width, height)}:force_original_aspect_ratio=decrease,pad=${width}:${height}:-1:-1:color=black`,
			'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-g', String(FPS / 2), '-pix_fmt', 'yuv420p', ...COLOR, '-c:a', 'aac', '-b:a', '160k', out],
		{ stdin: 'pipe' }
	)
	let interval = 0
	let intervalStart = 0 // video time at which `interval` begins
	let source = 0
	let cached = { file: '', data: Buffer.alloc(0) }
	for (let index = 0; index < Math.round(total * FPS); index++) {
		const videoTime = index / FPS
		while (interval < intervals.length - 1 && videoTime >= intervalStart + intervals[interval][1] - intervals[interval][0]) {
			intervalStart += intervals[interval][1] - intervals[interval][0]
			interval++
		}
		const recorded = intervals[interval][0] + videoTime - intervalStart
		// The last frame at or before that moment; a cut can jump back as well as forward.
		if (frames[source].t > recorded) source = 0
		while (source < frames.length - 1 && frames[source + 1].t <= recorded) source++
		const { file } = frames[source]
		if (cached.file !== file) cached = { file, data: await readFile(join(dir, 'frames', file)) }
		encoder.stdin.write(cached.data)
		await encoder.stdin.flush()
	}
	encoder.stdin.end()
	if ((await encoder.exited) !== 0) throw new Error('ffmpeg failed to assemble the recording')
	console.log(out)

	// Marks in video time and pixels, with a crop for each marked element (even sizes, as x264 needs).
	const videoTime = (t: number) =>
		intervals.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(t, to) - from), 0)
	const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
	const scaled = (box: Box) => ({ x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale })
	const placed: ClipMarks = {
		width,
		height,
		marks: marks.map(({ name, t, box, point }) => ({
			name,
			t: round(videoTime(t)),
			...(box && { box: scaled(box) }),
			...(point && { point: { x: point.x * scale, y: point.y * scale } })
		}))
	}
	await writeFile(join(dir, 'video.marks.json'), JSON.stringify(placed, null, 2))
	for (const { name, t, box } of placed.marks) {
		const crop = box && `  crop=${even(box.width)}:${even(box.height)}:${even(box.x)}:${even(box.y)}`
		console.log(`mark ${t.toFixed(2)}s  ${name}${crop ?? ''}`)
	}
}

/**
 * Crops a recorded part to a mark's element (`live` prints them) or an explicit `W:H:X:Y`,
 * with `--pad` video pixels around it, and writes a preview frame to check the edges. The
 * part's marks move into the crop's pixels in `<out>.marks.json`, so a composition can zoom
 * onto them. `crop <part>.json <mark|W:H:X:Y> <out.mp4> [--pad 0] [--at <seconds>]`
 */
async function crop(partFile: string, region: string, output: string, ...rest: string[]) {
	if (!partFile || !region || !output) throw new Error('usage: crop <part>.json <mark|W:H:X:Y> <out.mp4> [--pad 0] [--at 1]')
	const { values } = parseArgs({ args: rest, options: { pad: { type: 'string' }, at: { type: 'string' } } })
	const dir = partDir(partFile)
	const source = join(dir, 'video.mp4')

	const marksFile = join(dir, 'video.marks.json')
	const recorded: ClipMarks | null = existsSync(marksFile) ? await Bun.file(marksFile).json() : null
	let box = region.split(':').map(Number)
	if (box.length !== 4 || box.some(Number.isNaN)) {
		const mark = recorded?.marks.find((entry) => entry.name === region)
		if (!mark?.box) throw new Error(`no mark "${region}" with an element in ${marksFile}`)
		box = [mark.box.width, mark.box.height, mark.box.x, mark.box.y]
	}

	// Pad, keep inside the frame, and keep every number even for x264.
	const [frameWidth, frameHeight] = (await $`ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 ${source}`.text()).trim().split(',').map(Number)
	const pad = Number(values.pad ?? 0)
	const even = (value: number) => Math.round(value / 2) * 2
	const x = even(Math.max(0, box[2] - pad))
	const y = even(Math.max(0, box[3] - pad))
	const width = even(Math.min(frameWidth - x, box[0] + pad * 2))
	const height = even(Math.min(frameHeight - y, box[1] + pad * 2))
	const filter = `crop=${width}:${height}:${x}:${y}`

	await $`ffmpeg -v error -y -i ${source} -vf ${filter} -an -c:v libx264 -preset veryfast -crf 12 -g ${FPS / 2} -pix_fmt yuv420p ${COLOR} ${output}`
	if (recorded) {
		const moved: ClipMarks = {
			width,
			height,
			marks: recorded.marks.map(({ box: markBox, point, ...mark }) => ({
				...mark,
				...(markBox && { box: { ...markBox, x: markBox.x - x, y: markBox.y - y } }),
				...(point && { point: { x: point.x - x, y: point.y - y } })
			}))
		}
		await writeFile(output.replace(/\.mp4$/, '.marks.json'), JSON.stringify(moved, null, 2))
	}
	const preview = output.replace(/\.mp4$/, '') + '.preview.png'
	await $`ffmpeg -v error -y -ss ${values.at ?? '1'} -i ${output} -frames:v 1 ${preview}`
	console.log(`${output}  ${filter}\npreview: ${preview}`)
}

/** Joins parts (recorded videos or any clip, such as a logo intro) into one video. */
async function concat(output: string, ...parts: string[]) {
	if (!output || parts.length === 0) throw new Error('usage: concat <output.mp4> <part.mp4>...')

	// The joined video takes the first part's size and the highest frame rate of any part.
	const [width, height] = (await $`ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 ${parts[0]}`.text()).trim().split(',').map(Number)
	let fps = 30
	for (const part of parts) {
		const [num, den] = (await $`ffprobe -v error -select_streams v -show_entries stream=r_frame_rate -of csv=p=0 ${part}`.text()).trim().split('/').map(Number)
		fps = Math.max(fps, Math.round(num / (den || 1)))
	}

	const inputs: string[] = []
	const filters: string[] = []
	let next = 0
	for (const [index, part] of parts.entries()) {
		inputs.push('-i', part)
		const video = next++
		filters.push(
			`[${video}:v]${scaleTo(width, height)}:force_original_aspect_ratio=decrease,pad=${width}:${height}:-1:-1:color=black,fps=${fps},format=yuv420p,setsar=1[v${index}]`
		)

		// A silent clip gets a silent track of its own length so the join stays in sync.
		const hasAudio = (await $`ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 ${part}`.text()).trim()
		let audio = video
		if (!hasAudio) {
			inputs.push('-f', 'lavfi', '-t', String(await duration(part)), '-i', 'anullsrc=r=48000:cl=stereo')
			audio = next++
		}
		filters.push(`[${audio}:a]aresample=48000,aformat=channel_layouts=stereo[a${index}]`)
	}
	const joined = parts.map((_, index) => `[v${index}][a${index}]`).join('')
	filters.push(`${joined}concat=n=${parts.length}:v=1:a=1[v][a]`)

	// Title cards made by `card` carry their title; each one starts a chapter. A part's
	// `captions.vtt` beside its video moves to where the part starts in the joined film.
	const chapters: { title: string; start: number }[] = []
	const captions: { start: number; end: number; text: string }[] = []
	let at = 0
	for (const part of parts) {
		const title = (await $`ffprobe -v error -show_entries format_tags=title -of csv=p=0 ${part}`.text()).trim()
		if (title) chapters.push({ title, start: at })
		else if (at === 0) chapters.push({ title: 'Intro', start: 0 })
		const vtt = join(dirname(part), 'captions.vtt')
		if (existsSync(vtt)) captions.push(...parseVtt(await readFile(vtt, 'utf8')).map((cue) => ({ ...cue, start: round(cue.start + at), end: round(cue.end + at) })))
		at += await duration(part)
	}

	const chapterArgs: string[] = []
	if (chapters.length > 1) {
		const metadata = [';FFMETADATA1']
		for (const [index, chapter] of chapters.entries()) {
			const end = chapters[index + 1]?.start ?? at
			metadata.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${Math.round(chapter.start * 1000)}`, `END=${Math.round(end * 1000)}`, `title=${chapter.title.replace(/[=;#\\\n]/g, ' ')}`)
		}
		const file = join(tmpdir(), `${basename(output, '.mp4')}.chapters.txt`)
		await writeFile(file, `${metadata.join('\n')}\n`)
		chapterArgs.push('-f', 'ffmetadata', '-i', file, '-map_chapters', String(next))
	}

	await $`ffmpeg -v error -y ${inputs} ${chapterArgs.slice(0, 4)} -filter_complex ${filters.join(';')} -map ${'[v]'} -map ${'[a]'} ${chapterArgs.slice(4)} ${ENCODE} -c:a aac -b:a 160k -movflags +faststart ${output}`
	console.log(`${output} (${round(await duration(output))}s)`)
	if (captions.length) {
		const vtt = output.replace(/\.mp4$/, '.vtt')
		await writeFile(vtt, toVtt(captions))
		console.log(`captions: ${vtt} (${captions.length} cues)`)
	}

	if (chapters.length > 1) {
		console.log('\nYouTube chapters:')
		for (const chapter of chapters) console.log(`${timestamp(chapter.start)} ${chapter.title}`)
	}
}

/**
 * A short chapter title card in the brand's style: `card <out.mp4> <title> [--eyebrow
 * "Chapter 2"] [--style <part>.html] [--seconds 1.5]`. The title is stored in the file,
 * so `concat` turns each card into a chapter.
 */
async function card(output: string, ...rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: { eyebrow: { type: 'string' }, style: { type: 'string' }, seconds: { type: 'string' } }
	})
	const title = positionals.join(' ')
	if (!output || !title) throw new Error('usage: card <out.mp4> <title> [--eyebrow x] [--style part.html] [--seconds 1.5]')

	// Reuse the brand stylesheet of a composition, written next to it so its asset paths resolve.
	const styleSource = resolve(values.style ?? join(SKILL_DIR, 'templates/explainer.html'))
	const stylesheet = (await readFile(styleSource, 'utf8')).match(/<style>[\s\S]*?<\/style>/)?.[0] ?? ''
	const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`)
	const eyebrow = values.eyebrow ? `<div class="eyebrow">${escape(values.eyebrow)}</div>` : ''
	const html = join(dirname(styleSource), `.card-${basename(output, '.mp4')}.html`)
	await writeFile(
		html,
		`<!doctype html><html><head><meta charset="utf-8">${stylesheet}<style>.title-card{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px;text-align:center;opacity:1;visibility:visible}</style></head><body><section class="title-card">${eyebrow}<h1>${escape(title)}</h1></section></body></html>`
	)

	const browser = await launchBrowser()
	const page = await browser.newPage({ viewport: SIZE })
	await page.goto(`file://${html}`)
	const still = join(tmpdir(), `${basename(output, '.mp4')}.card.png`)
	await page.screenshot({ path: still })
	await browser.close()
	await rm(html)

	const seconds = Number(values.seconds ?? 1.5)
	const fadeOut = Math.max(seconds - 0.25, 0)
	await $`ffmpeg -v error -y -loop 1 -t ${seconds} -i ${still} -f lavfi -t ${seconds} -i anullsrc=r=48000:cl=stereo -vf scale=out_color_matrix=bt709:out_range=tv,fps=30,fade=in:d=0.25,fade=out:st=${fadeOut}:d=0.25 ${ENCODE} -c:a aac -b:a 160k -shortest -metadata title=${title} ${output}`
	console.log(output)
}

/**
 * Measures a finished video: a rhythm strip and a contact sheet beside it, how much of it moves,
 * holds (`stillStretches`, sampled at 10 fps), stray frames, judder, and loudness (integrated,
 * range, true peak, and second by second), run in parallel. `check <sound.wav>` measures one sound instead.
 */
async function check(video: string) {
	if (!video) throw new Error('usage: check <video.mp4> | check <sound.wav>')
	if (/\.(wav|mp3|aiff|m4a|flac|ogg)$/i.test(video)) return console.log(describeSound(soundCard(await readAudio(video))))

	const [seconds, size, comment, rateRaw, hasAudio] = await Promise.all([
		duration(video),
		videoSize(video),
		$`ffprobe -v error -show_entries format_tags=comment -of csv=p=0 ${video}`.nothrow().text().then((t) => t.trim()),
		$`ffprobe -v error -select_streams v -show_entries stream=r_frame_rate -of csv=p=0 ${video}`.text().then((t) => t.trim()),
		$`ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 ${video}`.text().then((t) => t.trim())
	])
	const base = video.replace(/\.[^.]+$/, '.stills')
	const [num, den] = rateRaw.split('/').map(Number)
	const rate = num / (den || 1)

	// Run frame extraction, the scan of every frame and loudness measurement concurrently.
	const every = Math.max(1, Math.round(rate / 10))
	const thumbDir = await mkdtemp(join(tmpdir(), 'pv-strip-'))
	const timelineFile = join(dirname(video), 'timeline.json')
	const [sheets, motion, page, loud] = await Promise.all([
		videoFrames(video, Array.from({ length: 24 }, (_, i) => round(((i + 0.5) * seconds) / 24)), base).then((frames) => contactSheets(frames, base, size)),
		readMotion(video, size, every, { duration: seconds, dir: thumbDir }),
		launchBrowser().then((browser) => browser.newPage()),
		hasAudio ? $`ffmpeg -hide_banner -i ${video} -vn -af ebur128=peak=true -f null -`.nothrow().quiet().then((r) => r.stderr.toString()) : Promise.resolve('')
	])

	const frozen = stillStretches(motion.samples, motion.width, motion.height, rate / every)
	const flashes = motion.flashes.map((frame) => round(frame / rate))
	const timeline: FilmTimeline | null = basename(video) === 'video.mp4' && existsSync(timelineFile) ? await Bun.file(timelineFile).json() : null
	const strip = await drawStrip(page, stripHtml({ duration: seconds, thumbs: motion.thumbs, tenths: perTenth(motion.energy, rate), holds: frozen, flashes, timeline, aspect: size.width / size.height }), `${base}-rhythm.png`)
	await page.context().browser()?.close()
	await rm(thumbDir, { recursive: true, force: true })

	console.log(`rhythm: ${strip} (height is movement, red a hold over 2.5s, yellow a stray frame; scenes, words and sounds below)`)
	console.log(`contact sheet: ${sheets.join(', ')}`)
	if (comment.startsWith('mixed')) console.log('NOT FINAL: this render mixes chunks from more than one version of the composition; render it whole (no --from/--to) before delivering')

	const total = frozen.reduce((sum, [from, to]) => sum + to - from, 0)
	const longest = frozen.toSorted((a, b) => b[1] - b[0] - (a[1] - a[0]))[0]
	const share = movingShare(motion.energy, rate)
	console.log(
		`motion: something moves ${Math.round(share * 100)}% of the time; still ${round(total)}s of ${round(seconds)}s` +
			(longest ? `, longest ${round(longest[1] - longest[0])}s at ${round(longest[0])}s` : '') +
			(share < 0.4 ? ' (a film that stands still this much plays as slides)' : '')
	)
	const holds = frozen.filter(([from, to]) => to - from > 2.0)
	if (holds.length > 0) console.log(`holds over 2.0s: ${holds.map(([from, to]) => `${round(from)}-${round(to)}s`).join(', ')}`)
	console.log(flashes.length === 0 ? 'stray frames: none' : `stray frames: ${flashes.slice(0, 12).join('s, ')}s: one frame unlike both its neighbours; look with stills --around ${flashes[0]}`)

	// Judder: at the full frame rate, a frame that repeats its predecessor while the frames on either
	// side move. A smooth scroll or zoom changes every frame; one assembled or seeked at the wrong
	// rate stalls every second or third frame, which reads as stutter.
	const { steps } = motion
	const stalls = steps.flatMap((diff, i) => (i > 0 && diff < 0.05 && steps[i - 1] > 0.6 && steps[i + 1] > 0.6 ? [i + 1] : []))
	const stretches = judderStretches(stalls)
	const span = ([from, to]: number[]) => `${round(from / rate)}-${round(to / rate)}s`
	const halfRate = stretches.filter((stretch) => stretch.gaps.every((gap) => gap % 2 === 0))
	const judder = stretches.filter((stretch) => !halfRate.includes(stretch))
	console.log(
		judder.length === 0
			? `judder: none (every moving stretch changes on every frame at ${rate} fps)`
			: `judder: uneven stalls mid-motion at ${judder.map((stretch) => `${span(stretch.frames)} (${stretch.count})`).join(', ')}; step through them frame by frame`
	)
	if (halfRate.length > 0) console.log(`half-rate footage (a ${rate / 2} fps clip, expected): ${halfRate.map((stretch) => span(stretch.frames)).join(', ')}`)

	if (!hasAudio) return console.log('loudness: no audio track')
	const summary = loud.slice(loud.lastIndexOf('Summary:'))
	const pick = (label: string) => summary.match(new RegExp(`${label}:\\s+(-?[0-9.]+)`))?.[1]
	if (Number(pick('I')) <= -69) return console.log('loudness: the audio track is silent')
	console.log(`loudness: ${pick('I')} LUFS integrated, range ${pick('LRA')} LU, true peak ${pick('Peak')} dBFS (aim: about -14 music-led, -16 narrated, peak at or below -1)`)
	console.log(`loudness by second: ${loudnessBySecond(loud)}`)
}

/**
 * From ffmpeg's ebur128 log: the loudest 400 ms of each second in LUFS, so a quiet start, a dead
 * stop or an early fade shows. Momentary loudness, because short-term needs 3 s to fill.
 */
function loudnessBySecond(log: string) {
	const bySecond: number[] = []
	for (const [, t, level] of log.matchAll(/t:\s*([0-9.]+)\s+TARGET.*?M:\s*(-?[0-9.]+|-inf)/g)) {
		const second = Math.floor(Number(t))
		bySecond[second] = Math.max(bySecond[second] ?? -99, level === '-inf' ? -99 : Number(level))
	}
	return Array.from(bySecond, (level) => ((level ?? -99) <= -70 ? 'off' : Math.round(level))).join(' ')
}

function partDir(partFile: string) {
	return join(dirname(resolve(partFile)), basename(partFile, '.json'))
}

async function readTiming(dir: string): Promise<Timing> {
	const file = join(dir, 'timing.json')
	if (!existsSync(file)) throw new Error(`${file} is missing: run narrate first`)
	return Bun.file(file).json()
}

type Cue = { t: number; sound: string; gain: number; pitch?: number; pan?: number; at?: 'peak' | 'start'; level?: boolean }
type FilmState = {
	duration: number
	cues: Cue[]
	sections: { id: string; from: number; to: number | null; how?: string; dur?: number }[]
	/** Moments the film settles on something, for `stills --review`. */
	moments: { t: number; what: string }[]
	audio: { music?: string; musicGain: number; narrationGain: number; effectsGain?: number; dips: { from: number; to: number; gain: number }[] }
	/** A fingerprint of the composition as loaded, so a render knows which version drew each chunk. */
	source: string
}
type PreparedComposition = {
	built: string
	size: { width: number; height: number }
	source: string
	usesStage3d: boolean
	/** The clips' frames as image files, for every use but live playback. */
	footage: Footage
}

/**
 * The clip a preview plays, made ready for scrubbing: as it is when its keyframes are close
 * together, otherwise a copy, made once into `.seek/` beside it and reused while the clip is
 * unchanged. Each seek decodes from the keyframe before it, so a clip with seconds between
 * keyframes, as recorders and cameras write them, scrubs very slowly. A browser without H.264
 * (some Linux Chromium builds) gets a VP9 copy. A render plays no clip: see `footage.ts`.
 */
async function seekableClip(clip: string, h264: boolean) {
	const copy = join(dirname(clip), '.seek', basename(clip).replace(/\.mp4$/, h264 ? '.mp4' : '.webm'))
	if (existsSync(copy) && Bun.file(copy).lastModified >= Bun.file(clip).lastModified) return copy
	if (h264) {
		// Keyframe times from the packet index, without decoding.
		const keys = (await $`ffprobe -v error -select_streams v -show_entries packet=pts_time,flags -of csv=p=0 ${clip}`.text())
			.split('\n')
			.flatMap((line) => (line.includes('K') ? [Number(line.split(',')[0])] : []))
		const gap = Math.max(0, ...keys.slice(1).map((t, i) => t - keys[i]), (await duration(clip)) - (keys.at(-1) ?? 0))
		if (gap <= 0.5) return clip
	}
	await mkdir(dirname(copy), { recursive: true })
	console.log(`making a seekable copy of ${basename(clip)} (once): ${h264 ? 'a keyframe every 0.25 s' : 'VP9, as this browser has no H.264'}`)
	const rate = (await $`ffprobe -v error -select_streams v -show_entries stream=r_frame_rate -of csv=p=0 ${clip}`.text()).trim().split('/').map(Number)
	const keyEvery = Math.max(1, Math.round(rate[0] / (rate[1] || 1) / 4))
	await (h264
		? $`ffmpeg -v error -y -i ${clip} -an -c:v libx264 -preset fast -crf 12 -g ${keyEvery} -pix_fmt yuv420p ${COLOR} -movflags +faststart ${copy}`
		: $`ffmpeg -v error -y -i ${clip} -an -c:v libvpx-vp9 -crf 16 -b:v 0 -deadline good -cpu-used 4 -row-mt 1 -g ${keyEvery} -pix_fmt yuv420p ${copy}`)
	return copy
}

let cachedH264: boolean | null = null

/**
 * Prepares a composition once on disk (`.<part>.build.html` beside the HTML so relative asset
 * paths resolve): injects GSAP, `film.js`, `lint.js`, narration timing, clip marks, seekable
 * clip copies, and measured beat data (`.beats.json` beside the music track when present).
 */
async function prepareComposition(
	htmlFile: string,
	options: { safe?: string; renderMode?: { draft?: boolean; preview?: boolean; stills?: boolean; lint?: boolean; scale?: number; fps?: number } } = {}
): Promise<PreparedComposition> {
	const source = resolve(htmlFile)
	const html = await readFile(source, 'utf8')
	const sizeMatch = html.match(/name="film-size"\s+content="(\d+)x(\d+)"/)
	const size = sizeMatch ? { width: Number(sizeMatch[1]), height: Number(sizeMatch[2]) } : SIZE

	const timingFile = join(source.replace(/\.html$/, ''), 'timing.json')
	const timing: Timing = existsSync(timingFile) ? await Bun.file(timingFile).json() : []

	const clips: Record<string, ClipMarks> = {}
	const mode = options.renderMode ?? {}
	const footage = new Footage(mode.stills ? 1 : 30)
	let body = html
	const sources = new Set([...html.matchAll(/<video\b[^>]*\ssrc="([^"]+\.(?:mp4|mov|m4v|webm))"/g)].map((match) => match[1]))
	for (const src of sources) {
		const file = join(dirname(source), src)
		if (!existsSync(file)) throw new Error(`the composition plays ${src}, which is not there`)
		const marksFile = file.replace(/\.\w+$/, '.marks.json')
		const marks: ClipMarks | undefined = existsSync(marksFile) ? await Bun.file(marksFile).json() : undefined
		if (marks) clips[src] = marks
		if (!mode.preview) {
			// Every other use shows the clip's frames as images; a draft needs no more than the frame's width.
			const clip = await footage.add(src, file, mode.draft ? size.width : undefined)
			clip.dir = relative(dirname(source), clip.folder)
			const first = `${clip.dir}/${'0'.padStart(6, '0')}.${clip.ext}`
			body = body.replace(/<video\b[^>]*>/g, (tag) => (tag.includes(` src="${src}"`) ? tag.replace(/\sposter="[^"]*"/, '').replace(` src="${src}"`, ` data-src="${src}" poster="${first}"`) : tag))
			continue
		}
		if (cachedH264 === null) {
			const probeBrowser = await launchBrowser()
			const probePage = await probeBrowser.newPage()
			cachedH264 = await probePage.evaluate(() => document.createElement('video').canPlayType('video/mp4; codecs="avc1.640033"') !== '')
			await probeBrowser.close()
		}
		if (!src.endsWith('.mp4')) continue
		const copySrc = relative(dirname(source), await seekableClip(file, cachedH264 ?? true))
		if (copySrc === src) continue
		body = body.replaceAll(`src="${src}"`, `src="${copySrc}"`)
		if (marks) clips[copySrc] = marks
	}

	// Auto-load `<music>.beats.json` when the composition declares `music: '...'` and a beat file exists.
	const musicMatch = html.match(/\bmusic\s*:\s*['"]([^'"]+)['"]/)
	let beatData: BeatAnalysis | null = null
	if (musicMatch) {
		const beatsFile = `${resolve(dirname(source), musicMatch[1])}.beats.json`
		if (existsSync(beatsFile)) beatData = await Bun.file(beatsFile).json().catch(() => null)
	}

	// Lottie animations (`<div data-lottie="assets/logo.json">`) go in as data: a file:// page
	// cannot fetch them, and the player loads only where one is used.
	const lotties: Record<string, unknown> = {}
	for (const [, src] of html.matchAll(/\sdata-lottie="([^"]+)"/g)) {
		const file = join(dirname(source), src)
		if (!src.endsWith('.json')) console.warn(`Lottie ${src}: only Lottie JSON plays; unzip a .lottie file and use the animation JSON inside it`)
		else if (!existsSync(file)) console.warn(`Lottie ${src} is missing`)
		else lotties[src] = await Bun.file(file).json()
	}

	// JSON inside a <script>: a `</script>` in a caption or a Lottie text layer must not end it.
	const data = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
	const gsapDir = join(SKILL_DIR, 'node_modules/gsap/dist')
	const usesStage3d = /\bFilm\.stage3d\b|data-stage3d/.test(html)
	const { shots, fonts } = await loadShots(html, dirname(source))
	const head = [
		`<script>window.TIMING = ${data(timing.map(({ id, dur, words }) => ({ id, dur, words })))}; window.SHOTS = ${data(shots)}; window.UI_BASE = ${data(UI_BASE)}; window.CAPTIONS = ${data(captionCues(timing))}; window.CLIPS = ${data(clips)}; window.BEATS = ${data(beatData)}; window.LOTTIES = ${data(lotties)}; window.FOOTAGE = ${data(Object.fromEntries([...footage.clips].map(([src, { width, height, fps, frames, duration, dir, ext }]) => [src, { width, height, fps, frames, duration, dir, ext }])))}; window.LINT_SAFE = ${data(options.safe ?? null)}; window.FILM_RENDER_MODE = ${data(options.renderMode ?? {})}</script>`,
		...['gsap.min.js', 'SplitText.min.js', 'CustomEase.min.js'].map((file) => `<script src="file://${join(gsapDir, file)}"></script>`),
		...(Object.keys(lotties).length ? [`<script src="file://${join(SKILL_DIR, 'node_modules/lottie-web/build/player/lottie_svg.min.js')}"></script>`] : []),
		...['film.js', 'moves.js', 'lint.js', ...(usesStage3d ? ['stage3d.js'] : [])].map((file) => `<script src="file://${join(SKILL_DIR, file)}"></script>`),
		`<style>${fonts}\nhtml, body { position: relative; width: ${size.width}px; height: ${size.height}px; margin: 0; overflow: hidden; }</style>`
	].join('\n')

	const built = join(dirname(source), `.${basename(source, '.html')}.build.html`)
	const output = body.replace(/<head>/i, `<head>\n${head}`)
	await writeFile(built, output)
	return { built, size, source: Bun.hash(output).toString(36), usesStage3d, footage }
}

/**
 * Waits for the composition to call itself ready. Polls on a timer: Playwright polls on
 * `requestAnimationFrame` by default, which never fires in a browser started with BeginFrame
 * control, so a composition not ready on the first check (a large screenshot still decoding)
 * would wait out the timeout.
 */
function waitForFilm(page: { waitForFunction(fn: () => unknown, arg: undefined, options: { timeout: number; polling: number }): Promise<unknown> }, timeout = 30_000) {
	return page.waitForFunction(() => (window as unknown as { film?: { ready: boolean } }).film?.ready, undefined, { timeout, polling: 100 })
}

/** Opens one worker browser on an already-prepared composition, optionally with BeginFrame enabled. */
async function openPrepared(prep: PreparedComposition, scale = 1, options: { beginFrame?: boolean } = {}) {
	const own = { args: options.beginFrame ? BEGINFRAME_ARGS : [], used: false }
	const launchArgs = [...nativeScale(prep.size, scale), '--disable-checker-imaging', ...(prep.usesStage3d ? ['--allow-file-access-from-files'] : [])]
	const browser = await launchBrowser(launchArgs, own)
	let page = await browser.newPage({ viewport: null })
	if (!(await fills(page, prep.size, scale))) {
		await page.close()
		page = await browser.newPage({ viewport: prep.size, deviceScaleFactor: scale })
	}

	const errors: string[] = []
	let threw: (() => void) | undefined
	const thrown = new Promise<never>((_, reject) => (threw = () => reject(new Error('the composition threw'))))
	thrown.catch(() => {})
	page.on('pageerror', (error: Error) => {
		errors.push(error.message)
		// Its script stopped, so waiting longer changes nothing. The pause lets a second error arrive.
		setTimeout(() => threw?.(), 300)
	})
	const warned = new Set<string>()
	page.on('console', (message: { type(): string; text(): string }) => {
		const text = message.text()
		if (message.type() !== 'warning' || warned.has(text) || /GPU stall due to ReadPixels/.test(text)) return
		warned.add(text)
		console.warn(text)
	})
	await page.goto(`file://${prep.built}`)
	try {
		await Promise.race([waitForFilm(page), thrown])
	} catch {
		await browser.close()
		throw new Error(errors.length ? `the composition failed: ${[...new Set(errors)].join('; ')}` : 'the composition never became ready (did it call Film.create?)')
	}

	const state = await page.evaluate(() => {
		const { duration, cues, audio, sections = [], moments = [] } = (window as unknown as { film: FilmState }).film
		return { duration, cues, audio, sections, moments }
	})
	const film: FilmState = { ...state, source: prep.source }
	return { browser, page, film, size: prep.size, beginFrame: Boolean(options.beginFrame && own.used) }
}

/**
 * Seeks the film and forces a synchronous style and layout flush. A clip frame the page finds
 * missing is written and asked for again, so what is on screen afterwards is always the frame
 * that belongs there.
 */
async function seekFast(page: { evaluate<T>(fn: (t: number) => Promise<T>, t: number): Promise<T> }, t: number, footage: Footage) {
	for (let attempt = 0; ; attempt++) {
		const missing = await page.evaluate(async (time) => {
			const film = (window as unknown as { film: { seek(t: number): Promise<void>; missing: { src: string; frame: number }[] } }).film
			await film.seek(time)
			void document.body.offsetHeight
			return film.missing
		}, t)
		if (missing.length === 0) return
		if (attempt === 3) throw new Error(`the browser cannot show frame ${missing[0].frame} of ${missing[0].src}`)
		await footage.draw(missing)
	}
}

/**
 * Mixes narration (from `<part>.json`), music ducked under it, and the sound cues into one
 * track of the film's length, mastered to about -14 LUFS (-16 when narrated).
 *
 * Effects are placed and levelled by measurement, since nobody in the loop hears them: each
 * cue's loudest moment lands on its time, and the whole effects bus is set against the bed (the
 * music, or the voice) so a 0 dB cue sits in the mix whatever the music's level. Prints each
 * cue's level against what plays under it, and writes `<part>/sound.png`, a picture of the mix.
 */
async function mixAudio(htmlFile: string, film: FilmState) {
	const source = resolve(htmlFile)
	const base = dirname(source)
	const dir = source.replace(/\.html$/, '')
	const length = round(film.duration)
	const mix = join(dir, 'mix.wav')

	const soundFile = (sound: string) => ['wav', 'mp3'].map((ext) => join(base, 'sfx', `${sound}.${ext}`)).find((path) => existsSync(path))
	// Read while the bed mixes; a failure surfaces where the cards are awaited.
	const reading = Promise.all(
		[...new Set(film.cues.map((cue) => cue.sound))].map(async (sound) => {
			const file = soundFile(sound)
			return { sound, file, card: file ? soundCard(await readAudio(file)) : undefined }
		})
	)
	reading.catch(() => {})

	// The bed: narration and music, the music ducked while someone speaks.
	const inputs: string[] = []
	const filters: string[] = []
	const beds: string[] = []
	const timingFile = join(dir, 'timing.json')
	const narrated = existsSync(timingFile)
	if (narrated) {
		const timing: Timing = await Bun.file(timingFile).json()
		inputs.push('-i', await buildNarration(dir, timing, timing.map((scene) => scene.dur)))
		filters.push(`[0:a]volume=${film.audio.narrationGain}dB,asplit=2[voice][key]`)
		beds.push('[voice]')
	}

	// Missing audio is left out with a warning, so the picture can be built and checked before the
	// sound exists; `render --audio-only` adds it once it does.
	const music = film.audio.music && resolve(base, film.audio.music)
	if (music && !existsSync(music)) console.warn(`music ${film.audio.music} is missing; rendering without it`)
	if (music && existsSync(music)) {
		const index = inputs.length / 2
		inputs.push('-i', music)
		const fadeOut = Math.max(length - 1.5, 0)
		// Each dip ramps over 60 ms at both ends, so it never clicks.
		const dips = film.audio.dips
			.map(({ from, to, gain }) => {
				const depth = 1 - 10 ** (gain / 20)
				return `,volume='1-${depth}*clip(min((t-${from})/0.06\,(${to}-t)/0.06)\,0\,1)':eval=frame`
			})
			.join('')
		filters.push(`[${index}:a]aresample=48000,atrim=0:${length},afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=1.5,volume=${film.audio.musicGain}dB${dips}[music]`)
		if (narrated) {
			// The music dips while someone speaks.
			filters.push('[music][key]sidechaincompress=threshold=0.02:ratio=6:attack=20:release=400[ducked]')
			beds.push('[ducked]')
		} else {
			beds.push('[music]')
		}
	} else if (narrated) {
		filters.push('[key]anullsink')
	}

	const bedFile = join(dir, 'bed.wav')
	let bed: Stereo | null = null
	let bedLoudness = Number.NaN
	if (beds.length > 0) {
		filters.push(`${beds.join('')}amix=inputs=${beds.length}:normalize=0:duration=longest,apad=whole_dur=${length},atrim=0:${length},${MEASURE}[out]`)
		bedLoudness = await writeMeasured([...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-c:a', 'pcm_f32le', bedFile])
		bed = await readAudio(bedFile)
	}

	// The effects bus. With a bed, a reference-level sound at 0 dB lands at the music's own
	// loudness (8 dB under a voice), so the kit's designed levels put a click or a whoosh just
	// inside the mix; `effectsGain` moves them all.
	const cards = new Map<string, { file: string; card: SoundCard }>()
	const missing = new Set<string>()
	for (const { sound, file, card } of await reading) {
		if (file && card) cards.set(sound, { file, card })
		else missing.add(sound)
	}
	if (missing.size > 0) console.warn(`no sfx/ file for ${[...missing].join(', ')}; those cues are silent (run: sfx --kit ${join(base, 'sfx')})`)

	const audible = Number.isFinite(bedLoudness) && bedLoudness > -60
	const bus = (audible ? bedLoudness - (narrated ? 8 : 0) - REFERENCE_LEVEL : 0) + (film.audio.effectsGain ?? 0)
	const cueInputs: string[] = []
	const cueFilters: string[] = []
	const placed = film.cues
		.filter((cue) => cards.has(cue.sound) && cue.t <= length)
		.map((cue) => {
			// The sounds that clicks and hand-overs bring are eased down where the bed pauses, so none jumps out.
			if (!cue.level || !bed) return cue
			const over = cards.get(cue.sound)!.card.level + cue.gain + bus - Math.max(levelBetween(bed, cue.t - 0.15, cue.t + 0.25), bedLoudness - 14)
			return { ...cue, gain: cue.gain - Math.max(0, over - (narrated ? 0 : 6)) }
		})
	for (const [i, cue] of placed.entries()) {
		const { file, card } = cards.get(cue.sound)!
		const speed = 2 ** ((cue.pitch ?? 0) / 12)
		// The sound's loudest moment lands on the cue; a sound that would start before the film is cut in.
		const start = cue.t - (cue.at === 'start' ? 0 : card.anchor / speed)
		const pan = Math.max(-1, Math.min(1, cue.pan ?? 0))
		cueInputs.push('-i', file)
		cueFilters.push(
			[
				`[${i}:a]aresample=48000,aformat=channel_layouts=stereo`,
				speed !== 1 && `asetrate=${Math.round(48000 * speed)},aresample=48000`,
				start < 0 && `atrim=start=${-start},asetpts=PTS-STARTPTS,afade=t=in:d=0.01`,
				pan !== 0 && `pan=stereo|c0=${Math.min(1, 1 - pan)}*c0|c1=${Math.min(1, 1 + pan)}*c1`,
				`volume=${round(cue.gain + bus)}dB`,
				`adelay=${Math.round(Math.max(start, 0) * 1000)}:all=1[cue${i}]`
			]
				.filter(Boolean)
				.join(',')
		)
	}
	const effectsFile = join(dir, 'effects.wav')
	if (placed.length > 0) {
		cueFilters.push(`${placed.map((_, i) => `[cue${i}]`).join('')}amix=inputs=${placed.length}:normalize=0:duration=longest,apad=whole_dur=${length},atrim=0:${length}[out]`)
		await $`ffmpeg -v error -y ${cueInputs} -filter_complex ${cueFilters.join(';')} -map ${'[out]'} -c:a pcm_f32le ${effectsFile}`
	}

	if (!bed && placed.length === 0) {
		await $`ffmpeg -v error -y -f lavfi -t ${length} -i anullsrc=r=48000:cl=stereo ${mix}`
		return encodeSound(mix)
	}

	// What each effect plays against: the agent's ears.
	if (placed.length > 0) {
		console.log(`effects (${placed.length}), each with its level against ${bed ? 'the bed under it' : 'full scale'}; a 0 dB cue is set to sit in the mix:`)
		for (const cue of placed) {
			const { card } = cards.get(cue.sound)!
			const level = card.level + cue.gain + bus
			const under = bed ? levelBetween(bed, cue.t - 0.15, cue.t + 0.25) : Number.NaN
			const dipped = film.audio.dips.some(({ from, to }) => cue.t >= from - 0.1 && cue.t <= to + 0.3)
			const over = level - under
			// Under a voice the effects are meant to sit 8 dB lower, so that is not "buried".
			const meant = narrated ? -8 : 0
			const verdict = dipped ? ' (the music is dipped here)' : over > meant + 12 ? ': stands far out, lower its gain' : over < meant - 12 ? ': buried, raise its gain' : ''
			const note = !bed ? `${level.toFixed(0)} dBFS` : under < -55 ? 'over silence' : `${over >= 0 ? '+' : ''}${over.toFixed(0)} dB${verdict}`
			console.log(`  ${cue.t.toFixed(2).padStart(6)}s ${cue.sound.padEnd(8)} ${note}`)
		}
	}

	const premix = join(dir, 'premix.wav')
	let loudness = bedLoudness
	if (bed && placed.length > 0) loudness = await writeMeasured(['-i', bedFile, '-i', effectsFile, '-filter_complex', `amix=inputs=2:normalize=0:duration=longest,${MEASURE}`, '-c:a', 'pcm_f32le', premix])
	else await copyFile(bed ? bedFile : effectsFile, premix)

	// One gain for the whole film, so the dips and builds survive. Not `loudnorm`: where that gain
	// would push a peak over its ceiling, it switches to dynamic compression even with `linear=true`.
	// The limiter sits at -3 dBFS because AAC encoding adds over 1 dB of inter-sample peaks on top.
	// Effects alone have nothing to master against, so they keep their designed levels.
	const gain = audible ? (narrated ? -16 : -14) - loudness : 0
	await $`ffmpeg -v error -y -i ${premix} -af ${`volume=${round(gain)}dB,aresample=48000,alimiter=limit=0.7:level=false`} -c:a pcm_s16le ${mix}`
	const [encoded, picture] = await Promise.all([encodeSound(mix), soundPicture(mix, join(dir, 'sound.png'), length, placed, film.audio.dips)])
	console.log(`sound picture: ${picture}`)
	return encoded
}

/** Passes sound through and has ffmpeg print its loudness at the end, for `writeMeasured`. */
const MEASURE = 'ebur128=framelog=verbose'

/** Runs an ffmpeg command whose filters end in `MEASURE`; returns the integrated loudness in LUFS of what it wrote. */
async function writeMeasured(args: string[]) {
	const { exitCode, stderr } = await $`ffmpeg -hide_banner -nostats -y ${args}`.nothrow().quiet()
	const said = stderr.toString()
	if (exitCode !== 0) throw new Error(`ffmpeg could not mix the sound: ${said.trim().split('\n').slice(-5).join('\n')}`)
	return Number(said.slice(said.lastIndexOf('Summary:')).match(/I:\s+(-?[0-9.]+)/)?.[1])
}

/** The mix as the film carries it, encoded here so `mux` only copies it in after the last frame. */
async function encodeSound(mix: string) {
	const out = mix.replace(/\.wav$/, '.m4a')
	await $`ffmpeg -v error -y -i ${mix} -c:a aac -b:a 192k ${out}`
	return out
}

/**
 * A picture of a mix to read instead of listening: its spectrum over time (pitch upward, loudness
 * as brightness) with a line and a name at every cue and a band over every music dip, drawn
 * directly by ffmpeg without launching a browser.
 */
async function soundPicture(audio: string, out: string, seconds: number, cues: Cue[], dips: { from: number; to: number }[]) {
	const width = 1880
	const height = 420
	const pad = 20
	const x = (t: number) => Math.round(pad + (t / Math.max(seconds, 0.01)) * width)
	const drawtext = await hasFfmpegFilter('drawtext')
	const overlays: string[] = [`pad=${width + pad * 2}:${height + 60}:${pad}:${pad}:color=0x111111`]
	for (const { from, to } of dips) {
		overlays.push(`drawbox=x=${x(from)}:y=${pad}:w=${Math.max(2, x(to) - x(from))}:h=${height}:color=0x50a0ff@0.28:t=fill`)
	}
	const every = seconds > 60 ? 10 : seconds > 20 ? 2 : 1
	for (let s = 0; s <= Math.floor(seconds); s += every) {
		overlays.push(`drawbox=x=${x(s)}:y=${pad + height}:w=2:h=8:color=0x999999:t=fill`)
		if (drawtext) overlays.push(`drawtext=text='${s}s':x=${x(s) - 10}:y=${pad + height + 12}:fontsize=13:fontcolor=0x999999`)
	}
	for (const [i, cue] of cues.entries()) {
		const cx = x(cue.t)
		overlays.push(`drawbox=x=${cx}:y=${pad}:w=2:h=${height}:color=0x3dff9e:t=fill`)
		if (drawtext) {
			const label = cue.sound.replace(/[:'\\]/g, '')
			overlays.push(`drawtext=text='${label}':x=${cx + 4}:y=${pad + 4 + (i % 4) * 16}:fontsize=13:fontcolor=0x3dff9e`)
		}
	}
	const graph = `showspectrumpic=s=${width}x${height}:legend=0:scale=log:fscale=log:color=magma,${overlays.join(',')}`
	await $`ffmpeg -v error -y -i ${audio} -lavfi ${graph} -frames:v 1 ${out}`
	return out
}

/** Stalled frame numbers grouped into stretches with under 15 frames between them, with the gaps. */
function judderStretches(frames: number[]) {
	const stretches: { frames: [number, number]; count: number; gaps: number[] }[] = []
	for (const frame of frames) {
		const last = stretches.at(-1)
		if (last && frame - last.frames[1] < 15) {
			last.gaps.push(frame - last.frames[1])
			last.frames[1] = frame
			last.count++
		} else stretches.push({ frames: [frame, frame], count: 1, gaps: [] })
	}
	// A single stall is a held frame by design (an eased landing); a run of them is judder.
	return stretches.filter((stretch) => stretch.count >= 3)
}

/**
 * Holds in grayscale frames sampled `rate` times a second (`pixels`: the `width` x `height`
 * frames back to back), as [start, end] seconds: runs of at least three frames in which no
 * `cell`-pixel square differs from the run's first frame by `threshold` levels or more on
 * average. Per square, so a row highlight or a chip appearing ends a hold that a whole-frame
 * mean misses; against the first frame, so a soft fade adds up instead of hiding in small steps.
 */
function stillStretches(pixels: Uint8Array, width: number, height: number, rate: number, { cell = 8, threshold = 3 } = {}) {
	const size = width * height
	const count = Math.floor(pixels.length / size)
	const columns = Math.ceil(width / cell)
	const cellOf = Int32Array.from({ length: size }, (_, i) => Math.floor(Math.floor(i / width) / cell) * columns + Math.floor((i % width) / cell))
	const area = new Float64Array(columns * Math.ceil(height / cell))
	for (const index of cellOf) area[index]++

	const change = (a: number, b: number) => {
		const sums = new Float64Array(area.length)
		for (let i = 0; i < size; i++) sums[cellOf[i]] += Math.abs(pixels[a * size + i] - pixels[b * size + i])
		return Math.max(...sums.map((sum, index) => sum / area[index]))
	}
	const stretches: [number, number][] = []
	let start = 0
	for (let i = 1; i <= count; i++) {
		if (i < count && change(start, i) < threshold) continue
		if (i - 1 - start >= 2) stretches.push([start / rate, (i - 1) / rate])
		start = i
	}
	return stretches
}

/**
 * Generates a music bed with ElevenLabs Music: `music <out.mp3> --seconds 30 --prompt "..."`.
 * Prints short-term loudness per second and measures its beat grid into `<out.mp3>.beats.json`.
 */
async function music(output: string, ...rest: string[]) {
	const { values } = parseArgs({ args: rest, options: { seconds: { type: 'string' }, prompt: { type: 'string' } } })
	if (!output || !values.seconds || !values.prompt) throw new Error('usage: music <out.mp3> --seconds 30 --prompt "..."')
	const key = await requireKey()

	// Generated tracks often open with near-silence; ask for extra, drop the quiet start, cut to length.
	const seconds = Number(values.seconds)
	const body = { prompt: values.prompt, music_length_ms: Math.round((seconds + 4) * 1000) }
	const raw = join(tmpdir(), `music-${basename(output)}`)
	await Bun.write(raw, await elevenLabs(`${ELEVENLABS}/music?output_format=mp3_44100_192`, key, body))
	await $`ffmpeg -v error -y -i ${raw} -af silenceremove=start_periods=1:start_threshold=-45dB,atrim=0:${seconds},afade=t=in:d=0.005 -b:a 192k ${output}`

	const [loud, stereo] = await Promise.all([
		$`ffmpeg -hide_banner -i ${output} -af ebur128 -f null -`.nothrow().quiet().then((r) => r.stderr.toString()),
		readAudio(output)
	])
	const grid = analyzeBeats(stereo)
	await writeFile(`${resolve(output)}.beats.json`, JSON.stringify(grid, null, 2))
	console.log(`${output} (${round(await duration(output))}s)\nloudness by second: ${loudnessBySecond(loud)}\n${describeBeats(grid)}`)
}

/**
 * Measures the beat grid (BPM, beat times, 4-beat bars, confidence) of any music file and writes
 * `<file>.beats.json` beside it so `film.beat(n)` and `film.bar(n)` align cuts to the real pulse.
 * `beats <music.mp3> [--json]`
 */
async function beats(file: string, ...rest: string[]) {
	if (!file) throw new Error('usage: beats <audio-file> [--json]')
	const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' } } })
	const grid = analyzeBeats(await readAudio(file))
	const out = `${resolve(file)}.beats.json`
	await writeFile(out, JSON.stringify(grid, null, 2))
	if (values.json) console.log(JSON.stringify({ file: out, ...grid }, null, 2))
	else console.log(`${out}\n${describeBeats(grid)}`)
}

/**
 * Sound effects. `sfx --kit <dir>` writes the designed kit (click, tick, pop, whoosh, swipe, hit,
 * shimmer), synthesized here: no key, the same on every run, each at the level it should sit at.
 * `sfx <out.wav> "<description>" [--seconds 0.6]` generates one the kit lacks with ElevenLabs and
 * prepares it the same way: silence cut so it starts on its cue, rumble removed, set to the kit's
 * level without limiting. Both print each sound's measurements.
 */
async function sfx(...rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: { kit: { type: 'string' }, seconds: { type: 'string' } }
	})
	if (values.kit) {
		await mkdir(values.kit, { recursive: true })
		for (const [name, what] of Object.entries(KIT_SOUNDS)) {
			const sound = kitSound(name)
			await Bun.write(join(values.kit, `${name}.wav`), wav(sound))
			// An effect of the same name from an older kit would otherwise sit beside the new one.
			await rm(join(values.kit, `${name}.mp3`), { force: true })
			console.log(`${name.padEnd(8)} ${what}\n         ${describeSound(soundCard(sound))}`)
		}
		return
	}

	const [output, ...words] = positionals
	const text = words.join(' ')
	if (!output || !text) throw new Error('usage: sfx --kit <dir> | sfx <out.wav> "<description>" [--seconds 0.6]')
	const key = await requireKey()
	const seconds = Number(values.seconds ?? 0.6)
	await mkdir(dirname(resolve(output)), { recursive: true })

	// The API's shortest effect is 0.5 s; the sound is cut to length after its silence is trimmed.
	const body = { text, duration_seconds: Math.max(seconds, 0.5), prompt_influence: 0.6 }
	const raw = join(tmpdir(), `sfx-${process.pid}.mp3`)
	// 192 kbps needs a paid tier; the default bitrate is the fallback.
	const generated = await elevenLabs(`${ELEVENLABS}/sound-generation?output_format=mp3_44100_192`, key, body).catch(() => elevenLabs(`${ELEVENLABS}/sound-generation`, key, body))
	await Bun.write(raw, generated)
	const sound = atLevel(trimmed(withoutRumble(await readAudio(raw)), -45, seconds), REFERENCE_LEVEL - 2)
	await rm(raw)

	if (output.endsWith('.wav')) await Bun.write(output, wav(sound))
	else {
		const lossless = `${raw}.wav`
		await Bun.write(lossless, wav(sound))
		await $`ffmpeg -v error -y -i ${lossless} -b:a 192k ${output}`
		await rm(lossless)
	}
	console.log(`${output}\n${describeSound(soundCard(sound))}`)
}

/** Pads each scene's audio to the scene's on-screen length and joins them into one track. */
async function buildNarration(dir: string, timing: Timing, durations: number[]) {
	const inputs = timing.flatMap((scene) => ['-i', scene.audio])
	const filters = timing.map(
		(_, i) =>
			`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${durations[i]},atrim=0:${durations[i]}[a${i}]`
	)
	const joined = timing.map((_, i) => `[a${i}]`).join('')
	filters.push(`${joined}concat=n=${timing.length}:v=0:a=1[out]`)

	const out = join(dir, 'narration.wav')
	await $`ffmpeg -v error -y ${inputs} -filter_complex ${filters.join(';')} -map ${'[out]'} -c:a pcm_s16le ${out}`
	return out
}

async function chromium() {
	const installed = ['playwright-core', 'gsap', 'lottie-web'].every((name) => existsSync(join(SKILL_DIR, 'node_modules', name)))
	if (!installed) await $`bun install`.cwd(SKILL_DIR).quiet()
	return (await import(join(SKILL_DIR, 'node_modules/playwright-core/index.mjs'))).chromium
}

/** `sudo ` unless already root, for the install hints. */
function asRoot() {
	return process.getuid?.() === 0 ? '' : 'sudo '
}

/** A window can open here: macOS or Windows, or Linux with a display server. */
function hasDisplay() {
	return process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

/**
 * Starts the browser through `launch`: installed Google Chrome first, otherwise Playwright's
 * Chromium, downloaded on first use (Linux on ARM has no Google Chrome). As root, as on many
 * servers and containers, Chrome only starts without its sandbox. `own.args` are flags only
 * Playwright's Chromium takes; `own.used` tells the caller it is the one that started.
 */
async function startBrowser<T>(launch: (options: Record<string, unknown>) => Promise<T>, options: Record<string, unknown> = {}, own: { args: string[]; used?: boolean } = { args: [] }): Promise<T> {
	const chrome = { ...options, ...(process.getuid?.() === 0 && { chromiumSandbox: false }) }
	try {
		return await launch({ ...chrome, channel: 'chrome' })
	} catch (error) {
		if (/ProcessSingleton|in use/.test(String(error))) throw new Error('the video profile is already open in another window; close it first')
	}
	const settings = { ...chrome, args: [...((chrome as { args?: string[] }).args ?? []), ...own.args] }
	own.used = true
	try {
		return await launch(settings)
	} catch (error) {
		const message = String(error)
		// A container without user namespaces has no sandbox for Chrome to use.
		if (/No usable sandbox|sandbox/i.test(message) && chrome.chromiumSandbox !== false) return startBrowser(launch, { ...options, chromiumSandbox: false }, own)
		if (/Executable doesn't exist|install/i.test(message) && !/install-deps|dependencies/i.test(message)) {
			console.warn('Google Chrome is not installed; downloading Playwright Chromium once (about 150 MB)')
			await $`bun ${join(SKILL_DIR, 'node_modules/playwright-core/cli.js')} install chromium`.cwd(SKILL_DIR)
			return launch(settings)
		}
		if (/shared librar|dependencies|install-deps/i.test(message)) {
			throw new Error(`Chromium is missing system libraries: run \`bun video.ts doctor --fix\``)
		}
		throw error
	}
}

async function launchBrowser(args: string[] = [], own: { args: string[]; used?: boolean } = { args: [] }) {
	const browser = await chromium()
	return startBrowser((options) => browser.launch(options), { args: [...TYPE_ARGS, ...args] }, own)
}

/**
 * The flags that make a headless browser itself draw at `scale`, in a window the size of the
 * page. A page that only emulates its scale is drawn again for every screenshot, which costs
 * about half again as much per frame.
 */
function nativeScale(size: { width: number; height: number }, scale: number) {
	return [`--force-device-scale-factor=${scale}`, `--window-size=${size.width},${size.height}`]
}

/** Whether the page has the size and pixel density asked for without emulating them. */
function fills(page: { evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> }, size: { width: number; height: number }, scale: number) {
	return page.evaluate(([width, height, ratio]) => innerWidth === width && innerHeight === height && devicePixelRatio === ratio, [size.width, size.height, scale])
}

/** The build folder of this repository that was changed last, or the current folder when there is none. */
async function latestBuild() {
	const root = (await $`git rev-parse --show-toplevel`.nothrow().quiet().text()).trim() || process.cwd()
	const builds = join(root, '.video-build')
	const folders = existsSync(builds) ? (await readdir(builds, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => join(builds, entry.name)) : []
	return folders.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? process.cwd()
}

/**
 * Reads a website for a film in one pass, into `<out>` (default `assets/site` in the build folder
 * last worked in, else in the current folder): the brand (`brand.json`: colours, type, buttons, headings, meta), the logo, the web
 * fonts with a ready `fonts.css`, a 2x screenshot of the first screen and of every section, and a
 * short summary on stdout. Uses the video profile, so a signed-in app works too.
 * `site <url> [--out dir] [--headed]`
 */
async function site(url: string, ...rest: string[]) {
	if (!url) throw new Error('usage: site <url> [--out assets/site] [--headed]')
	const { values } = parseArgs({ args: rest, options: { out: { type: 'string' }, headed: { type: 'boolean' } } })
	const out = resolve(values.out ?? join(await latestBuild(), 'assets/site'))
	await rm(out, { recursive: true, force: true })
	await mkdir(out, { recursive: true })
	const { context, page } = await openProfile({ headless: !values.headed, viewport: SIZE, scale: 2 })
	// Lottie animations the page loads, as JSON or a .lottie zip: the brand's own motion.
	const animations = new Map<string, Promise<Buffer | null>>()
	page.on('response', (response: { url(): string; headers(): Record<string, string>; body(): Promise<Buffer> }) => {
		const address = response.url()
		const json = /json/.test(response.headers()['content-type'] ?? '') || /\.json(\?|$)/.test(address)
		if (animations.has(address) || !(json || /\.lottie(\?|$)/.test(address))) return
		animations.set(address, response.body().catch(() => null))
	})
	try {
		await page.goto(url, { waitUntil: 'networkidle', timeout: 45_000 }).catch(() => page.waitForLoadState('load'))
		// A consent banner would sit on every screenshot.
		for (const name of [/^(accept|allow|agree)( all)?( cookies)?$/i, /^(tillad|accepter)( alle)?$/i, /^(ok|got it)$/i]) {
			const button = page.getByRole('button', { name }).first()
			if (await button.isVisible().catch(() => false)) {
				await button.click().catch(() => {})
				break
			}
		}
		await page.waitForTimeout(1000)

		const brand = await page.evaluate(() => {
			const pick = (el: Element | null, ...props: string[]) => {
				if (!el) return null
				const style = getComputedStyle(el)
				return Object.fromEntries(props.map((prop) => [prop, style.getPropertyValue(prop)]))
			}
			const text = (el: Element) => (el as HTMLElement).innerText.trim().replace(/\s+/g, ' ')
			// A heading for screen readers only is a pixel wide.
			const visible = (el: Element) => el.getBoundingClientRect().width > 4 && el.getBoundingClientRect().height > 4 && getComputedStyle(el).visibility !== 'hidden'
			const buttons = [...document.querySelectorAll('a, button')].filter((el) => visible(el) && text(el).length > 1 && text(el).length < 30)
			const filled = buttons.filter((el) => !/rgba\(0, 0, 0, 0\)|transparent/.test(getComputedStyle(el).backgroundColor))
			// In order of trust: the home link in the header, then anything named logo. Hidden
			// elements (a loading spinner, a mobile menu) do not count.
			const marks = (scopes: string[]) => scopes.flatMap((scope) => [...document.querySelectorAll(`${scope} img, ${scope} svg, img${scope}, svg${scope}`)]).filter(visible)
			const logo = marks(['header a[href="/"]', 'nav a[href="/"]', 'a[href="/"]', '[class*=logo i]', '[id*=logo i]', '[aria-label*=logo i]']).find((el) => el.getBoundingClientRect().top < 200) ?? marks(['[class*=logo i]', '[id*=logo i]', '[aria-label*=logo i]'])[0]
			// What the visitor sees, where the usual elements are missing or bare: an app that is its own
			// homepage has no h1, and its ground belongs to some div.
			const seen = [...document.querySelectorAll('body *')].filter((el) => visible(el) && [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim().length > 1))
			const most = (list: Element[]) => {
				const count = new Map<string, number>()
				for (const el of list) count.set(getComputedStyle(el).fontFamily, (count.get(getComputedStyle(el).fontFamily) ?? 0) + text(el).length)
				return [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
			}
			const large = seen.toSorted((a, b) => Number.parseFloat(getComputedStyle(b).fontSize) - Number.parseFloat(getComputedStyle(a).fontSize))
			const title = [document.querySelector('h1')].find((el) => el && visible(el)) ?? large[0] ?? null
			const behind = document.elementsFromPoint(innerWidth / 2, innerHeight / 2).find((el) => !/, 0\)$/.test(getComputedStyle(el).backgroundColor))
			const meta = (name: string) => document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.getAttribute('content') ?? undefined
			return {
				title: document.title,
				description: meta('description'),
				ogImage: meta('og:image'),
				lang: document.documentElement.lang,
				body: { ...pick(document.body, 'background-color', 'color', 'font-family', 'font-size'), 'background-color': getComputedStyle(/, 0\)$/.test(getComputedStyle(document.body).backgroundColor) ? (behind ?? document.body) : document.body).backgroundColor, 'font-family': most(seen) ?? getComputedStyle(document.body).fontFamily } as Record<string, string>,
				h1: pick(title, 'color', 'font-family', 'font-weight', 'font-size', 'letter-spacing', 'line-height'),
				h2: pick(document.querySelector('h2'), 'color', 'font-family', 'font-weight', 'font-size', 'letter-spacing'),
				primaryButton: filled[0] && { text: text(filled[0]), ...pick(filled[0], 'background-color', 'color', 'border-radius', 'font-weight', 'font-family') },
				fonts: [...new Set([...document.fonts].filter((font) => font.status === 'loaded').map((font) => `${font.family.replace(/"/g, '')} ${font.weight}`))],
				logo: logo?.tagName === 'svg' ? { svg: logo.outerHTML } : logo ? { src: (logo as HTMLImageElement).currentSrc || (logo as HTMLImageElement).src } : null,
				headings: [...document.querySelectorAll('h1, h2, h3')].filter(visible).map(text).slice(0, 60)
			}
		})

		// The logo, as the site serves it.
		const lines: string[] = []
		if (brand.logo && 'svg' in brand.logo) {
			await writeFile(join(out, 'logo.svg'), brand.logo.svg)
			lines.push('logo: logo.svg (inline svg)')
		} else if (brand.logo?.src) {
			const response = await fetch(brand.logo.src)
			const ext = brand.logo.src.split('?')[0].split('.').pop()?.slice(0, 4) || 'png'
			await writeFile(join(out, `logo.${ext}`), Buffer.from(await response.arrayBuffer()))
			lines.push(`logo: logo.${ext} (${brand.logo.src})`)
		} else lines.push('logo: none found in the header; look on /brand or /press')

		// The web fonts the page uses, with a stylesheet pointing at the copies.
		const used = new Set<string>(brand.fonts.map((font: string) => font.replace(/ [\d ]+$/, '').toLowerCase()))
		const { rules, files } = await saveFonts(page, out, used)
		if (rules.length) await writeFile(join(out, 'fonts.css'), `${rules.join('\n')}\n`)
		lines.push(rules.length ? `fonts: fonts.css (${files.length} files) for ${[...used].join(', ')}` : `fonts: none downloadable; used: ${brand.fonts.join(', ')}`)

		const { logo, ...kept } = brand
		await writeFile(join(out, 'brand.json'), JSON.stringify(kept, null, 2))

		// The first screen, then each section of the page on its own, after its entrance animation.
		await page.screenshot({ path: join(out, '00-first-screen.png'), scale: 'device' })
		const sections = page.locator('main > section, body > section, main > div > section, [class*=section]:not([class*=section] [class*=section])')
		let saved = 0
		for (let index = 0; index < (await sections.count()) && saved < 14; index++) {
			const section = sections.nth(index)
			const box = await section.boundingBox()
			if (!box || box.height < 250 || box.height > 2600) continue
			await section.scrollIntoViewIfNeeded().catch(() => {})
			await page.waitForTimeout(900)
			const heading = (await section.locator('h1, h2, h3').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
			const slug = heading.toLowerCase().replace(/[^a-z0-9æøå]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'section'
			const file = `${String(++saved).padStart(2, '0')}-${slug}.png`
			await section.screenshot({ path: join(out, file), scale: 'device' })
			lines.push(`${file}  ${Math.round(box.height)} px tall${heading ? `  "${heading}"` : ''}`)
		}

		// After the scroll through every section, so animations that load on view are in.
		lines.push(...(await saveLotties(animations, join(out, 'lottie'))))

		// A page that paints its ground on a canvas names no colour for it: the first screen shows it.
		if (/, 0\)$/.test(brand.body?.['background-color'] ?? '')) {
			const pixels = new Uint8Array(await $`ffmpeg -v error -i ${join(out, '00-first-screen.png')} -vf scale=64:36:flags=neighbor,format=rgb24 -f rawvideo -`.quiet().arrayBuffer())
			const count = new Map<string, number>()
			for (let at = 0; at < pixels.length; at += 3) {
				const colour = `rgb(${pixels[at]}, ${pixels[at + 1]}, ${pixels[at + 2]})`
				count.set(colour, (count.get(colour) ?? 0) + 1)
			}
			brand.body['background-color'] = [...count].sort((a, b) => b[1] - a[1])[0][0]
		}
		const hex = (css?: string) => {
			const [r, g, b, a = 1] = (css?.match(/[\d.]+/g) ?? []).map(Number)
			return b === undefined || a === 0 || !/^rgb/.test(css!) ? null : `#${[r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`
		}
		const face = brand.h1?.['font-family'] ?? brand.body?.['font-family']
		const tokens = [
			rules.length && `@import url('${relative(dirname(dirname(out)), join(out, 'fonts.css'))}');   /* first line of <style> */`,
			`--ground: ${hex(brand.body?.['background-color']) ?? '#ffffff'}; --ink: ${hex(brand.h1?.color ?? brand.body?.color) ?? '#111111'};`,
			hex(brand.primaryButton?.['background-color']) && `--accent: ${hex(brand.primaryButton?.['background-color'])}; --on-accent: ${hex(brand.primaryButton?.color) ?? '#ffffff'};`,
			face && `--font: ${face};`
		].filter(Boolean)

		console.log(
			[
				`${brand.title} (${brand.lang || 'no lang'})`,
				`colors: background ${brand.body?.['background-color']}, text ${brand.body?.color}, button ${brand.primaryButton?.['background-color']} on ${brand.primaryButton?.color} radius ${brand.primaryButton?.['border-radius']}`,
				`type: headings ${brand.h1?.['font-family']} ${brand.h1?.['font-weight']} ${brand.h1?.['font-size']} (${brand.h1?.['letter-spacing']}), body ${brand.body?.['font-family']}`,
				...lines,
				'a start for the tokens of film.html (check them against the pictures; the site may use louder colours elsewhere):',
				...tokens.map((line) => `  ${line}`),
				`${out}/brand.json has the headings, meta and computed styles.`
			].join('\n')
		)
	} finally {
		await context.close()
	}
}

type Lottie = { v: string; fr: number; ip: number; op: number; w: number; h: number; layers: unknown[] }
const isLottie = (data: unknown): data is Lottie =>
	typeof data === 'object' && data !== null && ['v', 'fr', 'ip', 'op', 'w', 'h'].every((key) => key in data) && Array.isArray((data as Lottie).layers)

/**
 * Saves the Lottie animations among the page's responses into `dir`, as JSON a composition plays
 * with `data-lottie`; a .lottie file is unzipped to the animation inside. Returns a line per file.
 */
async function saveLotties(responses: Map<string, Promise<Buffer | null>>, dir: string) {
	const lines: string[] = []
	for (const [address, pending] of responses) {
		const body = await pending
		if (!body || lines.length >= 12) continue
		let data: unknown = null
		if (/\.lottie(\?|$)/.test(address)) {
			// A dotLottie is a zip with the animation under animations/ (v1) or a/ (v2).
			const zip = join(tmpdir(), `pv-${Bun.hash(address).toString(36)}.lottie`)
			await writeFile(zip, body)
			const inside = await $`unzip -Z1 ${zip}`.nothrow().quiet().text()
			const entry = inside.split('\n').find((name) => /^(animations|a)\/[^/]+\.json$/.test(name))
			if (entry) data = await $`unzip -p ${zip} ${entry}`.nothrow().quiet().json().catch(() => null)
			await rm(zip, { force: true })
		} else data = (() => { try { return JSON.parse(body.toString('utf8')) } catch { return null } })()
		if (!isLottie(data)) continue
		await mkdir(dir, { recursive: true })
		const stem = basename(new URL(address).pathname).replace(/\.(json|lottie)$/, '').replace(/[^\w-]+/g, '-').slice(0, 40) || 'animation'
		const file = `${String(lines.length + 1).padStart(2, '0')}-${stem}.json`
		await writeFile(join(dir, file), JSON.stringify(data))
		const seconds = round((data.op - data.ip) / data.fr)
		lines.push(`lottie: lottie/${file}  ${data.w}x${data.h}, ${seconds}s at ${data.fr} fps (${address})`)
	}
	return lines
}

/**
 * Chrome with the skill's own profile, so a sign-in made once with `browse` holds for every
 * take in every repository. It is separate from the user's everyday Chrome profile.
 * `VIDEO_PROFILE` points it elsewhere, for example a second account.
 */
function profileDir() {
	return process.env.VIDEO_PROFILE ?? join(homedir(), '.cache/product-video/chrome')
}

/** The sign-ins as plain cookies and storage: Chrome encrypts its own per machine, so a copied profile would not carry them. */
function stateFile() {
	return `${profileDir()}-state.json`
}

/**
 * Opens the video profile. `recording` is for a take: a headless browser then draws at the
 * scale itself instead of emulating it. `stepped` are the flags for drawing a frame only when
 * asked (`STEPPED_ARGS` in live.mjs); the result's `stepped` says whether the browser that
 * started takes them, which Playwright's Chromium does and Google Chrome does not.
 */
async function openProfile(options: { headless?: boolean; viewport?: { width: number; height: number } | null; scale?: number; recording?: boolean; stepped?: string[] }) {
	const profile = profileDir()
	await mkdir(profile, { recursive: true })
	// Headless where no window can open, as on a server.
	const headless = options.headless ?? !hasDisplay()
	const scale = options.scale ?? 1
	// A window has its own frame and the screen's size, so only a headless browser can be given both.
	const native = headless && options.recording && options.viewport
	const launch = {
		headless,
		viewport: native ? null : (options.viewport ?? null),
		...(options.viewport && !native && { deviceScaleFactor: scale }),
		// Without the automation banner and flag, sign-in pages treat it as the normal browser it is.
		ignoreDefaultArgs: ['--enable-automation'],
		args: ['--disable-blink-features=AutomationControlled', ...TYPE_ARGS, ...(native ? nativeScale(native, scale) : [])]
	}
	const own = { args: (native && options.stepped) || [], used: false }
	const browser = await chromium()
	const context = await startBrowser((settings) => browser.launchPersistentContext(profile, settings), launch, own)
	const page = context.pages()[0] ?? (await context.newPage())
	if (native && !(await fills(page, native, scale))) {
		await context.close()
		return openProfile({ ...options, recording: false })
	}
	await importSignIns(context)
	await hideOverlays(context)
	return { context, page, stepped: own.used && own.args.length > 0 }
}

/**
 * Loads the sign-ins `browse` saved (on this machine or copied from another, such as a desktop to
 * a server) when the file is newer than the last import, so a fresh login always wins.
 */
async function importSignIns(context: { addCookies(cookies: unknown[]): Promise<void>; addInitScript(script: unknown, arg: unknown): Promise<void> }) {
	const file = stateFile()
	const marker = join(profileDir(), '.state-imported')
	if (!existsSync(file)) return
	const state = await Bun.file(file).json()
	// Storage first, on every launch: it is cheap and only fills keys the page has not set itself.
	await context.addInitScript((origins: { origin: string; localStorage: { name: string; value: string }[] }[]) => {
		const saved = origins.find((entry) => entry.origin === location.origin)
		for (const { name, value } of saved?.localStorage ?? []) if (localStorage.getItem(name) === null) localStorage.setItem(name, value)
	}, state.origins ?? [])
	// Session cookies (no expiry) die with the browser, so the file is their only copy: always load
	// them. Lasting ones only when the file is newer than the last import, so a fresher login the
	// profile picked up since is not overwritten.
	const cookies: { expires: number }[] = state.cookies ?? []
	const fresh = !existsSync(marker) || Bun.file(marker).lastModified < Bun.file(file).lastModified
	const now = Date.now() / 1000
	await context.addCookies(cookies.filter((cookie) => cookie.expires === -1 || (fresh && cookie.expires > now)))
	if (!fresh) return
	await writeFile(marker, new Date().toISOString())
	console.log(`signed in from ${file}`)
}

/**
 * Opens the video profile's Chrome for the user to sign in (a Shopify admin, a staging app)
 * or look around, and waits until the window is closed. `browse [url]`
 */
async function browse(url?: string) {
	if (!hasDisplay()) {
		throw new Error(
			`no display on this machine, so no window to sign in with. Run \`browse\` on a computer with a screen, then copy ${stateFile().replace(homedir(), '~')} from it to the same path here; the next walk signs in from it.`
		)
	}
	const { context, page } = await openProfile({ headless: false })
	if (url) await page.goto(url)
	console.log(`Chrome is open with the video profile. Sign in where the video needs it, then close the window.\nThe sign-ins are also saved to ${stateFile()}, to copy to a server.`)
	// Saved while the window is open: once it closes, the browser can no longer be asked.
	const save = setInterval(() => context.storageState({ path: stateFile() }).catch(() => {}), 2000)
	await new Promise((resolve) => context.on('close', resolve))
	clearInterval(save)
	await writeFile(join(profileDir(), '.state-imported'), new Date().toISOString())
}

/**
 * Runs a walkthrough script in the video profile's Chrome at 1920x1080. The script's default
 * export gets `{ page, context, record }`; `record()` starts recording `<part>` (from the file
 * name `<part>.walk.mjs`), and after a take the part is assembled with `live`.
 * `walk <part>.walk.mjs [--rehearse] [--size 1280x720] [--scale 2] [--headless] [--realtime]`.
 * Any other script name runs without recording and also gets `shot(name, options)`, which saves
 * a state of the product into `assets/ui/` for a composition's `data-ui` (`shot.ts`).
 *
 * A headless take in Playwright's Chromium is recorded frame by frame (`frameDriver` in
 * live.mjs); `--realtime`, a window or Google Chrome records the page as it runs.
 */
async function walk(script: string, ...rest: string[]) {
	if (!script) throw new Error('usage: walk <part>.walk.mjs [--rehearse] [--size 1280x720] [--scale 2] [--headless] [--realtime]')
	const { values } = parseArgs({ args: rest, options: { rehearse: { type: 'boolean' }, size: { type: 'string' }, scale: { type: 'string' }, headless: { type: 'boolean' }, realtime: { type: 'boolean' } } })
	const [width, height] = (values.size ?? `${SIZE.width}x${SIZE.height}`).split('x').map(Number)
	if (!width || !height) throw new Error(`--size takes a window size such as 1280x720, not "${values.size}"`)
	const part = script.endsWith('.walk.mjs') ? script.replace(/\.walk\.mjs$/, '.json') : null
	const { record, frameDriver, STEPPED_ARGS } = await import(join(SKILL_DIR, 'live.mjs'))
	// A take is stepped frame by frame where the browser can be; a rehearsal or an exploring
	// script runs the page as it is.
	const take = Boolean(part) && !values.rehearse
	const { context, page, stepped } = await openProfile({
		headless: values.headless,
		viewport: { width, height },
		scale: Number(values.scale ?? 2),
		recording: take,
		...(take && !values.realtime && { stepped: STEPPED_ARGS })
	})

	let recording: { stop(): Promise<unknown> } | undefined
	let driver: { close(): Promise<void> } | null = null
	// A shot is drawn once more in a browser of its own, the way a film will draw it, and compared.
	let drawing: ReturnType<typeof launchBrowser> | undefined
	const shot = shooter(page, join(dirname(resolve(script)), 'assets/ui'), async (viewport, deviceScaleFactor) => {
		drawing ??= launchBrowser()
		return (await (await drawing).newContext({ viewport, deviceScaleFactor })).newPage()
	})
	try {
		if (stepped) {
			driver = await frameDriver(page)
			if (!driver) throw new Error('the browser did not hand over its frames: record with --realtime')
		}
		const { default: run } = await import(resolve(script))
		await run({
			page,
			context,
			shot,
			async record(options = {}) {
				if (!part) throw new Error('name the script <part>.walk.mjs to record that part')
				recording = await record(page, partDir(part), { rehearse: values.rehearse, driver, ...options })
				if (take) console.log(driver ? 'recording frame by frame: the page moves at 60 fps in the video, however long a frame takes' : 'recording in real time: the page\'s own motion is captured as often as a screenshot allows')
				return recording
			}
		})
	} finally {
		if (recording) console.log(await recording.stop())
		await driver?.close()
		await context.close()
		await (await drawing)?.close()
	}
	if (recording && part && !values.rehearse) await live(part)
}

/**
 * Checks this machine for everything the skill uses, such as a fresh server, and prints the fix
 * for each gap. Downloads Playwright Chromium when Google Chrome is missing. `--fix` runs the
 * system installs (apt, the browser's libraries) and checks again. Exits 1 when something
 * required is still missing.
 */
async function doctor(flag?: string) {
	const linux = process.platform === 'linux'
	const apt = Bun.which('apt-get') ? `${asRoot()}apt-get install -y` : 'install'
	const rows: [boolean | null, string, string?][] = []
	const add = (ok: boolean | null, what: string, fix?: string) => rows.push([ok, what, fix])

	add(true, `bun ${Bun.version} on ${process.platform}/${process.arch}${process.getuid?.() === 0 ? ' as root (Chrome runs without its sandbox)' : ''}`)

	const ffmpeg = Bun.which('ffmpeg')
	if (!ffmpeg) add(false, 'ffmpeg', linux ? `${apt} ffmpeg` : 'brew install ffmpeg')
	else {
		const encoders = await $`ffmpeg -hide_banner -encoders`.nothrow().text()
		const filters = await $`ffmpeg -hide_banner -filters`.nothrow().text()
		const missing = ['libx264', 'libvpx-vp9', 'aac'].filter((name) => !encoders.includes(name))
		missing.push(...['alimiter', 'sidechaincompress', 'ebur128', 'tblend'].filter((name) => !filters.includes(name)))
		add(missing.length === 0, `ffmpeg ${missing.length ? `lacks ${missing.join(', ')}` : 'with x264, VP9 and the audio filters'}`, missing.length ? 'install a full ffmpeg build (the distro package or a static build)' : undefined)
		const gpu = await detectGpuEncoder()
		add(gpu ? true : null, gpu ? `hardware H.264 encoder (${gpu}): used by --draft and render --hw` : 'no hardware H.264 encoder: CPU libx264 handles all renders')
		if (!Bun.which('ffprobe')) add(false, 'ffprobe', 'it ships with ffmpeg; put it on the PATH')
	}

	try {
		const browser = await launchBrowser()
		const page = await browser.newPage()
		const { h264, vp9 } = await page.evaluate(() => {
			const video = document.createElement('video')
			return { h264: video.canPlayType('video/mp4; codecs="avc1.640033"') !== '', vp9: video.canPlayType('video/webm; codecs="vp9"') !== '' }
		})
		add(true, `browser ${browser.version()}${h264 ? ' with H.264' : ''}`)
		if (!h264) add(vp9 ? null : false, vp9 ? 'no H.264 in this browser: compositions play VP9 copies of their clips (made once by render)' : 'the browser plays neither H.264 nor VP9', vp9 ? undefined : 'install Google Chrome')
		await browser.close()
	} catch (error) {
		add(false, `browser: ${String(error).split('\n')[0]}`, linux ? `${asRoot()}bun ${join(SKILL_DIR, 'node_modules/playwright-core/cli.js')} install-deps chromium` : 'install Google Chrome')
	}

	if (linux) {
		const fonts = Number((await $`fc-list`.nothrow().quiet().text()).trim().split('\n').filter(Boolean).length)
		add(fonts > 0, `${fonts} system fonts${fonts ? '' : ': text the brand fonts do not cover would render as boxes'}`, fonts ? undefined : `${apt} fonts-liberation fonts-dejavu-core fonts-noto-color-emoji`)
		const emoji = (await $`fc-list`.nothrow().quiet().text()).toLowerCase().includes('emoji')
		if (fonts && !emoji) add(null, 'no emoji font: emoji on a recorded page would render as boxes', `${apt} fonts-noto-color-emoji`)
	}

	add(hasDisplay() ? true : null, hasDisplay() ? 'a display: walk shows its window, browse can sign in' : 'no display: walk and site run headless; sign in with `browse` on a desktop and copy the sign-ins here (below)')
	const state = stateFile()
	add(existsSync(state) ? true : null, existsSync(state) ? `sign-ins saved in ${state.replace(homedir(), '~')}` : `no saved sign-ins (${state.replace(homedir(), '~')}); only needed for a product behind a login`)

	const key = await elevenLabsKey()
	add(key ? true : null, key ? 'ElevenLabs key (narration, music, effects)' : 'no ElevenLabs key: narration, music and effects need one', key ? undefined : 'bun video.ts set-key < private-key-file')
	const localVoice = process.platform === 'darwin' ? 'say' : 'espeak-ng'
	add(Bun.which(localVoice) ? true : null, `${localVoice} for narrate --say (drafts without a key)`, Bun.which(localVoice) ? undefined : `${apt} espeak-ng`)

	for (const [ok, what, fix] of rows) console.log(`${ok === true ? 'ok  ' : ok === false ? 'FAIL' : 'note'}  ${what}${fix ? `\n      fix: ${fix}` : ''}`)

	// The fixes that are installs; the key and the sign-ins are the user's to give.
	const installs = rows.flatMap(([, , fix]) => (fix && /apt-get install|install-deps|brew install/.test(fix) ? [fix] : []))
	if (flag === '--fix' && installs.length > 0) {
		if (installs.some((fix) => fix.includes('apt-get'))) await $`sh -c ${`${asRoot()}apt-get update -qq`}`
		// One apt run for every package, then the browser's libraries.
		const packages = installs.flatMap((fix) => (fix.includes('apt-get install') ? fix.split('apt-get install -y ')[1].split(' ') : []))
		if (packages.length) await $`sh -c ${`${asRoot()}env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ${packages.join(' ')}`}`
		for (const fix of installs.filter((entry) => !entry.includes('apt-get install'))) await $`sh -c ${fix}`
		console.log('\nchecking again:')
		return doctor()
	}
	if (installs.length > 0 && flag !== '--fix') console.log(`\n\`bun video.ts doctor --fix\` runs the installs above.`)
	if (rows.some(([ok]) => ok === false)) process.exit(1)
}

/**
 * Stores the key from stdin without printing it: in agentgate's shared shell variables when
 * agentgate is installed, so every machine and every later session finds it, else in
 * `$SKILL/.env` (mode 600). A skill sync can replace the skill folder, so `.env` is the fallback.
 */
async function setKey() {
	const key = (await Bun.stdin.text()).trim()
	if (!key) throw new Error('usage: bun video.ts set-key < private-key-file')

	const bin = Bun.which('agentgate')
	if (bin) {
		const stored = await agentgate(bin, ['env', 'set', 'ELEVENLABS_API_KEY'], key)
		if (stored.ok) return console.log('stored ElevenLabs key in agentgate (agentgate env), shared with every machine')
		console.error('agentgate could not store the key; storing it in the skill folder instead')
	}

	const envFile = join(SKILL_DIR, '.env')
	const others = existsSync(envFile)
		? (await readFile(envFile, 'utf8')).split('\n').filter((line) => line && !line.startsWith('ELEVENLABS_API_KEY='))
		: []
	await writeFile(envFile, `${[...others, `ELEVENLABS_API_KEY=${key}`].join('\n')}\n`, { mode: 0o600 })
	await chmod(envFile, 0o600)
	console.log(`stored ElevenLabs key in ${envFile}`)
}

async function requireKey() {
	const key = await elevenLabsKey()
	if (key) return key
	console.error('NO_ELEVENLABS_KEY: use secure secret input to set ELEVENLABS_API_KEY.')
	process.exit(2)
}

async function elevenLabs(url: string, key: string, body: unknown) {
	const response = await fetch(url, { method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) })
	if (response.status === 401) throw new Error('ElevenLabs returned 401. Check the key and its permissions for this feature.')
	if (!response.ok) throw new Error(`ElevenLabs ${response.status}: ${await response.text()}`)
	return response.arrayBuffer()
}

/**
 * The key from `ELEVENLABS_API_KEY`, then agentgate's shared variables, then `$SKILL/.env`.
 * Agentgate is asked directly because agent shells are non-interactive and skip the
 * `~/.bashrc` block that exports its variables.
 */
async function elevenLabsKey(envFile = join(SKILL_DIR, '.env'), bin = Bun.which('agentgate')) {
	if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY

	if (bin) {
		// A missing variable exits 1 with its message on stdout, so only a 0 exit is a key.
		const shared = await agentgate(bin, ['env', 'get', 'ELEVENLABS_API_KEY'])
		if (shared.ok && shared.out) return shared.out
	}

	if (!existsSync(envFile)) return undefined
	const line = (await readFile(envFile, 'utf8')).split('\n').find((entry) => entry.startsWith('ELEVENLABS_API_KEY='))
	return line?.slice('ELEVENLABS_API_KEY='.length).trim().replace(/^["']|["']$/g, '') || undefined
}

/** Runs the agentgate CLI quietly, with `input` on stdin so a secret never shows in `ps`. */
async function agentgate(bin: string, args: string[], input?: string) {
	const child = Bun.spawn([bin, ...args], {
		stdin: input === undefined ? 'ignore' : new Blob([input]),
		stdout: 'pipe',
		stderr: 'ignore',
		timeout: 10_000
	})
	const out = (await new Response(child.stdout).text()).trim()
	return { ok: (await child.exited) === 0, out }
}

async function speakElevenLabs(text: string, path: string, key: string) {
	const voice = process.env.VOICE ?? 'EXAVITQu4vr4xnSDxMaL' // Sarah, a premade voice every account has
	// With timestamps, so captions follow the voice word by word.
	const url = `https://api.elevenlabs.io/v1/text-to-speech/${voice}/with-timestamps?output_format=mp3_44100_128`
	const body = {
		text,
		// v4 Turbo ignores speed; Multilingual v2 honours 0.7-1.2, so SPEED picks it.
		model_id: process.env.MODEL ?? (process.env.SPEED ? 'eleven_multilingual_v2' : 'eleven_v4_turbo'),
		apply_text_normalization: 'on',
		...(process.env.SPEED ? { voice_settings: { speed: Number(process.env.SPEED) } } : {}),
		...(process.env.LANGUAGE ? { language_code: process.env.LANGUAGE } : {})
	}

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'xi-api-key': key, 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})
	if (response.status === 401) {
		throw new Error('ElevenLabs returned 401. Check the key and its permissions for this feature.')
	}
	if (!response.ok) throw new Error(`ElevenLabs ${response.status}: ${await response.text()}`)

	const { audio_base64, alignment, normalized_alignment } = await response.json()
	await Bun.write(path, Buffer.from(audio_base64, 'base64'))
	const timed = alignment ?? normalized_alignment
	return { audio: path, words: timed ? wordsFromAlignment(timed) : undefined }
}

/** A local voice without a key: macOS `say`, or `espeak-ng` on Linux. Writes `<base>.aiff` or `.wav`. */
async function speakSay(text: string, base: string) {
	if (process.platform === 'darwin') {
		await $`say -v ${process.env.SAY_VOICE ?? 'Samantha'} -o ${`${base}.aiff`} ${text}`
		return `${base}.aiff`
	}
	if (!Bun.which('espeak-ng')) throw new Error('--say needs `say` (macOS) or `espeak-ng` (Linux: apt install espeak-ng)')
	// espeak-ng uses a 200-char buffer for -w, so write relative to the audio directory.
	await $`espeak-ng -v ${process.env.SAY_VOICE ?? 'en-us'} -s 160 -w ${`${basename(base)}.wav`} ${text}`.cwd(dirname(base))
	return `${base}.wav`
}

async function duration(file: string) {
	return Number((await $`ffprobe -v error -show_entries format=duration -of csv=p=0 ${file}`.text()).trim())
}

/** Removes the cut spans from [start, end]; the remaining intervals are what the video shows. */
function withoutCuts(start: number, end: number, cuts: { start: number; end: number }[]) {
	let intervals = [[start, end]]
	for (const cut of cuts) {
		intervals = intervals.flatMap(([from, to]) => {
			if (cut.end <= from || cut.start >= to) return [[from, to]]
			return [
				[from, cut.start],
				[cut.end, to]
			].filter(([a, b]) => b - a > 0.001)
		})
	}
	return intervals
}

function timestamp(seconds: number) {
	const whole = Math.round(seconds)
	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

function round(seconds: number) {
	return Math.round(seconds * 1000) / 1000
}

/** Probes a video file's dimensions, frame rate and duration in parallel. */
async function probeVideo(video: string) {
	const [size, rateRaw, seconds] = await Promise.all([
		videoSize(video),
		$`ffprobe -v error -select_streams v -show_entries stream=r_frame_rate -of csv=p=0 ${video}`.text().then((t) => t.trim()),
		duration(video)
	])
	const [num, den] = rateRaw.split('/').map(Number)
	const fps = Math.max(1, Math.round(num / (den || 1)) || 60)
	return { ...size, fps, duration: round(seconds) }
}

/**
 * Starts a local review website (`http://127.0.0.1:<port>`) to watch a rendered video (with audio
 * and Range seeking) or scrub a live HTML composition, and drop spatial + time markers directly
 * onto frames. Markers persist automatically to `markers.json` beside the video/part so an AI
 * agent can inspect, fix and remove them. Pass `--out review.html` for an offline static page.
 * `review <video.mp4|part.html> [--port 4173] [--host 127.0.0.1] [--markers file] [--open] [--out file.html]`
 */
async function review(target: string, ...rest: string[]) {
	if (!target) throw new Error('usage: review <video.mp4|part.html> [--port 4173] [--host 127.0.0.1] [--markers file] [--open] [--out file.html]')
	const { values } = parseArgs({
		args: rest,
		options: {
			port: { type: 'string' },
			host: { type: 'string' },
			markers: { type: 'string' },
			open: { type: 'boolean' },
			out: { type: 'string' }
		}
	})
	const abs = resolve(target)
	if (!existsSync(abs)) throw new Error(`${target} does not exist`)

	let meta: MediaMeta
	let mediaFile: string
	const assetRoot = dirname(abs)
	if (abs.endsWith('.html')) {
		const prep = await prepareComposition(abs, { renderMode: { preview: true, fps: 60 } })
		const opened = await openPrepared(prep, 1)
		const dur = round(opened.film.duration)
		await opened.browser.close()
		meta = {
			kind: 'composition',
			target: abs,
			title: `${basename(dirname(abs))}/${basename(abs)}`,
			width: prep.size.width,
			height: prep.size.height,
			fps: 60,
			duration: dur
		}
		mediaFile = prep.built
	} else {
		const info = await probeVideo(abs)
		meta = {
			kind: 'video',
			target: abs,
			title: basename(abs),
			width: info.width,
			height: info.height,
			fps: info.fps,
			duration: info.duration
		}
		mediaFile = abs
	}

	const markersPath = resolveMarkersPath(abs, values.markers)
	if (values.out) {
		const outPath = resolve(values.out)
		const store = await readMarkers(markersPath, { width: meta.width, height: meta.height, fps: meta.fps, duration: meta.duration })
		const html = buildReviewHtml({
			meta,
			markersPath,
			live: false,
			mediaUrl: relative(dirname(outPath), mediaFile),
			initialMarkers: store.markers
		})
		await writeFile(outPath, html)
		console.log(`${outPath}\nOffline review page written (export markers.json to ${markersPath}, or run \`review\` without --out for live disk sync).`)
		return
	}

	const host = values.host ?? '127.0.0.1'
	const requestedPort = values.port !== undefined ? Number(values.port) : undefined
	let started: Awaited<ReturnType<typeof startReviewServer>> | null = null
	if (requestedPort !== undefined) {
		started = await startReviewServer({ meta, markersPath, mediaFile, assetRoot, skillDir: SKILL_DIR, host, port: requestedPort })
	} else {
		for (const candidate of [...Array.from({ length: 18 }, (_, i) => 4173 + i), 0]) {
			try {
				started = await startReviewServer({ meta, markersPath, mediaFile, assetRoot, skillDir: SKILL_DIR, host, port: candidate })
				break
			} catch (error) {
				if (candidate === 0 || !/EADDRINUSE|in use/i.test(String(error))) throw error
			}
		}
	}
	if (!started) throw new Error('could not bind a local review server port')

	console.log(`review studio: ${started.url}`)
	console.log(`target:        ${abs}`)
	console.log(`markers file:  ${markersPath}`)
	console.log('Click any frame to pin a point or drag to mark a box; markers save to disk automatically.')
	console.log('Tell your AI agent to inspect and fix the markers, then press Ctrl+C when done.')

	if (values.open && hasDisplay()) {
		const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
		if (Bun.which(opener)) Bun.spawn([opener, started.url], { stdout: 'ignore', stderr: 'ignore' })
	}

	await new Promise<void>((done) => {
		const stop = () => {
			started?.stop()
			done()
		}
		process.once('SIGINT', stop)
		process.once('SIGTERM', stop)
	})
}

/**
 * Inspects, adds or removes spatial-temporal review markers saved by the review website.
 * - `markers <target> [--json] [--no-frames] [--markers file]` prints every open marker with
 *   coordinates, matched DOM element (when a composition exists) and an annotated contact sheet + crops.
 * - `markers remove <target> <id...> [--all] [--markers file]` deletes fixed markers (syncs live).
 * - `markers add <target> --at <sec> --x <0..1> --y <0..1> [--w --h] --note "..."` adds one via CLI.
 * - `markers clear <target> [--markers file]` removes all markers.
 */
async function markers(...rest: string[]) {
	const sub = rest[0]
	if (!sub) {
		throw new Error(
			'usage: markers <target> [--json] [--no-frames] | markers remove <target> <id...> [--all] | markers add <target> --at s --x 0..1 --y 0..1 --note "..." | markers clear <target>'
		)
	}

	if (sub === 'remove' || sub === 'rm' || sub === 'clear') {
		const { values, positionals } = parseArgs({
			args: rest.slice(1),
			allowPositionals: true,
			options: { all: { type: 'boolean' }, markers: { type: 'string' } }
		})
		const [target, ...ids] = positionals
		const removeAll = sub === 'clear' || Boolean(values.all)
		if (!target || (!removeAll && ids.length === 0)) {
			throw new Error('usage: markers remove <target> <id...> [--all] [--markers file]')
		}
		const markersPath = resolveMarkersPath(target, values.markers)
		const { removed, remaining } = await removeMarkers(markersPath, ids, removeAll)
		const missing = removeAll ? [] : ids.filter((id) => !removed.includes(id))
		if (remaining === 0) {
			await rm(markersPath.replace(/\.json$/, '-sheet.png'), { force: true })
			await rm(markersPath.replace(/\.json$/, '-frames'), { recursive: true, force: true })
		}
		console.log(`removed ${removed.length} marker${removed.length === 1 ? '' : 's'}${removed.length ? ` (${removed.join(', ')})` : ''}; ${remaining} remaining in ${markersPath}`)
		if (missing.length > 0) console.warn(`not found: ${missing.join(', ')}`)
		return
	}

	if (sub === 'add') {
		const { values, positionals } = parseArgs({
			args: rest.slice(1),
			allowPositionals: true,
			options: {
				at: { type: 'string' },
				x: { type: 'string' },
				y: { type: 'string' },
				w: { type: 'string' },
				h: { type: 'string' },
				note: { type: 'string' },
				markers: { type: 'string' }
			}
		})
		const target = positionals[0]
		if (!target || values.at === undefined || values.x === undefined || values.y === undefined || !values.note) {
			throw new Error('usage: markers add <target> --at <sec> --x <0..1> --y <0..1> [--w <0..1> --h <0..1>] --note "..."')
		}
		const abs = resolve(target)
		const markersPath = resolveMarkersPath(abs, values.markers)
		const videoFile = resolveVideoFor(abs)
		const defaults = videoFile ? await probeVideo(videoFile) : { width: SIZE.width, height: SIZE.height, fps: 60, duration: 0 }
		const { marker, store } = await addMarker(
			markersPath,
			{
				t: Number(values.at),
				x: Number(values.x),
				y: Number(values.y),
				...(values.w !== undefined && values.h !== undefined ? { w: Number(values.w), h: Number(values.h) } : {}),
				note: values.note
			},
			{ target: relative(dirname(markersPath), abs), ...defaults }
		)
		console.log(`added ${marker.id} to ${markersPath}\n${formatMarkerReport(store.markers.findIndex((m) => m.id === marker.id), marker, { width: store.width, height: store.height })}`)
		return
	}

	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: { json: { type: 'boolean' }, 'no-frames': { type: 'boolean' }, markers: { type: 'string' } }
	})
	const target = positionals[0]
	if (!target) throw new Error('usage: markers <target> [--json] [--no-frames] [--markers file]')

	const abs = resolve(target)
	const markersPath = resolveMarkersPath(abs, values.markers)
	const store = await readMarkers(markersPath)
	if (values.json) {
		console.log(JSON.stringify({ markersPath, ...store }, null, 2))
		return
	}
	if (store.markers.length === 0) {
		console.log(`markers: none open in ${markersPath}`)
		return
	}

	const videoFile = resolveVideoFor(abs)
	const compFile = resolveCompositionFor(abs)
	const size = videoFile ? await videoSize(videoFile) : { width: store.width, height: store.height }
	const elements = new Map<string, string | null>()
	const framePaths = new Map<string, { frame: string; crop: string }>()
	let sheets: string[] = []
	const framesDir = markersPath.replace(/\.json$/, '-frames')
	const sheetBase = markersPath.replace(/\.json$/, '-sheet')

	if (!values['no-frames'] && (videoFile || compFile)) {
		await cleanDir(framesDir)
		const rawDir = join(framesDir, '.raw')
		await mkdir(rawDir, { recursive: true })
		const rawFiles = new Map<string, string>()

		// If a composition exists, probe the exact DOM element under each marker and capture raw frames if no video exists.
		if (compFile) {
			const prep = await prepareComposition(compFile)
			const opened = await openPrepared(prep, 1)
			try {
				for (const [i, m] of store.markers.entries()) {
					await seekFast(opened.page, m.t, prep.footage)
					const cx = (m.w ? m.x + m.w / 2 : m.x) * opened.size.width
					const cy = (m.h ? m.y + m.h / 2 : m.y) * opened.size.height
					const hit = await opened.page.evaluate(({ x, y }) => {
						const shows = (el: Element) => el !== document.documentElement && el !== document.body && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.matches('.film-cursor, .film-cursor *, .film-ring, .film-shade')
						const host = document.elementsFromPoint(x, y).find(shows)
						// Inside a product shot, the part of the interface that was marked.
						const pick = host?.shadowRoot?.elementsFromPoint(x, y).find((el) => host.shadowRoot!.contains(el) && !el.matches('.pv-root')) ?? host
						if (!host || !pick) return null
						const label = pick.id || (pick.getAttribute('data-testid') ? `[data-testid=${pick.getAttribute('data-testid')}]` : '')
						const tag = `${pick === host ? '' : `#${host.id || host.getAttribute('data-ui')} `}${pick.id ? `#${pick.id}` : label || pick.getAttribute('data-tag') || pick.tagName.toLowerCase()}`
						const cls = pick === host ? [...pick.classList].slice(0, 2).map((c) => `.${c}`).join('') : ''
						const text = (pick.textContent ?? '').trim().replace(/\s+/g, ' ')
						const snippet = text ? ` "${text.length > 36 ? `${text.slice(0, 35)}...` : text}"` : ''
						return `${tag}${cls}${snippet}`
					}, { x: cx, y: cy })
					elements.set(m.id, hit)
					if (!videoFile) {
						const raw = join(rawDir, `${String(i + 1).padStart(2, '0')}-${m.id}.png`)
						await opened.page.screenshot({ path: raw })
						rawFiles.set(m.id, raw)
					}
				}
			} finally {
				await opened.browser.close()
			}
		}

		// When a rendered video exists, extract exact frames from it in parallel at native resolution.
		if (videoFile) {
			await Promise.all(
				store.markers.map(async (m, i) => {
					const raw = join(rawDir, `${String(i + 1).padStart(2, '0')}-${m.id}.png`)
					await $`ffmpeg -v error -y -ss ${m.t} -i ${videoFile} -frames:v 1 ${raw}`.nothrow()
					if (existsSync(raw)) rawFiles.set(m.id, raw)
				})
			)
		}

		const drawtext = await hasFfmpegFilter('drawtext')
		const annotatedTiles: { file: string; t: number }[] = []
		await Promise.all(
			store.markers.map(async (m, i) => {
				const raw = rawFiles.get(m.id)
				if (!raw) return
				const prefix = `${String(i + 1).padStart(2, '0')}-${m.id}`
				const outFrame = join(framesDir, `${prefix}.png`)
				const outCrop = join(framesDir, `${prefix}-crop.png`)
				await annotateMarkerFrame(raw, outFrame, outCrop, m, i, size, drawtext)
				framePaths.set(m.id, { frame: outFrame, crop: outCrop })
				annotatedTiles.push({ file: outFrame, t: m.t })
			})
		)
		annotatedTiles.sort((a, b) => a.t - b.t)
		await rm(rawDir, { recursive: true, force: true })
		if (annotatedTiles.length > 0) sheets = await contactSheets(annotatedTiles, sheetBase, size)
	}

	console.log(`markers: ${store.markers.length} open in ${markersPath}`)
	if (sheets.length > 0) console.log(`annotated sheet: ${sheets.join(', ')}`)
	if (framePaths.size > 0) console.log(`frames & crops:  ${framesDir}/`)
	console.log('')
	for (const [i, m] of store.markers.entries()) {
		const paths = framePaths.get(m.id)
		console.log(formatMarkerReport(i, m, size, { element: elements.get(m.id), framePath: paths?.frame, cropPath: paths?.crop }))
		console.log('')
	}
	console.log(`After fixing each marker, remove it: bun $SKILL/video.ts markers remove ${target} <id...>`)
}

export { beginFrameStart, buildStaticFrameSet, captionCues, chooseCapture, chunkEncodeArgs, contactSheets, defaultWorkers, elevenLabsKey, estimateWords, frameWatchdog, judderStretches, launchBrowser, misheard, mixAudio, openPrepared, parseVtt, planBlur, planReviewTimes, prepareComposition, probeBeginFrame, resolveSafeZone, respell, seekFast, stillStretches, stillTimes, toVtt, waitForFilm, withoutCuts, wordsFromAlignment }

const commands: Record<string, (...args: string[]) => Promise<void>> = {
	init,
	narrate,
	music,
	beats,
	sfx,
	'set-key': setKey,
	stills,
	lint,
	preview,
	review,
	markers,
	render,
	site,
	browse,
	walk,
	live,
	crop,
	card,
	concat,
	check,
	doctor
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2)
	if (!command || !commands[command]) {
		console.error(`usage: bun video.ts <${Object.keys(commands).join('|')}> ...  (see SKILL.md)`)
		process.exit(1)
	}
	try {
		await commands[command](...args)
	} catch (error) {
		// The message is what an agent acts on; a stack trace through this file is noise.
		console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
		process.exit(1)
	}
}
