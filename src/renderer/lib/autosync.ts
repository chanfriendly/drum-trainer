/**
 * Automatic sync: fit a chart to a recording with nobody checking.
 *
 * WHY THIS REPLACES THE LINEAR ESTIMATOR as the default path. `alignment.ts`
 * looks for ONE offset and ONE tempo ratio (within ±3%) using a single "did
 * something hit?" envelope, then hands a human a ranked list. On 24 songs with
 * known truth, never used for tuning, it placed 4 correctly; this places 23 from
 * a drums-only MIDI and all 24 from a full-band one (scripts/eval/README.md).
 * Each thing the old one can't represent is something downloaded MIDIs do:
 *
 *   - the tempo is wrong by more than 3%  → search 0.7–1.45×
 *   - the recording speeds up/slows down  → follow the offset through the song
 *   - the MIDI has extra/missing bars     → allow a jump, at a price
 *   - "every bar looks the same"          → compare kick/snare/cymbal bands
 *     separately, use the MIDI's other instruments' HARMONY when it has them,
 *     and score the whole song at once so fills and breaks vote
 *
 * The shape of it: cut the chart into short windows, score every window at every
 * offset, and find the best PATH through those scores (Viterbi). Think of it as
 * tracing a line across a contour map — any single window is ambiguous, but only
 * one line stays on high ground from start to finish.
 *
 * THE SECOND HALF MATTERS AS MUCH AS THE FIRST. Applying an answer unseen is
 * only acceptable if the app can tell when it is wrong, so `verify` compares the
 * result with the same chart deliberately put in the wrong place. A sync is
 * `trusted` only when it clearly beats those. See `SyncReport`.
 *
 * Pure: arrays in, numbers out. No DOM, no Electron.
 */

import type {
  ChartNote,
  ChartSource,
  PitchedNote,
  SongAlignment,
  SyncHints,
  SyncWarp,
} from "../../shared/types.js";
import { ANALYSIS_SAMPLE_RATE, fftInPlace, isSkipped, mapThroughAnchors } from "./alignment.js";

const N_FFT = 1024;
const HOP = 256;
const FPS = ANALYSIS_SAMPLE_RATE / HOP;
/** See FRAME_LEAD in alignment.ts — same framing, same correction. */
const FRAME_LEAD = 1 + N_FFT / (2 * HOP);

/** low = kick body, mid = snare/tom body + crack, high = hats and cymbals. */
const BANDS: [number, number][] = [
  [30, 150],
  [180, 3500],
  [6000, 11000],
];
const N_BANDS = BANDS.length;

/**
 * How much each drum shows up in each band, [low, mid, high].
 *
 * GM numbers, not lanes: this runs on the raw chart, before the player's mapping.
 * Anything unlisted (tambourine, clap, shaker) is bright and quiet.
 */
const KICK: Weights = [1, 0.25, 0.1];
const SNARE: Weights = [0.1, 1, 0.6];
const TOM: Weights = [0.6, 0.7, 0.1];
const HAT: Weights = [0, 0.1, 0.8];
const CYMBAL: Weights = [0, 0.4, 1];
const OTHER: Weights = [0, 0.3, 0.4];
type Weights = [number, number, number];

function weightsFor(note: number): Weights {
  if (note === 35 || note === 36) return KICK;
  if (note === 37 || note === 38 || note === 39 || note === 40) return SNARE;
  if ([41, 43, 45, 47, 48, 50, 58].includes(note)) return TOM;
  if ([22, 26, 42, 44, 46].includes(note)) return HAT;
  if ([49, 51, 52, 53, 55, 57, 59].includes(note)) return CYMBAL;
  return OTHER;
}

export interface AudioFeatures {
  frames: number;
  /** Per band: onset strength, locally standardised (see `localZ`). */
  onset: Float32Array[];
  chromaFps: number;
  chromaFrames: number;
  /** 12 × chromaFrames, frame-major, unit-length and mean-removed. */
  chroma: Float32Array;
  durationSec: number;
}

// ── Audio side ────────────────────────────────────────────────────────

/**
 * Standardise against the surrounding ±4s, not the whole song.
 *
 * A quiet verse and a loud chorus must count equally; globally normalised, the
 * chorus wins every argument and the verse's timing is ignored.
 */
function localZ(x: Float32Array, radius: number): Float32Array {
  const n = x.length;
  const sum = new Float64Array(n + 1);
  const sq = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    sum[i + 1] = sum[i] + x[i];
    sq[i + 1] = sq[i] + x[i] * x[i];
  }
  const globalMean = sum[n] / Math.max(1, n);
  const globalStd = Math.sqrt(Math.max(0, sq[n] / Math.max(1, n) - globalMean ** 2)) || 1e-9;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - radius);
    const b = Math.min(n, i + radius + 1);
    const mean = (sum[b] - sum[a]) / (b - a);
    const std = Math.sqrt(Math.max(0, (sq[b] - sq[a]) / (b - a) - mean * mean));
    // The floor keeps digital silence from being amplified into "onsets".
    out[i] = Math.max(-1, Math.min(4, (x[i] - mean) / Math.max(std, 0.25 * globalStd)));
  }
  return out;
}

