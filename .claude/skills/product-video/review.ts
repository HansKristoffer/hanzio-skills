// Interactive video review website and spatial-temporal marker store for product-video.
// Serves an MP4 (with HTTP Range seeking) or live HTML composition alongside a click/drag
// marker overlay persisted directly to `markers.json`, so a reviewer can pin exact times
// and image regions and an AI agent can inspect, fix, and remove them.
import { $ } from 'bun'
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

export type Marker = {
	id: string
	t: number
	frame: number
	/** Normalized 0..1 position (center for a pin, top-left for a region box). */
	x: number
	y: number
	/** Normalized 0..1 dimensions when the reviewer dragged a region box. */
	w?: number
	h?: number
	note: string
	createdAt: string
}

export type MarkerFile = {
	version: 1
	target: string
	width: number
	height: number
	fps: number
	duration: number
	markers: Marker[]
}

export type MediaMeta = {
	kind: 'video' | 'composition'
	target: string
	title: string
	width: number
	height: number
	fps: number
	duration: number
}

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.woff2': 'font/woff2',
	'.woff': 'font/woff',
	'.ttf': 'font/ttf',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav'
}

const round3 = (n: number) => Math.round(n * 1000) / 1000
const round4 = (n: number) => Math.round(n * 10000) / 10000
const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0))

/**
 * Resolves the canonical `markers.json` path for a video, composition, or direct markers file.
 * A build part's `<part>.html` and `<part>/video.mp4` share `<part>/markers.json` so markers
 * stay attached whether you review the live composition or the rendered MP4.
 */
export function resolveMarkersPath(target: string, override?: string): string {
	if (override) return resolve(override)
	const abs = resolve(target)
	if (abs.endsWith('.json')) return abs
	if (abs.endsWith('.html')) return join(abs.replace(/\.html$/, ''), 'markers.json')
	if (basename(abs) === 'video.mp4' && existsSync(`${dirname(abs)}.html`)) {
		return join(dirname(abs), 'markers.json')
	}
	return abs.replace(/\.[^.]+$/, '.markers.json')
}

/** Finds the sibling `<part>.html` composition for a rendered `<part>/video.mp4`, if any. */
export function resolveCompositionFor(target: string): string | null {
	const abs = resolve(target)
	if (abs.endsWith('.html') && existsSync(abs)) return abs
	if (basename(abs) === 'video.mp4' && existsSync(`${dirname(abs)}.html`)) return `${dirname(abs)}.html`
	if (basename(abs) === 'markers.json' && existsSync(`${dirname(abs)}.html`)) return `${dirname(abs)}.html`
	return null
}

/** Finds the rendered video path corresponding to a composition, video, or markers file, if it exists. */
export function resolveVideoFor(target: string): string | null {
	const abs = resolve(target)
	if (/\.(mp4|webm|mov)$/i.test(abs) && existsSync(abs)) return abs
	if (abs.endsWith('.html')) {
		const candidate = join(abs.replace(/\.html$/, ''), 'video.mp4')
		return existsSync(candidate) ? candidate : null
	}
	if (basename(abs) === 'markers.json') {
		const candidate = join(dirname(abs), 'video.mp4')
		return existsSync(candidate) ? candidate : null
	}
	if (abs.endsWith('.markers.json')) {
		const candidate = abs.replace(/\.markers\.json$/, '.mp4')
		return existsSync(candidate) ? candidate : null
	}
	return null
}

export async function readMarkers(file: string, defaults: Partial<MarkerFile> = {}): Promise<MarkerFile> {
	const base: MarkerFile = {
		version: 1,
		target: defaults.target ?? '',
		width: defaults.width ?? 1920,
		height: defaults.height ?? 1080,
		fps: defaults.fps ?? 60,
		duration: defaults.duration ?? 0,
		markers: []
	}
	if (!existsSync(file)) return base
	const parsed = (await Bun.file(file).json().catch(() => null)) as Partial<MarkerFile> | null
	if (!parsed || !Array.isArray(parsed.markers)) return base
	return {
		...base,
		...parsed,
		target: parsed.target || base.target,
		width: parsed.width || base.width,
		height: parsed.height || base.height,
		fps: parsed.fps || base.fps,
		duration: parsed.duration || base.duration,
		markers: parsed.markers
	}
}

/** Atomic write so a browser poll or concurrent CLI command never reads partial JSON. */
export async function writeMarkers(file: string, data: MarkerFile): Promise<void> {
	await mkdir(dirname(file), { recursive: true })
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
	await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`)
	await rename(tmp, file)
}

function nextMarkerId(existing: Marker[]): string {
	let max = 0
	for (const m of existing) {
		const match = m.id.match(/^m-(\d+)$/)
		if (match) max = Math.max(max, Number(match[1]))
	}
	return `m-${max + 1}`
}

export function sanitizeMarkerInput(
	input: { t?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown; note?: unknown },
	meta: { fps: number; duration: number }
) {
	const rawT = Number(input.t)
	if (!Number.isFinite(rawT) || rawT < 0) throw new Error('marker time `t` must be a non-negative number')
	const t = round3(meta.duration > 0 ? Math.min(rawT, meta.duration) : rawT)
	const x = round4(clamp01(Number(input.x)))
	const y = round4(clamp01(Number(input.y)))
	const note = String(input.note ?? '').trim().slice(0, 1000)
	if (!note) throw new Error('marker `note` cannot be empty')
	const hasBox = input.w !== undefined && input.h !== undefined && Number(input.w) > 0.004 && Number(input.h) > 0.004
	const w = hasBox ? round4(Math.min(1 - x, clamp01(Number(input.w)))) : undefined
	const h = hasBox ? round4(Math.min(1 - y, clamp01(Number(input.h)))) : undefined
	const fps = meta.fps || 60
	return { t, frame: Math.round(t * fps), x, y, ...(w && h ? { w, h } : {}), note }
}

export async function addMarker(
	file: string,
	input: { t: number; x: number; y: number; w?: number; h?: number; note: string },
	defaults: Partial<MarkerFile> = {}
): Promise<{ marker: Marker; store: MarkerFile }> {
	const store = await readMarkers(file, defaults)
	const clean = sanitizeMarkerInput(input, { fps: store.fps, duration: store.duration })
	const marker: Marker = { id: nextMarkerId(store.markers), ...clean, createdAt: new Date().toISOString() }
	store.markers.push(marker)
	store.markers.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id))
	await writeMarkers(file, store)
	return { marker, store }
}

export async function updateMarker(
	file: string,
	id: string,
	patch: { note?: unknown; t?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown }
): Promise<{ marker: Marker; store: MarkerFile }> {
	const store = await readMarkers(file)
	const index = store.markers.findIndex((m) => m.id === id)
	if (index < 0) throw new Error(`marker "${id}" not found`)
	const cur = store.markers[index]
	const clean = sanitizeMarkerInput(
		{
			t: patch.t ?? cur.t,
			x: patch.x ?? cur.x,
			y: patch.y ?? cur.y,
			w: patch.w === null ? undefined : (patch.w ?? cur.w),
			h: patch.h === null ? undefined : (patch.h ?? cur.h),
			note: patch.note ?? cur.note
		},
		{ fps: store.fps, duration: store.duration }
	)
	const updated: Marker = { ...cur, ...clean }
	store.markers[index] = updated
	store.markers.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id))
	await writeMarkers(file, store)
	return { marker: updated, store }
}

export async function removeMarkers(file: string, ids: string[], removeAll = false): Promise<{ removed: string[]; remaining: number; store: MarkerFile }> {
	const store = await readMarkers(file)
	const wanted = new Set(ids)
	const removed: string[] = []
	store.markers = store.markers.filter((m) => {
		if (removeAll || wanted.has(m.id)) {
			removed.push(m.id)
			return false
		}
		return true
	})
	await writeMarkers(file, store)
	return { removed, remaining: store.markers.length, store }
}

/** Converts normalized marker coordinates into pixel coordinates for the video size. */
export function markerPixels(marker: Marker, size: { width: number; height: number }) {
	const x = Math.round(marker.x * size.width)
	const y = Math.round(marker.y * size.height)
	const w = marker.w !== undefined ? Math.max(4, Math.round(marker.w * size.width)) : undefined
	const h = marker.h !== undefined ? Math.max(4, Math.round(marker.h * size.height)) : undefined
	return { x, y, ...(w && h ? { w, h } : {}) }
}

/** Safe path containment check so the local server never reads outside an allowed root. */
export function safePathUnder(root: string, urlSubpath: string): string | null {
	let decoded: string
	try {
		decoded = decodeURIComponent(urlSubpath)
	} catch {
		return null
	}
	const clean = decoded.replace(/^\/+/, '')
	const base = resolve(root)
	const candidate = resolve(base, clean)
	if (candidate !== base && !candidate.startsWith(base + sep)) return null
	return candidate
}

/** Formats one marker for terminal output that an AI agent can act on immediately. */
export function formatMarkerReport(
	index: number,
	marker: Marker,
	size: { width: number; height: number },
	extra: { element?: string | null; framePath?: string; cropPath?: string } = {}
): string {
	const px = markerPixels(marker, size)
	const pct = (n: number) => `${(n * 100).toFixed(1)}%`
	const where =
		marker.w !== undefined && marker.h !== undefined && px.w && px.h
			? `box (${pct(marker.x)}, ${pct(marker.y)}  ${pct(marker.w)} x ${pct(marker.h)}) [${px.x}, ${px.y}  ${px.w}x${px.h} px]`
			: `pin (${pct(marker.x)}, ${pct(marker.y)}) [${px.x}, ${px.y} px]`
	const lines = [`#${index + 1} [${marker.id}]  ${marker.t.toFixed(2)}s (f${marker.frame})  ${where}`]
	if (extra.element) lines.push(`   element: ${extra.element}`)
	if (extra.framePath) lines.push(`   frame:   ${extra.framePath}`)
	if (extra.cropPath) lines.push(`   crop:    ${extra.cropPath}`)
	lines.push(`   note:    ${JSON.stringify(marker.note)}`)
	return lines.join('\n')
}

