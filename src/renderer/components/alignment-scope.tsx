/**
 * Visual alignment scope.
 *
 * Draws the recording's onset-strength envelope (its drum transients as a
 * waveform-like profile) with the chart's kick and snare markers laid over it at
 * their current alignment. When a marker sits on top of a tall envelope peak, the
 * chart note lands on a real hit; when it sits beside one, it's off — and you can
 * SEE by how much. Drag left/right to slide the chart onto the beats.
 *
 * This is the answer to the bar-ambiguity problem for the songs no automatic
 * method can settle (CLAUDE.md → Auto-alignment): the ear is the oracle, and this
 * gives the eye to the ear. Nothing here judges timing feel — it's a static
 * picture of where the notes fall — so unlike gameplay it can be trusted from the
 * source, but it's still validated by cold-launching Sync.
 *
 * The envelope comes from the MIX (loadMixPcm), so what you align to is what
 * plays; a demucs stem would be cleaner but sits ~23ms off the mix.
 */

import { useCallback, useEffect, useRef } from "react";

import type { WarpAnchor } from "../../shared/types.js";
import type { OnsetEnvelope } from "../lib/alignment.js";
import { chartTimeToAudioTime, timeOfFrame } from "../lib/alignment.js";
import { DRUM_COLORS } from "../lib/drums.js";

const HEIGHT = 130; // CSS px

export interface AlignmentScopeProps {
  envelope: OnsetEnvelope;
  /** Chart times (seconds) of kick and snare notes — what the clicks land on. */
  kickTimes: number[];
  snareTimes: number[];
  offsetMs: number;
  tempoScale: number;
  /** Drift correction, when the alignment has one — markers draw warped, so
   * what the eye checks is exactly what gameplay will judge. */
  warp?: WarpAnchor[];
  /** Left edge of the visible window, in AUDIO seconds. */
  viewStartSec: number;
  windowSec: number;
  /** Drag handler: called with the incremental offset change in ms. */
  onNudge: (deltaMs: number) => void;
}

export function AlignmentScope({
  envelope,
  kickTimes,
  snareTimes,
  offsetMs,
  tempoScale,
  warp,
  viewStartSec,
  windowSec,
  onNudge,
}: AlignmentScopeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ lastX: number } | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cssWidth = canvas.clientWidth;
    // Size the backing store to device pixels but draw in CSS px — the same DPR
    // fix gameplay needed, or every measurement is half-size on Retina.
    if (canvas.width !== Math.round(cssWidth * dpr) || canvas.height !== Math.round(HEIGHT * dpr)) {
      canvas.width = Math.round(cssWidth * dpr);
      canvas.height = Math.round(HEIGHT * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, HEIGHT);

    const { strength, fps } = envelope;
    const xForTime = (t: number) => ((t - viewStartSec) / windowSec) * cssWidth;
    const baseline = HEIGHT - 14; // leave a lane at the bottom for the time axis

    // ── envelope profile ──────────────────────────────────────────────
    // Standardized to mean 0 / stdev 1; clamp so one loud transient doesn't
    // flatten the rest (~2.5 stdev makes a normal drum hit fill most of the
    // height), and draw only what's on screen. A filled area in a bright cool
    // grey reads as "the audio" behind the coloured markers — it must be legible,
    // since lining the markers up on these peaks is the entire point.
    const firstFrame = Math.max(0, Math.floor(viewStartSec * fps - fps));
    const lastFrame = Math.min(strength.length - 1, Math.ceil((viewStartSec + windowSec) * fps + fps));
    const heightFor = (f: number) => Math.max(0, Math.min(1, strength[f] / 2.5)) * (baseline - 6);
    ctx.fillStyle = "rgba(124, 138, 166, 0.85)";
    ctx.beginPath();
    ctx.moveTo(xForTime(timeOfFrame(firstFrame, fps)), baseline);
    for (let f = firstFrame; f <= lastFrame; f++) {
      ctx.lineTo(xForTime(timeOfFrame(f, fps)), baseline - heightFor(f));
    }
    ctx.lineTo(xForTime(timeOfFrame(lastFrame, fps)), baseline);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "#3a3a48";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baseline);
    ctx.lineTo(cssWidth, baseline);
    ctx.stroke();

    // ── markers ───────────────────────────────────────────────────────
    // Slightly translucent so an envelope peak shows THROUGH an aligned marker —
    // that's how you tell "sitting on a hit" from "sitting on nothing".
    const drawMarks = (times: number[], color: string, top: number) => {
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.8;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (const t of times) {
        const at = chartTimeToAudioTime(t, { offsetMs, tempoScale, warp });
        if (at < viewStartSec - 0.05 || at > viewStartSec + windowSec + 0.05) continue;
        const x = xForTime(at);
        ctx.moveTo(x, top);
        ctx.lineTo(x, baseline);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    // Snare behind, kick in front — kick is the anchor you align to first.
    drawMarks(snareTimes, DRUM_COLORS.snare, 20);
    drawMarks(kickTimes, DRUM_COLORS.kick, 6);

    // ── time axis ─────────────────────────────────────────────────────
    ctx.fillStyle = "#6b6b7a";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textBaseline = "bottom";
    const step = windowSec <= 6 ? 1 : windowSec <= 12 ? 2 : 5;
    const firstTick = Math.ceil(viewStartSec / step) * step;
    for (let t = firstTick; t <= viewStartSec + windowSec; t += step) {
      const x = xForTime(t);
      ctx.fillRect(x, baseline, 1, 4);
      const m = Math.floor(t / 60);
      const s = Math.floor(t % 60);
      ctx.fillText(`${m}:${String(s).padStart(2, "0")}`, x + 3, HEIGHT);
    }
  }, [envelope, kickTimes, snareTimes, offsetMs, tempoScale, warp, viewStartSec, windowSec]);

  useEffect(() => {
    draw();
  }, [draw]);

  // Redraw on container resize so the canvas stays sharp and full-width.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [draw]);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { lastX: e.clientX };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const width = e.currentTarget.clientWidth || 1;
    const dx = e.clientX - drag.lastX;
    drag.lastX = e.clientX;
    // Dragging right slides the markers right — i.e. a larger offset. Convert the
    // pixel delta to ms through the current time-per-pixel.
    onNudge((dx / width) * windowSec * 1000);
  };
  const endDrag = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current) e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current = null;
  };

  return (
    <canvas
      ref={canvasRef}
      className="w-full cursor-ew-resize rounded-lg bg-surface"
      style={{ height: HEIGHT }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    />
  );
}
