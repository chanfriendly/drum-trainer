/**
 * Automatic sync, on synthesized songs whose true timing is known.
 *
 * These pin what the fitter must be able to REPRESENT (a different tempo, extra
 * bars, a small constant lag) and that it refuses a chart for another song. They
 * are deliberately easy audio: how well it does on human drumming in a full mix
 * is measured, not asserted — see scripts/eval/README.md.
 */

import { describe, expect, it } from "vitest";

import {
  ANALYSIS_SAMPLE_RATE as SR,
  chartTimeToAudioTime,
  isSkipped,
  mapThroughAnchors,
  shiftAlignment,
} from "../src/renderer/lib/alignment.js";
import {
  audioFeatures,
  autoSync,
  checkInPlace,
  runSync,
  type SyncJob,
  toAlignment,
  toWarp,
} from "../src/renderer/lib/autosync.js";
import type { ChartNote, PitchedNote, SongAlignment } from "../src/shared/types.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const KICK = 36;
const SNARE = 38;
const HAT = 42;
const BEAT = 0.5; // 120 bpm
const BAR = 4 * BEAT;

interface Song {
  drums: ChartNote[];
  chords: PitchedNote[];
}

/** A steady groove whose kicks and chords vary by bar, so one bar isn't another. */
function makeSong(seed: number, bars = 40): Song {
  const r = rng(seed);
  const drums: ChartNote[] = [];
  const chords: PitchedNote[] = [];
  const add = (time: number, midiNote: number) => drums.push({ time, midiNote, velocity: 100 });
  for (let b = 0; b < bars; b++) {
    const t = b * BAR;
    for (let e = 0; e < 8; e++) add(t + e * (BEAT / 2), HAT);
    add(t + BEAT, SNARE);
    add(t + 3 * BEAT, SNARE);
    add(t, KICK);
    for (let e = 1; e < 8; e++) if (r() < 0.35) add(t + e * (BEAT / 2), KICK);
    if (b % 8 === 7) for (let k = 0; k < 4; k++) add(t + 3 * BEAT + k * (BEAT / 4), SNARE);
    const root = 48 + Math.floor(r() * 12);
    for (const iv of [0, 4, 7]) chords.push([t, t + BAR, root + iv]);
  }
  drums.sort((a, b) => a.time - b.time);
  return { drums, chords };
}

/** Play a song through a time map into audio. */
function render(song: Song, at: (t: number) => number, seconds: number): Float32Array {
  const out = new Float32Array(Math.ceil(seconds * SR));
  const r = rng(99);
  const put = (t0: number, len: number, f: (t: number) => number) => {
    const s0 = Math.round(t0 * SR);
    for (let i = 0; i < len * SR; i++) {
      if (s0 + i >= 0 && s0 + i < out.length) out[s0 + i] += f(i / SR);
    }
  };
  for (const n of song.drums) {
    const t0 = at(n.time);
    if (n.midiNote === KICK) {
      put(t0, 0.15, (t) => 0.9 * Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t * 25));
    } else if (n.midiNote === SNARE) {
      put(
        t0,
        0.12,
        (t) => (0.4 * (r() * 2 - 1) + 0.4 * Math.sin(2 * Math.PI * 200 * t)) * Math.exp(-t * 35),
      );
    } else {
      let last = 0;
      put(t0, 0.05, (t) => {
        const x = r() * 2 - 1;
        const hp = x - last; // crude high-pass: hats are bright
        last = x;
        return 0.15 * hp * Math.exp(-t * 80);
      });
    }
  }
  for (const [a, b, p] of song.chords) {
    const hz = 440 * 2 ** ((p - 69) / 12);
    const [t0, t1] = [at(a), at(b)];
    put(t0, t1 - t0, (t) => 0.06 * Math.sin(2 * Math.PI * hz * t) * Math.min(1, t * 20));
  }
  return out;
}

