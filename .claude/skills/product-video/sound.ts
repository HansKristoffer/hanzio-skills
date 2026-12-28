// Sound for product videos: the effect kit, synthesized here so it needs no key and comes out the
// same on every run, and the measurements the mix uses to place and level sounds nobody in the
// loop can hear. Everything is 48 kHz stereo.

export const RATE = 48000

/** The level a 0 dB cue is calibrated to: its loudest 50 ms, in dBFS. Kit sounds sit around it by design. */
export const REFERENCE_LEVEL = -18

export type Stereo = { left: Float32Array; right: Float32Array }

/** What the mix and the agent need to know about a sound without hearing it. */
export type SoundCard = {
	seconds: number
	/** Seconds in at which the sound is loudest (10 ms window): the mix puts this moment on the cue time. */
	anchor: number
	/** Its loudest 50 ms, in dBFS: what "how loud" means for a short sound. */
	level: number
	/** Highest sample, in dBFS. */
	peak: number
	/** Share of the energy under 120 Hz (rumble) and over 8 kHz (air, or hiss), 0-1. */
	low: number
	high: number
}

const samples = (seconds: number) => Math.round(seconds * RATE)
const db = (ratio: number) => 20 * Math.log10(Math.max(ratio, 1e-9))

/**
 * Deterministic pink noise (-3 dB/oct via Paul Kellet's 7-stage filter), normalized to unit RMS.
 * Sounds like warm natural air instead of fizzy white static.
 */
function pinkNoise(seconds: number, seed: number) {
	const warmup = 512
	const len = samples(seconds)
	const out = new Float32Array(len)
	let state = seed
	let b0 = 0
	let b1 = 0
	let b2 = 0
	let b3 = 0
	let b4 = 0
	let b5 = 0
	let b6 = 0
	let sumSq = 0
	for (let i = -warmup; i < len; i++) {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		const w = ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1
		b0 = 0.99886 * b0 + w * 0.0555179
		b1 = 0.99332 * b1 + w * 0.0750759
		b2 = 0.969 * b2 + w * 0.153852
		b3 = 0.8665 * b3 + w * 0.3104856
		b4 = 0.55 * b4 + w * 0.5329522
		b5 = -0.7616 * b5 - w * 0.016898
		const y = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
		b6 = w * 0.115926
		if (i >= 0) {
			out[i] = y
			sumSq += y * y
		}
	}
	const rms = Math.sqrt(sumSq / Math.max(1, len)) || 1
	for (let i = 0; i < len; i++) out[i] /= rms
	return out
}

/** Smooth brownian-tilted noise (-6 dB/oct), normalized to unit RMS, for deep silky air. */
function brownNoise(seconds: number, seed: number) {
	const pink = pinkNoise(seconds, seed)
	const out = filter(pink, 'low', 420, 0.65)
	let sumSq = 0
	for (let i = 0; i < out.length; i++) sumSq += out[i] * out[i]
	const rms = Math.sqrt(sumSq / Math.max(1, out.length)) || 1
	for (let i = 0; i < out.length; i++) out[i] /= rms
	return out
}

/** A sine whose frequency and loudness follow `freq(t)` and `amp(t)`. */
function tone(seconds: number, freq: (t: number) => number, amp: (t: number) => number) {
	const out = new Float32Array(samples(seconds))
	let phase = 0
	for (let i = 0; i < out.length; i++) {
		const t = i / RATE
		phase += (2 * Math.PI * freq(t)) / RATE
		out[i] = Math.sin(phase) * amp(t)
	}
	return out
}

/** A smooth raised-cosine rise from 0 to 1 over `seconds`, so nothing starts with a digital click. */
const attack = (t: number, seconds: number) => (t >= seconds ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * t) / seconds))

/** Smooth raised-cosine fade-out over the final `seconds` of a buffer so dry voices never step-click. */
function fadeEnd(buf: Float32Array, seconds = 0.08) {
	const n = Math.min(samples(seconds), buf.length)
	for (let i = 0; i < n; i++) {
		const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / n)
		buf[buf.length - 1 - i] *= g
	}
	return buf
}

/** Gentle warm saturation that adds subtle harmonic richness without harsh fuzz. */
const softSat = (x: number, drive: number) => Math.tanh(x * drive) / Math.tanh(drive)

/**
 * A state-variable filter (Zavalishin's, stable while its cutoff moves): low, band or high pass at
 * `cutoff` Hz, which may change per sample. 12 dB per octave; run it twice for a steeper edge.
 */
function filter(input: Float32Array, mode: 'low' | 'band' | 'high', cutoff: number | ((i: number) => number), q = 0.707) {
	const out = new Float32Array(input.length)
	const k = 1 / q
	let ic1 = 0
	let ic2 = 0
	let g = 0
	let a1 = 0
	let a2 = 0
	let a3 = 0
	const tune = (hz: number) => {
		g = Math.tan((Math.PI * Math.max(12, Math.min(hz, RATE * 0.45))) / RATE)
		a1 = 1 / (1 + g * (g + k))
		a2 = g * a1
		a3 = g * a2
	}
	if (typeof cutoff === 'number') tune(cutoff)
	for (let i = 0; i < input.length; i++) {
		if (typeof cutoff === 'function' && (i & 3) === 0) tune(cutoff(i))
		const v3 = input[i] - ic2
		const v1 = a1 * ic1 + a2 * v3
		const v2 = ic2 + a2 * ic1 + a3 * v3
		ic1 = 2 * v1 - ic1
		ic2 = 2 * v2 - ic2
		out[i] = mode === 'low' ? v2 : mode === 'band' ? v1 : input[i] - k * v1 - v2
	}
	return out
}

