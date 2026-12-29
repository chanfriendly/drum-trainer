/**
 * Read alignments saved by the July build.
 *
 * That version stored drift as extra milliseconds on top of the straight line;
 * SyncWarp stores the finished chart → audio map. Same information, different
 * shape, and an old one reaching the mapping code throws. Converted on every
 * read, so nothing on disk changes until the song is next saved.
 */

import type { SongAlignment, SyncWarp } from "./types.js";

/** The July shape: linear between anchors, constant before the first and after the last. */
interface DriftAnchor {
  chartSec: number;
  extraMs: number;
}

export function upgradeAlignment(saved: SongAlignment): SongAlignment {
  const old = saved.warp as SyncWarp | DriftAnchor[] | undefined;
  if (!Array.isArray(old)) return saved;

  const { warp: _warp, ...line } = saved;
  if (old.length === 0) return line;

  const first = old[0];
  const last = old[old.length - 1];
  const anchors = [
    // SyncWarp extrapolates with the slope of its end segments. One extra anchor
    // each side makes that slope the song's tempo, as it was before.
    { chartSec: first.chartSec - 1, extraMs: first.extraMs },
    ...old,
    { chartSec: last.chartSec + 1, extraMs: last.extraMs },
  ].map(({ chartSec, extraMs }): [number, number] => [
    chartSec,
    chartSec * saved.tempoScale + (saved.offsetMs + extraMs) / 1000,
  ]);
  return { ...line, warp: { anchors, skip: [] } };
}