function medianErrorMs(
  chart: ChartNote[],
  got: (t: number) => number,
  want: (t: number) => number,
): number {
  const e = chart.map((n) => Math.abs(got(n.time) - want(n.time)) * 1000).sort((a, b) => a - b);
  return e[Math.floor(e.length / 2)];
}

describe("autoSync", () => {
  const song = makeSong(1);

  it("fits a chart whose tempo is 8% off and starts elsewhere", { timeout: 30_000 }, () => {
    const at = (t: number) => t * 0.92 + 5.3;
    const audio = audioFeatures(render(song, at, 82));
    const r = autoSync(audio, song.drums, { bpm: 120, pitched: song.chords })!;
    expect(r.report.trusted).toBe(true);
    expect(r.tempoScale).toBeCloseTo(0.92, 2);
    const map = (t: number) => mapThroughAnchors(r.warp.anchors, t);
    expect(medianErrorMs(song.drums, map, at)).toBeLessThan(15);
  });

  it("drops bars the recording doesn't have", { timeout: 30_000 }, () => {
    // The MIDI has a 4-bar section the recording cut (an album vs. radio edit).
    const cutFrom = 20 * BAR;
    const cutTo = 24 * BAR;
    const at = (t: number) => (t < cutFrom ? t + 2 : t - (cutTo - cutFrom) + 2);
    const inRecording = (t: number) => t < cutFrom || t >= cutTo;
    const heard: Song = {
      drums: song.drums.filter((n) => inRecording(n.time)),
      chords: song.chords.filter(([a]) => inRecording(a)),
    };
    const audio = audioFeatures(render(heard, at, 76));
    const r = autoSync(audio, song.drums, { bpm: 120, pitched: song.chords })!;

    expect(r.report.trusted).toBe(true);
    expect(r.warp.skip).toHaveLength(1);
    const [from, to] = r.warp.skip[0];
    expect(to - from).toBeCloseTo(cutTo - cutFrom, 0);
    const kept = song.drums.filter((n) => !isSkipped(r.warp, n.time));
    expect(Math.abs(kept.length - heard.drums.length)).toBeLessThan(20);
    const well = heard.drums.filter(
      (n) => Math.abs(mapThroughAnchors(r.warp.anchors, n.time) - at(n.time)) < 0.03,
    );
    expect(well.length / heard.drums.length).toBeGreaterThan(0.95);
  });

  it("finds drums that wait a minute to come in", { timeout: 30_000 }, () => {
    // The chart starts at its first note, so it has to be moved all that way.
    const audio = audioFeatures(render(song, (t) => t + 70, 152));
    const r = autoSync(audio, song.drums, { bpm: 120, pitched: song.chords })!;
    const map = (t: number) => mapThroughAnchors(r.warp.anchors, t);
    expect(medianErrorMs(song.drums, map, (t) => t + 70)).toBeLessThan(15);
  });

  it("leaves a passage the chart doesn't have empty, and carries on after it", { timeout: 30_000 }, () => {
    // The recording plays 6 bars the chart left out. Everything after them must still
    // land, and the tempo it reports must be the song's, not stretched across the gap.
    const from = 18 * BAR;
    const to = 24 * BAR;
    const chart = {
      drums: song.drums
        .filter((n) => n.time < from || n.time >= to)
        .map((n) => (n.time < from ? n : { ...n, time: n.time - (to - from) })),
      chords: song.chords
        .filter(([a]) => a < from || a >= to)
        .map(([a, b, p]): PitchedNote => (a < from ? [a, b, p] : [a - (to - from), b - (to - from), p])),
    };
    const at = (t: number) => (t < from ? t : t + (to - from)) + 2;
    const audio = audioFeatures(render(song, (t) => t + 2, 84));
    const r = autoSync(audio, chart.drums, { bpm: 120, pitched: chart.chords })!;
    const map = (t: number) => mapThroughAnchors(r.warp.anchors, t);
    const well = chart.drums.filter((n) => Math.abs(map(n.time) - at(n.time)) < 0.03);
    expect(well.length / chart.drums.length).toBeGreaterThan(0.95);
    expect(r.tempoScale).toBeCloseTo(1, 2);
  });

  it("puts a chart shorter than the recording at the start, not adrift in it", { timeout: 30_000 }, () => {
    // The same eight bars five times over: by ear or by number, it fits anywhere.
    const loop = makeSong(5, 8);
    const repeat = (times: number): ChartNote[] =>
      Array.from({ length: times }, (_, k) =>
        loop.drums.map((n) => ({ ...n, time: n.time + k * 8 * BAR })),
      ).flat();
    const audio = audioFeatures(render({ drums: repeat(5), chords: [] }, (t) => t + 1, 83));
    const r = autoSync(audio, repeat(3), { bpm: 120 })!;
    expect(mapThroughAnchors(r.warp.anchors, 0)).toBeCloseTo(1, 1);
  });

  it("does not trust a chart for a different song", { timeout: 30_000 }, () => {
    const other = makeSong(77);
    const audio = audioFeatures(render(other, (t) => t * 1.07 + 3, 90));
    const r = autoSync(audio, song.drums, { bpm: 120, pitched: song.chords })!;
    expect(r.report.trusted).toBe(false);
    expect(r.report.reason).toBeTruthy();
  });

  it("only ever produces a map that moves forward", { timeout: 30_000 }, () => {
    const audio = audioFeatures(render(song, (t) => t + 1, 82));
    const { anchors } = autoSync(audio, song.drums, { bpm: 120 })!.warp;
    for (let i = 1; i < anchors.length; i++) {
      expect(anchors[i][0]).toBeGreaterThan(anchors[i - 1][0]);
      expect(anchors[i][1]).toBeGreaterThan(anchors[i - 1][1]);
    }
  });

  it("keeps moving forward when two times round to the same moment", () => {
    // Happened on two real songs where the recording cuts a section, leaving both
    // sides of the cut a hair apart. Saving refused the map: no sync at all.
    const { anchors } = toWarp([
      { chartFrom: 0, chartTo: Infinity, anchors: [[0, 1], [1, 2.0000001], [2, 2.0000002], [3, 4]] },
    ]);
    expect(anchors).toEqual([[0, 1], [1, 2], [3, 4]]);
  });

  it("declines to guess from almost nothing", () => {
    const audio = audioFeatures(new Float32Array(SR * 10));
    expect(autoSync(audio, song.drums.slice(0, 5))).toBeNull();
  });
});