/** 24 dB/oct cascaded SVF for clean spectral rolloff without harsh fizz or sub rumble. */
const filter24 = (input: Float32Array, mode: 'low' | 'band' | 'high', cutoff: number | ((i: number) => number), q = 0.707) =>
	filter(filter(input, mode, cutoff, q), mode, cutoff, q)

/** Adds `source * gain` into `target` from `at` seconds on. */
function add(target: Float32Array, source: Float32Array, gain = 1, at = 0) {
	const offset = samples(at)
	for (let i = 0; i < source.length && i + offset < target.length; i++) target[i + offset] += source[i] * gain
}

/** Deterministic PRNG in [0, 1) for building smooth velvet-noise impulse responses. */
function nextRand(state: { s: number }) {
	state.s = (state.s + 0x6d2b79f5) | 0
	let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Short smooth allpass diffuser that multiplies reflection density without metallic coloration. */
function diffuse(input: Float32Array, delayMs: number, g: number) {
	const delay = Math.max(1, Math.round((delayMs * RATE) / 1000))
	const out = new Float32Array(input.length)
	const buf = new Float32Array(delay)
	for (let i = 0; i < input.length; i++) {
		const idx = i % delay
		const z = buf[idx]
		const v = input[i] + z * g
		buf[idx] = v
		out[i] = z - v * g
	}
	return out
}

/**
 * Smooth, coloration-free studio space using dual-band jittered velvet-noise convolution + prime
 * allpass diffusion. Unlike short comb-filter reverbs, velvet noise has zero periodic flutter and
 * naturally absorbs highs faster than lows; extends the output so tails never chop abruptly.
 */
function velvetRoom(
	dry: Stereo | Float32Array,
	{
		decay = 0.5,
		mix = 0.16,
		preDelayMs = 6,
		highCut = 4200,
		lowCut = 120,
		seed = 101
	}: { decay?: number; mix?: number; preDelayMs?: number; highCut?: number; lowCut?: number; seed?: number }
): Stereo {
	const dryL = fadeEnd((dry instanceof Float32Array ? dry : dry.left).slice(), 0.04)
	const dryR = fadeEnd((dry instanceof Float32Array ? dry : dry.right).slice(), 0.04)
	const tailPad = samples(decay * 1.25 + preDelayMs / 1000)
	const outLen = dryL.length + tailPad

	// Skip silent trailing samples of `dry` during sparse convolution so short taps stay fast.
	let activeEnd = dryL.length
	while (activeEnd > 0 && Math.abs(dryL[activeEnd - 1]) < 1e-6 && Math.abs(dryR[activeEnd - 1]) < 1e-6) activeEnd--

	const renderSide = (src: Float32Array, chSeed: number, diffA: number, diffB: number) => {
		const out = new Float32Array(outLen)
		for (let i = 0; i < src.length; i++) out[i] = src[i]
		if (mix <= 0 || activeEnd === 0) return out

		// Split into warm body (full decay) and damped air (faster decay), like a real studio room.
		const shaped = filter(src.subarray(0, activeEnd), 'high', lowCut, 0.707)
		const warm = filter(shaped, 'low', highCut, 0.707)
		const air = filter(shaped, 'low', Math.min(highCut * 1.9, 8500), 0.707)
		for (let i = 0; i < air.length; i++) air[i] -= warm[i]

		const wet = new Float32Array(outLen)
		const rng = { s: chSeed }
		const pre = Math.round((preDelayMs * RATE) / 1000)
		const tapCount = Math.max(64, Math.min(180, Math.round(decay * 170)))
		const grid = Math.max(1, Math.floor((decay * 1.1 * RATE) / tapCount))

		let normWarm = 0
		let normAir = 0
		const taps: { offset: number; wWarm: number; wAir: number }[] = []
		for (let k = 0; k < tapCount; k++) {
			const offset = pre + k * grid + Math.floor(nextRand(rng) * grid * 0.92)
			const tSec = (offset - pre) / RATE
			const sign = nextRand(rng) < 0.5 ? -1 : 1
			const envWarm = 10 ** ((-3 * tSec) / Math.max(0.04, decay))
			const envAir = 10 ** ((-3 * tSec) / Math.max(0.025, decay * 0.42))
			const wWarm = sign * envWarm
			const wAir = sign * envAir * 0.65
			normWarm += wWarm * wWarm
			normAir += wAir * wAir
			taps.push({ offset, wWarm, wAir })
		}
		const gainWarm = 1 / Math.sqrt(normWarm || 1)
		const gainAir = 1 / Math.sqrt(normAir || 1)

		for (const tap of taps) {
			const off = tap.offset
			const gw = tap.wWarm * gainWarm
			const ga = tap.wAir * gainAir
			const limit = Math.min(activeEnd, outLen - off)
			for (let i = 0; i < limit; i++) {
				wet[i + off] += warm[i] * gw + air[i] * ga
			}
		}

		// Two short prime allpass diffusers turn discrete velvet taps into silky continuous air.
		const diffused = filter(diffuse(diffuse(wet, diffA, 0.52), diffB, 0.48), 'low', Math.min(highCut * 1.6, 8000), 0.707)
		for (let i = 0; i < outLen; i++) out[i] += diffused[i] * mix
		return out
	}

	return {
		left: renderSide(dryL, seed, 4.3, 9.7),
		right: renderSide(dryR, seed + 137, 5.1, 11.3)
	}
}

/**
 * Silky air pass-by: pink/brown noise through cascaded 24 dB/oct log-frequency filters with a
 * C2-continuous raised-cosine swell (zero slope kink at the peak, zero white-noise static hiss)
 * and gentle stereo motion.
 */
function sweep({
	seconds,
	peakAt,
	low,
	high,
	tail,
	q,
	warmth,
	hp,
	lpCap,
	panDrift,
	coreGain,
	seed
}: {
	seconds: number
	peakAt: number
	low: number
	high: number
	tail: number
	q: number
	warmth: number
	hp: number
	lpCap: number
	panDrift: number
	coreGain: number
	seed: number
}): Stereo {
	const len = samples(seconds)
	// C2-smooth asymmetric bell: zero slope at start, peak, and end.
	const swellAt = (tFrac: number) => {
		if (tFrac <= 0 || tFrac >= 1) return 0
		const u = tFrac < peakAt ? tFrac / peakAt : (1 - tFrac) / (1 - peakAt)
		const c = 0.5 - 0.5 * Math.cos(Math.PI * u)
		return tFrac < peakAt ? c ** 1.35 : c ** 1.65
	}
	const env = new Float32Array(len)
	for (let i = 0; i < len; i++) env[i] = swellAt(i / len)

	const bodyCutoff = (i: number) => {
		const frac = i / len
		const from = frac < peakAt ? low : tail
		const curve = env[i] ** 0.72
		return from * (high / from) ** curve
	}
	const sheenCutoff = (i: number) => Math.min(lpCap, bodyCutoff(i) * 1.65)

	const buildVoice = (voiceSeed: number) => {
		const p = pinkNoise(seconds, voiceSeed)
		const b = brownNoise(seconds, voiceSeed + 31)
		const src = new Float32Array(len)
		for (let i = 0; i < len; i++) src[i] = p[i] * (1 - warmth) + b[i] * warmth

		const sweptBody = filter24(src, 'low', bodyCutoff, q)
		const sweptBand = filter(src, 'band', sheenCutoff, 0.85)
		const out = new Float32Array(len)
		for (let i = 0; i < len; i++) {
			out[i] = (sweptBody[i] * 0.85 + sweptBand[i] * 0.42) * env[i]
		}
		return filter24(filter24(out, 'high', hp, 0.707), 'low', lpCap, 0.707)
	}

	const mid = buildVoice(seed)
	const side = buildVoice(seed + 19)

	// Optional whisper-soft warm tonal breath inside the center of a cinema whoosh.
	if (coreGain > 0) {
		const chord = new Float32Array(len)
		for (const [hz, g] of [
			[196.0, 0.45],
			[293.66, 0.35],
			[440.0, 0.2]
		] as const) {
			const t = tone(
				seconds,
				(sec) => hz * (0.94 + 0.1 * swellAt(sec / seconds)),
				(sec) => swellAt(sec / seconds) ** 1.4
			)
			add(chord, t, g)
		}
		const softCore = filter24(chord, 'low', bodyCutoff, 0.707)
		add(mid, softCore, coreGain)
	}

	const left = new Float32Array(len)
	const right = new Float32Array(len)
	for (let i = 0; i < len; i++) {
		const p = (i / len) * 2 - 1 // -1 .. +1 subtle L->R pass-by motion
		const lGain = 1 - p * panDrift
		const rGain = 1 + p * panDrift
		left[i] = mid[i] * lGain + side[i] * 0.38
		right[i] = mid[i] * rGain - side[i] * 0.38
	}
	return { left, right }
}

/** Every kit sound: modern, smooth studio synthesis and the level its loudest 50 ms sits at, in dBFS. */
const KIT: Record<string, { level: number; what: string; build: () => Stereo }> = {
	click: {
		level: -20,
		what: 'a clean, matte tactile tap for a pointer click',
		build: () => {
			// Tight damped micro-thump + rounded wooden-matte transient: close, dry, zero metallic ring.
			const dur = 0.08
			const out = new Float32Array(samples(dur))
			const body = tone(
				dur,
				(t) => 115 + 240 * Math.exp(-t / 0.0045),
				(t) => attack(t, 0.0012) * Math.exp(-t / 0.0085)
			)
			const snapNoise = pinkNoise(0.025, 11).map((v, i) => v * attack(i / RATE, 0.0006) * Math.exp(-i / RATE / 0.0024))
			const snap = filter24(filter(snapNoise, 'band', 2350, 1.05), 'low', 5600, 0.707)
			const skin = tone(
				0.02,
				(t) => 920 + 620 * Math.exp(-t / 0.002),
				(t) => attack(t, 0.0008) * Math.exp(-t / 0.0032)
			)
			add(out, body, 1.0)
			add(out, snap, 0.85)
			add(out, skin, 0.35)
			const shaped = filter24(filter(out, 'high', 85, 0.707), 'low', 6200, 0.707)
			return velvetRoom(shaped, { decay: 0.09, mix: 0.06, preDelayMs: 3, highCut: 3400, lowCut: 180, seed: 11 })
		}
	},
	tick: {
		level: -25,
		what: 'a crisp, subtle haptic tick for a value or status changing',
		build: () => {
			// Feather-light precision detent: ultra-short woody settle, no high-pitched squeak.
			const dur = 0.055
			const out = new Float32Array(samples(dur))
			const detent = tone(
				dur,
				(t) => 660 + 640 * Math.exp(-t / 0.0028),
				(t) => attack(t, 0.0011) * Math.exp(-t / 0.0046)
			)
			const tipNoise = pinkNoise(0.016, 23).map((v, i) => v * attack(i / RATE, 0.0007) * Math.exp(-i / RATE / 0.0018))
			const tip = filter(tipNoise, 'band', 2900, 1.1)
			add(out, detent, 1.0)
			add(out, tip, 0.48)
			const shaped = filter24(filter24(out, 'high', 420, 0.707), 'low', 5400, 0.707)
			return velvetRoom(shaped, { decay: 0.07, mix: 0.05, preDelayMs: 2, highCut: 3600, lowCut: 420, seed: 23 })
		}
	},
	pop: {
		level: -21,
		what: 'a smooth, rounded tactile pop for something appearing: a card, a row, a tooltip',
		build: () => {
			// Restrained, velvety pitch-settled UI bubble: warm and matte, never a cartoon water-bloop.
			const dur = 0.16
			const out = new Float32Array(samples(dur))
			const freq = (t: number) => 410 - 190 * Math.exp(-t / 0.011)
			const body = tone(dur, freq, (t) => attack(t, 0.0018) * Math.exp(-t / 0.023))
			const warmth = tone(
				0.08,
				(t) => 155 + 55 * Math.exp(-t / 0.008),
				(t) => attack(t, 0.0015) * Math.exp(-t / 0.014)
			)
			const sheen = tone(dur, (t) => 2 * freq(t), (t) => attack(t, 0.002) * Math.exp(-t / 0.01))
			const lipNoise = pinkNoise(0.02, 31).map((v, i) => v * attack(i / RATE, 0.0007) * Math.exp(-i / RATE / 0.0025))
			const lip = filter(lipNoise, 'band', 1550, 1.0)
			add(out, body, 1.0)
			add(out, warmth, 0.34)
			add(out, sheen, 0.1)
			add(out, lip, 0.14)
			const shaped = filter24(filter(out, 'high', 90, 0.707), 'low', 3600, 0.707)
			return velvetRoom(shaped, { decay: 0.14, mix: 0.08, preDelayMs: 4, highCut: 3200, lowCut: 160, seed: 31 })
		}
	},
	whoosh: {
		level: -20,
		what: 'silky stereo air for a scene transition; it swells smoothly, peaks on the cut and dissolves',
		build: () => {
			const dry = sweep({
				seconds: 0.78,
				peakAt: 0.44,
				low: 220,
				high: 1850,
				tail: 260,
				q: 0.72,
				warmth: 0.34,
				hp: 165,
				lpCap: 7200,
				panDrift: 0.24,
				coreGain: 0.08,
				seed: 41
			})
			return velvetRoom(dry, { decay: 0.34, mix: 0.12, preDelayMs: 8, highCut: 4200, lowCut: 180, seed: 41 })
		}
	},
	swipe: {
		level: -23,
		what: 'a light, brisk silk brush for a quick move: a camera pan, a wipe, a card sliding',
		build: () => {
			const dry = sweep({
				seconds: 0.35,
				peakAt: 0.4,
				low: 500,
				high: 3000,
				tail: 660,
				q: 0.78,
				warmth: 0.15,
				hp: 240,
				lpCap: 8400,
				panDrift: 0.2,
				coreGain: 0,
				seed: 53
			})
			return velvetRoom(dry, { decay: 0.18, mix: 0.08, preDelayMs: 5, highCut: 5200, lowCut: 240, seed: 53 })
		}
	},
	hit: {
		level: -13,
		what: 'a deep, clean studio impact for the logo or the one big moment',
		build: () => {
			// Modern cinema sub-boom + warm upper-bass punch (audible on phone speakers) + dark velvet hall.
			const dur = 1.9
			const out = new Float32Array(samples(dur))
			const sub = tone(
				dur,
				(t) => 44 + 58 * Math.exp(-t / 0.034),
				(t) => attack(t, 0.0035) * Math.exp(-t / 0.25)
			)
			// Warm saturation adds rich 2nd/3rd harmonics so laptop & phone speakers feel the weight.
			add(out, sub.map((v) => softSat(v, 1.75)), 0.76)

			// Tight warm chest punch (130-260 Hz): drops fast so it reads as solid weight, not a pitched tom.
			const punch = tone(
				0.4,
				(t) => 126 + 145 * Math.exp(-t / 0.017),
				(t) => attack(t, 0.002) * Math.exp(-t / 0.058)
			)
			add(out, punch.map((v) => softSat(v, 1.6)), 0.9)

			// Damped low-passed felt impact right on t=0 for crisp transient clarity across all speakers.
			const feltNoise = pinkNoise(0.22, 61).map((v, i) => v * attack(i / RATE, 0.0018) * Math.exp(-i / RATE / 0.016))
			const felt = filter24(filter(feltNoise, 'high', 180, 0.707), 'low', 1450, 0.707)
			add(out, felt, 0.95)

			// Warm low-mid harmonic bloom nested smoothly behind the impact.
			const pad = new Float32Array(samples(dur))
			for (const [hz, g] of [
				[146.83, 0.6],
				[220.0, 0.48],
				[293.66, 0.3],
				[440.0, 0.14]
			] as const) {
				add(
					pad,
					tone(
						dur,
						() => hz,
						(t) => attack(t, 0.014) * Math.exp(-t / 0.28)
					),
					g
				)
			}
			add(out, filter24(pad, 'low', 920, 0.707), 0.36)

			const shaped = fadeEnd(filter24(filter24(out, 'high', 30, 0.707), 'low', 4200, 0.707), 0.25)
			return velvetRoom(shaped, { decay: 0.85, mix: 0.24, preDelayMs: 10, highCut: 1800, lowCut: 70, seed: 61 })
		}
	},
	shimmer: {
		level: -22,
		what: 'a warm, luminous glass chord for a success state',
		build: () => {
			// Cohesive Dmaj9 glass-chord bloom with soft stereo chorus detune and silky velvet hall.
			const dur = 1.75
			const left = new Float32Array(samples(dur))
			const right = new Float32Array(samples(dur))
			const notes = [
				{ hz: 587.33, at: 0.0, ring: 0.26, gain: 0.92 }, // D5 root lands right on the cue
				{ hz: 880.0, at: 0.002, ring: 0.24, gain: 0.66 }, // A5 fifth
				{ hz: 1318.51, at: 0.016, ring: 0.22, gain: 0.42 }, // E6 luminous 9th
				{ hz: 1479.98, at: 0.034, ring: 0.19, gain: 0.28 } // F#6 warm major 3rd sheen
			]
			const detune = 2 ** (2.5 / 1200) // subtle +-2.5 cent stereo width
			for (const note of notes) {
				const len = dur - note.at
				const voice = (hz: number) => {
					const v = new Float32Array(samples(len))
					// Warm pure fundamental + whisper-soft 2nd harmonic (no clangy metallic overtone).
					add(
						v,
						tone(
							len,
							() => hz,
							(t) => attack(t, 0.0035) * Math.exp(-t / note.ring)
						),
						1.0
					)
					add(
						v,
						tone(
							len,
							() => hz * 2,
							(t) => attack(t, 0.0025) * Math.exp(-t / (note.ring * 0.34))
						),
						0.12
					)
					return v
				}
				add(left, voice(note.hz / detune), note.gain, note.at)
				add(right, voice(note.hz * detune), note.gain, note.at)
			}
			// Tiny soft felt-glass touch right on onset so it feels physical, never sterile.
			const touchL = filter(
				pinkNoise(0.03, 71).map((v, i) => v * attack(i / RATE, 0.0012) * Math.exp(-i / RATE / 0.0035)),
				'band',
				2200,
				0.9
			)
			const touchR = filter(
				pinkNoise(0.03, 73).map((v, i) => v * attack(i / RATE, 0.0012) * Math.exp(-i / RATE / 0.0035)),
				'band',
				2200,
				0.9
			)
			add(left, touchL, 0.1)
			add(right, touchR, 0.1)

			const dry: Stereo = {
				left: fadeEnd(filter24(filter24(left, 'high', 360, 0.707), 'low', 6800, 0.707), 0.25),
				right: fadeEnd(filter24(filter24(right, 'high', 360, 0.707), 'low', 6800, 0.707), 0.25)
			}
			return velvetRoom(dry, { decay: 0.72, mix: 0.26, preDelayMs: 12, highCut: 4800, lowCut: 360, seed: 71 })
		}
	}
}

export const KIT_SOUNDS = Object.fromEntries(Object.entries(KIT).map(([name, { what }]) => [name, what]))

/** A kit sound, at its designed level, faded out at its end. */
export function kitSound(name: string): Stereo {
	const sound = KIT[name]
	if (!sound) throw new Error(`no kit sound "${name}"; the kit has: ${Object.keys(KIT).join(', ')}`)
	return atLevel(trimmed(sound.build(), -74), sound.level)
}

/** The mean power of both sides per sample: what loudness is measured on. */
function power({ left, right }: Stereo) {
	const out = new Float64Array(left.length)
	for (let i = 0; i < out.length; i++) out[i] = (left[i] * left[i] + right[i] * right[i]) / 2
	return out
}

/** The loudest `window` seconds of a sound: its level in dBFS and the time of its middle. */
export function loudest(sound: Stereo, window: number) {
	const energy = power(sound)
	const width = Math.max(1, Math.min(energy.length, samples(window)))
	let sum = 0
	let best = 0
	let bestEnd = width
	for (let i = 0; i < energy.length; i++) {
		sum += energy[i]
		if (i >= width) sum -= energy[i - width]
		if (i >= width - 1 && sum > best) {
			best = sum
			bestEnd = i + 1
		}
	}
	return { level: db(Math.sqrt(best / width)), time: (bestEnd - width / 2) / RATE }
}

/** Measures a sound: see `SoundCard`. */
export function soundCard(sound: Stereo): SoundCard {
	const energy = power(sound)
	let top = 0
	let total = 0
	for (let i = 0; i < energy.length; i++) {
		top = Math.max(top, Math.abs(sound.left[i]), Math.abs(sound.right[i]))
		total += energy[i]
	}
	const share = (mode: 'low' | 'high', hz: number) => {
		const band = { left: filter(filter(sound.left, mode, hz), mode, hz), right: filter(filter(sound.right, mode, hz), mode, hz) }
		return Math.min(1, power(band).reduce((sum, value) => sum + value, 0) / (total || 1))
	}
	return {
		seconds: sound.left.length / RATE,
		anchor: loudest(sound, 0.01).time,
		level: loudest(sound, 0.05).level,
		peak: db(top),
		low: share('low', 120),
		high: share('high', 8000)
	}
}

/**
 * Cuts the silence before a sound (keeping 2 ms, so it starts on its cue) and after it, keeps at
 * most `longest` seconds, and fades the last 30 ms so the end never clicks.
 */
export function trimmed({ left, right }: Stereo, floorDb = -60, longest = Number.POSITIVE_INFINITY): Stereo {
	let top = 0
	for (let i = 0; i < left.length; i++) top = Math.max(top, Math.abs(left[i]), Math.abs(right[i]))
	const floor = top * 10 ** (floorDb / 20)
	const loud = (i: number) => Math.abs(left[i]) > floor || Math.abs(right[i]) > floor
	let start = 0
	while (start < left.length - 1 && !loud(start)) start++
	let end = left.length - 1
	while (end > start && !loud(end)) end--
	start = Math.max(0, start - samples(0.002))
	end = Math.min(left.length, end + samples(0.03), start + samples(longest))
	const cut = { left: left.slice(start, end), right: right.slice(start, end) }
	const fade = Math.min(samples(0.03), cut.left.length)
	for (let i = 0; i < fade; i++) {
		const gain = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade)
		cut.left[cut.left.length - 1 - i] *= gain
		cut.right[cut.right.length - 1 - i] *= gain
	}
	return cut
}

