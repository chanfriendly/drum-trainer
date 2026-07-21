/**
 * Piecewise drift (warp) estimation and application.
 *
 * WHY THIS EXISTS. The linear alignment model assumes a recording holds one
 * tempo; a recording made without a click track does not. Measured on Holiday
 * in Cambodia: the chart wanders ±600ms around the best possible straight
 * line, so no `{offsetMs, tempoScale}` keeps the song playable. estimateDrift
 * fits a continuity-constrained correction curve, and it must be CONSERVATIVE:
 * inventing a warp for a song a line already fits would corrupt a good
 * alignment silently, which is worse than leaving a breathing song misaligned
 * (that at least is audible).
 *
 * The aliasing trap these tests pin: on an eighth-note groove, a drift path
 * shifted one eighth still lands every note on SOME hit. Label-aware matching
 * (kick may only match kick) is the defence, and the envelope must agree.
 */

import { describe, expect, it } from "vitest";

import type { TranscribedNote } from "../src/shared/types.js";
import {
  ANALYSIS_SAMPLE_RATE,
  chartTimeToAudioTime,
  estimateDrift,
  estimateDriftTracks,
  onsetEnvelope,
  warpExtraMs,
} from "../src/renderer/lib/alignment.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function clickTrack(times: number[], durationSec: number, seed = 7): Float32Array {
  const rand = rng(seed);
  const out = new Float32Array(Math.ceil(durationSec * ANALYSIS_SAMPLE_RATE));
  for (const t of times) {
    const start = Math.floor(t * ANALYSIS_SAMPLE_RATE);
    for (let i = 0; i < 256 && start + i < out.length; i++) {
      if (start + i >= 0) out[start + i] += (rand() * 2 - 1) * Math.exp(-i / 40);
    }
  }
  return out;
}

/** Kick/snare/hat groove over `seconds` of chart time at `bpm`. */
function groove(bpm: number, seconds: number) {
  const beat = 60 / bpm;
  const notes: { time: number; midiNote: number }[] = [];
  for (let t = 0, b = 0; t < seconds; b++, t = b * beat) {
    notes.push({ time: t, midiNote: b % 2 === 0 ? 36 : 38 });
    notes.push({ time: t, midiNote: 42 }); // hats on every beat
    notes.push({ time: t + beat / 2, midiNote: 42 }); // and every offbeat
  }
  return notes.sort((a, b) => a.time - b.time);
}

/** A smooth drift curve: 0 → peakSec builds to `peakMs`, then eases back. */
function driftAt(chartSec: number, songSec: number, peakMs: number): number {
  return peakMs * Math.sin((Math.PI * chartSec) / songSec) ** 2;
}

describe("warpExtraMs / chartTimeToAudioTime", () => {
  const warp = [
    { chartSec: 10, extraMs: 100 },
    { chartSec: 20, extraMs: 300 },
    { chartSec: 40, extraMs: 200 },
  ];

  it("interpolates linearly between anchors", () => {
    expect(warpExtraMs(warp, 15)).toBeCloseTo(200);
    expect(warpExtraMs(warp, 30)).toBeCloseTo(250);
  });

  it("holds flat outside the anchored range", () => {
    expect(warpExtraMs(warp, 0)).toBe(100);
    expect(warpExtraMs(warp, 99)).toBe(200);
  });

  it("is exactly zero with no warp — saved songs behave as before", () => {
    expect(warpExtraMs(undefined, 12)).toBe(0);
    expect(warpExtraMs([], 12)).toBe(0);
    expect(chartTimeToAudioTime(2, { offsetMs: 500, tempoScale: 1.01 })).toBeCloseTo(2.52);
  });

  it("applies through chartTimeToAudioTime", () => {
    const at = chartTimeToAudioTime(15, { offsetMs: 1000, tempoScale: 1, warp });
    expect(at).toBeCloseTo(15 + 1.0 + 0.2);
  });
});

