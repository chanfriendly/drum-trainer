/**
 * Rhythm-game charts: the one kind of import that needs nothing from the player,
 * so a wrong drum or a wrong time here is a wrong answer nobody will check.
 */

import { describe, expect, it } from "vitest";
import { writeMidi, type MidiEvent } from "midi-file";

import { hasGameDrums, parseGameChart, parseIni } from "../src/main/services/game-chart.js";
import { parseSng } from "../src/main/services/sng.js";
import { buildSng } from "./helpers/sng.js";

const bytes = (s: string) => new TextEncoder().encode(s);

/** 120 bpm at 192 ticks/beat, so 192 ticks = 0.5s. Then 60 bpm from tick 768. */
const chartFile = (notes: string[], song = "", level = "Expert") =>
  bytes(
    `[Song]\n{\n  Resolution = 192\n${song}}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n` +
      `  768 = B 60000\n}\n[Events]\n{\n}\n[${level}Drums]\n{\n${notes.map((n) => `  ${n}\n`).join("")}}\n`,
  );

const drumsAt = (chart: { time: number; midiNote: number }[]) =>
  chart.map((n) => [Number(n.time.toFixed(3)), n.midiNote]);

describe("parseGameChart (.chart)", () => {
  it("follows tempo changes to the millisecond", () => {
    const { chart, bpm } = parseGameChart(
      chartFile(["0 = N 0 0", "192 = N 1 0", "768 = N 0 0", "960 = N 1 0"]),
      "chart",
    );
    expect(bpm).toBe(120);
    expect(drumsAt(chart)).toEqual([
      [0, 36],
      [0.5, 38],
      [2, 36],
      [3, 38], // one beat at 60 bpm is a whole second
    ]);
  });

  it("tells cymbals from toms on a pro chart", () => {
    const { chart, warnings } = parseGameChart(
      chartFile([
        "0 = N 2 0", "0 = N 66 0", // yellow + cymbal marker
        "192 = N 2 0", // yellow alone = tom
        "384 = N 3 0", "384 = N 67 0",
        "480 = N 3 0",
        "576 = N 4 0", "576 = N 68 0",
        "672 = N 4 0",
        "768 = N 32 0", // second bass pedal
      ]),
      "chart",
    );
    expect(chart.map((n) => n.midiNote)).toEqual([42, 48, 51, 45, 49, 43, 35]);
    expect(warnings).toEqual([]);
  });

  it("undoes disco flip: the drummer never swapped hands", () => {
    const { chart } = parseGameChart(
      chartFile([
        "0 = N 1 0",
        "192 = E mix_3_drums0d",
        "192 = N 1 0", // red in a flipped section is really the hat
        "384 = N 2 0", "384 = N 66 0", // and yellow is really the snare
        "576 = E mix_3_drums0",
        "576 = N 1 0",
      ]),
      "chart",
    );
    expect(chart.map((n) => n.midiNote)).toEqual([38, 42, 38, 38]);
  });

  it("says so when toms and cymbals aren't distinguished", () => {
    const { chart, warnings } = parseGameChart(
      chartFile(["0 = N 0 0", "192 = N 2 0", "384 = N 3 0", "576 = N 4 0"]),
      "chart",
    );
    expect(chart.map((n) => n.midiNote)).toEqual([36, 42, 51, 49]);
    expect(warnings[0]).toMatch(/Pro Drums/);
  });

  it("uses the fullest chart there is, and warns when it isn't Expert", () => {
    const { chart, warnings } = parseGameChart(chartFile(["0 = N 0 0"], "", "Hard"), "chart");
    expect(chart).toHaveLength(1);
    expect(warnings.join()).toMatch(/hard/);
  });

  it("offers a declared delay in both directions, for the audio to settle", () => {
    const notes = ["0 = N 0 0"];
    expect(parseGameChart(chartFile(notes), "chart", { delay: "0" }).delaysMs).toEqual([]);
    expect(parseGameChart(chartFile(notes), "chart", { delay: "150" }).delaysMs).toEqual([150, -150]);
    expect(parseGameChart(chartFile(notes, "  Offset = -0.3\n"), "chart").delaysMs).toEqual([-300, 300]);
  });

  it("names the song from its details, without the colour codes", () => {
    const ini = parseIni("\uFEFF[song]\r\nname = <color=#fff>Song</color>\r\nartist = Band\r\n");
    expect(parseGameChart(chartFile(["0 = N 0 0"]), "chart", ini)).toMatchObject({
      title: "Song",
      artist: "Band",
    });
  });

  it("refuses a song nobody charted drums for", () => {
    const guitar = bytes("[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n");
    expect(hasGameDrums(guitar, "chart")).toBe(false);
    expect(() => parseGameChart(guitar, "chart")).toThrow(/no drum part/);
  });

  it("fails with a sentence, not a stack trace, on junk", () => {
    expect(() => parseGameChart(bytes("nonsense"), "mid")).toThrow(/Could not read that chart/);
  });
});

