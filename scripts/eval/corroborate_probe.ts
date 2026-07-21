#!/usr/bin/env vite-node
/**
 * Run the app's REAL corroboration path — corroborateAlignment, drift and all —
 * against a song's actual files, outside the app. Same reasoning as
 * align_bridge.ts: anything else would measure a different aligner than the one
 * that ships.
 *
 * Usage:  vite-node corroborate_probe.ts <mix-audio> <song.json> <align-notes.json> [bpm]
 *   song.json        the app's stored song (chart + bpm are read from it)
 *   align-notes.json labeled transcription cache ({time, midiNote}[]), or a
 *                    candidate.json ({time, drum}[]) which is converted
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  ANALYSIS_SAMPLE_RATE,
  corroborateAlignment,
  onsetEnvelope,
} from "../../src/renderer/lib/alignment.ts";

const DRUM_TO_GM: Record<string, number> = { kick: 35, snare: 38, hihat: 42, tom: 47, crash: 49 };

function decodeMono(path: string): Float32Array {
  const proc = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", path, "-ac", "1", "-ar", String(ANALYSIS_SAMPLE_RATE), "-f", "f32le", "-"],
    { maxBuffer: 1 << 30 },
  );
  if (proc.status !== 0) {
    process.stderr.write(`ffmpeg failed: ${proc.stderr?.toString().slice(0, 300)}\n`);
    process.exit(1);
  }
  const buf = proc.stdout as Buffer;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

const [audioPath, songPath, notesPath, bpmArg] = process.argv.slice(2);
if (!audioPath || !songPath || !notesPath) {
  process.stderr.write("usage: corroborate_probe.ts <mix-audio> <song.json> <align-notes.json> [bpm]\n");
  process.exit(1);
}

const song = JSON.parse(readFileSync(songPath, "utf8")) as {
  chart: { time: number; midiNote: number }[];
  bpm: number | null;
};
const rawNotes = JSON.parse(readFileSync(notesPath, "utf8")) as (
  | { time: number; midiNote: number }
  | { time: number; drum: string }
)[];
const transcription = rawNotes
  .map((n) => ("midiNote" in n ? n : { time: n.time, midiNote: DRUM_TO_GM[n.drum] ?? -1 }))
  .filter((n) => n.midiNote > 0);
const bpm = bpmArg ? Number(bpmArg) : song.bpm;

const t0 = Date.now();
const env = onsetEnvelope(decodeMono(audioPath));
const tEnv = Date.now();
const r = corroborateAlignment(env, song.chart, transcription, { bpm });
const tDone = Date.now();

process.stdout.write(
  JSON.stringify(
    {
      corroborated: r.corroborated,
      offsetMs: Math.round(r.offsetMs * 10) / 10,
      tempoScale: r.tempoScale,
      matchRate: Math.round(r.matchRate * 1000) / 1000,
      onsetOffsetMs: Math.round(r.onsetOffsetMs * 10) / 10,
      symbolicOffsetMs: Math.round(r.symbolicOffsetMs * 10) / 10,
      driftSpanMs: r.driftSpanMs ?? null,
      warpAnchors: r.warp?.length ?? 0,
      warp: r.warp?.map((a) => `${a.chartSec}s:${Math.round(a.extraMs)}ms`).join(" ") ?? null,
      tracks:
        r.tracks?.map((t) => ({
          offsetMs: Math.round(t.offsetMs),
          labeledRate: Math.round(t.labeledRate * 1000) / 1000,
          allRate: Math.round(t.allRate * 1000) / 1000,
          spanMs: Math.round(t.spanMs),
          agreed: `${t.agreedWindows}/${t.totalWindows}`,
          warp: t.warp.map((a) => `${a.chartSec}:${Math.round(a.extraMs)}`).join(" "),
        })) ?? null,
      envelopeMs: tEnv - t0,
      alignMs: tDone - tEnv,
    },
    null,
    2,
  ) + "\n",
);
