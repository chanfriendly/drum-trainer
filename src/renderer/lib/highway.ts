/**
 * The scrolling lanes: a raw canvas, drawn once per frame. Shared by Play and Practice.
 *
 * Per-frame note movement through a React tree is the wrong tool; nothing here
 * uses the component set.
 */

import { useEffect, type RefObject } from "react";

import type { DrumType, Judgment } from "../../shared/types.js";
import { drawDrumIcon } from "./drum-icons.js";
import { DRUM_COLORS, DRUM_COLORS_DIM, DRUM_LABELS, DRUM_TYPES } from "./drums.js";

const JUDGMENT_COLORS: Record<Judgment, string> = {
  perfect: "#facc15",
  good: "#22c55e",
  early: "#60a5fa",
  late: "#a78bfa",
  miss: "#ef4444",
};

/** Seconds of chart visible above the hit line. */
export const LOOKAHEAD_SEC = 2.0;
const HIT_LINE_FRAC = 0.82;

export interface HighwayNote {
  audioTime: number;
  drumType: DrumType;
  /** Notes already answered are not drawn. */
  judgment?: Judgment | null;
  /** Shown but not the player's to hit: the app is playing it. */
  faded?: boolean;
}

/** What lights up when a pad is hit. */
export class HitEffects {
  readonly flash: Partial<Record<DrumType, { expireAt: number }>> = {};
  floats: { drumType: DrumType; judgment: Judgment; born: number }[] = [];

  show(drumType: DrumType, judgment: Judgment): void {
    const now = performance.now();
    this.flash[drumType] = { expireAt: now + 200 };
    this.floats.push({ drumType, judgment, born: now });
  }

  prune(now: number): void {
    this.floats = this.floats.filter((f) => now - f.born < 600);
  }
}

export interface HighwayFrame {
  notes: readonly HighwayNote[];
  /** Notes before this one are over. */
  cursor: number;
  /** On the same clock as the notes. */
  currentTime: number;
  /** `performance.now()`, for the effects. */
  now: number;
  effects: HitEffects;
  /** Bar lines to draw across the lanes, same clock. */
  lines?: readonly number[];
  /** Lanes the player isn't playing. */
  offLanes?: ReadonlySet<DrumType>;
}

