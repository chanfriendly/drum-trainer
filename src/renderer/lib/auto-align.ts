/**
 * Transcription-corroborated auto-alignment, the renderer side.
 *
 * Ties three pieces together for one job — "align this song without a human ear,
 * but only if it's safe to":
 *   1. ask the main process for the song's transcribed onset times (it transcribes
 *      once and caches; null when the toolchain isn't installed);
 *   2. decode the MIX to an onset envelope (the transcription is in mix time);
 *   3. run corroborateAlignment — trust it only when audio energy and note
 *      identity independently agree on the bar.
 *
 * This is the shared engine behind both entry points: Sync's Auto-align button
 * and the automatic pass when a song is imported. Neither duplicates the logic.
 *
 * It NEVER produces or imports a chart. It reads the audio only to place the
 * existing human chart, so CLAUDE.md critical rule 2 ("never infer notes from
 * audio implicitly") is untouched — there are no inferred notes here, only an
 * offset.
 */

import type { SongWithChart, WarpAnchor } from "../../shared/types.js";
import { corroborateAlignment, onsetEnvelope, type DriftTrack } from "./alignment.js";
import { loadMixPcm } from "./audio.js";

export interface CorroborationOutcome {
  /** Both methods agreed — safe to apply without the ear. */
  corroborated: boolean;
  offsetMs: number;
  tempoScale: number;
  /** Symbolic match rate at the chosen offset — the headline confidence. */
  matchRate: number;
  onsetOffsetMs: number;
  symbolicOffsetMs: number;
  /** Piecewise drift correction, when the recording breathes. See estimateDrift. */
  warp?: WarpAnchor[];
  /** How much drift the warp corrects, ms. */
  driftSpanMs?: number;
  /**
   * When uncorroborated on a breathing song: drift-corrected placements for
   * the ear to pick between. See estimateDriftTracks.
   */
  tracks?: DriftTrack[];
}

/**
 * Run corroboration for a song. Returns null when the toolchain is absent (so
 * the caller falls back to the onset-only Sync flow) — distinct from a present
 * toolchain that simply couldn't corroborate (`corroborated: false`).
 *
 * The transcription request can take ~1 minute the first time; pass `onProgress`
 * to surface the stage lines the backend emits.
 */
export async function corroborateSong(
  song: SongWithChart,
  onProgress?: (stage: string) => void,
): Promise<CorroborationOutcome | null> {
  const unsubscribe = onProgress
    ? window.drumTrainer.songs.onTranscribeProgress(onProgress)
    : undefined;
  try {
    const notes = await window.drumTrainer.songs.transcriptionNotes(song.id);
    if (notes === null) return null; // toolchain not installed

    const env = onsetEnvelope(await loadMixPcm(song));
    const r = corroborateAlignment(env, song.chart, notes, { bpm: song.bpm });
    return {
      corroborated: r.corroborated,
      offsetMs: r.offsetMs,
      tempoScale: r.tempoScale,
      matchRate: r.matchRate,
      onsetOffsetMs: r.onsetOffsetMs,
      symbolicOffsetMs: r.symbolicOffsetMs,
      warp: r.warp,
      driftSpanMs: r.driftSpanMs,
      tracks: r.tracks,
    };
  } finally {
    unsubscribe?.();
  }
}

/**
 * Corroborate and, when it succeeds, persist the alignment as `auto`.
 *
 * Returns the outcome so a caller can react (Sync switches its UI; the import
 * pass just notes it). Applies NOTHING when not corroborated — the song is left
 * for the human-in-Sync flow exactly as before.
 */
export async function corroborateAndApply(
  song: SongWithChart,
  onProgress?: (stage: string) => void,
): Promise<CorroborationOutcome | null> {
  const outcome = await corroborateSong(song, onProgress);
  if (outcome?.corroborated) {
    await window.drumTrainer.songs.setAlignment(song.id, {
      offsetMs: outcome.offsetMs,
      tempoScale: outcome.tempoScale,
      source: "auto",
      confidence: outcome.matchRate,
      warp: outcome.warp,
    });
  }
  return outcome;
}
