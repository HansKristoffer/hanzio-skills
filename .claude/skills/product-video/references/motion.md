# Directing a composition

The templates are the shortest explanation: `templates/launch.html` (on the beat) and `templates/explainer.html` (on the voice) use everything below. Keep their way of working, never their look or words.

## Storyboard

Lock the **spine** first: the same booking, invoice or shift in every scene, so the viewer learns one situation once. Then give each scene one job (the problem, the action, the change, the next step) and one row in `brief.md`:

- **What carries into it.** Name the element of the scene before that becomes this one. If you cannot, the scenes are in the wrong order or one of them is not needed.
- **What it lands on.** A phrase of the narration or a beat.
- **Its framing.** Alternate: words alone on a colour field, the product edge to edge, a close-up of one control, two or three words filling the frame, one figure. A product window beside a column of text is the slide layout; use it once at most.
- **Its words.** On mute, the slab and the statements must still tell the story: 1-5 words over the product, a statement of at most 8. Say what the viewer gains or does, in the product's own terms.

Three moments carry the film, so give them the most thought:

- **The first line** is a person and a problem a stranger gets at once ("Ines can't make Friday"), readable in frame 0, which is also the thumbnail.
- **The first sight of the product** says what it is, in its own one line ("The front desk for small hotels"), when the viewers may not know it.
- **The payoff** is the closest shot of the film: the one thing that changed, filling the frame, the old value giving way to the new. A whole screen with a thin outline on it is not a payoff.

Length: a scene lasts 2-6 s, longer only while the product keeps changing in it. A launch film has 4-7 scenes, and a burst of two or three half-second words is worth more after a calm stretch.

## The product: shots

A shot is a state of the real app, saved by `shot('name')` in a `walk` script ([assets](assets.md)). Put it in the frame at any width; its height follows:

```html
<div class="camera" id="camera">
  <div class="product" id="list" data-ui="assets/ui/list"></div>
  <div class="product" id="open" data-ui="assets/ui/open"></div>
</div>
```

Everything in it stays a real element: sharp at any zoom, and addressable. **A target**, in every helper, is one of these, and is measured by the film at the moment it is needed:

- a part of a shot: `#list text=Ines Duarte` (exact words, `text*=` for a fragment; the button, link or pill they label, else the words themselves), `#list [data-testid=total]`, `#open button`
- any other selector or element, `['#clip video', 'click text=Send']` for a mark of a recorded clip, or a box `{ x, y, width, height }` in the page's pixels, as things stand before the camera moves
- a list of these, taken as one: `['#list text=Ines Duarte', '#list text=Marcus Oyelaran']`

`Film.ui('#list text=Paid')` and `Film.uiAll('#list tr')` hand the elements to plain GSAP: stagger the rows in, recolour a pill, hide a badge. Fix a word in the `.html` beside the shot. A wrong name fails at once and lists what the shot holds.

```js
Film.cursor(tl, [{ at: 4, to: '#list text=Ines Duarte', click: true }, { at: 6, to: '#open text=Move', click: true }])
Film.become(tl, '#list', '#open', 4.06)                 // only what differs moves: the drawer slides in
Film.focus(tl, '#camera', '#open [role=dialog]', 4.1, { fill: 0.8 })
```

- **`Film.become(tl, from, to, at)`** turns one shot into the next, both at the same place and size. New parts arrive, old ones leave, moved ones slide; the rest stands still. Capture the state after each click, and the film can play the whole flow.
- **`Film.focus(tl, camera, target, at, { fill, scale })`** moves the camera until the target fills `fill` (0.62) of the frame, or to `scale`; `null` is the whole again. A far move pulls back on its way and takes longer, so leave `dur` out. `avoid: '#line'` keeps the target clear of the slab that lies over the picture; `place: [0.6, 0.4]` puts its centre elsewhere than the middle. Between moves the camera stands dead still. Start a move with the click that causes it, and get product text to 24 px or more within a second or two of a shot appearing.
- **`Film.cursor(tl, points)`** glides a pointer to each target and presses it, with the click sound. It steps out of the picture while it has nothing to do. Give the whole flow one pointer. `{ at, to, drag: '#board text=Fix login' }` carries that element along to `to`; `{ at, x, y }` is a bare point.
- **`Film.ring`** and **`Film.spotlight(tl, target, at, { out })`** draw the eye to a part (spotlight dims the rest), **`Film.strike`** crosses out what no longer holds. Use one when the voice names something the pointer is not on.
- **`Film.type(tl, target, text, at)`** types into a field and returns when it is done.
- **`Film.callout(tl, label, target, at, { out })`** sets a frame-size label beside a part, once the camera stands.
- **`film.draw(from, to, (t) => { ... })`** runs for every frame: anything that is a function of the time, such as a line growing under the pointer or a canvas.
- **`Film.lines(tl, slab, [{ at, text }], { out })`** rolls short lines through one slab, one per action: the film's words for a silent viewer. Say the result, not the gesture ("Moved to Fri 16", not "Confirm"), change it with the picture, and keep the picture clear of it with `avoid`.

## Hand-overs

`Film.next(tl, '#scene', '#next', at, { how, ... })` keeps both scenes on screen while one becomes the other. Each scene has its own ground.

| `how` | What happens | Reach for it when |
| --- | --- | --- |
| `dive`, `into: target` | The camera flies into a target and comes out in the next scene | A word, a pill or a card *is* the next scene. The strongest carry |
| `morph`, `from`, `to` | A target becomes one element of the next scene; the words around it clear first and arrive after | A row becomes a card, a button the result. Not into a part of a shot, whose other parts are there at once: `dive` into the shot |
| `push`, `dir` | Both travel as one surface | Two halves of one thought, a before and an after |
| `cover`, `dir` | The next slides over, this one sinks into the shade | An arrival: the end card, a new chapter |
| `iris`, `into` / `wipe`, `dir` | The next is uncovered from a point / a side | A change of register: light to dark |
| `cut` | At once | On a hit of the music, in a burst, or where shape and place match |

