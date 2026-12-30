/**
 * What to do after each time through a practice loop: again, harder, or easier.
 *
 * Pure. The numbers here are judgement calls, and every one is marked so.
 */

import type { DrumType } from "../../shared/types.js";
import type { JudgedNote } from "./judge.js";

/** One time through the loop. */
export interface Rep {
  total: number;
  hit: number;
  /** Of those, how many were Perfect or Good. */
  inTime: number;
  /** Middle hit's error in ms. Negative is early. */
  leanMs: number;
  perDrum: { drumType: DrumType; total: number; hit: number; inTime: number; leanMs: number }[];
}

export function summarize(notes: JudgedNote[]): Rep {
  const drums = [...new Set(notes.map((n) => n.drumType))];
  return {
    ...tally(notes),
    perDrum: drums.map((drumType) => ({
      drumType,
      ...tally(notes.filter((n) => n.drumType === drumType)),
    })),
  };
}

function tally(notes: JudgedNote[]): Omit<Rep, "perDrum"> {
  const offs = notes.flatMap((n) => (n.offMs === null ? [] : [n.offMs])).sort((a, b) => a - b);
  return {
    total: notes.length,
    hit: offs.length,
    inTime: notes.filter((n) => n.judgment === "perfect" || n.judgment === "good").length,
    leanMs: offs.length > 0 ? offs[offs.length >> 1] : 0,
  };
}

/**
 * Got it: nine notes in ten, two thirds of those in time.
 *
 * Set from a real player's record, not from a book: whole songs at full speed ran 60-84%
 * hit with 63-75% of hits in time. So this asks for clearly better than that on the notes
 * and as good on the timing, which a short slow loop makes reachable.
 */
export const isClean = (rep: Rep): boolean =>
  rep.total > 0 && rep.hit / rep.total >= 0.9 && rep.inTime / rep.hit >= 0.65;

/** Falling apart rather than nearly there. */
const isPoor = (rep: Rep): boolean => rep.hit / rep.total < 0.6;

/** Once can be luck. */
export const CLEAN_IN_A_ROW = 2;

/** @param reps Since the last change, oldest first. Ones with no hits at all don't count. */
export function nextMove(reps: Rep[]): "up" | "down" | "again" {
  const last = reps.filter((r) => r.hit > 0).slice(-CLEAN_IN_A_ROW);
  if (last.length < CLEAN_IN_A_ROW) return "again";
  if (last.every(isClean)) return "up";
  if (last.every(isPoor)) return "down";
  return "again";
}

// ── Build it up ───────────────────────────────────────────────────────

export interface Step {
  label: string;
  /** What the player plays. None: just listen. */
  pads: DrumType[];
  /** 1 is full speed. */
  speed: number;
}

/**
 * The way into a passage you can't play yet: hear it, each limb alone and slow, then
 * together, then faster, adding one drum at a time.
 *
 * @param counts How many notes each drum has in the passage.
 */
export function buildSteps(counts: Partial<Record<DrumType, number>>): Step[] {
  const has = (d: DrumType): number => counts[d] ?? 0;
  // Whichever hand keeps time leads; the kick is what fights it.
  const timekeeper = (["hihat", "ride", "tom", "crash"] as const).reduce((a, b) =>
    has(b) > has(a) ? b : a,
  );
  const order = [timekeeper, "kick", "snare", "hihat", "ride", "tom", "crash"] as DrumType[];
  const drums = [...new Set(order)].filter((d) => has(d) > 0);

  const steps: Step[] = [{ label: "Listen", pads: [], speed: 1 }];
  const add = (label: string, pads: DrumType[], ...speeds: number[]): void => {
    for (const speed of speeds) steps.push({ label, pads, speed });
  };
  if (drums.length === 1) {
    add("Everything", drums, 0.5, 0.6, 0.7, 0.8, 0.9, 1);
    return steps;
  }
  for (const d of drums.slice(0, 2)) add("", [d], 0.5);
  add(drums.length === 2 ? "Everything" : "", drums.slice(0, 2), 0.5, 0.6, 0.7);
  if (drums.length > 3) add("", drums.slice(0, 3), 0.7, 0.8);
  if (drums.length === 3) add("Everything", drums, 0.7);
  add("Everything", drums, 0.8, 0.9, 1);
  return steps;
}

// ── Wait for me ───────────────────────────────────────────────────────

/** Notes this close are one stroke of several limbs. */
const TOGETHER_SEC = 0.03;
/** A pad can ring twice from one stroke. */
const BOUNCE_MS = 60;

/** Steps through the notes at the player's pace: nothing moves on until the right pads are hit. */
export class Waiter {
  /** Each moment something is played, and what. */
  readonly moments: { audioTime: number; drums: DrumType[] }[] = [];
  index = 0;
  wrong = 0;
  private pending = new Set<DrumType>();
  private readonly lastHit: Partial<Record<DrumType, number>> = {};

  constructor(notes: { audioTime: number; drumType: DrumType }[]) {
    for (const { audioTime, drumType } of notes) {
      const last = this.moments.at(-1);
      if (last && audioTime - last.audioTime < TOGETHER_SEC) {
        if (!last.drums.includes(drumType)) last.drums.push(drumType);
      } else this.moments.push({ audioTime, drums: [drumType] });
    }
    this.pending = new Set(this.moments[0]?.drums);
  }

  get done(): boolean {
    return this.index >= this.moments.length;
  }

  /** @param nowMs Any steady clock; only used to ignore a pad's own bounce. */
  hit(drumType: DrumType, nowMs: number): "right" | "wrong" | "ignored" {
    const last = this.lastHit[drumType];
    this.lastHit[drumType] = nowMs;
    if (this.done || (last !== undefined && nowMs - last < BOUNCE_MS)) return "ignored";
    if (!this.pending.delete(drumType)) {
      this.wrong++;
      return "wrong";
    }
    if (this.pending.size === 0) {
      this.index++;
      this.pending = new Set(this.moments[this.index]?.drums);
    }
    return "right";
  }

  /** Is this note still to be played? */
  isPending(audioTime: number, drumType: DrumType): boolean {
    const now = this.moments[this.index];
    if (!now) return false;
    if (audioTime >= now.audioTime + TOGETHER_SEC) return true;
    return audioTime >= now.audioTime - 0.001 && this.pending.has(drumType);
  }
}
