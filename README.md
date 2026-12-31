# Drum Trainer

A Rock Band-style rhythm trainer for electronic drum kits, as a native macOS app.
It plays a song while scrolling that song's drum chart down six lanes, listens to
your kit over CoreMIDI, and scores your timing in real time.

When a part beats you, **Practice** loops it, slows it down without changing the pitch,
takes the drummer out of the recording, and plays the drums you've turned off, so you can
learn it one limb at a time.

---

## Getting started

### What you need

| | |
| --- | --- |
| **An electronic kit** | Connected over USB. Nothing else — no Logic, no DAW, no extra drivers. |
| **A song** | See the next section. |

### What to give it

Best first. The first two need no work from you; the third is a compromise.

| You have | What happens | How good |
| --- | --- | --- |
| **A Clone Hero / YARG song**: its folder, or a `.sng` file | Imported as is | Exact. A person placed every hit against that recording. |
| **The recording + a MIDI of the song** | The app lines them up, following tempo drift and skipping bars the recording doesn't have | As good as the MIDI |
| **Only the recording** | The app guesses the drum part, if you ask it to | Practice material, not a record |

Things that make the second row more reliable:

- **A MIDI of the whole band**, not just the drums. The chords tell one bar from
  the next; drums alone often look the same a bar later.
- **A drum stem** (Logic's Stem Splitter, Fadr, Demucs). Add it along with the
  other files and the app listens to it for syncing. You still hear the real song.
- **The same version of the song.** A MIDI of the album version won't fit a live one.

Sheet music and Guitar Pro files work once exported as MIDI (MuseScore, Guitar
Pro and Sibelius all do this). Scanned or paper music doesn't. Neither do MIDI
files made by audio-to-MIDI services: those contain chords, not drums, and the app
rejects them.

**Guessing a chart from audio** needs a one-time setup, about 2GB of model
tooling, run in this repo:

```bash
/opt/homebrew/bin/python3.11 -m venv .venv-adt
.venv-adt/bin/pip install "git+https://github.com/MZehren/ADTOF" tf_keras demucs
```

It takes about a minute a song. The result is badged **Generated** everywhere,
because some notes will be missing or on the wrong drum. See
[Known issues](#known-issues).

### First run

The app is unsigned, so macOS will refuse it the first time. Right-click the app
→ **Open**, or:

```bash
xattr -d com.apple.quarantine "/Applications/Drum Trainer.app"
```

### 1. Point it at your kit

**Settings** (⌘,) → pick your kit under **MIDI input**.

Then **hit every pad** and watch the **Input monitor**. This is the whole
diagnostic:

- Each hit shows `note N → Lane`. Good — that pad is understood.
- Nothing appears at all → the app isn't receiving. Check the cable and the
  selected device. Don't touch the mapping; it isn't the mapping.
- A hit shows **"unmapped"** → press **Learn** on the lane it belongs to, then
  hit that pad again. Your kit's note now belongs to that lane.

Unmapped notes are *ignored* during play — never counted as misses. You're never
punished for the app not knowing your kit.

### 2. Calibrate (once)

**Settings → Calibrate by tapping.** Tap any pad on every click for ~10 seconds.

Watch the **consistency** number more than the offset. Under ±20ms is tight.
If it says the taps were too inconsistent, run it again — an offset built from
scattered taps is worse than no offset.

This measures you as much as your gear (everyone taps slightly early against a
metronome), which is the point: it's calibrating *your* playing, not the kit's
spec sheet. Redo it if someone else sits down.

### 3. Add songs

**Library → Add songs**, or drop files onto the window. Add a song's audio and MIDI
together. You can add several songs, or a folder of them, in one go.

Songs you already have aren't added twice. Adding one again fills in an album or cover that
an older version of the app didn't keep. You can add more while an import is running, and
use the rest of the app meanwhile.

The app sorts out what each file is, lines the chart up with the recording, and
checks its own answer. If it isn't sure, or part of the song has no notes, and the setup for guessing charts is
installed, it separates the drums and listens again, which takes about a minute. Then one of these is true:

- **No badge.** It's ready to play.
- **Check sync.** The app isn't sure. Hover for the reason, click to fix it.
- **Not synced.** Lining up failed. Click to try again.

Artist, album and cover come from the song's own files, or its file name if they say
nothing. Click a column heading to sort by it.

### 4. Only if it says "Check sync"

1. Press **Start**, **Middle** and **End**. Each plays 12 seconds with a click on
   every charted kick and snare. The clicks should sit on the drums in all three.
2. If they do, press **Sounds right, save**.
3. If not, try the other positions listed, nudge by a beat or bar, or attach a drum
   stem and press **Line it up** again.

If nothing fits, the MIDI is probably for another version of the song. No amount of
nudging fixes that; find a different MIDI.

**Songs added before December 2026** were lined up by an older method that was often
wrong. Open Sync on them and press **Line it up**, or delete and add them again.
Adding again is better for a full-band MIDI, because the app then keeps its chords.

### 5. Play

**Library → Play.** Notes fall toward the hit line; hit the matching pad as they
cross it. Results save automatically.

### 6. Practice the part you can't play

**Library → Practice**, or **Work on these** under a result, which opens on the part that
went worst. Click a part of the song along the top, drag across several, or pull either end.

| Way to work | What it does |
| --- | --- |
| **Loop** | Round and round at 40-100% speed. It can speed up as you get it right and ease off if it falls apart. |
| **Build it up** | Listen, then each limb alone at half speed, then together, then faster, adding one drum at a time. |
| **Wait for me** | No clock. The notes stop until you hit the right pads. |
| **Fix notes** | See below. |

- **Turn off the pads you aren't working on.** The app plays them for you.
- **"No drums"** is the recording without its drummer, and **"Drums only"** is the drummer
  without the band, for when slow vocals get in the way. Songs that came with separate drums,
  or had them separated for syncing, have both already. Others offer to **Separate the drums**,
  which takes about a minute and needs the setup for guessing charts.
- **"Got it"** means nine notes in ten, two thirds of them in time, twice in a row.
- From the drum stool: **hit your crash to start**. At the keyboard: Space starts and stops,
  the arrows change part and speed.
- If the count-in lands on the wrong beat, press **Bars start a beat later** until it's right.
  Only songs whose chart doesn't say where its bars are have that button.

Practice never touches your scores. The strip shows the fastest you've played each part clean.

**When the chart is wrong**, open **Fix notes** on that part. **The real drums** plays what
the drummer did, **The chart** plays what the notes say, and Tab switches between them. Slow
it down, and where they differ, click a note to remove it or an empty spot to add one. **Original
chart** puts everything back.

**Songs added before 30 December 2026** don't have their section names or separate drums.
Add the same files again: nothing is duplicated, and your sync and scores stay.

### If it feels wrong

| Symptom | Likely cause |
| --- | --- |
| Everything reads Early or Late, consistently | Latency offset. Re-calibrate, or nudge it in Settings. |
| Notes don't match what you hear at all | Synced to the wrong bar, or the MIDI is for another version. Open Sync. |
| Fine at first, drifts off later | Synced by the old method. Open Sync and press **Line it up**. |
| A pad does nothing | Unmapped. Settings → Input monitor → Learn. |
| Everything misses regardless | No MIDI device selected, or the wrong one. |

The rule of thumb: **consistent** error is settings, **growing** error is sync.

---

## Known issues

Real limits, measured rather than guessed. None of these are secretly fixed.

### Charts generated by `scripts/transcribe/`

The transcription model is the weakest link in the whole system, and how weak
depends on the song.

- **Some songs come out unusable.** Kate Bush's *Hounds of Love* transcribes as
  **67% toms with zero hi-hats and zero cymbals** — the model collapses on
  productions far outside its training material (1985 Fairlight and gated
  drums). Feeding it the full mix instead of a stem does not rescue it. You will
  hear this within a few bars; there is no fix but a hand-made chart.
- **Hi-hats are under-charted.** ~52% recall at best. Busy hat parts come out
  thinner than the record.
- **One cymbal class.** Crash, ride, splash and open hats all become "crash".
  There is no ride/crash distinction to be had from this model.
- **Cymbals over-trigger on a full mix**, because guitars and vocals put energy
  where cymbals live. `--threshold crash=0.55` roughly halves the false ones;
  the default is already tuned this way in the docs, but it was tuned on **one
  song**, so treat it as a starting point.
- **Phantom notes in intros and breakdowns.** Transcribing a full mix invents
  drums where there are none — one test song charted its first note 19 seconds
  before the drums actually enter. The in-app flow filters these automatically
  using the isolated stem; the script needs `--gate-with <drum stem>`.
- **That filter switches itself off on sparse material.** It decides "no drum is
  sounding here" from stem loudness, and a song of isolated hits with gaps
  between them looks like silence. If filtering would remove more than 40% of
  the chart it is abandoned entirely and the ungated chart is kept, on the
  grounds that deleting most of a song is worse than a few phantom notes. You
  will see a warning when that happens.

### Syncing

- **It will sometimes be a bar off.** In 42 tests on real recordings, with drums-only
  charts altered to be like downloaded ones, 39 were placed right and 2 were wrong with
  no badge. About a third of the right ones still got a badge. Details:
  [`scripts/eval/README.md`](scripts/eval/README.md).
- **It doesn't reliably notice the wrong song.** Given a MIDI of a different song, it
  failed to warn once in those 42 tests, and 6 times in 31 in an older one. If the notes
  look nothing like what you hear, check that the MIDI is for that song.
- **It can't add what the chart leaves out.** A MIDI that is missing a verse gets a badge
  that says where. Find a fuller MIDI, or use "Guess from audio".
- **Your ear can't always settle it.** At an offset a full beat wrong, 87% of preview
  clicks still landed on a real drum in one song. If two positions sound equally
  good, listen to a fill.

### Playing

- **Notes your kit can't send are invisible** — correctly excluded from scoring
  rather than counted as misses, but a chart can put a third of itself on a drum
  you don't have. Real example: a chart with **670 tambourine notes**, which
  replaced the hi-hat pattern in every chorus. Settings lists unmapped notes
  found in your library so you can assign them to a lane.
- **No ride/crash distinction on many charts**, following from the cymbal limit
  above.

### Packaging

- **The `.dmg` is unsigned**, so first launch needs right-click → Open (see
  [First run](#first-run)). Not a bug, and not going to change without an Apple
  developer account.
- **`.mp4` audio is not supported.** Use the formats listed at the top.
- **macOS only.** Nothing here is portable to Windows or Linux as written —
  it's CoreMIDI end to end.

---

## Development

```bash
npm install
npm run dev          # run it
npm run test         # the pure logic (sync, imports, judging, calibration)
npm run type-check
npm run dist:mac     # unsigned .dmg into release/
```

- `npm run midi-sim burst` — plays the part of a kit over the IAC bus, so most of
  the app can be exercised with no hardware. Setup and limits:
  [`scripts/midi-sim.mjs`](scripts/midi-sim.mjs).
- `assets/practice-groove/` — the test song. Its audio is rendered *from its own
  chart*, so its true alignment is known exactly. It's the project's oracle; see
  [its README](assets/practice-groove/README.md).
- `scripts/eval/` — transcription evaluation harness and findings.
- `scripts/transcribe/` — the offline audio→`.mid` script, its setup, and the
  measurements behind every number in [Known issues](#known-issues).

Read [`CLAUDE.md`](CLAUDE.md) before changing anything, and
[`PROGRESS.md`](PROGRESS.md) for current state. The short version: **the oracle
is a real kit and your ears** — the type checker and the tests cover the maths,
but nothing except playing it can tell you a Perfect feels like a Perfect.

---

## License

MIT — see [LICENSE](LICENSE).

`assets/practice-groove/` is original content generated by this repo's scripts
and is covered by the same license. No third-party music is included: the app
takes audio and MIDI you supply yourself, and none is committed here.
