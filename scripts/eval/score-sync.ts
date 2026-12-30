/**
 * Does automatic sync find the right place? Run on whole songs with a known answer.
 *
 *   npm run eval:sync -- <folder> [seed] [odd|even]
 *
 * To change sync without fooling yourself: try things on the odd songs, and only when
 * the design is settled run the even ones with a seed you haven't used.
 *
 * The folder holds, per song: the recording, `Name.generated.mid` (notes made FROM
 * that recording, so already in its time) and optionally `Name.stem.wav` (its drums).
 * The songs are nobody's to publish, so they stay out of the repo.
 *
 * WHERE THE TRUTH COMES FROM. A generated chart's notes sit where the recording's
 * hits are. This bends one into the kind of MIDI people download (wrong tempo, drift,
 * sloppy and missing notes, bars added or left out), remembers where every note came
 * from, and asks sync to undo it. Transcription mistakes don't matter: the question is
 * where the notes go, not whether they are the right notes.
 *
 * It is kinder than real life in one way: every note was audible to the drum model.
 * So also run the songs that have human MIDIs, and listen.
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { parseChart } from "../../src/main/services/chart.js";
import { ANALYSIS_SAMPLE_RATE, chartTimeToAudioTime, isSkipped } from "../../src/renderer/lib/alignment.js";
import { audioFeatures, autoSync, leavesGaps, listenWithStem, toAlignment, type AudioFeatures, type AutoSyncResult } from "../../src/renderer/lib/autosync.js";
import type { ChartNote } from "../../src/shared/types.js";

const AUDIO = [".mp3", ".flac", ".wav", ".m4a", ".ogg"];

type Edit = "none" | "extra bars" | "extra section" | "missing section";
const EDITS: Edit[] = ["none", "extra bars", "missing section", "none", "extra section"];

interface Note extends ChartNote {
  /** Where it belongs in the recording. An added bar is a copy, so it belongs where its original does. */
  truth: number;
}

/** Small seeded generator, so a run can be repeated exactly. */
function random(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), h | 1);
    h ^= h + Math.imul(h ^ (h >>> 7), h | 61);
    return ((h ^ (h >>> 14)) >>> 0) / 4294967296;
  };
}

/** Beats per minute, from how the hits repeat. A real MIDI would simply say. */
function tempoOf(notes: ChartNote[]): number {
  const FPS = 100;
  const x = new Float32Array(Math.ceil((notes[notes.length - 1].time + 1) * FPS));
  for (const n of notes) x[Math.round(n.time * FPS)] += 1;
  let best = { bpm: 120, value: -1 };
  for (let bpm = 80; bpm < 160; bpm += 0.5) {
    let value = 0;
    for (const beats of [1, 2, 4]) {
      const lag = Math.round((beats * 60 * FPS) / bpm);
      for (let i = lag; i < x.length; i++) if (x[i]) value += x[i] * (x[i - lag] + 0.5 * ((x[i - lag - 1] ?? 0) + (x[i - lag + 1] ?? 0)));
    }
    if (value > best.value) best = { bpm, value };
  }
  return best.bpm;
}

/** Turn a correct chart into one someone might download. */
function distort(real: ChartNote[], edit: Edit, rand: () => number): { chart: Note[]; bpm: number } {
  const between = (a: number, b: number): number => a + (b - a) * rand();
  const barSec = 240 / tempoOf(real);
  let notes: Note[] = real.map((n) => ({ ...n, truth: n.time }));

  const [start, end] = [real[0].time, real[real.length - 1].time];
  const at = between(start + 0.25 * (end - start), start + 0.65 * (end - start));
  if (edit === "extra bars" || edit === "extra section") {
    const length = barSec * (edit === "extra bars" ? 2 : Math.round(between(15, 35) / barSec));
    const from = Math.max(start, at - length);
    const copy = notes.filter((n) => n.time >= from && n.time < from + length);
    notes = [
      ...notes.filter((n) => n.time < at),
      ...copy.map((n) => ({ ...n, time: n.time - from + at })),
      ...notes.filter((n) => n.time >= at).map((n) => ({ ...n, time: n.time + length })),
    ];
  } else if (edit === "missing section") {
    const length = barSec * Math.round(between(12, 25) / barSec);
    notes = notes
      .filter((n) => n.time < at || n.time >= at + length)
      .map((n) => (n.time < at ? n : { ...n, time: n.time - length }));
  }

  const tempo = rand() < 0.5 ? between(0.85, 1.18) : between(0.98, 1.02);
  const lead = between(0, 6) - start;
  const [sway, period] = [between(0, 0.2), between(60, 150)];
  const kit = [36, 38, 42, 47, 49];
  const chart = notes
    .filter(() => rand() > 0.1)
    .map((n) => ({
      ...n,
      midiNote: rand() < 0.05 ? kit[Math.floor(rand() * kit.length)] : n.midiNote,
      time: Math.max(0, (n.time + lead) * tempo + sway * Math.sin((2 * Math.PI * n.time) / period) + 0.016 * (rand() + rand() - 1)),
    }))
    .sort((a, b) => a.time - b.time);
  return { chart, bpm: 240 / barSec / tempo };
}

