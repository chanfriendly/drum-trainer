# Drum Trainer

A Rock Band-style rhythm trainer for electronic drum kits, as a native macOS app.
It plays a song's audio while scrolling that song's MIDI drum chart down six
vertical lanes, listens to a real e-kit over CoreMIDI, and scores hit timing in
real time.

**What it is not:** it does not chart from audio unless the player asks (critical
rule 2), it has no light mode, and it is not a general MIDI editor
or a DAW (Practice can add or remove single hits, to put a wrong chart right; that is
all). It is a single-user, local-only practice tool.

Deeper context: `PROGRESS.md` (current state — read first), `CHANGELOG.md`
(what was decided and why), `scripts/eval/README.md` (drum-transcription
measurements and the plan for generating charts from audio).

## Quick reference

```bash
npm install              # first run only
npm run dev              # electron-vite dev — hot reload for renderer, restart for main
npm run type-check       # tsc --noEmit across main, preload, renderer
npm run test             # vitest (pure functions only — see Principles)
npm run test:fixtures    # decode test audio to PCM (needs ffmpeg; test-only)
npm run test:transcribe  # end-to-end pipeline tripwire (needs .venv-adt; ~30s)
npm run eval:songs -- D  # score generated charts against human ones in folder D
npm run eval:sync -- D S # score automatic sync on folder D with seed S (~3 min; see its header)
npm run eval:beats -- D  # score beat finding on a folder of .sng files (seconds)
npm run build            # type-check + compile main/preload/renderer to out/
npm run dist:mac         # build + package an unsigned .dmg into release/
```

`assets/practice-groove/` is the test song: audio rendered from its own chart,
so its true alignment is known (offset 0, scale 1). It is the project's ORACLE —
use it whenever you need to tell "the code is wrong" apart from "that file pair
doesn't line up". Read its README before changing it.

**But it is an optimistic upper bound.** Synthetic isolated hits, no bleed, no
artifacts. A transcriber scoring 51% on it scored 8.7% on real separated drums.
Never report a result measured only on practice-groove as if it generalises;
check a real recording too. See `scripts/eval/README.md`.

**Never build into a folder whose app may be running.** Electron reads its own files as it
goes, so replacing them breaks the open copy. Check `pgrep -fl "Drum Trainer.app"`, and give
each build for the player its own `release/<name>/`.

There is no lint script yet — ESLint is not set up. Don't advertise commands
that don't run; add it and this line changes.

The packaged `.dmg` is unsigned. First launch on any machine needs
`xattr -d com.apple.quarantine "/Applications/Drum Trainer.app"` or a
right-click → Open. That is expected, not a bug.

## Session orientation

Every session, in this order:

1. **Read `PROGRESS.md` first.** It is the current-state document. Everything
   else in this file is stable background; PROGRESS.md is what changed.
2. **Run `npm run type-check` and `npm run test`.** The tests cover the pure
   logic — sync, import parsing, judging, calibration — which is genuinely
   most of the maths. What they cannot cover is feel (see Principles: the oracle
   is hardware). Both must be clean before you start and before you stop.
3. **Pick the top unchecked item in "What's next"** unless the user says
   otherwise. If the top item is blocked, say so rather than silently skipping
   to item two.
4. **Before stopping:** update `PROGRESS.md` (status, done, next, and anything
   that failed), add a `CHANGELOG.md` entry if you decided or discovered
   something a future session would otherwise re-derive, and leave the tree
   type-clean.

## Principles

**The oracle is a real e-kit and the user's ears — not a test suite.**
Timing, latency, and judgment feel cannot be verified by assertion. A test can
prove `judge(-30ms) === "early"`; it cannot prove that a Perfect *feels* like a
Perfect when a human hits a pad. So: pure functions (chart parsing, difficulty,
accuracy/score math, judgment bucketing) get real tests and must be provably
correct; everything touching CoreMIDI, audio sync, or canvas timing gets
validated by cold-launching the app with hardware connected. Never report
timing work as "done" on the strength of a type check. Say what you verified
and what you didn't.

**The audio element is the only clock.** All judging happens in the renderer by
comparing `audioEl.currentTime` (read at the instant a note-on arrives, minus
`latencyOffsetMs`) against chart note times. The backend's `performance.now()`
timestamp travels with the event for diagnostics but is **never** compared to
audio time — the two clocks have no shared origin. Every source of lag (IPC
hop, CoreMIDI buffering, kit-internal delay, audio output latency) is absorbed
by the single calibration offset. When latency looks wrong, fix the offset or
the renderer's clock read. Do not "correct" backend timestamps; that
double-counts the error and desyncs calibration from gameplay.