export function audioFeatures(mono: Float32Array): AudioFeatures {
  const frames = Math.max(0, 1 + Math.floor((mono.length - N_FFT) / HOP));
  const hann = new Float32Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N_FFT - 1));

  const binHz = ANALYSIS_SAMPLE_RATE / N_FFT;
  const ranges = BANDS.map(([lo, hi]) => [
    Math.max(1, Math.round(lo / binHz)),
    Math.min(N_FFT / 2, Math.round(hi / binHz)),
  ]);

  const raw = BANDS.map(() => new Float32Array(Math.max(0, frames)));
  const re = new Float32Array(N_FFT);
  const im = new Float32Array(N_FFT);
  let prev = new Float32Array(N_FFT / 2 + 1);
  let cur = new Float32Array(N_FFT / 2 + 1);
  for (let f = 0; f < frames; f++) {
    const start = f * HOP;
    for (let i = 0; i < N_FFT; i++) re[i] = mono[start + i] * hann[i];
    im.fill(0);
    fftInPlace(re, im);
    for (let b = 1; b <= N_FFT / 2; b++) cur[b] = Math.log1p(10 * Math.hypot(re[b], im[b]));
    if (f > 0) {
      for (let k = 0; k < N_BANDS; k++) {
        let sum = 0;
        for (let b = ranges[k][0]; b <= ranges[k][1]; b++) {
          const d = cur[b] - prev[b];
          if (d > 0) sum += d;
        }
        raw[k][f - 1] = sum / (ranges[k][1] - ranges[k][0] + 1);
      }
    }
    [prev, cur] = [cur, prev];
  }

  // A light blur: people don't play on a grid, so a chart note ~10ms from the
  // real hit should still see it.
  const onset = raw.map((x) => {
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      y[i] = 0.25 * (x[i - 1] ?? 0) + 0.5 * x[i] + 0.25 * (x[i + 1] ?? 0);
    }
    return localZ(y, Math.round(4 * FPS));
  });

  return {
    frames,
    onset,
    ...chromagram(mono),
    durationSec: mono.length / ANALYSIS_SAMPLE_RATE,
  };
}

const CHROMA_FFT = 4096;
const CHROMA_HOP = 2048;

/** Which of the 12 pitch classes are sounding, ~11 times a second. */
function chromagram(
  mono: Float32Array,
): Pick<AudioFeatures, "chroma" | "chromaFps" | "chromaFrames"> {
  const n = Math.max(0, 1 + Math.floor((mono.length - CHROMA_FFT) / CHROMA_HOP));
  const chroma = new Float32Array(n * 12);
  const re = new Float32Array(CHROMA_FFT);
  const im = new Float32Array(CHROMA_FFT);
  const binHz = ANALYSIS_SAMPLE_RATE / CHROMA_FFT;
  const lo = Math.ceil(80 / binHz);
  const hi = Math.floor(2000 / binHz);
  const pc = new Int32Array(hi + 1);
  for (let b = lo; b <= hi; b++) {
    pc[b] = ((Math.round(69 + 12 * Math.log2((b * binHz) / 440)) % 12) + 12) % 12;
  }
  for (let f = 0; f < n; f++) {
    for (let i = 0; i < CHROMA_FFT; i++) {
      re[i] = mono[f * CHROMA_HOP + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / CHROMA_FFT));
    }
    im.fill(0);
    fftInPlace(re, im);
    for (let b = lo; b <= hi; b++) {
      chroma[f * 12 + pc[b]] += Math.log1p(Math.hypot(re[b], im[b])) / Math.sqrt(b);
    }
  }
  centreAndNormalise(chroma, n);
  return { chroma, chromaFps: ANALYSIS_SAMPLE_RATE / CHROMA_HOP, chromaFrames: n };
}

/** Remove what's constant across the song (the key), keep what changes (the chords). */
function centreAndNormalise(chroma: Float32Array, n: number): void {
  for (let f = 0; f < n; f++) unit(chroma, f * 12);
  for (let p = 0; p < 12; p++) {
    let mean = 0;
    for (let f = 0; f < n; f++) mean += chroma[f * 12 + p];
    mean /= Math.max(1, n);
    for (let f = 0; f < n; f++) chroma[f * 12 + p] -= mean;
  }
  for (let f = 0; f < n; f++) unit(chroma, f * 12);
}

function unit(v: Float32Array, at: number): void {
  let s = 0;
  for (let i = 0; i < 12; i++) s += v[at + i] ** 2;
  if (s < 1e-12) return;
  s = 1 / Math.sqrt(s);
  for (let i = 0; i < 12; i++) v[at + i] *= s;
}

// ── Chart side ────────────────────────────────────────────────────────

interface Notes {
  time: Float64Array;
  /** N_BANDS per note. */
  weight: Float32Array;
}

function prepareNotes(chart: ChartNote[]): Notes {
  const time = new Float64Array(chart.length);
  const weight = new Float32Array(chart.length * N_BANDS);
  chart.forEach((n, i) => {
    time[i] = n.time;
    weight.set(weightsFor(n.midiNote), i * N_BANDS);
  });
  return { time, weight };
}

const CHART_CHROMA_FPS = 5;

