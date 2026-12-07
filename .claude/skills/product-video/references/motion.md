# Motion

How to build a composition that reads like a modern, clear, professionally edited product film rather than a slideshow or generic AI promo.

## Clarity and story spine

Before choosing animations, lock the video's **story spine** in `brief.md`:

- **One viewer, one task, one piece of real data.** Carry the exact same real item (one PR, one invoice, one customer question, one metric) from the opening hook through the product demo to the payoff. Switching examples mid-video forces the viewer to re-learn the context and kills comprehension.
- **One idea per beat.** Every beat answers one question: what is the problem, what action happens, what changes as a result, or what should the viewer do next.
- **Short, plain copy that fits real reading speed.** Keep headlines to 3-6 words per line (max 2 lines) and callouts/captions to <= 12 words. Hold every readable block for at least `0.5s + 0.3s * words` (`lint` flags blocks shown too briefly to read). Never write hype filler ("unlock", "supercharge", "revolutionize", "elevate", "seamless", "next-gen").
- **Design tokens as numbers, not adjectives.** Pick exact surface, ink, muted text and one accent hex, exact display/body fonts, exact radii, and one layout rhythm. Keep surfaces warm or crisp neutral (warm paper `#f6f5f0`, clean white, or deep graphite `#0f1012`) with real hairlines and strong WCAG contrast (`>= 4.5:1` body, `>= 3.0:1` display).

## Banned AI-slop defaults

Avoid these patterns unless the product's own brand explicitly uses them:

- Giant drifting purple/pink/blue radial blobs behind every scene (they look synthetic and force software rendering to repaint full-screen gradients every frame).
- Purple-to-magenta gradient headlines (`background-clip: text`) and neon glow drop-shadows.
- CSS 3D-tilted product windows (`Film.tilt`) floating in void space. Present readable product UI crisp and flat (`0deg`); for cinematic macro close-ups, focus racks or hero pullbacks, use the WebGL2 optical stage (`Film.stage3d`, see [`stage3d.md`](stage3d.md)) and land flat before the viewer reads UI text.
- Generic "heading above 3 identical feature cards" rows. Show a concrete before/after, a real state change, or one focused close-up instead.
- Creeping scale drift on titles while viewers are reading them, or on product UI/footage.
- Floating callout pills parked on top of the UI rows they describe. Use `Film.callout` to place callouts cleanly beside the focused element.

## The render contract

`video.ts render` loads the HTML, injects GSAP (with SplitText and CustomEase), `film.js`, `lint.js`, timing, clip marks and `.beats.json`, and calls `film.seek(t)` for every frame. Every visual state must be a pure function of time:

- Put every motion on `film.tl`, the paused master timeline, inside `build(film)`.
- Never use `setTimeout`, `setInterval`, `requestAnimationFrame`, `Date.now()`, CSS transitions or unseeded `Math.random()`. Avoid CSS animations too; GSAP keeps the timeline deterministic and enables static-frame reuse during rendering.
- Never let two tweens drive the same property of the same element at the same time; they cancel each other. Wrap the element (camera > stage > subject) so each wrapper owns one transform.
- Measure layout (`offsetLeft`, `getBoundingClientRect`) and call `Film.fitText` at the top of `build(film)`, before any `from()` tween moves elements.
- Avoid large `filter: blur()` and `backdrop-filter` across moving elements; they repaint every pixel on every frame and slow renders down. `lint` reports heavy filters.
- Mark HTML product mocks with `data-lint="ui"` so interface-sized labels are exempt from the 28 px title rule. Mark intentional long holds (over 2.5 s) with `data-hold`.
- `<video data-start="3.2" src="assets/clip.mp4">` plays from 3.2 s on the film clock, seeked frame by frame.
- `<div data-lottie="assets/logo.json" data-start="3.2">` plays a Lottie the same way (**Brand motion from Lottie**).
- `<canvas data-stage3d>` with `Film.stage3d` renders macro 3D optical display shots (subpixels, thin-lens DoF, glass sheen, bloom) synchronously inside `film.seek(t)` ([`stage3d.md`](stage3d.md)).
- Size comes from `<meta name="film-size" content="1920x1080">`. Use `1080x1920` for vertical 9:16 social cuts (or `init <slug> --vertical`) and `1080x1080` for square.