/**
 * Scales a sound so its loudest 50 ms sits at `level` dBFS, and lower when a sample would pass
 * -1 dBFS: turned down, never limited, so a transient keeps its shape.
 */
export function atLevel(sound: Stereo, level: number): Stereo {
	const card = soundCard(sound)
	const gain = 10 ** (Math.min(level - card.level, -1 - card.peak) / 20)
	return { left: sound.left.map((value) => value * gain), right: sound.right.map((value) => value * gain) }
}

/** A generated or recorded effect without what makes it sound cheap: rumble under 120 Hz, cut at 24 dB per octave. */
export function withoutRumble({ left, right }: Stereo): Stereo {
	const clean = (side: Float32Array) => filter(filter(side, 'high', 120), 'high', 120)
	return { left: clean(left), right: clean(right) }
}

/** The level of a stretch of sound, in dBFS: what is playing under a cue. */
export function levelBetween(sound: Stereo, from: number, to: number) {
	const { left, right } = sound
	const start = Math.max(0, samples(from))
	const end = Math.min(left.length, samples(to))
	let sum = 0
	for (let i = start; i < end; i++) sum += (left[i] * left[i] + right[i] * right[i]) / 2
	return end > start ? db(Math.sqrt(sum / (end - start))) : -120
}

/** A 48 kHz, 24-bit stereo WAV file. */
export function wav({ left, right }: Stereo) {
	const bytes = left.length * 6
	const out = Buffer.alloc(44 + bytes)
	out.write('RIFF', 0)
	out.writeUInt32LE(36 + bytes, 4)
	out.write('WAVEfmt ', 8)
	out.writeUInt32LE(16, 16)
	out.writeUInt16LE(1, 20) // PCM
	out.writeUInt16LE(2, 22)
	out.writeUInt32LE(RATE, 24)
	out.writeUInt32LE(RATE * 6, 28)
	out.writeUInt16LE(6, 32)
	out.writeUInt16LE(24, 34)
	out.write('data', 36)
	out.writeUInt32LE(bytes, 40)
	for (let i = 0; i < left.length; i++) {
		out.writeIntLE(Math.round(Math.max(-1, Math.min(1, left[i])) * 8388607), 44 + i * 6, 3)
		out.writeIntLE(Math.round(Math.max(-1, Math.min(1, right[i])) * 8388607), 47 + i * 6, 3)
	}
	return out
}

