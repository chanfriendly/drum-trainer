#!/usr/bin/env python3
"""Multi-song drum-transcription accuracy harness.

Point it at a folder of {audio, human-drum-`.mid`} pairs; it runs each through
the full app pipeline (demucs -> ADTOF on the mix -> gate -> crash 0.55), aligns
the human chart to the recording the way the app does, scores the transcription
note-against-note, and reports per-song and mean F1.

    .venv-adt/bin/python scripts/eval/accuracy_harness.py PAIRS_DIR

WHY THIS EXISTS (and why it is committed, not scratch)
A single song is a trap: Red alone read 70% F1 and implied the pipeline was good;
across ten human-charted songs the mean is ~44% (range 9-78%). The spread IS the
finding — some charts are usable, others near-useless, and only ground truth on
many songs tells them apart. So this is built to be re-run every time a new pair
is added, sharpening the picture each time. See scripts/eval/README.md.

THE METHOD, and the two gotchas it encodes (both cost real time in the scratch
version that preceded it):

  1. Align with the RENDERER's estimator, not `transcribe_eval.py --auto-align`.
     That flag is an older aligner from before the phase-lock fix; its F1 is
     dominated by alignment luck. This calls `analyzeAlignment` (the shipping
     code) via align_bridge.ts and takes its best bar/beat candidate — i.e. the
     alignment a human would pick in Sync.

  2. Align against the MIX, never a demucs stem. demucs stems carry a ~23ms
     offset relative to the mix; the transcription is in mix time, so aligning
     on the stem injects that offset into every match and deflates F1.

  And a rule, not a gotcha: DO NOT re-tune thresholds against these songs. That
  is the same overfitting the whole directory warns about, one level up. This
  measures; it does not tune.

PAIRING. Two accepted layouts:
  * subdirectory per song (preferred, unambiguous):
        PAIRS_DIR/Footloose/<anything>.mid  +  <anything>.mp3
    the song's name is the folder name, and free-form filenames are fine.
  * flat folder, paired by shared basename:
        PAIRS_DIR/Footloose.mid  +  PAIRS_DIR/Footloose.mp3
A song missing either half, or carrying two of a kind, is skipped with a warning
rather than guessed at — a silently mis-paired song is a wrong number that looks
right.
"""

import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile

# Reuse the scoring the single-song harness already got right: Hungarian
# note-vs-note matching, per-lane report, GM->lane mapping. Building a second
# copy would be a place for the two to silently disagree.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from transcribe_eval import LANES, evaluate, load_notes  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))

AUDIO_EXTS = (".mp3", ".flac", ".wav", ".m4a", ".ogg", ".aac", ".aiff", ".aif")
MIDI_EXTS = (".mid", ".midi")


# ── pairing ──────────────────────────────────────────────────────────
def _one(files, exts, where):
    """The single file in `files` whose extension is in `exts`, or None.

    Returns None on zero OR more than one match — both are ambiguous, and a
    harness that guesses which of two MIDIs is the human chart is a harness that
    reports the wrong song's score without saying so.
    """
    hits = [f for f in files if f.lower().endswith(exts)]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        print(f"  skip {where}: {len(hits)} files match {exts} (expected 1)", file=sys.stderr)
    return None


def discover_pairs(pairs_dir):
    """Yield (name, audio_path, midi_path). Subdir-per-song first, then flat."""
    entries = sorted(os.listdir(pairs_dir))
    subdirs = [e for e in entries if os.path.isdir(os.path.join(pairs_dir, e))]

    found = []
    for sub in subdirs:
        d = os.path.join(pairs_dir, sub)
        files = os.listdir(d)
        audio = _one(files, AUDIO_EXTS, sub)
        midi = _one(files, MIDI_EXTS, sub)
        if audio and midi:
            found.append((sub, os.path.join(d, audio), os.path.join(d, midi)))
        elif audio or midi:
            print(f"  skip {sub}: has {'audio' if audio else 'MIDI'} but not the other",
                  file=sys.stderr)

    # Flat pairs by shared basename, for quick one-off checks (e.g. the oracle).
    by_stem = {}
    for e in entries:
        p = os.path.join(pairs_dir, e)
        if os.path.isfile(p):
            stem, ext = os.path.splitext(e)
            by_stem.setdefault(stem, {})[ext.lower()] = p
    for stem, exts in sorted(by_stem.items()):
        audio = next((exts[x] for x in AUDIO_EXTS if x in exts), None)
        midi = next((exts[x] for x in MIDI_EXTS if x in exts), None)
        if audio and midi:
            found.append((stem, audio, midi))

    return found


