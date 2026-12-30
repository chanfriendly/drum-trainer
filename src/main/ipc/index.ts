/**
 * IPC handlers — a thin boundary over the services. Validate, delegate, return.
 *
 * Everything crossing this line comes from the renderer, so nothing is trusted:
 * each argument is checked before it reaches a service. `ipcMain.handle` turns a
 * thrown error into a rejected promise in the renderer, which is the intended
 * path for user-facing failures (bad import file, missing song).
 *
 * Live note-ons are pushed the other way, to every window, via
 * `webContents.send("midi:note", …)`.
 */

import { BrowserWindow, ipcMain } from "electron";

import * as midi from "../services/midi-service.js";
import * as library from "../services/library-service.js";
import * as practice from "../services/practice-service.js";
import * as results from "../services/results-service.js";
import * as transcription from "../services/transcription-service.js";
import { inspect } from "../services/intake.js";
import { pickAudioFile, pickSongFiles } from "../dialogs.js";
import { logger } from "../logger.js";
import type {
  ChartNote,
  Difficulty,
  DrumType,
  JudgmentBreakdown,
  SyncCheck,
  SyncWarp,
} from "../../shared/types.js";
import { DIFFICULTY_ORDER } from "../../shared/difficulty.js";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("Expected an object argument.");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string for "${field}".`);
  }
  return value;
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`Expected number for "${field}".`);
  }
  return value;
}

function asStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Expected a list for "${field}".`);
  return value.map((v) => asString(v, field));
}

function asPairs(value: unknown, field: string): [number, number][] {
  if (!Array.isArray(value)) throw new Error(`Expected a list for "${field}".`);
  return value.map((v: unknown) => {
    if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) {
      throw new Error(`Expected pairs of numbers for "${field}".`);
    }
    return [v[0], v[1]] as [number, number];
  });
}

function asNumbers(value: unknown, field: string): number[] {
  if (!Array.isArray(value)) throw new Error(`Expected a list for "${field}".`);
  return value.map((v) => asNumber(v, field));
}

function asWarp(value: unknown): SyncWarp {
  const warp = asRecord(value);
  return { anchors: asPairs(warp.anchors, "anchors"), skip: asPairs(warp.skip, "skip") };
}

function asCheck(value: unknown): SyncCheck {
  const check = asRecord(value);
  return {
    trusted: check.trusted === true,
    hitRate: asNumber(check.hitRate, "hitRate"),
    chanceRate: asNumber(check.chanceRate, "chanceRate"),
    reason: typeof check.reason === "string" ? check.reason : null,
  };
}

/**
 * Validated rather than cast: an unrecognised tier would silently pool a run into the
 * wrong leaderboard, and "Expert" is the safe reading of a caller that didn't say (it is
 * what every pre-tier result was).
 */
function asDifficulty(value: unknown): Difficulty {
  return DIFFICULTY_ORDER.includes(value as Difficulty) ? (value as Difficulty) : "Expert";
}

/** Broadcast to every open window. */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