/** Any audio file as 48 kHz stereo samples, decoded by ffmpeg. */
export async function readAudio(file: string): Promise<Stereo> {
	const decoder = Bun.spawn(['ffmpeg', '-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(RATE), '-'], { stdout: 'pipe', stderr: 'pipe' })
	const raw = new Float32Array(await new Response(decoder.stdout).arrayBuffer())
	if ((await decoder.exited) !== 0) throw new Error(`cannot read ${file}: ${(await new Response(decoder.stderr).text()).trim()}`)
	const left = new Float32Array(raw.length / 2)
	const right = new Float32Array(raw.length / 2)
	for (let i = 0; i < left.length; i++) {
		left[i] = raw[i * 2]
		right[i] = raw[i * 2 + 1]
	}
	return { left, right }
}

/** One line for a sound: what an agent reads instead of listening. */
export function describeSound(card: SoundCard) {
	const notes = [
		card.low > 0.7 && 'mostly under 120 Hz, which a phone speaker does not play',
		card.peak > -1.5 && 'peaks at full scale (clipped or limited)'
	].filter(Boolean)
	return `${card.seconds.toFixed(2)}s, loudest at ${card.anchor.toFixed(2)}s, level ${card.level.toFixed(1)} dBFS, peak ${card.peak.toFixed(1)} dBFS, ${Math.round(card.low * 100)}% low / ${Math.round(card.high * 100)}% air${notes.length ? `; ${notes.join('; ')}` : ''}`
}

/** Beat grid measured from a music track, so cuts and hits land on the pulse instead of guesses. */
export type BeatAnalysis = {
	bpm: number | null
	interval: number | null
	phase: number
	confidence: number
	usable: boolean
	beats: number[]
	bars: number[]
}

/**
 * Measures the beat grid of a stereo track: 10 ms log-RMS onset flux, prior-weighted
 * autocorrelation across 60-190 BPM with octave disambiguation, and least-squares grid
 * refinement so non-integer tempos (e.g. 95 or 128 BPM) never drift across a film.
 */
export function analyzeBeats(sound: Stereo): BeatAnalysis {
	const empty: BeatAnalysis = { bpm: null, interval: null, phase: 0, confidence: 0, usable: false, beats: [], bars: [] }
	const energy = power(sound)
	const block = Math.round(RATE * 0.01) // 480 samples = exact 10 ms at 48 kHz
	const step = block / RATE
	const frames = Math.floor(energy.length / block)
	const seconds = energy.length / RATE
	if (frames < 40) return empty

	const env = new Float64Array(frames)
	for (let f = 0; f < frames; f++) {
		let sum = 0
		const start = f * block
		for (let i = 0; i < block; i++) sum += energy[start + i]
		env[f] = Math.sqrt(sum / block)
	}

	// Half-wave rectified first difference of log energy, with local mean removed.
	const rawFlux = new Float64Array(frames)
	for (let f = 1; f < frames; f++) {
		rawFlux[f] = Math.max(0, Math.log(env[f] + 1e-6) - Math.log(env[f - 1] + 1e-6))
	}
	const flux = new Float64Array(frames)
	const meanRad = 40
	let winSum = 0
	for (let f = 0; f < Math.min(meanRad, frames); f++) winSum += rawFlux[f]
	for (let f = 0; f < frames; f++) {
		if (f + meanRad < frames) winSum += rawFlux[f + meanRad]
		if (f - meanRad - 1 >= 0) winSum -= rawFlux[f - meanRad - 1]
		const count = Math.min(frames, f + meanRad + 1) - Math.max(0, f - meanRad)
		flux[f] = Math.max(0, rawFlux[f] - winSum / count)
	}

	// Pick onset peaks above local median + 1.5 * MAD with 60 ms refractory period.
	const onsets: { t: number; strength: number }[] = []
	const peakRad = 100
	let lastPeak = -6
	for (let f = 1; f < frames - 1; f++) {
		if (flux[f] <= 0 || flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue
		if (f - lastPeak < 6) continue
		const lo = Math.max(0, f - peakRad)
		const hi = Math.min(frames, f + peakRad + 1)
		const slice = Array.from(flux.subarray(lo, hi)).sort((a, b) => a - b)
		const median = slice[Math.floor(slice.length / 2)]
		const devs = slice.map((v) => Math.abs(v - median)).sort((a, b) => a - b)
		const mad = devs[Math.floor(devs.length / 2)]
		if (flux[f] > median + Math.max(1.5 * mad, 0.05)) {
			onsets.push({ t: f * step, strength: flux[f] })
			lastPeak = f
		}
	}
	if (onsets.length < 4) return empty

	// Autocorrelation across 60-190 BPM; unweighted z-score grades real periodicity.
	const minLag = Math.max(1, Math.floor(60 / 190 / step))
	const maxLag = Math.min(frames - 1, Math.ceil(60 / 60 / step))
	if (minLag >= maxLag) return empty

	let fluxMean = 0
	for (let f = 0; f < frames; f++) fluxMean += flux[f]
	fluxMean /= frames
	const centred = flux.map((v) => v - fluxMean)
	let zero = 0
	for (let f = 0; f < frames; f++) zero += centred[f] * centred[f]
	if (zero <= 1e-12) return empty

	const ac = new Float64Array(maxLag + 1)
	const acVals: number[] = []
	for (let lag = minLag; lag <= maxLag; lag++) {
		let sum = 0
		for (let f = lag; f < frames; f++) sum += centred[f] * centred[f - lag]
		ac[lag] = sum / zero
		acVals.push(ac[lag])
	}
	const meanAc = acVals.reduce((s, v) => s + v, 0) / acVals.length
	const sdAc = Math.sqrt(acVals.reduce((s, v) => s + (v - meanAc) ** 2, 0) / acVals.length)

	let bestLag = minLag
	let bestScore = -Infinity
	for (let lag = minLag; lag <= maxLag; lag++) {
		const bpm = 60 / (lag * step)
		const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.8) ** 2)
		const score = ac[lag] * prior
		if (score > bestScore) {
			bestScore = score
			bestLag = lag
		}
	}
	if (ac[bestLag] <= 0) return empty

	const gridScore = (iv: number, ph: number) => {
		const tol = iv / 8
		let caught = 0
		for (const onset of onsets) {
			const dist = (((onset.t - ph) % iv) + iv) % iv
			if (Math.min(dist, iv - dist) <= tol) caught += onset.strength
		}
		const points = Math.max(1, Math.floor(seconds / iv))
		return caught / points
	}
	const bestPhase = (iv: number) => {
		const steps = Math.max(8, Math.round(iv / step))
		let bestPh = 0
		let best = -1
		for (let k = 0; k < steps; k++) {
			const ph = (k * iv) / steps
			const sc = gridScore(iv, ph)
			if (sc > best) {
				best = sc
				bestPh = ph
			}
		}
		return { phase: bestPh, score: best }
	}

	// Octave disambiguation: test half and double intervals.
	let interval = bestLag * step
	let { phase, score } = bestPhase(interval)
	for (const factor of [0.5, 2]) {
		const alt = interval * factor
		if (alt < 60 / 190 || alt > 60 / 60) continue
		const cand = bestPhase(alt)
		if (cand.score > score * 1.15) {
			interval = alt
			phase = cand.phase
			score = cand.score
		}
	}

	// Least-squares refinement of interval and phase against matched onsets to eliminate step rounding drift.
	const matched: { n: number; t: number; w: number }[] = []
	for (const onset of onsets) {
		const n = Math.round((onset.t - phase) / interval)
		if (Math.abs(onset.t - (phase + n * interval)) <= interval / 8) {
			matched.push({ n, t: onset.t, w: onset.strength })
		}
	}
	if (matched.length >= 3) {
		let sw = 0
		let sn = 0
		let st = 0
		let snn = 0
		let snt = 0
		for (const m of matched) {
			sw += m.w
			sn += m.w * m.n
			st += m.w * m.t
			snn += m.w * m.n * m.n
			snt += m.w * m.n * m.t
		}
		const denom = sw * snn - sn * sn
		if (denom > 1e-9) {
			const refIv = (sw * snt - sn * st) / denom
			const refPh = (st - refIv * sn) / sw
			if (refIv >= 60 / 190 && refIv <= 60 / 60 && Math.abs(refIv - interval) < interval * 0.05) {
				interval = refIv
				phase = ((refPh % interval) + interval) % interval
			}
		}
	}

	const round3 = (t: number) => Math.round(t * 1000) / 1000
	const beats: number[] = []
	let n = phase - interval >= -0.01 ? -1 : 0
	for (; ; n++) {
		const t = phase + n * interval
		if (t > seconds + 1e-6) break
		beats.push(round3(Math.max(0, t)))
	}

	// Pick downbeat phase (0..3) with highest summed local RMS energy to mark 4-beat bars.
	const barEnergy = [0, 0, 0, 0]
	for (const [i, t] of beats.entries()) {
		const f = Math.min(frames - 1, Math.max(0, Math.round(t / step)))
		barEnergy[i % 4] += env[f]
	}
	const downbeat = barEnergy.indexOf(Math.max(...barEnergy))
	const bars = beats.filter((_, i) => i % 4 === downbeat)

	const aligned = onsets.filter((o) => {
		const dist = (((o.t - phase) % interval) + interval) % interval
		return Math.min(dist, interval - dist) <= interval / 8
	}).length
	const z = sdAc > 0 ? (ac[bestLag] - meanAc) / sdAc : 0
	const periodicity = Math.max(0, Math.min(1, (z - 2) / 4))
	const alignment = aligned / onsets.length
	const confidence = Math.round((0.5 * periodicity + 0.5 * alignment) * 1000) / 1000
	const bpm = Math.round((60 / interval) * 10) / 10
	return {
		bpm,
		interval: Math.round(interval * 10000) / 10000,
		phase: round3(phase),
		confidence,
		usable: confidence >= 0.35 && beats.length >= 4,
		beats,
		bars
	}
}

/** One line summary of a beat measurement, plus the bar times to cut on. */
export function describeBeats(analysis: BeatAnalysis) {
	if (!analysis.bpm || analysis.beats.length === 0) return 'beats: no steady pulse detected (cut on phrases and visual beats instead)'
	const barPreview = analysis.bars.slice(0, 12).map((t) => `${t}s`).join(', ')
	const note = analysis.usable ? '' : ' (low confidence: cut on visual beats rather than the grid)'
	return `beats: ${analysis.bpm} BPM (${analysis.interval}s/beat, ${analysis.beats.length} beats, confidence ${analysis.confidence})${note}\nbars:  ${barPreview}${analysis.bars.length > 12 ? ', ...' : ''}`
}
