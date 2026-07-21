/**
 * Chart↔audio alignment estimation.
 *
 * Finds the `{offsetMs, tempoScale}` that maps chart time onto audio time, by
 * correlating the chart's note times against an onset-strength envelope
 * computed from the audio. See `SongAlignment` in shared/types.ts for why this
 * is necessary at all.
 *
 * This runs in the RENDERER because the renderer has Web Audio
 * (`decodeAudioData`), which decodes mp3/m4a/flac with no native dependency and
 * no ffmpeg. Doing it in main would mean shipping an audio decoder.
 *
 * Everything here is PURE — plain arrays in, numbers out, no DOM and no
 * Electron. Per CLAUDE.md → Principles, that makes it the rare part of this app
 * whose correctness assertions can actually establish, so it is tested against a
 * real song in tests/alignment.test.ts.
 */

import type { TranscribedNote, WarpAnchor } from "../../shared/types.js";

// Analysis sample rate. Onsets don't need fidelity, and this keeps the FFT cheap.
export const ANALYSIS_SAMPLE_RATE = 22050;
const N_FFT = 1024;
const HOP = 256;

/** GM notes that carry the beat. Hi-hats are dense and smear the correlation. */
const BEAT_NOTES = new Set([35, 36, 38, 40]);

/**
 * Frames of lead between an onset's true time and its flux peak.
 *
 * FFT frame `f` spans samples [f*HOP, f*HOP + N_FFT), so it is CENTERED half a
 * window later than it starts, and flux[i] compares frame i+1 against i. The
 * net effect is that a transient at time t peaks at frame `t*fps - LEAD`, where
 * LEAD = 1 + N_FFT/(2*HOP) = 3 frames = ~35ms at these settings.
 *
 * This is not cosmetic. Left uncorrected it biases every estimated offset by
 * ~35ms — larger than the ±25ms Perfect window — so every song would judge
 * systematically early. Measured empirically at -3.13 frames for a click at
 * t=1.0s, which is this constant plus sub-frame windowing asymmetry.
 */
const FRAME_LEAD = 1 + N_FFT / (2 * HOP);

export interface OnsetEnvelope {
  /** Onset strength per frame, standardized to mean 0 / stdev 1. */
  strength: Float32Array;
  /** Frames per second. */
  fps: number;
}

/** Envelope frame index for an audio time, correcting the FFT framing lead. */
export function frameForTime(time: number, fps: number): number {
  return Math.round(time * fps - FRAME_LEAD);
}

/** Audio time at an envelope frame. Inverse of frameForTime. */
export function timeOfFrame(frame: number, fps: number): number {
  return (frame + FRAME_LEAD) / fps;
}

export interface AlignmentEstimate {
  offsetMs: number;
  tempoScale: number;
  /** Mean envelope strength at the winning alignment, in stdevs. */
  confidence: number;
}

// ── FFT ───────────────────────────────────────────────────────────────
// Iterative in-place radix-2 Cooley-Tukey. Only used at N_FFT, which is a power
// of two by construction.

function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;

  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + len / 2] * curRe - im[i + j + len / 2] * curIm;
        const vIm = re[i + j + len / 2] * curIm + im[i + j + len / 2] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

// ── Onset envelope ────────────────────────────────────────────────────

/**
 * Spectral flux onset envelope: per frame, the summed positive change in
 * log-magnitude spectrum. Percussive hits produce broadband energy jumps, which
 * is exactly what this measures.
 *
 * @param mono Mono samples at ANALYSIS_SAMPLE_RATE.
 */
export function onsetEnvelope(mono: Float32Array, sampleRate = ANALYSIS_SAMPLE_RATE): OnsetEnvelope {
  const frameCount = Math.max(0, 1 + Math.floor((mono.length - N_FFT) / HOP));
  if (frameCount < 2) {
    return { strength: new Float32Array(0), fps: sampleRate / HOP };
  }

  const window = new Float32Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N_FFT - 1)); // Hann
  }

  const bins = N_FFT / 2 + 1;
  const re = new Float32Array(N_FFT);
  const im = new Float32Array(N_FFT);
  let prev = new Float32Array(bins);
  let cur = new Float32Array(bins);
  const flux = new Float32Array(frameCount - 1);

  for (let f = 0; f < frameCount; f++) {
    const start = f * HOP;
    for (let i = 0; i < N_FFT; i++) {
      re[i] = mono[start + i] * window[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    for (let b = 0; b < bins; b++) {
      cur[b] = Math.log1p(Math.hypot(re[b], im[b]));
    }
    if (f > 0) {
      let sum = 0;
      for (let b = 0; b < bins; b++) {
        const d = cur[b] - prev[b];
        if (d > 0) sum += d; // half-wave rectify: only energy increases
      }
      flux[f - 1] = sum;
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  // Standardize so `confidence` is in stdevs and comparable across songs.
  let mean = 0;
  for (let i = 0; i < flux.length; i++) mean += flux[i];
  mean /= flux.length;
  let variance = 0;
  for (let i = 0; i < flux.length; i++) variance += (flux[i] - mean) ** 2;
  const stdev = Math.sqrt(variance / flux.length) || 1e-9;
  for (let i = 0; i < flux.length; i++) flux[i] = (flux[i] - mean) / stdev;

  return { strength: flux, fps: sampleRate / HOP };
}

/** Downmix to mono. Resampling is the caller's job (use an OfflineAudioContext). */
export function toMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const out = new Float32Array(channels[0].length);
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (const ch of channels) sum += ch[i];
    out[i] = sum / channels.length;
  }
  return out;
}

// ── Alignment search ──────────────────────────────────────────────────

/** Mean envelope strength where the mapped notes land. Higher = better lock. */
function score(
  env: OnsetEnvelope,
  times: Float32Array,
  scale: number,
  offsetSec: number,
  minHits: number,
): number {
  const { strength, fps } = env;
  let sum = 0;
  let hits = 0;
  for (let i = 0; i < times.length; i++) {
    const frame = frameForTime(times[i] * scale + offsetSec, fps);
    if (frame >= 0 && frame < strength.length) {
      sum += strength[frame];
      hits++;
    }
  }
  return hits < minHits ? -Infinity : sum / hits;
}

export interface EstimateOptions {
  /** Widest plausible constant shift, seconds. */
  minOffsetSec?: number;
  maxOffsetSec?: number;
  /**
   * Widest plausible tempo ratio. ±6%, and the width is load-bearing: the first
   * guess of ±3% "covers transcription error comfortably" was measured wrong on
   * Holiday in Cambodia, whose chart needs scale ≈1.031. With the ceiling at
   * 1.03 the sweep pinned to the edge and then chose a wrong offset to
   * compensate — a silently wrong answer, not a degraded one. ±6% costs 2× the
   * coarse sweep, which is still well under a second.
   */
  minScale?: number;
  maxScale?: number;
}

/**
 * Estimate `{offsetMs, tempoScale}` aligning `noteTimes` to the audio.
 *
 * Two-stage: a coarse joint sweep over (scale, offset), then a fine local
 * refine around the winner. A single-stage fine sweep would be ~100x the work
 * for the same answer.
 *
 * Both terms are needed. Searching offset alone finds a value that fits the
 * START of the song and then drifts; that is the bug this exists to prevent.
 *
 * ── KNOW THIS BEFORE TRUSTING THE RESULT ─────────────────────────────
 * `offsetMs` IS AMBIGUOUS BY WHOLE BARS. A drum groove repeats: bar N looks
 * exactly like bar N+1 to a correlator, so an alignment shifted by one bar
 * scores just as well as the true one. Measured on the first real song, the
 * search found two near-equal answers ~2s apart — one bar at 110bpm.
 *
 * What that means in practice:
 *  - `tempoScale` IS reliable. Drift accumulates over the whole song, so a
 *    wrong scale is punished everywhere and the correct one wins clearly.
 *  - `offsetMs` is reliable only modulo one bar. Only song structure (an intro,
 *    a fill, a break) breaks the tie, and a repetitive song may not have enough.
 *
 * So this is a SUGGESTION requiring confirmation, never a silent auto-apply.
 * The UI must let the player nudge by ±1 bar and hear the result. A high
 * `confidence` means "locked onto the groove", NOT "locked onto the right bar".
 */
export function estimateAlignment(
  env: OnsetEnvelope,
  chart: { time: number; midiNote: number }[],
  options: EstimateOptions = {},
): AlignmentEstimate {
  const {
    minOffsetSec = -6,
    maxOffsetSec = 16,
    minScale = 0.94,
    maxScale = 1.06,
  } = options;

  if (env.strength.length === 0 || chart.length === 0) {
    return { offsetMs: 0, tempoScale: 1, confidence: 0 };
  }

  // Prefer kick/snare; fall back to everything if the chart has none.
  const beat = chart.filter((n) => BEAT_NOTES.has(n.midiNote));
  const source = beat.length >= 20 ? beat : chart;
  const times = Float32Array.from(source.map((n) => n.time));
  const minHits = Math.max(10, Math.floor(times.length * 0.5));

  const coarseOffsetStep = 4 / env.fps;
  const coarseScaleStep = 0.0005;

  let best = { scale: 1, offset: 0, value: -Infinity };
  for (let scale = minScale; scale <= maxScale; scale += coarseScaleStep) {
    for (let off = minOffsetSec; off <= maxOffsetSec; off += coarseOffsetStep) {
      const value = score(env, times, scale, off, minHits);
      if (value > best.value) best = { scale, offset: off, value };
    }
  }

  // Fine refine. The coarse grid can only be off by one step in each axis, so a
  // narrow window around the winner is sufficient.
  const fineOffsetStep = 1 / (env.fps * 4);
  for (
    let scale = best.scale - coarseScaleStep;
    scale <= best.scale + coarseScaleStep;
    scale += coarseScaleStep / 5
  ) {
    for (
      let off = best.offset - coarseOffsetStep;
      off <= best.offset + coarseOffsetStep;
      off += fineOffsetStep
    ) {
      const value = score(env, times, scale, off, minHits);
      if (value > best.value) best = { scale, offset: off, value };
    }
  }

  return {
    offsetMs: best.offset * 1000,
    tempoScale: best.scale,
    confidence: best.value,
  };
}

/**
 * The drift correction at a chart time: linear interpolation between anchors,
 * held flat outside them. No warp (or an empty one) is exactly zero, so every
 * saved song without one behaves precisely as before.
 */
export function warpExtraMs(
  warp: readonly WarpAnchor[] | undefined,
  chartSec: number,
): number {
  if (!warp || warp.length === 0) return 0;
  if (chartSec <= warp[0].chartSec) return warp[0].extraMs;
  const last = warp[warp.length - 1];
  if (chartSec >= last.chartSec) return last.extraMs;
  let lo = 0;
  let hi = warp.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (warp[mid].chartSec <= chartSec) lo = mid;
    else hi = mid;
  }
  const a = warp[lo];
  const b = warp[hi];
  const f = (chartSec - a.chartSec) / (b.chartSec - a.chartSec);
  return a.extraMs + f * (b.extraMs - a.extraMs);
}

