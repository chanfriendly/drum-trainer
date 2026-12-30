/**
 * Slow a recording down without lowering its pitch, and without smearing the drums.
 *
 * Every stretcher works by laying short overlapping slices down further apart than it
 * picked them up. Held notes survive that. A drum hit doesn't: the slice boundary falls
 * inside the attack, and you hear it twice or softened, which is exactly the sound a
 * drummer needs to be sharp.
 *
 * So the slices are not spread evenly. Around each hit the recording is copied straight
 * across at its original speed, and all the stretching is done in between, where there is
 * only ringing. Each hit then lands exactly where the slower tempo puts it, which is also
 * what lets practice be judged as strictly as full speed.
 *
 * The slice matching is WSOLA (waveform-similarity overlap-add).
 */

/** Slice length and spacing. Long enough to hold a bass note's cycle. */
const SLICE_SEC = 0.04;
const HOP_SEC = SLICE_SEC / 2;
/** How far a slice may slide to line its wave up with the one before. */
const SLIDE_SEC = 0.012;

/**
 * Copied straight across around each hit. Before it, a little over half a slice: any less
 * and the slice before the copy already holds the attack, and plays a ghost of it early.
 */
const BEFORE_HIT_SEC = SLICE_SEC / 2 + 0.002;
const AFTER_HIT_SEC = 0.045;

/**
 * Where in the recording each moment of the stretched version comes from.
 *
 * @param hits Seconds, ascending. `[stretchedSec, recordingSec]` pairs come back.
 */
export function stretchMap(hits: number[], durationSec: number, speed: number): [number, number][] {
  const map: [number, number][] = [[0, 0]];
  for (const [i, hit] of hits.entries()) {
    const at = hit / speed;
    const next = hits[i + 1] ?? Infinity;
    const start = Math.max(0, hit - BEFORE_HIT_SEC);
    // Fast passages: never let one hit's copy run into the next one's.
    const end = Math.min(durationSec, hit + Math.min(AFTER_HIT_SEC, (next - hit) * 0.6));
    const [lastOut, lastIn] = map[map.length - 1];
    if (start <= lastIn || at - (hit - start) <= lastOut) continue;
    map.push([at - (hit - start), start], [at + (end - hit), end]);
  }
  const [lastOut] = map[map.length - 1];
  if (durationSec / speed > lastOut) map.push([durationSec / speed, durationSec]);
  return map;
}

/**
 * @param channels Same length each. All are cut at the same places, or the stereo image
 *   would wander.
 * @param speed 0.5 is half speed. Meant for 0.25 to 1.
 * @param hits Seconds, ascending: see `findHits`.
 */
export function stretch(
  channels: Float32Array[],
  sampleRate: number,
  speed: number,
  hits: number[],
): Float32Array[] {
  const length = channels[0].length;
  if (speed === 1) return channels.map((c) => c.slice());

  const map = stretchMap(hits, length / sampleRate, speed);
  const outLength = Math.round(length / speed);
  const slice = Math.round(SLICE_SEC * sampleRate);
  const hop = Math.round(HOP_SEC * sampleRate);
  const slide = Math.round(SLIDE_SEC * sampleRate);
  const window = Float32Array.from(
    { length: slice },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / slice),
  );

  // Similarity is judged on one mono copy.
  const mono = new Float32Array(length);
  for (const c of channels) for (let i = 0; i < length; i++) mono[i] += c[i];

  const out = channels.map(() => new Float32Array(outLength + slice));
  const weight = new Float32Array(outLength + slice);
  let piece = 0;
  let previous = -Infinity; // where the last slice was picked up
  for (let at = -hop; at < outLength; at += hop) {
    // The slice's middle is what has to be in the right place.
    const middle = (at + slice / 2) / sampleRate;
    while (piece < map.length - 2 && map[piece + 1][0] <= middle) piece++;
    const [outA, inA] = map[piece];
    const [outB, inB] = map[piece + 1] ?? [outA + 1, inA + speed];
    const slope = (inB - inA) / Math.max(1e-9, outB - outA);
    const wanted = Math.round((inA + (middle - outA) * slope) * sampleRate - slice / 2);

    // Copying straight across needs no search: the wave already continues.
    const copying = Math.abs(slope - 1) < 1e-6;
    // Sliding must not reach the next hit either.
    const latest = Math.round((inB + SLICE_SEC / 2) * sampleRate) - slice;
    const from = copying ? wanted : bestStart(mono, previous + hop, wanted, latest, slide, slice);
    for (let i = 0; i < slice; i++) {
      const o = at + i;
      if (o < 0) continue;
      weight[o] += window[i];
      const s = from + i;
      if (s < 0 || s >= length) continue;
      for (let c = 0; c < channels.length; c++) out[c][o] += channels[c][s] * window[i];
    }
    previous = from;
  }
  for (const c of out) for (let i = 0; i < outLength; i++) c[i] /= Math.max(1e-3, weight[i]);
  return out.map((c) => c.subarray(0, outLength));
}

/**
 * Near `wanted`, the start whose wave best matches what would naturally have come next.
 * Rough first, then every sample around the winner.
 */
function bestStart(
  x: Float32Array,
  natural: number,
  wanted: number,
  latest: number,
  slide: number,
  slice: number,
): number {
  if (!Number.isFinite(natural) || natural < 0 || natural + slice >= x.length) return wanted;
  const likeness = (start: number, step: number): number => {
    if (start < 0 || start > latest || start + slice >= x.length) return -Infinity;
    let dot = 0;
    let energy = 1e-9;
    for (let i = 0; i < slice; i += step) {
      const v = x[start + i];
      dot += v * x[natural + i];
      energy += v * v;
    }
    return dot / Math.sqrt(energy);
  };
  const search = (from: number, to: number, stride: number, step: number): number => {
    let best = wanted;
    let most = -Infinity;
    for (let s = from; s <= to; s += stride) {
      const value = likeness(s, step);
      if (value > most) [best, most] = [s, value];
    }
    return best;
  };
  const rough = search(wanted - slide, wanted + slide, 6, 6);
  return search(rough - 6, rough + 6, 1, 2);
}

/** Where the recording's sharp attacks are, in seconds. */
export function findHits(channels: Float32Array[], sampleRate: number): number[] {
  const step = Math.round(0.002 * sampleRate);
  const frames = Math.floor(channels[0].length / step);
  // Loudness of the highs. A bass note's own cycle is loud and soft many times a second;
  // the difference between neighbouring samples barely sees it.
  const level = new Float32Array(frames);
  for (const c of channels) {
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      for (let i = Math.max(1, f * step); i < (f + 1) * step; i++) sum += (c[i] - c[i - 1]) ** 2;
      level[f] += sum;
    }
  }
  const around = (from: number, to: number): number => {
    let sum = 0;
    for (let f = Math.max(0, from); f < Math.min(frames, to); f++) sum += level[f];
    return sum / Math.max(1, to - from);
  };
  // How much louder the next 8ms are than the last 20.
  const loud = around(0, frames);
  const rise = Float32Array.from({ length: frames }, (_, f) =>
    Math.log((around(f, f + 4) + loud * 0.01) / (around(f - 10, f) + loud * 0.01)),
  );
  const hits: number[] = [];
  for (let f = 1; f < frames - 1; f++) {
    if (rise[f] < 1) continue;
    let peak = true;
    for (let k = -12; k <= 12 && peak; k++) peak = (rise[f + k] ?? 0) <= rise[f];
    if (peak && (f * step) / sampleRate - (hits.at(-1) ?? -1) > 0.03) hits.push((f * step) / sampleRate);
  }
  return hits;
}
