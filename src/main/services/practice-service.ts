/**
 * What the player has learned: the fastest each passage has been played clean.
 *
 * Kept in `<userData>/songs/<id>/practice.json`, apart from results.json on purpose: a
 * loop at 60% is not an attempt at the song, and must never look like one.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { PracticeMark } from "../../shared/types.js";
import { getSongDir } from "./library-service.js";

/** Passages whose ends are this close are the same one, re-synced perhaps. */
const SAME_SEC = 0.3;

const marksPath = (songId: string): string => path.join(getSongDir(songId), "practice.json");

export async function listMarks(songId: string): Promise<PracticeMark[]> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(marksPath(songId), "utf-8"));
    return Array.isArray(parsed) ? (parsed as PracticeMark[]) : [];
  } catch {
    return []; // Never practiced.
  }
}

/** Keeps the best per passage. Returns them all. */
export async function saveMark(songId: string, mark: PracticeMark): Promise<PracticeMark[]> {
  const marks = await listMarks(songId);
  const same = marks.find(
    (m) =>
      m.difficulty === mark.difficulty &&
      Math.abs(m.from - mark.from) < SAME_SEC &&
      Math.abs(m.to - mark.to) < SAME_SEC,
  );
  if (same && same.speed >= mark.speed) return marks;
  const kept = [...marks.filter((m) => m !== same), mark];
  await fs.writeFile(marksPath(songId), JSON.stringify(kept), "utf-8");
  return kept;
}
