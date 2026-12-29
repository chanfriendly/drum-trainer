/**
 * Intake — "here are some files" → "here is what they make".
 *
 * The player shouldn't have to know which of their files is the chart, which is
 * the audio and which is a drum stem, or that any of those words exist. They
 * hand over whatever they have; this sorts it into the best song it can make.
 *
 * Best first:
 *   package     a game song folder or .sng — charted against this exact audio
 *   midi        a recording + a MIDI — the app lines them up itself
 *   audio       a recording alone — a chart would have to be generated, which is
 *               never done without being asked for (CLAUDE.md critical rule 2)
 *
 * Decides from names and file types only; contents are checked at import.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { ImportPlan, IntakeResult } from "../../shared/types.js";
import { hasGameDrums } from "./game-chart.js";

export const AUDIO_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac"];
export const MIDI_EXTENSIONS = ["mid", "midi"];

const ext = (p: string): string => path.extname(p).slice(1).toLowerCase();
const base = (p: string): string => path.basename(p, path.extname(p));
const isAudio = (p: string): boolean => AUDIO_EXTENSIONS.includes(ext(p));
const isMidi = (p: string): boolean => MIDI_EXTENSIONS.includes(ext(p));

/** The names rhythm games look for. They play every one of these at once. */
const GAME_TRACK = /^(song|guitar|bass|rhythm|keys|vocals(_[12])?|drums(_[1-4])?)$/i;

/** Is this one of the tracks a game would play? Used for files inside a .sng. */
export const isGameAudio = (name: string): boolean => isAudio(name) && GAME_TRACK.test(base(name));

const DRUM_STEM = /(^|[^a-z])drums?([^a-z]|$)/i;
const NOT_DRUMS = /(no|without|minus|less)[ _-]*drums?|drumless/i;
const OTHER_STEM =
  /(^|[^a-z])(bass|vocals?|guitars?|other|piano|keys|synths?|instrumental|accompaniment)([^a-z]|$)/i;

/** Things people reasonably try, and what to do instead. */
const ADVICE: Record<string, string> = {
  zip: "Unzip it first, then drop the folder in.",
  rar: "Unpack it first, then drop the folder in.",
  "7z": "Unpack it first, then drop the folder in.",
  gp: "Open it in Guitar Pro and export as MIDI, then use that.",
  gp3: "Open it in Guitar Pro and export as MIDI, then use that.",
  gp4: "Open it in Guitar Pro and export as MIDI, then use that.",
  gp5: "Open it in Guitar Pro and export as MIDI, then use that.",
  gpx: "Open it in Guitar Pro and export as MIDI, then use that.",
  mscz: "Open it in MuseScore and export as MIDI, then use that.",
  musicxml: "Open it in MuseScore and export as MIDI, then use that.",
  mxl: "Open it in MuseScore and export as MIDI, then use that.",
  pdf: "Sheet music pictures can't be read. Look for a MIDI of the song.",
  mogg: "Rock Band audio in this form can't be opened. Look for the song as a folder or .sng.",
  rb3con: "Rock Band console files can't be opened. Look for the song as a folder or .sng.",
};

/** Files a song folder contains that need no comment. */
const EXPECTED = /\.(ini|png|jpe?g|webp|gif|txt|mp4|webm|avi|json|lrc|srt|ds_store)$/i;

const MAX_DEPTH = 5;

