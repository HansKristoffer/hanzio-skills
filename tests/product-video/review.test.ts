import { $ } from 'bun'
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	addMarker,
	annotateMarkerFrame,
	formatMarkerReport,
	markerPixels,
	readMarkers,
	removeMarkers,
	resolveCompositionFor,
	resolveMarkersPath,
	resolveVideoFor,
	safePathUnder,
	startReviewServer,
	updateMarker
} from '../../.claude/skills/product-video/review.ts'

const scratch = await mkdtemp(join(tmpdir(), 'pv-review-test-'))
afterAll(async () => {
	await rm(scratch, { recursive: true, force: true })
})

describe('marker path resolution and safety', () => {
	test('shares markers.json between <part>.html and <part>/video.mp4', async () => {
		const html = join(scratch, 'film.html')
		const video = join(scratch, 'film', 'video.mp4')
		await writeFile(html, '<!doctype html>')
		expect(resolveMarkersPath(html)).toBe(join(scratch, 'film', 'markers.json'))
		expect(resolveMarkersPath(video)).toBe(join(scratch, 'film', 'markers.json'))
		expect(resolveCompositionFor(video)).toBe(html)

		const delivered = join(scratch, 'launch.mp4')
		expect(resolveMarkersPath(delivered)).toBe(join(scratch, 'launch.markers.json'))
		await writeFile(delivered, '')
		expect(resolveVideoFor(join(scratch, 'launch.markers.json'))).toBe(delivered)
	})

	test('blocks path traversal outside root', () => {
		expect(safePathUnder(scratch, 'assets/logo.svg')).toBe(join(scratch, 'assets/logo.svg'))
		expect(safePathUnder(scratch, '../etc/passwd')).toBeNull()
		expect(safePathUnder(scratch, '%2e%2e/%2e%2e/etc/passwd')).toBeNull()
	})
})

describe('marker CRUD and formatting', () => {
	test('adds, clamps, sorts, updates and removes markers atomically', async () => {
		const file = join(scratch, 'crud.markers.json')
		const first = await addMarker(file, { t: 8.5, x: 1.4, y: -0.2, note: 'Right edge pin' }, { width: 1920, height: 1080, fps: 60, duration: 10 })
		expect(first.marker.id).toBe('m-1')
		expect(first.marker.x).toBe(1)
		expect(first.marker.y).toBe(0)
		expect(first.marker.frame).toBe(510)

		const second = await addMarker(file, { t: 2.25, x: 0.2, y: 0.3, w: 0.4, h: 0.25, note: 'Box highlight' })
		expect(second.marker.id).toBe('m-2')
		expect(second.store.markers.map((m) => m.id)).toEqual(['m-2', 'm-1'])

		const updated = await updateMarker(file, 'm-2', { note: 'Updated box note' })
		expect(updated.marker.note).toBe('Updated box note')

		const px = markerPixels(updated.marker, { width: 1920, height: 1080 })
		expect(px).toEqual({ x: 384, y: 324, w: 768, h: 270 })

		const report = formatMarkerReport(0, updated.marker, { width: 1920, height: 1080 }, { element: '#headline' })
		expect(report).toContain('#1 [m-2]')
		expect(report).toContain('2.25s (f135)')
		expect(report).toContain('box (20.0%, 30.0%  40.0% x 25.0%)')
		expect(report).toContain('element: #headline')
		expect(report).toContain('"Updated box note"')

		const res = await removeMarkers(file, ['m-2'])
		expect(res.removed).toEqual(['m-2'])
		expect(res.remaining).toBe(1)
		expect((await readMarkers(file)).markers.map((m) => m.id)).toEqual(['m-1'])
	})
})

const hasFfmpeg = Boolean(Bun.which('ffmpeg'))

describe('review HTTP server, Range streaming and live marker persistence', () => {
	test('serves video with HTTP 206 Range requests, blocks traversal and persists markers', async () => {
		const video = join(scratch, 'sample.mp4')
		await writeFile(video, Buffer.alloc(4096, 0x42))
		const markersPath = join(scratch, 'sample.markers.json')

		const srv = await startReviewServer({
			meta: { kind: 'video', target: video, title: 'sample.mp4', width: 640, height: 360, fps: 30, duration: 2 },
			markersPath,
			mediaFile: video,
			assetRoot: scratch,
			skillDir: join(import.meta.dir, '../../.claude/skills/product-video'),
			host: '127.0.0.1',
			port: 0
		})

		try {
			const pageRes = await fetch(`${srv.url}/`)
			expect(pageRes.status).toBe(200)
			expect(await pageRes.text()).toContain('Click to pin')

			const rangeRes = await fetch(`${srv.url}/media/video`, { headers: { range: 'bytes=0-255' } })
			expect(rangeRes.status).toBe(206)
			expect(rangeRes.headers.get('content-range')).toBe('bytes 0-255/4096')
			expect((await rangeRes.arrayBuffer()).byteLength).toBe(256)

			const badRes = await fetch(`${srv.url}/skill/%2e%2e/%2e%2e/etc/passwd`)
			expect([403, 404]).toContain(badRes.status)
			expect(await badRes.text()).not.toContain('root:')

			const postRes = await fetch(`${srv.url}/api/markers`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ t: 0.75, x: 0.5, y: 0.4, note: 'Fix title weight' })
			})
			expect(postRes.status).toBe(201)
			const created = (await postRes.json()) as { marker: { id: string }; markers: unknown[] }
			expect(created.marker.id).toBe('m-1')
			expect(existsSync(markersPath)).toBe(true)

			const patchRes = await fetch(`${srv.url}/api/markers/m-1`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ note: 'Updated via HTTP' })
			})
			expect(patchRes.status).toBe(200)
			expect((await readMarkers(markersPath)).markers[0]?.note).toBe('Updated via HTTP')

			const delRes = await fetch(`${srv.url}/api/markers/m-1`, { method: 'DELETE' })
			expect(delRes.status).toBe(200)
			expect((await readMarkers(markersPath)).markers).toEqual([])
		} finally {
			srv.stop()
		}
	})

	// Matches factory's evidence.test.ts: CI ubuntu-latest does not install ffmpeg.
	test.skipIf(!hasFfmpeg)('annotates marker frames and zoomed crops with ffmpeg', async () => {
		const video = join(scratch, 'annotated.mp4')
		await $`ffmpeg -v error -y -f lavfi -i color=c=0x223344:s=640x360:d=2:r=30 -c:v libx264 -pix_fmt yuv420p ${video}`
		const rawFrame = join(scratch, 'raw.png')
		const outFrame = join(scratch, 'ann.png')
		const outCrop = join(scratch, 'crop.png')
		await $`ffmpeg -v error -y -ss 0.75 -i ${video} -frames:v 1 ${rawFrame}`
		const markersPath = join(scratch, 'annotated.markers.json')
		const { marker } = await addMarker(markersPath, { t: 0.75, x: 0.5, y: 0.4, note: 'Fix title weight' }, { width: 640, height: 360, fps: 30, duration: 2 })
		await annotateMarkerFrame(rawFrame, outFrame, outCrop, marker, 0, { width: 640, height: 360 }, false)
		expect(existsSync(outFrame)).toBe(true)
		expect(existsSync(outCrop)).toBe(true)
	})
})
