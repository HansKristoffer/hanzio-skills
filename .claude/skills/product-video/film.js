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

	/** A clip's path as the composition wrote it: a render moves it out of `src`, so nothing plays. */
	const clipSrc = (video) => video.dataset.src ?? video.getAttribute('src')

	/**
	 * Makes a `<video>` answer from `window.FOOTAGE`, the clips `video.ts` hands a render as image
	 * files (`footage.ts` says why), so its size, length and time read as if it had loaded.
	 */
	const readFootage = (video) => {
		const clip = window.FOOTAGE?.[video.dataset.src]
		if (!clip) return
		const fixed = { videoWidth: clip.width, videoHeight: clip.height, duration: clip.duration, readyState: 4 }
		for (const [key, value] of Object.entries(fixed)) Object.defineProperty(video, key, { value })
		Object.defineProperty(video, 'currentTime', { get: () => (video.shownFrame ?? 0) / clip.fps, set() {} })
		video.footage = clip
	}

	/** Shows the clip frame that holds `time`; one not on disk yet goes on `film.missing`, for `video.ts` to write. */
	const showFrame = async (video, time) => {
		const { dir, ext, fps, frames } = video.footage
		// 1 ms inside the frame, as a time on a frame boundary rounds either way.
		const frame = Math.min(Math.max(Math.floor((time + 0.001) * fps), 0), frames - 1)
		if (video.shownFrame === frame) return
		const picture = new Image()
		picture.src = `${dir}/${String(frame).padStart(6, '0')}.${ext}`
		try {
			await picture.decode()
		} catch {
			window.film.missing.push({ src: video.dataset.src, frame })
			return
		}
		Object.assign(video, { shownFrame: frame, picture, poster: picture.src })
	}

	// Seeks a clip and waits until that frame is on screen. The target sits 1 ms inside the
	// frame: a time exactly on a frame boundary rounds either way, which shows one frame twice
	// and skips the next, so a smooth scroll in the clip would strobe in the film.
	const seekVideo = (video, time) =>
		new Promise((resolve) => {
			// A hidden clip is not seeked unless a visible stage3d canvas textures from it.
			if (video.dataset.stage3dSource !== '1' && video.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return resolve()
			if (video.footage) return resolve(showFrame(video, time))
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

	/** A moment worth a look, for `stills --review`. */
	const moment = (t, what) => window.film?.moments.push({ t: Math.round(t * 1000) / 1000, what })

	const Film = {
		/**
		 * Starts the film. `duration` in seconds; a narrated film can leave it out and use
		 * `Film.scenes()`. `music` is a path relative to the HTML file, `musicGain` in dB;
		 * `effectsGain` moves every sound effect at once against the music, and `sounds: false` leaves
		 * out the ones clicks and hand-overs bring by themselves.
		 * Optional `bpm` and `beatOffset` set a drift-free beat grid when no `.beats.json` exists.
		 * Build the timeline inside `build(film)`; it runs after fonts and images load.
		 */
		create({ duration, music, musicGain = -6, narrationGain = 0, effectsGain = 0, sounds = true, bpm, beatOffset = 0, build }) {
			const tl = gsap.timeline({ paused: true })
			const film = {
				tl,
				cues: [],
				sections: [],
				audio: { music, musicGain, narrationGain, effectsGain, sounds, dips: [] },
				beats: window.BEATS ?? (bpm ? { bpm, interval: 60 / bpm, phase: beatOffset, usable: true, beats: [], bars: [] } : null),
				duration: duration ?? Film.scenes().total,
				ready: false,
				/** Clip frames the last seek asked for that are not written yet (`footage.ts`). */
				missing: [],
				// moves.js: what is measured after `build`, what is drawn from the time alone, and when it moves.
				places: [],
				tracks: [],
				spans: [],
				movers: [],
				/** Moments worth a look, `{ t, what }`, for `stills --review`. */
				moments: [],
				/**
				 * A sound effect on the visual event at `t`: a file name in `sfx/` without extension.
				 * The mix puts the sound's loudest moment on `t`, so a click lands on the press and a
				 * whoosh peaks on the cut; `at: 'start'` starts the sound there instead. `gain` in dB
				 * (0 sits in the mix), `pitch` in semitones (step it up over a run of the same sound),
				 * `pan` from -1 (left) to 1 (right), for an event at the side of the frame. `level: true`
				 * lets the mix lower it where the music or the voice pauses.
				 */
				cue(t, sound, gain = 0, { pitch = 0, pan = 0, at = 'peak', level = false } = {}) {
					film.cues.push({ t, sound, gain, pitch, pan, at, level })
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
				/**
				 * Draws something that is a function of the film time and nothing else, such as a line
				 * under a pen or a canvas: `draw(t)` runs for every frame, after the timeline. It may
				 * change the picture between `from` and `to`; outside of them it must leave it still.
				 */
				draw(from, to, draw) {
					film.tracks.push({ from, to, draw })
					draw(0)
				},
				/** Lays the film out as it is at `t`: the timeline, then everything drawn from the time alone. */
				stand(t) {
					// A hair past the requested time, so a set placed exactly there (or at 0) applies.
					tl.time(Math.min(t, film.duration || Number.POSITIVE_INFINITY) + 1e-6, false)
					for (const track of film.tracks) track.draw(t)
				},
				/** `clips: false` leaves videos and WebGL 3D stages untouched, for layout-only lint passes. */
				async seek(t, { clips = true, render3d = clips } = {}) {
					film.missing = []
					film.stand(t)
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
						readFootage(video)
						if (video.footage) {
							// Its first frame is the poster, which sizes the element for `build` to measure.
							const first = Object.assign(new Image(), { src: video.poster })
							first.decode().then(resolve, resolve)
						} else if (video.readyState >= 2) resolve()
						else video.addEventListener('loadeddata', resolve, { once: true })
					})
			)
			const lotties = [...document.querySelectorAll('[data-lottie]')].map(loadLottie)
			// The fonts a shot brings start loading once its text is on the page, so the shots come first.
			Film.mountShots()
				.then(() => Promise.all([document.fonts.ready, ...images, ...videos, ...lotties]))
				.then(async () => {
					await build?.(film)
					film.duration = duration ?? Math.max(Film.scenes().total, tl.duration())
					Film.settle()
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
			// Something small shown for a while is not a scene.
			if (window.film?.sections && node && node.offsetWidth * node.offsetHeight > innerWidth * innerHeight * 0.5) {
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
			moment(at + Math.min(0.8, out === undefined ? 0.8 : out - at) + stagger * (words.length - 1), 'headline')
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

		/** Supporting elements arrive: they lift and fade in, the first leading and each next one a little later. */
		rise(tl, els, at, { stagger = (index) => index * 0.055 + index * index * 0.006, y = 28, blur = 0, dur = 0.6 } = {}) {
			moment(at + dur + 0.2, 'arrived')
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
			moment(at + dur + 0.1, 'revealed')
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

		/**
		 * The narration as caption cues on the film clock, `[{ start, end, text, words }]`, timed to
		 * the voice from `narrate`'s word times; the same cues `narrate` writes to `captions.vtt`. Scene
		 * ids keep only theirs: a scene whose words fill the frame needs no caption.
		 */
		voiceCues(...scenes) {
			const cues = window.CAPTIONS ?? []
			if (!scenes.length) return cues
			const spoken = Film.scenes()
			return cues.filter(({ start }) => scenes.some((id) => start >= spoken[id]?.start - 1e-3 && start < spoken[id]?.end))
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
			const src = clipSrc(el)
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
			moment(at + dur + 0.1, 'counted')
			tl.to(value, { n: to, duration: dur, ease: 'land', onUpdate: show }, at)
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

			// The camera, the pointer and typing are drawn from the time, not by tweens.
			spans.push(...film.spans, ...film.tracks.filter(({ from, to }) => to > from).map(({ from, to }) => [from, to]))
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
