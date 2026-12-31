# Evaluation: syncing, and transcription

## Automatic sync: `npm run eval:sync -- <folder> [seed]` (2026-12-30)

`score-sync.ts` takes real recordings and charts made FROM them, so it knows where every
note belongs. It bends each chart into a MIDI you might download (wrong tempo, drift, 10%
of notes missing, and in most runs bars added, a section added or a section left out), then
asks sync to undo it. It also hands each recording another song's chart. About 3 minutes.

21 songs from the library, final code, two seeds never used before (42 runs), judged on
what the app decides: listen to the recording, and if unsure to the drums alone.

| engine | right place | misplaced, no badge | right place, badged | drumming left empty | wrong song, no badge |
| --- | --- | --- | --- | --- | --- |
| before | 32 | 4 | 10 | 246s | 1 of 42 |
| now | **39** | 2 | 14 | **58s** | 1 of 42 |

"Right place" means 75% of the chart's hits within 50ms of where they belong. Of the 14
badges, 7 are deserved (a section really was left out, and the badge names it), 5 say the
groove fits a bar away, and 2 are false alarms about missing drums on one song.

- **The seeds were new, the songs were not.** All 21 were looked at while designing this,
  so expect somewhat worse on songs never seen. Seeds 1, 2 and 5-9 are spent.
- **It is kinder than real life:** every note was audible to the drum model.
- **Still fails:** three of the 42, all with bars or a section added or left out where the
  neighbouring bars sound alike. Two of the three had no badge.

### What the badge goes by, and why

- **No threshold on the margin separates right from wrong.** Lowering 0.12 to 0.10 cleared
  9 more of 63 songs, but 3 of them were misplaced, and 4 more wrong songs passed.
- **Two listens that agree do.** When the search on the recording and the search on the drums
  alone put 90% of notes in the same place, the place was right. Misplaced charts agreed on
  80% at most. This cleared 9 more of 57 songs and let nothing extra through.
- **A chart with no notes for 10s or more of drumming is doubted.** Only with the drums
  alone: in a full mix it could be the band playing without them. So a gap in the mix makes
  the app separate the drums first.

- **A passage that lands on hits no better than luck is doubted** (`lostPassage`, 30 seconds
  at a time). On 40 songs with known timing, the worst passage of a rightly placed chart
  scored 0.29 or more on 39; moving 45 seconds from the middle dropped it under the limit of
  0.2 in 151 of 200 tries. With it, seed 9 placed all 21 songs, none misplaced without a
  badge, and it never badged a right chart by itself. **It misses** a band that slows down
  and recovers smoothly.

### Game songs (19 `.sng` files, 2026-12-30)

The first real files of this kind. They are used where they are, never searched for. Referee
as below: agreement of the chart's kicks and snares with the drum model's, within 50ms.

- 18 of 19 agree 90-99%, and no other shift within 4 seconds fits better.
- Dancing Mad agrees 72%, worst around 3:20 and 4:00. Unknown whether the chart or the
  model is wrong there.
- The small lag correction earns its place: R U Mine? goes from 83 to 94 with its 28ms.
- **These charts are the best truth we have:** made by people, for that exact recording.

### Slowed-down sound (2026-12-31)

The player's ears: 70% sounds great, 50% "heavily artifacted" (Brianstorm, Date with the Night).
What measures the same way is **repeating**: the highs of each 12ms, compared with what comes
8-35ms later, on six 16-second passages. Lower is better; the recordings themselves are 0.36-0.50.

| | Repeating at 50% | Attacks | Hits within 5ms |
| --- | --- | --- | --- |
| Slices only (before) | 0.63-0.69 | as recorded | 74-100% |
| **Taken apart (now, below 70%)** | **0.41-0.55** | as recorded | 75-92% |
| `rubberband -3`, for reference | 0.40-0.57 | 3-5 dB softer | 63-93% |

(Five real songs; practice-groove is silent between hits and flatters everything.) Slices at 70%
measure 0.53-0.60, so that is about where it stops being heard. Drums alone at 50% went from
0.34-0.65 to 0.25-0.47.

- **Don't judge a stretcher by how closely its spectrum matches the recording.** That prefers
  slices, which are pieces of the recording, over methods that sound better.