/** The MIDI's own chromagram, from every instrument that isn't drums. */
function chartChroma(pitched: PitchedNote[], durationSec: number): Float32Array | null {
  if (pitched.length < 50) return null;
  const n = Math.ceil(durationSec * CHART_CHROMA_FPS) + 1;
  const c = new Float32Array(n * 12);
  for (const [start, end, pitch] of pitched) {
    const a = Math.max(0, Math.floor(start * CHART_CHROMA_FPS));
    const b = Math.min(n - 1, Math.floor(Math.max(end, start + 0.1) * CHART_CHROMA_FPS));
    for (let f = a; f <= b; f++) c[f * 12 + (pitch % 12)] += 1;
  }
  for (let i = 0; i < c.length; i++) c[i] = Math.sqrt(c[i]);
  centreAndNormalise(c, n);
  return c;
}

// ── The search ────────────────────────────────────────────────────────

interface Path {
  scale: number;
  /** Window centres, chart seconds. */
  centres: number[];
  /** Offset per window, seconds: audio = chart * scale + offset. */
  offsets: number[];
  total: number;
}

interface SearchOptions {
  scale: number;
  windowSec: number;
  hopSec: number;
  /** Offset grid, in onset frames. */
  stepFrames: number;
  minOffset: number;
  maxOffset: number;
}

/** Cost of one grid step of drift between windows, and of a structural jump. */
const STEP_COST = 0.35;
/**
 * A jump must be earned over roughly a minute of the song fitting better.
 *
 * Tuned down, the path hops between look-alike bars whenever a fill is messy —
 * and a chart for the WRONG song can always be made to look plausible by hopping
 * often enough. At 14, most drums-only charts were broken this way; with harmony
 * present the result is identical anywhere from 20 to 45, so err high.
 */
const JUMP_COST = 45;
/** Charged per chart note that falls before the recording starts or after it ends. */
const OUTSIDE_COST = 0.8;
/** Harmony's say relative to the drums'. */
const CHROMA_WEIGHT = 1.6;

/** Score every window at every offset. Row-major [window][offset]. */
function observe(
  audio: AudioFeatures,
  notes: Notes,
  chroma: Float32Array | null,
  o: SearchOptions,
): { score: Float32Array; centres: number[]; nOffsets: number } {
  const nOffsets = Math.floor(((o.maxOffset - o.minOffset) * FPS) / o.stepFrames) + 1;
  const last = notes.time[notes.time.length - 1];
  const centres: number[] = [];
  for (let c = notes.time[0] + o.windowSec / 2; ; c += o.hopSec) {
    centres.push(c);
    if (c + o.windowSec / 2 >= last) break;
  }
  const score = new Float32Array(centres.length * nOffsets);

  let from = 0;
  centres.forEach((centre, w) => {
    const row = score.subarray(w * nOffsets, (w + 1) * nOffsets);
    const lo = centre - o.windowSec / 2;
    const hi = centre + o.windowSec / 2;
    while (from < notes.time.length && notes.time[from] < lo) from++;

    let energy = 0;
    const outside: number[] = [];
    for (let i = from; i < notes.time.length && notes.time[i] < hi; i++) {
      outside.push(notes.time[i]);
      const base = Math.round((notes.time[i] * o.scale + o.minOffset) * FPS - FRAME_LEAD);
      for (let b = 0; b < N_BANDS; b++) {
        const weight = notes.weight[i * N_BANDS + b];
        if (weight === 0) continue;
        energy += weight * weight;
        const env = audio.onset[b];
        // Clip the offset range to where this note is inside the audio.
        const jLo = Math.max(0, Math.ceil(-base / o.stepFrames));
        const jHi = Math.min(nOffsets - 1, Math.floor((env.length - 1 - base) / o.stepFrames));
        for (let j = jLo, f = base + jLo * o.stepFrames; j <= jHi; j++, f += o.stepFrames) {
          row[j] += weight * env[f];
        }
      }
    }
    if (energy > 0) {
      // Notes hanging off either end of the recording count AGAINST a placement.
      // Without this a chart with extra bars costs nothing for overshooting, and
      // the end of the song is some of the best evidence there is.
      for (const t of outside) {
        const before = Math.ceil((-(t * o.scale + o.minOffset) * FPS) / o.stepFrames);
        const after = Math.floor(
          ((audio.durationSec - (t * o.scale + o.minOffset)) * FPS) / o.stepFrames,
        );
        for (let j = 0; j < Math.min(before, nOffsets); j++) row[j] -= OUTSIDE_COST;
        for (let j = Math.max(0, after + 1); j < nOffsets; j++) row[j] -= OUTSIDE_COST;
      }
      const norm = 1 / Math.sqrt(energy);
      for (let j = 0; j < nOffsets; j++) row[j] *= norm;
    }

    if (chroma) addChroma(row, audio, chroma, centre, o, nOffsets);
  });

  return { score, centres, nOffsets };
}