/**
 * Draws a bright numbered crosshair pin or dashed-style box onto `rawFrame`, writes the
 * annotated full frame (`outFrame`) and a zoomed crop centered on the marked area (`outCrop`).
 */
export async function annotateMarkerFrame(
	rawFrame: string,
	outFrame: string,
	outCrop: string,
	marker: Marker,
	index: number,
	size: { width: number; height: number },
	useDrawtext: boolean
) {
	const px = markerPixels(marker, size)
	const W = size.width
	const H = size.height
	const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
	const tag = `#${index + 1}`
	const filters: string[] = []

	let cropX: number
	let cropY: number
	let cropW: number
	let cropH: number

	if (px.w && px.h) {
		const bx = clamp(px.x, 0, W - 4)
		const by = clamp(px.y, 0, H - 4)
		const bw = clamp(px.w, 4, W - bx)
		const bh = clamp(px.h, 4, H - by)
		filters.push(`drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=0xff2d55@0.18:t=fill`)
		filters.push(`drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=0xff2d55:t=5`)
		if (useDrawtext) {
			const tx = clamp(bx, 6, W - 64)
			const ty = by > 42 ? by - 38 : clamp(by + 8, 6, H - 40)
			filters.push(`drawtext=text='${tag}':x=${tx}:y=${ty}:fontsize=26:fontcolor=white:box=1:boxcolor=0xff2d55:boxborderw=6`)
		}
		const padX = Math.max(90, Math.round(bw * 0.35))
		const padY = Math.max(90, Math.round(bh * 0.35))
		cropW = Math.min(W, Math.max(360, bw + padX * 2))
		cropH = Math.min(H, Math.max(240, bh + padY * 2))
		cropX = clamp(Math.round(bx + bw / 2 - cropW / 2), 0, W - cropW)
		cropY = clamp(Math.round(by + bh / 2 - cropH / 2), 0, H - cropH)
	} else {
		const cx = clamp(px.x, 0, W - 1)
		const cy = clamp(px.y, 0, H - 1)
		const r = Math.max(20, Math.round(Math.min(W, H) * 0.022))
		const arm = Math.round(r * 1.6)
		filters.push(`drawbox=x=${clamp(cx - r, 0, W - 1)}:y=${clamp(cy - r, 0, H - 1)}:w=${r * 2}:h=${r * 2}:color=0xff2d55:t=4`)
		filters.push(`drawbox=x=${clamp(cx - arm, 0, W - 1)}:y=${clamp(cy - 2, 0, H - 1)}:w=${arm * 2}:h=4:color=0xff2d55:t=fill`)
		filters.push(`drawbox=x=${clamp(cx - 2, 0, W - 1)}:y=${clamp(cy - arm, 0, H - 1)}:w=4:h=${arm * 2}:color=0xff2d55:t=fill`)
		filters.push(`drawbox=x=${clamp(cx - 4, 0, W - 1)}:y=${clamp(cy - 4, 0, H - 1)}:w=8:h=8:color=white:t=fill`)
		if (useDrawtext) {
			const tx = cx + r + 12 < W - 70 ? cx + r + 12 : Math.max(6, cx - r - 64)
			const ty = clamp(cy - 18, 6, H - 40)
			filters.push(`drawtext=text='${tag}':x=${tx}:y=${ty}:fontsize=26:fontcolor=white:box=1:boxcolor=0xff2d55:boxborderw=6`)
		}
		cropW = Math.min(W, Math.max(420, Math.round(W * 0.36)))
		cropH = Math.min(H, Math.max(280, Math.round(H * 0.36)))
		cropX = clamp(Math.round(cx - cropW / 2), 0, W - cropW)
		cropY = clamp(Math.round(cy - cropH / 2), 0, H - cropH)
	}

	const annotated = filters.join(',')
	await Promise.all([
		$`ffmpeg -v error -y -i ${rawFrame} -vf ${annotated} -frames:v 1 ${outFrame}`,
		$`ffmpeg -v error -y -i ${rawFrame} -vf ${`${annotated},crop=${cropW}:${cropH}:${cropX}:${cropY}`} -frames:v 1 ${outCrop}`
	])
}

const SAFE_ZONES_JSON = JSON.stringify({
	tiktok: { label: 'TikTok', top: 0.1, bottom: 0.22, left: 0.05, right: 0.14 },
	reels: { label: 'Reels', top: 0.08, bottom: 0.2, left: 0.05, right: 0.12 },
	shorts: { label: 'Shorts', top: 0.06, bottom: 0.18, left: 0.05, right: 0.12 },
	title: { label: 'Title-safe', top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 }
})