/** Apply an alignment to a chart time. The one place the mapping is defined. */
export function chartTimeToAudioTime(
  chartSeconds: number,
  alignment: { offsetMs: number; tempoScale: number; warp?: WarpAnchor[] },
): number {
  return (
    chartSeconds * alignment.tempoScale +
    (alignment.offsetMs + warpExtraMs(alignment.warp, chartSeconds)) / 1000
  );
}

// ── Candidate ranking (the way out of the bar ambiguity) ──────────────

/**
 * Audio onset times, in seconds.
 *
 * `estimateAlignment` only ever asks "is there energy where a chart note
 * lands?". It never asks the reverse — "is there a chart note for this hit?" —
 * so a bar-shifted chart, which still lands on real hits, scores identically.
 * Detecting the onsets explicitly is what makes the reverse question askable.
 */
export function detectOnsets(env: OnsetEnvelope, threshold = 0.5): number[] {
  const { strength, fps } = env;
  const refractory = Math.max(1, Math.round(0.03 * fps)); // one strike = one onset
  const times: number[] = [];
  let last = -Infinity;

  for (let i = 1; i < strength.length - 1; i++) {
    if (strength[i] < threshold) continue;
    if (strength[i] < strength[i - 1] || strength[i] < strength[i + 1]) continue;
    if (i - last < refractory) continue;
    times.push(timeOfFrame(i, fps));
    last = i;
  }
  return times;
}

export interface AlignmentScore {
  /** Share of AUDIO onsets that a chart note explains. */
  precision: number;
  /** Share of CHART notes that land on an audio onset. */
  recall: number;
  f1: number;
}

/**
 * Symmetric score: how well do the chart and the audio explain EACH OTHER?
 *
 * This is the fix for bar ambiguity. `score()` above is a mean — it rewards
 * notes hitting onsets and is blind to onsets nobody played and notes landing
 * in silence, which is exactly why every bar looks alike to it. Counting both
 * directions makes a song's edges matter: a chart shifted a bar early starts
 * before the drums come in (recall drops) and leaves real hits at the end
 * unexplained (precision drops).
 *
 * Precision is depressed on a full mix, where bass and vocals produce onsets no
 * drum chart will ever explain. That's fine: candidates are compared against
 * each other on the same audio, so the penalty is common to all of them and
 * cancels in the ranking. Read the RANKING, not the absolute number.
 */
export function scoreSymmetric(
  chartAudioTimes: number[],
  onsetTimes: number[],
  toleranceSec = 0.03,
): AlignmentScore {
  if (chartAudioTimes.length === 0 || onsetTimes.length === 0) {
    return { precision: 0, recall: 0, f1: 0 };
  }

  // Both lists are sorted, so a merge-style sweep beats a nested scan.
  const nearest = (needles: number[], haystack: number[]): number => {
    let hits = 0;
    let j = 0;
    for (const t of needles) {
      while (j + 1 < haystack.length && Math.abs(haystack[j + 1] - t) <= Math.abs(haystack[j] - t)) {
        j++;
      }
      if (Math.abs(haystack[j] - t) <= toleranceSec) hits++;
    }
    return hits;
  };

  const recall = nearest(chartAudioTimes, onsetTimes) / chartAudioTimes.length;
  const precision = nearest(onsetTimes, chartAudioTimes) / onsetTimes.length;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1 };
}

export interface AlignmentCandidate extends AlignmentScore {
  offsetMs: number;
  tempoScale: number;
  /**
   * BEATS away from the estimator's first guess. 0 is the raw estimate.
   *
   * Beats, not bars. Enumerating only whole bars was wrong: the seed can land a
   * single BEAT off (a kick/snare groove repeats every two beats, not every
   * bar), and then the truth isn't in the candidate set at all — measured as a
   * clean 501ms error at 120bpm, i.e. exactly one beat.
   */
  beatsFromSeed: number;
  /**
   * Present when this candidate is a drift-corrected track (a breathing
   * recording): choosing it must apply this warp along with the offset.
   */
  warp?: WarpAnchor[];
}

