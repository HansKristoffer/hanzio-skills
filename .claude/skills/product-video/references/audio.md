# Audio

Adapted in part from [motion-video-kit](https://github.com/echris6/motion-video-kit) (MIT).

Nobody in this loop hears the film. The mix is therefore placed and levelled by measurement, and you read the result: what `narrate --check` heard, the effects table that `render` prints, `<part>/sound.png`, `<music>.beats.json`, and the loudness `check` reports. Tell the user that the sound was measured and not listened to.

## Narration

`film.json` holds the scenes in order. `narrate film.json --check` voices them into `film/`, with the time of every word, and listens back.

```json
[
  { "id": "why", "text": "Ines booked Friday. Now she needs the week after." },
  { "id": "how", "text": "Open the booking in Harbor, and move it.", "say": "Open the booking in Harber, and move it.", "after": 0.8 }
]
```

- **Write for the ear.** One thought a sentence, the viewer's words, about 150 words a minute. Say what the picture cannot: why it matters, what changed. Name a thing when it appears, as the pictures are timed to these words (`Film.said`, `Film.speak`).
- `text` is what captions show. `say` is another spelling for the voice, when `--check` reports a name heard wrong. `after` is the silence that follows (0.45 s unless set). A scene with `dur` and no `text` is silent.
- A scene is voiced again only when its words or the voice change, so edit freely.
- `VOICE=<id>`, `MODEL`, `SPEED=1.05` and `LANGUAGE=da` choose the voice; try two on one sentence and keep the choice in the brief. `--say` uses the computer's own voice, for a draft without a key.

## Music and beat detection

- **Match the music to the audience, not to "tech launch".** Developer and SaaS launches: confident, modern, 110-125 BPM, tight drums, warm bass, bright plucks. Consumer and home services: warm, acoustic-leaning, about 85 BPM, major key. Finance, health, legal: restrained, piano or soft pads with a steady pulse.
- `bun $SKILL/video.ts music assets/music.mp3 --seconds <film length> --prompt "..."` generates a bed with ElevenLabs Music. It requests 4 s extra, strips a quiet start, cuts to length, prints loudness per second, and automatically writes `assets/music.mp3.beats.json` with BPM, beat timestamps, 4-beat bar timestamps and confidence.
- For any user-supplied or existing track, run `bun $SKILL/video.ts beats assets/music.mp3` to generate `assets/music.mp3.beats.json`.
- A longer track is trimmed to the film and faded out over the last 1.5 s.
- Prompt music as a production brief: genre, tempo, instruments, energy curve, "starts immediately on the first beat, no intro", "clear resolved final hit at <end card time>, then a short ring-out", "instrumental, no vocals". Never name artists or brands.
- Read the loudness by second. Regenerate when the first second is more than about 6 dB under the rest (a slow start), when there is a dip under a key scene, or a fade before the end card.
- Avoid vocals, humming, vinyl crackle, ukulele or whistling stock, trailer hits, EDM drops and anything "epic".
- Declare it in the composition: `Film.create({ music: 'assets/music.mp3', musicGain: -8 })`. Under narration use about `-14`, and the music ducks automatically while someone speaks.
- **Cut on the real pulse.** When `<music>.beats.json` exists beside the declared `music` file, `video.ts` injects it automatically into `window.BEATS` so `film.beat(n)` returns the exact drift-free time of beat `n` and `film.bar(n)` returns 4-beat bar `n`. Place scene cuts and major reveals on `film.bar(n)` and UI punches on `film.beat(n)`. Without a music file yet, pass `{ bpm: 120 }` to `Film.create(...)` for a clean grid.
- **Edit the music to the picture.** `film.dip(from, to, gainDb)` pulls the music down with 60 ms ramps: hold it back (about -8 dB) under the hook so the groove arrives with the product, and cut a dead stop (about -24 dB for 0.3-0.4 s) just before the end-card logo hit.

## Sound effects

**Most place themselves.** A click of `Film.cursor` clicks, and `Film.next` brings a soft whoosh or swipe. Write your own cue near one and yours wins; `sound: false` on the call, or `sounds: false` in `Film.create`, turns them off. Add cues by hand for the few moments that deserve one: a `pop` for something important arriving, a `tick` for a value flipping, one `hit` on the logo.

`bun $SKILL/video.ts sfx --kit <build>/sfx` writes the kit. It is synthesized locally, needs no key, is deterministic on every run, and every sound is balanced against the others:

| Sound | Use it for |
| --- | --- |
| `click` | A pointer click: a clean, matte tactile tap |
| `tick` | A value or status changing: a crisp, subtle haptic tick |
| `pop` | Something appearing: a smooth, rounded tactile pop |
| `whoosh` | A scene transition: silky stereo air that swells, peaks and dissolves |
| `swipe` | A quick move: a light, brisk silk brush for a pan, wipe or slide |
| `hit` | The logo, or the one big moment: a deep, clean studio impact |
| `shimmer` | A success state: a warm, luminous glass chord |

Place a sound with `film.cue(t, 'click')`, where `t` is **the time of the visual event**: the frame the pointer presses, the frame the cut happens, the frame the logo lands. The mix puts the sound's loudest moment on `t`, so a click sounds on the press and a whoosh, which swells first, peaks on the cut. Take `t` from the timeline directly rather than adding manual lead time.

`film.cue(t, sound, gainDb, { pitch, pan, at })`:

- **`gainDb`**: 0 sits in the mix. Effects are levelled against the music (8 dB lower under a voice), so 0 works for most cues in a music-led film. Use -3 to -6 for repeats and small UI sounds in a busy passage, and +3 to +6 to feature one moment. Under narration the voice is the loudest thing in the bed, so start cues at +2 to +4: they land around -9 to -5 dB in the table, where -4 to -6 lands around -11 to -18 dB, lost under the voice.
- **`pitch`** in semitones: step it up across a run of the same sound (for example 0, +2, +4) so repeated events rise cleanly instead of sounding mechanical.
- **`pan`** from -1 (left) to 1 (right), for an event at the side of the frame. Keep it within about 0.6.
- **`at: 'start'`** starts the sound on `t` instead of peaking there.
- `Film.create({ effectsGain: -3 })` moves every effect at once if the user finds them too loud or too quiet.

Rules:

- **Sparse and clean:** a sound belongs to something the viewer sees happen. Motion without a visible event gets none.
- If the music resolves with its own final hit on the logo, leave `hit` out.
- **A sound the kit lacks:** `sfx <build>/sfx/<name>.wav "<description>" --seconds 0.6` generates it with ElevenLabs, trims leading silence, removes rumble and sets it to the kit's level. Describe the source and character ("short paper slide, dry, close, no bass"). Read the printed measurements: `loudest at` should be near 0 for a tap and inside the sound for a swell; high low-frequency energy means rumble, so regenerate with "no bass". `check <sound>` measures any sound file, including one the user supplies.

## Reading the mix

`render` prints one line per cue with its level against the bed under it:

```
effects (13), each with its level against the bed under it; a 0 dB cue is set to sit in the mix:
    4.60s click    -2 dB
    9.80s pop      -6 dB
   16.20s hit      +18 dB (the music is dipped here)
```

- Between about -8 and +6 dB an effect is audible and sits in the mix. Fix any cue labelled "buried" or "stands far out", then run `render --audio-only` and re-read the table. Under narration the label "buried" appears only below -20 dB, so raise any cue under about -10 dB as well.
- `<part>/sound.png` is the mix as a spectrogram: time left to right, pitch upward, loudness as brightness, a green line at each cue and a blue band over each music dip. Verify that each green line lands on its transient, music is present from second 0, the pre-logo dip opens a visible dark gap, and the track does not fade out before the end card.

## Mix and master

`render` mixes narration, music (ducked under voice) and cues in parallel with frame capture, then masters with one gain for the whole film and a peak limiter, so dips and builds survive, to about -14 LUFS integrated for music-led films and -16 LUFS for narrated ones, true peak at or below -1 dBFS. `check` measures the final video.

- Aim for loudness range around 3 LU or more on energetic films; a flat wall of sound reads as stock.
- Measurements cannot judge taste. Offer the user a music-only alternative (`effectsGain: -60`) if they are unsure about the sound effects.

## Captions

`narrate` asks ElevenLabs for each word's time and writes `<part>/captions.vtt`: lines that break after sentences and split long clauses evenly, timed to the voice. `--say` gives no word times, so its captions are estimated from word length; say so when delivering. `live` rewrites the file over the recorded scene lengths, and `concat` joins the parts' files into `<out>.vtt`.

- **Burned in:** `Film.captions(film.tl, Film.voiceCues(), '#captions', { words: true })` shows the same lines in a composition; scene ids (`Film.voiceCues('how', 'result')`) keep only theirs. Each word is a `.caption-word` whose `--spoken` turns from 0 to 1 as the voice says it; style it in the brand's type, for example `.caption-word { opacity: calc(0.45 + 0.55 * var(--spoken)) }`. Vertical social cuts get them burned in, since most play muted.
- **Sidecar:** upload the `.vtt` with the video where the platform takes one (YouTube, LinkedIn, a site's `<track>`). Fix a misheard word in the `.vtt` itself; `concat` reads the file as it is.