# ── one song ─────────────────────────────────────────────────────────
def total_f1(report):
    """Overall precision/recall/F1 from the per-lane report."""
    tp = sum(report[l]["tp"] for l in LANES)
    fp = sum(report[l]["fp"] for l in LANES)
    fn = sum(report[l]["fn"] for l in LANES)
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * p * r / (p + r) if p + r else 0.0
    return p, r, f1


def dump_reference(midi_path, out_json):
    """MIDI drum track -> notes JSON (with bpm — align_bridge requires it)."""
    subprocess.run(
        ["node", os.path.join(HERE, "dump-notes.mjs"), midi_path, out_json],
        cwd=REPO_ROOT, check=True, capture_output=True, text=True,
    )


def transcribe(audio_path, outdir, no_separate):
    """Run the full app pipeline; return the candidate-notes JSON path."""
    cmd = [sys.executable, os.path.join(REPO_ROOT, "scripts", "transcribe", "chart_from_audio.py"),
           audio_path, outdir]
    if no_separate:
        cmd.append("--no-separate")
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"transcription failed:\n{proc.stderr[-800:]}")
    result = json.loads(proc.stdout.strip().splitlines()[-1])
    # chart_from_audio writes "<audio>.mid"; adtof writes "<audio>.candidate.json"
    # beside it. Derive the candidate path from the reported midi path.
    cand = result["midiPath"].rsplit(".mid", 1)[0] + ".candidate.json"
    return cand, result


def align(audio_path, ref_json):
    """Best {offsetMs, tempoScale} from the renderer's aligner, on the MIX."""
    proc = subprocess.run(
        ["npx", "vite-node", os.path.join(HERE, "align_bridge.ts"), audio_path, ref_json],
        cwd=REPO_ROOT, capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"alignment failed:\n{proc.stderr[-800:]}")
    return json.loads(proc.stdout.strip().splitlines()[-1])


def score_song(name, audio_path, midi_path, workdir, tol_ms, no_separate, reuse):
    song_work = os.path.join(workdir, name)
    os.makedirs(song_work, exist_ok=True)
    ref_json = os.path.join(song_work, "ref.json")

    dump_reference(midi_path, ref_json)
    reference, meta = load_notes(ref_json)  # (time, lane) pairs, GM-mapped

    cand_json = os.path.join(song_work, "candidate.json")
    if reuse and os.path.isfile(cand_json):
        n_cand_notes = None
    else:
        produced, result = transcribe(audio_path, song_work, no_separate)
        # Normalise to a stable name so --reuse can find it next run.
        if produced != cand_json:
            with open(produced) as f:
                data = f.read()
            with open(cand_json, "w") as f:
                f.write(data)
        n_cand_notes = result["noteCount"]

    candidate, _ = load_notes(cand_json)

    al = align(audio_path, ref_json)
    scale, off_ms = al["tempoScale"], al["offsetMs"]
    # Reference is CHART time; the audio (and thus the transcription) is RECORDING
    # time. Map the reference forward with the same offset+scale gameplay uses.
    aligned = [(t * scale + off_ms / 1000, d) for t, d in reference]

    rows = {}
    for tol in (tol_ms / 1000, 0.050):
        report, _confusion = evaluate(aligned, candidate, tol)
        rows[tol] = total_f1(report)
        rows[("lanes", tol)] = {l: report[l] for l in LANES}

    p25, r25, f25 = rows[tol_ms / 1000]
    lane_f1 = {l: rows[("lanes", tol_ms / 1000)][l]["f1"] for l in LANES}
    return {
        "name": name,
        "n_ref": len(reference),
        "n_cand": len(candidate),
        "n_cand_reported": n_cand_notes,
        "offsetMs": off_ms,
        "tempoScale": scale,
        "alignF1": al["alignF1"],
        "beatsFromSeed": al["beatsFromSeed"],
        "confident": al["confident"],
        "precision": p25,
        "recall": r25,
        "f1": f25,
        "f1_50": rows[0.050][2],
        "lane_f1": lane_f1,
    }


