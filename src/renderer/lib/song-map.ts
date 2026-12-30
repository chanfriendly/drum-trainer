/**
 * Where a song's bars and sections are IN THE RECORDING, so practice can loop
 * "Chorus 1" or eight bars of it instead of "1:12 to 1:29".
 *
 * Charts made for games and most MIDIs say. For the rest (guessed charts, songs added
 * before this was kept) the beat is worked out from the notes.
 */

import type {
  DrumType,
  SongAlignment,
  SongStructure,
  SongWithChart,
} from "../../shared/types.js";
import { audioTimeToChartTime, chartTimeToAudioTime, isSkipped } from "./alignment.js";
import type { PlayNote } from "./play-notes.js";

export interface Beats {
  /** Seconds in the recording, ascending. */
  beats: number[];
  /** Which beats start a bar, as indexes into `beats`. */
  bars: number[];
}

/** A stretch worth practicing on its own. */
export interface Piece {
  name: string;
  /** Seconds in the recording. `to` is where the next bar starts. */
  from: number;
  to: number;
}

export interface SongMap extends Beats {
  pieces: Piece[];
  /** The bar line is this app's own guess, so the player gets a way to correct it. */
  guessed: boolean;
}

/** Longer than this is too much to hold in your head while drilling it. */
const PIECE_BARS = 8;
/** Fewer notes than this isn't something to practice. */
const MIN_NOTES = 4;

export function mapSong(
  song: Pick<SongWithChart, "structure" | "alignment" | "chartSource">,
  notes: PlayNote[],
): SongMap {
  const { structure, alignment } = song;
  if (structure) {
    const kept = { beats: [] as number[], bars: [] as number[] };
    const isBar = new Set(structure.bars);
    for (const [i, time] of structure.beats.entries()) {
      const at = chartTimeToAudioTime(time, alignment);
      if (isSkipped(alignment.warp, time) || at <= (kept.beats.at(-1) ?? -Infinity)) continue;
      if (isBar.has(i)) kept.bars.push(kept.beats.length);
      kept.beats.push(at);
    }
    // A game chart was drawn on its beats. A MIDI may have been recorded with no regard
    // for the tempo it declares.
    if (song.chartSource === "package" || structure.guessed || beatsFit(kept.beats, notes)) {
      const named = structure.sections
        .filter((s) => !isSkipped(alignment.warp, s.time))
        .map((s) => ({ name: s.name, from: chartTimeToAudioTime(s.time, alignment) }));
      return { ...kept, pieces: cutPieces(kept, named, notes), guessed: structure.guessed === true };
    }
  }
  const found = findBeats(notes);
  return { ...found, pieces: cutPieces(found, [], notes), guessed: true };
}

/**
 * The same beats with every bar starting one beat later, to save with the song.
 *
 * The beat is right far more often than the "one": of 19 songs with exact charts, 15
 * against 12. And only the player can hear which is which.
 */
export function shiftBars({ beats, bars }: Beats, alignment: SongAlignment): SongStructure {
  const first = ((bars[0] ?? 0) + 1) % 4;
  return {
    beats: beats.map((t) => audioTimeToChartTime(t, alignment)),
    bars: beats.flatMap((_, i) => (i % 4 === first ? [i] : [])),
    sections: [],
    guessed: true,
  };
}

