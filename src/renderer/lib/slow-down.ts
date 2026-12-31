/**
 * Slow music down a long way without it falling apart.
 *
 * `stretch` lays slices of the recording down further apart than it picked them up. At 70%
 * that sounds clean. At half speed every moment is laid down twice, 20ms apart, and a full
 * mix turns metallic: the player heard it at once, and it measures as the sound repeating
 * itself (`scripts/eval/README.md`).
 *
 * So below `GENTLE` the sound is taken apart first, and each part slowed the way that suits
 * it:
 *   lows     the kick's body and the bass. Slices, whose repeats can't be heard this low.
 *   ringing  notes and voices. A phase vocoder: the same tones, held for longer.
 *   attacks  drum hits, consonants. Copied straight across at their real speed.
 *   noise    cymbal wash, breath, rattle. Fresh noise of the same color and loudness.
 *
 * All four are for DRUMS ALONE. A distorted guitar passes for noise and hits more than for
 * notes, and came back as a rough imitation of itself. So the band is only lows and ringing,
 * and drums and band are slowed apart whenever the song has them apart.
 *
 * Splitting into ringing, attacks and noise follows Fierro and Välimäki, "Enhanced Fuzzy
 * Decomposition of Sound Into Sines, Transients, and Noise" (2023).
 */

import { StereoFft } from "./fft.js";
import { findHits, stretch } from "./stretch.js";

/** At this speed and above, plain slices sound right, and take a tenth of the time. */
const GENTLE = 0.7;

/** Below this the kick lives, which a vocoder would smear. */
const LOWS_HZ = 260;
/** Long enough to tell one note from the next; short enough to catch an attack. */
const TONE_SIZE = 4096;
/** Half that for a whole band: a longer one smears strumming and words. */
const BAND_SIZE = 2048;
const ATTACK_SIZE = 512;
const NOISE_SIZE = 1024;

/** What there is to hear: any of these, each two channels of the same length. */
export interface Sound {
  drums?: Float32Array[];
  band?: Float32Array[];
  /** Drums and band together, when the song doesn't have them apart. */
  mix?: Float32Array[];
}

/** @returns Everything in `sound` as one recording, `length / speed` long. */
export function slowDown(sound: Sound, rate: number, speed: number): Float32Array[] {
  if (speed >= GENTLE) {
    const whole = together([sound.drums, sound.band, sound.mix]);
    return stretch(whole, rate, speed, findHits(whole, rate));
  }
  return together([
    sound.drums && slowDrums(sound.drums, rate, speed),
    sound.band && slowBand(sound.band, rate, speed),
    sound.mix && slowMix(sound.mix, rate, speed),
  ]);
}

function slowBand(channels: Float32Array[], rate: number, speed: number): Float32Array[] {
  const lows = channels.map((c) => smooth(c, rate / LOWS_HZ));
  const highs = minus(channels, lows);
  const out = stretch(lows, rate, speed, findHits(highs, rate));
  addHeld(out, highs, speed, 1, BAND_SIZE);
  return out;
}

/** The hits go across whole, and the rest as if it were a band. */
function slowMix(channels: Float32Array[], rate: number, speed: number): Float32Array[] {
  const lows = channels.map((c) => smooth(c, rate / LOWS_HZ));
  const highs = minus(channels, lows);
  const unsteady = minus(highs, pickOut(highs, rate, TONE_SIZE, "steady", 0.7, 0.8));
  const attacks = pickOut(unsteady, rate, ATTACK_SIZE, "sudden", 0.45, 0.6);
  const hits = findHits(attacks, rate);
  const out = together([stretch(lows, rate, speed, hits), stretch(attacks, rate, speed, hits)]);
  addHeld(out, minus(highs, attacks), speed, 1, BAND_SIZE);
  return out;
}

function slowDrums(channels: Float32Array[], rate: number, speed: number): Float32Array[] {
  const lows = channels.map((c) => smooth(c, rate / LOWS_HZ));
  const highs = minus(channels, lows);
  const ringing = pickOut(highs, rate, TONE_SIZE, "steady", 0.7, 0.8);
  const unsteady = minus(highs, ringing);
  const attacks = pickOut(unsteady, rate, ATTACK_SIZE, "sudden", 0.45, 0.6);
  const noise = minus(unsteady, attacks);

  // What was one sound in step is now two that aren't, and those add up quieter.
  const before = energy(minus(highs, attacks));
  const level = Math.sqrt(before / Math.max(1e-9, energy(ringing) + energy(noise)));

  // Looked for among the attacks alone, hits a full mix would hide are found too.
  const hits = findHits(attacks, rate);
  const out = together([stretch(lows, rate, speed, hits), stretch(attacks, rate, speed, hits)]);
  addHeld(out, ringing, speed, level, TONE_SIZE);
  addNoise(out, noise, speed, level);
  return out;
}

