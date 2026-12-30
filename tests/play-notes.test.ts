/** Every silent way to be unfair to the player: phantom misses and unhittable notes. */

import { describe, expect, it } from "vitest";

import { buildPlayNotes } from "../src/renderer/lib/play-notes.js";
import type { ChartNote, DrumType, SongAlignment } from "../src/shared/types.js";

const MAP: Record<number, DrumType> = { 36: "kick", 38: "snare", 42: "hihat", 54: "hihat" };
const STILL: SongAlignment = { offsetMs: 0, tempoScale: 1, source: "auto", confidence: 1 };
const at = (time: number, midiNote: number): ChartNote => ({ time, midiNote, velocity: 100 });

describe("buildPlayNotes", () => {
  it("collapses two notes that land on one pad at once", () => {
    const notes = buildPlayNotes([at(1, 42), at(1, 54), at(1.005, 42), at(1, 36)], MAP, STILL);
    expect(notes.map((n) => n.drumType).sort()).toEqual(["hihat", "kick"]);
  });

  it("keeps a flam and fast doubles", () => {
    expect(buildPlayNotes([at(1, 38), at(1.03, 38), at(1.1, 38)], MAP, STILL)).toHaveLength(3);
  });

  it("drops unmapped notes rather than making them misses", () => {
    expect(buildPlayNotes([at(1, 75), at(2, 36)], MAP, STILL)).toHaveLength(1);
  });

  it("drops what the recording doesn't contain", () => {
    const alignment: SongAlignment = {
      ...STILL,
      warp: { anchors: [[0, 0], [10, 10], [14, 10.001], [20, 16]], skip: [[10, 14]] },
    };
    const notes = buildPlayNotes([at(9, 36), at(11, 36), at(13, 38), at(15, 36)], MAP, alignment);
    expect(notes.map((n) => Math.round(n.audioTime))).toEqual([9, 11]);
  });

  it("drops notes that fall before the audio starts", () => {
    const early = { ...STILL, offsetMs: -1500 };
    expect(buildPlayNotes([at(1, 36), at(2, 36)], MAP, early)).toMatchObject([
      { audioTime: 0.5, drumType: "kick" },
    ]);
  });
});
