#!/usr/bin/env python3
"""One call: a song's audio in, a drum chart `.mid` out.

This is what the app shells out to. `adtof_transcribe.py` is the model wrapper;
this is the PIPELINE around it, encoding the three things measurement taught us
(numbers in scripts/eval/README.md):

  1. Transcribe the FULL MIX, not a stem. Separation strips quiet hi-hats
     before the model sees them: 66.4% -> 70.3% F1, hi-hat recall 34% -> 52%.
  2. But GATE with a stem. A full mix hallucinates drums in intros, because
     bass and vocals sit in the kick band — one song charted its first note
     19s before the drums entered.
  3. Raise the cymbal threshold. The default is tuned for stems; on a mix
     guitars read as crashes. crash=0.55 doubles cymbal precision.

So a stem is wanted for gating even though transcription uses the mix. Sources,
in order of preference:
  --stem PATH   one you already have (Logic's Stem Splitter, Fadr, anything)
  demucs        run automatically if installed — same family as Logic's
                splitter, and scriptable, which Logic is not
  neither       still works; you get an ungated chart and a warning

Emits a JSON summary on stdout so the caller can report precisely what it did.

A song that arrives as separate instruments is added back together first
(--add, once per extra file), because the model wants the full mix (point 1).

Usage:
  python3 chart_from_audio.py SONG.flac OUTDIR [--stem DRUMS.wav] [--no-separate]
  python3 chart_from_audio.py BASS.ogg OUTDIR --add GUITAR.ogg --add DRUMS.ogg
  python3 chart_from_audio.py SONG.flac OUTDIR --stem-only    # no chart, just the drums
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CRASH_THRESHOLD = "0.55"


def log(stage, message):
    """Progress on stderr — stdout is reserved for the JSON result."""
    print(f"[{stage}] {message}", file=sys.stderr, flush=True)


def have_demucs():
    try:
        import demucs  # noqa: F401

        return True
    except ImportError:
        return False


def separate(audio, workdir):
    """Isolate the drum stem with demucs. Returns a path, or None on failure.

    Separation is an OPTIONAL improvement here, never a hard requirement — a
    missing or broken demucs must degrade to an ungated chart, not kill the run
    and leave the user with nothing.
    """
    log("separate", "isolating drums with demucs (first run downloads ~300MB)")
    try:
        subprocess.run(
            [sys.executable, "-m", "demucs", "--two-stems", "drums",
             "-o", workdir, "-n", "htdemucs", audio],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except (subprocess.CalledProcessError, FileNotFoundError) as e:
        log("separate", f"failed ({e}); continuing without a stem")
        return None

    for root, _dirs, files in os.walk(workdir):
        for f in files:
            if f.startswith("drums."):
                return os.path.join(root, f)
    log("separate", "demucs produced no drums stem; continuing without one")
    return None


def mix_together(files, workdir):
    """Sum separate instrument files into one. Returns the mix's path."""
    log("mix", f"mixing {len(files)} instruments")
    out = os.path.join(workdir, "mix.wav")
    inputs = [arg for f in files for arg in ("-i", f)]
    # normalize=0 keeps each instrument at its own level; the default would turn
    # everything down by the number of files. Plain 16-bit WAV: every loader in
    # the toolchain reads it, and games sum the same files into 16 bits too.
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex",
         f"amix=inputs={len(files)}:normalize=0:duration=longest",
         "-c:a", "pcm_s16le", out],
        capture_output=True, text=True,
    )
    if proc.returncode != 0:
        last = (proc.stderr.strip().splitlines() or ["unknown error"])[-1]
        sys.exit(f"Could not mix the instrument files together. ({last})")
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", help="the song's full-mix audio")
    ap.add_argument("outdir", help="where to write the .mid")
    ap.add_argument("--stem", help="an isolated drum stem you already have")
    ap.add_argument("--add", action="append", default=[], metavar="FILE",
                    help="another instrument of the same song, to mix in first")
    ap.add_argument("--no-separate", action="store_true", help="skip demucs entirely")
    ap.add_argument("--stem-only", action="store_true",
                    help="only isolate the drums; the app syncs hard songs against them")
    args = ap.parse_args()

    for path in [args.audio, *args.add]:
        if not os.path.isfile(path):
            sys.exit(f"no such audio file: {path}")
    os.makedirs(args.outdir, exist_ok=True)

    workdir = tempfile.mkdtemp(prefix="chart-")
    warnings = []
    try:
        audio = mix_together([args.audio, *args.add], workdir) if args.add else args.audio
        if args.stem_only:
            stem = separate(audio, workdir) if have_demucs() else None
            if not stem:
                sys.exit("Could not isolate the drums.")
            stem_out = os.path.join(args.outdir, "drums" + os.path.splitext(stem)[1])
            shutil.move(stem, stem_out)
            print(json.dumps({"stemPath": stem_out}))
            return

        stem = args.stem
        if stem and not os.path.isfile(stem):
            sys.exit(f"no such stem file: {stem}")
        if not stem and not args.no_separate:
            if have_demucs():
                stem = separate(audio, workdir)
            else:
                log("separate", "demucs not installed; skipping separation")
        if not stem:
            warnings.append(
                "No drum stem, so the chart is ungated: expect phantom notes in "
                "intros and quiet sections, where bass and vocals read as drums."
            )

        log("transcribe", "running the drum model on the full mix")
        cmd = [
            sys.executable,
            os.path.join(HERE, "adtof_transcribe.py"),
            audio,
            args.outdir,
            "--threshold",
            f"crash={CRASH_THRESHOLD}",
        ]
        if stem:
            cmd += ["--gate-with", stem]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            # The model raises a decode error deep in madmom as a Python
            # traceback. Surfacing that verbatim would put a stack trace in the
            # app's error toast; translate the one failure a user can actually
            # cause — an unreadable file — into a sentence, and keep the raw
            # tail only for genuinely unexpected failures.
            if "LoadAudioFileError" in proc.stderr or "load_audio_file" in proc.stderr:
                sys.exit(
                    f"Could not read {os.path.basename(audio)} as audio. "
                    "It may be corrupt, empty, or an unsupported format."
                )
            sys.exit(f"transcription failed:\n{proc.stderr[-1500:]}")

        base = os.path.basename(audio)
        midi = os.path.join(args.outdir, base + ".mid")
        if not os.path.isfile(midi):
            # The model ran and found nothing — an empty result, not a failure of
            # the tool. Say which, because "no .mid produced" reads as a bug.
            sys.exit(
                f"No drums were detected in {base}. It may be too short, nearly "
                "silent, or contain no drum part."
            )

        # Keep the stem next to the chart: the app attaches it as Sync's
        # analysis audio, where it locks 4.7x better than the full mix.
        stem_out = None
        if stem:
            stem_out = os.path.join(args.outdir, "drums" + os.path.splitext(stem)[1])
            shutil.copy(stem, stem_out)

        with open(os.path.join(args.outdir, base + ".candidate.json")) as f:
            notes = json.load(f)

        log("done", f"{len(notes)} notes")
        json.dump(
            {
                "midiPath": midi,
                "stemPath": stem_out,
                "noteCount": len(notes),
                "gated": bool(stem),
                "warnings": warnings,
            },
            sys.stdout,
        )
        print()
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
