# Video commands

Run `bun "$SKILL/video.ts" <command>` with `SKILL` set to the absolute skill directory.

| Command | Does |
| --- | --- |
| `init <slug> [--narrated] [--vertical] [--dark]` | Creates the git-excluded build folder from the clean launch or explainer template (optional 9:16 vertical and dark mode). |
| `narrate <part>.json [--say]` | Voices each scene into `<part>/timing.json` with each word's time, writes `<part>/captions.vtt`, and reports words per minute. `--say` uses macOS `say` or Linux `espeak-ng`. Env: `SPEED`, `VOICE`, `MODEL`, `LANGUAGE`. |
| `music <out.mp3> --seconds N --prompt "..."` | Generates a music bed with ElevenLabs Music, trims any quiet start, measures beats into `<out.mp3>.beats.json`, and prints loudness per second and BPM. |
| `beats <audio-file> [--json]` | Measures BPM, beat grid, 4-beat bars and confidence of any audio file into `<file>.beats.json` so `film.beat(n)` and `film.bar(n)` snap to the track. |
| `sfx --kit <dir>` | Synthesizes the local effect kit (`click`, `tick`, `pop`, `whoosh`, `swipe`, `hit`, `shimmer`): no key, deterministic, levelled to sit in the mix. |
| `sfx <out.wav> "<description>" [--seconds 0.6]` | Generates one custom effect with ElevenLabs, trims silence, removes rumble and levels it like the kit. |
| `site <url> [--out dir] [--headed]` | Reads a website or signed-in app: brand colors, type, logo, downloadable web fonts with `fonts.css`, `brand.json`, 2x section screenshots, and the Lottie animations the page loads in `lottie/`. |
| `stills <part>.html\|<video>.mp4 [--review \| --every 0.5 \| --at 1,2.5 \| --around 2.3] [--safe tiktok\|reels\|shorts\|title]` | Captures labelled contact sheets in parallel (`--review` outputs beat, seam and 360 px phone sheets) plus `lint` on HTML compositions. |
| `lint <part>.html [--safe tiktok\|reels\|shorts\|title]` | Checks layout, overlaps, readability, WCAG contrast, safe zones, overflow, broken media, holds, fighting tweens and slow filters without rendering frames. |
| `preview <part>.html [--out path.html]` | Builds a self-contained 60 fps browser player beside the composition with scrubbing, frame stepping, section jumps and safe-zone overlays. |
| `review <video.mp4\|part.html> [--port 4173] [--host 127.0.0.1] [--open] [--out file.html]` | Serves a local review website to watch the video (with Range seeking) or scrub a composition and drop time + image-region markers saved to `markers.json`. |
| `markers <target> [--json] [--no-frames]` / `markers remove <target> <id...> [--all]` / `markers add ...` | Inspects open markers with annotated frames (`markers-sheet.png`), zoomed crops and DOM element matches, and removes markers once fixed. |
| `render <part>.html [--draft] [--from s --to s] [--audio-only] [--fps 60] [--scale 2] [--workers N] [--preset fast] [--hw] [--no-beginframe]` | Renders frame by frame with parallel browsers, BeginFrame capture, static-frame reuse and parallel audio mixing to `<part>/video.mp4`. `--draft` is 30 fps 1x ultrafast; `--hw` enables a detected GPU encoder. A chunk where BeginFrame draws nothing is redrawn with screenshots, with a warning; `--no-beginframe` (or `PV_BEGINFRAME=0`) captures with screenshots from the start. A browser that finishes no frame for 60 s fails the render with the frame, chunk and capture mode. |
| `browse [url]` | Opens Chrome with the video profile for one-time sign-in; saves sign-in state when closed. |
| `walk <part>.walk.mjs [--rehearse] [--scale 3] [--headless] [--realtime]` | Runs a walkthrough script in Chrome and records `<part>/video.mp4` at 60 fps with marks in `<part>/video.marks.json`. |
| `live <part>.json` | Reassembles a recorded part from its frames. |
| `crop <part>.json <mark\|W:H:X:Y> <out.mp4> [--pad 8] [--at 1]` | Crops a recorded part to a mark or box with updated `.marks.json` and a preview PNG. |
| `card <out.mp4> <title> [--eyebrow x] [--style <part>.html]` | Renders a chapter title card in the brand's style. |
| `concat <out.mp4> <part.mp4>...` | Joins parts, embeds chapter markers from cards, prints YouTube chapters, and joins the parts' `captions.vtt` into `<out>.vtt`. |
| `check <video.mp4>` | Runs contact sheet, hold scan, judder scan and EBU R128 loudness in parallel. `check <sound.wav>` measures one audio file. |
| `doctor [--fix]` | Checks bun, ffmpeg, hardware encoder, browser codecs, fonts, display, key and sign-ins; `--fix` installs missing system packages. |
