/**
 * The notes a player will actually be asked to hit: chart + mapping + alignment.
 *
 * Pure, and separate from the canvas, because every silent way to be unfair to
 * the player lives here.
 */

import type { ChartNote, DrumType, SongAlignment } from "../../shared/types.js";
import { chartTimeToAudioTime, isSkipped } from "./alignment.js";

export interface PlayNote {
  /** Time in AUDIO seconds — alignment already applied. */
  audioTime: number;
  drumType: DrumType;
}

/**
 * Two notes in one lane closer than this are one hit.
 *
 * A lane is one pad: struck once, it can only answer one note, so the second is a
 * guaranteed miss however well you play. Happens whenever two instruments share a
 * lane (tambourine doubling the hat, two toms together). Kept well under the
 * fastest thing a person plays on purpose — a flam is ~30ms.
 */
const SAME_HIT_SEC = 0.02;

export function buildPlayNotes(
  chart: ChartNote[],
  mapping: Record<number, DrumType>,
  alignment: SongAlignment,
): PlayNote[] {
  const notes: PlayNote[] = [];
  for (const n of chart) {
    // Unmapped notes are DROPPED, not scored as misses: it means the app doesn't
    // know this kit, and the player shouldn't be punished for that.
    if (!(n.midiNote in mapping)) continue;
    // Bars the recording doesn't have can't be played along to.
    if (isSkipped(alignment.warp, n.time)) continue;
    const audioTime = chartTimeToAudioTime(n.time, alignment);
    // Before the audio starts there is no moment at which it could be hit.
    if (audioTime < 0) continue;
    notes.push({ audioTime, drumType: mapping[n.midiNote] });
  }
  notes.sort((a, b) => a.audioTime - b.audioTime);

  const last: Partial<Record<DrumType, number>> = {};
  return notes.filter((n) => {
    const previous = last[n.drumType];
    if (previous !== undefined && n.audioTime - previous < SAME_HIT_SEC) return false;
    last[n.drumType] = n.audioTime;
    return true;
  });
}
