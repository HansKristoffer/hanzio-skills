// Captures states of the real product for a composition: `shot(name)` in a `walk` script saves
// what the page shows as a picture and as a sharp copy of its elements (`snapshot.js`), with the
// images and fonts they use, then draws the copy and measures how well it matches the picture.
import { $ } from 'bun'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRegion } from './snapshot.js'

export type Region = { x: number; y: number; width: number; height: number }
/** `<name>.json` beside a shot: its size in CSS pixels, and the share of pixels its copy gets right. */
export type ShotInfo = { width: number; height: number; scale: number; same: number; use: 'copy' | 'picture'; notes: string[] }
type ShotOptions = { of?: string; around?: string; clip?: Region; pad?: number; hide?: string | string[]; use?: 'copy' | 'picture' }

type Page = {
	evaluate<T, A = undefined>(fn: string | ((arg: A) => T | Promise<T>), arg?: A): Promise<T>
	addStyleTag(options: { content: string }): Promise<{ evaluate(fn: (el: Element) => void): Promise<void> }>
	screenshot(options: Record<string, unknown>): Promise<Buffer>
	viewportSize(): { width: number; height: number } | null
	goto(url: string): Promise<unknown>
	setViewportSize(size: { width: number; height: number }): Promise<void>
	context(): { request: { get(url: string, options?: Record<string, unknown>): Promise<{ ok(): boolean; body(): Promise<Buffer>; text(): Promise<string>; headers(): Record<string, string> }> } }
	close(): Promise<void>
}

/** Developer tools and dev-server badges that sit on top of a local app and must not be in a film. */
export const DEV_OVERLAYS = [
	'nextjs-portal',
	'vite-error-overlay',
	'#__vue-devtools-container__',
	'#__vue-inspector-container__',
	'.tsqd-parent-container',
	'.TanStackRouterDevtools',
	'[class*="TanStackRouterDevtools"]',
	'[data-tanstack-router-devtools]',
	'#react-refresh-overlay',
	'#webpack-dev-server-client-overlay',
	'[data-testid="nuxt-devtools-container"]',
	'#nuxt-devtools-container',
	'#vercel-live-feedback',
	'vercel-live-feedback'
]

/** Hides developer overlays, now and after every navigation of the context. */
export async function hideOverlays(context: { addInitScript(script: unknown, arg: unknown): Promise<void> }) {
	await context.addInitScript((css: string) => {
		const add = () => {
			if (!document.documentElement || document.getElementById('pv-hide')) return
			document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pv-hide', textContent: css }))
		}
		add()
		// This runs before <html> exists.
		new MutationObserver(add).observe(document, { childList: true, subtree: true })
	}, `${DEV_OVERLAYS.join(',')}{display:none!important}`)
}

const FULL_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

/** The bytes behind a URL as the page would get them, sign-ins included, or null. */
async function download(page: Page, url: string) {
	if (url.startsWith('file:')) {
		const file = Bun.file(fileURLToPath(url.split('?')[0]))
		return (await file.exists()) ? { body: Buffer.from(await file.arrayBuffer()), type: file.type } : null
	}
	const response = await page.context().request.get(url).catch(() => null)
	return response?.ok() ? { body: await response.body(), type: response.headers()['content-type'] ?? '' } : null
}

/**
 * Saves the web fonts a page has loaded, of the given families (all when left out), into `dir`,
 * and returns their `@font-face` rules pointing at the copies.
 */
