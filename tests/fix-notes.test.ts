import { describe, expect, it } from "vitest";

import { audioTimeToChartTime, chartTimeToAudioTime } from "../src/renderer/lib/alignment.js";
import { addHit, removeHit, snap } from "../src/renderer/lib/fix-notes.js";
import { buildPlayNotes } from "../src/renderer/lib/play-notes.js";
import type { DrumType, SongAlignment } from "../src/shared/types.js";

const MAP: Record<number, DrumType> = { 36: "kick", 38: "snare", 40: "snare", 42: "hihat" };
const bent: SongAlignment = {
  offsetMs: 0,
  tempoScale: 1,
  source: "auto",
  confidence: 1,
  warp: { anchors: [[0, 2], [10, 12.5], [20, 22]], skip: [] },
};
const chart = [
  { time: 1, midiNote: 36, velocity: 90 },
  { time: 1, midiNote: 40, velocity: 90 },
  { time: 1.005, midiNote: 38, velocity: 90 },
  { time: 3, midiNote: 40, velocity: 90 },
  { time: 3, midiNote: 77, velocity: 90 },
];

describe("fixing notes", () => {
  it("goes from the recording to the chart and back", () => {
    for (const alignment of [bent, { ...bent, warp: undefined, offsetMs: -800, tempoScale: 1.02 }]) {
      for (const t of [0, 4.2, 10, 17, 30]) {
        expect(audioTimeToChartTime(chartTimeToAudioTime(t, alignment), alignment)).toBeCloseTo(t, 9);
      }
    }
  });

  it("puts a hit where the player pointed, as this song's own snare", () => {
    const next = addHit({ chart, alignment: bent }, MAP, "snare", 7.3);
    const added = next.find((n) => !chart.includes(n));
    expect(added?.midiNote).toBe(40);
    const seen = buildPlayNotes(next, MAP, bent).filter((n) => n.drumType === "snare");
    expect(seen.some((n) => Math.abs(n.audioTime - 7.3) < 1e-6)).toBe(true);
    expect(next.map((n) => n.time)).toEqual([...next.map((n) => n.time)].sort((a, b) => a - b));
  });

  it("takes out the whole hit the player sees, and only that", () => {
    const [, snare] = buildPlayNotes(chart, MAP, bent);
    const next = removeHit({ chart, alignment: bent }, MAP, "snare", snare.audioTime);
    expect(next.map((n) => n.midiNote)).toEqual([36, 40, 77]);
  });

  it("uses a pad the player's mapping knows", () => {
    const kit: Record<number, DrumType> = { 36: "kick", 99: "ride" };
    expect(addHit({ chart, alignment: bent }, kit, "ride", 5).some((n) => n.midiNote === 99)).toBe(true);
  });

  it("snaps to the grid, or to a hit already there", () => {
    const beats = [0, 0.5, 1, 1.5];
    expect(snap(0.61, beats, 4, [])).toBeCloseTo(0.625);
    expect(snap(0.61, beats, 4, [0.64])).toBe(0.64);
    expect(snap(0.66, beats, 6, [])).toBeCloseTo(0.6667, 3);
    expect(snap(1.62, beats, 4, [])).toBeCloseTo(1.625);
    expect(snap(-0.01, beats, 4, [])).toBeCloseTo(0);
  });
});