/** Human label for a candidate's shift: "+1 bar", "−2 beats", "estimate". */
export function describeShift(beatsFromSeed: number, beatsPerBar = 4): string {
  if (beatsFromSeed === 0) return "estimate";
  const sign = beatsFromSeed > 0 ? "+" : "−";
  const n = Math.abs(beatsFromSeed);
  if (n % beatsPerBar === 0) {
    const bars = n / beatsPerBar;
    return `${sign}${bars} bar${bars === 1 ? "" : "s"}`;
  }
  return `${sign}${n} beat${n === 1 ? "" : "s"}`;
}

export interface AlignmentAnalysis {
  /** Best first. */
  candidates: AlignmentCandidate[];
  /** True when the winner beats the runner-up clearly enough to just pick it. */
  confident: boolean;
  /** F1 gap between the top two. The number behind `confident`. */
  margin: number;
  /**
   * Worst per-window timing residual after the linear fit, ms.
   *
   * The linear model assumes the recording holds ONE tempo. Real playing
   * breathes. This measures what the straight line couldn't explain: fit each
   * 20s window's own best offset and see how far they wander from the line.
   */
  residualMs: number;
  /** Residual exceeds the Perfect window: no single tempo can fit this take. */
  breathes: boolean;
}

/**
 * F1 gap above which the winner is treated as obviously right.
 *
 * CALIBRATED ON ONE SONG, so treat it as what it is. On the oracle — audio
 * rendered from its own chart, the clearest case that can exist — the true
 * alignment beats the runner-up by only 0.050 (0.819 vs 0.769). A repetitive
 * groove simply doesn't separate by much, even with a symmetric metric: shifting
 * a beat still lands most notes on real hits, and only the song's edges, fills
 * and breaks disagree.
 *
 * So this is set just under that, and `confident` is a HINT that sets the UI's
 * tone — never permission to skip the preview. The margin is reported alongside
 * it precisely so nobody has to trust this constant.
 */
const CONFIDENT_MARGIN = 0.04;

/**
 * Resolution of the seed's phase search, ms. Finer than the ±25ms Perfect
 * window by enough that phase error stops being the limiting factor, and
 * coarse enough that a full-beat sweep stays ~200 evaluations.
 */
const PHASE_STEP_MS = 5;

/**
 * Best offset within ±radius of `centre`, taking the CENTRE of the winning
 * plateau rather than its first sample.
 *
 * The plateau is the point. `scoreSymmetric` matches within a ±30ms tolerance,
 * so on clean audio the score SATURATES: every offset across a ~60ms band
 * scores identically, and a plain argmax returns whichever edge it scanned
 * first. Measured on synthetic click tracks, that produced a dead-constant
 * ~30ms error — independent of note count and of the true offset, i.e. half the
 * matching tolerance, exactly as an edge-of-plateau bias predicts.
 *
 * A tight error around a non-zero mean is a systematic bug, not noise (the same
 * reading that caught FRAME_LEAD twice). Real songs hide it because their
 * scores never saturate; a well-separated stem or a rendered chart is precisely
 * where it would bite, and those are the easy cases that should be exact.
 */
function bestOffsetNear(
  centre: number,
  radiusMs: number,
  stepMs: number,
  f1At: (offsetMs: number) => number,
): number {
  let bestF1 = -Infinity;
  const scores: { offsetMs: number; f1: number }[] = [];
  for (let d = -radiusMs; d <= radiusMs; d += stepMs) {
    const offsetMs = centre + d;
    const f1 = f1At(offsetMs);
    scores.push({ offsetMs, f1 });
    if (f1 > bestF1) bestF1 = f1;
  }

  // Widest contiguous run at the best score, then its midpoint. Ties elsewhere
  // in the sweep (a repetitive groove aliasing a bar away) must not drag the
  // answer between them, so only the run containing the FIRST best sample counts.
  const start = scores.findIndex((s) => s.f1 >= bestF1);
  let end = start;
  while (end + 1 < scores.length && scores[end + 1].f1 >= bestF1) end++;
  return (scores[start].offsetMs + scores[end].offsetMs) / 2;
}

/**
 * Rank the plausible alignments instead of guessing one.
 *
 * `estimateAlignment` finds a good fit but cannot know which BAR it landed on.
 * This enumerates the bar-shifted alternatives, scores each symmetrically, and
 * reports them ranked with the margin between them — so the UI can say "this
 * one, clearly" or "these two are nearly tied, listen to both" instead of
 * silently picking and hoping.
 *
 * Needs `bpm` to know how long a bar is. Without it there is only one candidate,
 * which is honest: we cannot enumerate alternatives we can't measure.
 */
export function analyzeAlignment(
  env: OnsetEnvelope,
  chart: { time: number; midiNote: number }[],
  options: { bpm?: number | null; beatsPerBar?: number; maxBars?: number } = {},
): AlignmentAnalysis {
  const { bpm, beatsPerBar = 4, maxBars = 2 } = options;

  const seed = estimateAlignment(env, chart);
  const onsets = detectOnsets(env);

  /**
   * ALL notes here, not just kick/snare — the opposite of what the seed search
   * wants, and deliberately so.
   *
   * The mean-based seed uses beat notes because dense hats smear an average.
   * But precision asks "what share of AUDIO onsets does the chart explain?", and
   * scoring only kick/snare against every onset caps it at roughly
   * beatNotes/onsets — measured at 0.545 on the oracle, with the runner-up at
   * 0.505. Nearly flat, i.e. nearly useless for ranking. Feeding it every note
   * lets an onset actually be explained.
   */
  const times = chart.map((n) => n.time);

  const scoreAt = (offsetMs: number): AlignmentScore =>
    scoreSymmetric(
      times.map((t) => t * seed.tempoScale + offsetMs / 1000),
      onsets,
    );

  const candidates: AlignmentCandidate[] = [];
  const beatSec = bpm ? 60 / bpm : null;

  // Beat granularity, spanning ±maxBars worth of beats. A groove aliases at the
  // beat, so bar-only candidates can miss the truth entirely.
  const maxBeats = maxBars * beatsPerBar;

  /**
   * ANCHOR THE CANDIDATES ON A FINE SWEEP, not on the raw seed.
   *
   * Every candidate below is a whole-BEAT shift of an anchor, so the anchor's
   * sub-beat phase is inherited by all of them. If that phase is wrong the
   * truth is not in the candidate set AT ALL, and no amount of enumerating more
   * bars puts it there — the per-candidate ±40ms retune cannot cross the gap.
   *
   * Measured on a known-truth pair (an ADTOF chart against the audio it was
   * transcribed from, so truth is exactly offset 0): the seed landed 1844ms
   * out, which is 3.9 beats — not a whole number. The truth scored f1 0.705
   * against the winning candidate's 0.664, so the METRIC was right and would
   * have picked it; the nearest offered candidate was 206ms away, enough to
   * auto-Miss the whole song.
   *
   * A LOCAL search around the seed is not enough, and failing that way is
   * instructive: anchored to the seed it found a higher-scoring phase inside
   * its window and moved there, which broke a pair that previously worked
   * (Hounds of Love, correct at 3ms, went to 1648ms). The best phase is not
   * necessarily near the seed. So sweep the whole span the candidates cover and
   * take the global best; the beat enumeration then supplies the alternatives,
   * which is the part only a human can settle.
   */
  const anchorOffsetMs = beatSec
    ? bestOffsetNear(seed.offsetMs, maxBeats * beatSec * 1000, PHASE_STEP_MS, (o) => scoreAt(o).f1)
    : seed.offsetMs;
  const shifts = beatSec ? Array.from({ length: maxBeats * 2 + 1 }, (_, i) => i - maxBeats) : [0];

  for (const beats of shifts) {
    // Re-tune each candidate locally: the bar-shifted position may sit slightly
    // better a few ms either way, and judging candidates at a stale offset would
    // rank them on a handicap rather than on merit.
    const seeded = anchorOffsetMs + beats * (beatSec ?? 0) * 1000;
    const offsetMs = bestOffsetNear(seeded, 40, 5, (o) => scoreAt(o).f1);
    const best = { score: scoreAt(offsetMs) };

    candidates.push({
      offsetMs,
      tempoScale: seed.tempoScale,
      beatsFromSeed: beats,
      ...best.score,
    });
  }

  candidates.sort((a, b) => b.f1 - a.f1);
  const margin = candidates.length > 1 ? candidates[0].f1 - candidates[1].f1 : 1;

  return {
    candidates,
    margin,
    confident: candidates.length === 1 || margin >= CONFIDENT_MARGIN,
    ...residualFor(env, times, candidates[0]),
  };
}

