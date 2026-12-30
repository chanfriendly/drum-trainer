import { describe, expect, it } from "vitest";

import { findBeats, mapSong, notesIn, shiftBars } from "../src/renderer/lib/song-map.js";
import type { PlayNote } from "../src/renderer/lib/play-notes.js";
import type { SongAlignment, SongStructure } from "../src/shared/types.js";

const inPlace: SongAlignment = { offsetMs: 0, tempoScale: 1, source: "auto", confidence: 1 };

/** A rock beat: kick on 1 and 3, snare on 2 and 4, eighths on the hat, a crash every 8 bars. */
function rock(bars: number, beatSec: (beat: number) => number, start = 0): PlayNote[] {
  const notes: PlayNote[] = [];
  let t = start;
  for (let beat = 0; beat < bars * 4; beat++) {
    const sec = beatSec(beat);
    notes.push({ audioTime: t, drumType: beat % 2 ? "snare" : "kick" });
    notes.push({ audioTime: t, drumType: beat % 32 === 0 ? "crash" : "hihat" });
    notes.push({ audioTime: t + sec / 2, drumType: "hihat" });
    t += sec;
  }
  return notes;
}

const grid = (bars: number, beat: number): SongStructure => ({
  beats: Array.from({ length: bars * 4 + 1 }, (_, i) => i * beat),
  bars: Array.from({ length: bars + 1 }, (_, i) => i * 4),
  sections: [],
});

describe("findBeats", () => {
  it("finds the beat and the one", () => {
    const { beats, bars } = findBeats(rock(24, () => 60 / 97, 3));
    const first = beats[bars.find((b) => beats[b] > 3 - 0.1) ?? 0];
    expect(first).toBeCloseTo(3, 1);
    expect((beats[60] - beats[20]) / 40).toBeCloseTo(60 / 97, 2);
  });

  it("follows a band that speeds up", () => {
    const beatSec = (beat: number): number => 0.6 - beat * 0.001;
    const { beats } = findBeats(rock(24, beatSec));
    const kicks = rock(24, beatSec).filter((n) => n.drumType === "kick");
    const on = kicks.filter((k) => beats.some((b) => Math.abs(b - k.audioTime) < 0.04));
    expect(on.length / kicks.length).toBeGreaterThan(0.95);
  });

  it("gives nothing for a handful of notes", () => {
    expect(findBeats(rock(1, () => 0.5).slice(0, 5))).toEqual({ beats: [], bars: [] });
  });
});

describe("mapSong", () => {
  it("cuts named sections into pieces of about eight bars, in the recording's time", () => {
    const structure = {
      ...grid(26, 0.5),
      sections: [
        { time: 0, name: "Verse 1" },
        { time: 32, name: "Chorus 1" },
      ],
    };
    const notes = rock(26, () => 0.5, 1);
    const alignment = { ...inPlace, offsetMs: 1000 };
    const { pieces } = mapSong({ structure, alignment, chartSource: "package" }, notes);
    // Ten bars of chorus stay in one piece: two left over aren't worth their own.
    expect(pieces).toEqual([
      { name: "Verse 1 (1 of 2)", from: 1, to: 17 },
      { name: "Verse 1 (2 of 2)", from: 17, to: 33 },
      { name: "Chorus 1", from: 33, to: 53 },
    ]);
  });

  it("numbers the bars when nobody named the sections", () => {
    const song = { structure: grid(16, 0.5), alignment: inPlace, chartSource: "midi" as const };
    const { pieces } = mapSong(song, rock(16, () => 0.5));
    expect(pieces.map((p) => p.name)).toEqual(["Bars 1–8", "Bars 9–16"]);
  });

  it("doesn't trust a MIDI whose beats have nothing to do with its notes", () => {
    const song = { structure: grid(60, 0.37), alignment: inPlace, chartSource: "midi" as const };
    const { beats } = mapSong(song, rock(24, () => 0.6));
    expect(beats[10] - beats[9]).toBeCloseTo(0.6, 1);
  });

  it("lets the player move a guessed bar line, and keeps it", () => {
    const alignment = { ...inPlace, offsetMs: 700, tempoScale: 1.01 };
    const song = { structure: null, alignment, chartSource: "transcribed" as const };
    const notes = rock(16, () => 0.6, 2);
    const before = mapSong(song, notes);
    expect(before.guessed).toBe(true);
    let after = before;
    for (let i = 0; i < 4; i++) {
      after = mapSong({ ...song, structure: shiftBars(after, alignment) }, notes);
      if (i === 0) expect(after.pieces[1].from).toBeCloseTo(before.pieces[1].from + 0.6, 1);
    }
    expect(after.guessed).toBe(true);
    expect(after.pieces.map((p) => p.name)).toEqual(before.pieces.map((p) => p.name));
    expect(after.pieces[1].from).toBeCloseTo(before.pieces[1].from, 2);
  });

  it("leaves out pieces with nothing to play", () => {
    const structure = {
      ...grid(16, 0.5),
      sections: [
        { time: 0, name: "Intro" },
        { time: 16, name: "Verse" },
      ],
    };
    const song = { structure, alignment: inPlace, chartSource: "package" as const };
    const { pieces } = mapSong(song, rock(8, () => 0.5, 16));
    expect(pieces.map((p) => p.name)).toEqual(["Verse"]);
  });

  it("puts a hit on the bar line in the bar it starts", () => {
    const notes: PlayNote[] = [1.99, 2, 3.98].map((audioTime) => ({ audioTime, drumType: "kick" }));
    expect(notesIn(notes, { from: 2, to: 4 }).map((n) => n.audioTime)).toEqual([1.99, 2]);
  });
});