/** Harmony is compared over a WIDER window than the drums: chords change slowly. */
function addChroma(
  row: Float32Array,
  audio: AudioFeatures,
  chroma: Float32Array,
  centre: number,
  o: SearchOptions,
  nOffsets: number,
): void {
  const half = Math.max(4, o.windowSec / 2);
  const total = chroma.length / 12;
  const a = Math.max(0, Math.floor((centre - half) * CHART_CHROMA_FPS));
  const b = Math.min(total - 1, Math.ceil((centre + half) * CHART_CHROMA_FPS));
  const count = b - a + 1;
  if (count < 4) return;
  const norm = (CHROMA_WEIGHT * (o.stepFrames >= 4 ? 2 : 1)) / Math.sqrt(count);
  // Chroma moves at ~11fps, so evaluate on that grid and hold between.
  const stepSec = o.stepFrames / FPS;
  const coarse = o.stepFrames >= 4;
  const every = Math.max(1, Math.round((coarse ? 2 : 1) / audio.chromaFps / stepSec));
  const stride = coarse ? 2 : 1;
  for (let j = 0; j < nOffsets; j += every) {
    const offset = o.minOffset + (j + every / 2) * stepSec;
    let sum = 0;
    for (let f = a; f <= b; f += stride) {
      const t = (f / CHART_CHROMA_FPS) * o.scale + offset;
      const g = Math.round(t * audio.chromaFps - 1);
      if (g < 0 || g >= audio.chromaFrames) continue;
      for (let p = 0; p < 12; p++) sum += chroma[f * 12 + p] * audio.chroma[g * 12 + p];
    }
    const value = sum * norm;
    for (let k = j; k < Math.min(nOffsets, j + every); k++) row[k] += value;
  }
}

/** The best line across the contour map. Drifting is cheap, jumping is not. */
function tracePath(
  audio: AudioFeatures,
  notes: Notes,
  chroma: Float32Array | null,
  o: SearchOptions,
): Path {
  const { score, centres, nOffsets } = observe(audio, notes, chroma, o);
  const K = centres.length;
  const back = new Int32Array(K * nOffsets);
  let prev = Float32Array.from(score.subarray(0, nOffsets));
  let cur = new Float32Array(nOffsets);

  for (let w = 1; w < K; w++) {
    let bestAt = 0;
    for (let j = 1; j < nOffsets; j++) if (prev[j] > prev[bestAt]) bestAt = j;
    const jump = prev[bestAt] - JUMP_COST;
    for (let j = 0; j < nOffsets; j++) {
      let v = prev[j];
      let from = j;
      if (j > 0 && prev[j - 1] - STEP_COST > v) {
        v = prev[j - 1] - STEP_COST;
        from = j - 1;
      }
      if (j + 1 < nOffsets && prev[j + 1] - STEP_COST > v) {
        v = prev[j + 1] - STEP_COST;
        from = j + 1;
      }
      if (jump > v) {
        v = jump;
        from = bestAt;
      }
      cur[j] = v + score[w * nOffsets + j];
      back[w * nOffsets + j] = from;
    }
    [prev, cur] = [cur, prev];
  }

  let j = 0;
  for (let i = 1; i < nOffsets; i++) if (prev[i] > prev[j]) j = i;
  const total = prev[j];
  const offsets = new Array<number>(K);
  for (let w = K - 1; w >= 0; w--) {
    offsets[w] = o.minOffset + (j * o.stepFrames) / FPS;
    j = back[w * nOffsets + j];
  }
  return { scale: o.scale, centres, offsets, total };
}

// ── Refinement ────────────────────────────────────────────────────────

/** Onset strength at a fractional frame. */
function sample(env: Float32Array, frame: number): number {
  const i = Math.floor(frame);
  if (i < 0 || i + 1 >= env.length) return 0;
  return env[i] + (env[i + 1] - env[i]) * (frame - i);
}

function noteScore(audio: AudioFeatures, notes: Notes, i: number, audioTime: number): number {
  const frame = audioTime * FPS - FRAME_LEAD;
  let sum = 0;
  for (let b = 0; b < N_BANDS; b++) {
    const w = notes.weight[i * N_BANDS + b];
    if (w > 0) sum += w * sample(audio.onset[b], frame);
  }
  return sum;
}

/** Split a path wherever it jumped, so each piece is a continuous performance. */
interface Piece {
  chartFrom: number;
  chartTo: number;
  anchors: [number, number][];
}

/**
 * Exactly where a jump happens.
 *
 * The path only knows "between these two windows". Try every note as the split
 * and keep whichever makes the notes either side land best. When the chart has
 * EXTRA bars (offset drops) those bars have no audio and are skipped.
 */
function locateJump(
  audio: AudioFeatures,
  notes: Notes,
  scale: number,
  from: number,
  to: number,
  offA: number,
  offB: number,
): { cut: number; skip: number } {
  const skip = Math.max(0, (offA - offB) / scale);
  const idx: number[] = [];
  for (let i = 0; i < notes.time.length; i++) {
    if (notes.time[i] >= from && notes.time[i] <= to + skip) idx.push(i);
  }
  let best = { cut: (from + to) / 2, value: -Infinity };
  for (const s of idx) {
    const cut = notes.time[s] - 0.02;
    if (cut > to) break;
    let value = 0;
    for (const i of idx) {
      const t = notes.time[i];
      if (t < cut) value += noteScore(audio, notes, i, t * scale + offA);
      else if (t >= cut + skip) value += noteScore(audio, notes, i, t * scale + offB);
    }
    if (value > best.value) best = { cut, value };
  }
  return { cut: best.cut, skip };
}

/** A path step bigger than drift can explain is a different part of the song. */
const JUMP_SEC = 0.25;