/**
 * How much of the timing the straight line failed to explain.
 *
 * Each window is searched only ±0.4s around the global fit — less than half a
 * bar at any sane tempo, so a window cannot silently hop to a neighbouring bar
 * and report that hop as "residual".
 */
function residualFor(
  env: OnsetEnvelope,
  chartTimes: number[],
  best: { offsetMs: number; tempoScale: number },
): { residualMs: number; breathes: boolean } {
  const span = chartTimes[chartTimes.length - 1] ?? 0;
  if (span < 40) return { residualMs: 0, breathes: false }; // too short to drift

  const windowSec = 20;
  const residuals: number[] = [];

  for (let start = 0; start + windowSec <= span; start += windowSec) {
    const inWindow = chartTimes.filter((t) => t >= start && t < start + windowSec);
    if (inWindow.length < 10) continue;

    let bestLocal = { delta: 0, value: -Infinity };
    for (let delta = -0.4; delta <= 0.4; delta += 1 / (env.fps * 2)) {
      const value = score(
        env,
        Float32Array.from(inWindow),
        best.tempoScale,
        best.offsetMs / 1000 + delta,
        Math.max(5, Math.floor(inWindow.length * 0.5)),
      );
      if (value > bestLocal.value) bestLocal = { delta, value };
    }
    residuals.push(Math.abs(bestLocal.delta) * 1000);
  }

  const residualMs = residuals.length ? Math.max(...residuals) : 0;
  return { residualMs, breathes: residualMs > 25 };
}

// ── Drift estimation (piecewise warp) ─────────────────────────────────
//
// The linear model assumes the recording holds one tempo. A recording made
// without a click track does not: measured on Holiday in Cambodia (1980, no
// click), the chart wanders ±600ms around the BEST POSSIBLE straight line — so
// no `{offsetMs, tempoScale}` keeps the song playable, and the fix has to be a
// time-varying correction.
//
// The danger is aliasing. On a dense eighth-note groove, a drift path shifted
// by one eighth still lands every note on SOME hit, and both the envelope and
// an unlabeled note list score it identically — measured: the flat-onset fit
// and the envelope fit each locked confidently onto paths one eighth apart.
// What breaks the tie is note IDENTITY: a kick shifted onto a hi-hat stops
// matching once kicks may only match kicks. So the drift is fit twice, by two
// independent signals — a label-aware match against the transcription, and the
// onset envelope — and an anchor is kept only where both trace the same curve.
// Same philosophy as bar corroboration, one level down.

/** Search half-range around the linear fit. Also the sanity limit: a path that
 * needs more than this is more likely a wrong bar than real drift. */
const DRIFT_RANGE_MS = 600;
const DRIFT_STEP_MS = 5;
/** Window over CHART time. 10s is long enough to hold a distinctive kick
 * pattern and short enough that drift within it stays under the tolerance. */
const DRIFT_WINDOW_SEC = 10;
const DRIFT_HOP_SEC = 5;
/** Max drift change per hop — 100ms over 5s caps the local tempo deviation at
 * 2%, so the path can breathe but cannot jump to a neighbouring eighth. */
const DRIFT_MAX_STEP_MS = 100;
/** Kick may only match kick, snare only snare. Tolerance is looser than the
 * symbolic aligner's 25ms because the drift within a window adds jitter. */
const DRIFT_MATCH_TOL_SEC = 0.03;
/** The two paths must land this close for a window to count as agreed. Half an
 * eighth note at 120bpm — an eighth-aliased path fails it everywhere. */
const DRIFT_AGREEMENT_MS = 90;
/** Below this label match rate a window's path is a guess, not a lock. */
const DRIFT_WINDOW_RATE_FLOOR = 0.3;
/** Fewer agreed windows than this and the curve is not established. */
const DRIFT_MIN_ANCHORS = 4;
/** A span the linear model already fits — don't add a warp for noise. */
const DRIFT_MIN_SPAN_MS = 40;

export interface DriftEstimate {
  anchors: WarpAnchor[];
  /** max − min anchor correction: how much drift the line failed to explain. */
  spanMs: number;
  /** Windows where the two signals agreed, out of those with enough data. */
  agreedWindows: number;
  totalWindows: number;
}

/** GM notes each transcriber class may match. Identity is the anti-aliasing. */
const DRIFT_CLASSES: { chartNotes: number[]; transcribedNote: number }[] = [
  { chartNotes: [35, 36], transcribedNote: 35 }, // kick
  { chartNotes: [37, 38, 40], transcribedNote: 38 }, // snare (+ side stick)
];

/** Fraction of `times` (sorted) landing within `tol` of some `ref` (sorted). */
function matchedFraction(times: number[], ref: number[], tol: number): number {
  if (times.length === 0 || ref.length === 0) return 0;
  let hits = 0;
  let j = 0;
  for (const t of times) {
    while (j + 1 < ref.length && Math.abs(ref[j + 1] - t) <= Math.abs(ref[j] - t)) j++;
    if (Math.abs(ref[j] - t) <= tol) hits++;
  }
  return hits / times.length;
}

/**
 * Continuity-constrained best path through per-window score curves: pick one
 * delta per window maximizing the summed score, moving at most `maxStepBins`
 * between neighbours. Windows with no data (all-zero rows) are bridged — the
 * constraint alone carries the path across them.
 */
function driftPath(scores: Float32Array[], maxStepBins: number): Int32Array {
  const n = scores.length;
  const m = scores[0]?.length ?? 0;
  const total = new Float32Array(n * m).fill(-Infinity);
  const from = new Int32Array(n * m);
  for (let d = 0; d < m; d++) total[d] = scores[0][d];
  for (let w = 1; w < n; w++) {
    for (let d = 0; d < m; d++) {
      let bestPrev = -Infinity;
      let bestK = d;
      const lo = Math.max(0, d - maxStepBins);
      const hi = Math.min(m - 1, d + maxStepBins);
      for (let k = lo; k <= hi; k++) {
        const v = total[(w - 1) * m + k];
        if (v > bestPrev) {
          bestPrev = v;
          bestK = k;
        }
      }
      total[w * m + d] = bestPrev + scores[w][d];
      from[w * m + d] = bestK;
    }
  }
  const path = new Int32Array(n);
  let best = -Infinity;
  for (let d = 0; d < m; d++) {
    if (total[(n - 1) * m + d] > best) {
      best = total[(n - 1) * m + d];
      path[n - 1] = d;
    }
  }
  for (let w = n - 1; w > 0; w--) path[w - 1] = from[w * m + path[w]];
  return path;
}

