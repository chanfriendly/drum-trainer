/**
 * Where does the recording have drums but the chart has nothing to play?
 *
 * Landing on hits says nothing about the reverse: a chart that skips a whole passage
 * can still score 100%. Sync uses this to doubt such a chart, but only when it has the
 * drums on their own. The Sync screen lists the stretches either way.
 */

/** Loudness of a recording, one number per half second. */
export const LEVEL_SEC = 0.5;

/** A bar or two of rest is music. Longer than this is worth pointing out. */
const MIN_GAP_SEC = 5;

/** Long enough to doubt the whole chart. A missing outro isn't worth anyone's time. */
const PASSAGE_SEC = 10;

/**
 * Quieter than this share of the song's loud moments counts as silence, which
 * leaves out the faint bleed a separated drum stem has when nobody is drumming.
 */
const QUIET = 0.2;

export interface Stretch {
  /** Seconds in the recording. */
  from: number;
  to: number;
}

/** Which half seconds have something going on, as opposed to silence or bleed. */
export function sounding(levels: Float32Array): boolean[] {
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.75)] ?? 0;
  return Array.from(levels, (level) => level > 0 && level >= loud * QUIET);
}

export function loudness(mono: Float32Array, sampleRate: number): Float32Array {
  const size = Math.round(sampleRate * LEVEL_SEC);
  const levels = new Float32Array(Math.ceil(mono.length / size));
  for (let w = 0; w < levels.length; w++) {
    const end = Math.min(mono.length, (w + 1) * size);
    let sum = 0;
    for (let i = w * size; i < end; i++) sum += mono[i] * mono[i];
    levels[w] = Math.sqrt(sum / (end - w * size));
  }
  return levels;
}

/**
 * @param noteTimes When the player has something to hit, in recording seconds, ascending.
 * @param levels From `loudness`: of the drum stem if there is one, else of the whole
 *   recording, in which case a stretch may just be the band playing without drums.
 */
export function emptyStretches(noteTimes: number[], levels: Float32Array): Stretch[] {
  const on = sounding(levels);
  const found: Stretch[] = [];
  const edges = [0, ...noteTimes, levels.length * LEVEL_SEC];
  for (let i = 1; i < edges.length; i++) {
    if (edges[i] - edges[i - 1] < MIN_GAP_SEC) continue;
    // Shrink to the part with sound in it, so silence before the band comes in, or
    // after it stops, is not reported.
    let first = Math.ceil(edges[i - 1] / LEVEL_SEC);
    let last = Math.floor(edges[i] / LEVEL_SEC) - 1;
    while (first <= last && !on[first]) first++;
    while (last >= first && !on[last]) last--;
    const [from, to] = [first * LEVEL_SEC, (last + 1) * LEVEL_SEC];
    if (to - from >= MIN_GAP_SEC) found.push({ from, to });
  }
  return found;
}

/** The empty stretches long enough to put a song in doubt. Same arguments. */
export function missingPassages(noteTimes: number[], levels: Float32Array): Stretch[] {
  return emptyStretches(noteTimes, levels).filter(({ from, to }) => to - from >= PASSAGE_SEC);
}
