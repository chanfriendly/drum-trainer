/**
 * The whole song as a strip of its parts, and the stretch being practiced.
 *
 * Click a part to practice it. Drag across, or pull either end, for any run of bars.
 */

import { useRef } from "react";

import type { PracticeMark } from "../../shared/types.js";
import type { Piece, SongMap } from "../lib/song-map.js";

export interface Range {
  from: number;
  to: number;
}

/** Which pieces this stretch touches, by more than a sliver. */
function touched(pieces: Piece[], { from, to }: Range): Piece[] {
  return pieces.filter((p) => Math.min(p.to, to) - Math.max(p.from, from) > 0.1);
}

export function rangeName(map: SongMap, range: Range): string {
  const pieces = touched(map.pieces, range);
  const bars = map.bars.filter((b) => {
    const t = map.beats[b];
    return t > range.from - 0.1 && t < range.to - 0.1;
  }).length;
  if (pieces.length === 0) return `${bars} bars`;
  const [first, last] = [pieces[0], pieces[pieces.length - 1]];
  const whole = Math.abs(first.from - range.from) < 0.1 && Math.abs(last.to - range.to) < 0.1;
  if (first !== last) return whole ? `${first.name} to ${last.name}` : `${bars} bars from ${first.name}`;
  return whole ? first.name : `${bars} ${bars === 1 ? "bar" : "bars"} of ${first.name}`;
}

/** Fastest clean speed for exactly this stretch, or null. */
export function bestSpeed(marks: PracticeMark[], { from, to }: Range): number | null {
  const same = marks.filter((m) => Math.abs(m.from - from) < 0.3 && Math.abs(m.to - to) < 0.3);
  return same.length > 0 ? Math.max(...same.map((m) => m.speed)) : null;
}

export function SongStrip({
  map,
  duration,
  range,
  marks,
  onChange,
}: {
  map: SongMap;
  duration: number;
  range: Range;
  marks: PracticeMark[];
  onChange: (range: Range) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  /** The end of the stretch that stays put while the other follows the pointer. */
  const drag = useRef<{ anchor: number; startX: number; moved: boolean } | null>(null);

  const last = map.pieces[map.pieces.length - 1];
  const end = Math.max(duration, last?.to ?? 0);
  const percent = (t: number): string => `${(100 * t) / end}%`;
  const starts = [...map.bars.map((b) => map.beats[b]), last?.to ?? end];

  const timeAt = (clientX: number): number => {
    const box = strip.current?.getBoundingClientRect();
    return box ? (Math.max(0, Math.min(1, (clientX - box.left) / box.width)) * end) : 0;
  };
  const nearestBar = (t: number): number =>
    starts.reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a), starts[0]);

  return (
    <div
      ref={strip}
      className="relative h-14 cursor-pointer touch-none"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const box = e.currentTarget.getBoundingClientRect();
        const near = (t: number): boolean => Math.abs(box.left + (t / end) * box.width - e.clientX) < 9;
        const anchor = near(range.to) ? range.from : near(range.from) ? range.to : nearestBar(timeAt(e.clientX));
        drag.current = { anchor, startX: e.clientX, moved: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || (!d.moved && Math.abs(e.clientX - d.startX) < 4)) return;
        d.moved = true;
        const other = nearestBar(timeAt(e.clientX));
        const [from, to] = [Math.min(d.anchor, other), Math.max(d.anchor, other)];
        if (to > from && (from !== range.from || to !== range.to)) onChange({ from: Math.max(0, from), to });
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        if (!d || d.moved) return;
        const t = timeAt(e.clientX);
        const piece = map.pieces.find((p) => t >= p.from && t < p.to);
        if (piece) onChange({ from: piece.from, to: piece.to });
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
    >
      {map.pieces.map((p) => {
        const best = bestSpeed(marks, p);
        return (
          <div
            key={p.from}
            title={`${p.name}${best ? `: clean at ${Math.round(best * 100)}%` : ""}`}
            className="absolute inset-y-0 overflow-hidden rounded-md border border-surface bg-surface-raised px-1.5 pt-1.5 hover:bg-surface-hover"
            style={{ left: percent(p.from), width: percent(p.to - p.from) }}
          >
            <div className="truncate text-[11px] leading-tight text-text-muted">{p.name}</div>
            {best !== null && (
              <>
                <div className="text-[11px] font-medium tabular-nums text-drum-tom">
                  {Math.round(best * 100)}%
                </div>
                <div
                  className="absolute bottom-0 left-0 h-1 bg-drum-tom"
                  style={{ width: `${best * 100}%` }}
                />
              </>
            )}
          </div>
        );
      })}
      <div
        className="pointer-events-none absolute -inset-y-0.5 rounded-md border-2 border-drum-hihat bg-drum-hihat/10"
        style={{ left: percent(range.from), width: percent(range.to - range.from) }}
      >
        {/* Handles, so it's plain that the ends move. */}
        <div className="pointer-events-auto absolute inset-y-0 -left-1.5 w-2.5 cursor-ew-resize rounded bg-drum-hihat" />
        <div className="pointer-events-auto absolute inset-y-0 -right-1.5 w-2.5 cursor-ew-resize rounded bg-drum-hihat" />
      </div>
    </div>
  );
}
