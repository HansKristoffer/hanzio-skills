// Deterministic film runtime for product-video compositions. The renderer injects GSAP,
// SplitText, CustomEase and this file, then calls `film.seek(t)` for every frame, so every
// visual state must be a pure function of time: put all motion on `film.tl`, never use
// setTimeout, requestAnimationFrame, Date.now() or unseeded randomness.
;(() => {
	const { gsap, SplitText, CustomEase } = window
	gsap.registerPlugin(SplitText, CustomEase)

	// Role-based easing: arrive fast and settle long so the landing reads; leave accelerating;
	// swap moves cameras/worlds smoothly; snappy gives UI actions crisp weight without cartoon bounce.
	CustomEase.create('land', 'M0,0 C0.12,0.9 0.25,1 1,1')
	CustomEase.create('leave', 'M0,0 C0.6,0 0.9,0.35 1,1')
	CustomEase.create('swap', 'M0,0 C0.7,0 0.2,1 1,1')
	CustomEase.create('snappy', 'M0,0 C0.2,0.8 0.2,1 1,1')

	// Seeks a clip and waits until that frame is on screen. The target sits 1 ms inside the
	// frame: a time exactly on a frame boundary rounds either way, which shows one frame twice
	// and skips the next, so a smooth scroll in the clip would strobe in the film.
	const seekVideo = (video, time) =>
		new Promise((resolve) => {
			// A hidden clip is not seeked unless a visible stage3d canvas textures from it.
			if (video.dataset.stage3dSource !== '1' && video.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return resolve()
			const target = Math.min(Math.max(time, 0) + 0.001, Math.max((video.duration || 0) - 0.001, 0))
			if (Math.abs(video.currentTime - target) < 0.0005) return resolve()
			const presented = () => {
				if (!video.requestVideoFrameCallback) return resolve()
				video.requestVideoFrameCallback(() => resolve())
				setTimeout(resolve, 60) // a frame already on screen (a 30 fps clip in a 60 fps film) fires none
			}
			video.addEventListener('seeked', presented, { once: true })
			video.currentTime = target
		})

	const resolveEl = (target) => (typeof target === 'string' ? document.querySelector(target) : target)

	// Where a clip or Lottie is on its own clock at film time `t`, from its data attributes:
	// `data-start` (film time it starts), `data-from` (its own time then), `data-rate`, and
	// `data-until` (its own time it holds from).
	const localTime = (el, t) => {
		const { start = 0, from = 0, rate = 1, until = Infinity } = el.dataset
		return { time: (t - Number(start)) * Number(rate) + Number(from), until: Number(until) }
	}

	/**
	 * Builds the Lottie for `<div data-lottie="assets/logo.json">` from the JSON `video.ts`
	 * injects, as SVG (a canvas would turn off static-frame reuse), stopped on its first frame.
	 * The lottie-web animation is `el.lottie`; a failure is left in `data-lottie-error` for lint.
	 */
	const loadLottie = (el) =>
		new Promise((resolve) => {
			const data = window.LOTTIES?.[el.dataset.lottie]
			if (!window.lottie || !data) {
				el.dataset.lottieError = data ? 'the Lottie player did not load' : 'the file is missing or is not Lottie JSON'
				return resolve()
			}
			const anim = window.lottie.loadAnimation({
				container: el,
				renderer: 'svg',
				loop: false,
				autoplay: false,
				animationData: structuredClone(data),
				rendererSettings: { preserveAspectRatio: el.dataset.fit === 'cover' ? 'xMidYMid slice' : 'xMidYMid meet' }
			})
			el.lottie = anim
			const timer = setTimeout(() => {
				el.dataset.lottieError = 'did not finish loading in 10 s'
				resolve()
			}, 10_000)
			const done = () => {
				clearTimeout(timer)
				anim.goToAndStop(0, true)
				resolve()
			}
			// The SVG renderer calls itself loaded before embedded images decode; wait for those too.
			const images = () => (anim.imagePreloader?.loadedImages?.() === false ? anim.addEventListener('loaded_images', done) : done())
			if (anim.isLoaded) images()
			else anim.addEventListener('DOMLoaded', images)
		})

	const Film = {
		/**
		 * Starts the film. `duration` in seconds; a narrated film can leave it out and use
		 * `Film.scenes()`. `music` is a path relative to the HTML file, `musicGain` in dB;
		 * `effectsGain` moves every sound effect at once against the music.
		 * Optional `bpm` and `beatOffset` set a drift-free beat grid when no `.beats.json` exists.
		 * Build the timeline inside `build(film)`; it runs after fonts and images load.
		 */
		create({ duration, music, musicGain = -6, narrationGain = 0, effectsGain = 0, bpm, beatOffset = 0, build }) {
			const tl = gsap.timeline({ paused: true })
			const film = {
				tl,
				cues: [],
				sections: [],
				audio: { music, musicGain, narrationGain, effectsGain, dips: [] },
				beats: window.BEATS ?? (bpm ? { bpm, interval: 60 / bpm, phase: beatOffset, usable: true, beats: [], bars: [] } : null),
				duration: duration ?? Film.scenes().total,
				ready: false,
				/**
				 * A sound effect on the visual event at `t`: a file name in `sfx/` without extension.
				 * The mix puts the sound's loudest moment on `t`, so a click lands on the press and a
				 * whoosh peaks on the cut; `at: 'start'` starts the sound there instead. `gain` in dB
				 * (0 sits in the mix), `pitch` in semitones (step it up over a run of the same sound),
				 * `pan` from -1 (left) to 1 (right), for an event at the side of the frame.
				 */
				cue(t, sound, gain = 0, { pitch = 0, pan = 0, at = 'peak' } = {}) {
					film.cues.push({ t, sound, gain, pitch, pan, at })
				},
				/**
				 * Pulls the music down by `gain` dB between `from` and `to`: a dead stop before a
				 * big hit, or a breath under a key line. A flat wall of music reads as stock.
				 */
				dip(from, to, gain = -24) {
					film.audio.dips.push({ from, to, gain })
				},
				/** Returns the exact time of beat `n` (0-based), from measured beats or `bpm`, with zero drift. */
				beat(n) {
					if (film.beats?.beats?.[n] !== undefined) return film.beats.beats[n]
					const iv = film.beats?.interval ?? 0.5
					const ph = film.beats?.phase ?? 0
					return Math.round((ph + n * iv) * 1000) / 1000
				},
				/** Returns the exact time of 4-beat bar `n` (0-based), for layout and scene changes. */
				bar(n) {
					if (film.beats?.bars?.[n] !== undefined) return film.beats.bars[n]
					return film.beat(n * 4)
				},
				/** `clips: false` leaves videos and WebGL 3D stages untouched, for layout-only lint passes. */
				async seek(t, { clips = true, render3d = clips } = {}) {
					// A hair past the requested time, so a set placed exactly there (or at 0) applies.
					tl.time(Math.min(t, film.duration) + 1e-6, false)
					// Stray CSS animations follow the same clock; prefer GSAP for anything that matters.
					for (const animation of document.getAnimations()) {
						animation.pause()
						animation.currentTime = t * 1000
					}
					// <video data-start="3.2" data-from="1.5" data-rate="2" data-until="9">: starts at
					// 3.2 s on the film clock, playing the clip from 1.5 s in at double speed, and
					// holds its 9 s frame from then on (a beat that ends on its payoff).
					const videos = clips ? [...document.querySelectorAll('video[data-start]')] : []
					// A Lottie draws synchronously, so it follows even a pass that only reads the layout.
					// `data-loop` repeats it from `data-start` on.
					for (const el of document.querySelectorAll('[data-lottie]')) {
						const anim = el.lottie
						if (!anim?.isLoaded) continue
						let { time, until } = localTime(el, t)
						if ('loop' in el.dataset && time > 0) time %= anim.totalFrames / anim.frameRate
						const frame = Math.min(time, until) * anim.frameRate
						anim.goToAndStop(Math.min(Math.max(frame, 0), anim.totalFrames - 1), true)
					}
					await Promise.all(
						videos.map((video) => {
							const { time, until } = localTime(video, t)
							return seekVideo(video, Math.min(time, until))
						})
					)
					if (render3d && film._stages3d?.length) {
						for (const stage of film._stages3d) stage.render(t)
					}
				}
			}
			window.film = film

			const images = [...document.images].map((image) => image.decode().catch(() => {}))
			const videos = [...document.querySelectorAll('video')].map(
				(video) =>
					new Promise((resolve) => {
						video.muted = true
						video.pause()
						if (video.readyState >= 2) resolve()
						else video.addEventListener('loadeddata', resolve, { once: true })
					})
			)
			const lotties = [...document.querySelectorAll('[data-lottie]')].map(loadLottie)
			Promise.all([document.fonts.ready, ...images, ...videos, ...lotties]).then(async () => {
				await build?.(film)
				film.duration = duration ?? Math.max(Film.scenes().total, tl.duration())
				await film.seek(0)
				film.ready = true
			})
			return film
		},

		/** Narrated scenes from `<part>.json`: `{ total, <id>: { start, dur, end } }`. */
		scenes() {
			const result = { total: 0 }
			for (const scene of window.TIMING ?? []) {
				result[scene.id] = { start: result.total, dur: scene.dur, end: result.total + scene.dur }
				result.total += scene.dur
			}
			return result
		},

		/**
		 * The film time at which a `<video data-start data-from data-rate>` (or a `data-lottie`)
		 * reaches `clipTime`, so captions and cues follow the clip's marks (`live` prints them)
		 * instead of guesses.
		 */
		clipAt(video, clipTime) {
			const el = resolveEl(video)
			const { start, from = 0, rate = 1 } = el.dataset
			return Number(start) + (clipTime - Number(from)) / Number(rate)
		},

		/** Shows `el` from `from` to `to` with a hard cut, so scenes can share one stage. */
		show(tl, el, from, to) {
			tl.set(el, { autoAlpha: 0 }, 0)
			tl.set(el, { autoAlpha: 1 }, from)
			if (to !== undefined) tl.set(el, { autoAlpha: 0 }, to)
			const node = resolveEl(el)
			if (window.film?.sections && node) {
				const id = node.id || node.dataset?.scene || node.dataset?.beat || `scene-${window.film.sections.length + 1}`
				window.film.sections.push({ id, from, to: to ?? null })
			}
		},

		/**
		 * Splits text for staggering; `mask` keeps each line clipped so words rise into view.
		 * Gradient text (`background-clip: text`) does not paint through transformed children,
		 * so each piece inside it gets the gradient itself.
		 */
		split(el, type = 'words') {
			const split = SplitText.create(el, { type: `lines,${type}`, mask: 'lines' })
			// A mask the height of the line box clips descenders (y, g, p) in a tight line-height;
			// extend it below the baseline without moving the layout.
			for (const mask of split.masks ?? []) Object.assign(mask.style, { paddingBottom: '0.22em', marginBottom: '-0.22em' })
			const repainted = new Set()
			for (const piece of [...split.words, ...split.chars]) {
				const painted = piece.parentElement?.closest('[style*="background-clip"], .gradient-text')
				if (!painted || painted === piece) continue
				const style = getComputedStyle(painted)
				Object.assign(piece.style, {
					backgroundImage: style.backgroundImage,
					backgroundSize: `${painted.offsetWidth}px 100%`,
					backgroundPosition: `${painted.getBoundingClientRect().left - piece.getBoundingClientRect().left}px 0`,
					webkitBackgroundClip: 'text',
					backgroundClip: 'text',
					color: 'transparent'
				})
				repainted.add(painted)
			}
			// Otherwise the container paints the gradient a second time, offset once it moves.
			for (const painted of repainted) painted.style.backgroundImage = 'none'
			return split
		},

		/**
		 * Shrinks `el`'s font size in steps until it fits within `maxWidth` and `maxLines`,
		 * never below `minSize`. Call at the top of `build()` before measuring or splitting text.
		 */
		fitText(el, { maxWidth, maxLines = 2, minSize = 28, step = 2 } = {}) {
			const node = resolveEl(el)
			if (!node) return minSize
			const limitW = maxWidth ?? node.parentElement?.clientWidth ?? innerWidth * 0.85
			let size = Number.parseFloat(getComputedStyle(node).fontSize) || 64
			while (size > minSize) {
				const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight) || size * 1.15
				const lines = Math.round(node.scrollHeight / lineHeight)
				if (node.scrollWidth <= limitW + 1 && lines <= maxLines) break
				size = Math.max(minSize, size - step)
				node.style.fontSize = `${size}px`
			}
			return size
		},

		/**
		 * Kinetic headline: words rise through a mask with a stagger, and leave upward at `out`.
		 * Returns the words; `words.gone` is the film time the last word has left. A single word
		 * swapping in place may start the next at `gone - 0.05` (a slot roll, no empty frame);
		 * a title of several words or lines starts the next at `gone`, or the two splice.
		 */
		headline(tl, el, at, { out, stagger = 0.06, outDur = 0.35 } = {}) {
			const { words } = Film.split(el)
			// The entry must finish before the exit starts: two tweens on one property cancel.
			const room = out === undefined ? 0.7 : out - at - stagger * (words.length - 1)
			tl.from(words, { yPercent: 115, duration: Math.max(0.12, Math.min(0.7, room)), ease: 'land', stagger }, at)
			if (out !== undefined) {
				const ease = outDur < 0.25 ? 'power2.in' : 'leave'
				tl.to(words, { yPercent: -115, duration: outDur, ease, stagger: stagger / 2 }, out)
				words.gone = out + outDur + (stagger / 2) * (words.length - 1)
			}
			return words
		},

		/** Supporting elements arrive: lift, sharpen and fade in with a stagger. */
		rise(tl, els, at, { stagger = 0.08, y = 32, blur = 6, dur = 0.65 } = {}) {
			const fromVars = { y, autoAlpha: 0, duration: dur, ease: 'land', stagger }
			if (blur > 0) fromVars.filter = `blur(${blur}px)`
			tl.from(els, fromVars, at)
		},

		/** Elements leave accelerating, so the next composition can arrive. */
		leave(tl, els, at, { y = -24, blur = 6, dur = 0.32 } = {}) {
			const toVars = { y, autoAlpha: 0, duration: dur, ease: 'leave' }
			if (blur > 0) toVars.filter = `blur(${blur}px)`
			tl.to(els, toVars, at)
		},

		/** Crisp editorial clip-path reveal (`dir`: 'up' | 'down' | 'left' | 'right' | 'center'). */
		reveal(tl, el, at, { dir = 'up', dur = 0.6, ease = 'land', y = 0 } = {}) {
			const clips = {
				up: 'inset(100% 0% 0% 0%)',
				down: 'inset(0% 0% 100% 0%)',
				left: 'inset(0% 0% 0% 100%)',
				right: 'inset(0% 100% 0% 0%)',
				center: 'inset(50% 0% 50% 0%)'
			}
			const start = { clipPath: clips[dir] ?? clips.up, ...(y ? { y } : {}) }
			const end = { clipPath: 'inset(0% 0% 0% 0%)', ...(y ? { y: 0 } : {}), duration: dur, ease }
			tl.fromTo(el, start, end, at)
		},

		/**
		 * Circular iris reveal from a point (e.g. a clicked button or cursor), opening the next
		 * world out of the interaction itself.
		 */
		iris(tl, el, at, { x = '50%', y = '50%', dur = 0.55, ease = 'swap' } = {}) {
			const px = typeof x === 'number' ? `${x}px` : x
			const py = typeof y === 'number' ? `${y}px` : y
			tl.fromTo(el, { clipPath: `circle(0% at ${px} ${py})` }, { clipPath: `circle(150% at ${px} ${py})`, duration: dur, ease }, at)
		},

		/** Colour flood: shifts the background (and optionally text) cleanly between light/dark/brand registers. */
		flood(tl, el, at, { color, textColor, dur = 0.45, ease = 'swap' } = {}) {
			const vars = { duration: dur, ease }
			if (color) vars.backgroundColor = color
			if (textColor) vars.color = textColor
			tl.to(el, vars, at)
		},

		/** Optical blur-swap on one stage: outgoing clears before incoming sharpens, preventing overlap. */
		blurSwap(tl, outEl, inEl, at, { dur = 0.34, blur = 8 } = {}) {
			const half = dur / 2
			tl.set(inEl, { autoAlpha: 0 }, 0)
			tl.to(outEl, { autoAlpha: 0, filter: `blur(${blur}px)`, duration: half, ease: 'leave' }, at)
			tl.fromTo(inEl, { autoAlpha: 0, filter: `blur(${blur}px)` }, { autoAlpha: 1, filter: 'blur(0px)', duration: half, ease: 'land', immediateRender: false }, at + half)
		},

		/**
		 * Foreground fly-through: `el` scales toward the camera, blurs and fades, revealing what
		 * is underneath. Use it for a logo, a mark or a short word; a full-width headline clips at
		 * the frame edges, so lift it out with `Film.leave` instead.
		 */
		flyThrough(tl, el, at, { dur = 0.55, scale = 3 } = {}) {
			tl.to(el, { scale, autoAlpha: 0, filter: 'blur(14px)', duration: dur, ease: 'leave' }, at)
		},

		/**
		 * A slow push for a held graphic or end card when subtle motion is wanted. Never on
		 * product footage, a screenshot, a camera that focuses, or a title while it is being read.
		 */
		drift(tl, el, from, to, { scale = 1.03, x, y } = {}) {
			// Only the properties asked for, so an exit tween on x or y can share the element.
			const start = { scale: 1, ...(x === undefined ? {} : { x: 0 }), ...(y === undefined ? {} : { y: 0 }) }
			const end = { scale, ...(x === undefined ? {} : { x }), ...(y === undefined ? {} : { y }) }
			tl.fromTo(el, start, { ...end, duration: to - from, ease: 'none' }, from)
		},

		/** A product surface swings in from a 3D tilt and lands flat; prefer crisp flat rises for UI readability. */
		tilt(tl, el, at, { rotateX = 18, rotateY = -10, y = 90, dur = 1.0 } = {}) {
			tl.from(el, { rotateX, rotateY, y, scale: 0.9, autoAlpha: 0, duration: dur, ease: 'land' }, at)
		},

		/**
		 * Moves the camera onto a region and holds it there, still, until the next move. `camera` is
		 * a positioned wrapper that nothing else transforms (no drift on it or inside it): it scales
		 * and pans so the region sits in the middle of its parent's frame. `target` is an element
		 * inside the camera, or `[video, mark]`: the name of a mark in the clip's marks (a click
		 * centres on the pointer, framed to its element) or a box `{ x, y, width, height }` in the
		 * clip's pixels. The region fills `fill` of the frame, or `scale` sets the zoom. The camera
		 * stops at the clip's edges (or its own), so the region may sit off-centre near an edge, and
		 * never enlarges a clip past its recorded pixels: it caps the zoom there and warns.
		 * `Film.focus(tl, camera, null, at)` zooms back out; focus again to pan to the next action.
		 * Returns the region's box in the frame once the move ends, to pass straight into `Film.callout`.
		 */
		focus(tl, camera, target, at, { fill = 0.6, scale, dur = 0.85, ease = 'swap' } = {}) {
			const cam = resolveEl(camera)
			if (!target) {
				tl.to(cam, { transformOrigin: '0 0', scale: 1, x: 0, y: 0, duration: dur, ease }, at)
				return
			}
			const frame = cam.offsetParent ?? document.body
			// Layout offsets, not rendered boxes, so tweens already on the timeline do not skew them.
			const offset = (el) => {
				let x = 0
				let y = 0
				for (let node = el; node && node !== cam; node = node.offsetParent) {
					x += node.offsetLeft
					y += node.offsetTop
				}
				return { x, y }
			}

			let region
			let bounds = { x: 0, y: 0, width: cam.offsetWidth, height: cam.offsetHeight }
			let limit = Number.POSITIVE_INFINITY
			let source
			if (Array.isArray(target)) {
				const media = resolveEl(target[0])
				const shown = Film.contentBox(media)
				const origin = offset(media)
				const box = typeof target[1] === 'string' ? Film.clipMark(media, target[1]).region : target[1]
				if (!box) throw new Error(`mark "${target[1]}" has no element to frame: give rec.mark a selector`)
				region = { x: origin.x + shown.x + box.x * shown.ratio, y: origin.y + shown.y + box.y * shown.ratio, width: box.width * shown.ratio, height: box.height * shown.ratio }
				// Inset by 2 px, so a border or shadow just outside the clip never shows at the frame's edge.
				bounds = { x: origin.x + Math.max(0, shown.x) + 2, y: origin.y + Math.max(0, shown.y) + 2, width: Math.min(media.offsetWidth, shown.width) - 4, height: Math.min(media.offsetHeight, shown.height) - 4 }
				limit = 1 / shown.ratio
				source = media.getAttribute('src')
			} else {
				const el = resolveEl(target)
				region = { ...offset(el), width: el.offsetWidth, height: el.offsetHeight }
			}

			let zoom = scale ?? Math.min((frame.clientWidth * fill) / region.width, (frame.clientHeight * fill) / region.height)
			if (zoom > limit + 0.01) {
				console.warn(`Film.focus at ${at.toFixed(2)}s: ${source} turns soft past ${limit.toFixed(2)}x and was asked for ${zoom.toFixed(2)}x; capped. Record it with 'walk --scale 3' or zoom less.`)
				zoom = limit
			}

			// Centre the region, then keep the bounds covering the frame (or inside it, when smaller).
			const place = (size, origin, start, length, centre) => {
				const wanted = size / 2 - origin - centre * zoom
				const a = size - origin - (start + length) * zoom
				const b = -origin - start * zoom
				return Math.min(Math.max(a, b), Math.max(Math.min(a, b), wanted))
			}
			const x = place(frame.clientWidth, cam.offsetLeft, bounds.x, bounds.width, region.x + region.width / 2)
			const y = place(frame.clientHeight, cam.offsetTop, bounds.y, bounds.height, region.y + region.height / 2)
			tl.to(cam, { transformOrigin: '0 0', scale: zoom, x, y, duration: dur, ease }, at)
			// Where the region lands in the frame once the move ends: put a callout beside it.
			return {
				x: cam.offsetLeft + x + region.x * zoom,
				y: cam.offsetTop + y + region.y * zoom,
				width: region.width * zoom,
				height: region.height * zoom
			}
		},

		/**
		 * Places a screen-size callout cleanly BESIDE `targetBox` (the rect returned by `Film.focus`
		 * or `getBoundingClientRect`), picking the side with the most room inside the frame so it
		 * never covers the target or clips off-screen. Keep the callout element outside the camera.
		 */
		callout(tl, el, targetBox, at, { side = 'auto', gap = 24, margin = 48, out, dur = 0.45 } = {}) {
			const node = resolveEl(el)
			if (!node || !targetBox) return
			const w = node.offsetWidth
			const h = node.offsetHeight
			const fw = innerWidth
			const fh = innerHeight
			const space = {
				bottom: fh - margin - (targetBox.y + targetBox.height + gap),
				top: targetBox.y - gap - margin,
				right: fw - margin - (targetBox.x + targetBox.width + gap),
				left: targetBox.x - gap - margin
			}
			let pick = side
			if (pick === 'auto') {
				const order = ['bottom', 'top', 'right', 'left']
				pick = order.find((s) => (s === 'bottom' || s === 'top' ? space[s] >= h : space[s] >= w)) ?? order.sort((a, b) => space[b] - space[a])[0]
			}
			const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
			let x = clamp(targetBox.x + (targetBox.width - w) / 2, margin, fw - margin - w)
			let y = clamp(targetBox.y + (targetBox.height - h) / 2, margin, fh - margin - h)
			let enterY = 16
			if (pick === 'bottom') {
				y = clamp(targetBox.y + targetBox.height + gap, margin, fh - margin - h)
				enterY = 16
			} else if (pick === 'top') {
				y = clamp(targetBox.y - gap - h, margin, fh - margin - h)
				enterY = -16
			} else if (pick === 'right') {
				x = clamp(targetBox.x + targetBox.width + gap, margin, fw - margin - w)
				enterY = 0
			} else if (pick === 'left') {
				x = clamp(targetBox.x - gap - w, margin, fw - margin - w)
				enterY = 0
			}
			tl.set(node, { position: 'absolute', left: 0, top: 0, x, y, autoAlpha: 0 }, 0)
			tl.fromTo(node, { y: y + enterY, autoAlpha: 0 }, { y, autoAlpha: 1, duration: dur, ease: 'land', immediateRender: false }, at)
			if (out !== undefined) {
				tl.to(node, { y: y - enterY * 0.5, autoAlpha: 0, duration: 0.25, ease: 'leave' }, out)
			}
		},

		/**
		 * The narration as caption cues on the film clock, `[{ start, end, text, words }]`, timed to
		 * the voice from `narrate`'s word times; the same cues `narrate` writes to `captions.vtt`.
		 */
		voiceCues() {
			return window.CAPTIONS ?? []
		},

		/**
		 * Timed captions in one container: `cues` is `[{ start, end, text }]` (or `Film.voiceCues()`),
		 * shown one group at a time with a clean scrim and a hard kill at `end` so captions never
		 * collide or linger. `words: true` wraps each word of a cue that has `words` in a
		 * `.caption-word` whose `--spoken` turns from 0 to 1 as the voice says it: style the spoken
		 * word with it, for example `opacity: calc(0.45 + 0.55 * var(--spoken))`.
		 */
		captions(tl, cues, container, { words = false } = {}) {
			const host = resolveEl(container)
			if (!host) return
			for (const cue of cues) {
				const line = document.createElement('div')
				line.className = 'caption-line'
				if (words && cue.words?.length) {
					for (const [index, word] of cue.words.entries()) {
						const span = document.createElement('span')
						span.className = 'caption-word'
						span.textContent = word.text
						line.append(...(index ? [' ', span] : [span]))
						tl.set(span, { '--spoken': 0 }, 0)
						tl.set(span, { '--spoken': 1 }, word.start)
					}
				} else line.textContent = cue.text
				host.appendChild(line)
				tl.set(line, { autoAlpha: 0 }, 0)
				tl.fromTo(line, { y: 12, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.16, ease: 'snappy', immediateRender: false }, cue.start)
				tl.to(line, { autoAlpha: 0, duration: 0.12, ease: 'power2.in' }, Math.max(cue.start + 0.16, cue.end - 0.12))
				tl.set(line, { autoAlpha: 0 }, cue.end)
			}
		},

		/**
		 * Where a `<video>` or `<img>` draws its picture inside its own box, honouring object-fit:
		 * `{ x, y, width, height }` in CSS pixels and `ratio`, CSS pixels per source pixel.
		 */
		contentBox(media) {
			const sourceWidth = media.videoWidth || media.naturalWidth
			const sourceHeight = media.videoHeight || media.naturalHeight
			const fit = getComputedStyle(media).objectFit
			const across = media.offsetWidth / sourceWidth
			const down = media.offsetHeight / sourceHeight
			const ratio = fit === 'cover' ? Math.max(across, down) : fit === 'fill' ? across : Math.min(across, down)
			const width = sourceWidth * ratio
			const height = sourceHeight * ratio
			return { x: (media.offsetWidth - width) / 2, y: (media.offsetHeight - height) / 2, width, height, ratio }
		},

		/**
		 * A mark of a clip, from the `<clip>.marks.json` that `live` and `crop` write beside it:
		 * `t` is the film time it happens, `clipTime` the clip's own, and `region` the box to frame
		 * in the clip's pixels (around the pointer for a click). End a beat on a mark with
		 * `video.dataset.until = mark.clipTime + 0.6`: the clip holds that frame.
		 */
		clipMark(video, name) {
			const el = resolveEl(video)
			const src = el.getAttribute('src')
			const marks = window.CLIPS?.[src]?.marks ?? []
			const mark = marks.find((entry) => entry.name === name)
			if (!mark) throw new Error(`no mark "${name}" for ${src}; it has: ${marks.map((entry) => entry.name).join(', ') || 'no marks file'}`)
			if (!mark.box && !mark.point) return { t: Film.clipAt(el, mark.t), clipTime: mark.t, region: null }
			const box = mark.box ?? { x: mark.point.x - 1, y: mark.point.y - 1, width: 2, height: 2 }
			const region = mark.point ? { ...box, x: mark.point.x - box.width / 2, y: mark.point.y - box.height / 2 } : box
			return { t: Film.clipAt(el, mark.t), clipTime: mark.t, region }
		},

		/** Cards arrive one after another and stack; earlier cards recede. */
		stack(tl, cards, at, { gap = 0.45, offset = 26 } = {}) {
			cards.forEach((card, index) => {
				const t = at + index * gap
				// One filter list throughout (blur, then brightness): GSAP interpolates mismatched lists
				// number by number, which flashed a receding card nearly black. The arrival ends before
				// the next card pushes this one back: two tweens on one card cancel.
				tl.fromTo(card, { y: 260, autoAlpha: 0, scale: 0.94, filter: 'blur(8px) brightness(1)' }, { y: 0, autoAlpha: 1, scale: 1, filter: 'blur(0px) brightness(1)', duration: Math.min(0.7, gap), ease: 'land', immediateRender: index > 0 }, t)
				cards.slice(0, index).forEach((earlier, back) => {
					const depth = index - back
					tl.to(earlier, { y: -offset * depth, scale: 1 - 0.05 * depth, filter: `blur(0px) brightness(${1 - 0.12 * depth})`, duration: 0.6, ease: 'land' }, t)
					// A covered card keeps its edge but not its text, which would read through: it goes
					// as the new card lands on it, so two titles never cross and no card stands empty.
					if (depth === 1) tl.to(earlier.children, { autoAlpha: 0, duration: 0.12 }, t)
				})
			})
		},

		/** Swaps the text of `el` at `at` with a quick pop, e.g. a status changing state. */
		swap(tl, el, at, text) {
			const node = resolveEl(el)
			const before = node.textContent
			tl.to(node, { scale: 0.72, autoAlpha: 0, duration: 0.14, ease: 'leave' }, at)
			tl.set(node, { textContent: text }, at + 0.14)
			tl.fromTo(node, { scale: 0.72, autoAlpha: 0 }, { scale: 1, autoAlpha: 1, duration: 0.3, ease: 'snappy', immediateRender: false }, at + 0.14)
			return before
		},

		/** Counts `el` from `from` to `to` with `decimals` places (8.4: `decimals: 1`); shows `from` until then. */
		counter(tl, el, at, { from = 0, to, dur = 1.1, decimals = 0 } = {}) {
			const node = resolveEl(el)
			const value = { n: from }
			const show = () => {
				node.textContent = value.n.toFixed(decimals)
			}
			show()
			tl.to(value, { n: to, duration: dur, ease: 'land', onUpdate: show }, at)
		},

		/**
		 * A cursor that glides between points and clicks. Points: `{ at, x, y, click, dur }`, with
		 * x and y in the cursor's parent coordinates and `dur` the glide that ends at `at`.
		 * Clicks pulse the cursor and its `.ripple`.
		 */
		cursor(tl, cursor, points) {
			const node = resolveEl(cursor)
			tl.set(node, { x: points[0].x, y: points[0].y }, 0)
			for (const point of points.slice(1)) {
				const glide = point.dur ?? 0.65
				tl.to(node, { x: point.x, y: point.y, duration: glide, ease: 'swap' }, point.at - glide)
				if (!point.click) continue
				tl.to(node, { scale: 0.82, duration: 0.08, yoyo: true, repeat: 1, ease: 'power2.out' }, point.at)
				const ripple = node.querySelector('.ripple')
				if (ripple) tl.fromTo(ripple, { scale: 0.2, autoAlpha: 0.55 }, { scale: 2.2, autoAlpha: 0, duration: 0.45, ease: 'power2.out' }, point.at)
			}
		},

		/**
		 * Returns `{ eligible, spans, cuts }` for static-frame deduplication during rendering.
		 * Any frame outside `spans` and not crossing a `cut` is byte-identical to its predecessor,
		 * so the renderer can reuse the previous JPEG directly without capturing Chrome again.
		 */
		activeSpans() {
			const film = window.film
			if (!film) return { eligible: false, spans: [], cuts: [] }
			// Unmanaged canvas, iframe or non-GSAP CSS animations can change pixels outside GSAP's timeline.
			// Managed `Film.stage3d` canvases declare their own spans/cuts below so holds still reuse frames.
			if (document.querySelector('canvas:not([data-stage3d]), iframe')) return { eligible: false, spans: [], cuts: [] }
			if (document.getAnimations().length > 0) return { eligible: false, spans: [], cuts: [] }

			const spans = []
			const cuts = [0]
			let hasCall = false
			const walk = (tl, offset) => {
				if (typeof tl.vars?.onUpdate === 'function') {
					const dur = tl.totalDuration()
					if (dur > 0) spans.push([offset, offset + dur])
				}
				for (const child of tl.getChildren(false, true, true)) {
					const start = offset + child.startTime()
					const dur = child.totalDuration()
					if (typeof child.getChildren === 'function') {
						if (dur > child.duration() + 1e-6) spans.push([start, start + dur])
						walk(child, start)
					} else if (dur <= 1e-6) {
						if (typeof child.vars?.onComplete === 'function' || typeof child.vars?.onReverseComplete === 'function') hasCall = true
						cuts.push(start)
					} else {
						spans.push([start, start + dur])
					}
				}
			}
			walk(film.tl, 0)
			if (hasCall) return { eligible: false, spans: [], cuts: [] }

			// Any playing <video data-start> changes pixels from `start` until `until` or video end.
			for (const video of document.querySelectorAll('video[data-start]')) {
				const start = Number(video.dataset.start ?? 0)
				const from = Number(video.dataset.from ?? 0)
				const rate = Number(video.dataset.rate ?? 1)
				const until = Math.min(Number(video.dataset.until ?? Infinity), video.duration || Infinity)
				const end = Number.isFinite(until) && rate > 0 ? start + Math.max(0, (until - from) / rate) : film.duration
				spans.push([Math.max(0, start), Math.min(film.duration, end)])
			}
			// A Lottie changes pixels while it plays, and to the film's end when it loops.
			for (const el of document.querySelectorAll('[data-lottie]')) {
				const anim = el.lottie
				if (!anim?.isLoaded) continue
				const start = Number(el.dataset.start ?? 0)
				const from = Number(el.dataset.from ?? 0)
				const rate = Number(el.dataset.rate ?? 1)
				const until = Math.min(Number(el.dataset.until ?? Infinity), anim.totalFrames / anim.frameRate)
				const end = 'loop' in el.dataset || rate <= 0 ? film.duration : start + Math.max(0, (until - from) / rate)
				spans.push([Math.max(0, start), Math.min(film.duration, end)])
			}
			// A managed 3D stage contributes cuts/crossfades and animated grain spans.
			for (const stage of film._stages3d ?? []) {
				const extra = stage.activeSpans?.(film.duration)
				if (extra?.spans) spans.push(...extra.spans)
				if (extra?.cuts) cuts.push(...extra.cuts)
			}
			return { eligible: true, spans, cuts }
		}
	}

	window.Film = Film
})()
