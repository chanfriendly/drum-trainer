/**
 * A song's beats and named sections, from the tempo map its chart came with.
 *
 * Counted in ticks, not seconds: a careful chart changes tempo every bar or two to
 * follow the band, and adding up beat lengths in seconds would drift across the joins.
 */

import type { SongSection, SongStructure } from "../../shared/types.js";

export interface TickMap {
  ticksPerQuarter: number;
  /** Beats to a bar, and what kind of note a beat is (4 = quarter, 8 = eighth). */
  signatures: { tick: number; beats: number; unit: number }[];
  sections: { tick: number; name: string }[];
  /** The last note's tick. The beats run a little past it. */
  lastTick: number;
  toSeconds: (tick: number) => number;
}

export function songStructure(map: TickMap): SongStructure {
  const { ticksPerQuarter, lastTick, toSeconds } = map;
  const signatures = map.signatures
    .filter((s) => s.beats > 0 && s.unit > 0)
    .sort((a, b) => a.tick - b.tick);
  if (signatures[0]?.tick !== 0) signatures.unshift({ tick: 0, beats: 4, unit: 4 });

  const beats: number[] = [];
  const bars: number[] = [];
  const end = lastTick + 8 * ticksPerQuarter;
  for (const [i, { tick, beats: perBar, unit }] of signatures.entries()) {
    const until = Math.min(end, signatures[i + 1]?.tick ?? end);
    const step = (ticksPerQuarter * 4) / unit;
    for (let k = 0; tick + k * step < until; k++) {
      if (k % perBar === 0) bars.push(beats.length);
      beats.push(ms(toSeconds(tick + k * step)));
    }
  }

  const sections = map.sections
    .map(({ tick, name }): SongSection => ({ time: ms(toSeconds(tick)), name: tidy(name) }))
    .filter((s) => s.name !== "")
    .sort((a, b) => a.time - b.time);
  return { beats, bars, sections };
}

const ms = (seconds: number): number => Math.round(seconds * 1000) / 1000;

/** "gtr_intro_a" is how some games name a section. People don't. */
function tidy(name: string): string {
  const plain = name.replace(/<[^>]*>/g, "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}
