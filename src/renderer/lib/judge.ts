/**
 * Judging: which note a hit answers, and how well.
 *
 * Pure, and shared by Play and Practice so the two can't disagree about what a Perfect
 * is. Times are milliseconds on whatever clock the notes are on; the caller has already
 * taken the kit's latency off (CLAUDE.md → Principles).
 */

import type {
  DrumType,
  HitWindows,
  Judgment,
  JudgmentBreakdown,
} from "../../shared/types.js";
import type { PlayNote } from "./play-notes.js";

/** Base points. Tuned values — see CLAUDE.md → Conventions. */
const JUDGMENT_SCORE: Record<Judgment, number> = {
  perfect: 100,
  good: 60,
  early: 30,
  late: 30,
  miss: 0,
};

export function blankBreakdown(): JudgmentBreakdown {
  return { perfect: 0, good: 0, early: 0, late: 0, miss: 0 };
}

/**
 * Bucket a timing error into a judgment. `diffMs` is (hit time − note time), so
 * negative is EARLY.
 *
 * Extracted from the render path deliberately: these windows are tuned values,
 * and this is the one part of judging that assertions can prove. Returns null
 * for a hit outside every window — a stray, which is not a miss and scores
 * nothing.
 */
export function judgeTiming(diffMs: number, windows: HitWindows): Judgment | null {
  const abs = Math.abs(diffMs);
  if (abs <= windows.perfectMs) return "perfect";
  if (abs <= windows.goodMs) return "good";
  if (abs <= windows.edgeMs) return diffMs < 0 ? "early" : "late";
  return null;
}

/** Score for one hit. Combo multiplier is tuned — see CLAUDE.md → Conventions. */
export function scoreForHit(judgment: Judgment, comboAfterHit: number): number {
  return Math.round(JUDGMENT_SCORE[judgment] * (1 + comboAfterHit / 25));
}

/** The spec's accuracy formula. Denominator is EVERY mapped note in the song. */
export function finalAccuracy(b: JudgmentBreakdown, totalNotes: number): number {
  if (totalNotes <= 0) return 0;
  const weighted = b.perfect * 1 + b.good * 0.6 + (b.early + b.late) * 0.3;
  return Math.min(100, (weighted / totalNotes) * 100);
}

/**
 * Running accuracy for the HUD — over notes RESOLVED so far, not the whole song.
 *
 * These are deliberately different. The saved result must use the spec formula
 * (denominator = every note), but showing that live reads as broken: one Perfect
 * into a 316-note song is 0.3%, and the number crawls up all song. A player
 * reading "0.3%" concludes the app is misjudging them. The HUD answers "how am I
 * doing?", the result answers "how did I do?".
 */
export function runningAccuracy(b: JudgmentBreakdown): number {
  const resolved = b.perfect + b.good + b.early + b.late + b.miss;
  return resolved === 0 ? 100 : finalAccuracy(b, resolved);
}

export interface JudgedNote extends PlayNote {
  judgment: Judgment | null;
  /** How far off the hit was. Negative is early. Null for a miss. */
  offMs: number | null;
}

/** One pass through some notes. */
export class Judge {
  readonly notes: JudgedNote[];
  /**
   * Everything before this is resolved and in the past. The notes are sorted, so miss
   * detection and hit matching only ever look at a small live window instead of
   * rescanning thousands of notes each frame.
   */
  cursor = 0;

  constructor(
    notes: PlayNote[],
    private readonly windows: HitWindows,
  ) {
    this.notes = notes.map((n) => ({ ...n, judgment: null, offMs: null }));
  }

  /** The note this hit answers, now judged. Null for a stray: not a judgment, not a miss. */
  hit(drumType: DrumType, atMs: number): JudgedNote | null {
    let best: JudgedNote | null = null;
    let bestDiff = Infinity;
    for (let i = this.cursor; i < this.notes.length; i++) {
      const note = this.notes[i];
      const noteMs = note.audioTime * 1000;
      if (noteMs > atMs + this.windows.edgeMs) break; // sorted: nothing later can match
      if (note.judgment !== null || note.drumType !== drumType) continue;
      const diff = Math.abs(atMs - noteMs);
      if (diff < bestDiff) [bestDiff, best] = [diff, note];
    }
    if (!best) return null;
    const offMs = atMs - best.audioTime * 1000;
    const judgment = judgeTiming(offMs, this.windows);
    if (judgment === null) return null;
    best.judgment = judgment;
    best.offMs = offMs;
    return best;
  }

  /** Move past everything now out of reach. Returns the notes that were just missed. */
  sweep(nowMs: number): JudgedNote[] {
    const missed: JudgedNote[] = [];
    while (this.cursor < this.notes.length) {
      const note = this.notes[this.cursor];
      if (note.audioTime * 1000 >= nowMs - this.windows.edgeMs) break;
      if (note.judgment === null) {
        note.judgment = "miss";
        missed.push(note);
      }
      this.cursor++;
    }
    return missed;
  }

  /** The end: anything never reached is a miss. */
  finish(): JudgedNote[] {
    return this.sweep(Infinity);
  }
}
