/** Finding passages the recording has drums in and the chart doesn't. */

import { describe, expect, it } from "vitest";

import { emptyStretches, LEVEL_SEC, loudness, missingPassages } from "../src/renderer/lib/coverage.js";

/** Half-second loudness for a recording that is loud except in the given ranges. */
const recording = (seconds: number, quiet: [number, number][] = [], bleed = 0): Float32Array =>
  Float32Array.from({ length: seconds / LEVEL_SEC }, (_, i) =>
    quiet.some(([a, b]) => i * LEVEL_SEC >= a && i * LEVEL_SEC < b) ? bleed : 0.2,
  );
const notes = (from: number, to: number): number[] =>
  Array.from({ length: (to - from) * 2 }, (_, i) => from + i / 2);

describe("emptyStretches", () => {
  it("finds a hole in the middle, a late start and an early end", () => {
    const found = emptyStretches([...notes(10, 40), ...notes(60, 90)], recording(100));
    expect(found.map(({ from, to }) => [Math.round(from), Math.round(to)])).toEqual([
      [0, 10],
      [40, 60],
      [90, 100],
    ]);
  });

  it("says nothing about a chart that covers the recording, or a short rest", () => {
    expect(emptyStretches(notes(0, 100), recording(100))).toEqual([]);
    expect(emptyStretches([...notes(0, 40), ...notes(44, 100)], recording(100))).toEqual([]);
  });

  it("ignores passages where nobody is drumming, even with a little bleed", () => {
    const quiet: [number, number][] = [[0, 20], [50, 70]];
    const chart = [...notes(20, 50), ...notes(70, 100)];
    expect(emptyStretches(chart, recording(100, quiet, 0.01))).toEqual([]);
  });

  it("reports only the part of a hole that has drums in it", () => {
    const [only, ...rest] = emptyStretches(notes(30, 100), recording(100, [[0, 20]]));
    expect(only).toEqual({ from: 20, to: 30 });
    expect(rest).toEqual([]);
  });

  it("copes with silence and with no notes at all", () => {
    expect(emptyStretches([], new Float32Array(200))).toEqual([]);
    expect(emptyStretches([], new Float32Array(0))).toEqual([]);
    expect(emptyStretches([], recording(100))).toEqual([{ from: 0, to: 100 }]);
  });
});

describe("missingPassages", () => {
  it("lets a short outro go, but not a missing verse", () => {
    expect(missingPassages(notes(0, 93), recording(100))).toEqual([]);
    expect(missingPassages([...notes(0, 40), ...notes(60, 100)], recording(100))).toHaveLength(1);
  });
});

describe("loudness", () => {
  it("gives one level per half second, including a short last one", () => {
    const levels = loudness(new Float32Array(1200).fill(0.5), 1000);
    expect([...levels]).toEqual([0.5, 0.5, 0.5]);
  });
});
