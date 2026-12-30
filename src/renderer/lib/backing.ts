/**
 * Take a drum stem out of the recording it was made from, by subtraction.
 *
 * What's left is the band. Better than using the separator's own "everything else": the
 * stem is already in the library for sync, and nothing but drums is lost.
 *
 * It only works if the two line up to the sample and match in level, and they arrive
 * neither way: a separator reading an mp3 starts 1105 samples late, and one that would
 * have clipped turns its output down. So both are measured first.
 */

/** Widest shift to look for. Encoders and splitters add tens of ms, never more. */
const REACH_SEC = 0.06;
/** Seconds compared. */
const PROBE_SEC = 5;
/** Below this the "stem" isn't from this recording. */
const MIN_LIKENESS = 0.25;

/** Null when the stem doesn't belong to the recording, so subtracting would add noise. */
export function subtractStem(
  mix: Float32Array[],
  stem: Float32Array[],
  rate: number,
): Float32Array[] | null {
  // Only the highs. A bass note moves with the kick, and would make the drums look
  // louder in the mix than they are.
  const x = highs(mix);
  const y = highs(stem);
  const n = Math.min(x.length, y.length);
  const size = Math.min(n, Math.round(PROBE_SEC * rate));
  const at = loudest(y, n, size);
  const reach = Math.round(REACH_SEC * rate);

  let lag = 0;
  let most = -Infinity;
  for (let shift = -reach; shift <= reach; shift++) {
    let sum = 0;
    // Every 5th sample is plenty to find the peak: being one off already halves it.
    for (let i = Math.max(at, -shift); i < Math.min(at + size, x.length - shift); i += 5) {
      sum += x[i + shift] * y[i];
    }
    if (sum > most) [most, lag] = [sum, shift];
  }

  let [xy, xx, yy] = [0, 1e-12, 1e-12];
  for (let i = Math.max(0, -lag); i < Math.min(y.length, x.length - lag); i++) {
    xy += x[i + lag] * y[i];
    yy += y[i] * y[i];
    xx += x[i + lag] * x[i + lag];
  }
  if (xy / Math.sqrt(xx * yy) < MIN_LIKENESS) return null;
  const gain = xy / yy;
  return mix.map((channel, c) => {
    const drums = stem[Math.min(c, stem.length - 1)];
    const out = channel.slice();
    for (let i = Math.max(0, lag); i < Math.min(out.length, drums.length + lag); i++) {
      out[i] -= gain * drums[i - lag];
    }
    return out;
  });
}

function highs(channels: Float32Array[]): Float32Array {
  const out = new Float32Array(channels[0].length);
  for (const c of channels) for (let i = 2; i < out.length; i++) out[i] += c[i] - 2 * c[i - 1] + c[i - 2];
  return out;
}

/** Where `size` samples hold the most drumming. */
function loudest(x: Float32Array, length: number, size: number): number {
  let best = 0;
  let most = -1;
  for (let from = 0; from + size <= length; from += size) {
    let sum = 0;
    for (let i = from; i < from + size; i += 8) sum += x[i] * x[i];
    if (sum > most) [most, best] = [sum, from];
  }
  return best;
}
