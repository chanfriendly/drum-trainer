/**
 * Types shared across main, preload, and renderer.
 *
 * These describe the IPC payloads and the on-disk storage shapes, so they are
 * the contract between processes. The Glaze sources declared `DrumType` twice
 * (renderer/lib/types.ts and main/services/results-service.ts); they are unified
 * here so the two can never drift.
 */

export type DrumType = "kick" | "snare" | "hihat" | "tom" | "crash" | "ride";

export type Difficulty = "Easy" | "Medium" | "Hard" | "Expert";

/** A judged outcome for a single note. */
export type Judgment = "perfect" | "good" | "early" | "late" | "miss";

// ── MIDI ──────────────────────────────────────────────────────────────

export interface MidiDevice {
  index: number;
  name: string;
}

export interface MidiNoteEvent {
  /** MIDI note number (0-127). */
  note: number;
  /** Velocity (1-127). */
  velocity: number;
  /** Raw MIDI status byte. */
  status: number;
  /**
   * Main-process `performance.now()` at receipt, in ms.
   *
   * Diagnostics only. NEVER compare this to `audioEl.currentTime` — the two
   * clocks share no origin. Judging reads the audio clock in the renderer at
   * the instant the event arrives. See CLAUDE.md → Principles.
   */
  timestamp: number;
}

// ── Chart & library ───────────────────────────────────────────────────

/**
 * One charted note. Stores the RAW General MIDI note number, never a lane —
 * lane assignment happens at judge time through the user-editable mapping, so
 * remapping a drum never requires re-importing a song.
 */
export interface ChartNote {
  /** Seconds from song start. */
  time: number;
  /** Raw General MIDI note number (0-127). */
  midiNote: number;
  /** Velocity 1-127. */
  velocity: number;
}

/**
 * Maps chart time onto audio time: `audioSeconds = chartSeconds * tempoScale +
 * offsetMs/1000`.
 *
 * WHY THIS EXISTS. The spec assumes an audio + MIDI pair is inherently aligned.
 * That is only true when both come from the same master. A MIDI transcription
 * paired with a commercial recording is not: measured on the first real pair
 * (Another One Bites the Dust), the MIDI is a rigid 110.000 bpm grid while the
 * recording sits at ~109.68 bpm and is not perfectly steady. The chart walks
 * ~3ms further out of sync per second — ~600ms by the end of the song.
 *
 * With only the global latency offset (which is for HARDWARE lag, and is a
 * single constant for the whole app), ~64% of that song auto-Misses no matter
 * how well the player drums. Worse, it presents as "the judging is broken",
 * which sends you debugging the wrong code.
 *
 * So alignment is PER SONG and has two terms, not one. `latencyOffsetMs` in
 * settings stays what it always was: hardware/IPC lag, global, from calibration.
 * These two are a property of the file pair. Don't merge them.
 */
/**
 * One point of a piecewise drift correction: at `chartSec`, the chart sits
 * `extraMs` further along the audio than the linear map says. Between anchors
 * the correction is linearly interpolated; outside them it holds flat.
 */
export interface WarpAnchor {
  chartSec: number;
  extraMs: number;
}

export interface SongAlignment {
  /** Constant shift, ms. Positive = the chart happens LATER in the audio. */
  offsetMs: number;
  /** Tempo ratio. 1 = MIDI tempo matches the recording. */
  tempoScale: number;
  /**
   * Optional piecewise drift correction on top of the linear map.
   *
   * WHY. The linear model assumes the recording holds ONE tempo. A recording
   * made without a click track does not — measured on Holiday in Cambodia, the
   * chart wanders ±600ms around the best possible straight line, so no
   * `{offsetMs, tempoScale}` exists that keeps the whole song inside even the
   * Good window. Anchors are fit only where a drum transcription and the onset
   * envelope independently agree on the drift (see estimateDrift), and absent
   * entirely for songs a line does fit — which is most of them.
   */
  warp?: WarpAnchor[];
  /** How this was arrived at — `none` means untried, so gameplay should warn. */
  source: "none" | "auto" | "manual";
  /**
   * Mean onset-envelope score at the chosen alignment, in standard deviations
   * above the envelope mean. Near 0 means the chart landed on random audio (a
   * failed estimate); >1 is a confident lock. Surface this rather than silently
   * trusting a bad auto-estimate.
   */
  confidence: number;
}

export const NO_ALIGNMENT: SongAlignment = {
  offsetMs: 0,
  tempoScale: 1,
  source: "none",
  confidence: 0,
};

