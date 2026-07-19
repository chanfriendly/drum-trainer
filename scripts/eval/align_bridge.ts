#!/usr/bin/env vite-node
/**
 * Alignment bridge for the accuracy harness.
 *
 * The harness must align a chart to a recording *exactly the way the app does* —
 * anything else measures a different aligner than the one that ships. So this
 * imports the RENDERER's `analyzeAlignment` and runs it over real audio, rather
 * than reimplementing it in Python. (`transcribe_eval.py --auto-align` is a
 * separate, older aligner that predates the phase-lock fix; its numbers are
 * dominated by alignment luck. See scripts/eval/README.md.)
 *
 * Runs under vite-node so it can import the renderer's TypeScript directly.
 * `alignment.ts` is pure — plain arrays in, numbers out, no DOM, no Electron —
 * which is exactly why it can run here at all.
 *
 * Audio is decoded to mono at ANALYSIS_SAMPLE_RATE with ffmpeg (a test-only
 * dependency, same as the rest of the eval harness). The app uses Web Audio's
 * OfflineAudioContext for the same job; the samples that reach `onsetEnvelope`
 * are the same either way.
 *
 * IMPORTANT: point this at the MIX, never a demucs stem. demucs stems carry a
 * ~23ms offset relative to the mix (Fadr's do not), and the transcription is in
 * mix time, so aligning on the stem injects that offset into every match. This
 * is gotcha #2 in scripts/eval/README.md.
 *
 * Usage:  vite-node align_bridge.ts <mix-audio> <reference-notes.json>
 * Emits one line of JSON on stdout: the winning candidate plus the full ranking.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  ANALYSIS_SAMPLE_RATE,
  analyzeAlignment,
  onsetEnvelope,
} from "../../src/renderer/lib/alignment.ts";

function die(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(1);
}

/** Decode any audio file to mono float32 at the analysis rate via ffmpeg. */
function decodeMono(path: string): Float32Array {
  const proc = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", path, "-ac", "1", "-ar", String(ANALYSIS_SAMPLE_RATE), "-f", "f32le", "-"],
    { maxBuffer: 1 << 30 },
  );
  if (proc.status !== 0) {
    die(`ffmpeg failed on ${path}:\n${proc.stderr?.toString().slice(0, 400) ?? ""}`);
  }
  const buf = proc.stdout as Buffer;
  // slice() returns a fresh, 4-byte-aligned ArrayBuffer — a Float32Array view
  // over `buf` directly would throw when buf.byteOffset isn't a multiple of 4.
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

interface RefNote {
  time: number;
  midi: number;
}
interface RefPayload {
  bpm: number | null;
  notes: RefNote[];
}

function main(): void {
  const [audioPath, refPath] = process.argv.slice(2);
  if (!audioPath || !refPath) {
    die("usage: align_bridge.ts <mix-audio> <reference-notes.json>");
  }

  const payload = JSON.parse(readFileSync(refPath, "utf8")) as RefPayload;
  if (payload.bpm == null) {
    // Without bpm, analyzeAlignment can't enumerate bar/beat candidates and
    // falls back to a single seed — which usually does NOT contain the true
    // alignment. This is gotcha #1 in the README; fail loudly rather than
    // silently score a misaligned pair. dump-notes.mjs always includes bpm.
    die(
      `reference ${refPath} has no bpm; regenerate it with dump-notes.mjs, ` +
        "which reads the tempo from the MIDI header.",
    );
  }
  // analyzeAlignment wants { time, midiNote }; the reference stores raw GM notes.
  const chart = payload.notes.map((n) => ({ time: n.time, midiNote: n.midi }));

  const mono = decodeMono(audioPath);
  const env = onsetEnvelope(mono);
  const analysis = analyzeAlignment(env, chart, { bpm: payload.bpm });

  const winner = analysis.candidates[0] ?? { offsetMs: 0, tempoScale: 1, f1: 0, beatsFromSeed: 0 };
  process.stdout.write(
    JSON.stringify({
      offsetMs: winner.offsetMs,
      tempoScale: winner.tempoScale,
      alignF1: winner.f1,
      beatsFromSeed: winner.beatsFromSeed,
      confident: analysis.confident,
      margin: analysis.margin,
      residualMs: analysis.residualMs,
      breathes: analysis.breathes,
      candidates: analysis.candidates.map((c) => ({
        offsetMs: c.offsetMs,
        tempoScale: c.tempoScale,
        beatsFromSeed: c.beatsFromSeed,
        f1: c.f1,
      })),
    }) + "\n",
  );
}

main();