- **Lows are kept out of the vocoder, split at 260 Hz.** At 180 the kick on R U Mine? lost 8 dB
  of its low attack.
- `tests/practice-loop.test.ts` holds the same measure on noise, so this can't slip back.

**Then the player heard that build:** drums alone good, the full Brianstorm rough. Repeating had
missed it. What shows it is **roughness**: how hard the loudness of each pitch range (250-6300 Hz)
shakes 25-130 times a second, against the recording. Four 10-second passages of Brianstorm, three
of Date with the Night, all at 50%:

| | Roughness, Brianstorm / Date | Attacks | Repeating |
| --- | --- | --- | --- |
| Whole mix taken apart (that build) | +1.0 / +1.0 dB | as recorded | 0.43 / 0.40 |
| **Drums and band slowed apart (now)** | **-1.7 / -1.2 dB** | as recorded | 0.50 / 0.46 |
| **No separate drums (now)** | **+0.2 / +0.2 dB** | up to 1 dB sharper | 0.50 / 0.46 |
| `rubberband -3`, for reference | -1.7 / -1.4 dB | 3 dB softer | 0.47 / 0.40 |

- **It doesn't rank the two songs as the player did** (+1.0 on both). What does is how much of the
  band counts as ringing: 29-39% on Brianstorm, 27-73% on Date with the Night.
- Holding everything, hits included, is smoothest of all (-2.8 dB) and costs 3.7 dB of attack.
- A window of 2048 beats 4096 for a band by about 1 dB; twice the overlap adds nothing.

### Finding the beat from the notes: `npm run eval:beats -- <folder of .sng>`

Practice cuts loops on bars. Game charts and most MIDIs say where those are; guessed charts
and songs added before 2026-12-30 don't, so `findBeats` works it out. Scored against the same
19 charts' own beats: **beat right on 15, bar line on 12**. Two of the 15 count half as fast.
The misses are 505, Dancing Mad, Killing in the Name and Know Your Enemy.

Trying six tempos and keeping the one whose quarter-beats the notes fall on took the beat from
11 to 15: spacing alone mistakes three eighths for a beat. The bar line stays a guess, so
Practice has a button to move it.

### A full-band MIDI (Bohemian Rhapsody, 2026-12-30)

The only original one tried so far, on the "Official Video Remastered" audio. Agreement 60%.
Verses and the rock section fit; from about 3:07 to 3:46 (the opera) it runs around 2
seconds out. The MIDI's chords match the recording at 0.5 elsewhere and at 0 there, at any
timing, so they can't be used to repair it. Now badged, with the times.

### Commercial recordings with downloaded MIDIs (10 songs)

No exact truth exists here. The referee is the drum model's own transcription, which no
sync used: F1 on kick and snare at ±50ms. The MIDIs were rebuilt from the library, so
**drums only**; the originals may do better. The badge is what the packaged app showed.

| song | July | before | now | badge now |
| --- | --- | --- | --- | --- |
| Burning Down the House | 52 | 63 | **81** | Check sync: a bar away |
| Holiday in Cambodia | 37 | 40 | **51** | Check sync: a bar away |
| I Wanna Be Your Lover | 47 | 41 | **54** | Check sync: 2:54 to 5:33 missing |
| Goodbye Earl | 63 | 65 | 68 | none |
| Back To Black | 58 | 66 | 66 | none |
| D Is for Dangerous | 80 | 80 | 80 | none |
| How Far We've Come | 71 | 71 | 71 | none |
| Hypnotize | 74 | 74 | 74 | Check sync: a bar away |
| Road to Nowhere | 86 | 85 | 85 | Check sync: 1:33 to 1:59 missing |
| Footloose | 18 (never synced) | 96 | 93 | Check sync: a bar away |

- Six badges, down from eight. Two name drums the chart doesn't have; no sync can fix those.
- Burning Down the House and Holiday in Cambodia no longer leave passages empty.
- **An earlier version of this table was wrong:** "188 bpm" for Footloose and "22% faster"
  for Burning Down the House came from measuring tempo across cut bars. They are 174 and 103.

### Older measurements, of the previous engine (2026-12-29)

**These can't be repeated: the code that made them was never committed.** "Landed" means at
least 75% of chart notes within 50ms of a real hit of the same drum.

### Real recordings (31 songs, drums-only MIDI)

