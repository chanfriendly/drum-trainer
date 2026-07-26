import { describe, expect, it } from "vitest";

import {
  DIFFICULTY_ORDER,
  reduceToDifficulty,
  type ReducibleNote,
} from "../src/shared/difficulty.js";
import type { DrumType } from "../src/shared/types.js";

/** A steady groove: 8th hats, quarter kicks, backbeat snare, one crash. */
function groove(bars: number, bpm = 136): ReducibleNote[] {
  const beat = 60 / bpm;
  const out: ReducibleNote[] = [];
  for (let b = 0; b < bars; b++) {
    const bar = b * beat * 4;
    for (let e = 0; e < 8; e++) out.push({ time: bar + e * (beat / 2), drumType: "hihat" });
    for (let q = 0; q < 4; q++) out.push({ time: bar + q * beat, drumType: "kick" });
    out.push({ time: bar + beat, drumType: "snare" });
    out.push({ time: bar + beat * 3, drumType: "snare" });
  }
  out.push({ time: 0, drumType: "crash" });
  return out.sort((a, b) => a.time - b.time);
}

const countLane = (notes: ReducibleNote[], lane: DrumType) =>
  notes.filter((n) => n.drumType === lane).length;

describe("reduceToDifficulty", () => {
  it("returns the identical array at Expert", () => {
    const notes = groove(8);
    expect(reduceToDifficulty(notes, "Expert")).toBe(notes);
  });

  it("produces a strict subset — never a new or moved note", () => {
    const notes = groove(8);
    for (const d of DIFFICULTY_ORDER) {
      const reduced = reduceToDifficulty(notes, d);
      for (const n of reduced) expect(notes).toContain(n);
    }
  });

  it("is monotonic: easier tiers never have more notes", () => {
    const notes = groove(16);
    const counts = DIFFICULTY_ORDER.map((d) => reduceToDifficulty(notes, d).length);
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]);
  });

  it("stays sorted by time", () => {
    const reduced = reduceToDifficulty(groove(16), "Medium");
    for (let i = 1; i < reduced.length; i++) {
      expect(reduced[i].time).toBeGreaterThanOrEqual(reduced[i - 1].time);
    }
  });

  it("thins the hi-hat hardest and never touches crashes", () => {
    const notes = groove(16);
    const medium = reduceToDifficulty(notes, "Medium");
    expect(countLane(medium, "crash")).toBe(countLane(notes, "crash"));
    // hi-hat loses a larger share than kick, which loses more than snare
    const share = (lane: DrumType) => countLane(medium, lane) / countLane(notes, lane);
    expect(share("hihat")).toBeLessThan(share("kick"));
    expect(share("kick")).toBeLessThan(share("snare"));
  });

  it("keeps the snare backbeat intact through Hard", () => {
    const notes = groove(16);
    const hard = reduceToDifficulty(notes, "Hard");
    expect(countLane(hard, "snare")).toBe(countLane(notes, "snare"));
  });

  it("leaves every lane represented rather than deleting one outright", () => {
    const notes = groove(16);
    const easy = reduceToDifficulty(notes, "Easy");
    for (const lane of ["hihat", "kick", "snare", "crash"] as DrumType[]) {
      expect(countLane(easy, lane)).toBeGreaterThan(0);
    }
  });

  it("spaces surviving notes of a thinned lane further apart", () => {
    const notes = groove(16);
    const gaps = (src: ReducibleNote[]) => {
      const t = src.filter((n) => n.drumType === "hihat").map((n) => n.time);
      return t.slice(1).map((v, i) => v - t[i]);
    };
    const before = Math.min(...gaps(notes));
    const after = Math.min(...gaps(reduceToDifficulty(notes, "Medium")));
    expect(after).toBeGreaterThan(before);
  });

  it("does not halve an evenly-spaced lane for a mild keep-fraction", () => {
    // Regression: min-gap thinning is a step function, so an evenly-spaced
    // quarter-note kick has no gap that keeps 90% — it jumps from all to half.
    // Taking the first step at-or-below target cut the kick in half at Hard and
    // made Hard and Medium identical. It must pick the closer step instead.
    const notes: ReducibleNote[] = Array.from({ length: 100 }, (_, i) => ({
      time: i * 0.45,
      drumType: "kick",
    }));
    const hard = reduceToDifficulty(notes, "Hard");
    expect(hard.length).toBeGreaterThan(notes.length * 0.6);
  });

  it("handles empty and single-note charts without throwing", () => {
    expect(reduceToDifficulty([], "Easy")).toEqual([]);
    const one: ReducibleNote[] = [{ time: 1, drumType: "hihat" }];
    expect(reduceToDifficulty(one, "Easy")).toHaveLength(1);
  });

  it("preserves caller fields on the note objects", () => {
    const notes = [
      { time: 0, drumType: "hihat" as DrumType, midiNote: 42 },
      { time: 1, drumType: "snare" as DrumType, midiNote: 38 },
    ];
    const reduced = reduceToDifficulty(notes, "Easy");
    for (const n of reduced) expect(n).toHaveProperty("midiNote");
  });

  it("thins an unknown lane not in the table rather than dropping it", () => {
    const notes: ReducibleNote[] = Array.from({ length: 20 }, (_, i) => ({
      time: i * 0.25,
      drumType: "ride",
    }));
    expect(reduceToDifficulty(notes, "Easy").length).toBeGreaterThan(0);
  });
});