export interface SongMeta {
  id: string;
  name: string;
  /** Song duration in seconds (from the MIDI file). */
  duration: number;
  /** Total drum notes in the chart. */
  noteCount: number;
  difficulty: Difficulty;
  /** File name only; the bytes are served over `song-audio://`. */
  audioFile: string;
  createdAt: number;
  /**
   * The MIDI's first declared tempo, or null if it declares none.
   *
   * Used only to size the Sync screen's ±1 bar nudge — auto-alignment is
   * ambiguous by whole bars, so "nudge one bar" needs to know how long a bar is.
   * Not used for judging: chart note times are absolute seconds already.
   */
  bpm: number | null;
  /** How the chart lines up with the audio. See SongAlignment. */
  alignment: SongAlignment;
  /**
   * Optional separate audio used ONLY by Sync's estimator — an isolated drum
   * stem of the same recording. Measured on a real pair: aligning to the stem
   * locked at 3.04 vs 0.65 against the full mix (same tempo recovered), because
   * nothing but drums produces onsets there. Playback and gameplay always use
   * `audioFile`; this file only feeds the onset envelope. File name only,
   * served over `song-audio://` like the main audio. Null = analyse the mix.
   */
  analysisAudioFile: string | null;
  /**
   * Where this song's notes came from.
   *
   * `"midi"` — a MIDI file the player supplied. `"transcribed"` — generated
   * from the audio by the offline model.
   *
   * This exists so the app can never be quiet about it. Charting from audio is
   * forbidden as a silent FALLBACK (CLAUDE.md critical rule 2) because a score
   * against invented notes is meaningless; an explicitly requested
   * transcription is fine, but only while every screen can still say the notes
   * are a guess. Songs written before this field default to `"midi"`, which is
   * true of all of them.
   */
  chartSource: "midi" | "transcribed";
}

export interface SongWithChart extends SongMeta {
  chart: ChartNote[];
}

export interface ImportSongInput {
  audioPath: string;
  midiPath: string;
  name?: string;
  /** Defaults to "midi". Set by the transcription flow. */
  chartSource?: "midi" | "transcribed";
  /** Optional drum stem to attach as Sync's analysis audio at import time. */
  analysisAudioPath?: string;
}

/**
 * One note of a drum transcription, used to corroborate alignment. `midiNote`
 * is the canonical GM number for the transcriber's five classes (35 kick,
 * 38 snare, 42 hihat, 47 tom, 49 crash) — labels matter because matching kick
 * against kick is what breaks eighth-note aliasing in drift estimation.
 */
export interface TranscribedNote {
  /** Seconds, in AUDIO time. */
  time: number;
  midiNote: number;
}

/** What a chart-generation run produced. Crosses IPC, so it lives here. */
export interface TranscriptionResult {
  midiPath: string;
  /** Isolated drum stem, when one was produced — Sync analyses this. */
  stemPath: string | null;
  noteCount: number;
  /** False when no stem was available, so phantom notes were not filtered. */
  gated: boolean;
  /** Human-readable caveats to surface, e.g. an ungated chart. */
  warnings: string[];
}

// ── Results ───────────────────────────────────────────────────────────

export interface JudgmentBreakdown {
  perfect: number;
  good: number;
  early: number;
  late: number;
  miss: number;
}

export interface SongResult {
  id: string;
  songId: string;
  playedAt: number;
  score: number;
  /** 0-100. */
  accuracy: number;
  maxCombo: number;
  totalNotes: number;
  overall: JudgmentBreakdown;
  perDrum: Record<DrumType, JudgmentBreakdown>;
  /**
   * Which tier was played. A run on a thinned chart has fewer notes and an
   * easier combo, so comparing it to a full-density run would flatter it —
   * "best score" is tracked per difficulty, never pooled.
   *
   * Results written before tiers existed have no field; they are read as
   * "Expert", which is true of every one of them (Expert was all there was).
   */
  difficulty: Difficulty;
}

export type ResultInput = Omit<SongResult, "id" | "playedAt">;

// ── Settings (renderer-owned, localStorage) ───────────────────────────

export interface HitWindows {
  perfectMs: number;
  goodMs: number;
  edgeMs: number;
}

export interface AppSettings {
  midiMapping: Record<number, DrumType>;
  hitWindows: HitWindows;
  latencyOffsetMs: number;
  selectedDeviceIndex: number | null;
  /** Last difficulty played, so song select opens on it rather than resetting. */
  preferredDifficulty: Difficulty;
}