Random 60-second excerpts from STAR Drums (Zenodo 15690078): real bands and singers,
with the drums re-played from a known chart, which is what makes the truth exact.

| listening to | landed | trusted | trusted but wrong | wrong song trusted |
| --- | --- | --- | --- | --- |
| the recording | 30 | 29 | 1 (a bar off) | **6** |
| the recording + a stem separated by htdemucs | 31 | 28 | 0 | 4 |
| the recording, old aligner | 17 | 14 | 1 | not counted |

Notes that landed are typically 8ms from the truth. The last column is the known weak
spot: a MIDI of a different song often goes unnoticed.

### Real drummers, synthesized band (24 held-out songs)

From the Groove MIDI Dataset (Google Magenta): full songs with sloppier, more human
drumming than above, under a deliberately loud band.

| what you supply | landed | trusted | trusted but wrong | wrong song trusted |
| --- | --- | --- | --- | --- |
| recording + full-band MIDI | 24 | 24 | 0 | 2 |
| recording + stem separated by htdemucs + drums-only MIDI | 24 | 20 | 0 | 2 |
| recording + drums-only MIDI | 23 | 14 | 1 | 1 |
| old aligner, recording + drums-only MIDI | 4 | 1 | not counted | not counted |

The full-band row is optimistic: the synthesized band plays exactly the MIDI's chords.

Game charts and generated charts are checked in place, not searched for
(`checkInPlace`). On the Groove songs, a declared 250ms delay was applied the right
way round in 8 of 8, a 25ms lag was found to within 9ms in 7 of 8, and 0 of 24 wrong
songs passed.

## Scoring generated charts: `npm run eval:songs -- <folder>`

Put `Song.mp3` and a human `Song.mid` side by side. Each song is transcribed as the
app would, and compared with the human chart after `autoSync` has placed it.

**This replaces the ~44% below, which measured the ruler as much as the model.** That
number placed each human chart with a straight line. Grading a PERFECT transcription
(the true hits) at ±25ms:

| | old method | this command |
| --- | --- | --- |
| 31 real recordings | 56% | 86% |
| 24 Groove songs | 32% | 70% |

The gap below 100 is the human chart itself: dropped, misnamed and nudged notes. So:

- 44% is not evidence the model is that bad, nor that it is good. It needs re-running.
- Compare scores with a ceiling of 70-86, not with 100.
- "Footloose 9%" was an alignment failure. It scores 87 now.

### Results (2026-12-30, the ten songs above)

| song | ±25ms | ±50ms | kick | snare | hi-hat | tom | crash |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Footloose | 87 | 87 | 96 | 96 | 79 | 64 | 0 |
| D Is for Dangerous | 81 | 81 | 89 | 68 | 82 | 33 | 65 |
| Hypnotize | 79 | 80 | 58 | 97 | 83 | - | - |
| Back To Black | 59 | 66 | 70 | 0 | 65 | - | - |
| Goodbye Earl | 48 | 48 | 52 | 71 | 42 | 28 | 12 |
| How Far We've Come | 37 | 37 | 51 | 54 | 23 | 2 | 15 |
| *placement in doubt:* Road to Nowhere | 57 | 61 | 82 | 65 | 16 | 3 | 0 |
| *in doubt:* I Wanna Be Your Lover | 50 | 50 | 35 | 46 | 58 | 0 | 0 |
| *in doubt:* Burning Down the House | 48 | 48 | 65 | 49 | 52 | 12 | 0 |
| *in doubt:* Holiday in Cambodia | 47 | 47 | 26 | 57 | 57 | 0 | 12 |

The command's own mean covers trusted songs only, and from the mix alone that was one
song, so ignore it. The four songs where both aligners agree average **61**; adding
Footloose and Back To Black gives **65**, but those two were accepted partly BECAUSE the
model agrees, so that number is flattered. Not comparable with the old 44%.

±25 and ±50 barely differ, so when the model hears a drum it times it well. It loses
points on toms, crashes and busy hi-hats. Back To Black's snare is 0 because that MIDI
has no snare notes the default mapping knows.

---

# Transcription evaluation harness

Answers one question: **how good would audio transcription have to get before it
could replace a MIDI chart?** The app charts from MIDI and never from audio —
that rule doesn't change. This measures what the alternative would cost.