/** Split into pieces of at most eight bars, on section starts where there are names. */
function cutPieces(
  { beats, bars }: Beats,
  sections: { name: string; from: number }[],
  notes: PlayNote[],
): Piece[] {
  const starts = bars.map((b) => beats[b]);
  if (starts.length === 0 || notes.length === 0) return [];
  const lastNote = notes[notes.length - 1].audioTime;
  // The end of the last bar, which has no bar after it to say so.
  const barSec = starts.length > 1 ? starts[starts.length - 1] - starts[starts.length - 2] : 2;
  const end = starts.find((s) => s > lastNote + 0.05) ?? Math.max(lastNote + 0.1, starts[starts.length - 1] + barSec);
  const lastBarBy = (t: number): number => starts.filter((s) => s <= t).length - 1;
  const nearestBar = (t: number): number =>
    starts.reduce((best, s, i) => (Math.abs(s - t) < Math.abs(starts[best] - t) ? i : best), 0);

  // Where each stretch starts, as bar numbers.
  const first = Math.max(0, lastBarBy(notes[0].audioTime + 0.05));
  const cuts = sections.map((s) => ({ name: s.name, bar: nearestBar(s.from) }));
  if (cuts.length === 0 || cuts[0].bar > first) cuts.unshift({ name: "", bar: first });

  const pieces: Piece[] = [];
  for (const [i, { name, bar }] of cuts.entries()) {
    let stop = cuts[i + 1]?.bar ?? lastBarBy(end - 0.001) + 1;
    stop = Math.min(stop, starts.length);
    const parts: [number, number][] = [];
    for (let b = bar; b < stop; b += PIECE_BARS) parts.push([b, Math.min(stop, b + PIECE_BARS)]);
    // One or two bars left over belong to the piece before.
    const tail = parts.at(-1);
    if (parts.length > 1 && tail && tail[1] - tail[0] <= 2) {
      parts.pop();
      parts[parts.length - 1][1] = tail[1];
    }
    for (const [k, [from, to]] of parts.entries()) {
      pieces.push({
        name: name
          ? parts.length > 1
            ? `${name} (${k + 1} of ${parts.length})`
            : name
          : sections.length > 0
            ? "Start"
            : `Bars ${from - first + 1}–${to - first}`,
        from: Math.max(0, starts[from]),
        to: starts[to] ?? end,
      });
    }
  }
  return pieces.filter((p) => notesIn(notes, p).length >= MIN_NOTES);
}

export function notesIn<T extends PlayNote>(notes: T[], { from, to }: { from: number; to: number }): T[] {
  // A hit played a hair ahead of the bar line belongs to the bar.
  return notes.filter((n) => n.audioTime >= from - 0.03 && n.audioTime < to - 0.03);
}

/** Do kicks and snares mostly fall on beats, or halfway between them? */
function beatsFit(beats: number[], notes: PlayNote[]): boolean {
  let on = 0;
  let all = 0;
  let i = 0;
  for (const n of notes) {
    if (n.drumType !== "kick" && n.drumType !== "snare") continue;
    while (i + 1 < beats.length && beats[i + 1] <= n.audioTime) i++;
    if (i + 1 >= beats.length || n.audioTime < beats[i]) continue;
    const phase = (2 * (n.audioTime - beats[i])) / (beats[i + 1] - beats[i]);
    all++;
    if (Math.abs(phase - Math.round(phase)) < 0.16) on++;
  }
  return all < 16 || on / all > 0.42; // by luck: 0.32
}

// ── Finding the beat ──────────────────────────────────────────────────

const FPS = 100;
const WEIGHT: Record<DrumType, number> = { kick: 1, snare: 1, crash: 1, hihat: 0.5, ride: 0.5, tom: 0.3 };

/** How many tempos to try properly before settling on one. */
const TEMPOS = 6;

/**
 * Work the beat out from the notes alone.
 *
 * How often the pattern repeats suggests a few tempos. Each is then followed through the
 * song, and the one whose halves and quarters the notes really fall on wins: spacing
 * alone mistakes three eighths for a beat.
 */
export function findBeats(notes: PlayNote[]): Beats {
  if (notes.length < 8) return { beats: [], bars: [] };
  const start = Math.max(0, notes[0].audioTime - 1);
  const frames = Math.ceil((notes[notes.length - 1].audioTime - start + 1) * FPS);
  const x = new Float32Array(frames);
  for (const { audioTime, drumType } of notes) {
    const at = (audioTime - start) * FPS;
    for (let f = Math.max(0, Math.floor(at) - 5); f <= Math.min(frames - 1, at + 6); f++) {
      x[f] += WEIGHT[drumType] * Math.exp(-(((f - at) / 2) ** 2));
    }
  }

  let best: Beats = { beats: [], bars: [] };
  let most = -Infinity;
  for (const period of likelyPeriods(x)) {
    const beats = followBeat(x, period).map((f) => start + f / FPS);
    const { bars, backbeat } = findBarLine(beats, notes);
    const value = lean(period) * (onQuarters(beats, notes) + backbeat);
    if (value > most) [most, best] = [value, { beats, bars }];
  }
  return best;
}