# ── report ───────────────────────────────────────────────────────────
def print_table(results, tol_ms):
    print(f"\n{'song':<22} {'ref':>5} {'cand':>5} {'align':>8} {'F1@' + str(tol_ms):>7} "
          f"{'F1@50':>6}  {'kick':>5} {'snare':>5} {'hihat':>5}")
    print("-" * 88)
    for r in results:
        lf = r["lane_f1"]
        align_note = f"{r['offsetMs']:+.0f}ms"
        if not r["confident"]:
            align_note += "?"
        print(f"{r['name'][:22]:<22} {r['n_ref']:5d} {r['n_cand']:5d} {align_note:>8} "
              f"{r['f1'] * 100:6.1f}% {r['f1_50'] * 100:5.1f}% "
              f"{lf['kick'] * 100:4.0f}% {lf['snare'] * 100:4.0f}% {lf['hihat'] * 100:4.0f}%")

    if results:
        f1s = [r["f1"] for r in results]
        print("-" * 88)
        print(f"{'mean':<22} {'':5} {'':5} {'':>8} {statistics.mean(f1s) * 100:6.1f}%")
        print(f"{'median':<22} {'':5} {'':5} {'':>8} {statistics.median(f1s) * 100:6.1f}%")


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pairs_dir", help="folder of {audio, human .mid} pairs")
    ap.add_argument("--work", help="working dir for intermediates (default: a stable temp dir)")
    ap.add_argument("--reuse", action="store_true",
                    help="skip transcription where a candidate already exists in --work "
                         "(for iterating on scoring without re-running the ~1min/song pipeline)")
    ap.add_argument("--tolerance-ms", type=float, default=25.0,
                    help="matching window for the headline F1 (default 25, the Perfect window)")
    ap.add_argument("--no-separate", action="store_true",
                    help="skip demucs; charts are ungated (faster, noisier intros)")
    ap.add_argument("--json", help="write the full per-song results here")
    args = ap.parse_args()

    if not os.path.isdir(args.pairs_dir):
        sys.exit(f"no such folder: {args.pairs_dir}")

    workdir = args.work or os.path.join(tempfile.gettempdir(), "drum-accuracy-harness")
    os.makedirs(workdir, exist_ok=True)

    pairs = discover_pairs(args.pairs_dir)
    if not pairs:
        sys.exit(f"no {{audio, .mid}} pairs found in {args.pairs_dir} — see --help for layout")
    print(f"{len(pairs)} pair(s); work dir {workdir}", file=sys.stderr)

    results = []
    for i, (name, audio, midi) in enumerate(pairs, 1):
        print(f"[{i}/{len(pairs)}] {name} …", file=sys.stderr, flush=True)
        try:
            results.append(score_song(name, audio, midi, workdir, args.tolerance_ms,
                                      args.no_separate, args.reuse))
        except Exception as e:  # one bad pair must not sink the batch
            print(f"  {name}: {e}", file=sys.stderr)

    results.sort(key=lambda r: r["f1"], reverse=True)
    print_table(results, int(args.tolerance_ms))

    if args.json:
        with open(args.json, "w") as f:
            json.dump(results, f, indent=2)
        print(f"\nwrote {args.json}", file=sys.stderr)


if __name__ == "__main__":
    main()
