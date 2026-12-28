import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RATE, levelBetween, readAudio, wav } from '../../.claude/skills/product-video/sound.ts'
import { mixAudio } from '../../.claude/skills/product-video/video.ts'

const ready = Bun.which('ffmpeg')

/** A 12 s tone, 12 dB louder from the middle on, with a click each second that leaves no room under a peak ceiling. */
function build() {
	const left = new Float32Array(12 * RATE)
	for (let i = 0; i < left.length; i++) {
		left[i] = Math.sin((2 * Math.PI * 440 * i) / RATE) * (i < left.length / 2 ? 0.025 : 0.1)
		if (i % RATE < 20) left[i] = 0.9
	}
	return wav({ left, right: left })
}

const film = (more: object) => ({ duration: 12, cues: [], sections: [], moments: [], source: '', audio: { musicGain: 0, narrationGain: 0, effectsGain: 0, dips: [], ...more } }) as unknown as Parameters<typeof mixAudio>[1]

describe('the mix', () => {
	test.skipIf(!ready)('gets one gain for the whole film, so a build stays a build', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'video-mix-'))
		try {
			await mkdir(join(dir, 'film'))
			await writeFile(join(dir, 'music.wav'), build())
			const encoded = await mixAudio(join(dir, 'film.html'), film({ music: 'music.wav' }))
			const mix = await readAudio(join(dir, 'film/mix.wav'))
			// Between two clicks, in the quiet and in the loud half.
			expect(levelBetween(mix, 8.3, 8.9) - levelBetween(mix, 3.3, 3.9)).toBeCloseTo(12, 0)
			expect((await readAudio(encoded)).left.length / RATE).toBeCloseTo(12, 1)
			expect(existsSync(join(dir, 'film/sound.png'))).toBe(true)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	test.skipIf(!ready)('says what ffmpeg could not read', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'video-mix-'))
		try {
			await mkdir(join(dir, 'film'))
			await writeFile(join(dir, 'music.wav'), 'not a sound')
			await expect(mixAudio(join(dir, 'film.html'), film({ music: 'music.wav' }))).rejects.toThrow('music.wav')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