export interface Row {
  song: string;
  heard: "mix" | "stem" | "app";
  test: Edit | "wrong song";
  /** Share of the hits the chart has that it puts within 50ms of the real thing. */
  placed: number;
  /** Seconds of drumming left with no notes that a perfect answer would have covered. */
  hole: number;
  trusted: boolean;
  margin: number;
  weakest: number;
  skill: number;
  reason: string | null;
}

const BIN = 2;
const bins = (times: number[]): Set<number> => new Set(times.map((t) => Math.floor(t / BIN)));

/** What the app does: the mix, and if that leaves doubt or gaps, the drums alone. */
function runLikeTheApp(song: string, test: Row["test"], mix: AudioFeatures, stem: AudioFeatures | null, chart: Note[], bpm: number): Row[] {
  const first = autoSync(mix, chart, { bpm });
  const rows = [score(song, "mix", test, first, chart)];
  if (stem) {
    const second = autoSync(stem, chart, { bpm, secondListen: () => first?.warp ?? null });
    rows.push(score(song, "stem", test, second, chart));
  }
  const settled = first?.report.trusted && !leavesGaps(chart, toAlignment(first), mix.levels);
  return [...rows, { ...rows[settled || !stem ? 0 : 1], heard: "app" }];
}

function score(song: string, heard: Row["heard"], test: Row["test"], found: AutoSyncResult | null, chart: Note[]): Row {
  const row: Row = { song, heard, test, placed: 0, hole: 0, trusted: false, margin: 0, weakest: 0, skill: 0, reason: "no answer" };
  if (!found) return row;
  const alignment = toAlignment(found);
  const { report } = found;
  row.trusted = report.trusted;
  row.reason = report.reason;
  row.margin = report.margin;
  row.weakest = report.weakest;
  row.skill = (report.hitRate - report.chanceRate) / Math.max(0.05, 1 - report.chanceRate);
  if (test === "wrong song") return row;

  // Counted per hit in the recording: when a bar was doubled, either copy will do.
  const right = chart.filter(
    (n) => !isSkipped(alignment.warp, n.time) && Math.abs(chartTimeToAudioTime(n.time, alignment) - n.truth) <= 0.05,
  );
  row.placed = new Set(right.map((n) => n.truth)).size / new Set(chart.map((n) => n.truth)).size;
  const covered = bins(
    chart.filter((n) => !isSkipped(alignment.warp, n.time)).map((n) => chartTimeToAudioTime(n.time, alignment)),
  );
  row.hole = BIN * [...bins(chart.map((n) => n.truth))].filter((b) => ![-1, 0, 1].some((d) => covered.has(b + d))).length;
  return row;
}

function loadMono(file: string): Float32Array {
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-ac", "1", "-ar", `${ANALYSIS_SAMPLE_RATE}`, "-f", "f32le", "-"],
    { maxBuffer: 1 << 30 },
  );
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

function songsIn(folder: string): string[] {
  const names = fs.readdirSync(folder).filter((f) => f.endsWith(".generated.mid"));
  return names.map((f) => f.slice(0, -".generated.mid".length)).sort();
}