/**
 * Generates the interactive review studio HTML page.
 * In server mode (`live: true`), markers persist directly to disk via `/api/markers` and live-update
 * via `/api/events`. In static mode (`live: false`), it stores markers in localStorage with one-click
 * JSON export.
 */
export function buildReviewHtml(options: {
	meta: MediaMeta
	markersPath: string
	live: boolean
	mediaUrl: string
	initialMarkers: Marker[]
}): string {
	const { meta, markersPath, live, mediaUrl, initialMarkers } = options
	const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)
	const config = JSON.stringify({
		meta,
		markersPath,
		live,
		mediaUrl,
		initialMarkers,
		safeZones: JSON.parse(SAFE_ZONES_JSON)
	}).replace(/<\/script/gi, '<\\/script')

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Review: ${esc(meta.title)}</title>
<style>
  :root {
    --bg: #0c0d10;
    --panel: #13151a;
    --panel-2: #1a1d24;
    --line: rgba(255, 255, 255, 0.10);
    --line-strong: rgba(255, 255, 255, 0.18);
    --text: #f3f4f6;
    --muted: #9ca3af;
    --accent: #ff2d55;
    --accent-soft: rgba(255, 45, 85, 0.18);
    --blue: #3b82f6;
    --good: #22c55e;
    --radius: 12px;
    --font: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif;
    --mono: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 13px; overflow: hidden; }
  .app { display: grid; grid-template-rows: 54px 1fr; height: 100%; }

  /* Top header */
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 0 18px; background: var(--panel); border-bottom: 1px solid var(--line);
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); flex: none; }
  .brand h1 { margin: 0; font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta-pill { font-family: var(--mono); font-size: 11px; color: var(--muted); background: var(--panel-2); border: 1px solid var(--line); padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
  .top-actions { display: flex; align-items: center; gap: 8px; }
  .sync-badge { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); padding: 4px 10px; border-radius: 999px; background: var(--panel-2); border: 1px solid var(--line); }
  .sync-badge i { width: 7px; height: 7px; border-radius: 50%; background: var(--good); display: block; }
  .sync-badge.offline i { background: #f59e0b; }

  button, select {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--line);
    border-radius: 8px; padding: 6px 11px; font: 500 12px/1 var(--font); cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
  }
  button:hover, select:hover { border-color: var(--line-strong); background: #222630; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  button.primary:hover { filter: brightness(1.08); background: var(--accent); }
  button.active { border-color: var(--accent); background: var(--accent-soft); color: #fff; }
  button.reload-banner { display: none; background: #1d4ed8; border-color: #3b82f6; color: #fff; font-weight: 600; }
  button.reload-banner.show { display: inline-flex; }

  /* Main layout */
  .main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; min-height: 0; }
  .viewer-col { display: grid; grid-template-rows: minmax(0, 1fr) auto; min-height: 0; background: #090a0d; }

  /* Stage */
  .stage-wrap {
    position: relative; display: flex; align-items: center; justify-content: center;
    padding: 18px; min-height: 0; overflow: hidden;
  }
  .stage-box {
    position: relative; max-width: 100%; max-height: 100%;
    background: #000; border-radius: 10px; overflow: hidden;
    box-shadow: 0 24px 70px rgba(0, 0, 0, 0.65); border: 1px solid var(--line);
  }
  .stage-box video { display: block; width: 100%; height: 100%; object-fit: contain; background: #000; }
  .stage-box iframe { display: block; border: 0; transform-origin: top left; pointer-events: none; background: #000; }

  /* Annotation overlay */
  .overlay {
    position: absolute; inset: 0; z-index: 10; user-select: none; touch-action: none;
  }
  .overlay.marking { cursor: crosshair; }
  .safe-layer { position: absolute; inset: 0; pointer-events: none; z-index: 5; display: none; }
  .safe-band { position: absolute; background: rgba(255, 45, 85, 0.20); }
  .safe-inner { position: absolute; border: 2px dashed rgba(255, 45, 85, 0.85); }

  .drag-box {
    position: absolute; border: 2px solid var(--accent); background: rgba(255, 45, 85, 0.16);
    pointer-events: none; display: none; border-radius: 4px;
  }
  .pin {
    position: absolute; transform: translate(-50%, -50%); z-index: 12;
    width: 28px; height: 28px; border-radius: 999px; background: var(--accent); color: #fff;
    border: 2px solid #fff; font: 700 12px/1 var(--mono);
    display: flex; align-items: center; justify-content: center; cursor: pointer;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55); transition: transform 0.12s ease, opacity 0.15s ease;
  }
  .pin:hover, .pin.selected { transform: translate(-50%, -50%) scale(1.18); z-index: 15; }
  .pin.ghost { opacity: 0.25; }
  .pin.pulse { animation: pulse 0.55s ease; }

  .region {
    position: absolute; z-index: 11; border: 2px solid var(--accent); background: rgba(255, 45, 85, 0.15);
    border-radius: 4px; cursor: pointer; transition: opacity 0.15s ease;
  }
  .region.ghost { opacity: 0.2; }
  .region.selected { border-width: 3px; background: rgba(255, 45, 85, 0.24); z-index: 14; }
  .region-badge {
    position: absolute; left: -2px; top: -24px; padding: 3px 7px; border-radius: 6px;
    background: var(--accent); color: #fff; font: 700 11px/1 var(--mono);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
  }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(255, 45, 85, 0.85); }
    100% { box-shadow: 0 0 0 18px rgba(255, 45, 85, 0); }
  }

  /* Inline creation popover */
  .popover {
    position: fixed; z-index: 40; width: 310px; background: var(--panel);
    border: 1px solid var(--line-strong); border-radius: var(--radius); padding: 12px;
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.65); display: none; flex-direction: column; gap: 9px;
  }
  .popover.open { display: flex; }
  .pop-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--muted); font-family: var(--mono); }
  .popover textarea {
    width: 100%; min-height: 70px; resize: vertical; background: var(--panel-2); color: var(--text);
    border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font: 400 13px/1.4 var(--font);
    outline: none;
  }
  .popover textarea:focus { border-color: var(--accent); }
  .pop-actions { display: flex; justify-content: flex-end; gap: 8px; }

  /* Live hover readout */
  .coord-hud {
    position: absolute; right: 10px; bottom: 10px; z-index: 15; pointer-events: none;
    background: rgba(12, 13, 16, 0.84); border: 1px solid var(--line); border-radius: 6px;
    padding: 4px 8px; font: 500 11px/1 var(--mono); color: var(--muted); display: none;
  }

  /* Transport + marker timeline */
  .controls {
    background: var(--panel); border-top: 1px solid var(--line);
    padding: 12px 18px 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .timeline-wrap { position: relative; height: 26px; display: flex; align-items: center; cursor: pointer; }
  .timeline-track { position: relative; width: 100%; height: 6px; background: #262a34; border-radius: 999px; }
  .timeline-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; background: var(--blue); border-radius: 999px; }
  .timeline-thumb {
    position: absolute; top: 50%; left: 0%; width: 14px; height: 14px; border-radius: 50%;
    background: #fff; border: 2px solid var(--blue); transform: translate(-50%, -50%);
    box-shadow: 0 1px 6px rgba(0, 0, 0, 0.5); pointer-events: none;
  }
  .timeline-pin {
    position: absolute; top: 50%; width: 11px; height: 11px; border-radius: 50%;
    background: var(--accent); border: 2px solid #fff; transform: translate(-50%, -50%);
    cursor: pointer; z-index: 3; transition: transform 0.12s ease;
  }
  .timeline-pin:hover, .timeline-pin.selected { transform: translate(-50%, -50%) scale(1.35); z-index: 4; }

  .transport-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .transport-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .timecode { font-family: var(--mono); font-size: 12px; color: var(--text); font-variant-numeric: tabular-nums; padding: 0 6px; }
  .timecode span { color: var(--muted); }
  .hint { font-size: 11px; color: var(--muted); }

  /* Sidebar */
  aside {
    background: var(--panel); border-left: 1px solid var(--line);
    display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-height: 0;
  }
  .side-head {
    padding: 14px 16px; border-bottom: 1px solid var(--line);
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .side-head h2 { margin: 0; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .count-badge {
    font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 999px;
    background: var(--accent-soft); color: #ff6b86; font-weight: 700;
  }
  .marker-list { overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
  .empty {
    margin: auto 8px; padding: 20px 16px; text-align: center; color: var(--muted);
    background: var(--panel-2); border: 1px dashed var(--line-strong); border-radius: var(--radius);
    line-height: 1.55;
  }
  .empty strong { display: block; color: var(--text); margin-bottom: 6px; font-size: 13px; }
  .m-card {
    background: var(--panel-2); border: 1px solid var(--line); border-radius: 10px;
    padding: 10px 12px; display: flex; flex-direction: column; gap: 7px; cursor: pointer;
    transition: border-color 0.12s ease, background 0.12s ease;
  }
  .m-card:hover { border-color: var(--line-strong); }
  .m-card.selected { border-color: var(--accent); background: rgba(255, 45, 85, 0.08); }
  .m-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .m-meta { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .m-num {
    width: 20px; height: 20px; border-radius: 999px; background: var(--accent); color: #fff;
    font: 700 11px/1 var(--mono); display: inline-flex; align-items: center; justify-content: center; flex: none;
  }
  .m-time { font-family: var(--mono); font-size: 11px; font-weight: 600; color: var(--text); }
  .m-pos { font-family: var(--mono); font-size: 10px; color: var(--muted); }
  .m-btns { display: flex; gap: 4px; }
  .m-btns button { padding: 3px 7px; font-size: 11px; border-radius: 6px; }
  .m-note { font-size: 12.5px; line-height: 1.45; color: var(--text); white-space: pre-wrap; word-break: break-word; }

  .side-foot {
    padding: 12px 14px; border-top: 1px solid var(--line);
    display: flex; flex-direction: column; gap: 8px; background: var(--panel);
  }
  .path-note { font-family: var(--mono); font-size: 10.5px; color: var(--muted); word-break: break-all; }
  .toast {
    position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 60;
    background: #111827; color: #fff; border: 1px solid var(--line-strong); border-radius: 999px;
    padding: 8px 16px; font-size: 12px; font-weight: 500; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    opacity: 0; pointer-events: none; transition: opacity 0.2s ease;
  }
  .toast.show { opacity: 1; }

  @media (max-width: 900px) {
    html, body { overflow: auto; }
    .app { height: auto; min-height: 100%; }
    .main { grid-template-columns: 1fr; }
    aside { border-left: 0; border-top: 1px solid var(--line); }
  }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <span class="brand-dot"></span>
      <h1 id="title"></h1>
      <span class="meta-pill" id="meta-pill"></span>
    </div>
    <div class="top-actions">
      <button id="reload-btn" class="reload-banner">New render ready: Reload</button>
      <select id="safe-select" title="Safe zone overlay">
        <option value="">Safe: Off</option>
        <option value="tiktok">TikTok safe</option>
        <option value="reels">Reels safe</option>
        <option value="shorts">Shorts safe</option>
        <option value="title">Title-safe</option>
      </select>
      <button id="copy-prompt">Copy AI prompt</button>
      <button id="export-btn" style="display:none">Export JSON</button>
      <span class="sync-badge" id="sync-badge"><i></i><span id="sync-text">Synced</span></span>
    </div>
  </header>

  <div class="main">
    <div class="viewer-col">
      <div class="stage-wrap" id="stage-wrap">
        <div class="stage-box" id="stage-box">
          <div id="media-host" style="width:100%;height:100%"></div>
          <div class="safe-layer" id="safe-layer"></div>
          <div class="overlay marking" id="overlay">
            <div class="drag-box" id="drag-box"></div>
            <div class="coord-hud" id="coord-hud"></div>
          </div>
        </div>
      </div>

      <div class="controls">
        <div class="timeline-wrap" id="timeline-wrap">
          <div class="timeline-track" id="timeline-track">
            <div class="timeline-fill" id="timeline-fill"></div>
            <div class="timeline-thumb" id="timeline-thumb"></div>
            <div id="timeline-pins"></div>
          </div>
        </div>
        <div class="transport-row">
          <div class="transport-group">
            <button id="play-btn" class="primary">Play</button>
            <button id="prev-f" title="Previous frame (Left arrow)">-1f</button>
            <button id="next-f" title="Next frame (Right arrow)">+1f</button>
            <span class="timecode" id="timecode">00.00s <span>/ 00.00s · f0</span></span>
            <select id="speed-select" title="Playback speed">
              <option value="0.25">0.25x</option>
              <option value="0.5">0.5x</option>
              <option value="1" selected>1x</option>
              <option value="1.5">1.5x</option>
            </select>
            <button id="mute-btn" style="display:none">Mute</button>
          </div>
          <div class="transport-group">
            <span class="hint">Click to pin · Drag to box · Space plays</span>
            <button id="show-all-btn" class="active" title="Show markers from other timestamps faintly">Ghost pins</button>
          </div>
        </div>
      </div>
    </div>

    <aside>
      <div class="side-head">
        <h2>Markers <span class="count-badge" id="count-badge">0</span></h2>
        <button id="clear-btn" style="font-size:11px;padding:4px 8px">Clear all</button>
      </div>
      <div class="marker-list" id="marker-list"></div>
      <div class="side-foot">
        <div class="path-note" id="path-note"></div>
      </div>
    </aside>
  </div>
</div>

<div class="popover" id="popover">
  <div class="pop-head">
    <span id="pop-title">New marker</span>
    <span id="pop-coords"></span>
  </div>
  <textarea id="pop-note" placeholder="Describe what the AI should fix here..."></textarea>
  <div class="pop-actions">
    <button id="pop-cancel">Cancel</button>
    <button id="pop-save" class="primary">Save marker</button>
  </div>
</div>
<div class="toast" id="toast"></div>

<script>
const CFG = ${config};
const meta = CFG.meta;
let markers = Array.isArray(CFG.initialMarkers) ? [...CFG.initialMarkers] : [];
let selectedId = null;
let showGhost = true;
let curTime = 0;
let duration = meta.duration || 1;
let playing = false;
let pendingDraft = null; // { mode: 'create'|'edit', id?, t, x, y, w?, h? }

const $ = (id) => document.getElementById(id);
const stageWrap = $('stage-wrap');
const stageBox = $('stage-box');
const mediaHost = $('media-host');
const overlay = $('overlay');
const dragBox = $('drag-box');
const coordHud = $('coord-hud');
const safeLayer = $('safe-layer');
const popover = $('popover');
const popNote = $('pop-note');
const popTitle = $('pop-title');
const popCoords = $('pop-coords');
const playBtn = $('play-btn');
const timecode = $('timecode');
const timelineWrap = $('timeline-wrap');
const timelineFill = $('timeline-fill');
const timelineThumb = $('timeline-thumb');
const timelinePins = $('timeline-pins');
const markerList = $('marker-list');
const countBadge = $('count-badge');
const speedSelect = $('speed-select');
const safeSelect = $('safe-select');
const reloadBtn = $('reload-btn');
const toastEl = $('toast');

$('title').textContent = meta.title;
$('meta-pill').textContent = (meta.kind === 'video' ? 'MP4' : 'HTML') + ' · ' + meta.width + 'x' + meta.height + ' · ' + meta.fps + 'fps';
$('path-note').textContent = CFG.live ? 'Saved to: ' + CFG.markersPath : 'Offline preview: export markers.json to ' + CFG.markersPath;
if (!CFG.live) {
  $('sync-badge').classList.add('offline');
  $('sync-text').textContent = 'Offline';
  $('export-btn').style.display = 'inline-flex';
  try {
    const saved = JSON.parse(localStorage.getItem('pv-markers:' + CFG.markersPath) || 'null');
    if (Array.isArray(saved)) markers = saved;
  } catch {}
}

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// Media driver abstraction (supports both native <video> and live GSAP <iframe>)
let mediaDriver = null;

function layoutStage() {
  const r = stageWrap.getBoundingClientRect();
  const availW = Math.max(120, r.width - 36);
  const availH = Math.max(120, r.height - 36);
  const scale = Math.min(availW / meta.width, availH / meta.height);
  const w = Math.floor(meta.width * scale);
  const h = Math.floor(meta.height * scale);
  stageBox.style.width = w + 'px';
  stageBox.style.height = h + 'px';
  const iframe = mediaHost.querySelector('iframe');
  if (iframe) {
    iframe.style.width = meta.width + 'px';
    iframe.style.height = meta.height + 'px';
    iframe.style.transform = 'scale(' + (w / meta.width) + ')';
  }
}
window.addEventListener('resize', layoutStage);

function initMedia() {
  if (meta.kind === 'video') {
    const video = document.createElement('video');
    video.src = CFG.mediaUrl;
    video.preload = 'auto';
    video.playsInline = true;
    mediaHost.appendChild(video);
    $('mute-btn').style.display = 'inline-flex';
    $('mute-btn').onclick = () => {
      video.muted = !video.muted;
      $('mute-btn').textContent = video.muted ? 'Unmute' : 'Mute';
    };
    video.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration;
      updateTimeUi();
      renderTimelinePins();
    });
    video.addEventListener('timeupdate', () => {
      curTime = video.currentTime;
      updateTimeUi();
      renderOverlayMarkers();
    });
    video.addEventListener('play', () => { playing = true; playBtn.textContent = 'Pause'; });
    video.addEventListener('pause', () => { playing = false; playBtn.textContent = 'Play'; });
    video.addEventListener('ended', () => { playing = false; playBtn.textContent = 'Play'; });
    mediaDriver = {
      seek(t) {
        curTime = Math.min(Math.max(t, 0), duration);
        video.currentTime = curTime;
        updateTimeUi();
        renderOverlayMarkers();
      },
      play() { video.playbackRate = Number(speedSelect.value); video.play().catch(() => {}); },
      pause() { video.pause(); },
      setRate(r) { video.playbackRate = r; },
      reload() {
        const at = curTime;
        video.src = CFG.mediaUrl + (CFG.mediaUrl.includes('?') ? '&' : '?') + 'v=' + Date.now();
        video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(at, video.duration || at); }, { once: true });
      }
    };
  } else {
    const iframe = document.createElement('iframe');
    iframe.src = CFG.mediaUrl;
    mediaHost.appendChild(iframe);
    let seeking = false;
    let lastTs = 0;
    const seekIframe = async (t) => {
      curTime = Math.min(Math.max(t, 0), duration);
      updateTimeUi();
      renderOverlayMarkers();
      const film = iframe.contentWindow && iframe.contentWindow.film;
      if (!film || !film.ready || seeking) return;
      seeking = true;
      await film.seek(curTime);
      seeking = false;
    };
    const wait = setInterval(() => {
      const film = iframe.contentWindow && iframe.contentWindow.film;
      if (!film || !film.ready) return;
      clearInterval(wait);
      if (film.duration > 0) duration = film.duration;
      seekIframe(curTime);
      renderTimelinePins();
    }, 40);
    const raf = (ts) => {
      if (playing) {
        const dt = lastTs ? ((ts - lastTs) / 1000) * Number(speedSelect.value) : 0;
        lastTs = ts;
        const next = curTime + dt;
        seekIframe(next >= duration ? 0 : next);
      } else {
        lastTs = 0;
      }
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
    mediaDriver = {
      seek: seekIframe,
      play() { playing = true; playBtn.textContent = 'Pause'; },
      pause() { playing = false; playBtn.textContent = 'Play'; },
      setRate() {},
      reload() { iframe.src = CFG.mediaUrl + (CFG.mediaUrl.includes('?') ? '&' : '?') + 'v=' + Date.now(); }
    };
  }
  layoutStage();
}

function updateTimeUi() {
  const pct = duration > 0 ? Math.min(100, Math.max(0, (curTime / duration) * 100)) : 0;
  timelineFill.style.width = pct.toFixed(2) + '%';
  timelineThumb.style.left = pct.toFixed(2) + '%';
  const f = Math.round(curTime * (meta.fps || 60));
  timecode.innerHTML = curTime.toFixed(2).padStart(5, '0') + 's <span>/ ' + duration.toFixed(2).padStart(5, '0') + 's · f' + f + '</span>';
}

function drawSafe() {
  const z = CFG.safeZones[safeSelect.value];
  if (!z) { safeLayer.style.display = 'none'; return; }
  safeLayer.style.display = 'block';
  const p = (n) => (n * 100).toFixed(1) + '%';
  safeLayer.innerHTML =
    '<div class="safe-band" style="left:0;right:0;top:0;height:' + p(z.top) + '"></div>' +
    '<div class="safe-band" style="left:0;right:0;bottom:0;height:' + p(z.bottom) + '"></div>' +
    '<div class="safe-band" style="left:0;top:' + p(z.top) + ';bottom:' + p(z.bottom) + ';width:' + p(z.left) + '"></div>' +
    '<div class="safe-band" style="right:0;top:' + p(z.top) + ';bottom:' + p(z.bottom) + ';width:' + p(z.right) + '"></div>' +
    '<div class="safe-inner" style="left:' + p(z.left) + ';right:' + p(z.right) + ';top:' + p(z.top) + ';bottom:' + p(z.bottom) + '"></div>';
}
safeSelect.onchange = drawSafe;

function renderTimelinePins() {
  timelinePins.innerHTML = '';
  markers.forEach((m, idx) => {
    const el = document.createElement('div');
    el.className = 'timeline-pin' + (m.id === selectedId ? ' selected' : '');
    el.style.left = (duration > 0 ? (m.t / duration) * 100 : 0).toFixed(2) + '%';
    el.title = '#' + (idx + 1) + ' ' + m.t.toFixed(2) + 's: ' + m.note;
    el.onclick = (e) => {
      e.stopPropagation();
      selectMarker(m.id, true);
    };
    timelinePins.appendChild(el);
  });
}

function renderOverlayMarkers() {
  overlay.querySelectorAll('.pin, .region').forEach((n) => n.remove());
  markers.forEach((m, idx) => {
    const near = Math.abs(m.t - curTime) <= 0.45 || m.id === selectedId;
    if (!near && !showGhost) return;
    if (m.w && m.h) {
      const box = document.createElement('div');
      box.className = 'region' + (near ? '' : ' ghost') + (m.id === selectedId ? ' selected' : '');
      box.style.left = (m.x * 100).toFixed(2) + '%';
      box.style.top = (m.y * 100).toFixed(2) + '%';
      box.style.width = (m.w * 100).toFixed(2) + '%';
      box.style.height = (m.h * 100).toFixed(2) + '%';
      box.title = '#' + (idx + 1) + ' (' + m.t.toFixed(2) + 's): ' + m.note;
      const badge = document.createElement('span');
      badge.className = 'region-badge';
      badge.textContent = '#' + (idx + 1);
      box.appendChild(badge);
      box.onpointerdown = (e) => { e.stopPropagation(); selectMarker(m.id, true); };
      overlay.appendChild(box);
    } else {
      const pin = document.createElement('div');
      pin.className = 'pin' + (near ? '' : ' ghost') + (m.id === selectedId ? ' selected' : '');
      pin.style.left = (m.x * 100).toFixed(2) + '%';
      pin.style.top = (m.y * 100).toFixed(2) + '%';
      pin.textContent = String(idx + 1);
      pin.title = '#' + (idx + 1) + ' (' + m.t.toFixed(2) + 's): ' + m.note;
      pin.onpointerdown = (e) => { e.stopPropagation(); selectMarker(m.id, true); };
      overlay.appendChild(pin);
    }
  });
}

function renderSidebar() {
  countBadge.textContent = String(markers.length);
  markerList.innerHTML = '';
  if (markers.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<strong>No markers yet</strong>Click anywhere on the video frame to place a pin, or drag to highlight a region. Then ask your AI agent to inspect and fix the markers.';
    markerList.appendChild(empty);
    return;
  }
  markers.forEach((m, idx) => {
    const card = document.createElement('div');
    card.className = 'm-card' + (m.id === selectedId ? ' selected' : '');
    const top = document.createElement('div');
    top.className = 'm-top';
    const metaEl = document.createElement('div');
    metaEl.className = 'm-meta';
    const num = document.createElement('span');
    num.className = 'm-num';
    num.textContent = String(idx + 1);
    const time = document.createElement('span');
    time.className = 'm-time';
    time.textContent = m.t.toFixed(2) + 's';
    const pos = document.createElement('span');
    pos.className = 'm-pos';
    pos.textContent = m.w && m.h
      ? 'box ' + Math.round(m.x * 100) + '%,' + Math.round(m.y * 100) + '%'
      : Math.round(m.x * 100) + '%,' + Math.round(m.y * 100) + '%';
    metaEl.append(num, time, pos);

    const btns = document.createElement('div');
    btns.className = 'm-btns';
    const editBtn = document.createElement('button');
    editBtn.textContent = 'Edit';
    editBtn.onclick = (e) => { e.stopPropagation(); openEditPopover(m, card.getBoundingClientRect()); };
    const delBtn = document.createElement('button');
    delBtn.textContent = '×';
    delBtn.title = 'Remove marker';
    delBtn.onclick = (e) => { e.stopPropagation(); deleteMarkerById(m.id); };
    btns.append(editBtn, delBtn);
    top.append(metaEl, btns);

    const note = document.createElement('div');
    note.className = 'm-note';
    note.textContent = m.note;

    card.append(top, note);
    card.onclick = () => selectMarker(m.id, true);
    markerList.appendChild(card);
  });
}

function renderAll() {
  renderSidebar();
  renderTimelinePins();
  renderOverlayMarkers();
}

function selectMarker(id, seekTo) {
  selectedId = id;
  const m = markers.find((entry) => entry.id === id);
  if (m && seekTo && mediaDriver) {
    mediaDriver.pause();
    mediaDriver.seek(m.t);
  }
  renderAll();
  const active = overlay.querySelector('.pin.selected');
  if (active) active.classList.add('pulse');
}

// Persistence helpers
function persistOffline() {
  try { localStorage.setItem('pv-markers:' + CFG.markersPath, JSON.stringify(markers)); } catch {}
}

async function createMarker(draft) {
  if (CFG.live) {
    const res = await fetch('/api/markers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(draft)
    });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    markers = data.markers;
    selectedId = data.marker.id;
  } else {
    const next = markers.reduce((max, m) => Math.max(max, Number((m.id.match(/^m-(\d+)$/) || [0, 0])[1])), 0) + 1;
    const created = { id: 'm-' + next, frame: Math.round(draft.t * (meta.fps || 60)), createdAt: new Date().toISOString(), ...draft };
    markers.push(created);
    markers.sort((a, b) => a.t - b.t);
    selectedId = created.id;
    persistOffline();
  }
  renderAll();
  toast('Marker saved');
}

async function patchMarker(id, note) {
  if (CFG.live) {
    const res = await fetch('/api/markers/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note })
    });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    markers = data.markers;
  } else {
    const m = markers.find((entry) => entry.id === id);
    if (m) m.note = note;
    persistOffline();
  }
  renderAll();
  toast('Marker updated');
}

