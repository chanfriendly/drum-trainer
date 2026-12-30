/**
 * Preload — the ONLY main↔renderer surface.
 *
 * Replaces Glaze's `@glaze/core/preload` + JSON-RPC transport with plain
 * `contextBridge` + `ipcRenderer`. Context isolation is on, so nothing here
 * leaks `ipcRenderer` itself into the page: each channel is exposed as a named
 * function, and the renderer cannot invoke arbitrary channels.
 *
 * Keep this in sync with the IPC table in CLAUDE.md and the handlers in
 * src/main/ipc/. The shape here IS the contract.
 */

import { contextBridge, ipcRenderer, webUtils } from "electron";

import type {
  ChartNote,
  ImportResult,
  ImportSongInput,
  IntakeResult,
  MidiDevice,
  MidiNoteEvent,
  PracticeMark,
  ResultInput,
  SongAlignment,
  SongMeta,
  SongResult,
  SongStructure,
  SongWithChart,
  SyncHints,
  TranscriptionResult,
} from "../shared/types.js";

/** Subscribe helper — returns an unsubscribe fn so React effects can clean up. */
function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = {
  midi: {
    listDevices: (): Promise<MidiDevice[]> => ipcRenderer.invoke("midi:listDevices"),
    openDevice: (index: number): Promise<{ ok: true; index: number }> =>
      ipcRenderer.invoke("midi:openDevice", index),
    closeDevice: (): Promise<{ ok: true }> => ipcRenderer.invoke("midi:closeDevice"),
    getOpenDevice: (): Promise<number | null> => ipcRenderer.invoke("midi:getOpenDevice"),
    /**
     * Live note-on stream. The renderer must read `audioEl.currentTime` inside
     * this callback to judge — see CLAUDE.md → Principles. `event.timestamp` is
     * diagnostics only.
     */
    onNote: (callback: (event: MidiNoteEvent) => void): (() => void) =>
      subscribe<MidiNoteEvent>("midi:note", callback),
  },
  songs: {
    /** Work out what a pile of files and folders amounts to. Imports nothing. */
    inspect: (paths: string[]): Promise<IntakeResult> => ipcRenderer.invoke("songs:inspect", paths),
    import: (input: ImportSongInput): Promise<ImportResult> =>
      ipcRenderer.invoke("songs:import", input),
    /** The MIDI's other instruments and declared delays, for auto-sync. */
    getSyncHints: (id: string): Promise<SyncHints> => ipcRenderer.invoke("songs:getSyncHints", id),
    /** Switch to the mix just uploaded over song-audio://, and drop its stems. */
    adoptMix: (id: string): Promise<SongMeta> => ipcRenderer.invoke("songs:adoptMix", id),
    list: (): Promise<SongMeta[]> => ipcRenderer.invoke("songs:list"),
    get: (id: string): Promise<SongWithChart> => ipcRenderer.invoke("songs:get", id),
    delete: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke("songs:delete", id),
    /** Persist a chart↔audio alignment. See SongAlignment for why this exists. */
    setAlignment: (id: string, alignment: SongAlignment): Promise<SongMeta> =>
      ipcRenderer.invoke("songs:setAlignment", { id, alignment }),
    /** Save notes the player fixed. The original is kept; restoreChart goes back to it. */
    setChart: (id: string, chart: ChartNote[]): Promise<SongMeta> =>
      ipcRenderer.invoke("songs:setChart", { id, chart }),
    /** Save corrected bar lines, for songs whose chart never said. */
    setStructure: (id: string, structure: SongStructure): Promise<void> =>
      ipcRenderer.invoke("songs:setStructure", { id, structure }),
    restoreChart: (id: string): Promise<SongMeta> => ipcRenderer.invoke("songs:restoreChart", id),
    /** Is the offline transcription toolchain installed on this machine? */
    canTranscribe: (): Promise<boolean> => ipcRenderer.invoke("songs:canTranscribe"),
    /**
     * Generate a drum chart from a song's audio. Explicit and user-initiated —
     * never a fallback for a missing MIDI. See transcription-service.ts.
     */
    transcribeFromAudio: (
      audioPaths: string[],
      drumStemPath: string | null,
    ): Promise<TranscriptionResult> =>
      ipcRenderer.invoke("songs:transcribeFromAudio", { audioPaths, drumStemPath }),
    /** Stage messages while a transcription runs ("isolating drums…"). */
    onTranscribeProgress: (callback: (stage: string) => void): (() => void) =>
      subscribe<string>("songs:transcribeProgress", callback),
    /** Isolate the song's drums and attach them for sync to listen to. ~1 minute. */
    separateDrums: (id: string): Promise<SongMeta> =>
      ipcRenderer.invoke("songs:separateDrums", id),
    /** Attach a drum stem for Sync's estimator (path), or remove it (null). */
    setAnalysisAudio: (id: string, path: string | null): Promise<SongMeta> =>
      ipcRenderer.invoke("songs:setAnalysisAudio", { id, path }),
    /** Native open dialogs — the renderer cannot reach the filesystem itself. */
    pickAudio: (): Promise<string | null> => ipcRenderer.invoke("dialog:pickAudio"),
    pickSong: (): Promise<string[]> => ipcRenderer.invoke("dialog:pickSong"),
    /** Where a dropped file lives on disk. Only Electron can answer this. */
    pathForFile: (file: File): string => webUtils.getPathForFile(file),
  },
  results: {
    list: (songId: string): Promise<SongResult[]> => ipcRenderer.invoke("results:list", songId),
    save: (input: ResultInput): Promise<SongResult> => ipcRenderer.invoke("results:save", input),
  },
  practice: {
    list: (songId: string): Promise<PracticeMark[]> => ipcRenderer.invoke("practice:list", songId),
    save: (songId: string, mark: PracticeMark): Promise<PracticeMark[]> =>
      ipcRenderer.invoke("practice:save", { songId, mark }),
  },
  /** Menu → route navigation (the "Settings…" item). */
  onNavigate: (callback: (path: string) => void): (() => void) =>
    subscribe<string>("nav:goto", callback),
};

export type DrumTrainerAPI = typeof api;

contextBridge.exposeInMainWorld("drumTrainer", api);