const chartOf = (folder: string, name: string): ChartNote[] =>
  parseChart(new Uint8Array(fs.readFileSync(path.join(folder, `${name}.generated.mid`)))).chart;

function scoreSong(folder: string, seed: string, index: number): Row[] {
  const songs = songsIn(folder);
  const name = songs[index];
  const audio = fs.readdirSync(folder).find((f) => AUDIO.includes(path.extname(f)) && path.parse(f).name === name);
  if (!audio) return [];
  const mix = audioFeatures(loadMono(path.join(folder, audio)));
  const stemFile = path.join(folder, `${name}.stem.wav`);
  const stem = fs.existsSync(stemFile) ? listenWithStem(mix, audioFeatures(loadMono(stemFile))) : null;

  const edit = EDITS[(index + Number(seed)) % EDITS.length];
  const mine = distort(chartOf(folder, name), edit, random(`${seed}/${name}`));
  // Someone else's chart, to see whether sync notices.
  const other = songs[(index + 1 + (Number(seed) % (songs.length - 1))) % songs.length];
  const theirs = distort(chartOf(folder, other), "none", random(`${seed}/${other}/wrong`));
  return [
    ...runLikeTheApp(name, edit, mix, stem, mine.chart, mine.bpm),
    ...runLikeTheApp(name, "wrong song", mix, stem, theirs.chart, theirs.bpm),
  ];
}

/** One process per song, a few at a time: each needs its own few hundred MB. */
async function main(folder: string, seed: string, which: string): Promise<void> {
  const songs = songsIn(folder);
  const todo = songs.map((_, i) => i).filter((i) => which === "all" || (i % 2 === 1) === (which === "odd"));
  const rows: Row[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < todo.length) {
      const index = todo[next++];
      const child = spawn("npx", ["vite-node", fileURLToPath(import.meta.url), folder, seed, String(index)], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      await new Promise((done) => child.on("close", done));
      const line = out.split("\n").find((l) => l.startsWith("["));
      if (line) rows.push(...(JSON.parse(line) as Row[]));
      else console.log(`${songs[index]}: FAILED\n${out}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, os.cpus().length - 2) }, worker));

  const cell = (x: number): string => `${Math.round(100 * x)}%`.padStart(5);
  console.log("song                           heard edit             placed  hole  badge  margin skill");
  for (const r of rows.filter((x) => x.test !== "wrong song" && x.heard !== "app").sort((a, b) => a.song.localeCompare(b.song))) {
    console.log(
      r.song.slice(0, 30).padEnd(31) + r.heard.padEnd(6) + r.test.padEnd(16),
      cell(r.placed), `${r.hole}s`.padStart(5), r.trusted ? "  none " : " check ", r.margin.toFixed(3).padStart(7), r.skill.toFixed(2).padStart(5),
    );
  }
  for (const heard of ["mix", "stem", "app"] as const) {
    const own = rows.filter((r) => r.heard === heard && r.test !== "wrong song");
    const wrong = rows.filter((r) => r.heard === heard && r.test === "wrong song");
    const placed = own.filter((r) => r.placed >= 0.75);
    console.log(
      `\n${heard}: ${own.length} songs | placed ${placed.length} | no badge ${own.filter((r) => r.trusted).length}` +
        ` | no badge but misplaced ${own.filter((r) => r.trusted && r.placed < 0.75).length}` +
        ` | badged but right ${placed.filter((r) => !r.trusted).length}` +
        ` | seconds left empty ${own.reduce((s, r) => s + r.hole, 0)}` +
        ` | wrong song, no badge ${wrong.filter((r) => r.trusted).length} of ${wrong.length}`,
    );
  }
  if (process.env.ROWS) fs.writeFileSync(process.env.ROWS, JSON.stringify(rows));
}

const [folder, seed = "1", which = "all"] = process.argv.slice(2);
if (!folder) {
  console.error("Usage: npm run eval:sync -- <folder of recordings + Name.generated.mid> [seed] [odd|even]");
  process.exit(1);
}
if (/^\d+$/.test(which)) console.log(JSON.stringify(scoreSong(folder, seed, Number(which))));
else await main(folder, seed, which);