describe("parseGameChart (.mid)", () => {
  /** Absolute-tick events → a one-tempo Rock Band-style file. */
  function gameMidi(events: { tick: number; note: number; on: boolean }[]): Uint8Array {
    let last = 0;
    const track: MidiEvent[] = [
      { deltaTime: 0, meta: true, type: "trackName", text: "PART DRUMS" } as MidiEvent,
      ...[...events]
        .sort((a, b) => a.tick - b.tick)
        .map((e) => {
          const deltaTime = e.tick - last;
          last = e.tick;
          return {
            deltaTime,
            channel: 0,
            type: e.on ? "noteOn" : "noteOff",
            noteNumber: e.note,
            velocity: e.on ? 100 : 0,
          } as MidiEvent;
        }),
      { deltaTime: 0, meta: true, type: "endOfTrack" } as MidiEvent,
    ];
    const tempo: MidiEvent[] = [
      { deltaTime: 0, meta: true, type: "setTempo", microsecondsPerBeat: 500_000 } as MidiEvent,
      { deltaTime: 0, meta: true, type: "endOfTrack" } as MidiEvent,
    ];
    return Uint8Array.from(
      writeMidi({ header: { format: 1, numTracks: 2, ticksPerBeat: 480 }, tracks: [tempo, track] }),
    );
  }
  const hit = (tick: number, note: number, length = 60) => [
    { tick, note, on: true },
    { tick: tick + length, note, on: false },
  ];

  it("reads lanes as cymbals unless a tom marker covers them", () => {
    const data = gameMidi([
      ...hit(0, 96), // kick
      ...hit(480, 97), // red
      ...hit(960, 98), // yellow → hat
      ...hit(1440, 98), // yellow under a tom marker
      ...hit(1430, 110, 120),
      ...hit(1920, 100), // green → crash
    ]);
    expect(hasGameDrums(data, "mid")).toBe(true);
    expect(drumsAt(parseGameChart(data, "mid").chart)).toEqual([
      [0, 36],
      [0.5, 38],
      [1, 42],
      [1.5, 48],
      [2, 49],
    ]);
  });
});

describe("parseSng", () => {
  const audio = Uint8Array.from({ length: 700 }, (_, i) => (i * 7) & 255);
  const contents = [
    { name: "notes.chart", data: chartFile(["0 = N 0 0"]) },
    { name: "song.opus", data: audio },
  ];
  const sng = buildSng({ Name: "Song", artist: "Band é" }, contents);

  it("unpacks details and files byte for byte", () => {
    const { metadata, files } = parseSng(sng);
    expect(metadata).toEqual({ name: "Song", artist: "Band é" });
    expect(files.map((f) => f.name)).toEqual(["notes.chart", "song.opus"]);
    expect(files[1].data).toEqual(audio); // longer than 256, so the mask has wrapped
    expect(parseGameChart(files[0].data, "chart", metadata)).toMatchObject({
      title: "Song",
      artist: "Band é",
    });
  });

  it("accepts offsets counted from either place", () => {
    expect(parseSng(buildSng({}, contents, "data")).files[1].data).toEqual(audio);
  });

  it("rejects damaged files instead of reading past the end", () => {
    expect(() => parseSng(bytes("RIFF"))).toThrow(/Not a .sng/);
    for (const cut of [30, 80, sng.length - 10]) {
      expect(() => parseSng(sng.subarray(0, cut))).toThrow(/damaged/);
    }
    const lying = sng.slice();
    new DataView(lying.buffer).setInt32(42, 2_000_000_000, true); // first key's length
    expect(() => parseSng(lying)).toThrow(/damaged/);
  });
});