async function deleteMarkerById(id) {
  if (CFG.live) {
    const res = await fetch('/api/markers/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    markers = data.markers;
  } else {
    markers = markers.filter((entry) => entry.id !== id);
    persistOffline();
  }
  if (selectedId === id) selectedId = null;
  renderAll();
  toast('Marker removed');
}

$('clear-btn').onclick = async () => {
  if (markers.length === 0) return;
  if (CFG.live) {
    const res = await fetch('/api/markers', { method: 'DELETE' });
    if (res.ok) markers = (await res.json()).markers;
  } else {
    markers = [];
    persistOffline();
  }
  selectedId = null;
  renderAll();
  toast('All markers cleared');
};

// Popover positioning and actions
function showPopover(clientX, clientY, draft, initialText) {
  pendingDraft = draft;
  popTitle.textContent = draft.mode === 'edit' ? 'Edit ' + draft.id : (draft.w ? 'New box marker' : 'New pin marker');
  popCoords.textContent = draft.t.toFixed(2) + 's · ' + Math.round(draft.x * 100) + '%,' + Math.round(draft.y * 100) + '%';
  popNote.value = initialText || '';
  popover.classList.add('open');
  const pw = 310, ph = 165;
  const left = Math.min(Math.max(12, clientX + 14), window.innerWidth - pw - 12);
  const top = Math.min(Math.max(12, clientY + 14), window.innerHeight - ph - 12);
  popover.style.left = left + 'px';
  popover.style.top = top + 'px';
  setTimeout(() => popNote.focus(), 10);
}
function closePopover() {
  popover.classList.remove('open');
  pendingDraft = null;
  dragBox.style.display = 'none';
}
function openEditPopover(m, rect) {
  showPopover(rect.left - 320, rect.top, { mode: 'edit', id: m.id, t: m.t, x: m.x, y: m.y, w: m.w, h: m.h }, m.note);
}

async function savePopover() {
  if (!pendingDraft) return;
  const note = popNote.value.trim();
  if (!note) { popNote.focus(); return; }
  const d = pendingDraft;
  closePopover();
  try {
    if (d.mode === 'edit') await patchMarker(d.id, note);
    else await createMarker({ t: d.t, x: d.x, y: d.y, ...(d.w && d.h ? { w: d.w, h: d.h } : {}), note });
  } catch (err) {
    toast('Save failed: ' + err.message);
  }
}
$('pop-save').onclick = savePopover;
$('pop-cancel').onclick = closePopover;
popNote.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); savePopover(); }
  else if (e.key === 'Escape') { e.preventDefault(); closePopover(); }
});