export function drawHighway(canvas: HTMLCanvasElement, frame: HighwayFrame): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { notes, cursor, currentTime, now, effects, lines = [], offLanes } = frame;

  /**
   * Draw in CSS pixels, not device pixels.
   *
   * The backing store is sized `clientWidth * dpr` so lanes stay sharp on a
   * Retina display, but without scaling the context every FIXED size below is
   * in device pixels — on a 2x display an "11px" label renders at 5.5 CSS px,
   * notes are 5px tall instead of 10, and the hit line is a hairline. Sizes
   * derived from W/H (lane width, hit-line height) scaled correctly all along,
   * which is why this hid: only the hand-tuned constants were half-size, so it
   * read as "the labels are too small" rather than as a scaling bug.
   */
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const W = canvas.width / dpr;
  const H = canvas.height / dpr;
  const laneW = W / DRUM_TYPES.length;
  const hitY = H * HIT_LINE_FRAC;

  ctx.fillStyle = "#0a0a0f";
  ctx.fillRect(0, 0, W, H);

  DRUM_TYPES.forEach((dt, i) => {
    const x = i * laneW;
    ctx.fillStyle = DRUM_COLORS_DIM[dt];
    ctx.fillRect(x, 0, laneW, H);
    if (i > 0) {
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      ctx.fillRect(x, 0, 1, H);
    }
    const flash = effects.flash[dt];
    if (flash && flash.expireAt > now) {
      const alpha = (flash.expireAt - now) / 200;
      ctx.fillStyle = DRUM_COLORS[dt] + toHexAlpha(alpha * 0.25);
      ctx.fillRect(x, 0, laneW, H);
    }
  });

  /**
   * Kit icons, as lane watermarks.
   *
   * Placed up the lane rather than by the label because that is where the eye
   * already is while tracking falling notes — the point is to learn which
   * lane is which without looking away. Alpha is deliberately low: a note
   * crossing an icon must remain the brightest thing in the lane, so this is
   * a hint, never a graphic.
   */
  const iconSize = Math.min(laneW * 0.52, H * 0.16);
  DRUM_TYPES.forEach((dt, i) => {
    drawDrumIcon(
      ctx,
      dt,
      i * laneW + laneW / 2,
      H * 0.42,
      iconSize,
      DRUM_COLORS[dt],
      0.13,
    );
  });

  for (const line of lines) {
    const dt = line - currentTime;
    if (dt < 0 || dt > LOOKAHEAD_SEC) continue;
    ctx.fillStyle = "rgba(255,255,255,0.10)";
    ctx.fillRect(0, hitY - (dt / LOOKAHEAD_SEC) * hitY, W, 1);
  }

  ctx.fillStyle = "rgba(255,255,255,0.25)";
  ctx.fillRect(0, hitY - 1, W, 2);

  DRUM_TYPES.forEach((dt, i) => {
    const x = i * laneW + laneW * 0.15;
    const flash = effects.flash[dt];
    const alpha = flash && flash.expireAt > now ? (flash.expireAt - now) / 200 : 0.4;
    const grad = ctx.createLinearGradient(x, hitY - 8, x, hitY + 8);
    grad.addColorStop(0, "transparent");
    grad.addColorStop(0.5, DRUM_COLORS[dt] + toHexAlpha(alpha));
    grad.addColorStop(1, "transparent");
    ctx.fillStyle = grad;
    ctx.fillRect(x, hitY - 8, laneW * 0.7, 16);
  });

  // Only the live window is on screen; start from the cursor, stop once past
  // the lookahead. Drawing all 316+ notes every frame would be pure waste.
  for (let i = cursor; i < notes.length; i++) {
    const ns = notes[i];
    const dt = ns.audioTime - currentTime;
    if (dt > LOOKAHEAD_SEC) break;
    if (ns.judgment != null) continue;
    if (dt < (ns.faded ? 0 : -0.1)) continue;

    const laneIdx = DRUM_TYPES.indexOf(ns.drumType);
    const x = laneIdx * laneW + laneW * 0.1;
    const y = hitY - (dt / LOOKAHEAD_SEC) * hitY;
    const color = DRUM_COLORS[ns.drumType];

    if (ns.faded) ctx.globalAlpha = 0.22;
    ctx.shadowColor = color;
    ctx.shadowBlur = ns.faded ? 0 : 8;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y - 5, laneW * 0.8, 10, 4);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }

  /**
   * Lane labels, in the gap below the hit line.
   *
   * They sat at the very bottom edge in 11px, which during play is both too
   * small and in the wrong place: your eyes live at the hit line, not the
   * bottom of the screen, so identifying a lane meant a deliberate glance
   * away from the notes. Sitting them just under the hit line, on a chip in
   * the lane's own colour, means the drum name is beside where you are
   * already looking and the colour reinforces it.
   */
  const labelY = hitY + Math.min(34, (H - hitY) / 2);
  const labelSize = Math.max(12, Math.min(17, laneW / 7));
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  DRUM_TYPES.forEach((dt, i) => {
    const cx = i * laneW + laneW / 2;
    const label = DRUM_LABELS[dt];
    ctx.globalAlpha = offLanes?.has(dt) ? 0.3 : 1;
    ctx.font = `600 ${labelSize}px system-ui`;

    const chipW = Math.min(laneW - 10, ctx.measureText(label).width + 22);
    const chipH = labelSize + 12;
    ctx.fillStyle = DRUM_COLORS[dt] + "22";
    ctx.beginPath();
    ctx.roundRect(cx - chipW / 2, labelY - chipH / 2, chipW, chipH, chipH / 2);
    ctx.fill();

    ctx.fillStyle = DRUM_COLORS[dt];
    ctx.fillText(label, cx, labelY);
  });
  ctx.globalAlpha = 1;
  // Restore the default the judgment floats below are written against.
  ctx.textBaseline = "alphabetic";

  effects.floats.forEach((f) => {
    const elapsed = (now - f.born) / 600;
    const laneIdx = DRUM_TYPES.indexOf(f.drumType);
    ctx.globalAlpha = Math.max(0, 1 - elapsed);
    ctx.fillStyle = JUDGMENT_COLORS[f.judgment];
    ctx.font = "bold 13px system-ui";
    ctx.textAlign = "center";
    ctx.fillText(f.judgment.toUpperCase(), laneIdx * laneW + laneW / 2, hitY - 30 - elapsed * 40);
    ctx.globalAlpha = 1;
  });
}

/** Keep the canvas as big as its container, in device pixels. */
export function useCanvasSize(
  container: RefObject<HTMLElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
): void {
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const resize = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      // Backing store in device pixels; CSS keeps the layout size. Without the
      // DPR scale the lanes are soft on a Retina display.
      const dpr = window.devicePixelRatio || 1;
      canvas.width = el.clientWidth * dpr;
      canvas.height = el.clientHeight * dpr;
      canvas.style.width = `${el.clientWidth}px`;
      canvas.style.height = `${el.clientHeight}px`;
    };
    resize();
    const obs = new ResizeObserver(resize);
    obs.observe(el);
    return () => obs.disconnect();
  }, [container, canvasRef]);
}

/** 0-1 alpha → two-digit hex suffix for a #rrggbb colour. */
function toHexAlpha(alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  return Math.round(clamped * 255)
    .toString(16)
    .padStart(2, "0");
}