/**
 * Fit a piecewise drift correction on top of a settled linear alignment.
 *
 * Returns null — meaning "the line is the answer, add nothing" — unless a
 * drift curve is POSITIVELY established: enough windows where the label-aware
 * transcription match and the onset envelope independently agree on the same
 * correction, spanning more drift than the linear fit's own noise floor, and
 * not pinned to the search edge (which smells of a wrong bar, not drift).
 *
 * The BASE must already be the right bar — this searches only ±600ms and
 * trusts the caller (corroborateAlignment) to have settled the bar first.
 */
export function estimateDrift(
  env: OnsetEnvelope,
  chart: { time: number; midiNote: number }[],
  transcription: TranscribedNote[],
  base: { offsetMs: number; tempoScale: number },
): DriftEstimate | null {
  if (chart.length === 0 || transcription.length === 0 || env.strength.length === 0) return null;

  const lastChart = chart[chart.length - 1].time;
  if (lastChart < DRIFT_WINDOW_SEC * 4) return null; // too short to drift

  const deltas: number[] = [];
  for (let d = -DRIFT_RANGE_MS; d <= DRIFT_RANGE_MS; d += DRIFT_STEP_MS) deltas.push(d / 1000);
  const m = deltas.length;
  const maxStepBins = Math.round(DRIFT_MAX_STEP_MS / DRIFT_STEP_MS);

  // Chart and transcription times per class, sorted, mapped through the base.
  const classes = DRIFT_CLASSES.map((c) => ({
    chart: chart
      .filter((n) => c.chartNotes.includes(n.midiNote))
      .map((n) => n.time)
      .sort((a, b) => a - b),
    ref: transcription
      .filter((n) => n.midiNote === c.transcribedNote)
      .map((n) => n.time)
      .sort((a, b) => a - b),
  })).filter((c) => c.chart.length > 0 && c.ref.length > 0);
  if (classes.length === 0) return null;

  const beatTimes = chart
    .filter((n) => BEAT_NOTES.has(n.midiNote))
    .map((n) => n.time);

  const toAudio = (t: number, deltaSec: number): number =>
    t * base.tempoScale + base.offsetMs / 1000 + deltaSec;

  const starts: number[] = [];
  for (let w = 0; w + DRIFT_WINDOW_SEC <= lastChart; w += DRIFT_HOP_SEC) starts.push(w);
  if (starts.length < DRIFT_MIN_ANCHORS) return null;

  // Per-window score curves for both signals.
  const labelScores: Float32Array[] = [];
  const labelUsable: boolean[] = [];
  const envScores: Float32Array[] = [];
  for (const w of starts) {
    const segs = classes.map((c) => ({
      seg: c.chart.filter((t) => t >= w && t < w + DRIFT_WINDOW_SEC),
      ref: c.ref,
    }));
    const notes = segs.reduce((sum, s) => sum + s.seg.length, 0);
    const label = new Float32Array(m);
    for (let d = 0; d < m; d++) {
      let hits = 0;
      for (const s of segs) {
        hits +=
          matchedFraction(
            s.seg.map((t) => toAudio(t, deltas[d])),
            s.ref,
            DRIFT_MATCH_TOL_SEC,
          ) * s.seg.length;
      }
      label[d] = notes > 0 ? hits / notes : 0;
    }
    labelScores.push(label);
    labelUsable.push(notes >= 6);

    // Envelope: mean onset strength where the window's beat notes land,
    // min-max normalized per window so loud sections don't dominate the DP.
    const seg = beatTimes.filter((t) => t >= w && t < w + DRIFT_WINDOW_SEC);
    const raw = new Float32Array(m);
    if (seg.length >= 6) {
      for (let d = 0; d < m; d++) {
        let sum = 0;
        let count = 0;
        for (const t of seg) {
          const frame = frameForTime(toAudio(t, deltas[d]), env.fps);
          if (frame >= 0 && frame < env.strength.length) {
            sum += env.strength[frame];
            count++;
          }
        }
        raw[d] = count > 0 ? sum / count : 0;
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (const v of raw) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > 1e-9) for (let d = 0; d < m; d++) raw[d] = (raw[d] - lo) / (hi - lo);
      else raw.fill(0);
    }
    envScores.push(raw);
  }

  const labelPath = driftPath(labelScores, maxStepBins);
  const envPath = driftPath(envScores, maxStepBins);

  // Keep only windows where BOTH signals have data, the label match actually
  // locked, and the two independent paths coincide.
  const anchors: WarpAnchor[] = [];
  let usable = 0;
  const edgeBin = Math.round(30 / DRIFT_STEP_MS); // "pinned to the edge" margin
  let edgy = 0;
  for (let w = 0; w < starts.length; w++) {
    if (!labelUsable[w]) continue;
    usable++;
    const labelMs = deltas[labelPath[w]] * 1000;
    const envMs = deltas[envPath[w]] * 1000;
    if (labelScores[w][labelPath[w]] < DRIFT_WINDOW_RATE_FLOOR) continue;
    if (Math.abs(labelMs - envMs) > DRIFT_AGREEMENT_MS) continue;
    if (labelPath[w] <= edgeBin || labelPath[w] >= m - 1 - edgeBin) edgy++;
    anchors.push({ chartSec: starts[w] + DRIFT_WINDOW_SEC / 2, extraMs: labelMs });
  }

  if (anchors.length < DRIFT_MIN_ANCHORS) return null;
  // A curve hugging the search edge is a wrong-bar symptom, not drift.
  if (edgy / anchors.length > 0.3) return null;

  let lo = Infinity;
  let hi = -Infinity;
  for (const a of anchors) {
    if (a.extraMs < lo) lo = a.extraMs;
    if (a.extraMs > hi) hi = a.extraMs;
  }
  const spanMs = hi - lo;
  if (spanMs < DRIFT_MIN_SPAN_MS) return null;

  return { anchors, spanMs, agreedWindows: anchors.length, totalWindows: usable };
}

// ── Drift tracks (candidates for a breathing song with an unsettled bar) ──
//
// MEASURED, on Holiday in Cambodia: with real tempo drift, EVERY linear
// diagnostic goes wrong at once — the onset winner landed 7.1s off (a phrase-
// level self-similarity), the constant-offset symbolic scan landed half a beat
// off (a drift-averaged compromise with meaningless phase), and a drift fit
// seeded from the wrong base happily "corrected" its way to a confident match
// (warped rate 0.696 at the alias vs 0.716 at the truth — no gate can honestly
// tell 0.696 from 0.716). So for a breathing song whose bar the two methods do
// NOT agree on, the machine must not pick. What it CAN do is find the few
// drift-corrected tracks that fit at all and hand them to the ear — with the
// warp attached, the preview and scope finally work across the whole song, so
// one listen settles what no metric can.

/** One plausible drift-corrected alignment for the ear to judge. */
export interface DriftTrack {
  offsetMs: number;
  tempoScale: number;
  /** Anchors relative to offsetMs, ready to store as `alignment.warp`. */
  warp: WarpAnchor[];
  spanMs: number;
  /** Warped kick/snare match rate — the ranking signal. */
  labeledRate: number;
  /** Warped all-notes match rate — comparable to corroboration's matchRate. */
  allRate: number;
  agreedWindows: number;
  totalWindows: number;
}

