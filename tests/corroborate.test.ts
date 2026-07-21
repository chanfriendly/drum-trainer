/**
 * Transcription-corroborated alignment: the machine is allowed to APPLY an
 * alignment without a human ear only when two independent signals — audio
 * energy (the onset aligner) and note identity (a drum transcription) — land on
 * the same offset. This tests the gate that decides "trustworthy" from
 * "ambiguous", because that judgement is what a wrong answer would silently
 * mis-apply.
 *
 * Calibrated against ten real human-charted songs (scripts/eval): the five whose
 * two methods agreed within ~15ms are all correctly aligned; the five that
 * disagreed by seconds are the repetitive or badly-transcribed ones a human must
 * settle. These synthetic cases pin that behaviour deterministically.
 */

import { describe, expect, it } from "vitest";

import {
  ANALYSIS_SAMPLE_RATE,
  corroborateAlignment,
  onsetEnvelope,
  symbolicAlignment,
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

/** A groove with a real beginning and end, so the onset aligner locks the bar. */
function groove(bpm: number, bars: number) {
  const beat = 60 / bpm;
  const notes: { time: number; midiNote: number }[] = [];
  for (let b = 0; b < bars * 4; b++) {
    notes.push({ time: b * beat, midiNote: b % 2 === 0 ? 36 : 38 });
  }
  return notes;
}

describe("symbolicAlignment", () => {
  it("recovers the offset that lines the chart up with the transcription", () => {
    const chart = [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0];
    const TRUE = 1.234;
    const transcription = chart.map((t) => t + TRUE);
    const m = symbolicAlignment(chart, transcription, 1, { bpm: 120 });
    expect(Math.abs(m.offsetMs - TRUE * 1000)).toBeLessThan(30);
    expect(m.matchRate).toBeGreaterThan(0.9);
  });

  it("reports a low match rate when the two share no structure", () => {
    // Enough notes that a scan over ~20s of offsets can't luck into a high
    // fraction: with 5 notes, 3 coincide by chance; with 40, the max holds well
    // below a genuine match (~1.0).
    const chart = Array.from({ length: 40 }, (_, i) => i * 0.5);
    const rand = rng(99);
    const noise = Array.from({ length: 40 }, () => rand() * 20);
    const m = symbolicAlignment(chart, noise, 1, { bpm: 120 });
    expect(m.matchRate).toBeLessThan(0.5);
  });
});

describe("corroborateAlignment", () => {
  const bpm = 120;

  it("corroborates and applies when energy and notes agree on the bar", () => {
    const chart = groove(bpm, 8);
    const TRUE_OFFSET = 3.0;
    const audioTimes = chart.map((n) => n.time + TRUE_OFFSET);
    const env = onsetEnvelope(clickTrack(audioTimes, 24));
    // The transcription is the same performance in audio time — what a good ADT
    // pass produces: the notes, correctly placed and labeled (kick is GM 35 in
    // the transcriber's vocabulary, snare 38).
    const transcription = chart.map((n, i) => ({
      time: audioTimes[i],
      midiNote: n.midiNote === 36 ? 35 : 38,
    }));

    const r = corroborateAlignment(env, chart, transcription, { bpm });
    expect(r.corroborated).toBe(true);
    expect(Math.abs(r.offsetMs - TRUE_OFFSET * 1000)).toBeLessThan(40);
  });

  it("does NOT corroborate when the transcription is garbage, even if onset locks", () => {
    const chart = groove(bpm, 8);
    const TRUE_OFFSET = 3.0;
    const audioTimes = chart.map((n) => n.time + TRUE_OFFSET);
    const env = onsetEnvelope(clickTrack(audioTimes, 24));
    const rand = rng(5);
    const garbage = Array.from({ length: 60 }, (_, i) => ({
      time: rand() * 24,
      midiNote: i % 2 === 0 ? 35 : 38,
    }));

    const r = corroborateAlignment(env, chart, garbage, { bpm });
    expect(r.corroborated).toBe(false);
    // Falls back to the onset winner, unchanged.
    expect(r.offsetMs).toBe(r.onsetOffsetMs);
  });

  it("does NOT corroborate when the two methods disagree on the bar", () => {
    const chart = groove(bpm, 8);
    const env = onsetEnvelope(clickTrack(chart.map((n) => n.time + 3.0), 24));
    // A transcription shifted a whole bar from where the audio energy sits: each
    // is internally consistent, but they point at different bars, so the machine
    // must NOT apply — this is the case only an ear settles.
    const beat = 60 / bpm;
    const transcription = chart.map((n) => ({
      time: n.time + 3.0 + 4 * beat,
      midiNote: n.midiNote === 36 ? 35 : 38,
    }));

    const r = corroborateAlignment(env, chart, transcription, { bpm });
    expect(r.corroborated).toBe(false);
  });

  it("defers (never corroborates) without a tempo, matching analyzeAlignment", () => {
    const chart = groove(bpm, 8);
    const audioTimes = chart.map((n) => n.time + 1.0);
    const env = onsetEnvelope(clickTrack(audioTimes, 20));
    const transcription = chart.map((n, i) => ({
      time: audioTimes[i],
      midiNote: n.midiNote === 36 ? 35 : 38,
    }));
    const r = corroborateAlignment(env, chart, transcription, { bpm: null });
    expect(r.corroborated).toBe(false);
  });

  it("defers when there is no transcription to match against", () => {
    const chart = groove(bpm, 8);
    const env = onsetEnvelope(clickTrack(chart.map((n) => n.time + 1.0), 20));
    const r = corroborateAlignment(env, chart, [], { bpm });
    expect(r.corroborated).toBe(false);
  });
});