// Click-to-pin or drag-to-box on the video overlay
let drag = null;
function relPoint(e) {
  const r = overlay.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    r
  };
}
overlay.addEventListener('pointermove', (e) => {
  const pt = relPoint(e);
  coordHud.style.display = 'block';
  coordHud.textContent = curTime.toFixed(2) + 's · ' + Math.round(pt.x * 100) + '%, ' + Math.round(pt.y * 100) + '% (' + Math.round(pt.x * meta.width) + ', ' + Math.round(pt.y * meta.height) + 'px)';
  if (!drag) return;
  const x0 = Math.min(drag.x0, pt.x), y0 = Math.min(drag.y0, pt.y);
  const w = Math.abs(pt.x - drag.x0), h = Math.abs(pt.y - drag.y0);
  if (w > 0.015 || h > 0.015) {
    drag.isBox = true;
    dragBox.style.display = 'block';
    dragBox.style.left = (x0 * 100) + '%';
    dragBox.style.top = (y0 * 100) + '%';
    dragBox.style.width = (w * 100) + '%';
    dragBox.style.height = (h * 100) + '%';
  }
});
overlay.addEventListener('pointerleave', () => { coordHud.style.display = 'none'; });
overlay.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  closePopover();
  if (mediaDriver) mediaDriver.pause();
  const pt = relPoint(e);
  drag = { x0: pt.x, y0: pt.y, isBox: false, t: Math.round(curTime * 1000) / 1000 };
  overlay.setPointerCapture(e.pointerId);
});
overlay.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const pt = relPoint(e);
  const d = drag;
  drag = null;
  if (d.isBox) {
    const x = Math.min(d.x0, pt.x), y = Math.min(d.y0, pt.y);
    const w = Math.abs(pt.x - d.x0), h = Math.abs(pt.y - d.y0);
    showPopover(e.clientX, e.clientY, { mode: 'create', t: d.t, x, y, w, h }, '');
  } else {
    showPopover(e.clientX, e.clientY, { mode: 'create', t: d.t, x: pt.x, y: pt.y }, '');
  }
});

