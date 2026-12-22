# Macro 3D optical stage (`Film.stage3d`)

`Film.stage3d` renders crisp `@2x`/`@4x` product screenshots or live `<video data-start>` clips onto a 3D rounded glass display inside a WebGL2 `RGBA16F` HDR pipeline: physical RGB LCD or Diamond PenTile OLED subpixels with anti-shimmer pullback fade, overhead studio softbox glass sheen, tile-accelerated golden-angle spiral depth of field, dual-tier Karis bloom, and filmic grading.

Use it for 1-2 signature moments (an opening macro reveal, a shallow-DoF rack focus between two UI elements, or a hero pullback) and land flat (`0deg` roll, centered) before asking the viewer to read UI text.

## Setup

Place a `<canvas data-stage3d>` in the composition and hide its source `<img>` (a shot's `assets/ui/<name>.png` is one) or `<video>` elements (`video.ts` injects `stage3d.js` automatically whenever a composition uses `Film.stage3d` or `data-stage3d`):

```html
<img id="shot-dash" src="assets/dash-2x.png" style="display:none">
<img id="shot-cmd" src="assets/cmd-2x.png" style="display:none">
<canvas id="hero-3d" data-stage3d style="position:absolute; inset:0; width:100%; height:100%"></canvas>

<script>
Film.create({
  duration: 6,
  build(film) {
    const stage = Film.stage3d('#hero-3d', {
      sources: { dash: '#shot-dash', cmd: '#shot-cmd' },
      initial: 'dash',
      subpixel: 'rgb',
      background: 'cyclorama'
    })
    stage.preset(film.tl, 'macroReveal', 0, 3.6)
    stage.cut(film.tl, 1.8, 'cmd', { dur: 0.2 })
  }
})
</script>
```

A single source can use `source: '#shot-dash'` instead of `sources`. A `<video data-start="0" muted>` works identically as a source: `film.seek(t)` seeks it frame-exact even when hidden and uploads each changed frame to the 3D glass display.

## Presets and camera control

| Call | Does |
| --- | --- |
| `stage.preset(tl, name, from, dur, { fill })` | Choreographs a multi-keyframe camera + focus move across `[from, from + dur]`. Presets: `macroReveal`, `cinematicOrbit`, `focusRack`, `heroTilt`, `flat`. |
| `stage.move(tl, at, pose, { dur, ease })` | Tweens camera (`pos: [x, y, z]`, `target: [tx, ty, tz]`, `roll`), lens (`focalLength`, `fStop`, `focusUv: [u, v]` or `focusDistance`, `maxCoc`), lighting (`lightPoolPos`, `lightIntensity`), or film (`exposure`, `bloom`, `vignette`, `grain`). Pass `z: 'fit'` to land flat at `fill` (default `0.85`). Use `dur: 0` for a hard camera cut. |
| `stage.cut(tl, at, sourceId, { dur, ease })` | Switches or crossfades (`dur > 0`) to another key in `sources`. Evaluated purely from film time `t`, so backward scrubbing and parallel chunk renders stay exact. |
| `stage.fitDistance(fill = 0.85)` | Returns the exact `z` distance in meters that frames the display flat at `fill` of the viewport (works for 16:9, 9:16 vertical, and 1:1 square). |

Prefer `focusUv: [u, v]` (`0, 0` top-left to `1, 1` bottom-right on the UI plane) over manual `focusDistance` meters: it computes exact camera-space depth at every frame so focus tracks a specific UI widget as the camera orbits.

## Options

- **Backdrop & geometry:** `background` (`'cyclorama'` default, `'void'`, or `'transparent'` to composite over 2D HTML), `backgroundColor`, `cycloramaInner`, `cycloramaOuter` (hex `#rrggbb` converted sRGB->linear, or linear `[r, g, b]`; match light brands with e.g. `cycloramaInner: '#f6f5f0', cycloramaOuter: '#dcdad2'`), `planeWidth` (`1.6` m), `cornerRadius` (`24` px), `bezel` (`6` mm, `0` for frameless).
- **Surface & subpixels:** `virtualRes` (`[1280, 720]` controls physical subpixel pitch), `subpixel` (`'rgb'`, `'bgr'`, `'oled'`, `'none'`), `subpixelStrength` (`0.9`), `subpixelPeak` (`1.28`), `pixelGap` (`0.14`), `glassReflectivity` (`0.22`), `glassRoughness` (`0.24`), `lightPoolIntensity` (`0.34`), `lightPoolPos` (`[0.18, 0.72, 0.95]`), `lightPoolSpread` (`[0.85, 0.5]`), `lightPoolColor` (`'#fff7ed'`).
- **Lens:** `focalLength` (`85` mm on a 24 mm full-frame gate), `fStop` (`1.8`), `focusUv` or `focusDistance` (`0.72` m), `maxCoc` (`46` px at 1080p, scaled automatically with render height).
- **Film look:** `bloom` (`0.2`), `bloomThreshold` (`0.88`), `bloomRadius` (`1.25`), `exposure` (`0.05` EV), `highlightShoulder` (`0.85`), `vignette` (`0.28`), `grain` (`0.0`, set e.g. `0.02` for organic film grain), `grainSize` (`1.0`), `chromaticAberration` (`0.12`), `axialCA` (`0.06`), `seed` (`1337`).
- **Diagnostics & quality:** `mode: 'passes'` renders a 3x2 shader breakdown (`Scene | Depth | Signed CoC | DoF | Bloom | Final`) where the green stripe in CoC marks the exact focal plane, useful during `stills` tuning. `dofTaps` defaults to `'auto'` (32 on draft/preview software WebGL, 64 on software final, 192 on hardware GPU); pass a number (`1..256`) to override.

## Performance and lint rules

- **Static-frame reuse:** Keeping `grain: 0` (the default, which uses static +/-0.5 LSB dither) lets `render` reuse held frames and lets `stage3d` skip Passes 1-3 whenever camera and media state are unchanged. Enabling `grain > 0` redraws every frame.
- **Preview & stills:** `preview` automatically inlines local `<img>` sources as data URLs so `<part>.preview.html` opens cleanly in Chrome without a local server.
- **Lint:** `lint` skips WebGL draws during its 20 Hz pass for speed, tracks `stage.fingerprint(t)` so moving 3D cameras are not flagged as dead stretches, and reports missing sources or WebGL errors as `broken stage3d`.
