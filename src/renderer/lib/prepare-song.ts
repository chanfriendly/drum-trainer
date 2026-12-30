/**
 * Everything between "files are imported" and "ready to play", with nobody asked.
 *
 * Main copies files and parses charts, but only the renderer can decode audio, so
 * mixing separate instrument tracks and syncing happen here, straight after an
 * import. If the app is closed halfway, the song is simply still "Not synced" and
 * the Sync screen picks up from there.
 */

import type { SongAlignment, SongMeta } from "../../shared/types.js";
import { leavesGaps, type SyncJob } from "./autosync.js";
import { ANALYSIS_SAMPLE_RATE } from "./alignment.js";
import { loadMono, mixStems } from "./audio.js";
import { loudness } from "./coverage.js";

type OnStage = (stage: string) => void;

/** Mix, line up and save. What every import runs. */
export async function prepareSong(song: SongMeta, onStage: OnStage): Promise<SongMeta> {
  const { song: ready, alignment } = await alignSong(song, onStage);
  return alignment ? window.drumTrainer.songs.setAlignment(ready.id, alignment) : ready;
}

/** Join separate instrument tracks into one file, for a song still waiting for that. */
export async function mixIfNeeded(song: SongMeta, onStage: OnStage): Promise<SongMeta> {
  if (!song.pendingStems) return song;
  onStage("mixing instruments…");
  await mixStems(song);
  return window.drumTrainer.songs.adoptMix(song.id);
}

/**
 * Work out where a song's chart belongs, without saving it. The alignment is null
 * when there's too little to go on. The song comes back too, because getting here
 * can mix its instruments or attach a drum stem.
 */
export async function alignSong(
  song: SongMeta,
  onStage: OnStage,
): Promise<{ song: SongMeta; alignment: SongAlignment | null }> {
  song = await mixIfNeeded(song, onStage);
  onStage("lining up the chart…");
  const { alignment, gaps } = await findAlignment(song);

  // Not sure, or is there a stretch with nothing to play? Take the band away and listen
  // again: that shows whether the chart is missing drums or there are none. It costs a
  // minute, so only when needed.
  // Generated charts are left out: they come with a stem, or there's no separator.
  const unsure = alignment !== null && (gaps || !alignment.check?.trusted);
  if (unsure && !song.analysisAudioFile && song.chartSource !== "transcribed") {
    const withDrums = await isolateDrums(song, onStage);
    if (withDrums) {
      onStage("lining up the chart again…");
      const again = await findAlignment(withDrums);
      return { song: withDrums, alignment: again.alignment ?? alignment };
    }
  }
  return { song, alignment };
}

/** Null when the separator isn't installed or fails. It is a bonus, never required. */
async function isolateDrums(song: SongMeta, onStage: OnStage): Promise<SongMeta | null> {
  const { songs } = window.drumTrainer;
  if (!(await songs.canTranscribe())) return null;
  const stop = songs.onTranscribeProgress(onStage);
  try {
    return await songs.separateDrums(song.id);
  } catch {
    return null;
  } finally {
    stop();
  }
}

async function findAlignment(
  song: SongMeta,
): Promise<{ alignment: SongAlignment | null; gaps: boolean }> {
  const { songs } = window.drumTrainer;
  const [{ chart }, hints] = await Promise.all([songs.get(song.id), songs.getSyncHints(song.id)]);
  const mix = await loadMono(song, song.audioFile);
  // Its stem is a help, not a requirement: without it, listen to the mix.
  const drumStem = song.analysisAudioFile
    ? await loadMono(song, song.analysisAudioFile).catch(() => null)
    : null;
  const { bpm, chartSource } = song;
  const levels = loudness(drumStem ?? mix, ANALYSIS_SAMPLE_RATE);
  const alignment = await runInWorker({ mix, drumStem, chart, hints, bpm, chartSource });
  return { alignment, gaps: alignment !== null && leavesGaps(chart, alignment, levels) };
}

function runInWorker(job: SyncJob): Promise<SongAlignment | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./sync.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<SongAlignment | null>) => {
      worker.terminate();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(`Lining up the chart failed. (${event.message || "worker did not start"})`));
    };
    worker.postMessage(job);
  });
}