describe("estimateDrift", () => {
  const bpm = 120;
  const SONG_SEC = 120;

  /** Build audio + transcription for a groove whose true drift is known. */
  function driftedWorld(peakMs: number, seed = 3) {
    const chart = groove(bpm, SONG_SEC);
    const warped = chart.map((n) => ({
      time: n.time + driftAt(n.time, SONG_SEC, peakMs) / 1000,
      midiNote: n.midiNote,
    }));
    const env = onsetEnvelope(clickTrack(warped.map((n) => n.time), SONG_SEC + 5, seed));
    // The transcription sees the performance in audio time, labeled in the
    // transcriber's vocabulary (kick 35, snare 38, hats 42), with some dropout —
    // no transcriber catches everything.
    const rand = rng(seed + 1);
    const transcription: TranscribedNote[] = warped
      .filter(() => rand() > 0.2)
      .map((n) => ({
        time: n.time,
        midiNote: n.midiNote === 36 ? 35 : n.midiNote === 38 ? 38 : 42,
      }));
    return { chart, env, transcription };
  }

  it("recovers a known drift curve within a Good window", () => {
    const PEAK = 350;
    const { chart, env, transcription } = driftedWorld(PEAK);
    const drift = estimateDrift(env, chart, transcription, { offsetMs: 0, tempoScale: 1 });

    expect(drift).not.toBeNull();
    expect(drift!.spanMs).toBeGreaterThan(PEAK * 0.6);
    // The recovered curve must track the true one everywhere it anchors.
    for (const a of drift!.anchors) {
      const truth = driftAt(a.chartSec, SONG_SEC, PEAK);
      expect(Math.abs(a.extraMs - truth)).toBeLessThan(50);
    }
  });

  it("corrects the drift enough to judge: residual at worst grazes the Perfect edge", () => {
    const PEAK = 350;
    const { chart, env, transcription } = driftedWorld(PEAK);
    const drift = estimateDrift(env, chart, transcription, { offsetMs: 0, tempoScale: 1 });
    expect(drift).not.toBeNull();

    // Middle of the song, where the linear model is worst (~350ms out).
    const mid = chart.filter((n) => n.time > 40 && n.time < 80);
    let worst = 0;
    for (const n of mid) {
      const judged = chartTimeToAudioTime(n.time, {
        offsetMs: 0,
        tempoScale: 1,
        warp: drift!.anchors,
      });
      const truth = n.time + driftAt(n.time, SONG_SEC, PEAK) / 1000;
      worst = Math.max(worst, Math.abs(judged - truth) * 1000);
    }
    // Uncorrected, this drift is ~350ms — every note auto-Misses. Corrected,
    // the worst note sits at the Perfect/Good boundary (the residual is
    // interpolation curvature between 5s-apart anchors), and typical notes are
    // far inside Perfect. Asserting < 30 keeps the boundary honest without
    // flaking on the quantization.
    expect(worst).toBeLessThan(30);
  });

  it("refuses to invent a warp for a song the line already fits", () => {
    const { chart, env, transcription } = driftedWorld(0);
    const drift = estimateDrift(env, chart, transcription, { offsetMs: 0, tempoScale: 1 });
    expect(drift).toBeNull();
  });

  it("refuses when the transcription is garbage, even though the envelope locks", () => {
    const PEAK = 350;
    const { chart, env } = driftedWorld(PEAK);
    const rand = rng(11);
    const garbage: TranscribedNote[] = Array.from({ length: 400 }, (_, i) => ({
      time: rand() * SONG_SEC,
      midiNote: i % 2 === 0 ? 35 : 38,
    }));
    const drift = estimateDrift(env, chart, garbage, { offsetMs: 0, tempoScale: 1 });
    expect(drift).toBeNull();
  });

  it("refuses short songs — nothing to establish a curve on", () => {
    const chart = groove(bpm, 20);
    const env = onsetEnvelope(clickTrack(chart.map((n) => n.time), 25));
    const transcription = chart.map((n) => ({
      time: n.time,
      midiNote: n.midiNote === 36 ? 35 : n.midiNote === 38 ? 38 : 42,
    }));
    expect(estimateDrift(env, chart, transcription, { offsetMs: 0, tempoScale: 1 })).toBeNull();
  });
});

describe("estimateDriftTracks", () => {
  const bpm = 120;
  const SONG_SEC = 120;

  it("finds the true drifted placement without being told the base", () => {
    // A song with structure: a sparse intro, then a groove whose kick pattern
    // VARIES bar to bar. Both matter. The density gate needs the intro→body
    // transition; the label DP needs the variation — a perfectly uniform
    // kick-snare loop has genuine 2-beat symmetry, every placement matches
    // equally, and the estimator (correctly) refuses to pick. That refusal is
    // its own guard; this test is about the case a real song presents.
    const intro: { time: number; midiNote: number }[] = [];
    for (let t = 0; t < 10; t += 2) intro.push({ time: t, midiNote: 42 });
    const beat = 60 / bpm;
    const patternRand = rng(21);
    const body: { time: number; midiNote: number }[] = [];
    for (let bar = 0; bar * 4 * beat < SONG_SEC - 14; bar++) {
      const barStart = 12 + bar * 4 * beat;
      // Kick on 1, plus a varying syncopation; snare on 2 and 4.
      body.push({ time: barStart, midiNote: 36 });
      const extras = [1.5, 2.5, 3, 3.5];
      body.push({ time: barStart + extras[Math.floor(patternRand() * 4)] * beat, midiNote: 36 });
      body.push({ time: barStart + 1 * beat, midiNote: 38 });
      body.push({ time: barStart + 3 * beat, midiNote: 38 });
      for (let e = 0; e < 8; e++) body.push({ time: barStart + e * 0.5 * beat, midiNote: 42 });
    }
    body.sort((a, b) => a.time - b.time);
    const chart = [...intro, ...body];

    const PEAK = 300;
    const TRUE_OFFSET = 2.0; // seconds — the recording has a 2s lead-in
    const warped = chart.map((n) => ({
      time: n.time + TRUE_OFFSET + driftAt(n.time, SONG_SEC, PEAK) / 1000,
      midiNote: n.midiNote,
    }));
    const env = onsetEnvelope(clickTrack(warped.map((n) => n.time), SONG_SEC + 8, 5));
    const rand = rng(9);
    const transcription: TranscribedNote[] = warped
      .filter(() => rand() > 0.2)
      .map((n) => ({
        time: n.time,
        midiNote: n.midiNote === 36 ? 35 : n.midiNote === 38 ? 38 : 42,
      }));

    const tracks = estimateDriftTracks(env, chart, transcription, 1);
    expect(tracks.length).toBeGreaterThan(0);

    // The BEST track must map mid-song notes onto the truth within a Good
    // window — base and warp together, since the split between them is free.
    const best = tracks[0];
    let worst = 0;
    for (const n of chart.filter((n) => n.time > 30 && n.time < 100)) {
      const judged = chartTimeToAudioTime(n.time, best);
      const truth = n.time + TRUE_OFFSET + driftAt(n.time, SONG_SEC, PEAK) / 1000;
      worst = Math.max(worst, Math.abs(judged - truth) * 1000);
    }
    expect(worst).toBeLessThan(50);
  });
});
