// Reads a composition's layout through time and reports what a viewer would see as a defect,
// without rendering a frame: `video.ts lint` and `stills` inject this after film.js and call
// `Film.lint()`. It steps the film 20 times a second, so a finding carries the times to look at.
;(() => {
	const STEP = 0.05

	/** Platform UI danger zones as fractions of the frame (top, bottom, left, right). */
	const SAFE_ZONES = {
		tiktok: { label: 'TikTok', top: 0.1, bottom: 0.22, left: 0.05, right: 0.14 },
		reels: { label: 'Reels', top: 0.08, bottom: 0.2, left: 0.05, right: 0.12 },
		shorts: { label: 'Shorts', top: 0.06, bottom: 0.18, left: 0.05, right: 0.12 },
		portrait: { label: '9:16 social', top: 0.1, bottom: 0.22, left: 0.05, right: 0.14 },
		title: { label: 'title-safe', top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 }
	}

	/** A short name for an element: its id, or its tag and classes, and the start of its text. */
	const name = (el) => {
		const tag = el.id ? `#${el.id}` : el.tagName.toLowerCase() + [...el.classList].slice(0, 2).map((cls) => `.${cls}`).join('')
		const text = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ')
		return text ? `${tag} "${text.length > 28 ? `${text.slice(0, 27)}…` : text}"` : tag
	}

	/** Consecutive sample times as `from-to` ranges at least `min` seconds long. */
	const spans = (times, min) => {
		const out = []
		for (const t of times) {
			const last = out.at(-1)
			if (last && t - last[1] < STEP * 1.5) last[1] = t
			else out.push([t, t])
		}
		return out.map(([from, to]) => [from, to + STEP]).filter(([from, to]) => to - from >= min - 1e-6)
	}
	const range = ([from, to]) => `${from.toFixed(2)}-${to.toFixed(2)}s`
	const ranges = (times, min) => spans(times, min).map(range).join(', ')

	/** Parses rgb()/rgba() into [r, g, b, a], or null. */
	const parseRgb = (css) => {
		const m = css?.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/)
		if (!m) return null
		return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
	}

	/** WCAG relative luminance and contrast ratio for two opaque [r, g, b] colours. */
	const luminance = ([r, g, b]) => {
		const c = [r, g, b].map((v) => {
			const s = v / 255
			return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
		})
		return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
	}
	const contrast = (fg, bg) => {
		const a = luminance(fg)
		const b = luminance(bg)
		return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
	}

	/**
	 * Resolves the solid backdrop colour painted behind `el` in visual stacking order, or null when
	 * a gradient, image, video, canvas or backdrop-filter sits behind it (so contrast is only
	 * flagged when the background is provably solid).
	 */
	const solidBackdrop = (el) => {
		const rect = el.getBoundingClientRect()
		const cx = Math.min(Math.max((rect.left + rect.right) / 2, 0), Math.max(0, innerWidth - 1))
		const cy = Math.min(Math.max((rect.top + rect.bottom) / 2, 0), Math.max(0, innerHeight - 1))
		const stack = document.elementsFromPoint ? document.elementsFromPoint(cx, cy) : []
		const start = stack.findIndex((node) => node === el || node.contains(el))
		const chain = start >= 0 ? stack.slice(start) : (() => {
			const nodes = []
			for (let node = el; node; node = node.parentElement) nodes.push(node)
			return nodes
		})()
		const layers = []
		for (const node of chain) {
			if (node !== el && ['IMG', 'VIDEO', 'CANVAS', 'SVG'].includes(node.tagName)) return null
			const st = getComputedStyle(node)
			if (st.visibility === 'hidden' || Number(st.opacity) < 0.05) continue
			if (st.backgroundImage !== 'none' || (st.backdropFilter && st.backdropFilter !== 'none')) return null
			const bg = parseRgb(st.backgroundColor)
			if (bg && bg[3] > 0.01) {
				const eff = bg[3] * Number(st.opacity)
				layers.push([bg[0], bg[1], bg[2], eff])
				if (eff >= 0.99) break
			}
		}
		if (layers.length === 0 || layers.at(-1)[3] < 0.99) return null
		// Composite semi-transparent layers over the opaque base, bottom-up.
		let [r, g, b] = layers.at(-1)
		for (let i = layers.length - 2; i >= 0; i--) {
			const [lr, lg, lb, a] = layers[i]
			r = lr * a + r * (1 - a)
			g = lg * a + g * (1 - a)
			b = lb * a + b * (1 - a)
		}
		return [r, g, b]
	}

	/** The box a `clip-path` leaves of `rect`: an iris or a wipe hides what it has not reached. */
	const clipBox = (css, rect) => {
		const size = (value, whole) => (value.endsWith('%') ? (Number.parseFloat(value) / 100) * whole : Number.parseFloat(value))
		const inset = css.match(/^inset\(([^)]*?)(?:\s+round[^)]*)?\)/)?.[1].trim().split(/\s+/)
		if (inset) {
			const [top, right = top, bottom = top, left = right] = inset
			return { left: rect.left + size(left, rect.width), top: rect.top + size(top, rect.height), right: rect.right - size(right, rect.width), bottom: rect.bottom - size(bottom, rect.height) }
		}
		const circle = css.match(/^circle\((\S+) at (\S+) (\S+)\)/)
		if (!circle) return null
		const reach = size(circle[1], Math.hypot(rect.width, rect.height) / Math.SQRT2)
		const [x, y] = [rect.left + size(circle[2], rect.width), rect.top + size(circle[3], rect.height)]
		return { left: x - reach, top: y - reach, right: x + reach, bottom: y + reach }
	}
	const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) })

	/** What `look` says of everything inside an element that nobody sees: a scene not on yet, or over. */
	const NOTHING = { left: 0, top: 0, right: 0, bottom: 0 }
	const GONE = { gone: true, visible: false, hidden: true, opacity: 0, blur: 0, size: 0, area: 0, share: 0, rect: NOTHING, box: NOTHING, inFrame: NOTHING }

	/** Everything about one element at the current film time that the checks read. */
	const look = (el, frame, cache) => {
		const known = cache.get(el)
		if (known) return known
		const above = el.parentElement && el.parentElement !== document.documentElement ? look(el.parentElement, frame, cache) : null
		// Nothing inside it can show either, and most of a film is scenes that are not on.
		if (above?.gone) {
			cache.set(el, GONE)
			return GONE
		}
		const style = getComputedStyle(el)
		const rect = el.getBoundingClientRect()
		let box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
		// What an ancestor clips (a line mask, a window with overflow hidden) the viewer never sees.
		if (above?.clip) box = meet(box, above.clip)
		const cut = style.clipPath && style.clipPath !== 'none' ? clipBox(style.clipPath, rect) : null
		if (cut) box = meet(box, cut)
		const clips = /hidden|clip|scroll|auto/.test(style.overflowX + style.overflowY)
		const blur = Number(style.filter.match(/blur\(([\d.]+)px\)/)?.[1] ?? 0)
		// A clip-path inset(100% ...) or circle(0% ...) hides the element even while opacity is 1.
		const cp = style.clipPath
		const zeroClip =
			Boolean(above?.zeroClip) ||
			(cp && cp !== 'none' && (/circle\(\s*0(?:px|%)?/.test(cp) || /inset\(\s*100%/.test(cp) || /inset\([^)]*100%/.test(cp)))
		const seen = {
			rect,
			box,
			clip: clips || cut ? box : above?.clip,
			zeroClip,
			opacity: (above?.opacity ?? 1) * Number(style.opacity) * Number(style.filter.match(/opacity\(([\d.]+)\)/)?.[1] ?? 1),
			blur: Math.max(blur, above?.blur ?? 0),
			hidden: zeroClip || style.visibility === 'hidden' || style.display === 'none' || Boolean(above?.hidden && style.visibility !== 'visible'),
			size: Number.parseFloat(style.fontSize) * (el.offsetHeight ? rect.height / el.offsetHeight : 1),
			style
		}
		seen.inFrame = { left: Math.max(seen.box.left, 0), top: Math.max(seen.box.top, 0), right: Math.min(seen.box.right, frame.width), bottom: Math.min(seen.box.bottom, frame.height) }
		seen.area = Math.max(0, seen.inFrame.right - seen.inFrame.left) * Math.max(0, seen.inFrame.bottom - seen.inFrame.top)
		seen.visible = !seen.hidden && seen.opacity > 0.05 && seen.area > 4
		// A word waiting behind its line mask shows a sliver of its box at most.
		seen.share = seen.area / Math.max(1, rect.width * rect.height)
		// Not `visibility`: an element inside may turn that back on.
		seen.gone = zeroClip || seen.opacity <= 0.05 || style.display === 'none'
		cache.set(el, seen)
		return seen
	}

	/** The size most of the words in view of a product shot have on screen, in frame pixels. */
	const productText = (host, frame) => {
		const zoom = host.getBoundingClientRect().width / host.shot.width
		host.shot.words ??= [...host.shot.copy.querySelectorAll('span')].filter((el) => el.textContent.trim().length > 1).map((el) => ({ el, size: Number.parseFloat(getComputedStyle(el).fontSize) }))
		const sizes = host.shot.words
			.filter(({ el }) => {
				const rect = el.getBoundingClientRect()
				return rect.right > 0 && rect.left < frame.width && rect.bottom > 0 && rect.top < frame.height
			})
			.map(({ size }) => size * zoom)
			.sort((a, b) => a - b)
		return sizes[Math.floor(sizes.length / 2)] ?? 0
	}

	/** Where an element's own words are: a box may be wider than them, or they may run out of it. */
	const wordsBox = (el, rect) => {
		if (el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1) return rect
		const range = document.createRange()
		range.selectNodeContents(el)
		return range.getBoundingClientRect()
	}
	/** The nearest box around some words that is visibly a box, smaller than a scene. */
	const paintedBox = (el, frame) => {
		for (let node = el; node && node !== document.body; node = node.parentElement) {
			const style = getComputedStyle(node)
			const painted = (parseRgb(style.backgroundColor)?.[3] ?? 0) > 0.5 || (style.borderLeftWidth !== '0px' && style.borderRightWidth !== '0px')
			if (!painted || style.display === 'inline') continue
			const rect = node.getBoundingClientRect()
			return rect.width * rect.height < frame.width * frame.height * 0.7 ? rect : null
		}
		return null
	}

	/** True when an opaque element that is not part of `block` is painted over the point. */
	const covered = (block, x, y) => {
		const top = document.elementFromPoint(x, y)
		if (!top || block.contains(top) || top.contains(block)) return false
		if (top.shot) return true
		for (let el = top; el && !el.contains(block); el = el.parentElement) {
			const style = getComputedStyle(el)
			const alpha = Number(style.backgroundColor.match(/rgba?\([^)]*?(?:,\s*([\d.]+))?\)$/)?.[1] ?? 1)
			const painted = style.backgroundColor !== 'rgba(0, 0, 0, 0)' && alpha > 0.85
			if ((painted || style.backgroundImage !== 'none') && Number(style.opacity) >= 0.5) return true
		}
		return false
	}

	/**
	 * Whether it plays as a film or as slides: scenes that hand over through an almost empty frame,
	 * a picture that mostly stands still, a frame filled on one side only, scene after scene with
	 * one layout, and product text too small to read.
	 */
	const flow = (film, rhythm, product, step) => {
		const findings = []
		const at = (t) => rhythm[Math.min(rhythm.length - 1, Math.max(0, Math.round(t / step)))]
		const sections = film.sections.toSorted((a, b) => a.from - b.from)
		const end = (index) => sections[index].to ?? sections[index + 1]?.from ?? film.duration
		const settled = sections.map((section, index) => at(section.from + (end(index) - section.from) * 0.6))

		for (const [index, section] of sections.entries()) {
			if (index === 0) continue
			const around = Math.min(settled[index - 1].full, settled[index].full)
			const window_ = rhythm.filter(({ t }) => t >= section.from - 0.35 && t <= section.from + 0.6)
			const empty = window_.filter(({ full }) => full < around * 0.3)
			if (around > 0.06 && empty.length >= 2) {
				findings.push(`nearly empty ${range([empty[0].t, empty.at(-1).t + step])} between ${sections[index - 1].id} and ${section.id}: hand over with Film.next, or have the next scene's subject in place at the cut`)
			}
		}
		const bare = sections.filter((section, index) => index > 0 && (!section.how || section.how === 'cut'))
		if (sections.length >= 4 && bare.length > (sections.length - 1) * 0.6) {
			findings.push(`${bare.length} of ${sections.length - 1} scene changes are bare cuts, which reads as slides: carry something across with Film.next (push, cover, dive, morph)`)
		}

		const quiet = rhythm.filter(({ moved }) => !moved).length / rhythm.length
		if (quiet > 0.6 && film.duration > 6) findings.push(`nothing moves for ${Math.round(quiet * 100)}% of the film: let the camera, the product or the words carry more of it (Film.focus, Film.become, Film.speak)`)

		for (const [index, section] of sections.entries()) {
			if (end(index) - section.from < 1.5) continue
			const { map, full } = settled[index]
			if (full === 0 || full > 0.5) continue
			const used = (test) => [...map].some((cell, i) => cell && test(i % 32, Math.floor(i / 32)))
			// An upright film has its middle where the platforms leave room, a little above the frame's.
			const middle = innerHeight > innerWidth ? 8 : 9
			const sides = { right: !used((x) => x >= 17), left: !used((x) => x < 15), bottom: !used((x, y) => y >= middle), top: !used((x, y) => y < middle) }
			const blank = Object.keys(sides).filter((side) => sides[side])
			if (blank.length) findings.push(`the ${blank.join(' and ')} half of the frame is empty in ${section.id} (${settled[index].t.toFixed(1)}s): make the subject larger, or centre it`)
		}

		let run = [0]
		const same = (a, b) => {
			let [both, any] = [0, 0]
			for (let i = 0; i < a.length; i++) {
				if (a[i] && b[i]) both++
				if (a[i] || b[i]) any++
			}
			return any > 0 && both / any > 0.86
		}
		const close = () => {
			if (run.length >= 3) findings.push(`${run.map((index) => sections[index].id).join(', ')} share one layout: give a scene in between another framing (full frame, a close-up, words alone)`)
		}
		for (let index = 1; index < sections.length; index++) {
			if (settled[index].full < 0.85 && same(settled[index - 1].map, settled[index].map)) run.push(index)
			else {
				close()
				run = [index]
			}
		}
		close()

		// 24 px on a 1080 px frame is about the smallest a viewer reads in passing.
		const least = (24 * Math.min(innerWidth, innerHeight)) / 1080
		for (const [host, samples] of product) {
			for (const span of spans(samples.map(({ t }) => t), 1.5)) {
				const best = Math.max(...samples.filter(({ t }) => t >= span[0] && t <= span[1]).map(({ size }) => size))
				if (best > 0 && best < least) findings.push(`the product's text reaches only ${Math.round(best)} px in #${host.id || host.dataset.ui} ${range(span)}: move the camera in on what matters (Film.focus), or capture a smaller window`)
			}
		}
		return findings
	}

	/**
	 * `Film.lint(options)`: the findings, one line each.
	 * `data-lint="ui"` on a built product mock exempts its interface-sized text from type-size,
	 * reading-time and safe-zone checks; `data-hold` marks an intentional still beat.
	 */
	window.Film.lint = async (options = {}) => {
		const film = window.film
		const frame = { width: innerWidth, height: innerHeight }
		const floor = (28 * Math.min(frame.width, frame.height)) / 1080
		const findings = []

		// Portrait compositions check the 9:16 social UI safe zone by default unless overridden.
		const safeName = options.safe ?? window.LINT_SAFE ?? (frame.height > frame.width ? 'portrait' : null)
		const safeZone = safeName ? SAFE_ZONES[safeName] ?? null : null

		// Broken images or unloaded videos fail visibly in every frame.
		for (const img of document.images) {
			if (img.naturalWidth === 0) findings.push(`broken image: ${img.getAttribute('src') || name(img)} did not load`)
		}
		for (const video of document.querySelectorAll('video')) {
			if (video.readyState < 2) findings.push(`unloaded video: ${video.dataset.src ?? video.getAttribute('src') ?? name(video)} did not load`)
		}
		for (const el of document.querySelectorAll('[data-lottie]')) {
			if (el.dataset.lottieError || !el.lottie?.isLoaded) findings.push(`broken Lottie: ${el.dataset.lottie}: ${el.dataset.lottieError ?? 'did not load'}`)
		}
		for (const el of document.querySelectorAll('canvas[data-stage3d]')) {
			if (el.dataset.stage3dError) findings.push(`broken stage3d: ${name(el)}: ${el.dataset.stage3dError}`)
		}

		// Text is anything with words of its own; SplitText pieces report as the block they came from,
		// and a word of `Film.captions(..., { words: true })` as its caption line.
		const blockOf = (el) => (el.getAttribute('aria-hidden') === 'true' && el.closest('[aria-label]')) || (el.classList.contains('caption-word') && el.closest('.caption-line')) || el
		const media = [...document.querySelectorAll('img, video, svg, canvas, [data-ui]')]
		const all = [...document.body.querySelectorAll('*')].filter((el) => !['SCRIPT', 'STYLE'].includes(el.tagName))
		const hasText = (el) => [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())

		const blank = []
		const still = []
		const crossing = new Map()
		const small = new Map()
		const cutOff = new Map()
		const clippedBox = new Map()
		const lowContrast = new Map()
		const outsideSafe = new Map()
		const shown = new Map()
		const contrastChecked = new Set()
		const hidden = new Map()
		const spilled = new Map()
		const faint = new Map()
		const product = new Map()
		const rhythm = []
		let before = ''

		// Between two samples with nothing on the move the layout is the same, so the second one
		// repeats what the first one found. `render` reuses its frames by the same rule.
		const activity = window.Film.activeSpans()
		const EPS = 1e-4
		const rests = (from, to) => activity.eligible && !activity.spans.some(([start, end]) => from <= end + EPS && to >= start - EPS) && !activity.cuts.some((cut) => cut >= from - EPS && cut <= to + EPS)
		const add = (map, key, text, t) => {
			if (!map.has(key)) map.set(key, { text, times: [] })
			// Once per sample: a block of several pieces is seen once at each time.
			if (map.get(key).times.at(-1) !== t) map.get(key).times.push(t)
		}
		let last = null

		for (let t = 0; t <= film.duration + 1e-6; t += STEP) {
			// While one scene hands over to the next, both are on their way: words pass the edges and each other.
			const passing = film.sections.some(({ from, dur }) => dur && t >= from - 1e-6 && t <= from + dur + 1e-6)
			if (last && last.passing === passing && rests(last.t, t)) {
				last.t = t
				if (!last.held) still.push(t)
				if (last.blank) blank.push(t)
				rhythm.push({ ...last.beat, t, moved: false })
				for (const [host, size] of last.product) product.get(host).push({ t, size })
				for (const [map, key, text] of last.notes) add(map, key, text, t)
				continue
			}
			await film.seek(t, { clips: false })
			const cache = new Map()
			const texts = []
			let print = ''
			let held = false
			for (const el of all) {
				const seen = look(el, frame, cache)
				if (!seen.visible) continue
				if (el.hasAttribute('data-hold')) held = true
				print += `${Math.round(seen.rect.left * 2)},${Math.round(seen.rect.top * 2)},${Math.round(seen.rect.width * 2)},${Math.round(seen.rect.height * 2)},${seen.opacity.toFixed(2)},${seen.blur.toFixed(1)};`
				if (hasText(el)) {
					texts.push({ el, block: blockOf(el), seen })
					print += el.textContent
				}
			}
			// A clip that is playing changes the frame, whatever the layout does.
			for (const video of document.querySelectorAll('video[data-start]')) {
				const { start, from = 0, rate = 1, until = Infinity } = video.dataset
				const clipTime = Math.min((t - Number(start)) * Number(rate) + Number(from), Number(until), video.duration || Infinity)
				if (look(video, frame, cache).visible) print += `clip${Math.max(clipTime, 0).toFixed(2)};`
			}
			// A moving 3D stage camera or screen swap changes the frame even when the canvas rect stays fixed.
			for (const canvas of document.querySelectorAll('canvas[data-stage3d]')) {
				if (look(canvas, frame, cache).visible && canvas._stage3d?.fingerprint) {
					print += `s3d:${canvas._stage3d.fingerprint(t)};`
				}
			}
			const moved = print !== before
			if (!moved && !held) still.push(t)
			before = print
			last = { t, passing, held, blank: false, beat: null, product: [], notes: [] }

			const readable = texts.filter(({ seen }) => seen.opacity >= 0.5 && seen.blur < 3 && (seen.share > 0.35 || seen.area > frame.width * frame.height * 0.02))
			const pictures = media.filter((el) => look(el, frame, cache).visible && look(el, frame, cache).area > frame.width * frame.height * 0.005)
			last.blank = texts.length === 0 && pictures.length === 0
			if (last.blank) blank.push(t)

			// Where the frame holds something: a 32 x 18 map of text and imagery, the ground left out.
			const map = new Uint8Array(32 * 18)
			const cover = (box) => {
				const [x0, x1] = [Math.floor((box.left / frame.width) * 32), Math.ceil((box.right / frame.width) * 32)]
				const [y0, y1] = [Math.floor((box.top / frame.height) * 18), Math.ceil((box.bottom / frame.height) * 18)]
				for (let y = Math.max(0, y0); y < Math.min(18, y1); y++) for (let x = Math.max(0, x0); x < Math.min(32, x1); x++) map[y * 32 + x] = 1
			}
			for (const { seen } of texts) if (seen.opacity > 0.3) cover(seen.inFrame)
			for (const el of pictures) if (look(el, frame, cache).opacity > 0.3) cover(look(el, frame, cache).inFrame)
			// A card or a panel is something to look at too; a scene's own ground is not.
			for (const el of all) {
				const seen = look(el, frame, cache)
				if (!seen.visible || seen.opacity < 0.3 || seen.area > frame.width * frame.height * 0.8 || seen.area < frame.width * frame.height * 0.004) continue
				if (parseRgb(seen.style.backgroundColor)?.[3] > 0.5 || seen.style.borderTopWidth !== '0px' || seen.style.backgroundImage !== 'none') cover(seen.inFrame)
			}
			last.beat = { t, map, full: map.reduce((sum, cell) => sum + cell, 0) / map.length, moved: moved || t === 0 }
			rhythm.push(last.beat)

			// The size the product's own words have on screen, camera included.
			for (const host of document.querySelectorAll('[data-ui]')) {
				const seen = look(host, frame, cache)
				if (!host.shot || !seen.visible || seen.opacity < 0.9) continue
				if (!product.has(host)) product.set(host, [])
				const size = productText(host, frame)
				product.get(host).push({ t, size })
				last.product.push([host, size])
			}

			const note = (map, key, text) => {
				last.notes.push([map, key, text])
				add(map, key, text, t)
			}
			const blocks = new Map()
			for (const item of readable) {
				const ui = Boolean(item.el.closest('[data-lint~="ui"]'))
				const safeOk = ui || Boolean(item.el.closest('[data-lint~="safe-ok"]'))
				if (!blocks.has(item.block)) blocks.set(item.block, [])
				blocks.get(item.block).push(item)
				note(shown, item.block, name(item.block))
				if (!ui && item.seen.size < floor - 0.5) note(small, item.block, `${name(item.block)} at ${Math.round(item.seen.size)} px`)
				const { box } = item.seen
				// A scene that hides what runs out of it also hides it from `box`: the words themselves tell.
				const words = !ui && !passing && item.seen.share > 0 ? wordsBox(item.el, item.seen.rect) : box
				const outside = words.left < -4 || words.top < -4 || words.right > frame.width + 4 || words.bottom > frame.height + 4
				// Words of a picture the camera has gone into may well be half in view.
				const filmed = item.el.closest('[data-camera]')?.camera?.zoom(t) > 1.02
				if (!ui && !passing && !filmed && outside) note(cutOff, item.block, name(item.block))
				if (!ui && !passing && !outside) {
					const around = paintedBox(item.el, frame)
					if (around && (words.left < around.left - 5 || words.right > around.right + 5 || words.bottom > around.bottom + Math.max(8, item.seen.size * 0.35))) note(spilled, item.block, name(item.block))
				}

				// Overflow clipped by the element's own container (skip SplitText line masks).
				const st = item.seen.style
				if (!ui && item.el.getAttribute('aria-hidden') !== 'true' && /hidden|clip/.test(st.overflowX + st.overflowY)) {
					if (item.el.scrollHeight > item.el.clientHeight + 4 || item.el.scrollWidth > item.el.clientWidth + 4) {
						note(clippedBox, item.block, name(item.block))
					}
				}

				// Words half under a window or a card. All of it under is a layer above, which is fine.
				if (!ui && !passing && item.seen.share > 0.8) {
					const { left, right, top, bottom } = item.seen.inFrame
					const under = [0.08, 0.3, 0.5, 0.7, 0.92].filter((at) => covered(item.block, left + (right - left) * at, (top + bottom) / 2)).length
					if (under > 0 && under < 5) note(hidden, item.block, name(item.block))
				}

				// Platform safe-zone check (9:16 social chrome or explicit --safe zone).
				if (safeZone && !safeOk && !passing) {
					const top = frame.height * safeZone.top
					const bottom = frame.height * (1 - safeZone.bottom)
					const left = frame.width * safeZone.left
					const right = frame.width * (1 - safeZone.right)
					if (box.top < top - 2 || box.bottom > bottom + 2 || box.left < left - 2 || box.right > right + 2) {
						note(outsideSafe, item.block, `${name(item.block)} enters ${safeZone.label} UI zone`)
					}
				}

				// WCAG contrast on solid backdrops (checked once per readable block to keep lint fast).
				if (!contrastChecked.has(item.block) && item.seen.opacity >= 0.9 && st.backgroundClip !== 'text' && st.webkitBackgroundClip !== 'text') {
					const fg = parseRgb(st.color)
					const bg = fg && fg[3] >= 0.9 ? solidBackdrop(item.el) : null
					if (fg && bg) {
						const ratio = contrast(fg, bg)
						const bold = Number(st.fontWeight) >= 600
						const minRatio = item.seen.size >= 36 || (item.seen.size >= 28 && bold) ? 3.0 : 4.5
						if (ratio < minRatio) {
							note(lowContrast, item.block, `${name(item.block)} contrast ${ratio.toFixed(1)}:1 (need >= ${minRatio}:1)`)
						}
						contrastChecked.add(item.block)
					}
				}
			}

			// A line waiting its turn, or one not quite gone, under a readable one.
			if (!passing) {
				const dim = texts.filter(({ el, seen }) => seen.opacity >= 0.1 && seen.opacity < 0.5 && seen.share > 0.5 && !el.closest('[data-lint~="ui"]'))
				for (const low of dim) {
					for (const item of readable) {
						if (item.block === low.block || item.block.contains(low.el) || low.block.contains(item.el)) continue
						const [p, q] = [low.seen.inFrame, item.seen.inFrame]
						const [w, h] = [Math.min(p.right, q.right) - Math.max(p.left, q.left), Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top)]
						if (w <= 2 || h <= 2 || w * h < 0.15 * Math.min(low.seen.area, item.seen.area)) continue
						const [x, y] = [Math.max(p.left, q.left) + w / 2, Math.max(p.top, q.top) + h / 2]
						if (!covered(low.block, x, y) && !covered(item.block, x, y)) note(faint, `${name(item.block)}|${name(low.block)}`, `${name(item.block)} and ${name(low.block)}`)
					}
				}
			}

			// Two blocks of readable text on the same pixels, neither painted over by something opaque.
			const entries = [...blocks.entries()]
			for (let a = 0; a < entries.length && !passing; a++) {
				for (let b = a + 1; b < entries.length; b++) {
					const [blockA, itemsA] = entries[a]
					const [blockB, itemsB] = entries[b]
					if (blockA.contains(blockB) || blockB.contains(blockA)) continue
					const hit = itemsA.some((one) =>
						itemsB.some((two) => {
							const p = one.seen.inFrame
							const q = two.seen.inFrame
							const width = Math.min(p.right, q.right) - Math.max(p.left, q.left)
							const height = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top)
							if (width <= 2 || height <= 2) return false
							if (width * height < 0.15 * Math.min(one.seen.area, two.seen.area)) return false
							const x = Math.max(p.left, q.left) + width / 2
							const y = Math.max(p.top, q.top) + height / 2
							return !covered(blockA, x, y) && !covered(blockB, x, y)
						})
					)
					if (hit) note(crossing, `${name(blockA)}|${name(blockB)}`, `${name(blockA)} and ${name(blockB)}`)
				}
			}
		}
		await film.seek(0)

		const blankSpans = spans(blank, 0.1)
		if (blank[0] === 0 && !blankSpans.some(([from]) => from === 0)) blankSpans.unshift([0, STEP])
		for (const span of blankSpans) findings.push(`empty frame ${range(span)}: no text or imagery on screen`)
		for (const { text, times } of crossing.values()) {
			const when = ranges(times, 0.1)
			if (when) findings.push(`text crosses text ${when}: ${text}`)
		}
		for (const { text, times } of hidden.values()) {
			const when = ranges(times, 0.1)
			if (when) findings.push(`text half covered ${when}: ${text}`)
		}
		for (const { text, times } of faint.values()) {
			const when = ranges(times, 0.3)
			if (when) findings.push(`text over fainter text ${when}: ${text}`)
		}
		for (const { text, times } of spilled.values()) {
			const when = ranges(times, 0.3)
			if (when) findings.push(`text runs out of its box ${when}: ${text}`)
		}
		for (const { text, times } of cutOff.values()) {
			const when = ranges(times, 0.15)
			if (when) findings.push(`text cut off at the frame edge ${when}: ${text}`)
		}
		for (const { text, times } of clippedBox.values()) {
			const when = ranges(times, 0.15)
			if (when) findings.push(`text clipped by its container ${when}: ${text}`)
		}
		for (const { text, times } of outsideSafe.values()) {
			const when = ranges(times, 0.25)
			if (when) findings.push(`safe zone ${when}: ${text}`)
		}
		for (const { text, times } of lowContrast.values()) {
			findings.push(`low contrast at ${times[0].toFixed(2)}s: ${text}`)
		}
		const tiny = [...small.values()].map((entry) => ({ ...entry, when: ranges(entry.times, 0.5) })).filter((entry) => entry.when)
		for (const { text, when } of tiny.slice(0, 3)) findings.push(`text under ${Math.round(floor)} px ${when}: ${text}`)
		if (tiny.length > 3) findings.push(`text under ${Math.round(floor)} px: ${tiny.length - 3} more elements (mark a built product mock with data-lint="ui")`)

		// Reading-time check: short flashes and multi-word lines held too briefly to read.
		for (const [block, { text, times }] of shown) {
			if (block.closest('[data-lint~="ui"]')) continue
			const total = times.length * STEP
			const raw = (block.getAttribute('aria-label') ?? block.textContent ?? '').trim()
			const words = raw ? raw.split(/\s+/).length : 0
			if (words >= 4) {
				const needed = 0.35 + words * 0.22
				if (total < needed) findings.push(`line too brief to read (${total.toFixed(2)}s for ${words} words, aim >= ${needed.toFixed(1)}s) at ${times[0].toFixed(2)}s: ${text}`)
			} else if (total < 0.35 && raw.length > 3) {
				findings.push(`text on screen for only ${total.toFixed(2)}s at ${times[0].toFixed(2)}s: ${text}`)
			}
		}

		// Flag genuinely dead stretches (> 2.5s); clean 1-2s readable holds are good typography, not a defect.
		for (const span of spans(still, 2.5)) {
			const end = span[1] >= film.duration - STEP
			findings.push(`dead stretch ${range(span)}${end ? ' (add data-hold on an intentional end-card hold)' : ''}`)
		}

		findings.push(...flow(film, rhythm, product, STEP))

		// Two tweens on one property of one element at the same time cancel each other.
		const SETTINGS = new Set(['duration', 'ease', 'delay', 'stagger', 'onUpdate', 'onComplete', 'onStart', 'immediateRender', 'overwrite', 'repeat', 'yoyo', 'repeatDelay', 'startAt', 'id', 'data', 'lazy', 'paused', 'runBackwards', 'transformOrigin', 'parent', 'callbackScope', 'keyframes'])
		const alias = { autoAlpha: 'opacity', scaleX: 'scale', scaleY: 'scale' }
		const driven = new Map()
		for (const tween of film.tl.getChildren(true, true, false)) {
			if (tween.duration() < 0.02) continue
			let start = tween.startTime()
			for (let parent = tween.parent; parent && parent !== film.tl; parent = parent.parent) start = parent.startTime() + start / parent.timeScale()
			const end = start + tween.totalDuration()
			for (const target of tween.targets()) {
				if (!(target instanceof Element)) continue
				for (const key of Object.keys(tween.vars)) {
					if (SETTINGS.has(key)) continue
					const prop = alias[key] ?? key
					if (!driven.has(target)) driven.set(target, new Map())
					const runs = driven.get(target)
					if (!runs.has(prop)) runs.set(prop, [])
					runs.get(prop).push([start, end])
				}
			}
		}
		const clashes = new Set()
		for (const [target, runs] of driven) {
			for (const [prop, list] of runs) {
				list.sort((a, b) => a[0] - b[0])
				for (let i = 1; i < list.length; i++) {
					const overlap = Math.min(list[i - 1][1], list[i][1]) - list[i][0]
					if (overlap > 0.02) clashes.add(`two tweens drive ${prop} of ${name(target)} at once ${list[i][0].toFixed(2)}-${(list[i][0] + overlap).toFixed(2)}s: one cancels the other`)
				}
			}
		}
		findings.push(...[...clashes].slice(0, 8))

		// A large blur is redrawn on every frame, in software on a server.
		for (const el of all) {
			const style = getComputedStyle(el)
			const blur = Number(style.filter.match(/blur\(([\d.]+)px\)/)?.[1] ?? 0)
			const backdrop = style.backdropFilter && style.backdropFilter !== 'none'
			const share = (el.offsetWidth * el.offsetHeight) / (frame.width * frame.height)
			if ((blur >= 40 || backdrop) && share > 0.08 && !film.tl.getTweensOf(el).some((tween) => 'filter' in tween.vars)) {
				findings.push(`slow to render: ${name(el)} has ${backdrop ? 'a backdrop-filter' : `blur(${blur}px)`} over ${Math.round(share * 100)}% of the frame; a radial-gradient gives the same soft field at no cost`)
			}
		}

		for (const cue of film.cues) if (cue.t > film.duration) findings.push(`cue ${cue.sound} at ${cue.t}s is after the film ends (${film.duration.toFixed(2)}s)`)
		return findings
	}
})()