/** The slow-moving part of a wave: three moving averages, near enough a bell curve. */
function smooth(x: Float32Array, cycle: number): Float32Array {
  const half = Math.round(0.3 * cycle);
  let from = x;
  for (let pass = 0; pass < 3; pass++) {
    const to = new Float32Array(x.length);
    let sum = 0;
    for (let i = -half; i < x.length; i++) {
      if (i + half < x.length) sum += from[i + half];
      if (i - half - 1 >= 0) sum -= from[i - half - 1];
      if (i >= 0) to[i] = sum / (2 * half + 1);
    }
    from = to;
  }
  return from;
}

/**
 * The steady part of a sound, or the sudden part.
 *
 * On a spectrogram a held note is a line along time and a hit is a line across pitch. So
 * each spot is compared with its neighbours both ways. Between `lo` and `hi` it is shared.
 */
function pickOut(
  x: Float32Array[],
  rate: number,
  size: number,
  kind: "steady" | "sudden",
  lo: number,
  hi: number,
): Float32Array[] {
  const fft = new StereoFft(size);
  const hop = size / 4;
  const bins = size / 2 + 1;
  const frames = Math.ceil(x[0].length / hop) + 3;
  const start = (f: number): number => (f - 3) * hop;

  const loud = new Float32Array(frames * bins);
  for (let f = 0; f < frames; f++) {
    fft.read(x, start(f));
    for (let k = 0; k < bins; k++) loud[f * bins + k] = fft.power(k);
  }

  // Nine looks each way, over 200ms and 500Hz. At an edge, the edge again.
  const looks = (count: number, reach: number): Int32Array[] => {
    const step = Math.max(1, Math.round(reach / 8));
    return [-4, -3, -2, -1, 0, 1, 2, 3, 4].map((i) =>
      Int32Array.from({ length: count }, (_, at) => Math.max(0, Math.min(count - 1, at + i * step))),
    );
  };
  const inTime = looks(frames, (0.2 * rate) / hop);
  const inPitch = looks(bins, (500 * size) / rate);

  const out = x.map((c) => new Float32Array(c.length));
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8] = inPitch;
  for (let f = 0; f < frames; f++) {
    fft.read(x, start(f));
    const here = f * bins;
    const [t0, t1, t2, t3, t4, t5, t6, t7, t8] = inTime.map((t) => t[f] * bins);
    for (let k = 0; k < bins; k++) {
      const along = Math.sqrt(
        middleOf9(
          loud[t0 + k], loud[t1 + k], loud[t2 + k], loud[t3 + k], loud[t4 + k],
          loud[t5 + k], loud[t6 + k], loud[t7 + k], loud[t8 + k],
        ),
      );
      const across = Math.sqrt(
        middleOf9(
          loud[here + p0[k]], loud[here + p1[k]], loud[here + p2[k]], loud[here + p3[k]], loud[here + p4[k]],
          loud[here + p5[k]], loud[here + p6[k]], loud[here + p7[k]], loud[here + p8[k]],
        ),
      );
      const share = (kind === "steady" ? along : across) / (along + across + 1e-12);
      const keep = share >= hi ? 1 : share <= lo ? 0 : Math.sin((((share - lo) / (hi - lo)) * Math.PI) / 2) ** 2;
      const m = (size - k) & (size - 1);
      fft.re[k] *= keep;
      fft.im[k] *= keep;
      if (m !== k) {
        fft.re[m] *= keep;
        fft.im[m] *= keep;
      }
    }
    fft.addTo(out, start(f), 1 / 1.5);
  }
  return out;
}

/** The median. Written out because it runs millions of times a loop. */
function middleOf9(
  a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number,
): number {
  // Sort each three, then: the largest of the lows, the middle of the middles and the
  // smallest of the highs have the median as their own middle.
  const low = (x: number, y: number, z: number): number => Math.min(x, y, z);
  const high = (x: number, y: number, z: number): number => Math.max(x, y, z);
  const mid = (x: number, y: number, z: number): number =>
    Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
  return mid(
    high(low(a, b, c), low(d, e, f), low(g, h, i)),
    mid(mid(a, b, c), mid(d, e, f), mid(g, h, i)),
    low(high(a, b, c), high(d, e, f), high(g, h, i)),
  );
}