describe("runSync", () => {
  const song = makeSong(1);
  const job = (chart: ChartNote[], drumStem: Float32Array | null): SyncJob => ({
    mix: render(song, (t) => t + 1, 83),
    drumStem,
    chart,
    hints: { pitched: song.chords, delaysMs: [] },
    bpm: 120,
    chartSource: "midi",
  });
  const drumsAlone = render({ ...song, chords: [] }, (t) => t + 1, 83);

  it("doubts a chart that stops while the drummer plays on", { timeout: 30_000 }, () => {
    // Every note it does have lands perfectly, which is why the hit rate can't tell.
    const short = song.drums.filter((n) => n.time < 30 * BAR);
    const { check } = runSync(job(short, drumsAlone))!;
    expect(check!.hitRate).toBeGreaterThan(0.95);
    expect(check!.trusted).toBe(false);
    expect(check!.reason).toMatch(/drums from 1:0\d to 1:2\d that aren't in the chart/);
  });

  it("doubts a chart that goes its own way in the middle", { timeout: 30_000 }, () => {
    const song = makeSong(13, 60);
    // The same song either side of forty seconds that the band plays another way.
    const middle = (t: number): boolean => t >= 40 && t < 80;
    const other = makeSong(77, 60)
      .drums.filter((n) => middle(n.time))
      .map((n) => ({ ...n, time: 40 + (((n.time - 40) * 1.13) % 40) }));
    const played = [...song.drums.filter((n) => !middle(n.time)), ...other];
    const audio = render({ drums: played, chords: song.chords }, (t) => t, 122);
    const check = autoSync(audioFeatures(audio), song.drums, { bpm: 120, pitched: song.chords })!.report;
    expect(check.trusted).toBe(false);
    expect(check.reason).toMatch(/Around 0:[34]\d to 1:[12]\d the chart loses the recording/);
  });

  it("doesn't doubt a chart that covers the drums", { timeout: 30_000 }, () => {
    expect(runSync(job(song.drums, drumsAlone))!.check!.trusted).toBe(true);
  });
});

describe("checkInPlace", () => {
  const song = makeSong(3);

  it("leaves an exact chart exactly where it is", () => {
    const r = checkInPlace(audioFeatures(render(song, (t) => t, 82)), song.drums)!;
    expect(r.offsetMs).toBe(0);
    expect(r.check!.trusted).toBe(true);
    expect(r.warp).toBeUndefined();
  });

  it("absorbs the silence a decoder adds to an mp3", () => {
    const r = checkInPlace(audioFeatures(render(song, (t) => t + 0.025, 82)), song.drums)!;
    expect(r.offsetMs).toBeGreaterThanOrEqual(16);
    expect(r.offsetMs).toBeLessThanOrEqual(32);
  });

  it("settles which way a declared delay points by listening", () => {
    const audio = audioFeatures(render(song, (t) => t + 0.3, 82));
    expect(checkInPlace(audio, song.drums, [300, -300])!.offsetMs).toBeCloseTo(300, -1.5);
  });

  it("says so when the audio is a different recording", () => {
    const audio = audioFeatures(render(makeSong(50), (t) => t * 1.09 + 1.2, 90));
    const r = checkInPlace(audio, song.drums)!;
    expect(r.check!.trusted).toBe(false);
    expect(r.check!.reason).toBeTruthy();
  });
});

describe("alignments with a time map", () => {
  const warped: SongAlignment = {
    offsetMs: 999, // must be ignored when there is a warp
    tempoScale: 5,
    source: "auto",
    confidence: 1,
    warp: {
      anchors: [
        [0, 1],
        [10, 11],
        [20, 31],
      ],
      skip: [[12, 14]],
    },
  };

  it("follows the anchors, and carries on past either end", () => {
    expect(chartTimeToAudioTime(5, warped)).toBeCloseTo(6);
    expect(chartTimeToAudioTime(15, warped)).toBeCloseTo(21);
    expect(chartTimeToAudioTime(-1, warped)).toBeCloseTo(0);
    expect(chartTimeToAudioTime(21, warped)).toBeCloseTo(33);
  });

  it("still uses offset and tempo when there is no map", () => {
    expect(chartTimeToAudioTime(10, { offsetMs: 500, tempoScale: 0.9 })).toBeCloseTo(9.5);
  });

  it("nudges the whole map without bending it", () => {
    const moved = shiftAlignment(warped, -250);
    expect(chartTimeToAudioTime(5, moved)).toBeCloseTo(5.75);
    expect(chartTimeToAudioTime(15, moved)).toBeCloseTo(20.75);
    expect(chartTimeToAudioTime(5, warped)).toBeCloseTo(6); // original untouched
  });

  it("treats skipped ranges as half-open", () => {
    expect(isSkipped(warped.warp, 12)).toBe(true);
    expect(isSkipped(warped.warp, 14)).toBe(false);
    expect(isSkipped(undefined, 12)).toBe(false);
  });

  it("stores a fit in the shape songs use", () => {
    const song = makeSong(1, 30);
    const audio = audioFeatures(render(song, (t) => t + 2, 64));
    const a = toAlignment(autoSync(audio, song.drums, { bpm: 120 })!);
    expect(a.source).toBe("auto");
    expect(a.offsetMs).toBeCloseTo(2000, -2);
    expect(chartTimeToAudioTime(30, a)).toBeCloseTo(32, 1);
  });
});