function toPieces(audio: AudioFeatures, notes: Notes, path: Path): Piece[] {
  const last = notes.time[notes.time.length - 1];
  const pieces: Piece[] = [];
  let anchors: [number, number][] = [];
  let chartFrom = -Infinity;
  for (let w = 0; w < path.centres.length; w++) {
    const c = path.centres[w];
    if (w > 0 && Math.abs(path.offsets[w] - path.offsets[w - 1]) > JUMP_SEC) {
      const { cut, skip } = locateJump(
        audio,
        notes,
        path.scale,
        path.centres[w - 1] - 3,
        c + 3,
        path.offsets[w - 1],
        path.offsets[w],
      );
      pieces.push({ chartFrom, chartTo: cut, anchors });
      anchors = [];
      chartFrom = cut + skip;
    }
    anchors.push([c, c * path.scale + path.offsets[w]]);
  }
  pieces.push({ chartFrom, chartTo: Infinity, anchors });
  return pieces.filter((p) => p.anchors.length > 0 && p.chartFrom < last);
}

/**
 * Tighten a piece from "right beat" to "right millisecond".
 *
 * Each window votes on a small correction; a smoothness price stops one messy
 * bar from bending the map. Run twice — the second pass starts straighter, so
 * its windows are sharper.
 */
function refinePiece(
  audio: AudioFeatures,
  notes: Notes,
  piece: Piece,
  searchSec: number,
  windowSec: number,
  hopSec: number,
): Piece {
  const lo = Math.max(piece.chartFrom, notes.time[0]);
  const hi = Math.min(piece.chartTo, notes.time[notes.time.length - 1]);
  const idx: number[] = [];
  for (let i = 0; i < notes.time.length; i++) {
    if (notes.time[i] >= piece.chartFrom && notes.time[i] < piece.chartTo) idx.push(i);
  }
  if (idx.length < 4) return piece;

  const STEP = 0.004;
  const half = Math.round(searchSec / STEP);
  const nD = 2 * half + 1;
  const centres: number[] = [];
  const count = Math.max(2, Math.round((hi - lo) / hopSec) + 1);
  for (let k = 0; k < count; k++) centres.push(lo + ((hi - lo) * k) / (count - 1 || 1));

  const mapped = idx.map((i) => mapThroughAnchors(piece.anchors, notes.time[i]));
  const rows = centres.map((c) => {
    const row = new Float32Array(nD);
    let energy = 0;
    idx.forEach((i, k) => {
      const d = Math.abs(notes.time[i] - c) / (windowSec / 2);
      if (d >= 1) return;
      const taper = 0.5 + 0.5 * Math.cos(Math.PI * d);
      energy += taper * taper;
      for (let j = 0; j < nD; j++) {
        row[j] += taper * noteScore(audio, notes, i, mapped[k] + (j - half) * STEP);
      }
    });
    if (energy > 0) for (let j = 0; j < nD; j++) row[j] /= Math.sqrt(energy);
    return row;
  });

  // Viterbi again, tiny grid: |Δ| costs, so corrections vary smoothly.
  const COST = 0.12;
  const MAX = Math.min(half, 6);
  const back = centres.map(() => new Int16Array(nD));
  let prev = Float32Array.from(rows[0]);
  for (let w = 1; w < centres.length; w++) {
    const cur = new Float32Array(nD);
    for (let j = 0; j < nD; j++) {
      let v = -Infinity;
      let from = j;
      for (let k = Math.max(0, j - MAX); k <= Math.min(nD - 1, j + MAX); k++) {
        const s = prev[k] - COST * Math.abs(k - j);
        if (s > v) {
          v = s;
          from = k;
        }
      }
      cur[j] = v + rows[w][j];
      back[w][j] = from;
    }
    prev = cur;
  }
  let j = 0;
  for (let i = 1; i < nD; i++) if (prev[i] > prev[j]) j = i;
  const delta = new Array<number>(centres.length);
  for (let w = centres.length - 1; w >= 0; w--) {
    delta[w] = (j - half) * STEP;
    j = back[w][j];
  }
  const smooth = delta.map((d, i) => {
    const a = delta[i - 1] ?? d;
    const b = delta[i + 1] ?? d;
    return 0.25 * a + 0.5 * d + 0.25 * b;
  });
  return {
    ...piece,
    anchors: centres.map((c, i) => [c, mapThroughAnchors(piece.anchors, c) + smooth[i]]),
  };
}

/** Join refined pieces into one increasing map plus the chart ranges to drop. */
export function toWarp(pieces: Piece[]): SyncWarp {
  const anchors: [number, number][] = [];
  const skip: [number, number][] = [];
  pieces.forEach((p, k) => {
    if (k > 0) {
      const before = pieces[k - 1];
      if (p.chartFrom > before.chartTo + 0.01) skip.push([before.chartTo, p.chartFrom]);
      // Pin both sides of the seam so nothing is interpolated ACROSS a jump.
      const endA = mapThroughAnchors(before.anchors, before.chartTo);
      anchors.push([before.chartTo, endA]);
      anchors.push([p.chartFrom + 1e-4, mapThroughAnchors(p.anchors, p.chartFrom)]);
    }
    for (const a of p.anchors) {
      if (a[0] >= p.chartFrom && a[0] < p.chartTo) anchors.push(a);
    }
  });
  anchors.sort((a, b) => a[0] - b[0]);
  // Time never runs backwards. An anchor that would is dropped, not reordered.
  const clean: [number, number][] = [];
  for (const anchor of anchors) {
    // Rounded BEFORE comparing: two times a hair apart can round to the same one,
    // and then saving refuses the map and the song is left with no sync at all.
    const [c, a] = [round(anchor[0], 5), round(anchor[1], 5)];
    const prev = clean[clean.length - 1];
    if (prev && (c <= prev[0] || a <= prev[1])) continue;
    clean.push([c, a]);
  }
  return { anchors: clean, skip: skip.map(([a, b]) => [round(a, 4), round(b, 4)]) };
}

