/**
 * How often is the beat worked out from the notes alone the real one?
 *
 *   npm run eval:beats -- <folder of .sng files>
 *
 * Game charts are drawn on exact beats, so they are the answer key for `findBeats`, which
 * Practice falls back on for songs whose chart doesn't say. Takes a few seconds.
 *
 * "tempo" is found/true beat length: 2.00 means it counts half as fast, which still loops
 * on the beat. "bars" is the share of found bar lines that are real ones.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { parseGameChart } from "../../src/main/services/game-chart.js";
import { parseSng } from "../../src/main/services/sng.js";
import { DEFAULT_MIDI_MAPPING } from "../../src/renderer/lib/drums.js";
import { buildPlayNotes } from "../../src/renderer/lib/play-notes.js";
import { findBeats } from "../../src/renderer/lib/song-map.js";

const NEAR_SEC = 0.05;
const folder = process.argv[2];
if (!folder) throw new Error("Usage: npm run eval:beats -- <folder of .sng files>");

/** Share of `found` with a true one beside it. */
function onTrue(found: number[], truth: number[]): number {
  const on = found.filter((t) => truth.some((x) => Math.abs(x - t) < NEAR_SEC));
  return found.length > 0 ? on.length / found.length : 0;
}
const spacing = (x: number[]): number => (x[x.length - 1] - x[0]) / (x.length - 1);

let [beatsRight, barsRight, songs] = [0, 0, 0];
for (const file of fs.readdirSync(folder).filter((f) => f.endsWith(".sng"))) {
  const { metadata, files } = parseSng(new Uint8Array(fs.readFileSync(path.join(folder, file))));
  const chart = files.find((f) => /^notes\.(chart|mid)$/i.test(f.name));
  if (!chart) continue;
  const format = /chart$/i.test(chart.name) ? "chart" : "mid";
  const { chart: notes, structure } = parseGameChart(chart.data, format, metadata);
  const inPlace = { offsetMs: 0, tempoScale: 1, source: "auto" as const, confidence: 1 };
  const played = buildPlayNotes(notes, DEFAULT_MIDI_MAPPING, inPlace);
  const [from, to] = [played[0].audioTime - 0.1, played[played.length - 1].audioTime + 0.1];
  const inSong = (t: number): boolean => t >= from && t <= to;

  const truth = structure.beats.filter(inSong);
  const found = findBeats(played);
  const beats = onTrue(found.beats.filter(inSong), truth);
  const bars = onTrue(
    found.bars.map((b) => found.beats[b]).filter(inSong),
    structure.bars.map((b) => structure.beats[b]),
  );
  songs++;
  if (beats > 0.9) beatsRight++;
  if (bars > 0.9) barsRight++;
  const show = (x: number): string => `${Math.round(x * 100)}%`.padStart(5);
  const tempo = (spacing(found.beats) / spacing(truth)).toFixed(2);
  console.log(`${file.slice(0, 44).padEnd(46)} beats ${show(beats)}  tempo ${tempo}  bars ${show(bars)}`);
}
console.log(`\nBeat right on ${beatsRight} of ${songs}, bar line on ${barsRight} of ${songs}.`);
