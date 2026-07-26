/**
 * Difficulty reduction — thinning a chart into playable tiers.
 *
 * WHY THIS EXISTS. Every chart the app produces arrives at full density and
 * there was no easier version of anything: a transcribed pop song came out at
 * 8.28 notes/sec, which `difficultyFor` labels Expert, and Expert was the only
 * thing on offer. Measured on that chart, nothing was mechanically impossible
 * — zero same-lane collisions, never more than three limbs at once, hi-hat at
 * a routine 4.5 Hz — but 5 distinct instants per second with no lighter option
 * is the rhythm-game equivalent of shipping Expert only.
 *
 * TIERS ARE RELATIVE TO THE SONG, NOT ABSOLUTE DENSITIES. This mirrors how
 * rhythm games actually work: Medium on a fast song is busier than Expert on a
 * slow one. An earlier draft reduced toward a fixed notes/sec target and it
 * behaved badly — on a busy song it thinned the hi-hat to one note every three
 * seconds (technically on target, musically nonsense) while on a sparse song
 * every tier collapsed to the same chart. Per-lane fractions keep the groove
 * recognisable at every tier and degrade gracefully in both directions.
 *
 * `difficultyFor` in main/services/chart.ts is a different thing and stays
 * where it is: it labels the SOURCE chart's density for the library row.
 */

import type { Difficulty, DrumType } from "./types.js";

/** Anything with a time and a lane. Generic so callers keep their own fields. */
export interface ReducibleNote {
  time: number;
  drumType: DrumType;
}

/**
 * What fraction of each lane survives at each tier.
 *
 * Ordered by how much a lane can be thinned before the song stops being
 * recognisable. Hi-hat is the most repetitive lane and the first to go; the
 * snare backbeat is the last thing a player can still hear the song through;
 * crashes are never thinned because they are rare and mark section boundaries,
 * so dropping one costs orientation rather than effort.
 */
const LANE_KEEP: Record<Difficulty, Record<DrumType, number>> = {
  Expert: { hihat: 1, ride: 1, tom: 1, kick: 1, snare: 1, crash: 1 },
  Hard: { hihat: 0.6, ride: 0.6, tom: 0.8, kick: 0.9, snare: 1, crash: 1 },
  Medium: { hihat: 0.35, ride: 0.35, tom: 0.6, kick: 0.75, snare: 1, crash: 1 },
  Easy: { hihat: 0.2, ride: 0.2, tom: 0.4, kick: 0.5, snare: 0.9, crash: 1 },
};

export const DIFFICULTY_ORDER: Difficulty[] = ["Easy", "Medium", "Hard", "Expert"];

/**
 * Thin one lane to approximately `keep` of its notes by enforcing a minimum
 * gap, chosen by bisection.
 *
 * A minimum gap rather than "drop every Nth" because chart spacing is not
 * uniform: dropping every other note of a pattern that alternates 8ths and
 * 16ths leaves a ragged, unplayable result, while a gap floor always yields
 * something a limb can actually execute. Bisection because the surviving count
 * is monotonic in the gap but has no closed form.
 */
function thinLane<T extends ReducibleNote>(notes: T[], keep: number): T[] {
  if (keep >= 1 || notes.length <= 1) return notes;
  const target = Math.max(1, Math.round(notes.length * keep));

  const survivors = (gap: number): T[] => {
    const out: T[] = [];
    let last = -Infinity;
    for (const n of notes) {
      if (n.time - last >= gap) {
        out.push(n);
        last = n.time;
      }
    }
    return out;
  };

  let lo = 0;
  let hi = (notes[notes.length - 1].time - notes[0].time) + 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (survivors(mid).length > target) lo = mid;
    else hi = mid;
  }

  // The surviving count is a STEP function of the gap, so the target is
  // usually unreachable: an evenly-spaced quarter-note kick jumps straight
  // from "all of them" to "every other one" with nothing in between. Taking
  // the first step at-or-below the target overshoots badly on exactly those
  // lanes — measured on a real transcription, a 0.9 keep-fraction cut the kick
  // in half, making Hard and Medium identical. Take whichever neighbouring
  // step lands closer to the target instead.
  const under = survivors(hi);
  const over = survivors(lo);
  return Math.abs(over.length - target) < Math.abs(under.length - target) ? over : under;
}

/**
 * Reduce a chart to a difficulty tier.
 *
 * Expert returns the input untouched (identity, not a copy-with-rounding), so
 * playing Expert is provably the same chart the file contains. Lower tiers
 * thin per-lane and preserve every note's original time — a reduced chart is
 * always a strict SUBSET of the source, never a requantised approximation of
 * it. That matters because scoring, alignment, and the Sync scope all assume
 * chart times are the file's times.
 */
export function reduceToDifficulty<T extends ReducibleNote>(
  notes: T[],
  difficulty: Difficulty,
): T[] {
  if (difficulty === "Expert" || notes.length === 0) return notes;
  const keep = LANE_KEEP[difficulty];

  const byLane = new Map<DrumType, T[]>();
  for (const n of notes) {
    const bucket = byLane.get(n.drumType);
    if (bucket) bucket.push(n);
    else byLane.set(n.drumType, [n]);
  }

  const kept: T[] = [];
  for (const [lane, laneNotes] of byLane) {
    kept.push(...thinLane(laneNotes, keep[lane] ?? 1));
  }
  return kept.sort((a, b) => a.time - b.time);
}