**Cold-launch to verify anything the main process owns.** Dev-mode reload does
not re-run main-process code reliably. Forced dark theme, protocol
registration, MIDI device open/close, and menu wiring can all look right in the
source and be wrong in the shipped app. If a change touches `src/main/`,
verify it against `npm run build && npm run dist:mac` or at minimum a fresh
`npm run dev`, not a hot reload.

**Verify, don't guess — the failure modes here are silent.** An unmapped MIDI
note, a mis-registered protocol scheme, and a chart parsed from the wrong track
all fail quietly: the app runs, the screen renders, and the scoring is simply
wrong. When you are unsure whether a note is arriving, log it and look. When
unsure whether the chart is right, print the first ten notes and compare
against the MIDI file. Guessing costs a full hardware-validation cycle to
discover.

**Keep work small and reversible.** Commit at each working screen or service,
not at the end of a rebuild. The gameplay loop, judging, and calibration are
mutually entangled — if all three change in one commit and timing feels off,
there is nothing to bisect. One concern per commit; the tree launches at every
commit.

**Document for the next session, not for posterity.** `PROGRESS.md` answers
"what do I do right now"; `CHANGELOG.md` answers "why is it like this".
Neither is a narrative of what you did. A decision reversed later belongs in
the changelog with its reason; a task finished belongs in PROGRESS.md as a
checkbox with a date. If it will not change a future action, do not write it.

**Manage context: logs go to files, not stdout.** Electron main-process output
plus Vite plus the renderer console will flood a session. Route diagnostic
output to `logs/` and read it with `grep`/`tail` rather than streaming
everything back. Never paste a full MIDI event stream into the transcript —
summarize it (count, range, unmapped notes) instead.

## Architecture

Standard Electron three-process split. No framework SDK — everything the Glaze
build got for free is now explicit and lives in this repo.

```
src/
  main/                     # Node — no DOM, no React
    index.ts                # bootstrap: handlers + protocol BEFORE window, dark theme, menu, quit cleanup
    ipc/                    # ipcMain.handle registrations, thin validation, delegate to services
    services/
      midi-service.ts       # CoreMIDI via @julusian/midi — list/open/close, note-on listener
      intake.ts             # what are these files? → import plans, best kind first
      library-service.ts    # import (copy audio + parse chart + difficulty), list, get, delete
      chart.ts, game-chart.ts, sng.ts   # parsers: MIDI, .chart/game .mid, .sng
      details.ts            # artist, title, album, cover: from tags, else the file name
      structure.ts          # beats, bars and section names, from a chart's tempo map
      results-service.ts    # per-song history JSON, newest first
      practice-service.ts   # fastest clean speed per passage
    protocol/
      song-audio.ts         # song-audio:// — streams audio (Range); takes a POST of a finished stem mix
  shared/                   # imported by BOTH main and renderer — keep it pure
    types.ts                # IPC payloads + on-disk shapes; the cross-process contract
    difficulty.ts           # reduceToDifficulty — chart thinning into playable tiers
    upgrade-alignment.ts    # reads drift saved by the July build; without it those songs throw
  preload/
    index.ts                # contextBridge: the ONLY main↔renderer surface
  renderer/
    lib/
      autosync.ts           # chart → recording, automatically, with a verdict (runs in sync.worker.ts)
      alignment.ts          # applying alignments; the older estimator, now only Sync's "try these" list
      prepare-song.ts       # after import: mix stems, sync, save
      coverage.ts           # drums in the recording with nothing to play; feeds the badge
      add-songs.tsx         # the one "Add songs" flow; lives above the router, queues
      sort-songs.ts         # Library order
      play-notes.ts         # which notes the player is asked to hit
      judge.ts, highway.ts  # judging and the lanes, shared by Play and Practice
      song-map.ts           # a song's bars and parts in the recording's time; finds the beat if need be
      practice-loop.ts      # one practice loop as finished audio (made in practice.worker.ts)
      slow-down.ts          # slowing down without changing pitch; takes the sound apart below 70%
      stretch.ts, fft.ts    # what it is built on: slices that never move a drum hit, and a transform
      backing.ts            # the recording minus its drum stem
      drum-voices.ts        # the app's own drum sounds
      use-practice-loop.ts  # plays loops through an <audio> element
      coach.ts              # after each time through: again, faster or easier; Wait for me
      fix-notes.ts          # adding and removing hits by hand
      weak-spots.ts         # which parts of a run to go back to
      drums.ts, settings.ts, audio.ts
    components/             # ui.tsx (buttons, dialogs, toasts), song-strip.tsx, note-grid.tsx
    views/                  # library, gameplay, practice, results, sync, settings, calibration
    router.tsx              # MEMORY history — no URL bar exists, so a URL is pure overhead
```

