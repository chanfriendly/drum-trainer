import { describe, expect, it } from "vitest";
import tonejs from "@tonejs/midi";

import { parseChart } from "../src/main/services/chart.js";
import { songStructure } from "../src/main/services/structure.js";

const at120 = (tick: number): number => tick / 192 / 2;

describe("songStructure", () => {
  it("counts beats and bars through a change of time signature", () => {
    const { beats, bars } = songStructure({
      ticksPerQuarter: 192,
      signatures: [
        { tick: 0, beats: 4, unit: 4 },
        { tick: 768, beats: 7, unit: 8 },
      ],
      sections: [],
      lastTick: 768 + 672,
      toSeconds: at120,
    });
    expect(beats.slice(0, 6)).toEqual([0, 0.5, 1, 1.5, 2, 2.25]);
    expect(bars.slice(0, 3)).toEqual([0, 4, 11]);
  });

  it("starts at the first beat even when the file declares its signature late", () => {
    const map = { ticksPerQuarter: 192, sections: [], lastTick: 1536, toSeconds: at120 };
    const { bars } = songStructure({ ...map, signatures: [{ tick: 768, beats: 3, unit: 4 }] });
    expect(bars.slice(0, 3)).toEqual([0, 4, 7]);
  });

  it("makes section names fit for people", () => {
    const names = ["gtr_intro", "<b>Chorus 1</b>", "  "];
    const { sections } = songStructure({
      ticksPerQuarter: 192,
      signatures: [],
      sections: names.map((name, i) => ({ tick: i * 768, name })),
      lastTick: 3000,
      toSeconds: at120,
    });
    expect(sections).toEqual([
      { time: 0, name: "Gtr intro" },
      { time: 2, name: "Chorus 1" },
    ]);
  });

  it("follows a MIDI's tempo changes", () => {
    const midi = new tonejs.Midi();
    midi.header.fromJSON({
      name: "",
      ppq: 480,
      meta: [{ ticks: 1920, type: "marker", text: "Verse" }],
      tempos: [
        { bpm: 120, ticks: 0 },
        { bpm: 60, ticks: 1920 },
      ],
      timeSignatures: [{ timeSignature: [4, 4], ticks: 0 }],
      keySignatures: [],
    } as never);
    const track = midi.addTrack();
    track.channel = 9;
    for (let i = 0; i < 16; i++) track.addNote({ midi: 36, ticks: i * 480, durationTicks: 60 });
    const { structure } = parseChart(midi.toArray());
    expect(structure.beats.slice(2, 7)).toEqual([1, 1.5, 2, 3, 4]);
    expect(structure.sections).toEqual([{ time: 2, name: "Verse" }]);
  });
});