/**
 * Hold every tone for longer. Each peak in the spectrum is one tone; between two frames its
 * phase says exactly which, so it can be carried on across the wider gap. The bins around a
 * peak turn with it, or the tone would blur.
 */
function addHeld(out: Float32Array[], x: Float32Array[], speed: number, gain: number, size: number): void {
  const fft = new StereoFft(size);
  const { re, im } = fft;
  const hop = size / 4;
  const last = size / 2;
  const wasRe = new Float64Array(size);
  const wasIm = new Float64Array(size);
  const loud = new Float64Array(last + 3); // two spare zeros, so edges need no checks
  let turned = new Float64Array(last + 1);
  let turning = new Float64Array(last + 1);
  let before: number | null = null;

  for (let at = -size / 2; at < out[0].length; at += hop) {
    const from = Math.round((at + size / 2) * speed) - size / 2;
    fft.read(x, from);
    for (let k = 0; k <= last; k++) loud[k] = fft.power(k);

    if (before !== null) {
      const moved = from - before;
      let peak = -1;
      let start = 0;
      const carry = (end: number): void => {
        const p = peak;
        const m = (size - p) & (size - 1);
        const c = re[p] * wasRe[p] + im[p] * wasIm[p] + re[m] * wasRe[m] + im[m] * wasIm[m];
        const s = im[p] * wasRe[p] - re[p] * wasIm[p] - im[m] * wasRe[m] + re[m] * wasIm[m];
        const center = (2 * Math.PI * p) / size;
        const off = Math.atan2(s, c) - center * moved;
        const tone = center + (off - 2 * Math.PI * Math.round(off / (2 * Math.PI))) / moved;
        turning.fill(turned[p] + (hop - moved) * tone, start, end);
        start = end;
      };
      for (let k = 2; k < last; k++) {
        const v = loud[k];
        if (v <= loud[k - 1] || v <= loud[k - 2] || v < loud[k + 1] || v < loud[k + 2]) continue;
        if (peak >= 0) {
          let quietest = peak;
          for (let j = peak; j < k; j++) if (loud[j] < loud[quietest]) quietest = j;
          carry(quietest);
        }
        peak = k;
      }
      if (peak >= 0) carry(last + 1);
      [turned, turning] = [turning, turned];
    }
    wasRe.set(re);
    wasIm.set(im);
    before = from;
    for (let k = 1, c = 1, s = 0; k < last; k++) {
      // The same angle all the way around a peak.
      if (k === 1 || turned[k] !== turned[k - 1]) [c, s] = [Math.cos(turned[k]), Math.sin(turned[k])];
      fft.turn(k, c, s);
    }
    fft.addTo(out, at, gain / 1.5);
  }
}

/** Noise has no wave worth keeping, so repeating it can only be heard as repeating. */
function addNoise(out: Float32Array[], x: Float32Array[], speed: number, gain: number): void {
  const fft = new StereoFft(NOISE_SIZE);
  const half = NOISE_SIZE / 2;
  const ANGLES = 4096;
  const cos = Float64Array.from({ length: ANGLES }, (_, i) => Math.cos((2 * Math.PI * i) / ANGLES));
  let random = 1; // the same every time, so a loop always sounds alike
  for (let at = -half; at < out[0].length; at += NOISE_SIZE / 4) {
    fft.read(x, Math.round((at + half) * speed) - half);
    for (let k = 1; k < half; k++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      const angle = random >>> 20;
      fft.turn(k, cos[angle], cos[(angle + ANGLES / 4) % ANGLES]);
    }
    // Overlapping frames no longer agree, so they add up in power: 4/3, not 1/1.5.
    fft.addTo(out, at, (gain * 4) / 3);
  }
}

function together(parts: (Float32Array[] | undefined)[]): Float32Array[] {
  const [first, ...rest] = parts.filter((p) => p !== undefined);
  if (rest.length === 0) return first;
  return first.map((channel, c) => {
    const out = channel.slice();
    for (const part of rest) for (let i = 0; i < out.length; i++) out[i] += part[c][i];
    return out;
  });
}

export function minus(a: Float32Array[], b: Float32Array[]): Float32Array[] {
  return a.map((channel, c) => {
    const out = new Float32Array(channel.length);
    for (let i = 0; i < out.length; i++) out[i] = channel[i] - b[c][i];
    return out;
  });
}

function energy(channels: Float32Array[]): number {
  let sum = 0;
  for (const c of channels) for (let i = 0; i < c.length; i++) sum += c[i] * c[i];
  return sum;
}
