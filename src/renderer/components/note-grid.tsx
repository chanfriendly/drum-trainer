/**
 * The passage laid out flat, one row per drum, for putting wrong notes right.
 *
 * Click a note to remove it, click an empty spot to add one.
 */

import { useEffect, useRef, type RefObject } from "react";

import type { DrumType } from "../../shared/types.js";
import { DRUM_COLORS, DRUM_LABELS, DRUM_TYPES } from "../lib/drums.js";
import type { PlayNote } from "../lib/play-notes.js";
import type { Beats } from "../lib/song-map.js";
import type { Range } from "./song-strip.js";

const LABEL_WIDTH = 72;
/** Narrower and a sixteenth is hard to click. */
const MIN_LINE_PX = 17;

export function NoteGrid({
  notes,
  song,
  range,
  parts,
  playhead,
  onRemove,
  onAdd,
}: {
  notes: PlayNote[];
  song: Beats;
  range: Range;
  /** Grid lines to a beat. */
  parts: number;
  /** Moved by the player's clock, outside React. `data-at` is seconds in the recording. */
  playhead: RefObject<((audioTime: number | null) => void) | null>;
  onRemove: (note: PlayNote) => void;
  onAdd: (drumType: DrumType, audioTime: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const length = range.to - range.from;

  const inside = song.beats.flatMap((t, i) => (t > range.from - 0.05 && t < range.to - 0.05 ? [i] : []));
  const isBar = new Set(song.bars);
  const lines = inside.flatMap((i) => {
    const step = ((song.beats[i + 1] ?? range.to) - song.beats[i]) / parts;
    return Array.from({ length: parts }, (_, k) => ({
      time: song.beats[i] + k * step,
      strength: k > 0 ? 0.05 : isBar.has(i) ? 0.35 : 0.15,
    }));
  });
  const width = Math.max(1, lines.length) * MIN_LINE_PX;
  const at = (t: number): string => `${(100 * (t - range.from)) / length}%`;

  useEffect(() => {
    playhead.current = (audioTime) => {
      if (!head.current || !scroller.current) return;
      head.current.style.display = audioTime === null ? "none" : "block";
      if (audioTime === null) return;
      const lane = head.current.parentElement?.clientWidth ?? 0;
      const x = ((audioTime - range.from) / length) * lane;
      head.current.style.transform = `translateX(${x}px)`;
      // Turn the page when the playhead runs off it.
      const { scrollLeft, clientWidth } = scroller.current;
      const page = clientWidth - LABEL_WIDTH;
      if (x < scrollLeft || x > scrollLeft + page) scroller.current.scrollLeft = Math.max(0, x - 20);
    };
    return () => {
      playhead.current = null;
    };
  }, [playhead, range.from, length]);

  return (
    <div ref={scroller} className="h-full overflow-auto p-4">
      <div className="relative" style={{ minWidth: width + LABEL_WIDTH }}>
        {DRUM_TYPES.map((drum) => (
          <div key={drum} className="flex h-14 border-b border-border-subtle">
            <div
              className="sticky left-0 z-10 flex shrink-0 items-center bg-surface text-sm font-medium"
              style={{ width: LABEL_WIDTH, color: DRUM_COLORS[drum] }}
            >
              {DRUM_LABELS[drum]}
            </div>
            <div
              className="relative flex-1 cursor-copy hover:bg-surface-raised"
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                onAdd(drum, range.from + ((e.clientX - box.left) / box.width) * length);
              }}
            >
              {notes
                .filter((n) => n.drumType === drum)
                .map((n) => (
                  <button
                    key={n.audioTime}
                    aria-label={`Remove ${DRUM_LABELS[drum]} hit`}
                    title="Click to remove"
                    className="absolute inset-y-2 z-[1] w-3 -translate-x-1/2 cursor-pointer rounded hover:brightness-150 hover:ring-2 hover:ring-white/60"
                    style={{ left: at(n.audioTime), backgroundColor: DRUM_COLORS[drum] }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(n);
                    }}
                  />
                ))}
            </div>
          </div>
        ))}
        <div className="pointer-events-none absolute inset-y-0 right-0" style={{ left: LABEL_WIDTH }}>
          {lines.map((l) => (
            <div
              key={l.time}
              className="absolute inset-y-0 w-px"
              style={{ left: at(l.time), backgroundColor: `rgba(255,255,255,${l.strength})` }}
            />
          ))}
          <div ref={head} className="absolute inset-y-0 left-0 hidden w-0.5 bg-drum-hihat" />
        </div>
      </div>
    </div>
  );
}