**Bootstrap order is load-bearing.** `protocol.registerSchemesAsPrivileged`
must run at module scope (before `app.whenReady`), `protocol.handle` and the
IPC handlers must run before the first `BrowserWindow` is created, and
`nativeTheme.themeSource = "dark"` must be set before the window exists or the
first paint flashes light.

**IPC surface** (keep in sync with `src/preload/index.ts`):

| Channel | Direction | Shape |
| --- | --- | --- |
| `midi:listDevices` | invoke | → `{index, name}[]` |
| `midi:openDevice` | invoke | `(index)` → `{ok, index}` |
| `midi:closeDevice` | invoke | → `{ok}` |
| `midi:getOpenDevice` | invoke | → `number \| null` |
| `midi:note` | broadcast | → `{note, velocity, status, timestamp}` |
| `songs:inspect` | invoke | `(paths[])` → `IntakeResult` (plans + problems) |
| `songs:import` | invoke | `(ImportSongInput)` → `{song, warnings, alreadyHere}` |
| `songs:getSyncHints` | invoke | `(id)` → `SyncHints` |
| `songs:adoptMix` | invoke | `(id)` → `SongMeta` (after the mix is POSTed) |
| `songs:list` | invoke | → `SongMeta[]` |
| `songs:get` | invoke | `(id)` → `SongWithChart` |
| `songs:delete` | invoke | `(id)` → `{ok}` |
| `songs:setAlignment` | invoke | `({id, alignment})` → `SongMeta` |
| `songs:setAnalysisAudio` | invoke | `({id, path \| null})` → `SongMeta` |
| `songs:setChart` | invoke | `({id, chart})` → `SongMeta` (the original is kept) |
| `songs:restoreChart` | invoke | `(id)` → `SongMeta` |
| `songs:setStructure` | invoke | `({id, structure})` (bar lines the player corrected) |
| `practice:list` | invoke | `(songId)` → `PracticeMark[]` |
| `practice:save` | invoke | `({songId, mark})` → `PracticeMark[]` |
| `songs:canTranscribe` | invoke | → `boolean` (is the Python toolchain present) |
| `songs:transcribeFromAudio` | invoke | `({audioPaths, drumStemPath})` → `TranscriptionResult` |
| `songs:separateDrums` | invoke | `(id)` → `SongMeta` (its drums attached for sync) |
| `songs:transcribeProgress` | broadcast | → stage string (to the requesting window) |
| `dialog:pickAudio` | invoke | → `string \| null` |
| `dialog:pickSong` | invoke | → `string[]` (files and folders) |
| `results:list` | invoke | `(songId)` → `SongResult[]` |
| `results:save` | invoke | `(input)` → `SongResult` |
| `nav:goto` | broadcast | → path string (menu → route) |

Audio is **not** on this list deliberately — it is served over
`song-audio://audio?id=<id>&file=<name>`. Audio bytes never cross IPC. The one
uploads, a mixed-down `audio.wav` and `backing.wav` (the same without the drums), are
POSTs to the same URL.

**Storage.** Main process, under `app.getPath("userData")`:
`songs/<id>/` holds the copied audio file, `song.json` (metadata +
`chart: {time, midiNote, velocity}[]`, and `structure`: beats and sections, or null),
`practice.json` (fastest clean speed per passage), `chart-original.json` (once the player
has fixed notes), `backing.wav` (the band without drums, if they came apart), `results.json` (`SongResult[]`,
newest first), `cover.jpg` (shrunk album art, if any), `sync-hints.json` (the MIDI's non-drum notes and a game chart's
declared delays, read only by sync), and optionally `analysis.<ext>` — an isolated drum stem that
only Sync's estimator reads (playback always uses the main audio). Renderer, in `localStorage` under `drumTrainer.settings`:
`{midiMapping, hitWindows: {perfectMs, goodMs, edgeMs}, latencyOffsetMs,
selectedDeviceIndex, preferredDifficulty, librarySort}`.

## Conventions

**Charts store raw General MIDI note numbers; lanes are assigned at judge
time.** A chart note is `{time, midiNote, velocity}` — never a lane. The
renderer buckets notes into the six lanes through the user-editable mapping, so
remapping a drum never requires re-importing a song. **Unmapped notes are
excluded from totals entirely** — they are not misses. Scoring an unmapped note
as a miss would punish the player for the app's ignorance of their kit.

**The scoring formulas are tuned values, not incidental code.** Do not
"simplify" them.

- Accuracy = `(perfect·1 + good·0.6 + (early + late)·0.3) / totalNotes × 100`
- Score = base (Perfect 100 / Good 60 / Early|Late 30) × `(1 + combo/25)`

**There are TWO different time corrections. Never merge them.**

- `settings.latencyOffsetMs` — GLOBAL, one value for the whole app, from
  calibration. It models *hardware/IPC lag*: your kit, CoreMIDI, the audio
  output path.