export async function inspect(paths: string[]): Promise<IntakeResult> {
  const plans: ImportPlan[] = [];
  const problems: string[] = [];
  const loose: string[] = [];
  const seenFolders = new Set<string>();

  for (const p of paths) {
    const stat = await fs.stat(p).catch(() => null);
    if (!stat) {
      problems.push(`Could not open “${path.basename(p)}”.`);
    } else if (stat.isDirectory()) {
      await visitFolder(p, 0);
    } else if (ext(p) === "sng") {
      plans.push(sngPlan(p));
    } else if (ext(p) === "chart" || /^notes\.mid$/i.test(path.basename(p))) {
      // Someone picked the chart out of its folder; the folder is the song.
      const plan = seenFolders.has(path.dirname(p)) ? null : await gameFolder(path.dirname(p));
      seenFolders.add(path.dirname(p));
      if (plan) plans.push(plan);
      else loose.push(p);
    } else {
      loose.push(p);
    }
  }
  pairLoose(loose);
  return { plans, problems };

  async function visitFolder(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH || seenFolders.has(dir)) return;
    seenFolders.add(dir);
    const game = await gameFolder(dir);
    if (game) {
      plans.push(game);
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = entries.filter((e) => e.isFile() && !e.name.startsWith("."));
    for (const e of files) if (ext(e.name) === "sng") plans.push(sngPlan(path.join(dir, e.name)));
    pairLoose(files.filter((e) => ext(e.name) !== "sng").map((e) => path.join(dir, e.name)));
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) {
        await visitFolder(path.join(dir, e.name), depth + 1);
      }
    }
  }

  /** A folder holding notes.chart/notes.mid and audio, or null if it isn't one. */
  async function gameFolder(dir: string): Promise<ImportPlan | null> {
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const charts = names.filter((n) => /^notes\.(chart|mid)$/i.test(n) || ext(n) === "chart");
    if (charts.length === 0) return null;

    const audio = names.filter(isAudio);
    let tracks = audio.filter((n) => GAME_TRACK.test(base(n)));
    // A few charts name their audio after the song. "preview" is a clip of it.
    if (tracks.length === 0) tracks = audio.filter((n) => !/^(preview|crowd)$/i.test(base(n)));
    if (tracks.length === 0) return null;

    for (const chart of charts) {
      const file = path.join(dir, chart);
      const data = await fs.readFile(file).catch(() => null);
      if (data && hasGameDrums(data, ext(chart) === "chart" ? "chart" : "mid")) {
        return {
          kind: "package",
          name: path.basename(dir),
          audioPaths: tracks.map((n) => path.join(dir, n)),
          chartPath: file,
          drumStemPath: null,
        };
      }
    }
    problems.push(`“${path.basename(dir)}” has no drum part charted — only other instruments.`);
    return null;
  }

  /** Loose audio and MIDI files: work out who belongs to whom. */
  function pairLoose(files: string[]): void {
    const midis: string[] = [];
    const audio: string[] = [];
    for (const f of files) {
      if (isAudio(f)) audio.push(f);
      else if (isMidi(f) || ext(f) === "chart") midis.push(f);
      else if (ADVICE[ext(f)]) problems.push(`“${path.basename(f)}”: ${ADVICE[ext(f)]}`);
      else if (!EXPECTED.test(f)) problems.push(`Don't know what to do with “${path.basename(f)}”.`);
    }

    const { songs, drumStem } = groupAudio(audio);
    const unclaimed = new Set(midis);
    // Most alike first, so with several songs each finds its own MIDI.
    const pairs = songs
      .flatMap((song) => midis.map((midi) => ({ song, midi, like: likeness(song.name, base(midi)) })))
      .sort((a, b) => b.like - a.like);
    const chosen = new Map<(typeof songs)[number], string>();
    for (const { song, midi, like } of pairs) {
      if (chosen.has(song) || !unclaimed.has(midi)) continue;
      // With one song there is nothing to confuse it with: they came together.
      if (like === 0 && songs.length > 1) continue;
      chosen.set(song, midi);
      unclaimed.delete(midi);
    }
    for (const song of songs) {
      const chartPath = chosen.get(song) ?? null;
      plans.push({
        kind: chartPath ? "midi" : "audio",
        name: song.name,
        audioPaths: song.paths,
        chartPath,
        drumStemPath: songs.length === 1 ? drumStem : null,
      });
    }
    for (const midi of unclaimed) {
      const file = `“${path.basename(midi)}”`;
      problems.push(
        songs.length === 0
          ? `${file} needs the song's audio too. Add both together.`
          : songs.length === 1
            ? `Ignored ${file}: a song uses one MIDI, and another one was closer.`
            : `Couldn't tell which song ${file} belongs to. Add it with just its audio.`,
      );
    }
  }
}

function sngPlan(p: string): ImportPlan {
  return { kind: "package", name: base(p), audioPaths: [], chartPath: p, drumStemPath: null };
}

interface AudioGroup {
  name: string;
  paths: string[];
}

/** Separate full recordings from the pieces a stem splitter makes of one. */
function groupAudio(audio: string[]): { songs: AudioGroup[]; drumStem: string | null } {
  if (audio.length <= 1) {
    return { songs: audio.map((p) => ({ name: base(p), paths: [p] })), drumStem: null };
  }
  const isDrumStem = (p: string): boolean => DRUM_STEM.test(base(p)) && !NOT_DRUMS.test(base(p));
  const drums = audio.filter(isDrumStem);
  const others = audio.filter(
    (p) => !isDrumStem(p) && (OTHER_STEM.test(base(p)) || NOT_DRUMS.test(base(p))),
  );
  const full = audio.filter((p) => !drums.includes(p) && !others.includes(p));

  // "Drums" in a title is only a stem if there is something for it to be a stem OF.
  if (drums.length !== 1) {
    return { songs: audio.map((p) => ({ name: base(p), paths: [p] })), drumStem: null };
  }
  const drumStem = drums[0];
  if (full.length > 0) return { songs: full.map((p) => ({ name: base(p), paths: [p] })), drumStem };

  // Only pieces, no full recording: adding the pieces back together IS the song.
  const name = base(drumStem).replace(DRUM_STEM, " ").replace(/[\s_()[\]-]+$/g, "").trim();
  return {
    songs: [
      { name: name || path.basename(path.dirname(drumStem)), paths: [drumStem, ...others] },
    ],
    drumStem,
  };
}

/** Shared words between two file names, 0–1. */
function likeness(a: string, b: string): number {
  const words = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 1),
    );
  const [x, y] = [words(a), words(b)];
  if (x.size === 0 || y.size === 0) return 0;
  return [...x].filter((w) => y.has(w)).length / Math.min(x.size, y.size);
}