/** Warped label-aware match rate over the whole chart (exact, not diff-array). */
function labeledRateFor(
  chart: { time: number; midiNote: number }[],
  transcription: TranscribedNote[],
  map: (t: number) => number,
): number {
  let hits = 0;
  let total = 0;
  for (const c of DRIFT_CLASSES) {
    const ref = transcription
      .filter((n) => n.midiNote === c.transcribedNote)
      .map((n) => n.time)
      .sort((a, b) => a - b);
    if (ref.length === 0) continue;
    const times = chart
      .filter((n) => c.chartNotes.includes(n.midiNote))
      .map((n) => map(n.time))
      .sort((a, b) => a - b);
    hits += matchedFraction(times, ref, DRIFT_MATCH_TOL_SEC) * times.length;
    total += times.length;
  }
  return total > 0 ? hits / total : 0;
}

/**
 * The few drift-corrected alignments that plausibly fit a breathing recording,
 * best first. Empty when the song is too short, the transcription too poor, or
 * nothing locks — callers fall back to the linear candidate flow.
 *
 * One DP over the whole offset span per track: the continuity constraint means
 * a single run finds the best track through ANY base, so the base does not
 * have to be guessed beforehand (guessing it is exactly what failed — see the
 * section comment). Later tracks come from re-running with the previous
 * winners' tubes masked out, so they are genuinely distinct placements, not
 * jitter around the first.
 */
/**
 * Pearson correlation between the chart's note-density profile (at a constant
 * offset) and the transcription's, over 1s bins.
 *
 * WHY DENSITY. Every note-level metric aliases on a repetitive song — measured
 * on Holiday in Cambodia, a placement 10s wrong BEAT the truth on labeled F1
 * (0.438 vs 0.421) because the transcription's labels are noisy exactly where
 * the structure is. But the shape of activity over time — a sparse intro
 * snapping into a dense body, a breakdown, an outro — cannot be faked by
 * repetition, and needs no labels. Measured on the same song: 0.61–0.64 near
 * the truth vs 0.35–0.52 at the three phrase aliases. Coarse (the dense body
 * flattens the top over a few seconds), so it gates the REGION; the label DP
 * settles the phase within it.
 */
function densityCorrelation(
  chartTimes: number[],
  refTimes: number[],
  tempoScale: number,
  offsetSec: number,
  spanSec: number,
): number {
  const bins = Math.max(1, Math.ceil(spanSec));
  const a = new Float64Array(bins);
  const b = new Float64Array(bins);
  for (const t of chartTimes) {
    const x = Math.floor(t * tempoScale + offsetSec);
    if (x >= 0 && x < bins) a[x]++;
  }
  for (const t of refTimes) {
    const x = Math.floor(t);
    if (x >= 0 && x < bins) b[x]++;
  }
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < bins; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= bins;
  mb /= bins;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < bins; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  const den = Math.sqrt(da * db);
  return den > 0 ? num / den : 0;
}

/** Offsets whose density correlation trails the best by more than this are
 * excluded from the track search. Calibrated on the measured split above —
 * the truth region sat within 0.03 of the max, the aliases 0.12+ below. */
const DENSITY_TOLERANCE = 0.06;

export function estimateDriftTracks(
  env: OnsetEnvelope,
  chart: { time: number; midiNote: number }[],
  transcription: TranscribedNote[],
  tempoScale: number,
  options: { minOffsetSec?: number; maxOffsetSec?: number; maxTracks?: number } = {},
): DriftTrack[] {
  const { minOffsetSec = -6, maxOffsetSec = 16, maxTracks = 3 } = options;
  if (chart.length === 0 || transcription.length === 0 || env.strength.length === 0) return [];
  const lastChart = chart[chart.length - 1].time;
  if (lastChart < DRIFT_WINDOW_SEC * 4) return [];

  // Gate the search to the offset region the density profile supports.
  const allChartTimes = chart.map((n) => n.time);
  const allRefTimes = transcription.map((n) => n.time);
  const spanSec = Math.max(
    lastChart * tempoScale + maxOffsetSec,
    allRefTimes.reduce((max, t) => Math.max(max, t), 0),
  );
  const corrStep = 0.25;
  let bestCorr = -Infinity;
  const corrs: { offsetSec: number; corr: number }[] = [];
  for (let off = minOffsetSec; off <= maxOffsetSec; off += corrStep) {
    const corr = densityCorrelation(allChartTimes, allRefTimes, tempoScale, off, spanSec);
    corrs.push({ offsetSec: off, corr });
    if (corr > bestCorr) bestCorr = corr;
  }
  const allowed = corrs.filter((c) => c.corr >= bestCorr - DENSITY_TOLERANCE);
  // Pad by ~a beat so the DP can breathe around the region's edges.
  const gateMinSec = Math.max(minOffsetSec, allowed[0].offsetSec - 0.7);
  const gateMaxSec = Math.min(maxOffsetSec, allowed[allowed.length - 1].offsetSec + 0.7);

  const centreMs = ((gateMinSec + gateMaxSec) / 2) * 1000;
  const halfRangeMs = Math.max(DRIFT_RANGE_MS, ((gateMaxSec - gateMinSec) / 2) * 1000);
  const m = Math.floor((2 * halfRangeMs) / DRIFT_STEP_MS) + 1;
  const deltaMsAt = (d: number): number => -halfRangeMs + d * DRIFT_STEP_MS;
  const maxStepBins = Math.round(DRIFT_MAX_STEP_MS / DRIFT_STEP_MS);

  const classes = DRIFT_CLASSES.map((c) => ({
    chart: chart.filter((n) => c.chartNotes.includes(n.midiNote)).map((n) => n.time),
    ref: transcription
      .filter((n) => n.midiNote === c.transcribedNote)
      .map((n) => n.time)
      .sort((a, b) => a - b),
  })).filter((c) => c.chart.length > 0 && c.ref.length > 0);
  if (classes.length === 0) return [];

  const beatTimes = chart.filter((n) => BEAT_NOTES.has(n.midiNote)).map((n) => n.time);
  const starts: number[] = [];
  for (let w = 0; w + DRIFT_WINDOW_SEC <= lastChart; w += DRIFT_HOP_SEC) starts.push(w);
  if (starts.length < DRIFT_MIN_ANCHORS) return [];

  // Label curves over the wide span, built with a difference array: for each
  // (note, ref) pair the matching deltas form one contiguous bin range, so the
  // whole curve is range-increments plus one prefix sum — the naive per-bin
  // rescan would be ~100× the work at this width. (A note under two refs less
  // than 2·tol apart counts twice here; that tiny optimism only shapes the
  // path search — reported rates are recomputed exactly.)
  const labelScores: Float32Array[] = [];
  const labelUsable: boolean[] = [];
  const envScores: Float32Array[] = [];
  for (const w of starts) {
    const diff = new Float32Array(m + 1);
    let notes = 0;
    for (const c of classes) {
      for (const t of c.chart) {
        if (t < w || t >= w + DRIFT_WINDOW_SEC) continue;
        notes++;
        const mapped = t * tempoScale + centreMs / 1000;
        for (const r of c.ref) {
          const lo = (r - mapped - DRIFT_MATCH_TOL_SEC) * 1000;
          const hi = (r - mapped + DRIFT_MATCH_TOL_SEC) * 1000;
          if (hi < -halfRangeMs || lo > halfRangeMs) continue;
          const b0 = Math.max(0, Math.ceil((lo + halfRangeMs) / DRIFT_STEP_MS));
          const b1 = Math.min(m - 1, Math.floor((hi + halfRangeMs) / DRIFT_STEP_MS));
          if (b0 <= b1) {
            diff[b0] += 1;
            diff[b1 + 1] -= 1;
          }
        }
      }
    }
    const label = new Float32Array(m);
    let acc = 0;
    for (let d = 0; d < m; d++) {
      acc += diff[d];
      label[d] = notes > 0 ? Math.min(1, acc / notes) : 0;
    }
    labelScores.push(label);
    labelUsable.push(notes >= 6);

    // Envelope curve, min-max normalized per window (same as estimateDrift).
    const seg = beatTimes.filter((t) => t >= w && t < w + DRIFT_WINDOW_SEC);
    const raw = new Float32Array(m);
    if (seg.length >= 6) {
      for (let d = 0; d < m; d++) {
        let sum = 0;
        let count = 0;
        const deltaSec = deltaMsAt(d) / 1000;
        for (const t of seg) {
          const frame = frameForTime(t * tempoScale + centreMs / 1000 + deltaSec, env.fps);
          if (frame >= 0 && frame < env.strength.length) {
            sum += env.strength[frame];
            count++;
          }
        }
        raw[d] = count > 0 ? sum / count : 0;
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (const v of raw) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > 1e-9) for (let d = 0; d < m; d++) raw[d] = (raw[d] - lo) / (hi - lo);
      else raw.fill(0);
    }
    envScores.push(raw);
  }

  const tracks: DriftTrack[] = [];
  // Masked per iteration so each track is a genuinely different placement.
  const masked = labelScores.map((s) => Float32Array.from(s));
  const MASK_BINS = Math.round(250 / DRIFT_STEP_MS); // ±250ms tube per winner

  for (let k = 0; k < maxTracks; k++) {
    const labelPath = driftPath(masked, maxStepBins);

    // Envelope corroboration INSIDE a tube around the label path: the envelope
    // aliases freely across a span this wide, so it only gets a vote on the
    // local drift shape, never on the base.
    const tubeBins = Math.round(DRIFT_RANGE_MS / DRIFT_STEP_MS);
    const envTube = envScores.map((s, w) => {
      const out = new Float32Array(m).fill(-1e9);
      const lo = Math.max(0, labelPath[w] - tubeBins);
      const hi = Math.min(m - 1, labelPath[w] + tubeBins);
      for (let d = lo; d <= hi; d++) out[d] = s[d];
      return out;
    });
    const envPath = driftPath(envTube, maxStepBins);

    const agreed: { chartSec: number; extraMs: number }[] = [];
    let usable = 0;
    for (let w = 0; w < starts.length; w++) {
      if (!labelUsable[w]) continue;
      usable++;
      if (labelScores[w][labelPath[w]] < DRIFT_WINDOW_RATE_FLOOR) continue;
      if (Math.abs(deltaMsAt(labelPath[w]) - deltaMsAt(envPath[w])) > DRIFT_AGREEMENT_MS) continue;
      agreed.push({ chartSec: starts[w] + DRIFT_WINDOW_SEC / 2, extraMs: deltaMsAt(labelPath[w]) });
    }
    if (agreed.length < DRIFT_MIN_ANCHORS) break;

    // Centre the track: base = median agreed correction, warp = the rest.
    const sorted = agreed.map((a) => a.extraMs).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const offsetMs = centreMs + median;
    const warp = agreed.map((a) => ({ chartSec: a.chartSec, extraMs: a.extraMs - median }));
    const map = (t: number): number =>
      t * tempoScale + (offsetMs + warpExtraMs(warp, t)) / 1000;

    const refTimes = transcription.map((n) => n.time).sort((a, b) => a - b);
    const chartMapped = chart.map((n) => map(n.time)).sort((a, b) => a - b);
    const track: DriftTrack = {
      offsetMs,
      tempoScale,
      warp,
      spanMs: sorted[sorted.length - 1] - sorted[0],
      labeledRate: labeledRateFor(chart, transcription, map),
      allRate: matchedFraction(chartMapped, refTimes, 0.025),
      agreedWindows: agreed.length,
      totalWindows: usable,
    };
    if (track.labeledRate < 0.25) break; // junk from here down
    tracks.push(track);

    for (let w = 0; w < starts.length; w++) {
      const lo = Math.max(0, labelPath[w] - MASK_BINS);
      const hi = Math.min(m - 1, labelPath[w] + MASK_BINS);
      for (let d = lo; d <= hi; d++) masked[w][d] = -1e9;
    }
  }

  return tracks.sort((a, b) => b.labeledRate - a.labeledRate);
}