- `song.alignment` — PER SONG. It models *the file pair*: where the chart sits in
  the recording. `{offsetMs, tempoScale}` is a straight line; `warp`, when present,
  REPLACES it with a bending map plus chart ranges to skip. Always go through
  `chartTimeToAudioTime` and `isSkipped`, never the raw fields. Needed because a MIDI
  and a commercial recording have no shared master, and few recordings hold one
  tempo.

Merging them would make calibrating your kit corrupt every song's alignment.

**Automatic sync must be able to say "I'm not sure".** Every import is synced and
then checked (`alignment.check`); untrusted ones are badged **Check sync**. Never change
the trust rule to rescue one song: change it on `npm run eval:sync` over the whole folder,
then confirm once with a seed nobody has used (`scripts/eval/README.md` says which are
spent). A wrong "ready" costs the player far more than an unneeded "check".

**Charts made for a recording are not searched for.** `chartSource: "package"` and
`"transcribed"` are already in the audio's time, so sync starts at offset 0 and only
corrects small lags. Searching moved correct generated charts to wrong beats.

**A practice loop is one finished audio file, and nothing in it is live.** Speed, count-in,
click and the drums the app plays are all rendered into it first. That is what keeps the
audio element the only clock: `currentTime` is real time at any speed, so hit windows and
`latencyOffsetMs` are never scaled. Don't "simplify" this with `playbackRate` or drums
triggered from a timer. Hit times still convert once, in `toLoopTime`.

**Practice never writes a result.** A loop at 60% is not an attempt at the song. It keeps
only `PracticeMark`s. Results feed Practice (`pieces` → "Work on these"), not the reverse.

**A fixed chart keeps its original**, and an imported song is recognised by the original, so
fixing notes never makes the next import a duplicate.

**`@julusian/midi` must stay externalized** in `electron.vite.config.ts` and
listed in electron-builder's `files`/`asarUnpack`. It resolves its prebuilt
binary at runtime relative to its own package directory; bundling it breaks
that lookup. Re-check this after any dependency bump — the failure only shows
up in the packaged app, not in dev. MIDI *parsing* is separate and uses pure-JS
`@tonejs/midi`; no native code there.

**Difficulty tiers are applied on LOAD, never stored.** `song.json` holds one
chart — the full one. `reduceToDifficulty` thins it in the renderer at play
time, so already-imported songs gained tiers with no migration and the
algorithm can change without re-importing anything. A reduced chart is a strict
SUBSET: every surviving note keeps its original time, because alignment and
judging both assume chart times are the file's times. Tiers are
RELATIVE to the song, not absolute densities — Medium on a fast song is busier
than Expert on a slow one, exactly as in a rhythm game. The one knob is
`LANE_KEEP`. Scores are recorded per tier and never pooled.

**Gameplay is a raw `<canvas>` on `requestAnimationFrame`.** Do not rebuild the
lanes out of layout components. Every other screen uses the component set in
`renderer/components/ui/`.

**Dark is forced in both processes.** `nativeTheme.themeSource = "dark"` in
main, `.dark` class on the root in the renderer, opaque `#0a0a0f` background.
Not vibrancy — translucent vibrancy washes out to gray. The absence of a theme
toggle is a decision, not a gap.

**`app.getPath` is synchronous in Electron.** The Glaze sources `await` it;
that was a Glaze API difference. Drop the `await` when porting or the path
becomes a Promise in a string position and fails at runtime, not compile time.

## Critical rules

1. **Never compare backend MIDI timestamps to `audioEl.currentTime`.** They
   have no shared origin; latency belongs in the calibration offset.
2. **Never generate chart notes from audio *implicitly*.** Notes come from a file a
   person made: a MIDI or a game chart. A fallback that "helpfully" infers notes
   when a MIDI is missing or unparseable makes every score meaningless and
   nobody can tell — that is what this forbids, and it still does.

   **Explicit transcription is allowed and exists** (`scripts/transcribe/`,
   surfaced as "Guess from audio" when a recording is added without a chart). It is safe only while all three
   hold, so do not erode them: it is **never** a fallback — a failed MIDI
   import stays a failed import; the player **asks** for it and waits; and the
   song is stored `chartSource: "transcribed"` and badged **Generated**
   wherever it appears, because a score against guessed notes is practice, not
   a record. Charting still reads a `.mid`; transcription only produces one.
3. **Never score an unmapped MIDI note as a miss.** Exclude it from totals.
4. **Never bundle `@julusian/midi`.** It breaks only in the packaged app, which
   is the most expensive place to find it.
5. **Never claim timing or MIDI behavior works without a cold launch and real
   hardware.** Type-clean is not verified. Say which one you did.
6. **Never leave `PROGRESS.md` stale at the end of a session.** A stale
   current-state doc is worse than none — the next session trusts it.