export function registerHandlers(): void {
  // Forward live MIDI note-ons to renderers.
  midi.setNoteListener((event) => broadcast("midi:note", event));

  // ── MIDI devices ────────────────────────────────────────────────────
  ipcMain.handle("midi:listDevices", () => midi.listDevices());

  ipcMain.handle("midi:openDevice", (_event, arg: unknown) => {
    const index = asNumber(arg, "index");
    midi.openDevice(index);
    return { ok: true as const, index };
  });

  ipcMain.handle("midi:closeDevice", () => {
    midi.closeDevice();
    return { ok: true as const };
  });

  ipcMain.handle("midi:getOpenDevice", () => midi.getOpenPortIndex());

  // ── File pickers ────────────────────────────────────────────────────
  ipcMain.handle("dialog:pickAudio", () => pickAudioFile());
  ipcMain.handle("dialog:pickSong", () => pickSongFiles());

  // ── Song library ────────────────────────────────────────────────────
  ipcMain.handle("songs:inspect", (_event, arg: unknown) => inspect(asStrings(arg, "paths")));

  ipcMain.handle("songs:import", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    const source = obj.chartSource;
    if (source !== "package" && source !== "midi" && source !== "transcribed") {
      throw new Error(`Invalid chart source: ${String(source)}`);
    }
    return library.importSong({
      audioPaths: asStrings(obj.audioPaths, "audioPaths"),
      chartPath: asString(obj.chartPath, "chartPath"),
      name: typeof obj.name === "string" ? obj.name : undefined,
      chartSource: source,
      analysisAudioPath:
        typeof obj.analysisAudioPath === "string" ? obj.analysisAudioPath : undefined,
    });
  });

  ipcMain.handle("songs:getSyncHints", (_event, arg: unknown) =>
    library.getSyncHints(asString(arg, "id")),
  );

  ipcMain.handle("songs:adoptMix", (_event, arg: unknown) => library.adoptMix(asString(arg, "id")));

  // Is the Python toolchain present? The renderer asks before offering the
  // feature, so an unset-up machine gets an explanation instead of a failure.
  ipcMain.handle("songs:canTranscribe", () => transcription.findToolchain() !== null);

  ipcMain.handle("songs:transcribeFromAudio", async (event, arg: unknown) => {
    const obj = asRecord(arg);
    const audioPaths = asStrings(obj.audioPaths, "audioPaths");
    const stemPath = typeof obj.drumStemPath === "string" ? obj.drumStemPath : null;
    return transcription.transcribeFromAudio(audioPaths, stemPath, (stage) => {
      // Progress goes to the requesting window only — this is one user's job,
      // not app-wide state.
      if (!event.sender.isDestroyed()) event.sender.send("songs:transcribeProgress", stage);
    });
  });

  ipcMain.handle("songs:separateDrums", async (event, arg: unknown) => {
    const id = asString(arg, "id");
    return transcription.separateDrums(
      await library.getAudioPath(id),
      (stage) => {
        if (!event.sender.isDestroyed()) event.sender.send("songs:transcribeProgress", stage);
      },
      (stemPath) => library.setAnalysisAudio(id, stemPath),
    );
  });

  ipcMain.handle("songs:list", () => library.listSongs());

  ipcMain.handle("songs:get", (_event, arg: unknown) => library.getSong(asString(arg, "id")));

  ipcMain.handle("songs:delete", async (_event, arg: unknown) => {
    await library.deleteSong(asString(arg, "id"));
    return { ok: true as const };
  });

  ipcMain.handle("songs:setAlignment", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    const alignment = asRecord(obj.alignment);
    const source = alignment.source;
    if (source !== "none" && source !== "auto" && source !== "manual") {
      throw new Error(`Invalid alignment source: ${String(source)}`);
    }
    // Rebuilt field by field, so anything not listed here is silently lost.
    return library.setAlignment(asString(obj.id, "id"), {
      offsetMs: asNumber(alignment.offsetMs, "offsetMs"),
      tempoScale: asNumber(alignment.tempoScale, "tempoScale"),
      source,
      confidence: asNumber(alignment.confidence, "confidence"),
      ...(alignment.warp !== undefined && { warp: asWarp(alignment.warp) }),
      ...(alignment.check !== undefined && { check: asCheck(alignment.check) }),
    });
  });

  ipcMain.handle("songs:setAnalysisAudio", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    // null is meaningful (remove the stem), so it can't go through asString.
    if (obj.path !== null && typeof obj.path !== "string") {
      throw new Error('Expected string or null for "path".');
    }
    return library.setAnalysisAudio(
      asString(obj.id, "id"),
      obj.path === null ? null : asString(obj.path, "path"),
    );
  });

  ipcMain.handle("songs:setChart", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    if (!Array.isArray(obj.chart)) throw new Error('Expected a list for "chart".');
    const chart = obj.chart.map((n: unknown): ChartNote => {
      const note = asRecord(n);
      return {
        time: asNumber(note.time, "time"),
        midiNote: asNumber(note.midiNote, "midiNote"),
        velocity: asNumber(note.velocity, "velocity"),
      };
    });
    return library.setChart(asString(obj.id, "id"), chart);
  });

  ipcMain.handle("songs:setStructure", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    const structure = asRecord(obj.structure);
    return library.setStructure(asString(obj.id, "id"), {
      beats: asNumbers(structure.beats, "beats"),
      bars: asNumbers(structure.bars, "bars"),
      sections: [], // a guess never has names
      guessed: true,
    });
  });

  ipcMain.handle("songs:restoreChart", (_event, arg: unknown) =>
    library.restoreChart(asString(arg, "id")),
  );

  // ── Practice ────────────────────────────────────────────────────────
  ipcMain.handle("practice:list", (_event, arg: unknown) =>
    practice.listMarks(asString(arg, "songId")),
  );

  ipcMain.handle("practice:save", (_event, arg: unknown) => {
    const obj = asRecord(arg);
    const mark = asRecord(obj.mark);
    return practice.saveMark(asString(obj.songId, "songId"), {
      from: asNumber(mark.from, "from"),
      to: asNumber(mark.to, "to"),
      speed: asNumber(mark.speed, "speed"),
      difficulty: asDifficulty(mark.difficulty),
      playedAt: Date.now(),
    });
  });

  // ── Results history ─────────────────────────────────────────────────
  ipcMain.handle("results:list", (_event, arg: unknown) =>
    results.listResults(asString(arg, "songId")),
  );

  ipcMain.handle("results:save", (_event, arg: unknown) => {
    const r = asRecord(arg);
    return results.saveResult({
      songId: asString(r.songId, "songId"),
      score: asNumber(r.score, "score"),
      accuracy: asNumber(r.accuracy, "accuracy"),
      maxCombo: asNumber(r.maxCombo, "maxCombo"),
      totalNotes: asNumber(r.totalNotes, "totalNotes"),
      overall: r.overall as JudgmentBreakdown,
      perDrum: r.perDrum as Record<DrumType, JudgmentBreakdown>,
      difficulty: asDifficulty(r.difficulty),
      ...(Array.isArray(r.pieces) && {
        pieces: r.pieces.map((p: unknown) => {
          const piece = asRecord(p);
          return {
            name: asString(piece.name, "name"),
            from: asNumber(piece.from, "from"),
            to: asNumber(piece.to, "to"),
            hit: asNumber(piece.hit, "hit"),
            total: asNumber(piece.total, "total"),
          };
        }),
      }),
    });
  });

  logger.info("ipc", "Handlers registered");
}

/** Release the MIDI device on quit. */
export function cleanupHandlers(): void {
  midi.setNoteListener(null);
  midi.closeDevice();
}