## Vertical 9:16 safe zones

On `1080x1920` vertical videos (TikTok, Instagram Reels, YouTube Shorts), platform chrome covers the top, bottom and right edge. Keep all titles, captions, UI focus regions and CTAs inside the safe inner frame:

- Top margin: at least 10 % (192 px)
- Bottom margin: at least 22 % (422 px)
- Left margin: at least 5 % (54 px)
- Right margin: at least 14 % (151 px)

Both `lint` and `stills --safe tiktok|reels|shorts` check and draw these danger zones automatically (portrait compositions run safe-zone lint by default).

## Real product footage

A recorded clip plays inside a composition on the film clock, frame-exact:

1. Write a silent part, for example `clip-agents.json` with `[{ "id": "agents", "dur": 9 }]`, and run `narrate` on it (no key needed for silent parts).
2. Record it with a walkthrough script (`references/walkthrough.md`): reach the start state before `record()`, then perform the action inside `rec.scene`. Pass `record({ cursor: false })` when nothing is clicked.
3. `bun $SKILL/video.ts walk clip-agents.walk.mjs` records the clip at 2x density (3840x2160, 60 fps) and writes `clip-agents/video.marks.json` with timestamps and `crop=W:H:X:Y` boxes. Crop with `bun $SKILL/video.ts crop clip-agents.json <mark> assets/clip-agents.mp4 --pad 8`, inspect the `.preview.png`, and keep the shifted `assets/clip-agents.marks.json` beside it.
4. Play it in a crisp flat frame: `<video src="assets/clip-agents.mp4" data-start="13.3" data-from="1.15" data-rate="0.85" data-until="9.4" muted></video>`.
5. Time and aim beats from marks, never by hand: `Film.clipMark('#agents video', 'click text=Send').t` gives the exact film time, `.clipTime` gives the clip time (`video.dataset.until = mark.clipTime + 0.5` holds on the payoff), and `Film.clipAt('#agents video', 5.0)` maps any clip timestamp onto the film clock.

## Brand motion from Lottie

A Lottie the brand already ships (a logo build, an icon set, an illustration from its site) is real brand motion: use it in place of redrawing the same thing in GSAP. `site` saves the ones a website loads into `assets/site/lottie/`; a repository keeps them as `.json` or `.lottie` files near its icons.

- `<div data-lottie="assets/site/lottie/01-logo.json" data-start="16.2"></div>` plays it on the film clock as SVG, frame-exact at any frame rate. It takes `data-from`, `data-rate` and `data-until` as a clip does, `data-loop` to repeat it from `data-start` to the end, and `data-fit="cover"` to fill its box instead of fitting inside it. Size the box with CSS.
- Only Lottie JSON plays. A `.lottie` file is a zip: unzip it and use the JSON under `animations/` (or `a/`). Images must be embedded in the JSON.
- `el.lottie` is the lottie-web animation once `build` runs; its length in seconds is `el.lottie.totalFrames / el.lottie.frameRate`, and `Film.clipAt(el, t)` gives the film time it reaches its own time `t`, for a cue or a cut on its landing.
- `lint` reports a Lottie that did not load.

## The camera on product footage

The viewer reads the product, so the camera behaves like a calm editor:

- **Still, move, still.** Between deliberate moves the camera holds completely still: no drift, no slow push, no creeping zoom on footage, screenshots or focused UI. Slow scaling on screen text shimmers and reads as blur.
- **A zoom needs a reason.** Zoom in when a detail is too small to read at full frame or to spotlight a payoff. Never zoom into an idle region.
- **Aim from marks or a box.** `Film.focus(tl, camera, ['#clip video', 'click text=Apply changes'], at, { scale: 1.8 })` frames the click cleanly inside the clip bounds and returns the landed screen box to pass straight into `Film.callout`. Without a mark, pass a box in the clip's own pixels: `['#clip video', { x: 2400, y: 600, width: 900, height: 500 }]`, the pixels of the file as played (after `crop`, the cropped file's; a 2x recording is 3840 wide, and `stills` frames of it are halved to 1920). Either way the camera stops at the clip's edges, so no background shows around it; a hand-written `scale`/`x`/`y` on the `<video>` needs that clamp itself and leaves a strip of background when it misses.
- **Timing.** Start the zoom 0.6-0.9 s before the click (`swap` ease), hold still through the result, pan to the next action with another `Film.focus`, or zoom back out with `Film.focus(tl, camera, null, at)`.
- **Stay sharp.** Keep close-ups around 1.5-2.2x on a 2x recording. `Film.focus` caps zoom where pixels soften and prints a warning; record with `walk --scale 3` or crop tighter instead of ignoring the warning.
- **One transform.** Only the camera wrapper scales or pans footage.

## Six motion rules

1. **Transitions come from the scene.** Reveal the next view out of the action (`Film.iris` from a click, `Film.reveal` wipe, `Film.flood` register shift, `Film.blurSwap`, or `Film.flyThrough` on a compact mark). Never fade to an empty background between beats.
2. **One persistent actor.** A cursor, card, window or real record carries continuity across shots so the video feels edited as one film, not unrelated slides.
3. **Clear visual hierarchy.** One primary subject at a time, supported by tight staggers and fine tertiary state changes (a pill flipping, a counter landing).
4. **Fast arrival, calm landing, clean exit.** Use `land` to arrive and settle, `snappy` for UI clicks and toggles, `swap` for camera moves and wipes, and `leave` to clear out.
5. **Hard cuts work** when subject, scale, beat pulse (`film.beat(n)`) or motion direction carries across the cut.
6. **Every action produces a visible result.** A click produces a state change, a command produces output, a comparison resolves to one clear before/after.

## Composition and lessons from critic rounds

- **Frame 0 is a finished composition.** Never start on a blank screen or half-entered headline.
- **Fill 60-85 % of the frame** with the lead subject in feature beats.
- **Let landed text hold dead still.** Hold titles and UI still for 1-2 s while viewers read them (static holds also render near-instantly via static-frame reuse). Avoid dead empty pauses over 2.5 s.
- **Text never crosses text.** Clear outgoing text before incoming text enters. `Film.headline(..., { out, outDur: 0.16 })` returns `words.gone`; start the replacement at `words.gone` (or `words.gone - 0.05` for a single-word slot roll).
- **Use `Film.callout` outside the camera.** Pass the box returned by `Film.focus` into `Film.callout(tl, '#note', box, at, { out })` so the callout renders at crisp screen size (at least 32 px) cleanly beside the target with zero overlap.
- **Before zooming into UI, clear the headline.** Text over dense product UI is hard to read; let the title leave before the UI takes the frame.
- **End clip beats on the payoff.** Hold ~0.5 s on the visible result, then cut cleanly. Cut slow waits out with two `<video>` tags switching via `Film.show`.
- **Count only values that are true on the way.** Counters work for quantities and shares (`142 -> 18`, `94%`); land prices, dates or ratings with `Film.reveal` or `Film.rise` instead of counting through false numbers.
- **Size for a phone.** On 1920x1080, every readable line is at least 28 px, callouts at least 32 px, and the final CTA pill is 48-60 px held at least 1.8 s. Check `review-phone.png` (360 px tiles) from `stills --review`.

## Pacing

- About 4-6 clear story beats in 18 s (8-14 in 30-45 s); each beat lasts 2.0-4.5 s depending on reading load.
- Cut major transitions on `film.bar(n)` and micro-beats on `film.beat(n)` when music has a measured beat grid (`audio.md`).
- Hold longest on the frames carrying the product payoff, the proof metric, and the final CTA (1.8-2.5 s).
- Launch films: 15-45 s, music-led, every claim legible on mute. Explainers: timed to narration via `Film.scenes()`.