// ── Transcription-corroborated alignment ──────────────────────────────
//
// The onset aligner correlates a chart against AUDIO ENERGY, so it can only ever
// know "the groove sits here" — it cannot tell one bar of a repeating groove from
// the next, which is why `analyzeAlignment` ranks candidates and asks a human to
// settle the bar (see its docstring, and CLAUDE.md → Auto-alignment).
//
// A drum TRANSCRIPTION breaks that tie. Matching the human chart against the
// transcribed notes is a note-vs-note comparison in AUDIO TIME, so the song's
// actual structure — where fills and breaks fall — is in the signal, and the
// correct bar wins outright where every bar looked alike to the correlator. This
// is the same method that pinned Red to −1501ms by hand.
//
// It is not a silver bullet: a highly repetitive song aliases here too, and a
// poor transcription matches nothing. So corroboration is CONSERVATIVE — it
// speaks up only when the symbolic match is both strong AND lands on an
// alignment the onset aligner also supports, and stays silent otherwise. Silence
// means "fall back to the human-in-Sync flow", never "guess".

/**
 * Match rate a symbolic alignment must clear to be trusted at all. Below this
 * the transcription is too poor to describe the same performance as the chart,
 * so even an agreement is coincidence. A backstop; the primary gate is agreement
 * below. Measured: genuine pairs score 0.66–0.95, the ambiguous ones 0.22–0.56.
 */
const CORROBORATION_MATCH_FLOOR = 0.6;

/**
 * How close the onset winner and the symbolic best must land, in BEATS, to count
 * as agreement — the heart of corroboration.
 *
 * Two independent signals — audio energy and note identity — coinciding on the
 * same offset is what resolves the bar; the odds of both aliasing to the SAME
 * wrong bar are low. A margin-over-the-next-bar test does NOT work here: a
 * repetitive groove matches nearly as well one bar over, so every genuine pair
 * has a small margin (D Is for Dangerous agrees to 2ms at 90% yet its margin is
 * tiny). Measured, the split is stark: the alignable songs agree within ~15ms,
 * the rest disagree by seconds — so this threshold is not delicate.
 */
const CORROBORATION_AGREEMENT_BEATS = 0.6;

export interface SymbolicMatch {
  offsetMs: number;
  tempoScale: number;
  /** Share of chart notes landing within tolerance of a transcribed note. */
  matchRate: number;
  /** matchRate lead over the best offset at least one bar away. */
  margin: number;
}

/** Chart notes (shifted, sorted) landing within `tol` of some ref time. */
function countMatches(shifted: number[], ref: number[], tol: number): number {
  if (shifted.length === 0 || ref.length === 0) return 0;
  let hits = 0;
  let j = 0;
  for (const t of shifted) {
    while (j + 1 < ref.length && Math.abs(ref[j + 1] - t) <= Math.abs(ref[j] - t)) j++;
    if (Math.abs(ref[j] - t) <= tol) hits++;
  }
  return hits;
}

/**
 * Best constant offset aligning the chart to the transcription, at a FIXED tempo
 * scale (the onset aligner recovers scale reliably; only the offset's bar is in
 * doubt). Reports how far it beats the best bar-shifted alternative, which is the
 * confidence that matters — a lead means the structure disambiguated the bar.
 */
