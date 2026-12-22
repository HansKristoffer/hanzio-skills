# Commands

Run `bun "$SKILL/video.ts" <command>` with `SKILL` set to the absolute skill directory. `<part>` is a file name without its extension, such as `film`: `film.html` keeps its audio, chunks and video in `film/`.

| Command | Does |
| --- | --- |
| `init <slug> [--narrated] [--vertical] [--dark]` | Makes `<repo>/.video-build/<slug>/`, kept out of git, with a brief, a working template on a sample product, and `assets/`. |
| `site <url> [--out dir] [--headed]` | Reads a website or signed-in app into the build's `assets/site/`: colours, type, logo, web fonts with `fonts.css`, `brand.json`, pictures of every section, Lottie files. |
| `walk <script>.mjs [--size 1280x720] [--scale 2] [--headless]` | Runs a script in the video profile's browser with `page` and `shot(name, options)`, which saves states of the product into `assets/ui/` beside it. |
| `walk <part>.walk.mjs [--rehearse] [--size 1280x720] [--scale 3] [--headless] [--realtime]` | Records a live part: `<part>/video.mp4` at 60 fps, with marks in `<part>/video.marks.json`. |
| `browse [url]` | Opens Chrome with the video profile for a one-time sign-in, and saves the sign-in when it is closed. |
| `narrate <part>.json [--check] [--say]` | Voices the scenes that changed into `<part>/timing.json` with each word's time, and writes `<part>/captions.vtt`. `--check` transcribes them and prints what was heard wrong. `--say` uses macOS `say` or `espeak-ng`. Env: `VOICE`, `MODEL`, `SPEED`, `LANGUAGE`. |
| `music <out.mp3> --seconds N --prompt "..."` | Generates a music bed, trims a quiet start, measures its beats, prints loudness per second. |
| `beats <audio-file> [--json]` | Measures the beats and bars of a supplied track into `<file>.beats.json`, for `film.beat(n)` and `film.bar(n)`. |
| `sfx --kit <dir>` | Writes the effect kit: `click`, `tick`, `pop`, `whoosh`, `swipe`, `hit`, `shimmer`. No key. |
| `sfx <out.wav> "<description>" [--seconds 0.6]` | Generates one more effect, trimmed and levelled like the kit. |
| `stills <part>.html\|<video>.mp4 [--review \| --at 1,2.5 \| --around 2.3 \| --every 0.5] [--safe tiktok\|reels\|shorts\|title]` | Contact sheets with every tile labelled by its time, plus `lint` for a composition. `--review` picks the moments itself: beats, hand-overs, phone size. |
| `lint <part>.html [--safe ...]` | Checks the layout through time without drawing a frame. |
| `render <part>.html [--draft] [--from s --to s] [--audio-only] [--fps 60] [--scale 2] [--shutter 180] [--workers N] [--preset fast] [--hw] [--no-beginframe]` | Draws the film into `<part>/video.mp4`: 60 fps at 2x scaled down, with motion blur on fast camera moves and hand-overs (`--shutter 0` for none), or `--draft` at 30 fps and 1x, without blur. `--from` and `--to` redraw a stretch of the last render with the same `--fps` and `--scale`. |
| `check <video>.mp4 \| <sound>.wav` | Measures a finished video: rhythm strip, contact sheet, movement, holds, stray frames, judder, loudness. Or one sound. |
| `preview <part>.html [--out path.html]` | Builds a browser player beside the composition, to scrub by hand. |
| `review <video.mp4\|part.html> [--port 4173] [--host 127.0.0.1] [--open] [--out file.html]` | Serves a page where a person marks points and areas on frames. |
| `markers <target> [--json]`, `markers remove <target> <id...> [--all]`, `markers add ...` | Lists the marks with pictures and matched elements, and removes them once fixed. |
| `live <part>.json` | Assembles a recorded part again from its frames. |
| `crop <part>.json <mark\|W:H:X:Y> <out.mp4> [--pad 8] [--at 1]` | Crops a recorded part to a mark or box, with its marks moved along. |
| `card <out.mp4> <title> [--eyebrow x] [--style <part>.html]` | Renders a chapter title card in the style of a composition. |
| `concat <out.mp4> <part.mp4>...` | Joins parts, with chapters from cards, and joins their captions into `<out>.vtt`. |
| `doctor [--fix]` | Checks this machine for everything the skill uses; `--fix` installs what is missing. |
| `set-key < file` | Stores the ElevenLabs key read from stdin. |

## A new machine or a server

Run `doctor` first, and `doctor --fix` to install what is missing. The skill needs `bun`, `ffmpeg` and a browser: Google Chrome, or Playwright's Chromium, which it downloads on first use. It installs its own packages. A server without a display renders and records headless. A product behind a login needs the sign-in made with `browse` on a computer with a screen: copy `~/.cache/product-video/chrome-state.json` from there to the same path.

A render that reports a stuck browser or empty pictures: `--no-beginframe` (or `PV_BEGINFRAME=0`) captures another way.

## The ElevenLabs key

Narration, music and generated effects need one; the effect kit and `--say` do not. `doctor` tells whether a key is there without showing it. The CLI looks in `ELEVENLABS_API_KEY`, Agentgate's shared variables and the skill's private `.env`, in that order.

If it is missing, use the harness's secure secret input (in T3 Code, `request_secret` with file delivery), never the chat or a command line. Store it only with permission: `bun "$SKILL/video.ts" set-key < "$file"` shares it through Agentgate when that is installed, else keeps it in the skill folder. On a 401, check the key's access to that feature: a key may allow narration and not music.
