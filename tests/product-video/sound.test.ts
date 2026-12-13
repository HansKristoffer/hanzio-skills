import { describe, expect, test } from 'bun:test'
import { KIT_SOUNDS, RATE, analyzeBeats, atLevel, kitSound, levelBetween, loudest, soundCard, trimmed, wav, type Stereo } from '../../.claude/skills/product-video/sound.ts'

const names = Object.keys(KIT_SOUNDS)

describe('the kit', () => {
	test('has the sounds the templates and docs name', () => {
		expect(names).toEqual(['click', 'tick', 'pop', 'whoosh', 'swipe', 'hit', 'shimmer'])
	})

	test.each(names)('%s is the same on every run, finite and under full scale', (name) => {
		const sound = kitSound(name)
		expect(wav(kitSound(name)).equals(wav(sound))).toBe(true)
		expect(sound.left.every(Number.isFinite) && sound.right.every(Number.isFinite)).toBe(true)
		expect(soundCard(sound).peak).toBeLessThan(-1)
	})

	test.each(['click', 'tick', 'pop', 'hit', 'shimmer'])('%s is loudest as it starts, so it lands on its cue', (name) => {
		expect(soundCard(kitSound(name)).anchor).toBeLessThan(0.03)
	})

	test.each(['whoosh', 'swipe'])('%s swells to a peak inside itself and carries no rumble', (name) => {
		const card = soundCard(kitSound(name))
		expect(card.anchor).toBeGreaterThan(card.seconds * 0.25)
		expect(card.anchor).toBeLessThan(card.seconds * 0.6)
		expect(card.low).toBeLessThan(0.02)
	})

	test('keeps its designed balance: the hit over the whoosh over the tick', () => {
		const level = (name: string) => soundCard(kitSound(name)).level
		expect(level('hit')).toBeGreaterThan(level('whoosh') + 4)
		expect(level('whoosh')).toBeGreaterThan(level('tick') + 3)
	})

	test.each(names)('%s has silky highs (no harsh hiss), balanced low end, and decays cleanly without a tail cutoff', (name) => {
		const sound = kitSound(name)
		const card = soundCard(sound)
		expect(card.high).toBeLessThan(0.05)
		expect(card.low).toBeLessThan(0.72)
		const tailLevel = levelBetween(sound, card.seconds * 0.92, card.seconds)
		expect(tailLevel).toBeLessThan(card.level - 35)
	})
})

/** A 1 kHz burst `seconds` long after `lead` seconds of silence. */
function burst(lead: number, seconds: number, gain: number): Stereo {
	const left = new Float32Array(Math.round((lead + seconds + 0.2) * RATE))
	for (let i = Math.round(lead * RATE); i < Math.round((lead + seconds) * RATE); i++) left[i] = Math.sin((2 * Math.PI * 1000 * i) / RATE) * gain
	return { left, right: left.slice() }
}

describe('preparing a sound', () => {
	test('trimmed cuts the silence before a sound, so it starts on its cue', () => {
		const cut = trimmed(burst(0.07, 0.1, 0.5))
		expect(soundCard(cut).anchor).toBeLessThan(0.06)
		expect(cut.left.length / RATE).toBeLessThan(0.15)
	})

	test('trimmed keeps at most the asked length', () => {
		expect(trimmed(burst(0, 1, 0.5), -60, 0.3).left.length / RATE).toBeLessThanOrEqual(0.3)
	})

	test('atLevel sets the loudest 50 ms, and turns a peaky sound down instead of clipping it', () => {
		expect(loudest(atLevel(burst(0, 0.3, 0.1), -18), 0.05).level).toBeCloseTo(-18, 1)
		const loud = atLevel(burst(0, 0.3, 0.1), 6)
		expect(soundCard(loud).peak).toBeLessThanOrEqual(-0.99)
	})

	test('wav writes 24-bit stereo at 48 kHz', () => {
		const file = wav(burst(0, 0.01, 0.5))
		expect(file.toString('ascii', 0, 4)).toBe('RIFF')
		expect(file.readUInt32LE(24)).toBe(48000)
		expect(file.readUInt16LE(34)).toBe(24)
		expect(file.length).toBe(44 + Math.round(0.21 * RATE) * 6)
	})
})

/** A click track at `bpm` for `seconds`, with every 4th beat louder (the downbeat). */
function clickTrack(bpm: number, seconds: number, phase = 0): Stereo {
	const left = new Float32Array(Math.round(seconds * RATE))
	const interval = 60 / bpm
	for (let n = 0; phase + n * interval < seconds - 0.05; n++) {
		const start = Math.round((phase + n * interval) * RATE)
		const amp = n % 4 === 0 ? 0.8 : 0.45
		const len = Math.round(0.035 * RATE)
		for (let i = 0; i < len && start + i < left.length; i++) {
			const t = i / RATE
			left[start + i] += Math.sin(2 * Math.PI * (n % 4 === 0 ? 180 : 900) * t) * amp * Math.exp(-t / 0.01)
		}
	}
	return { left, right: left.slice() }
}

describe('beat detection', () => {
	test('finds 120 BPM and aligns beats and 4-beat bars', () => {
		const res = analyzeBeats(clickTrack(120, 12, 0.1))
		expect(res.usable).toBe(true)
		expect(res.bpm).toBeCloseTo(120, 0)
		expect(res.confidence).toBeGreaterThan(0.5)
		expect(res.beats[0]).toBeCloseTo(0.1, 1)
		expect(res.bars[0]).toBeCloseTo(0.1, 1)
		expect(res.bars[1]).toBeCloseTo(2.1, 1)
	})

	test('refines non-integer intervals without drifting over 24 seconds (95 BPM)', () => {
		const res = analyzeBeats(clickTrack(95, 24, 0.05))
		expect(res.usable).toBe(true)
		expect(res.bpm).toBeCloseTo(95, 0)
		const expected20 = 0.05 + 20 * (60 / 95)
		const nearest = res.beats.reduce((best, t) => (Math.abs(t - expected20) < Math.abs(best - expected20) ? t : best))
		expect(Math.abs(nearest - expected20)).toBeLessThan(0.025)
	})

	test('reports unusable on a flat tone with no rhythm', () => {
		const flat = new Float32Array(RATE * 8).fill(0.1)
		const res = analyzeBeats({ left: flat, right: flat.slice() })
		expect(res.usable).toBe(false)
		expect(res.beats).toEqual([])
	})
})
