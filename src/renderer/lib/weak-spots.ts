/** Which parts of a run to go back to. Pure. */

import type { PieceResult } from "../../shared/types.js";
import type { JudgedNote } from "./judge.js";
import { notesIn, type Piece } from "./song-map.js";

/** How each part of the song went. */
export function byPiece(pieces: Piece[], notes: JudgedNote[]): PieceResult[] {
  return pieces.flatMap(({ name, from, to }) => {
    const inside = notesIn(notes, { from, to });
    const hit = inside.filter((n) => n.offMs !== null).length;
    return inside.length > 0 ? [{ name, from, to, hit, total: inside.length }] : [];
  });
}

/** Good enough that something else needs the time more. */
const FINE = 0.9;

/**
 * The worst first. Ranked by share missed, not by how many: a hard four bars beats a long
 * easy verse. A part with a handful of notes can look terrible by chance, so those wait.
 */
export function weakest(pieces: PieceResult[], count = 3): PieceResult[] {
  return pieces
    .filter((p) => p.total >= 8 && p.hit / p.total < FINE)
    .sort((a, b) => a.hit / a.total - b.hit / b.total)
    .slice(0, count);
}