```bash
# reference notes from a MIDI file
node scripts/eval/dump-notes.mjs assets/practice-groove/practice-groove.mid /tmp/ref.json

# evaluate the built-in baseline transcriber against it
python3 scripts/eval/transcribe_eval.py \
  --audio assets/practice-groove/practice-groove.flac \
  --reference /tmp/ref.json --plot /tmp/timing.png

# evaluate someone else's transcription instead
python3 scripts/eval/transcribe_eval.py --audio a.mp3 --reference ref.json \
  --candidate their-output.json          # [{"time": 1.23, "drum": "snare"}, …]

# a real recording, whose alignment is only estimated
python3 scripts/eval/transcribe_eval.py --audio song.mp3 --reference ref.json \
  --offset-ms 3383 --tempo-scale 0.99711 --confounded
```

Needs `numpy`, `scipy`, `ffmpeg` (test-only — the app itself needs none of them).

**The harness is the durable part.** The bundled transcriber is a deliberate
floor: spectral flux onsets + band-energy classification, no downloads, no
PyTorch. A real ADT model swaps in behind `--candidate`; the floor is what it
has to beat, and by how much.

## What can and cannot be measured

**Practice Groove is the only clean evaluation.** Its alignment is known exactly
(offset 0, scale 1), so a miss is a transcription failure and nothing else. It's
also an *optimistic upper bound*: synthetic, isolated drums, nothing masking
anything. A transcriber that can't do well here has no chance on a record.

**A real recording cannot be cleanly evaluated.** Its true alignment is unknown
(auto-align is ambiguous by whole bars), so a low score may be misalignment
rather than mis-transcription — and the number can't tell you which. Pass
`--confounded` and read it qualitatively.

## Findings (2026-07-17, baseline transcriber)

### It caught a bug in itself, twice

First run: mean timing error **−31.7ms with a stdev of 4.8ms**. A bias that
constant is never transcription error — it's framing. Same trap as `FRAME_LEAD`
in `src/renderer/lib/alignment.ts`: an STFT frame starting at `p*HOP` is centered
half a window later, so onsets are reported ~29ms early. Then the correction went
in with the **wrong sign**, doubling the error to −60ms and collapsing F1 to
~0 — which is how the sign got caught. Corrected: mean **−2.9ms**, stdev 3.8ms.

Worth internalising: *a tight stdev around a non-zero mean is a systematic bug,
not noise.* The number to look at is the spread, not the average.

### Timing is not the bottleneck — classification is

Practice Groove, after the fix:

| tolerance | total F1 |
| --- | --- |
| ±25ms (the app's Perfect window) | **51.3%** |
| ±50ms (research standard) | **51.6%** |

The gap is **0.3 points**, and 99.3% of matched onsets land inside ±25ms. Once
framing is right, onset timing on clean audio is a solved problem. Everything
lost is lost to naming the drum, not placing it.

Per lane, the failures are lopsided:

| lane | F1 @±25ms | note |
| --- | --- | --- |
| kick | 80.0% | the easy case — owns a frequency band |
| crash | 72.7% | only 5 in the chart; small sample |
| hihat | 64.2% | |
| ride | **3.5%** | 1 of 56. Called a hi-hat 40 times. |
| snare | **0%** | the floor's rules never fire on this kit |
| tom | **0%** | called a snare 10 times |

`ride → hihat ×40` is the predicted cymbal confusion, arriving exactly as
expected.

### On a real mix it falls apart, and in an informative way

Queen (confounded — read qualitatively): **17.8% F1 @±25ms, 28.6% @±50ms**.

The interesting part isn't the low score, it's *what* it invents. The chart
contains **zero** crashes, rides and toms. The baseline reported **402 crashes,
248 rides, 13 toms** — 663 notes hallucinated out of nothing. In a full mix,
guitar, bass and vocals put energy in the same bands the classifier reads as
cymbals. Isolated drums never told us that; the real record did in one run.

Also note timing stdev jumps from 3.8ms → **25.2ms**, and the ±25/±50 gap
reopens (17.8 → 28.6). Some of that is genuine onset ambiguity in a dense mix,
some is the confounded alignment. The harness cannot separate them — that's the
honest limit of a confounded evaluation.

### Conclusion

Audio transcription is nowhere near replacing a MIDI chart, and the reason is
specific: **not timing — classification, especially cymbals, and catastrophic
false positives once other instruments are in the mix.** Source separation
(Demucs) before transcription would attack exactly the failure the Queen run
exposes. That's the experiment this harness now makes cheap to run.

## Findings on REAL audio (2026-07-18) — these supersede the synthetic ones

The numbers above are from **synthetic** isolated drums. On real audio they do
not hold, and the gap is the single most important thing in this document.

Measured on **Taylor Swift – Red**: a genuine 1,944-note drum chart (ground
truth) against a **Fadr-separated isolated drum stem**.

```bash
python3 scripts/eval/transcribe_eval.py \
  --audio "Drums - Taylor Swift - Red (Lyrics).mp3" \
  --reference ts-ref.json --auto-align
```

### 1. Isolated stems are a large win — for ALIGNMENT

| Aligned against | Lock | Offset | Tempo scale |
| --- | --- | --- | --- |
| Full mix | **0.65** (weak) | −1.969s | 0.984 |
| Isolated drum stem | **3.04** (confident) | −1.501s | 0.984 |

Same tempo recovered, **4.7× the lock strength**, and the offsets differ by half
a second — the full-mix answer was drifting on non-drum onsets. Letting Sync
analyse a drum stem instead of the mix is cheap and clearly worth doing.

(`--auto-align` was added for this: it finds offset/tempo itself rather than
trusting a stored value, and reports the lock so a weak result announces itself.)

### 2. The baseline transcriber is not viable — and fails in one specific way

| | ±25ms | ±50ms |
| --- | --- | --- |
| Overall F1 | **8.7%** | 14.4% |

Against 51% on the synthetic oracle. The confusion matrix says why:

- kick → **crash ×122**, ride ×50, *kick ×12*
- snare → crash ×85, ride ×29, **snare ×1**
- predicted **393 crashes** where 29 exist; **168 rides where there are none**

It calls almost everything a cymbal. Real drum audio — ringing cymbals, overhead
bleed, mp3 and separation artifacts — has high-frequency energy everywhere, so a
`high-frequency ⇒ cymbal` rule fires on nearly every onset. The synthetic oracle
had clean isolated hits and never exposed this.

Timing held up far better than classification, as always: 60% of matches inside
±25ms, mean error +13ms.

**Conclusion: hand-tuned band-energy classification is structurally wrong, not
under-tuned.** Do not try to fix it by moving thresholds.

## Findings (2026-07-18, evening) — a pretrained model clears the bar

Before building the separation pipeline below, the cheaper experiment was run:
swap a pretrained ADT model in behind `--candidate` — the interface this
harness was built around. **ADTOF** (CRNN trained on crowdsourced rhythm-game
drum charts; 5-class vocabulary kick/snare/tom/hihat/cymbal) via
`scripts/transcribe/adtof_transcribe.py`:

| audio | tol | baseline | ADTOF |
| --- | --- | --- | --- |
| TS – Red, real Fadr drum stem (auto-align, lock 3.04) | ±25ms | 8.7% | **66.4%** |
| TS – Red, real Fadr drum stem | ±50ms | 14.4% | **70.4%** |
| practice-groove (oracle) | ±25ms | 51.3% | 55.4% |

Per lane on the real stem @±25ms: kick **88.5%**, snare **78.8%**, hihat 47.4%
(recall 34% but precision 77% — it under-charts hats rather than inventing
them), tom 28.4% (over-triggers), crash 53.5%. Timing: mean −5.4ms, stdev
11.1ms, **94.3% of matches inside ±25ms**. The ~10ms early bias is constant, so
per-song Sync alignment absorbs it.

Two readings of the synthetic-vs-real gap flipping direction (8.7%→66.4% real,
51%→55% synthetic): the learned model barely improves on synthetic audio
because the oracle's rendered kit is out-of-domain for it — practice-groove is
an optimistic bound for hand-tuned DSP but a mildly *pessimistic* one for
models trained on records. Both songs must still be reported together.

### Feed the model the FULL MIX (2026-07-19)

The obvious follow-up — "separation artifacts must be what confuses it, so give
it the cleanest possible input" — is **backwards**, and the harness said so in
one run. ADTOF was trained on full mixes, and separation *removes* quiet
hi-hats before the model sees them. Red, against its real human chart, both
sides at the same established alignment (−1501ms / 0.984), so alignment is not
a confound:

| | drum stem | full mix |
| --- | --- | --- |
| Overall F1 @±25ms | 66.4% | **70.3%** |
| hi-hat F1 / recall | 47.4% / 34.3% | **61.5% / 51.7%** |
| crash precision | 45.2% | 23.2% |
| inside ±25ms | 94.3% | 96.1% |

Recall rises 61.3% → 71.4% while precision slips 72.4% → 69.3%: it finds 101
more real hi-hats and invents more crashes (95 predicted, 29 exist), because
guitar and vocals put energy where cymbals live. Worth taking — a chart missing
a third of its hats feels empty, whereas extra crashes are wrong notes in one
lane.

**This does NOT change where alignment should look.** Transcription and
alignment want opposite inputs and both are measured: the stem locks 3.04 vs
0.65 on the mix. Transcribe the mix, align the stem.

**Caveat: n=1 for the quantitative claim.** Red is the only pair here with a
human ground-truth chart. Two other songs were transcribed both ways and their
class distributions barely moved — and one of them (*Hounds of Love*) stays
collapsed at 67% toms / zero hats / zero cymbals from the mix, so full-mix
input is an improvement, not a rescue.

**Consequence: the separation pipeline is demoted from plan to fallback.** It
would now have to beat 66.4%, not 8.7%, to justify PyTorch + model downloads —
and per-stem onset detection carries a risk the original plan understated:
separated stems bleed, so "is this snare-stem onset a snare or hat bleed?" is
classification re-imported as thresholding. The measured case for revisiting it
is hi-hat recall. See `scripts/transcribe/README.md` for usage and limits.

## Findings on TEN human-charted songs (2026-07-19) — Red was optimistic

> **Do not quote these numbers.** The alignment they rest on was wrong too often; see
> `npm run eval:songs` at the top.

n went from 1 to 11. The user supplied ten songs with genuine human drum MIDIs
(Talking Heads, Prince, Biggie, Dead Kennedys, Kenny Loggins, Dixie Chicks,
Amy Winehouse, Matchbox 20, others) plus their recordings. Each was run through
the full app pipeline (demucs → ADTOF on the mix → gate → crash 0.55) and scored
against its human chart at ±25ms, with alignment taken from the renderer's
estimator (best of its bar/beat candidates — i.e. what a human picks in Sync).
Red is the control: it reproduces **66%** here against its independently-pinned
70.3%, the ~4pt gap being best-discrete-candidate vs the exact pin.

| song | F1 | kick | snare | hihat |
| --- | --- | --- | --- | --- |
| DIsForDangerous | 78.3% | 86 | 63 | 82 |
| Hypnotize | 73.1% | 41 | 80 | 87 |
| BackToBlack | 54.4% | 68 | 0 | 57 |
| GoodbyeEarl | 48.0% | 53 | 75 | 40 |
| howfarwevecome | 44.8% | 45 | 59 | 45 |
| BurningDownTheHouse | 44.6% | 59 | 51 | 46 |
| RoadToNowhere | 38.2% | 33 | 49 | 21 |
| IWannaBeYourLover | 30.8% | 22 | 31 | 34 |
| HolidayInCambodia | 23.2% | 14 | 8 | 37 |
| Footloose | 9.0% | 10 | 8 | 11 |
| **mean** | **44.4%** | 43 | 42 | 46 | (median 44.8%)

**The headline: the real-world mean is ~44%, not the ~70% one song suggested.**
Red was an easy case, and reporting it alone overstated the pipeline by ~25
points — exactly the generalisation trap this directory keeps warning about,
caught only by getting more ground truth. The number is a slight *under*estimate
(discrete-candidate alignment costs ~4pts, per the control), so true best-aligned
quality is closer to ~48%; it does not reach 70%.

The variance is the real story: **9% to 78%.** The pipeline is genuinely usable
on some songs (DIsForDangerous, Hypnotize) and near-useless on others (Footloose,
Holiday in Cambodia) — and note counts are sane even on the failures (Footloose:
1265 ref vs 1415 transcribed), so it is mis-transcription, not an empty result.
This reinforces "listen before trusting a chart" far more than a single number
would. crash F1 is ~0 on most songs, the expected single-cymbal-class limit.

**Do NOT re-tune thresholds on these ten.** That is the same overfitting, one
level up. The value here is the honest aggregate and the per-song spread, not a
new knob setting.

### Two measurement gotchas, so this is cheap to redo

Building this measurement surfaced two traps — both cost real time and would bite
anyone re-running it:

1. **The reference JSON must carry `bpm`.** `analyzeAlignment` needs the beat
   length to enumerate bar/beat candidates; without it you get a single seed
   candidate and the true alignment is usually not in the set. `dump-notes.mjs`
   includes bpm; a hand-built ref may not. (This is what made the first control
   read 57% instead of 66% — a broken control, not a broken pipeline.)
2. **demucs stems are NOT sample-aligned to the mix** (~23ms offset measured),
   unlike Fadr's. The transcription is in mix time, so alignment for scoring must
   be computed against the **mix**, not the demucs stem. Aligning on the demucs
   stem injects that offset into every match and deflates F1.

Also note: `transcribe_eval.py --auto-align` uses this directory's OWN aligner,
which predates the renderer's phase-lock fix and is materially worse. Its F1 is
dominated by alignment luck (the raw batch scored the same songs 7–78% with wild
swings). For a trustworthy number, align with the renderer estimator and score
note-vs-note. A proper multi-song harness that does this end-to-end is worth
building now that ground-truth pairs exist — see PROGRESS.

## The superseded plan: stop classifying, separate instead

> **Superseded 2026-07-18** by the ADTOF result above — kept because its
> reasoning explains what a fallback would need to fix (hi-hat recall) and
> what it must beat (66.4%, not 8.7%).

Classification is the broken half; onset detection is the solved half. So remove
the need to classify:

```
song → drum stem (Fadr/Demucs — already works)
     → per-instrument stems (kick / snare / toms / hats / cymbals)
     → onset detection on EACH stem   ← the part measured at 99.3% within ±25ms
     → .mid
```

Each lane becomes its own onset-detection problem, which is the thing that
already works. Demucs-derived models exist for drum sub-separation.

**Constraints that shape this:**

- It needs PyTorch and model weights (GBs), so it is an **offline script**, not
  app code. It emits a `.mid` the user imports normally — the app's "MIDI only,
  never infer from audio" rule is not being relaxed.
- The user has a Jetson Orin, which is a better host than the laptop.
- **Expect kick and snare to get good; cymbal articulation (crash vs ride vs open
  hat) to stay hard.** Consider shipping graceful degradation: a 3-lane chart
  (kick / snare / everything-else) that is 85% right is better practice material
  than a 6-lane chart that is 40% right.

**Measure before believing.** This harness exists for exactly that, and it has
now twice contradicted an assumption that felt safe. Run any new pipeline
against BOTH practice-groove (clean, known truth) and the Taylor Swift stem
(real, ground truth), and report both — the gap between them is the finding.

## Where sheet music fits

Digital scores (MusicXML, Guitar Pro, MuseScore) export to MIDI directly, so
they're a **source of MIDI, not a new input type** — useful because tabs exist
for songs with no standalone `.mid`, and needing zero app code. Scanned/paper
notation needs OMR, which is weakest exactly on percussion (x noteheads, stem
direction for hands vs feet).

Either way, sheet music **does not solve alignment**: it's in musical time
(bar 34, beat 2) and has no idea the recording sags to 109.68bpm. It lands you
where you already are — correct notes, unknown alignment — and still needs Sync.

The two sources fail in opposite directions, which is what makes them
complementary:

| | notes (what) | times (when) |
| --- | --- | --- |
| sheet music / MIDI | human-accurate | musical time only |
| audio transcription | weak, esp. cymbals | correct by construction |

Take the notes from the symbolic source and the times from the audio, and that's
**score-to-audio alignment** — a far more mature problem than drum
transcription. The concrete upgrade is DTW instead of the current linear
`offset + tempoScale`: a nonlinear time map handles rubato and drift natively,
and would eat the ~82ms bow the linear model leaves in the middle of the Queen
pair (its tempo isn't merely different, it isn't constant). Banded DTW over
~17k onset frames is fast in numpy. Worth doing regardless of where the notes
come from.