Match colours across a dive: a blue shift that opens into a blue scene reads as one thing. In a narrated film start the hand-over in the pause, 0.3-0.5 s before the next scene speaks. The next scene's subject is in place when it arrives; only its later points wait for their word.

## Words

- **`Film.said('phrase', { scene, nth, end })`** is the film time the voice says it. Use it for every arrival in a narrated film, in place of seconds or shares of a scene.
- **`Film.speak(tl, el, { scene })`** lands each word of a line as it is said. `rest: 0.35` keeps the line there from the start and lets the voice light it, which also makes frame 0 a finished picture. Under music: `{ at: film.beat(4), every: film.beat(1) - film.beat(0) }`.
- **`Film.captions(tl, Film.voiceCues('how'), '#captions', { words: true })`** burns in the narration of the scenes named, those whose words do not already fill the frame ([audio](audio.md)).
- `Film.headline(tl, el, at, { out })` (words rise through a mask), `Film.rise(tl, els, at, { y, dur })` and `Film.leave(tl, els, at)` for a few supporting elements, `Film.reveal(tl, el, at, { dir })` for a wipe, `Film.counter(tl, el, at, { to, decimals })` for a quantity that is true at every value on the way. Fading everything up from below is the house style of generated video: let most things already be there, be uncovered by the camera, or land on a word.

A line stays up at least `0.35 + 0.22 x words` seconds. Clear one text before another takes its place. Longer words than the template's (another language) need another size: `Film.fitText(el, { maxWidth, maxLines: 2 })` first thing in `build`.

## Pacing

Read it off the rhythm strip of `check`: phrases of movement with rests between them, and scenes of different lengths. Even bumps at even distances are a metronome.

- Something moves 45-75 % of the time. Below 40 % it plays as slides.
- A rest is a full stop of 0.5-2 s on something worth reading. Past 2.5 s, only an end card with `data-hold`.
- The end card stands for 1.8-3 s.

## Recorded clips

When a state cannot be captured (video, maps, a stream, a canvas), record it as a silent live part ([walkthrough](walkthrough.md)) and play it in the frame: `<video src="assets/clip.mp4" data-start="13.3" data-from="1.15" data-rate="1.5" data-until="9.4" muted></video>`. It starts at 13.3 s of the film from 1.15 s of the clip and holds its 9.4 s frame at the end. The render shows exactly the clip frame that belongs to each film frame, and takes mp4, mov and webm, transparent ones too.

- Aim and time from marks: `Film.focus(tl, '#camera', ['#clip video', 'click text=Send'], at)`, `Film.clipMark('#clip video', 'click text=Send').t` for its film time, `Film.clipAt(video, 5)` for any clip time. The camera stops where the recorded pixels end; `walk --scale 3` or a smaller `--size` gives it more.
- Two `<video>` tags of one take, switched with `Film.show`, cut out a wait.
- Keep footage near its real speed (`data-rate` up to 2), and unhurried where there is something to read.

## Lottie and 3D

- A Lottie the brand already ships plays on the film clock: `<div data-lottie="assets/site/lottie/01-logo.json" data-start="16.2"></div>`, with `data-from`, `data-rate`, `data-until`, `data-loop` and `data-fit="cover"`. Only Lottie JSON plays; unzip a `.lottie` and take the JSON under `animations/`. `Film.clipAt` gives its times too.
- `Film.stage3d` films the screen as a macro close-up with real depth of field ([stage3d](stage3d.md)). One or two moments of a film, landing flat before anything has to be read.

## Upright film

For 1080x1920 (`init --vertical`) keep titles, slabs and targets out of what the platforms cover: 192 px at the top, 422 px at the bottom, 54 px left, 151 px right. `lint` checks it, `stills --safe tiktok` draws it. Between them 875 px are left for what has to be seen whole. Film the app's phone layout, or set a desktop shot wider than the frame and let the camera find the parts. The explainer template writes the voice out in place of the slab when the frame is upright.

## The contract with the renderer

The page is drawn frame by frame, in pieces, by several browsers, so a frame may depend on its time alone.

- Everything moves on `film.tl` inside `build(film)`. Timers, `requestAnimationFrame`, CSS transitions and unseeded randomness have no place in it.
- One mover per property. The camera's wrapper belongs to `Film.focus`, a scene's position to `Film.next`, a part's opacity to `Film.become`. To move the same thing yourself, wrap it.
- Shots are laid over each other in the order of the film; the helpers show and hide them.
- `filter: blur()` and `backdrop-filter` over large moving areas redraw every pixel. `lint` names them.
- Place an SVG logo inline or as `<img>`; a CSS `mask: url()` stays blank from disk.
- `<meta name="film-size" content="1920x1080">` sets the frame.

`film.beat(n)` and `film.bar(n)` give the music's times, `film.cue(t, sound, gain)` and `film.dip(from, to, gain)` place sound ([audio](audio.md)). Also there: `Film.show`, `Film.morph`, `Film.press`, `Film.swap`, `Film.stack`, `Film.flood`, `Film.iris`, `Film.blurSwap`, `Film.flyThrough`, `Film.drift`, `Film.fitText`, and all of GSAP with the eases `land` (arrives and settles), `glide` (the camera), `swap`, `leave` and `snappy`. The comments in `film.js` and `moves.js` say what each takes.