// Timeline scrubbing
let scrubbing = false;
function scrubAt(clientX) {
  const r = timelineWrap.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  if (mediaDriver) mediaDriver.seek(frac * duration);
}
timelineWrap.addEventListener('pointerdown', (e) => {
  scrubbing = true;
  timelineWrap.setPointerCapture(e.pointerId);
  if (mediaDriver) mediaDriver.pause();
  scrubAt(e.clientX);
});
timelineWrap.addEventListener('pointermove', (e) => { if (scrubbing) scrubAt(e.clientX); });
timelineWrap.addEventListener('pointerup', () => { scrubbing = false; });

// Transport buttons & keyboard shortcuts
playBtn.onclick = () => { if (!mediaDriver) return; if (playing) mediaDriver.pause(); else mediaDriver.play(); };
$('prev-f').onclick = () => { if (!mediaDriver) return; mediaDriver.pause(); mediaDriver.seek(curTime - 1 / (meta.fps || 60)); };
$('next-f').onclick = () => { if (!mediaDriver) return; mediaDriver.pause(); mediaDriver.seek(curTime + 1 / (meta.fps || 60)); };
speedSelect.onchange = () => { if (mediaDriver) mediaDriver.setRate(Number(speedSelect.value)); };
$('show-all-btn').onclick = () => {
  showGhost = !showGhost;
  $('show-all-btn').classList.toggle('active', showGhost);
  renderOverlayMarkers();
};
reloadBtn.onclick = () => {
  if (mediaDriver) mediaDriver.reload();
  reloadBtn.classList.remove('show');
  toast('Reloaded video');
};
$('copy-prompt').onclick = async () => {
  const text = 'Look at the ' + markers.length + ' marker' + (markers.length === 1 ? '' : 's') + ' in ' + CFG.markersPath + ' (run \`bun $SKILL/video.ts markers ' + CFG.meta.target + '\`), fix each issue in the video, and remove each marker once fixed.';
  try { await navigator.clipboard.writeText(text); toast('Copied AI prompt'); } catch { toast(text); }
};
$('export-btn').onclick = () => {
  const payload = { version: 1, target: meta.target, width: meta.width, height: meta.height, fps: meta.fps, duration, markers };
  const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'markers.json';
  a.click();
};