## The Film helpers

| Helper | Mechanism |
| --- | --- |
| `Film.show(tl, el, from, to)` | Hard-cut a section in and out and register it for `stills --review` and `preview` section jumps. |
| `Film.fitText(el, { maxWidth, maxLines, minSize })` | Shrinks font size cleanly before splitting so headlines never overflow or wrap unexpectedly. |
| `Film.headline(tl, el, at, { out, stagger, outDur })` | Kinetic type: words rise through a line mask and leave upward at `out`; returns `words` with `words.gone`. |
| `Film.rise(tl, els, at, { stagger, y, blur, dur })` / `Film.leave(tl, els, at)` | Crisp arrival and accelerating exit; pass `blur: 0` for sharp editorial cards. |
| `Film.reveal(tl, el, at, { dir, dur, ease, y })` | Clean `clip-path` wipe (`up`, `down`, `left`, `right`, `center`) for editorial titles, panels and before/after splits. |
| `Film.iris(tl, el, at, { x, y, dur, ease })` | Circular `clip-path` reveal expanding out of a clicked button or cursor point. |
| `Film.flood(tl, el, at, { color, textColor, dur })` | Smooth background/register flood (e.g. light paper to dark graphite end card). |
| `Film.blurSwap(tl, outEl, inEl, at, { dur, blur })` | Optical cross-swap on one stage where outgoing clears before incoming sharpens. |
| `Film.flyThrough(tl, el, at, { dur, scale })` | Foreground scale-through transition for a compact mark or single word (not wide headlines). |
| `Film.focus(tl, camera, target, at, { fill, scale, dur })` | Smooth camera zoom/pan onto an element, `[video, mark]` or `[video, { x, y, width, height }]` in clip pixels, clamped to bounds and sharpness; returns the landed frame box. `null` zooms back out. |
| `Film.callout(tl, el, targetBox, at, { side, gap, margin, out })` | Auto-places a screen-size callout beside `targetBox` (returned by `Film.focus`) with zero overlap and clean margin clamping. |
| `Film.captions(tl, cues, container, { words })` | Renders timed `[{ start, end, text }]` captions in one slot with a hard kill at `end` so captions never collide. `Film.voiceCues()` gives the narration's cues, timed to the voice; `words: true` highlights each word as it is spoken (`audio.md`, **Captions**). |
| `Film.clipMark(video, name)` / `Film.clipAt(video, clipTime)` | Maps a recorded clip's marks and timestamps (or a Lottie's) onto the film timeline. |
| `Film.cursor(tl, cursor, points)` | Pointer gliding smoothly between coordinates and clicking with a ripple. |
| `Film.swap(tl, el, at, text)` | Snappy status or value state swap. |
| `Film.stack(tl, cards, at, { gap, offset })` | Cards arrive and stack while earlier cards recede cleanly. |
| `Film.counter(tl, el, at, { from, to, dur, decimals })` | Tabular count-up for quantities and shares (`font-variant-numeric: tabular-nums`). |
| `Film.drift(tl, el, from, to, { scale, x, y })` | Subtle slow push for an abstract backdrop or ambient emblem only; never on readable titles or product footage. |
| `Film.stage3d(canvas, opts)` | WebGL2 3D optical display stage (RGB/OLED subpixels, shallow DoF, studio glass sheen, Karis bloom, screen crossfades, camera presets); see [`stage3d.md`](stage3d.md). |
| `film.beat(n)` / `film.bar(n)` | Drift-free beat and 4-beat bar times from `<music>.beats.json` or `bpm`/`beatOffset`. |
| `film.cue(t, sound, gainDb, { pitch, pan, at })` | Sound effect from `sfx/` whose peak lands on `t` (`audio.md`). |
| `film.dip(from, to, gainDb)` | Ramped music dip (e.g. breath under a key line or dead stop before the end hit). |

Raw GSAP is always available (`tl.to`, `tl.from`, `tl.fromTo`, eases `land`, `leave`, `swap`, `snappy`, `SplitText`).