export function symbolicAlignment(
  chartTimes: number[],
  refTimes: number[],
  tempoScale: number,
  options: {
    bpm: number;
    beatsPerBar?: number;
    minOffsetSec?: number;
    maxOffsetSec?: number;
    toleranceSec?: number;
  },
): SymbolicMatch {
  const { bpm, beatsPerBar = 4, minOffsetSec = -6, maxOffsetSec = 16, toleranceSec = 0.025 } =
    options;
  const scaled = chartTimes.map((t) => t * tempoScale).sort((a, b) => a - b);
  const ref = [...refTimes].sort((a, b) => a - b);
  if (scaled.length === 0 || ref.length === 0) {
    return { offsetMs: 0, tempoScale, matchRate: 0, margin: 0 };
  }

  const stepSec = toleranceSec / 2; // fine enough that phase isn't the limit
  const rateAt = (offsetSec: number): number =>
    countMatches(
      scaled.map((t) => t + offsetSec),
      ref,
      toleranceSec,
    ) / scaled.length;

  let best = { offsetSec: 0, rate: -1 };
  const grid: { offsetSec: number; rate: number }[] = [];
  for (let off = minOffsetSec; off <= maxOffsetSec; off += stepSec) {
    const rate = rateAt(off);
    grid.push({ offsetSec: off, rate });
    if (rate > best.rate) best = { offsetSec: off, rate };
  }

  // Margin: the best rate at least one bar away from the winner. A repetitive
  // groove scores nearly as high one bar over; a song with structure does not.
  const barSec = (beatsPerBar * 60) / bpm;
  let alt = 0;
  for (const g of grid) {
    if (Math.abs(g.offsetSec - best.offsetSec) >= barSec && g.rate > alt) alt = g.rate;
  }

  return {
    offsetMs: best.offsetSec * 1000,
    tempoScale,
    matchRate: best.rate,
    margin: best.rate - alt,
  };
}

export interface CorroboratedAlignment {
  offsetMs: number;
  tempoScale: number;
  /** True only when the symbolic match is strong AND onset-supported. */
  corroborated: boolean;
  /** Symbolic match rate at the chosen offset — the headline confidence. */
  matchRate: number;
  /** For diagnostics: where each method landed, ms. */
  onsetOffsetMs: number;
  symbolicOffsetMs: number;
  /**
   * Piecewise drift correction, present only when the recording breathes and
   * two independent signals traced the same drift curve (see estimateDrift).
   */
  warp?: WarpAnchor[];
  /** How much drift the warp corrects, ms (max − min anchor). */
  driftSpanMs?: number;
  /**
   * When NOT corroborated on a breathing song: the drift-corrected placements
   * that plausibly fit, for the ear to pick between (see estimateDriftTracks).
   */
  tracks?: DriftTrack[];
}

/**
 * Combine the onset aligner and a drum transcription into one alignment, and say
 * whether it is trustworthy enough to apply without a human ear.
 *
 * The onset aligner supplies the reliable tempo scale and the set of bars worth
 * considering; the transcription picks which of those bars is right. It counts as
 * corroborated only when all three hold:
 *   1. the onset winner and the symbolic best land on the SAME offset (within
 *      `CORROBORATION_AGREEMENT_BEATS`) — two independent signals agreeing is
 *      what settles the bar; and
 *   2. the symbolic match is strong (`matchRate` ≥ floor) — a backstop against
 *      two methods coinciding on a low-confidence offset by chance.
 * Otherwise `corroborated` is false and the onset winner is returned unchanged,
 * for the human-in-Sync flow to handle exactly as before.
 *
 * When corroborated, the SYMBOLIC offset is applied — note-vs-note matching
 * places the offset more precisely than energy correlation — with the onset
 * aligner's tempo scale, which it recovers reliably.
 */
export function corroborateAlignment(
  env: OnsetEnvelope,
  chart: { time: number; midiNote: number }[],
  transcription: TranscribedNote[],
  options: { bpm?: number | null; beatsPerBar?: number } = {},
): CorroboratedAlignment {
  const { bpm, beatsPerBar = 4 } = options;
  const onset = analyzeAlignment(env, chart, { bpm, beatsPerBar });
  const winner = onset.candidates[0];

  // No tempo, no bar to reason about, and no way to enumerate alternatives — the
  // transcription can't corroborate what it can't frame. Defer to onset.
  if (!bpm || transcription.length === 0 || chart.length === 0) {
    return {
      offsetMs: winner.offsetMs,
      tempoScale: winner.tempoScale,
      corroborated: false,
      matchRate: 0,
      onsetOffsetMs: winner.offsetMs,
      symbolicOffsetMs: winner.offsetMs,
    };
  }

  const chartTimes = chart.map((n) => n.time);
  const refTimes = transcription.map((n) => n.time).sort((a, b) => a - b);
  const sym = symbolicAlignment(chartTimes, refTimes, winner.tempoScale, { bpm, beatsPerBar });

  const agreementMs = (60 / bpm) * 1000 * CORROBORATION_AGREEMENT_BEATS;
  const agrees = Math.abs(winner.offsetMs - sym.offsetMs) < agreementMs;
  const linearCorroborated = agrees && sym.matchRate >= CORROBORATION_MATCH_FLOOR;

  // Drift may refine an alignment ONLY when the two methods already agree on
  // the bar. Fitting drift from an unsettled base and then trusting the warped
  // match was tried and is a trap — measured on Holiday in Cambodia, a drift
  // fit seeded 7.1s wrong still reached a warped rate of 0.696, indistinguishable
  // from the truth's 0.716. Consensus first, correction second.
  if (agrees) {
    const base = {
      offsetMs: linearCorroborated ? sym.offsetMs : winner.offsetMs,
      tempoScale: winner.tempoScale,
    };
    const drift = estimateDrift(env, chart, transcription, base);
    if (drift) {
      // The floor applies to the WARPED match: a breathing recording can never
      // match well linearly — that is exactly what kept these songs
      // uncorroborated — so judge the transcription agreement at the corrected
      // times. The warp must also actually explain something the line
      // couldn't, or it is noise.
      const scaled = chartTimes
        .map((t) => t * base.tempoScale + (base.offsetMs + warpExtraMs(drift.anchors, t)) / 1000)
        .sort((a, b) => a - b);
      const warpedRate = countMatches(scaled, refTimes, 0.025) / scaled.length;
      if (warpedRate >= CORROBORATION_MATCH_FLOOR && warpedRate > sym.matchRate) {
        return {
          offsetMs: base.offsetMs,
          tempoScale: base.tempoScale,
          corroborated: true,
          matchRate: warpedRate,
          onsetOffsetMs: winner.offsetMs,
          symbolicOffsetMs: sym.offsetMs,
          warp: drift.anchors,
          driftSpanMs: drift.spanMs,
        };
      }
    }
    return {
      offsetMs: linearCorroborated ? sym.offsetMs : winner.offsetMs,
      tempoScale: winner.tempoScale,
      corroborated: linearCorroborated,
      matchRate: sym.matchRate,
      onsetOffsetMs: winner.offsetMs,
      symbolicOffsetMs: sym.offsetMs,
    };
  }

  // No consensus on the bar. If the recording breathes, every linear diagnostic
  // is compromised at once, so instead of picking, hand back the plausible
  // drift-corrected placements for the ear to settle — with warps attached, the
  // preview and scope stay truthful across the whole song.
  const tracks =
    onset.breathes && transcription.length > 0
      ? estimateDriftTracks(env, chart, transcription, winner.tempoScale)
      : undefined;

  return {
    offsetMs: winner.offsetMs,
    tempoScale: winner.tempoScale,
    corroborated: false,
    matchRate: sym.matchRate,
    onsetOffsetMs: winner.offsetMs,
    symbolicOffsetMs: sym.offsetMs,
    tracks: tracks && tracks.length > 0 ? tracks : undefined,
  };
}