/** People tap their foot somewhere around 115 a minute. */
const lean = (period: number): number =>
  Math.exp(-0.5 * (Math.log2((period / FPS) * (115 / 60)) / 0.7) ** 2);

/** The beat lengths, in frames, at which the song best repeats itself: 60 to 190 a minute. */
function likelyPeriods(x: Float32Array): number[] {
  const matches = (lag: number): number => {
    let sum = 0;
    for (let f = lag; f < x.length; f++) sum += x[f] * x[f - lag];
    return sum / Math.max(1, x.length - lag);
  };
  const shortest = Math.floor((60 / 190) * FPS);
  const value = (lag: number): number =>
    lean(lag) * (matches(lag) + 0.5 * matches(2 * lag) + 0.5 * matches(4 * lag));
  const values = Array.from({ length: FPS - shortest + 3 }, (_, i) => value(shortest - 1 + i));
  return values
    .map((v, i) => ({ v, lag: shortest - 1 + i }))
    .filter(({ v }, i) => i > 0 && i < values.length - 1 && v >= values[i - 1] && v >= values[i + 1])
    .sort((a, b) => b.v - a.v)
    .slice(0, TEMPOS)
    .map(({ lag }) => lag);
}

/**
 * The path through the song that lands on the most hits while staying near one spacing
 * (Ellis 2007). Free to follow a band that speeds up. In frames.
 */
function followBeat(x: Float32Array, period: number): number[] {
  const score = new Float32Array(x.length);
  const from = new Int32Array(x.length).fill(-1);
  for (let f = 0; f < x.length; f++) {
    let most = 0;
    for (let p = Math.max(0, f - 2 * period); p <= f - Math.round(period / 2); p++) {
      const value = score[p] - 60 * Math.log((f - p) / period) ** 2;
      if (value > most) [most, from[f]] = [value, p];
    }
    score[f] = x[f] + most;
  }
  let f = Math.max(0, x.length - 2 * period);
  for (let i = f; i < x.length; i++) if (score[i] > score[f]) f = i;
  const beats: number[] = [];
  for (; f >= 0; f = from[f]) beats.push(f);
  return beats.reverse();
}

/** How well notes keep to quarters of the beat: 1 is exactly, 0 is luck. */
function onQuarters(beats: number[], notes: PlayNote[]): number {
  let sum = 0;
  let count = 0;
  let i = 0;
  for (const { audioTime } of notes) {
    while (i + 2 < beats.length && beats[i + 1] <= audioTime) i++;
    if (i + 1 >= beats.length || audioTime < beats[i]) continue;
    sum += Math.cos((8 * Math.PI * (audioTime - beats[i])) / (beats[i + 1] - beats[i]));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/** Of four, which beat is "one"? Kicks and crashes say here, snares say next door. */
function findBarLine(beats: number[], notes: PlayNote[]): { bars: number[]; backbeat: number } {
  const on = (drum: DrumType): boolean[] => {
    const times = notes.filter((n) => n.drumType === drum).map((n) => n.audioTime);
    let i = 0;
    return beats.map((t) => {
      while (i < times.length && times[i] < t - 0.06) i++;
      return i < times.length && times[i] < t + 0.06;
    });
  };
  const [kick, snare, crash] = [on("kick"), on("snare"), on("crash")];
  let phase = 0;
  let most = -Infinity;
  for (let p = 0; p < 4; p++) {
    let sum = 0;
    for (let i = 0; i < beats.length; i++) {
      const k = (i - p + 4) % 4;
      if (k === 0) sum += Number(kick[i]) + 2 * Number(crash[i]);
      if (k === 2) sum += 0.3 * Number(kick[i]);
      if (k % 2 === 1) sum += Number(snare[i]) - 0.5 * Number(crash[i]);
      else sum -= 0.5 * Number(snare[i]);
    }
    if (sum > most) [most, phase] = [sum, p];
  }
  return {
    bars: beats.flatMap((_, i) => (i % 4 === phase ? [i] : [])),
    backbeat: beats.length > 0 ? most / beats.length : 0,
  };
}