const round = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;

// ── Can we trust it? ──────────────────────────────────────────────────

export interface SyncReport {
  /**
   * Good enough to apply without asking. False means "best guess — have a
   * listen", never "no answer".
   */
  trusted: boolean;
  /** Share of kicks and snares with a real hit under them, 0–1. */
  hitRate: number;
  /** The same share with the chart deliberately misplaced: what luck scores. */
  chanceRate: number;
  /**
   * How far the chosen placement beats the best OTHER placement (a beat or a few
   * bars away), relative to its own score. Low = the bar is a coin toss.
   */
  margin: number;
  /** Chord agreement with the recording, or null when the MIDI is drums-only. */
  harmony: number | null;
  /** Typical timing wobble left between chart and recording, ms. */
  spreadMs: number;
  /** Plain-language reason when not trusted. */
  reason: string | null;
}

export interface AutoSyncResult {
  warp: SyncWarp;
  report: SyncReport;
  /** Average tempo ratio, for display. */
  tempoScale: number;
}

const HIT_LEVEL = 0.8;

/** Fraction of beat notes with an onset in their own band within ±35ms. */
function hitRate(
  audio: AudioFeatures,
  chart: ChartNote[],
  times: Float64Array,
  shift: number,
): number {
  let hits = 0;
  let count = 0;
  for (let i = 0; i < times.length; i++) {
    const w = weightsFor(chart[i].midiNote);
    if (w !== KICK && w !== SNARE) continue;
    if (Number.isNaN(times[i])) continue;
    const env = audio.onset[w === KICK ? 0 : 1];
    const f = Math.round((times[i] + shift) * FPS - FRAME_LEAD);
    if (f < 3 || f >= env.length - 3) continue;
    count++;
    for (let k = -3; k <= 3; k++) {
      if (env[f + k] >= HIT_LEVEL) {
        hits++;
        break;
      }
    }
  }
  return count > 0 ? hits / count : 0;
}

/** How often beat notes land on hits, next to how often luck alone would do it. */
function landing(
  audio: AudioFeatures,
  chart: ChartNote[],
  times: Float64Array,
  beatSec: number,
): { rate: number; chance: number; skill: number } {
  const rate = hitRate(audio, chart, times, 0);
  // Luck: misplace by amounts that are NOT musical fractions of a beat.
  const off = [-1.37, -0.81, -0.63, -0.37, 0.37, 0.63, 0.81, 1.37].map((k) => k * beatSec);
  const chance = off.reduce((s, d) => s + hitRate(audio, chart, times, d), 0) / off.length;
  // How much of the distance between "luck" and "perfect" the chart covers.
  return { rate, chance, skill: (rate - chance) / Math.max(0.05, 1 - chance) };
}

function meanScore(
  audio: AudioFeatures,
  notes: Notes,
  chroma: Float32Array | null,
  warp: SyncWarp,
  times: Float64Array,
  shift: number,
): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < times.length; i++) {
    if (Number.isNaN(times[i])) continue;
    sum += noteScore(audio, notes, i, times[i] + shift);
    n++;
  }
  const drums = n > 0 ? sum / n : 0;
  return chroma ? drums + CHROMA_WEIGHT * harmonyAt(audio, chroma, warp, shift) : drums;
}

/** Average agreement between the MIDI's chords and the recording's, -1 to 1. */
function harmonyAt(
  audio: AudioFeatures,
  chroma: Float32Array,
  warp: SyncWarp,
  shift: number,
): number {
  let sum = 0;
  let n = 0;
  for (let f = 0; f < chroma.length / 12; f++) {
    const at = f / CHART_CHROMA_FPS;
    if (isSkipped(warp, at)) continue;
    const g = Math.round((mapThroughAnchors(warp.anchors, at) + shift) * audio.chromaFps - 1);
    if (g < 0 || g >= audio.chromaFrames) continue;
    for (let p = 0; p < 12; p++) sum += chroma[f * 12 + p] * audio.chroma[g * 12 + p];
    n++;
  }
  return n > 0 ? sum / n : 0;
}