window.addEventListener('keydown', (e) => {
  if (e.target && ['TEXTAREA', 'INPUT', 'SELECT'].includes(e.target.tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); playBtn.click(); }
  else if (e.code === 'ArrowLeft' || e.key === ',') { e.preventDefault(); if (mediaDriver) { mediaDriver.pause(); mediaDriver.seek(curTime - (e.shiftKey ? 0.5 : 1 / (meta.fps || 60))); } }
  else if (e.code === 'ArrowRight' || e.key === '.') { e.preventDefault(); if (mediaDriver) { mediaDriver.pause(); mediaDriver.seek(curTime + (e.shiftKey ? 0.5 : 1 / (meta.fps || 60))); } }
});

// Live SSE sync when served by \`video.ts review\`
if (CFG.live && typeof EventSource !== 'undefined') {
  const es = new EventSource('/api/events');
  es.addEventListener('markers', (ev) => {
    try {
      const next = JSON.parse(ev.data);
      if (Array.isArray(next)) {
        markers = next;
        if (selectedId && !markers.some((m) => m.id === selectedId)) selectedId = null;
        renderAll();
      }
    } catch {}
  });
  es.addEventListener('media', () => { reloadBtn.classList.add('show'); });
}

initMedia();
renderAll();
updateTimeUi();
</script>
</body>
</html>
`
}

/**
 * Starts the local review studio server (`127.0.0.1` by default) serving either a rendered video
 * (with full HTTP Range seeking) or a prepared HTML composition (in a same-origin iframe), plus
 * live marker persistence to `markers.json` and SSE notifications when the AI removes markers or
 * re-renders the video.
 */
export async function startReviewServer(options: {
	meta: MediaMeta
	markersPath: string
	mediaFile: string
	assetRoot: string
	skillDir: string
	host?: string
	port?: number
}) {
	const { meta, markersPath, mediaFile, assetRoot, skillDir, host = '127.0.0.1', port = 4173 } = options
	const initial = await readMarkers(markersPath, {
		target: relative(dirname(markersPath), resolve(mediaFile)),
		width: meta.width,
		height: meta.height,
		fps: meta.fps,
		duration: meta.duration
	})

	const clients = new Set<ReadableStreamDefaultController<Uint8Array>>()
	const enc = new TextEncoder()
	const broadcast = (event: string, payload: unknown) => {
		const chunk = enc.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
		for (const ctrl of [...clients]) {
			try {
				ctrl.enqueue(chunk)
			} catch {
				clients.delete(ctrl)
			}
		}
	}

	// Watch the directory holding markers.json and the video so CLI updates (`markers remove` or re-render)
	// push live to any open browser tab.
	const watchers: FSWatcher[] = []
	let lastMarkersMtime = existsSync(markersPath) ? statSync(markersPath).mtimeMs : 0
	let lastMediaMtime = existsSync(mediaFile) ? statSync(mediaFile).mtimeMs : 0
	const watchDir = (dir: string, onChange: () => void) => {
		if (!existsSync(dir)) return
		try {
			watchers.push(watch(dir, { persistent: false }, onChange))
		} catch {}
	}
	await mkdir(dirname(markersPath), { recursive: true })
	const checkDisk = async () => {
		if (existsSync(markersPath)) {
			const mt = statSync(markersPath).mtimeMs
			if (mt !== lastMarkersMtime) {
				lastMarkersMtime = mt
				const latest = await readMarkers(markersPath)
				broadcast('markers', latest.markers)
			}
		}
		if (existsSync(mediaFile)) {
			const mt = statSync(mediaFile).mtimeMs
			if (mt !== lastMediaMtime) {
				lastMediaMtime = mt
				broadcast('media', { mtime: mt })
			}
		}
	}
	watchDir(dirname(markersPath), () => { void checkDisk() })
	if (dirname(mediaFile) !== dirname(markersPath)) watchDir(dirname(mediaFile), () => { void checkDisk() })

	const serveFile = (absPath: string, rangeHeader: string | null) => {
		if (!existsSync(absPath)) return new Response('not found', { status: 404 })
		const stat = statSync(absPath)
		if (!stat.isFile()) return new Response('not found', { status: 404 })
		const type = MIME[extname(absPath).toLowerCase()] ?? 'application/octet-stream'
		const file = Bun.file(absPath)
		if (rangeHeader) {
			const match = rangeHeader.match(/bytes=(\d*)-(\d*)/)
			if (match) {
				const start = match[1] ? Number(match[1]) : 0
				const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1
				if (start > end || start >= stat.size) {
					return new Response(null, { status: 416, headers: { 'content-range': `bytes */${stat.size}` } })
				}
				return new Response(file.slice(start, end + 1), {
					status: 206,
					headers: {
						'content-type': type,
						'content-length': String(end - start + 1),
						'content-range': `bytes ${start}-${end}/${stat.size}`,
						'accept-ranges': 'bytes',
						'cache-control': 'no-store'
					}
				})
			}
		}
		return new Response(file, {
			headers: {
				'content-type': type,
				'content-length': String(stat.size),
				'accept-ranges': 'bytes',
				'cache-control': 'no-store'
			}
		})
	}

	const mediaUrl = meta.kind === 'video' ? '/media/video' : '/composition'
	const server = Bun.serve({
		hostname: host,
		port,
		idleTimeout: 0,
		async fetch(req) {
			const url = new URL(req.url)
			const pathname = url.pathname

			if (req.method === 'GET' && pathname === '/') {
				const current = await readMarkers(markersPath, initial)
				const html = buildReviewHtml({ meta, markersPath, live: true, mediaUrl, initialMarkers: current.markers })
				return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
			}

			if (req.method === 'GET' && pathname === '/media/video' && meta.kind === 'video') {
				return serveFile(mediaFile, req.headers.get('range'))
			}

			if (req.method === 'GET' && pathname === '/composition' && meta.kind === 'composition') {
				const raw = await readFile(mediaFile, 'utf8')
				// Rewrite local file:// skill script URLs to /skill/... so they load cleanly over HTTP.
				const rewritten = raw.replaceAll(`file://${resolve(skillDir)}/`, '/skill/')
				return new Response(rewritten, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
			}

			if (req.method === 'GET' && pathname.startsWith('/skill/')) {
				const abs = safePathUnder(skillDir, pathname.slice('/skill/'.length))
				return abs ? serveFile(abs, req.headers.get('range')) : new Response('forbidden', { status: 403 })
			}

			if (req.method === 'GET' && pathname === '/api/state') {
				const store = await readMarkers(markersPath, initial)
				return Response.json({ meta, markersPath, markers: store.markers })
			}

			if (req.method === 'GET' && pathname === '/api/events') {
				let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
				const stream = new ReadableStream<Uint8Array>({
					start(ctrl) {
						controllerRef = ctrl
						clients.add(ctrl)
						ctrl.enqueue(enc.encode(': connected\n\n'))
					},
					cancel() {
						if (controllerRef) clients.delete(controllerRef)
					}
				})
				return new Response(stream, {
					headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }
				})
			}

			if (req.method === 'POST' && pathname === '/api/markers') {
				try {
					const body = (await req.json()) as { t: number; x: number; y: number; w?: number; h?: number; note: string }
					const { marker, store } = await addMarker(markersPath, body, initial)
					lastMarkersMtime = existsSync(markersPath) ? statSync(markersPath).mtimeMs : lastMarkersMtime
					broadcast('markers', store.markers)
					return Response.json({ marker, markers: store.markers }, { status: 201 })
				} catch (error) {
					return new Response(error instanceof Error ? error.message : String(error), { status: 400 })
				}
			}

			if (req.method === 'PATCH' && pathname.startsWith('/api/markers/')) {
				const id = decodeURIComponent(pathname.slice('/api/markers/'.length))
				try {
					const body = (await req.json()) as Record<string, unknown>
					const { marker, store } = await updateMarker(markersPath, id, body)
					lastMarkersMtime = existsSync(markersPath) ? statSync(markersPath).mtimeMs : lastMarkersMtime
					broadcast('markers', store.markers)
					return Response.json({ marker, markers: store.markers })
				} catch (error) {
					return new Response(error instanceof Error ? error.message : String(error), { status: 400 })
				}
			}

			if (req.method === 'DELETE' && pathname.startsWith('/api/markers/')) {
				const id = decodeURIComponent(pathname.slice('/api/markers/'.length))
				const { removed, store } = await removeMarkers(markersPath, [id])
				lastMarkersMtime = existsSync(markersPath) ? statSync(markersPath).mtimeMs : lastMarkersMtime
				broadcast('markers', store.markers)
				return Response.json({ removed, markers: store.markers })
			}

			if (req.method === 'DELETE' && pathname === '/api/markers') {
				const { removed, store } = await removeMarkers(markersPath, [], true)
				lastMarkersMtime = existsSync(markersPath) ? statSync(markersPath).mtimeMs : lastMarkersMtime
				broadcast('markers', store.markers)
				return Response.json({ removed, markers: store.markers })
			}

			// Relative assets for a live HTML composition (images, videos, fonts inside the build dir).
			if (req.method === 'GET' && meta.kind === 'composition') {
				const abs = safePathUnder(assetRoot, pathname)
				if (abs) return serveFile(abs, req.headers.get('range'))
			}

			return new Response('not found', { status: 404 })
		}
	})

	return {
		url: `http://${host}:${server.port}`,
		port: server.port,
		stop() {
			for (const w of watchers) w.close()
			for (const c of clients) {
				try {
					c.close()
				} catch {}
			}
			clients.clear()
			server.stop(true)
		}
	}
}

/** Cleans up temporary raw frames created during marker annotation. */
export async function cleanDir(dir: string) {
	await rm(dir, { recursive: true, force: true })
	await mkdir(dir, { recursive: true })
}
