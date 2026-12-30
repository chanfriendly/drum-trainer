/**
 * Correcting a chart by hand, one hit at a time. Pure.
 *
 * The player works in lanes and in the recording's time; a chart holds MIDI notes in its
 * own time. This is the way back.
 */

import type { ChartNote, DrumType, SongAlignment } from "../../shared/types.js";
import { audioTimeToChartTime, chartTimeToAudioTime, isSkipped } from "./alignment.js";

/** One MIDI note per lane, for when the song has none to copy. */
const LANE_NOTE: Record<DrumType, number> = {
  kick: 36,
  snare: 38,
  hihat: 42,
  tom: 45,
  crash: 49,
  ride: 51,
};
/** Hits this close in one lane show as one (see play-notes.ts), so they go as one. */
const SAME_HIT_SEC = 0.02;
/** Neither a ghost note nor an accent. */
const PLAIN_VELOCITY = 95;

type Song = { chart: ChartNote[]; alignment: SongAlignment };

/** Take out the hit the player sees at this place. */
export function removeHit(
  { chart, alignment }: Song,
  mapping: Record<number, DrumType>,
  drumType: DrumType,
  audioTime: number,
): ChartNote[] {
  return chart.filter(
    (n) =>
      mapping[n.midiNote] !== drumType ||
      isSkipped(alignment.warp, n.time) ||
      Math.abs(chartTimeToAudioTime(n.time, alignment) - audioTime) >= SAME_HIT_SEC,
  );
}

/** Put one in, as the drum this song already uses for that lane. */
export function addHit(
  { chart, alignment }: Song,
  mapping: Record<number, DrumType>,
  drumType: DrumType,
  audioTime: number,
): ChartNote[] {
  const uses = new Map<number, number>();
  for (const { midiNote } of chart) {
    if (mapping[midiNote] === drumType) uses.set(midiNote, (uses.get(midiNote) ?? 0) + 1);
  }
  const usual = [...uses].sort((a, b) => b[1] - a[1])[0]?.[0];
  // A remapped kit may not have the General MIDI note on this lane at all.
  const standard = LANE_NOTE[drumType];
  const midiNote =
    usual ??
    (mapping[standard] === drumType
      ? standard
      : Number(Object.keys(mapping).find((n) => mapping[Number(n)] === drumType) ?? standard));
  const time = audioTimeToChartTime(audioTime, alignment);
  return [...chart, { time, midiNote, velocity: PLAIN_VELOCITY }].sort((a, b) => a.time - b.time);
}

/**
 * Where a click means: the nearest line of the grid, or the exact time of a hit already
 * near there. Drums struck together must stay together, and a beat worked out from the
 * notes is only good to a hundredth of a second.
 *
 * @param parts Grid lines to a beat.
 */
export function snap(audioTime: number, beats: number[], parts: number, hits: number[]): number {
  const i = Math.max(0, Math.min(beats.length - 2, beats.findIndex((b) => b > audioTime) - 1));
  if (beats.length < 2) return audioTime;
  const step = (beats[i + 1] - beats[i]) / parts;
  const line = beats[i] + Math.round((audioTime - beats[i]) / step) * step;
  const near = hits.reduce((a, b) => (Math.abs(b - line) < Math.abs(a - line) ? b : a), Infinity);
  return Math.abs(near - line) < step * 0.4 ? near : line;
}