function verify(
  audio: AudioFeatures,
  notes: Notes,
  chart: ChartNote[],
  chroma: Float32Array | null,
  warp: SyncWarp,
  beatSec: number,
  spreadMs: number,
): SyncReport {
  const times = Float64Array.from(chart, (n) =>
    isSkipped(warp, n.time) ? NaN : mapThroughAnchors(warp.anchors, n.time),
  );
  const { rate, chance, skill } = landing(audio, chart, times, beatSec);

  const own = meanScore(audio, notes, chroma, warp, times, 0);
  let rival = 0;
  for (const beats of [1, 2, 3, 4, 6, 8, 12, 16, 32]) {
    for (const sign of [-1, 1]) {
      for (const fine of [-0.02, 0, 0.02]) {
        const s = meanScore(audio, notes, chroma, warp, times, sign * beats * beatSec + fine);
        rival = Math.max(rival, s);
      }
    }
  }
  const margin = own > 0 ? (own - rival) / own : 0;

  const harmony = chroma ? harmonyAt(audio, chroma, warp, 0) : null;

  // Two independent ways to be sure it's this song: the drums land far more often
  // than luck, or the MIDI's chords match the recording's. Either will do — a
  // busy mix can bury the drums while the harmony is unmistakable.
  const rightSong = skill >= 0.5 || (harmony !== null && harmony >= 0.3 && skill >= 0.1);

  let reason: string | null = null;
  if (!rightSong) {
    reason =
      skill < 0.25
        ? "The chart's drums don't line up with drum hits in this recording. The MIDI is " +
          "probably for a different song or a different version."
        : "The chart only loosely fits this recording. The MIDI may be for a different version.";
  } else if (margin < 0.12) {
    reason =
      "The groove fits almost as well a beat or a bar away, so the starting point is a guess.";
  } else if (spreadMs > 30) {
    reason = "Parts of the song don't settle on a steady position.";
  }
  return {
    trusted: reason === null,
    hitRate: rate,
    chanceRate: chance,
    margin,
    harmony,
    spreadMs,
    reason,
  };
}

// ── Entry points ──────────────────────────────────────────────────────

/**
 * For a chart that is ALREADY in this recording's time: a game chart authored
 * against it, or notes transcribed from it. There is nothing to search for, and
 * searching could only make it worse — so this keeps the chart where it is and
 * asks two small questions instead:
 *
 *   - is it a few tens of ms out? (decoders disagree about how much silence an
 *     mp3 starts with — ~25ms — and charters sync by ear)
 *   - does it fit this audio at all?
 *
 * @param candidatesMs Known alternatives to test, e.g. a song.ini `delay` whose
 *   sign different games read differently. 0 is always tried, and wins ties.
 */
export function checkInPlace(
  audio: AudioFeatures,
  chart: ChartNote[],
  candidatesMs: number[] = [],
): SongAlignment | null {
  if (chart.length < 16 || audio.frames < FPS * 5) return null;
  const notes = prepareNotes(chart);
  const still: SyncWarp = { anchors: [], skip: [] };
  const raw = Float64Array.from(notes.time);
  const at = (ms: number): number => meanScore(audio, notes, null, still, raw, ms / 1000);

  const settle = (base: number): { ms: number; score: number } => {
    let best = { ms: base, score: at(base) };
    for (let d = -60; d <= 60; d += 4) {
      const score = at(base + d);
      if (score > best.score) best = { ms: base + d, score };
    }
    return best;
  };
  let base = 0;
  let best = settle(0);
  for (const ms of candidatesMs) {
    const other = settle(ms);
    if (other.score > best.score * 1.1) [base, best] = [ms, other];
  }
  // Below a frame there is nothing to correct, only estimation noise to add.
  const offsetMs = Math.abs(best.ms - base) >= 12 ? best.ms : base;

  const times = Float64Array.from(raw, (t) => t + offsetMs / 1000);
  const { rate, chance, skill } = landing(audio, chart, times, 0.5);
  const trusted = skill >= 0.2;
  return {
    offsetMs,
    tempoScale: 1,
    source: "auto",
    confidence: rate,
    check: {
      trusted,
      hitRate: rate,
      chanceRate: chance,
      reason: trusted
        ? null
        : "The chart doesn't land on this recording's drum hits. The audio may be a different " +
          "version of the song from the one that was charted.",
    },
  };
}

/**
 * Listen for drums in a drum stem, but for chords in the full recording.
 *
 * Nothing but drums makes onsets in a stem, so drum matching gets far surer; it
 * has no chords at all, so harmony still has to come from the mix.
 *
 * The stem is first lined up with the mix it came from. Two files of the same
 * recording can still start tens of ms apart — splitters and mp3 encoders each
 * add their own sliver of silence — and that would go straight into the sync.
 * Returns the mix unchanged if the two don't correlate: then it isn't its stem.
 */
export function listenWithStem(mix: AudioFeatures, stem: AudioFeatures): AudioFeatures {
  const reach = Math.round(2 * FPS);
  let best = { lag: 0, r: -Infinity };
  const at = new Map<number, number>();
  for (let lag = -reach; lag <= reach; lag++) {
    let sum = 0;
    let xx = 0;
    let yy = 0;
    for (let k = 0; k < N_BANDS; k++) {
      const x = mix.onset[k];
      const y = stem.onset[k];
      for (let i = Math.max(0, -lag); i < Math.min(x.length, y.length - lag); i++) {
        sum += x[i] * y[i + lag];
        xx += x[i] * x[i];
        yy += y[i + lag] * y[i + lag];
      }
    }
    const r = sum / Math.sqrt(xx * yy + 1e-9);
    at.set(lag, r);
    if (r > best.r) best = { lag, r };
  }
  if (best.r < 0.2) return mix;
  // The peak's true position, between frames.
  const [a, b, c] = [at.get(best.lag - 1) ?? best.r, best.r, at.get(best.lag + 1) ?? best.r];
  const bend = a - 2 * b + c;
  const lag = best.lag + (bend < 0 ? (0.5 * (a - c)) / bend : 0);
  return {
    ...mix,
    onset: stem.onset.map((env, k) =>
      Float32Array.from(mix.onset[k], (_, i) => sample(env, i + lag)),
    ),
  };
}

