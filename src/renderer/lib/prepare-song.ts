/**
 * Everything between "files are imported" and "ready to play", with nobody asked.
 *
 * Main copies files and parses charts, but only the renderer can decode audio, so
 * mixing separate instrument tracks and syncing happen here, straight after an
 * import. If the app is closed halfway, the song is simply still "Not synced" and
 * the Sync screen runs this same function.
 */

import type { SongAlignment, SongMeta } from "../../shared/types.js";
import type { SyncJob } from "./autosync.js";
import { loadMono, mixStems, uploadMix } from "./audio.js";

export async function prepareSong(
  song: SongMeta,
  onStage: (stage: string) => void = () => {},
): Promise<SongMeta> {
  song = await ensureMixed(song, onStage);
  onStage("lining up the chart…");
  const alignment = await findAlignment(song);
  return alignment ? window.drumTrainer.songs.setAlignment(song.id, alignment) : song;
}

/** Turn a song that arrived as separate instruments into one playable file. */
export async function ensureMixed(
  song: SongMeta,
  onStage: (stage: string) => void = () => {},
): Promise<SongMeta> {
  if (!song.pendingStems) return song;
  onStage("mixing instruments…");
  await uploadMix(song, await mixStems(song));
  return window.drumTrainer.songs.adoptMix(song.id);
}

/** Work out where a song's chart belongs. Null when there's too little to go on. */
export async function findAlignment(song: SongMeta): Promise<SongAlignment | null> {
  const { songs } = window.drumTrainer;
  const [{ chart }, hints] = await Promise.all([songs.get(song.id), songs.getSyncHints(song.id)]);
  const mix = await loadMono(song, song.audioFile);
  // Its stem is a help, not a requirement: without it, listen to the mix.
  const drumStem = song.analysisAudioFile
    ? await loadMono(song, song.analysisAudioFile).catch(() => null)
    : null;
  const { bpm, chartSource } = song;
  return runInWorker({ mix, drumStem, chart, hints, bpm, chartSource });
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