export async function saveFonts(page: Page, dir: string, families?: Set<string>) {
	const found = await page.evaluate(() => {
		const faces: { css: string; base: string }[] = []
		const closed: string[] = []
		const read = (sheet: CSSStyleSheet, base: string) => {
			let list: CSSRuleList
			try {
				list = sheet.cssRules
			} catch {
				if (sheet.href) closed.push(sheet.href)
				return
			}
			for (const rule of list) {
				if (rule instanceof CSSFontFaceRule) faces.push({ css: rule.cssText, base })
				else if (rule instanceof CSSImportRule) {
					if (rule.styleSheet) read(rule.styleSheet, rule.styleSheet.href ?? base)
				} else if ('cssRules' in rule) read(rule as unknown as CSSStyleSheet, base)
			}
		}
		for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) read(sheet, sheet.href ?? document.baseURI)
		const loaded = [...document.fonts].filter((face) => face.status === 'loaded').map((face) => ({ family: face.family.replace(/["']/g, ''), weight: face.weight, style: face.style }))
		return { faces, closed, loaded, fetched: performance.getEntriesByType('resource').map((entry) => entry.name) }
	})
	const { request } = page.context()
	// A stylesheet from another site is read again. Font services answer by browser: with a cut-down
	// user agent Google sends single-weight files in place of the variable font.
	for (const href of found.closed) {
		const text = await request.get(href, { headers: { 'user-agent': FULL_AGENT } }).then((response) => (response.ok() ? response.text() : ''), () => '')
		for (const css of text.match(/@font-face\s*{[^}]*}/g) ?? []) found.faces.push({ css, base: href })
	}

	// A face with no rule to read (a script added it) is matched to a font file by name.
	const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
	for (const { family, weight, style } of found.loaded) {
		if (found.faces.some(({ css }) => css.match(/font-family:\s*["']?([^;"']+)/)?.[1]?.trim().toLowerCase() === family.toLowerCase())) continue
		const url = found.fetched.find((entry) => /\.(woff2?|ttf|otf)(\?|$)/.test(entry) && plain(new URL(entry).pathname.split('/').pop() ?? '').startsWith(plain(family)))
		if (url) found.faces.push({ css: `@font-face { font-family: "${family}"; src: url("${url}"); font-weight: ${weight}; font-style: ${style}; }`, base: url })
	}

	const fetched = new Set(found.fetched)
	const saved = new Map<string, string>()
	const rules: string[] = []
	for (const { css, base } of found.faces) {
		const family = css.match(/font-family:\s*["']?([^;"']+)/)?.[1]?.trim()
		const source = css.match(/url\(\s*["']?([^"')]+\.woff2[^"')]*)/)?.[1] ?? css.match(/url\(\s*["']?([^"')]+)/)?.[1]
		if (!family || !source || (families && !families.has(family.toLowerCase()))) continue
		const url = source.startsWith('data:') ? source : new URL(source, base).href
		// Only the files the page itself needed: a service lists one per script and weight.
		if (!url.startsWith('data:') && fetched.size > 0 && !fetched.has(url)) continue
		if (!saved.has(url)) {
			if (url.startsWith('data:')) saved.set(url, url)
			else {
				const font = await download(page, url)
				if (!font) continue
				const file = `${family.toLowerCase().replace(/\W+/g, '-')}-${Bun.hash(url).toString(36).slice(0, 6)}${extname(new URL(url).pathname) || '.woff2'}`
				await writeFile(join(dir, file), font.body)
				saved.set(url, file)
			}
		}
		const rule = css.replace(/src:[^;}]+;?/, `src: url("${saved.get(url)}");`)
		if (!rules.includes(rule)) rules.push(rule)
	}
	return { rules, files: [...saved.values()].filter((file) => !file.startsWith('data:')) }
}

/** Waits for fonts, images and running animations, so a shot is never caught halfway. */
async function settle(page: Page) {
	await page.evaluate(async () => {
		const within = (promise: Promise<unknown>, ms: number) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))])
		await within(document.fonts.ready, 5000)
		await within(Promise.all([...document.images].filter((image) => !image.complete).map((image) => image.decode().catch(() => {}))), 5000)
		const finite = () => document.getAnimations().filter((animation) => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
		await within(Promise.all(finite().map((animation) => animation.finished.catch(() => {}))), 3000)
		await new Promise((resolve) => setTimeout(resolve, 50))
	})
}

/** The page a copy is drawn on, here to compare it and in `film.js` to film it: a shadow root keeps the two stylesheets apart. */
export function uiMarkup(copy: string, fonts: string) {
	return `<!doctype html><meta charset="utf-8"><style>${fonts}html,body{margin:0;background:transparent}</style><div id="ui"></div><script>const host=document.getElementById('ui');host.attachShadow({mode:'open'}).innerHTML=${JSON.stringify(UI_BASE + copy).replace(/</g, '\\u003c')}</script>`
}

/** Every element of a copy is placed by itself; the host page's inherited styles stop here. */
export const UI_BASE =
	'<style>:host{all:initial}:where(.pv-root){display:block;position:absolute;left:0;top:0;overflow:hidden;box-sizing:border-box}:where(.pv-root *){position:absolute;box-sizing:border-box;margin:0;min-width:0;min-height:0;max-width:none;max-height:none}:where(.pv-root span){white-space:pre;display:block}:where(.pv-root svg,.pv-root svg *){position:static}:where(.pv-root svg){overflow:visible}:where(.pv-root input,.pv-root textarea,.pv-root select){border:0;background:none;outline:0;border-radius:0;font:inherit}</style>'

/** Share of pixels that match, and the box of the worst mismatch, between two pictures of one size. */
export async function comparePictures(one: string, two: string, width: number, height: number) {
	const read = async (file: string) =>
		new Uint8Array(await $`ffmpeg -v error -i ${file} -vf ${`scale=${width}:${height}:flags=area,format=rgba,premultiply=inplace=1`} -f rawvideo -pix_fmt rgba -`.quiet().arrayBuffer())
	const [a, b] = await Promise.all([read(one), read(two)])
	const cell = 40
	const columns = Math.ceil(width / cell)
	const wrong = new Uint32Array(columns * Math.ceil(height / cell))
	const off = (i: number, j: number) => Math.max(Math.abs(a[i * 4] - b[j * 4]), Math.abs(a[i * 4 + 1] - b[j * 4 + 1]), Math.abs(a[i * 4 + 2] - b[j * 4 + 2]), Math.abs(a[i * 4 + 3] - b[j * 4 + 3]))
	// Letters may sit a pixel to the side; a pixel counts as wrong when no neighbour matches either.
	const near = [-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1]
	const pixels = width * height
	let total = 0
	for (let i = 0; i < pixels; i++) {
		if (off(i, i) < 40 || near.some((step) => i + step >= 0 && i + step < pixels && off(i, i + step) < 40)) continue
		total++
		wrong[Math.floor(Math.floor(i / width) / cell) * columns + Math.floor((i % width) / cell)]++
	}
	let worst = 0
	for (let i = 1; i < wrong.length; i++) if (wrong[i] > wrong[worst]) worst = i
	return { same: 1 - total / pixels, worst: { x: (worst % columns) * cell, y: Math.floor(worst / columns) * cell, share: wrong[worst] / cell ** 2 } }
}

/**
 * `shot(name, options)` for a page. It saves `<dir>/<name>.png`, `<name>.html` (the copy, plain
 * enough to edit by hand) and `<name>.json`. `openCheck` opens a blank page to draw the copy on.
 *
 * - no option: what the window shows. `clip: { x, y, width, height }` or `around: selector` with
 *   `pad` (24) for a part of it.
 * - `of: selector`: that element alone, with nothing behind it, so its round corners stay clear.
 * - `hide`: selectors to leave out. `use: 'picture'` films the screenshot whatever the copy is like.
 */
export function shooter(page: Page, dir: string, openCheck: (size: { width: number; height: number }, scale: number) => Promise<Page>) {
	return async function shot(name: string, options: ShotOptions = {}) {
		if (!/^[\w-]+$/.test(name)) throw new Error(`name a shot with letters, digits and dashes, not "${name}"`)
		await mkdir(join(dir, 'files'), { recursive: true })
		await settle(page)
		const hidden = options.hide ? await page.addStyleTag({ content: `${[options.hide].flat().join(',')}{visibility:hidden!important}` }) : null

		const selector = options.of ?? options.around
		const window_ = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }))
		let region: Region = options.clip ?? { x: 0, y: 0, width: window_.width, height: window_.height }
		if (selector) {
			const box = await page.evaluate((css: string) => {
				const el = document.querySelector(css)
				el?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
				const rect = el?.getBoundingClientRect()
				return rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
			}, selector)
			if (!box?.width || !box.height) throw new Error(`shot "${name}": nothing on the page matches ${selector}`)
			const pad = options.of ? 0 : (options.pad ?? 24)
			const left = Math.max(0, Math.floor(box.x - pad))
			const top = Math.max(0, Math.floor(box.y - pad))
			region = { x: left, y: top, width: Math.min(window_.width, Math.ceil(box.x + box.width + pad)) - left, height: Math.min(window_.height, Math.ceil(box.y + box.height + pad)) - top }
			if (options.of && (box.y < 0 || box.height > window_.height)) console.warn(`shot "${name}": ${selector} is taller than the window; make the window taller with page.setViewportSize`)
		}

		// An element on its own: everything else turns invisible, and the page's ground with it.
		const alone = options.of
			? await page.evaluate((css: string) => {
					const el = document.querySelector(css)!
					for (const node of [el, ...el.querySelectorAll('*')]) if (getComputedStyle(node).visibility !== 'visible') node.setAttribute('data-pv-hidden', '')
					el.setAttribute('data-pv-only', '')
					const style = Object.assign(document.createElement('style'), {
						id: 'pv-only',
						textContent: '*{visibility:hidden!important}html,body{background:transparent!important}::backdrop{background:transparent!important}[data-pv-only],[data-pv-only] *{visibility:visible!important}[data-pv-hidden]{visibility:hidden!important}'
					})
					document.head.append(style)
					return true
				}, options.of)
			: false
		const picture = join(dir, `${name}.png`)
		try {
			await page.screenshot({ path: picture, clip: region, scale: 'device', omitBackground: Boolean(alone), animations: 'disabled', caret: 'hide' })
		} finally {
			if (alone) {
				await page.evaluate(() => {
					document.getElementById('pv-only')?.remove()
					for (const el of document.querySelectorAll('[data-pv-only],[data-pv-hidden]')) for (const attr of ['data-pv-only', 'data-pv-hidden']) el.removeAttribute(attr)
				})
			}
		}

		const copy = await page.evaluate<Awaited<ReturnType<typeof copyRegion>>, { region: Region; only?: string }>(`(${copyRegion.toString()})(${JSON.stringify({ region, only: options.of })})` as unknown as string)
		await hidden?.evaluate((el) => el.remove())
		const notes = [...copy.notes]

		// The images it shows, saved beside it: a film opens from disk and may be drawn offline.
		let { html, css } = copy
		for (const url of copy.urls) {
			const image = await download(page, url)
			if (!image) {
				notes.push(`could not save ${url.slice(0, 80)}`)
				continue
			}
			const kind = image.type.match(/image\/(\w+)/)?.[1]
			const file = `${Bun.hash(url).toString(36)}.${kind === 'svg' ? 'svg' : (kind ?? (extname(new URL(url).pathname).slice(1) || 'png'))}`
			await writeFile(join(dir, 'files', file), image.body)
			html = html.replaceAll(url.replace(/&/g, '&amp;'), `files/${file}`)
			css = css.replaceAll(url, `files/${file}`)
		}
		const families = new Set([...css.matchAll(/font-family:([^;}]+)/g)].flatMap(([, list]) => list.split(',').map((family) => family.trim().replace(/^["']|["']$/g, '').toLowerCase())))
		const fonts = await saveFonts(page, join(dir, 'files'), families)
		// The page's fonts get names of their own: a second site's Inter, or the film's, is another file.
		const tag = ` ${Bun.hash(new URL(await page.evaluate(() => location.href)).origin).toString(36).slice(0, 4)}`
		const own = new Set(fonts.rules.map((rule) => rule.match(/font-family:\s*["']?([^;"']+)/)![1].trim().toLowerCase()))
		css = css.replace(/font-family:([^;}]+)/g, (_, list: string) => `font-family:${list.split(',').map((family) => { const bare = family.trim().replace(/^["']|["']$/g, ''); return own.has(bare.toLowerCase()) ? `"${bare}${tag}"` : family.trim() }).join(', ')}`)
		const fontsFile = join(dir, 'fonts.css')
		const known = existsSync(fontsFile) ? await readFile(fontsFile, 'utf8') : ''
		const added = fonts.rules
			.map((rule) => rule.replace(/url\("(?!data:)/, 'url("files/').replace(/font-family:\s*["']?([^;"']+)["']?/, (_, family: string) => `font-family: "${family.trim()}${tag}"`))
			.filter((rule) => !known.includes(rule))
		if (added.length) await writeFile(fontsFile, `${known}${added.join('\n')}\n`)

		await writeFile(join(dir, `${name}.html`), `<style>\n${css}\n</style>\n${html}\n`)

		// Draw the copy the way a film will, and compare.
		const width = Math.round(region.width)
		const height = Math.round(region.height)
		const check = join(dir, `.${name}.check.html`)
		const drawn = join(dir, `.${name}.check.png`)
		await writeFile(check, uiMarkup(`<style>${css}</style>${html}`, existsSync(fontsFile) ? await readFile(fontsFile, 'utf8') : ''))
		const blank = await openCheck({ width, height }, window_.scale)
		await blank.goto(`file://${check}`)
		await blank.evaluate(async () => {
			await document.fonts.ready
			const root = document.getElementById('ui')!.shadowRoot!
			await Promise.all([...root.querySelectorAll('img')].map((image) => image.decode().catch(() => {})))
		})
		await blank.screenshot({ path: drawn, scale: 'device', omitBackground: Boolean(alone), clip: { x: 0, y: 0, width, height } })
		await blank.close()
		const { same, worst } = await comparePictures(picture, drawn, width, height)
		const use = options.use ?? (same >= 0.985 ? 'copy' : 'picture')
		const info: ShotInfo = { width, height, scale: window_.scale, same: Math.round(same * 1e4) / 1e4, use, notes }
		await writeFile(join(dir, `${name}.json`), JSON.stringify(info, null, 2))

		console.log(`shot ${name}: ${width}x${height}, ${copy.count} elements, the copy matches the screen ${(same * 100).toFixed(1)}%`)
		if (use === 'picture' && !options.use) {
			console.log(`  films the picture instead; the copy differs most around ${worst.x},${worst.y} (compare ${relative(process.cwd(), picture)} with ${relative(process.cwd(), drawn)})`)
		}
		for (const note of notes) console.log(`  note: ${note}`)
		return info
	}
}

/**
 * The `data-ui` parts of a composition: each shot's copy or picture, ready for `film.js` to mount,
 * and the fonts they need. Paths come out relative to the composition.
 */
export async function loadShots(html: string, base: string) {
	const shots: Record<string, { markup: string; width: number; height: number; use: string; picture: string }> = {}
	const fonts = new Set<string>()
	for (const [, src] of html.matchAll(/\sdata-ui="([^"]+)"/g)) {
		if (shots[src]) continue
		const file = join(base, src)
		if (!existsSync(`${file}.json`)) throw new Error(`data-ui="${src}": no such shot; a walk script's shot("${basename(src)}") writes ${src}.json`)
		const info: ShotInfo = JSON.parse(await readFile(`${file}.json`, 'utf8'))
		const folder = relative(base, dirname(file)) || '.'
		const markup = (await readFile(`${file}.html`, 'utf8')).replaceAll(/(url\("|src=")files\//g, `$1${folder}/files/`)
		shots[src] = { markup, width: info.width, height: info.height, use: info.use, picture: `${src}.png` }
		const face = join(dirname(file), 'fonts.css')
		if (existsSync(face)) fonts.add((await readFile(face, 'utf8')).replaceAll('url("files/', `url("${folder}/files/`))
	}
	return { shots, fonts: [...fonts].join('\n') }
}