/** Everything one song's sync needs. Plain data, so it can cross into a worker. */
export interface SyncJob {
  /** Mono at ANALYSIS_SAMPLE_RATE: what the player will hear. */
  mix: Float32Array;
  drumStem: Float32Array | null;
  chart: ChartNote[];
  hints: SyncHints;
  bpm: number | null;
  chartSource: ChartSource;
}

/** Line a song up, by whichever method suits where its chart came from. */
export function runSync(job: SyncJob): SongAlignment | null {
  let audio = audioFeatures(job.mix);
  if (job.drumStem) audio = listenWithStem(audio, audioFeatures(job.drumStem));

  const search = (): SongAlignment | null => {
    const found = autoSync(audio, job.chart, { bpm: job.bpm, pitched: job.hints.pitched });
    return found && toAlignment(found);
  };
  if (job.chartSource === "midi") return search();

  const inPlace = checkInPlace(audio, job.chart, job.hints.delaysMs);
  // A game chart that doesn't fit is usually being used with someone's own copy
  // of the song, and then it's as good as any MIDI. Notes transcribed FROM this
  // audio can't be misplaced, only wrong, so there is nothing to search for.
  if (job.chartSource === "package" && inPlace && !inPlace.check?.trusted) {
    const found = search();
    if (found?.check?.trusted) return found;
  }
  return inPlace;
}

/** An automatic sync in the shape songs are stored with. */
export function toAlignment({ warp, report, tempoScale }: AutoSyncResult): SongAlignment {
  return {
    offsetMs: mapThroughAnchors(warp.anchors, 0) * 1000,
    tempoScale,
    source: "auto",
    confidence: report.hitRate,
    warp,
    check: {
      trusted: report.trusted,
      hitRate: report.hitRate,
      chanceRate: report.chanceRate,
      reason: report.reason,
    },
  };
}

export interface AutoSyncOptions {
  /** The MIDI's non-drum notes. Harmony is what tells one bar from the next. */
  pitched?: PitchedNote[];
  bpm?: number | null;
}

export function autoSync(
  audio: AudioFeatures,
  chart: ChartNote[],
  options: AutoSyncOptions = {},
): AutoSyncResult | null {
  if (chart.length < 16 || audio.frames < FPS * 5) return null;
  const notes = prepareNotes(chart);
  const chroma = chartChroma(options.pitched ?? [], notes.time[notes.time.length - 1] + 2);

  // 1. Coarse: which tempo ratio, roughly which offset?
  const coarse: Path[] = [];
  const range = { minOffset: -45, maxOffset: 45 };
  for (let scale = 0.7; scale < 1.45; scale *= 1.015) {
    coarse.push(
      tracePath(audio, notes, chroma, { scale, windowSec: 6, hopSec: 3, stepFrames: 4, ...range }),
    );
  }
  coarse.sort((a, b) => b.total - a.total);

  // 2. Medium: a finer grid around the best few, exact enough for refinement.
  const tried: Path[] = [];
  for (const c of coarse.slice(0, 3)) {
    for (const k of [0.995, 1, 1.005]) {
      const mid = c.offsets.slice().sort((a, b) => a - b);
      tried.push(
        tracePath(audio, notes, chroma, {
          scale: c.scale * k,
          windowSec: 5,
          hopSec: 1.5,
          stepFrames: 2,
          minOffset: mid[0] - 3,
          maxOffset: mid[mid.length - 1] + 3,
        }),
      );
    }
  }
  tried.sort((a, b) => b.total - a.total);

  const path = tried[0];

  const beatSec = (options.bpm ? 60 / options.bpm : 0.5) * path.scale;

  // 3. Fine: milliseconds.
  let pieces = toPieces(audio, notes, path);
  pieces = pieces.map((p) => refinePiece(audio, notes, p, 0.08, 6, 2));
  const settled = pieces.map((p) => refinePiece(audio, notes, p, 0.04, 5, 2));

  // What the second pass still wanted to move is the wobble left over.
  const moves: number[] = [];
  settled.forEach((p, k) => {
    for (const [c, a] of p.anchors) {
      moves.push(Math.abs(a - mapThroughAnchors(pieces[k].anchors, c)) * 1000);
    }
  });
  moves.sort((a, b) => a - b);
  const spreadMs = moves.length ? moves[Math.floor(moves.length * 0.9)] : 0;

  const warp = toWarp(settled);
  const report = verify(audio, notes, chart, chroma, warp, beatSec, spreadMs);
  const [first, lastA] = [warp.anchors[0], warp.anchors[warp.anchors.length - 1]];
  const tempoScale =
    warp.anchors.length > 1 ? (lastA[1] - first[1]) / (lastA[0] - first[0]) : path.scale;
  return { warp, report, tempoScale };
}
