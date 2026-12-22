// Direction: the product's interface as parts to point at (`data-ui`), a camera, a pointer that
// presses them, highlights, hand-overs between scenes, and moments taken from the voice. Injected
// after film.js. Helpers take a target, not coordinates: the film measures it once everything is
// on the timeline, at the moment it is needed, so nothing is placed by eye.
//
// A target is an element, a selector, `[video, mark]`, a box in the page's pixels, a part of a product
// shot (`#list text=Ines Duarte`: the shot, then what is inside it), or a list of these, taken together.
;(() => {
	const { gsap, CustomEase } = window
	const Film = window.Film
	// The camera leaves at once and takes its time to settle, so the landing is where the eye rests.
	CustomEase.create('glide', 'M0,0 C0.32,0 0.08,1 1,1')

	const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value))
	const mix = (from, to, amount) => from + (to - from) * amount
	/** For numbers inside a style GSAP reads: it takes the leftovers of a subtraction, such as 1.1e-13, for two numbers. */
	const tidy = (value) => Math.round(value * 100) / 100
	const film = () => window.film

	// ---------------------------------------------------------------------------------- targets

	const squash = (text) => (text ?? '').replace(/\s+/g, '')
	const CONTROLS = ['button', 'a', 'label', 'summary'].map((tag) => `[data-tag="${tag}"],${tag}`).join(',') + ',[role=button],[role=tab],[role=option],[role=menuitem],[role=link],[role=checkbox],[role=switch]'

	/** Elements holding exactly (or with `partial`, among other words) this text: the words themselves, or the button, link or pill they label. */
	const byText = (root, value, partial) => {
		const want = squash(value)
		const holds = (el) => (partial ? squash(el.value ?? el.textContent).includes(want) : squash(el.value ?? el.textContent) === want)
		const found = [...root.querySelectorAll('*')].filter((el) => !/^(style|script|svg|path|title)$/.test(el.localName) && holds(el) && ![...el.children].some(holds))
		return [...new Set(found.map((el) => {
			const around = (box) => box && squash(box.textContent) === squash(el.textContent) && box
			const control = around(el.closest(CONTROLS))
			if (control) return control
			// A pill or a badge is its painted box; words in a plain cell are the words.
			const box = el.matches('.pv-root span') && around(el.parentElement)
			if (!box) return el
			const { backgroundColor, borderTopWidth } = getComputedStyle(box)
			return !/, 0\)$|^transparent$/.test(backgroundColor) || borderTopWidth !== '0px' ? box : el
		}))]
	}
	/** A shot's elements are plain boxes that remember their tag, so `button` finds `[data-tag=button]`. */
	const tagged = (css) => css.replace(/(^|[\s>+~,])([a-z][a-z0-9]*)(?=[.#[:\s>+~,]|$)/g, (_, lead, tag) => `${lead}:is(${tag},[data-tag="${tag}"])`)
	const select = (root, css) => {
		for (const version of [css, /["']/.test(css) ? null : tagged(css)]) {
			if (!version) continue
			try {
				const found = [...root.querySelectorAll(version)]
				if (found.length) return found
			} catch {}
		}
		return []
	}
	const within = (root, selector) => {
		const [, scope, partial, text] = selector.match(/^(.*?)(?:^|\s)text(\*?)=(.+)$/) ?? []
		if (text === undefined) return select(root, selector)
		const scopes = scope.trim() ? select(root, scope.trim()) : [root]
		return scopes.flatMap((el) => byText(el, text.trim(), Boolean(partial)))
	}

	/** Every element for a selector; the start of it may name a product shot and the rest a part of it. */
	const query = (selector) => {
		const words = selector.trim().split(/\s+/)
		for (let count = words.length - 1; count > 0; count--) {
			const hosts = select(document, words.slice(0, count).join(' ')).filter((el) => el.shot)
			if (hosts.length) return hosts.flatMap((host) => within(host.shot.copy, words.slice(count).join(' ')))
		}
		return within(document, selector)
	}
	/** Why nothing matched: what the shot does hold, the likeliest first. */
	const explain = (selector) => {
		const host = [...document.querySelectorAll('[data-ui]')].find((el) => el.shot && el.id && selector.startsWith(`#${el.id}`))
		if (!host) return 'nothing in the composition matches it'
		const wanted = selector.slice(host.id.length + 1).toLowerCase().replace(/\btext\*?=/, ' ').match(/[\p{L}\p{N}]{2,}/gu) ?? []
		const texts = [...host.shot.copy.querySelectorAll('span')].map((el) => el.textContent.trim()).filter((text) => text.length > 1).map((text) => `text=${text.slice(0, 40)}`)
		const names = [...host.shot.copy.querySelectorAll('*')].flatMap((el) => [...el.attributes].filter(({ name }) => /^(id|role|aria-label|data-(?!tag).*)$/.test(name)).map(({ name, value }) => (name === 'id' ? `#${value}` : `[${name}="${value}"]`)))
		// Letter pairs in common, so a slip in spelling still finds its word.
		const pairs = (text) => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)))
		const score = (entry) => {
			const known = pairs(entry.toLowerCase())
			return wanted.reduce((sum, word) => sum + [...pairs(word)].filter((pair) => known.has(pair)).length / Math.max(1, word.length - 1), 0) - entry.length / 1000
		}
		const known = [...new Set([...names, ...texts])].map((entry, index) => ({ entry, index, score: score(entry) })).sort((a, b) => b.score - a.score || a.index - b.index)
		return `the shot ${host.dataset.ui} holds: ${known.slice(0, 24).map(({ entry }) => entry).join(', ')}`
	}

	/**
	 * The element for a selector, or a part of a product shot (`Film.ui('#list text=Ines Duarte')`,
	 * `Film.ui('#list [data-testid=total]')`), for any GSAP tween. `Film.uiAll` returns all of them.
	 */
	Film.ui = (selector) => Film.uiAll(selector)[0]
	Film.uiAll = (selector) => {
		const found = typeof selector === 'string' ? query(selector) : [selector].flat()
		if (!found.length) throw new Error(`no "${selector}": ${explain(selector)}`)
		return found
	}

	/** What a helper was pointed at: its element and a way to read its box in frame pixels right now. */
	const aim = (target) => {
		if (target?.target) return aim(target.target)
		if (Array.isArray(target) && !(typeof target[0] === 'string' ? Film.ui(target[0]) : target[0])?.matches?.('video, img')) {
			// Several at once: the box around them all.
			const goals = target.map(aim)
			return {
				el: goals[0].el,
				read() {
					const boxes = goals.map((goal) => goal.read())
					const [x, y] = ['x', 'y'].map((side) => Math.min(...boxes.map((box) => box[side])))
					return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) - x, height: Math.max(...boxes.map((box) => box.y + box.height)) - y }
				}
			}
		}
		if (Array.isArray(target)) {
			const media = typeof target[0] === 'string' ? Film.ui(target[0]) : target[0]
			const part = typeof target[1] === 'string' ? Film.clipMark(media, target[1]).region : target[1]
			if (!part) throw new Error(`mark "${target[1]}" has no element to frame: give rec.mark a selector`)
			return {
				el: media,
				media,
				read() {
					const box = screen(media)
					const shown = Film.contentBox(media)
					const zoom = box.width / media.offsetWidth
					return { x: box.x + (shown.x + part.x * shown.ratio) * zoom, y: box.y + (shown.y + part.y * shown.ratio) * zoom, width: part.width * shown.ratio * zoom, height: part.height * shown.ratio * zoom }
				}
			}
		}
		if (typeof target === 'string' || target instanceof Element) {
			const el = Film.ui(target)
			return { el, read: () => screen(el) }
		}
		if (Number.isFinite(target?.width)) return { el: null, read: () => target }
		throw new Error(`cannot aim at ${JSON.stringify(target)}`)
	}
	/** An element's box in frame pixels, also while a preview shows the film scaled. */
	const screen = (el) => {
		const body = document.body.getBoundingClientRect()
		const fit = body.width / document.body.offsetWidth || 1
		const rect = el.getBoundingClientRect()
		return { x: (rect.left - body.left) / fit, y: (rect.top - body.top) / fit, width: rect.width / fit, height: rect.height / fit }
	}
	/** The light-DOM element something sits in: a part of a shot counts as its host. */
	const lightOf = (el) => (el?.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : el)
	/** Where overlays for a target go: the camera it is filmed by, so they move with it, else the frame. */
	const stageOf = (el) => lightOf(el)?.closest('[data-camera]') ?? document.body
	/** A frame box in the own pixels of `stage`. */
	const local = (stage, box) => {
		const at = screen(stage)
		const zoom = at.width / stage.offsetWidth || 1
		return { x: (box.x - at.x) / zoom, y: (box.y - at.y) / zoom, width: box.width / zoom, height: box.height / zoom, zoom }
	}
	const overlay = (stage, css, className) => {
		const el = document.createElement('div')
		el.className = className
		el.setAttribute('aria-hidden', 'true')
		el.style.cssText = `position:absolute;left:0;top:0;pointer-events:none;${css}`
		stage.append(el)
		return el
	}

	/** A moment worth a look, for `stills --review`. */
	const moment = (t, what) => film().moments.push({ t: Math.round(t * 1000) / 1000, what })
	/**
	 * The sound a move brings by itself, on the frame it happens: `sound` names another from `sfx/`
	 * or turns it off with `false`. A cue the composition places there itself wins. Under a voice
	 * they sit a little higher, as the mix lowers effects there.
	 */
	const sounds = []
	const heard = (t, sound, gain, chosen) => {
		if (chosen === false || film().audio.sounds === false) return
		sounds.push({ t, sound: typeof chosen === 'string' ? chosen : sound, chosen: typeof chosen === 'string', gain: gain + (window.TIMING?.some((scene) => scene.words?.length) ? 3 : 0) })
	}

	// ------------------------------------------------------------------- things measured at a time

	/**
	 * Runs `place` once the whole film is on the timeline, with the film standing at time `t` (or
	 * the time `t()` gives). Cameras come first: everything else is measured through them.
	 */
	const later = (t, place, first = false) => film().places.push({ t, place, first })

	/** Called by film.js after `build`. */
	Film.settle = () => {
		const { places } = film()
		// A placement may add another, such as a hand-over that opens on a target.
		while (places.length) {
			// A time may depend on where the cameras are by then, so those are placed before it is asked for.
			const next = places.splice(0)
			for (const group of [next.filter(({ first }) => first), next.filter(({ first }) => !first)]) {
				const timed = group.map(({ t, place }) => ({ t: Math.max(0, typeof t === 'function' ? t() : t), place })).sort((a, b) => a.t - b.t)
				for (const { t, place } of timed) {
					film().stand(t)
					place()
				}
			}
		}
		film().stand(0)
		const written = [...film().cues]
		for (const { t, sound, gain, chosen } of sounds) if (chosen || !written.some((cue) => Math.abs(cue.t - t) < 0.2)) film().cue(t, sound, gain, { level: true })
	}

	// ------------------------------------------------------------------------------ product shots

	/** Puts each `data-ui` shot into its element, scaled to the element's width. */
	Film.mountShots = async () => {
		const images = []
		for (const host of document.querySelectorAll('[data-ui]')) {
			const shot = window.SHOTS?.[host.dataset.ui]
			if (!shot) continue
			const style = getComputedStyle(host)
			if (style.position === 'static') host.style.position = 'relative'
			if (style.display === 'inline') host.style.display = 'block'
			if (host.offsetHeight < 2) host.style.aspectRatio = `${shot.width} / ${shot.height}`
			if (style.overflow === 'visible') host.style.overflow = 'hidden'
			const root = host.attachShadow({ mode: 'open' })
			root.innerHTML = window.UI_BASE + shot.markup
			const copy = root.querySelector('.pv-root')
			const scale = host.clientWidth / shot.width
			Object.assign(copy.style, { transformOrigin: '0 0', transform: `scale(${scale})` })
			if (shot.use === 'picture') {
				// The copy stays, unseen: it still knows where every part is.
				const picture = Object.assign(new Image(), { src: shot.picture })
				picture.style.cssText = `position:absolute;left:0;top:0;width:${shot.width}px;height:${shot.height}px;transform-origin:0 0;transform:scale(${scale})`
				copy.style.opacity = 0
				root.append(picture)
			}
			host.shot = { ...shot, scale, copy, css: root.querySelectorAll('style')[1]?.textContent ?? '' }
			images.push(...root.querySelectorAll('img'))
		}
		await Promise.all(images.map((image) => image.decode().catch(() => {})))
	}

	/**
	 * Turns one captured state of the product into the next, in place: `from` and `to` are two
	 * shots of the same size on the same spot. Only what differs moves: a new part (a dialog, a
	 * toast, a row) arrives, a part that is gone leaves, a part that moved slides. Everything
	 * the two share stays perfectly still.
	 */
	Film.become = (tl, from, to, at, { dur = 0.45, sound } = {}) => {
		const [a, b] = [Film.ui(from), Film.ui(to)]
		if (!a.shot || !b.shot) throw new Error('Film.become goes from one data-ui shot to another')
		if (a.shot.width !== b.shot.width || a.shot.height !== b.shot.height) console.warn(`Film.become at ${at.toFixed(2)}s: ${a.dataset.ui} is ${a.shot.width}x${a.shot.height} and ${b.dataset.ui} ${b.shot.width}x${b.shot.height}, so everything shifts; take both shots at one window size`)
		moment(at + dur + 0.15, `${b.id} is up`)
		if (sound) heard(at, sound, -2, sound)
		tl.set(b, { autoAlpha: 0 }, 0)
		tl.set(b, { autoAlpha: 1 }, at)
		if (a.shot.use === 'picture' || b.shot.use === 'picture') {
			tl.fromTo(b, { opacity: 0 }, { opacity: 1, duration: Math.min(dur, 0.2), ease: 'none', immediateRender: false }, at)
			tl.set(a, { autoAlpha: 0 }, at + Math.min(dur, 0.2))
			return at + dur
		}
		tl.set(a, { autoAlpha: 0 }, at)
		later(at, () => {
			const parts = difference(a.shot, b.shot)
			const { moved } = parts
			const spot = (shot) => (el) => ({ el, box: inside(shot, el) })
			const [old, fresh] = [parts.gone.map(spot(a.shot)), parts.come.map(spot(b.shot))]
			const same = (one, two) => ['x', 'y', 'width', 'height'].every((side) => Math.abs(one.box[side] - two.box[side]) < 3)
			const gone = old.filter((part) => !fresh.some((other) => same(part, other))).map(({ el }) => el)
			const come = fresh.filter((part) => !old.some((other) => same(part, other))).map(({ el }) => el)
			// The part that leaves is drawn over the new state while it goes.
			for (const el of gone) {
				const ghost = el.cloneNode(true)
				const box = inside(a.shot, el)
				const layer = document.createElement('div')
				layer.className = 'pv-root'
				layer.style.cssText = `width:${a.shot.width}px;height:${a.shot.height}px`
				Object.assign(ghost.style, { left: `${box.x}px`, top: `${box.y}px` })
				const holder = document.createElement('div')
				holder.style.cssText = `position:absolute;left:0;top:0;width:${b.shot.width}px;height:${b.shot.height}px;transform-origin:0 0;transform:scale(${b.shot.scale});pointer-events:none`
				holder.attachShadow({ mode: 'open' }).innerHTML = `${window.UI_BASE}<style>${a.shot.css}</style>`
				holder.shadowRoot.append(layer)
				layer.append(ghost)
				b.shadowRoot.append(holder)
				tl.set(holder, { autoAlpha: 0 }, 0)
				tl.set(holder, { autoAlpha: 1 }, at)
				tl.to(ghost, { autoAlpha: 0, scale: box.width > a.shot.width * 0.9 ? 1 : 0.985, duration: dur * 0.45, ease: 'power2.in' }, at)
				tl.set(holder, { autoAlpha: 0 }, at + dur * 0.45)
			}
			come.forEach((el, index) => {
				const box = inside(b.shot, el)
				const wide = box.width > b.shot.width * 0.9 && box.height > b.shot.height * 0.9
				// A veil over the page only fades. A panel at an edge comes from that edge; the rest rises.
				const edge = box.height > b.shot.height * 0.7 && box.x + box.width > b.shot.width - 4 ? { x: box.width } : box.y > b.shot.height * 0.75 ? { y: 60 } : { y: Math.min(28, box.height * 0.3), scale: box.height > 160 ? 0.96 : 1 }
				const start = at + Math.min(index, 6) * 0.035
				tl.from(el, { autoAlpha: 0, duration: wide ? dur * 0.6 : Math.min(0.12, dur / 3), ease: 'none' }, start)
				if (!wide) tl.from(el, { ...edge, transformOrigin: '50% 60%', duration: dur, ease: 'land' }, start)
			})
			for (const { el, dx, dy } of moved) tl.from(el, { x: dx, y: dy, duration: dur, ease: 'land' }, at)
		})
		return at + dur
	}
	const inside = (shot, el) => {
		const root = shot.copy.getBoundingClientRect()
		const rect = el.getBoundingClientRect()
		const scale = root.width / shot.width
		return { x: (rect.left - root.left) / scale, y: (rect.top - root.top) / scale, width: rect.width / scale, height: rect.height / scale }
	}
	/** What two shots do not share, as the outermost parts that are new, gone or moved. */
	const difference = (a, b) => {
		const sign = (el, shot) => {
			const looks = [...el.classList].filter((name) => /^pv\d+$/.test(name)).map((name) => shot.looks.get(name)).join('')
			return `${el.localName}|${el.getAttribute('data-testid') ?? el.id ?? ''}|${squash(el.value ?? el.textContent).slice(0, 80)}|${looks}|${el.getAttribute('src')?.slice(-40) ?? ''}`
		}
		for (const shot of [a, b]) shot.looks ??= new Map([...shot.css.matchAll(/\.(pv\d+)\{([^}]*)\}/g)].map(([, name, css]) => [name, css]))
		const list = (shot) => [...shot.copy.querySelectorAll('*')].filter((el) => !el.closest('svg') || el.localName === 'svg').map((el) => ({ el, sign: sign(el, shot), box: inside(shot, el) })).filter(({ box }) => box.width > 0 && box.height > 0)
		const [before, after] = [list(a), list(b)]
		const pool = new Map()
		for (const item of before) pool.set(item.sign, [...(pool.get(item.sign) ?? []), item])
		const near = (one, two) => Math.abs(one.x - two.x) + Math.abs(one.y - two.y)
		const kept = new Set()
		const fresh = new Set()
		const moved = []
		for (const item of after) {
			const twins = pool.get(item.sign)?.sort((one, two) => near(one.box, item.box) - near(two.box, item.box))
			const twin = twins?.shift()
			if (!twin) {
				fresh.add(item.el)
				continue
			}
			kept.add(twin.el)
			const [dx, dy] = [twin.box.x - item.box.x, twin.box.y - item.box.y]
			if (Math.abs(dx) + Math.abs(dy) > 1) moved.push({ el: item.el, dx, dy })
		}
		// A box whose inside changed counts as new although most of it is the same: look within.
		const tops = (set, boxes) => {
			const out = []
			const walk = (el) => {
				if (!set.has(el)) return [...el.children].forEach(walk)
				const shared = [...el.children].filter((child) => !set.has(child))
				const same = boxes.some((box) => near(box, inside(set === fresh ? b : a, el)) < 2 && Math.abs(box.width - inside(set === fresh ? b : a, el).width) < 2)
				if (el.children.length && (shared.length || same)) return [...el.children].forEach(walk)
				out.push(el)
			}
			;[...(set === fresh ? b : a).copy.children].forEach(walk)
			return out
		}
		const lost = new Set(before.filter(({ el }) => !kept.has(el)).map(({ el }) => el))
		const come = tops(fresh, before.map(({ box }) => box))
		const gone = tops(lost, after.map(({ box }) => box))
		const riding = new Set(moved.map(({ el }) => el))
		return { come, gone, moved: moved.filter(({ el }) => !come.some((top) => top.contains(el)) && ![...riding].some((other) => other !== el && other.contains(el))) }
	}

	// --------------------------------------------------------------------------------- the camera

	/** The camera's path from one view to another: far moves pull back on the way, as an operator would. */
	const path = (from, to) => {
		const rho = 1.15
		const [dx, dy] = [to.x - from.x, to.y - from.y]
		const far = Math.hypot(dx, dy)
		if (far < 1) {
			const length = Math.log(to.width / from.width) / rho
			return { length: Math.abs(length), at: (p) => ({ x: from.x + dx * p, y: from.y + dy * p, width: from.width * Math.exp(rho * length * p) }) }
		}
		const [r2, r4] = [rho ** 2, rho ** 4]
		const b0 = (to.width ** 2 - from.width ** 2 + r4 * far ** 2) / (2 * from.width * r2 * far)
		const b1 = (to.width ** 2 - from.width ** 2 - r4 * far ** 2) / (2 * to.width * r2 * far)
		const r0 = Math.log(Math.sqrt(b0 ** 2 + 1) - b0)
		const length = (Math.log(Math.sqrt(b1 ** 2 + 1) - b1) - r0) / rho
		return {
			length: Math.abs(length),
			at(p) {
				const s = p * length
				const along = (from.width / (r2 * far)) * (Math.cosh(r0) * Math.tanh(rho * s + r0) - Math.sinh(r0))
				return { x: from.x + along * dx, y: from.y + along * dy, width: (from.width * Math.cosh(r0)) / Math.cosh(rho * s + r0) }
			}
		}
	}

	const cameraFor = (el) => {
		if (el.camera) return el.camera
		el.dataset.camera = ''
		const frame = el.offsetParent ?? document.body
		const size = { width: frame.clientWidth, height: frame.clientHeight }
		// A view is its centre and width in the camera's own pixels.
		const home = { x: size.width / 2 - el.offsetLeft, y: size.height / 2 - el.offsetTop, width: size.width }
		const camera = { el, keys: [], home, size, offset: { x: el.offsetLeft, y: el.offsetTop } }
		camera.view = (t) => {
			let view = home
			for (const key of camera.keys) {
				if (t < key.at) break
				view = key.route.at(key.ease(key.dur ? clamp((t - key.at) / key.dur) : 1))
			}
			return view
		}
		camera.draw = (t) => {
			const view = camera.view(t)
			const zoom = size.width / view.width
			el.style.transformOrigin = '0 0'
			el.style.transform = Math.abs(zoom - 1) < 1e-4 && view === home ? 'none' : `translate(${size.width / 2 - camera.offset.x - view.x * zoom}px, ${size.height / 2 - camera.offset.y - view.y * zoom}px) scale(${zoom})`
		}
		camera.zoom = (t) => size.width / camera.view(t).width
		el.camera = camera
		film().tracks.push({ from: Number.POSITIVE_INFINITY, to: 0, draw: camera.draw, camera })
		return camera
	}

	/**
	 * Moves the camera onto a target and holds it there, still, until the next move. `camera` is a
	 * positioned wrapper that nothing else moves. The target fills `fill` of the frame (or `scale`
	 * sets the zoom), never closer than `max` unless `scale` asks. The move takes as long as the way is far, or `dur`
	 * seconds. The camera stays within its own box, and within a clip's picture, so no edge shows;
	 * it never enlarges a clip past its recorded pixels. `null` pulls back to the whole.
	 * `avoid`, an element that lies over the picture such as a slab (or its box), keeps the target clear of it;
	 * `place: [0.6, 0.4]` puts the target's centre at that share of the frame.
	 * Returns the landing, to hand to `Film.callout`; its `landed` is the time the move ends.
	 */
	Film.focus = (tl, camera, target, at, { fill = 0.62, scale, max = 2.6, dur, ease = 'glide', avoid, place } = {}) => {
		const cam = cameraFor(Film.ui(camera))
		const goal = target && aim(target)
		const key = { at, dur: dur ?? 0.9, ease: gsap.parseEase(ease), route: { at: () => cam.home } }
		const landing = { target, camera: cam.el, at, landed: at + key.dur }
		later(at + key.dur, () => {
			// Time order, whatever order they were written in.
			cam.keys.push(key)
			cam.keys.sort((one, two) => one.at - two.at)
			let view = cam.home
			if (goal) {
				const { size } = cam
				// A box is where things are before the camera moves, whatever it is doing at that time.
				const box = goal.el ? local(cam.el, goal.read()) : { ...goal.read(), x: goal.read().x - cam.offset.x, y: goal.read().y - cam.offset.y }
				// The part of the frame the target may use: all of it, or the larger share beside what lies over it.
				let room = { x: 0, y: 0, ...size }
				if (avoid) {
					const slab = Number.isFinite(avoid.width) ? avoid : local(cam.el.offsetParent ?? document.body, screen(Film.ui(avoid)))
					const gap = 32
					const shares = [
						{ x: 0, y: 0, width: size.width, height: slab.y - gap },
						{ x: 0, y: slab.y + slab.height + gap, width: size.width, height: size.height - slab.y - slab.height - gap },
						{ x: slab.x + slab.width + gap, y: 0, width: size.width - slab.x - slab.width - gap, height: size.height },
						{ x: 0, y: 0, width: slab.x - gap, height: size.height }
					]
					const fits = (share) => Math.min(share.width / box.width, share.height / box.height)
					room = shares.sort((a, b) => fits(b) - fits(a))[0]
				}
				let zoom = scale ?? Math.min(max, (size.width * fill) / box.width, (size.height * fill) / box.height)
				if (avoid) zoom = Math.min(zoom, room.width / box.width, room.height / box.height)
				// Never so far out that the edges of the picture show, unless `scale` asks for it.
				if (!scale) zoom = Math.max(1, zoom)
				let limits = { x: 0, y: 0, width: cam.el.offsetWidth, height: cam.el.offsetHeight }
				if (goal.media) {
					const shown = Film.contentBox(goal.media)
					const picture = local(cam.el, screen(goal.media))
					// Inset by 2 px, so a border just outside the clip never shows at the frame's edge.
					limits = { x: picture.x + Math.max(0, shown.x) + 2, y: picture.y + Math.max(0, shown.y) + 2, width: Math.min(picture.width, shown.width) - 4, height: Math.min(picture.height, shown.height) - 4 }
					const sharp = 1 / shown.ratio
					if (zoom > sharp + 0.01) {
						console.warn(`Film.focus at ${at.toFixed(2)}s: ${goal.media.dataset.src ?? goal.media.getAttribute('src')} turns soft past ${sharp.toFixed(2)}x and was asked for ${zoom.toFixed(2)}x; capped. Record it with 'walk --scale 3' or zoom less.`)
						zoom = sharp
					}
				}
				// Centre the target, then keep the limits covering the view (or inside it, when smaller).
				const centre = (wanted, start, length, across) => (length >= across ? clamp(wanted, start + across / 2, start + length - across / 2) : clamp(wanted, start + length - across / 2, start + across / 2))
				const [wide, tall] = [size.width / zoom, size.height / zoom]
				const spot = place ? { x: place[0] * size.width, y: place[1] * size.height } : { x: room.x + room.width / 2, y: room.y + room.height / 2 }
				const [dx, dy] = [(size.width / 2 - spot.x) / zoom, (size.height / 2 - spot.y) / zoom]
				view = { x: centre(box.x + box.width / 2 + dx, limits.x, limits.width, wide), y: centre(box.y + box.height / 2 + dy, limits.y, limits.height, tall), width: wide }
			}
			key.view = view
			// Every later move starts where the one before it now ends.
			for (const [index, entry] of cam.keys.entries()) {
				const before = { ...cam, keys: cam.keys.slice(0, index) }
				let from = cam.home
				for (const earlier of before.keys) from = earlier.route.at(earlier.ease(earlier.dur ? clamp((entry.at - earlier.at) / earlier.dur) : 1))
				entry.route = path(from, entry.view)
				if (dur === undefined && entry === key) entry.dur = clamp(0.62 + 0.36 * entry.route.length, 0.6, 1.5)
			}
			landing.landed = at + key.dur
			moment(landing.landed + 0.1, 'camera lands')
			film().spans.push([at, landing.landed])
		}, true)
		return landing
	}
	/** The end of a camera move under way at `t`, for something to be placed once the picture stands. */
	const still = (el, t) => {
		const cam = stageOf(el).camera
		const moving = cam?.keys.find((key) => t >= key.at && t < key.at + key.dur)
		return moving ? moving.at + moving.dur : t
	}

	/**
	 * How far the picture travels between one frame and the next, for the frames in which a camera
	 * or a hand-over moves it: `[[frame, pixels], ...]`. A render blurs the fast ones, as a real shutter would.
	 */
	Film.travels = (fps) => {
		const scenes = film().sections
		const spans = [...film().spans, ...scenes.filter(({ dur }) => dur).map(({ from, dur }) => [from, from + dur])]
		const movers = [...new Set([...document.querySelectorAll('[data-camera]'), ...film().movers, ...scenes.map(({ id }) => document.getElementById(id) ?? document.querySelector(`[data-scene="${id}"]`))])].filter(Boolean)
		const read = () => movers.map((el) => (el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? screen(el) : null))
		const out = []
		const done = new Set()
		for (const [from, to] of spans) {
			let before = null
			for (let frame = Math.max(0, Math.floor(from * fps)); frame <= Math.min(film().duration, to) * fps + 1; frame++) {
				film().stand(frame / fps)
				const now = read()
				if (before && !done.has(frame)) {
					// Of each mover, the corners of what is in view: near them a zoom moves most.
					const far = now.map((box, index) => {
						const old = before[index]
						if (!box || !old || !old.width) return 0
						const [x0, x1] = [clamp(old.x, 0, innerWidth), clamp(old.x + old.width, 0, innerWidth)]
						const [y0, y1] = [clamp(old.y, 0, innerHeight), clamp(old.y + old.height, 0, innerHeight)]
						if (x1 - x0 < 2 || y1 - y0 < 2) return 0
						const [sx, sy] = [box.width / old.width, box.height / old.height]
						return Math.max(...[[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => Math.hypot(box.x + (x - old.x) * sx - x, box.y + (y - old.y) * sy - y)))
					})
					out.push([frame, Math.round(Math.max(0, ...far))])
					done.add(frame)
				}
				before = now
			}
		}
		film().stand(0)
		return out
	}

	// --------------------------------------------------------------------------- pointing at things

	/** An element's corner radius in its own pixels, also when it is given as a share of its size. */
	const radiusOf = (el) => {
		const value = getComputedStyle(el).borderTopLeftRadius
		const short = Math.min(el.offsetWidth, el.offsetHeight)
		return Math.min(short / 2, value.endsWith('%') ? (Number.parseFloat(value) / 100) * short : Number.parseFloat(value) || 0)
	}
	const cornerOf = (el, zoom) => (el ? Math.min(radiusOf(el), 60) * zoom : 0)

	/**
	 * Draws a ring around a target, from `at` until `out`. It sits in the camera's picture, so it
	 * stays on the target through every move. `dim` (0 to 1) darkens everything around it.
	 */
	Film.ring = (tl, target, at, { out, pad = 8, radius, color = 'var(--accent)', width = 5, dim = 0, dur = 0.35 } = {}) => {
		const goal = aim(target)
		const host = lightOf(goal.el)
		// The shade stops at the edge of what it dims.
		const shade = dim && host ? overlay(document.body, 'overflow:hidden;', 'film-shade') : null
		const ring = overlay(shade ?? document.body, 'box-sizing:border-box;', 'film-ring')
		tl.set(ring, { autoAlpha: 0 }, 0)
		moment(at + dur + 0.1, 'highlight')
		later(at + dur, () => {
			const stage = stageOf(goal.el)
			stage.append(shade ?? ring)
			const box = local(stage, goal.read())
			const line = width / Math.max(1, box.zoom ** 0.7)
			const gap = pad / Math.max(1, box.zoom ** 0.7)
			let origin = { x: 0, y: 0 }
			if (shade) {
				const area = local(stage, screen(host))
				origin = area
				Object.assign(shade.style, { transform: `translate(${area.x}px,${area.y}px)`, width: `${area.width}px`, height: `${area.height}px`, borderRadius: getComputedStyle(host).borderRadius })
			}
			const own = goal.el && !goal.media ? cornerOf(goal.el, box.width / (goal.el.offsetWidth || box.width)) : 0
			Object.assign(ring.style, {
				transform: `translate(${tidy(box.x - origin.x - gap)}px,${tidy(box.y - origin.y - gap)}px)`,
				width: `${box.width + gap * 2}px`,
				height: `${box.height + gap * 2}px`,
				borderRadius: `${radius ?? Math.max(own + gap, 10)}px`,
				border: `${line}px solid ${color}`,
				boxShadow: dim ? `0 0 0 9999px rgba(10,12,16,${dim})` : 'none'
			})
			const place = ring.style.transform
			tl.fromTo(ring, { autoAlpha: 0, transform: `${place} scale(1.06)` }, { autoAlpha: 1, transform: `${place} scale(1)`, duration: dur, ease: 'land', immediateRender: false }, at)
			if (out !== undefined) tl.to(ring, { autoAlpha: 0, duration: 0.2, ease: 'power2.in' }, out)
		})
		return { target, at, landed: at + dur }
	}
	/** Draws a line through a target: this no longer holds. */
	Film.strike = (tl, target, at, { out, color = 'var(--accent)', width = 8, dur = 0.35 } = {}) => {
		const goal = aim(target)
		const line = overlay(document.body, 'transform-origin:0 50%;border-radius:99px', 'film-strike')
		tl.set(line, { autoAlpha: 0 }, 0)
		moment(at + dur + 0.1, 'struck out')
		later(at, () => {
			const stage = stageOf(goal.el)
			stage.append(line)
			const box = local(stage, goal.read())
			const thick = width / Math.max(1, box.zoom ** 0.7)
			const over = box.height * 0.12
			Object.assign(line.style, { left: `${box.x - over}px`, top: `${box.y + (box.height - thick) * 0.54}px`, width: `${box.width + over * 2}px`, height: `${thick}px`, background: color })
			tl.set(line, { autoAlpha: 1 }, at)
			tl.fromTo(line, { scaleX: 0 }, { scaleX: 1, duration: dur, ease: 'swap', immediateRender: false }, at)
			if (out !== undefined) tl.to(line, { autoAlpha: 0, duration: 0.2, ease: 'power2.in' }, out)
		})
	}
	/** A ring that dims the rest of the interface. */
	Film.spotlight = (tl, target, at, options = {}) => Film.ring(tl, target, at, { dim: 0.42, ...options })

	/**
	 * Sets a frame-size label beside a target, on the side with the most room, never over it.
	 * Keep the label's element outside the camera. Pass what `Film.focus` returned, or any target:
	 * it is placed once the camera stands.
	 */
	Film.callout = (tl, el, target, at, { side = 'auto', gap = 28, margin = 64, out, dur = 0.4 } = {}) => {
		const node = Film.ui(el)
		const goal = aim(target)
		tl.set(node, { position: 'absolute', left: 0, top: 0, right: 'auto', bottom: 'auto', autoAlpha: 0, zIndex: 30 }, 0)
		later(() => still(goal.el, Math.max(at, target?.landed ?? 0)), () => {
			const box = goal.read()
			const [w, h] = [node.offsetWidth, node.offsetHeight]
			const room = { bottom: innerHeight - margin - (box.y + box.height + gap) - h, top: box.y - gap - margin - h, right: innerWidth - margin - (box.x + box.width + gap) - w, left: box.x - gap - margin - w }
			const spot = (name) => ({
				x: clamp(name === 'right' ? box.x + box.width + gap : name === 'left' ? box.x - gap - w : box.x + (box.width - w) / 2, margin, innerWidth - margin - w),
				y: clamp(name === 'bottom' ? box.y + box.height + gap : name === 'top' ? box.y - gap - h : box.y + (box.height - h) / 2, margin, innerHeight - margin - h)
			})
			const words = [...document.querySelectorAll('[data-ui]')].filter((host) => host.shot && host.checkVisibility({ opacityProperty: true, visibilityProperty: true })).flatMap((host) => [...host.shot.copy.querySelectorAll('span,input,[data-tag=button]')]).map(screen)
			const covers = (name) => {
				const at = spot(name)
				const area = (one) => Math.max(0, Math.min(at.x + w, one.x + one.width) - Math.max(at.x, one.x)) * Math.max(0, Math.min(at.y + h, one.y + one.height) - Math.max(at.y, one.y))
				return area(box) * 20 + words.reduce((sum, one) => sum + area(one), 0) + (room[name] < 0 ? 1e6 : 0)
			}
			const pick = side !== 'auto' ? side : ['right', 'left', 'bottom', 'top'].map((name) => ({ name, cost: covers(name) })).sort((a, b) => a.cost - b.cost)[0].name
			const { x, y } = spot(pick)
			// It comes out from the thing it speaks about.
			const [dx, dy] = { right: [-24, 0], left: [24, 0], bottom: [0, -18], top: [0, 18] }[pick]
			tl.fromTo(node, { x: x + dx, y: y + dy, autoAlpha: 0 }, { x, y, autoAlpha: 1, duration: dur, ease: 'land', immediateRender: false }, at)
			if (out !== undefined) tl.to(node, { autoAlpha: 0, duration: 0.2, ease: 'power2.in' }, out)
		})
		moment(at + dur + 0.1, 'callout')
	}

	/** A control giving way under the pointer. */
	Film.press = (tl, target, at) => {
		const el = Film.ui(target)
		const box = el.getBoundingClientRect()
		// A row or a field is too big to squeeze: it only answers with its light.
		const small = box.width * box.height < innerWidth * innerHeight * 0.03
		if (small) tl.to(el, { scale: 0.94, transformOrigin: '50% 50%', duration: 0.09, ease: 'power2.out', yoyo: true, repeat: 1, repeatDelay: 0.03 }, at)
		else tl.to(el, { filter: 'brightness(0.96)', duration: 0.09, yoyo: true, repeat: 1, repeatDelay: 0.05 }, at)
	}

	const POINTER =
		'<svg width="64" height="64" viewBox="0 0 24 24" style="position:absolute;left:-10px;top:-5px;overflow:visible;filter:drop-shadow(0 4px 7px rgba(0,0,0,.28))"><path d="M4 2l16 9.5-7 1.6-3.4 6.9z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>'

	/**
	 * A pointer that travels between targets and clicks them. Points: `{ at, to, click }` with `to`
	 * a target, or `x` and `y` in the page's pixels before the camera moves, and `dur` for the glide
	 * that ends at `at`. `drag: target` takes that element along on the way: a card to its column.
	 * `cursor` may be left out (`Film.cursor(tl, points)`) for a standard arrow. A click presses
	 * the target and sounds (`sound: false` for silence). The pointer fades when it has nothing to
	 * do for a while, and after its last point; `stay: true` keeps it.
	 */
	Film.cursor = (tl, cursor, points, { stay = false, from, sound } = {}) => {
		if (Array.isArray(cursor)) [cursor, points, { stay = false, from, sound } = {}] = [null, cursor, points ?? {}]
		const goals = points.map((point) => (point.to === undefined ? null : aim(point.to)))
		const first = goals.find(Boolean)
		let parent = cursor ? (Film.ui(cursor).offsetParent ?? document.body) : document.body
		const node = cursor ? Film.ui(cursor) : overlay(parent, 'width:0;height:0;z-index:40', 'film-cursor')
		if (!cursor) node.innerHTML = `${POINTER}<span class="ripple" style="position:absolute;left:-36px;top:-36px;width:72px;height:72px;border-radius:50%;border:4px solid var(--accent,#111);opacity:0"></span>`
		// Before anything is measured: the camera that films the target, which may be named after this.
		if (!cursor && first) later(0, () => (parent = stageOf(first.el)).append(node))
		const spots = points.map((point) => ({ ...point }))
		const ripple = node.querySelector('.ripple')
		// Bound for a plain list: the first point is where it starts, already there.
		const opens = points[0].at === undefined
		for (const [index, goal] of goals.entries()) {
			if (goal) {
				later(points[index].at ?? 0, () => {
					const box = local(parent, goal.read())
					// Low and to the right of what the target says, so the arrow does not cover it.
					Object.assign(spots[index], { x: box.x + (box.width > 420 ? Math.min(box.width * 0.36, 300) : box.width * 0.66), y: box.y + box.height * 0.64 })
				})
			}
			if (points[index].click) {
				heard(points[index].at, 'click', 0, points[index].sound ?? sound)
				moment(points[index].at, 'click')
			}
			if (points[index].drag) heard(points[index].at, 'pop', -4, points[index].sound ?? sound)
			if (points[index].click && goal?.el && !goal.media) Film.press(tl, goal.el, points[index].at)
			if (points[index].click && ripple) tl.fromTo(ripple, { scale: 0.2, autoAlpha: 0.6 }, { scale: 1.7, autoAlpha: 0, duration: 0.45, ease: 'power2.out', immediateRender: false }, points[index].at)
		}
		const last = points.at(-1).at ?? 0
		later(last, () => {
			if (!opens) {
				const enter = from ?? { x: spots[0].x + 260, y: spots[0].y + 210 }
				spots.unshift({ at: undefined, x: enter.x, y: enter.y })
			}
			const glides = spots.slice(1).map((spot, index) => {
				const before = spots[index]
				const far = Math.hypot(spot.x - before.x, spot.y - before.y)
				const room = spot.at - (before.at ?? 0)
				const load = spot.drag && Film.ui(spot.drag)
				// How many of the pointer's pixels one of the dragged element's own is.
				const grain = load && local(parent, screen(load)).width / (load.offsetWidth || 1)
				return { from: before, to: spot, end: spot.at, dur: Math.min(spot.dur ?? clamp(0.34 + far / 1500, load ? 0.7 : 0.4, 1.1), Math.max(0.15, room)), far, load, grain }
			})
			const start = glides[0].end - glides[0].dur
			const leave = stay ? Number.POSITIVE_INFINITY : last + 0.75
			// With a while to go before the next target it steps out of the picture, and comes back to move on.
			const idle = stay ? [] : glides.slice(1).flatMap((glide, index) => {
				const [from, to] = [glides[index].end + 0.6, glide.end - glide.dur - 0.15]
				return to - from > 0.8 ? [[from, to]] : []
			})
			const smooth = gsap.parseEase('power2.inOut')
			const held = (t) => glides.find((glide) => glide.load && t >= glide.end - glide.dur && t < glide.end)
			film().draw(Math.max(0, start - 0.2), stay ? last + 0.4 : leave + 0.3, (t) => {
				let { x, y } = spots[0]
				for (const glide of glides) {
					if (t < glide.end - glide.dur) break
					const p = smooth(clamp((t - glide.end + glide.dur) / glide.dur))
					x = mix(glide.from.x, glide.to.x, p)
					y = mix(glide.from.y, glide.to.y, p)
					// A hand swings a little on the way.
					const swing = Math.sin(p * Math.PI) * Math.min(46, glide.far * 0.07)
					const angle = Math.atan2(glide.to.y - glide.from.y, glide.to.x - glide.from.x) + Math.PI / 2
					x += Math.cos(angle) * swing
					y += Math.sin(angle) * swing
					if (!glide.load) continue
					// Lifted a little while it is carried, and let go where the pointer lets go.
					const lift = clamp(Math.min(p / 0.12, (1 - p) / 0.12))
					glide.load.style.translate = `${(x - glide.from.x) / glide.grain}px ${(y - glide.from.y) / glide.grain}px`
					glide.load.style.rotate = `${1.6 * lift}deg`
					glide.load.style.zIndex = 60
				}
				for (const glide of glides) {
					if (!glide.load || t >= glide.end - glide.dur) continue
					Object.assign(glide.load.style, { translate: 'none', rotate: 'none', zIndex: '' })
				}
				const click = held(t) || points.find((point) => point.click && t >= point.at - 0.06 && t < point.at + 0.16)
				const zoom = parent.camera?.zoom(t) ?? 1
				node.style.transform = `translate(${x}px,${y}px) scale(${(click ? 0.86 : 1) / Math.max(1, zoom ** 0.55)})`
				const away = idle.find(([from, to]) => t > from && t < to)
				const shown = away ? clamp(Math.max((away[0] + 0.25 - t) / 0.25, (t - away[1] + 0.2) / 0.2)) : 1
				node.style.opacity = Math.min(shown, opens && t < start ? 1 : clamp(Math.min((t - start + 0.2) / 0.2, (leave + 0.3 - t) / 0.3)))
			})
		})
		return node
	}

	/** Types `text` into a target from `at`, at a person's uneven pace (`cps` characters a second). Returns when it is done. */
	Film.type = (tl, target, text, at, { cps = 16 } = {}) => {
		const el = Film.ui(target)
		const field = 'value' in el && /^(input|textarea)$/.test(el.localName)
		const slot = field ? el : ([...el.querySelectorAll('span')].at(-1) ?? el)
		const put = (value) => (field ? (el.value = value) : (slot.textContent = value))
		const before = field ? el.value : slot.textContent
		let clock = at
		const times = [...text].map((letter, index) => {
			clock += (1 / cps) * (letter === ' ' ? 1.5 : 0.75 + ((index * 7919) % 11) / 20)
			return clock
		})
		const end = times.at(-1) ?? at
		const caret = overlay(document.body, 'width:3px;background:currentColor;border-radius:2px', 'film-caret')
		const ruler = document.createElement('canvas').getContext('2d')
		later(at, () => {
			stageOf(el).append(caret)
			const style = getComputedStyle(slot)
			const box = local(caret.parentElement, screen(field ? el : slot))
			const ratio = box.width / ((field ? el : slot).offsetWidth || box.width)
			ruler.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
			if (style.letterSpacing !== 'normal') ruler.letterSpacing = style.letterSpacing
			const size = Number.parseFloat(style.fontSize) * ratio
			const left = box.x + (field ? (Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.borderLeftWidth)) * ratio : 0)
			Object.assign(caret.style, { height: `${size * 1.15}px`, width: `${Math.max(1.5, size * 0.07)}px`, color: style.color })
			const top = box.y + (box.height - size * 1.15) / 2
			film().draw(at - 0.1, end + 1.2, (t) => {
				const typed = t < at ? null : text.slice(0, times.filter((time) => time <= t).length)
				put(typed ?? before)
				caret.style.transform = `translate(${left + ruler.measureText(typed ?? '').width * ratio + 1}px,${top}px)`
				// Steady while typing, then two blinks.
				const idle = t - end
				caret.style.opacity = t >= at - 0.1 && t < end + 1.2 && (idle < 0.35 || Math.floor((idle - 0.35) / 0.4) % 2 === 1) ? 1 : 0
			})
		})
		return end
	}

	/**
	 * One line at a time in one place, for the few words a picture needs: each of `lines`,
	 * `[{ at, text }]`, rolls in as the one before rolls out, and `el` takes the width of its words.
	 * `out` clears the last.
	 */
	Film.lines = (tl, el, lines, { out, dur = 0.36 } = {}) => {
		const node = Film.ui(el)
		const slot = document.createElement('div')
		slot.style.cssText = 'position:relative;overflow:hidden'
		node.replaceChildren(slot)
		const rows = lines.map(({ text }) => {
			const row = document.createElement('div')
			row.style.cssText = 'position:absolute;left:0;top:0;white-space:nowrap;padding-bottom:.16em;margin-bottom:-.16em'
			row.innerHTML = text
			slot.append(row)
			return row
		})
		const sizes = rows.map((row) => ({ width: row.offsetWidth + 2, height: row.offsetHeight }))
		slot.style.height = `${Math.max(...sizes.map(({ height }) => height))}px`
		tl.set(slot, { width: sizes[0].width }, 0)
		if (lines[0].at > 0) {
			tl.set(node, { autoAlpha: 0 }, 0)
			tl.fromTo(node, { autoAlpha: 0, y: 26 }, { autoAlpha: 1, y: 0, duration: dur, ease: 'land', immediateRender: false }, lines[0].at)
		}
		for (const [index, { at }] of lines.entries()) {
			moment(at + dur + 0.1, 'line')
			if (index === 0) continue
			tl.set(rows[index], { yPercent: 110 }, 0)
			tl.to(rows[index - 1], { yPercent: -110, duration: dur, ease: 'swap' }, at)
			tl.to(rows[index], { yPercent: 0, duration: dur, ease: 'swap' }, at)
			tl.to(slot, { width: sizes[index].width, duration: dur, ease: 'swap' }, at)
		}
		if (out !== undefined) tl.to(node, { autoAlpha: 0, y: 26, duration: 0.24, ease: 'leave' }, out)
	}

	// ------------------------------------------------------------------------ from scene to scene

	/** `el` starts as the box `from` and grows into its own place: the thing that was pressed becomes the next thing. */
	const grow = (tl, el, from, at, dur, { radius = 0, fade = 0.35 } = {}) => {
		film().movers.push(el)
		const own = screen(el)
		const size = Math.max(from.width / own.width, from.height / own.height)
		const cut = [Math.max(0, own.width - from.width / size) / 2, Math.max(0, own.height - from.height / size) / 2].map(tidy)
		// It ends a little outside the element, so its shadow or outer stroke is not cut off meanwhile.
		const air = 60
		tl.set(el, { transformOrigin: '0 0' }, at)
		tl.fromTo(
			el,
			{ x: tidy(from.x - own.x - cut[0] * size), y: tidy(from.y - own.y - cut[1] * size), scale: size, clipPath: `inset(${cut[1]}px ${cut[0]}px ${cut[1]}px ${cut[0]}px round ${tidy(radius / size)}px)` },
			{ x: 0, y: 0, scale: 1, clipPath: `inset(${-air}px ${-air}px ${-air}px ${-air}px round ${tidy(radiusOf(el) + air)}px)`, duration: dur, ease: 'glide', immediateRender: false },
			at
		)
		if (fade) tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: dur * fade, ease: 'none', immediateRender: false }, at)
		tl.set(el, { clearProps: 'clipPath' }, at + dur)
	}

	/**
	 * One thing becomes another: `from` gives way as `to` grows out of exactly where it was. Both
	 * are elements as they are laid out; `to` needs its own background. Nothing else may move `to` meanwhile.
	 */
	Film.morph = (tl, from, to, at, { dur = 0.8, sound } = {}) => {
		const [a, b] = [aim(from), Film.ui(to)]
		heard(at + dur * 0.35, 'swipe', -4, sound)
		moment(at + dur + 0.2, 'morph lands')
		if (a.el) tl.to(a.el, { autoAlpha: 0, duration: dur * 0.3, ease: 'power1.in' }, at)
		tl.set(b, { autoAlpha: 0 }, 0)
		tl.set(b, { autoAlpha: 1 }, at)
		later(at, () => grow(tl, b, a.read(), at, dur, { radius: a.el ? cornerOf(a.el, a.read().width / (a.el.offsetWidth || 1)) : 0 }))
		return at + dur
	}

	const SIDES = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }

	/**
	 * Hands over from one scene to the next at `at`, both on screen while it happens, so no frame
	 * between them is ever empty. `how`:
	 *
	 * - `push`: both travel as one surface toward `dir` (left, right, up, down).
	 * - `cover`: the next slides over from the far side while this one sinks back. It needs a background.
	 * - `dive`: the camera flies into `into`, a target in this scene, and comes out in the next.
	 * - `morph`: `from`, a target here, becomes `to`, an element of the next scene (not a part of a shot, whose
	 *   other parts would stand around it: `dive` into the whole shot instead).
	 * - `iris`: the next opens as a circle from `into`. `wipe`: it is uncovered toward `dir`. Both need a background.
	 * - `cut`: at once, for a beat or a match in shape.
	 *
	 * Each brings a soft whoosh or swipe (`sound: false` for none). Returns the time the next scene
	 * stands still.
	 */
	Film.next = (tl, out, into_, at, { how = 'push', dir = 'left', into, from, to, dur, sound } = {}) => {
		const [a, b] = [Film.ui(out), Film.ui(into_)]
		const time = dur ?? { push: 0.85, cover: 0.8, dive: 1, morph: 0.85, iris: 0.7, wipe: 0.7, cut: 0 }[how]
		if (time === undefined) throw new Error(`Film.next: no hand-over called "${how}"`)
		const [dx, dy] = SIDES[dir] ?? SIDES.left
		const end = at + time
		const section = film().sections.findLast((entry) => entry.id === (a.id || a.dataset.scene))
		if (section) section.to = at
		tl.set(b, { autoAlpha: 0 }, 0)
		tl.set(b, { autoAlpha: 1 }, at)
		tl.set(a, { autoAlpha: 0 }, end)
		film().sections.push({ id: b.id || b.dataset.scene || `scene-${film().sections.length + 1}`, from: at, to: null, how, dur: time })
		if (how === 'cut') return at
		heard(at + time * 0.4, how === 'dive' || how === 'iris' ? 'whoosh' : 'swipe', -3, sound)
		const [width, height] = [innerWidth, innerHeight]
		// The next scene is on top, except under a push, where nothing overlaps.
		if (how !== 'push') tl.set(b, { zIndex: 2 }, at).set(b, { zIndex: 'auto' }, end)
		const both = { duration: time, ease: 'glide', immediateRender: false }
		if (how === 'push') {
			tl.fromTo(a, { x: 0, y: 0 }, { x: dx * width, y: dy * height, ...both }, at)
			tl.fromTo(b, { x: -dx * width, y: -dy * height }, { x: 0, y: 0, ...both }, at)
		} else if (how === 'cover') {
			// The one beneath goes a little way with it, into the shade.
			const shade = overlay(a, 'width:100%;height:100%;background:#000;z-index:90', 'film-shade')
			tl.fromTo(shade, { opacity: 0 }, { opacity: 0.34, ...both, immediateRender: true }, at)
			tl.fromTo(a, { x: 0, y: 0 }, { x: dx * width * 0.16, y: dy * height * 0.16, ...both }, at)
			tl.fromTo(b, { x: -dx * width, y: -dy * height }, { x: 0, y: 0, ...both }, at)
		} else if (how === 'wipe') {
			const start = { left: 'inset(0% 0% 0% 100%)', right: 'inset(0% 100% 0% 0%)', up: 'inset(100% 0% 0% 0%)', down: 'inset(0% 0% 100% 0%)' }[dir]
			tl.fromTo(a, { x: 0, y: 0 }, { x: dx * width * 0.08, y: dy * height * 0.08, ...both }, at)
			tl.fromTo(b, { clipPath: start }, { clipPath: 'inset(0% 0% 0% 0%)', ...both }, at)
			tl.set(b, { clearProps: 'clipPath' }, end)
		} else {
			const goal = aim(from ?? into ?? { x: width / 2 - 1, y: height / 2 - 1, width: 2, height: 2 })
			if (how === 'morph') {
				const target = Film.ui(to ?? b)
				// The thing itself crosses over. Everything around it in this scene clears first, and
				// everything around it in the next arrives once it is there: two headlines never share a frame.
				const around = (scene, el) => {
					const out = []
					for (let node = lightOf(el); node && node !== scene; node = node.parentElement) out.push(...[...node.parentElement.children].filter((other) => other !== node && !/^(SCRIPT|STYLE)$/.test(other.tagName)))
					return out
				}
				const veil = (els, from, until, start, span) => {
					if (els.length) tl.fromTo(els, { filter: `opacity(${from})` }, { filter: `opacity(${until})`, duration: span, ease: 'none', immediateRender: false }, start).set(els, { clearProps: 'filter' }, end)
				}
				if (goal.el) {
					veil(around(a, goal.el), 1, 0, at, time * 0.28)
					tl.set(goal.el, { autoAlpha: 0 }, at + 0.001)
				}
				if (target !== b) {
					const [first, late] = [around(b, target), at + time * 0.55]
					if (first.length) tl.set(first, { filter: 'opacity(0)' }, at)
					veil(first, 0, 1, late, time * 0.4)
					const ground = getComputedStyle(b)
					if (ground.backgroundImage === 'none' && !/, 0\)$/.test(ground.backgroundColor)) {
						const [clear, full] = [ground.backgroundColor.replace(/^rgba?\(([^,]+,[^,]+,[^,)]+).*$/, 'rgba($1, 0)'), ground.backgroundColor]
						tl.set(b, { backgroundColor: clear }, at)
						tl.fromTo(b, { backgroundColor: clear }, { backgroundColor: full, duration: time * 0.35, ease: 'none', immediateRender: false }, at + time * 0.12)
						tl.set(b, { clearProps: 'backgroundColor' }, end)
					}
				}
				later(at, () => grow(tl, target, goal.read(), at, time, { radius: goal.el ? cornerOf(goal.el, goal.read().width / (goal.el.offsetWidth || 1)) : 0, fade: target === b ? 0.2 : 0 }))
			} else {
				later(at, () => {
					const box = goal.read()
					const [cx, cy] = [tidy(box.x + box.width / 2), tidy(box.y + box.height / 2)]
					if (how === 'iris') {
						const reach = Math.hypot(Math.max(cx, width - cx), Math.max(cy, height - cy))
						tl.fromTo(b, { clipPath: `circle(0px at ${cx}px ${cy}px)` }, { clipPath: `circle(${Math.ceil(reach)}px at ${cx}px ${cy}px)`, ...both }, at)
						tl.set(b, { clearProps: 'clipPath' }, end)
						return
					}
					const zoom = Math.min(width / box.width, height / box.height)
					tl.set(a, { transformOrigin: `${cx}px ${cy}px` }, at)
					tl.fromTo(a, { x: 0, y: 0, scale: 1 }, { x: width / 2 - cx, y: height / 2 - cy, scale: zoom, ...both }, at)
					grow(tl, b, box, at, time, { radius: goal.el ? cornerOf(goal.el, box.width / (goal.el.offsetWidth || 1)) : 0, fade: 0.16 })
				})
			}
		}
		return end
	}

	// ---------------------------------------------------------------------------------- the voice

	const bare = (word) => word.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '')

	/**
	 * The film time the voice says `phrase`, so a thing appears on the word that names it.
	 * `Film.said('the guest is told')`; `scene` looks in one scene, `nth` takes a later time it is
	 * said, `end: true` gives the end of the phrase. `lead` seconds early (0.12 unless set), as a
	 * picture that lands with the word looks late.
	 */
	Film.said = (phrase, { scene, nth = 1, end = false, lead = end ? 0 : 0.12 } = {}) => {
		const wanted = phrase.split(/\s+/).map(bare).filter(Boolean)
		const words = []
		let offset = 0
		for (const part of window.TIMING ?? []) {
			if (!scene || part.id === scene) for (const word of part.words ?? []) if (bare(word.text)) words.push({ text: word.text, bare: bare(word.text), start: offset + word.start, end: offset + word.end })
			offset += part.dur
		}
		let left = nth
		for (let at = 0; at + wanted.length <= words.length; at++) {
			if (wanted.every((word, index) => words[at + index].bare === word) && --left === 0) return Math.max(0, end ? words[at + wanted.length - 1].end : words[at].start - lead)
		}
		const script = words.map((word) => word.text).join(' ')
		throw new Error(script ? `the voice never says "${phrase}"${scene ? ` in scene "${scene}"` : ''}${nth > 1 ? ` ${nth} times` : ''}; it says: ${script.slice(0, 600)}` : `Film.said("${phrase}"): there is no narration with word times; run narrate first`)
	}

	/**
	 * Brings a line in word by word, each as the voice says it; words the voice skips fill in
	 * between. Without a voice, or with `at`, the words come `every` seconds from there: a beat or
	 * half of one under music. `rest` is how visible a word is before its turn: 0.35 shows the whole line from
	 * the start and lets the voice light it. Returns when the last word lands.
	 */
	Film.speak = (tl, el, { scene, at, every = 0.09, rest = 0, lead = 0.1 } = {}) => {
		const node = Film.ui(el)
		const { words } = window.SplitText.create(node, { type: 'words' })
		const times = Array.from({ length: words.length })
		if (at === undefined) {
			const spoken = []
			let offset = 0
			for (const part of window.TIMING ?? []) {
				if (!scene || part.id === scene) for (const word of part.words ?? []) if (bare(word.text)) spoken.push({ bare: bare(word.text), start: offset + word.start })
				offset += part.dur
			}
			// The line starts at its first two words in a row, not at the first stray "the".
			const line = words.map((word) => bare(word.textContent))
			let from = Math.max(0, spoken.findIndex((word, index) => word.bare === line[0] && (line.length < 2 || spoken[index + 1]?.bare === line[1])))
			for (const [index, word] of line.entries()) {
				const found = spoken.findIndex((entry, place) => place >= from && place < from + 8 && entry.bare === word)
				if (word && found >= 0) {
					times[index] = spoken[found].start - lead
					from = found + 1
				}
			}
			if (times.every((time) => time === undefined)) throw new Error(`Film.speak(${typeof el === 'string' ? el : node.id}): the voice says none of "${node.textContent.trim().slice(0, 60)}"${scene ? ` in scene "${scene}"` : ''}; give it \`at\``)
			const first = times.findIndex((time) => time !== undefined)
			for (let index = first - 1; index >= 0; index--) times[index] = times[index + 1] - every
			for (let index = first + 1; index < times.length; index++) {
				if (times[index] !== undefined) continue
				const next = times.findIndex((time, place) => place > index && time !== undefined)
				times[index] = next > 0 ? times[index - 1] + (times[next] - times[index - 1]) / (next - index + 1) : times[index - 1] + every
			}
		} else words.forEach((_, index) => (times[index] = at + index * every))
		for (const [index, word] of words.entries()) {
			const start = Math.max(0, times[index])
			// Said at the very start, it is there in the first frame, which is often the thumbnail.
			if (start < 0.05) continue
			if (rest) tl.fromTo(word, { opacity: rest }, { opacity: 1, duration: 0.18, ease: 'none', immediateRender: true }, start)
			else tl.fromTo(word, { autoAlpha: 0, y: '0.16em' }, { autoAlpha: 1, y: 0, duration: 0.26, ease: 'land', immediateRender: true }, start)
		}
		const last = Math.max(0, times.at(-1)) + 0.26
		moment(last + 0.15, 'line said')
		return last
	}
})()
