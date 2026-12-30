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

/** A non-drum note from the same MIDI: [startSec, endSec, pitch]. Sync reads its harmony. */
export type PitchedNote = [start: number, end: number, pitch: number];

/** What the imported files said that helps sync but isn't part of the chart. */
export interface SyncHints {
  pitched: PitchedNote[];
  /** Shifts a game chart declares, both signs — see checkInPlace in autosync.ts. */
  delaysMs: number[];
}

/**
 * A time map that can bend: chart seconds → audio seconds, piecewise linear.
 *
 * `offsetMs`/`tempoScale` describe a straight line, which only fits a recording
 * that holds one tempo from a chart with the same bars. This describes the rest.
 */
export interface SyncWarp {
  /** [chartSec, audioSec], strictly increasing in both. */
  anchors: [number, number][];
  /** Chart ranges [from, to) the recording doesn't contain. Not played, not scored. */
  skip: [number, number][];
}

/** A named part of the song, such as "Chorus 1". */
export interface SongSection {
  /** Where it starts, in chart seconds. It runs until the next one. */
  time: number;
  name: string;
}

/**
 * The song's beats and sections, in CHART seconds like the notes. Practice loops are cut
 * on these. Null for songs whose chart never said: guessed charts, and everything
 * imported before this was kept. Practice then works the beat out from the notes.
 */
export interface SongStructure {
  beats: number[];
  /** Which of `beats` start a bar, as indexes. */
  bars: number[];
  sections: SongSection[];
  /** Worked out by the app and corrected by the player, not read from a chart. */
  guessed?: boolean;
}

/** What an automatic sync found when it checked its own answer. */
export interface SyncCheck {
  /** Good enough to play without anyone listening first. */
  trusted: boolean;
  /** Share of kicks and snares that land on a real hit, 0–1. */
  hitRate: number;
  /** The same share with the chart deliberately misplaced: what luck scores. */
  chanceRate: number;
  /** Plain-language reason when not trusted. */
  reason: string | null;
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
export interface SongAlignment {
  /** Constant shift, ms. Positive = the chart happens LATER in the audio. */
  offsetMs: number;
  /** Tempo ratio. 1 = MIDI tempo matches the recording. */
  tempoScale: number;
  /** How this was arrived at — `none` means untried, so gameplay should warn. */
  source: "none" | "auto" | "manual";
  /**
   * Mean onset-envelope score at the chosen alignment, in standard deviations
   * above the envelope mean. Near 0 means the chart landed on random audio (a
   * failed estimate); >1 is a confident lock. Surface this rather than silently
   * trusting a bad auto-estimate.
   */
  confidence: number;
  /** When present, REPLACES offsetMs/tempoScale for mapping. See SyncWarp. */
  warp?: SyncWarp;
  /** Absent on hand-made alignments: the player's ear outranks the check. */
  check?: SyncCheck;
}

export const NO_ALIGNMENT: SongAlignment = {
  offsetMs: 0,
  tempoScale: 1,
  source: "none",
  confidence: 0,
};

export interface SongMeta {
  id: string;
  /** What the app calls it: "Artist – Title", or just the title. */
  name: string;
  title: string;
  artist: string | null;
  album: string | null;
  /** Small square-ish picture, served over `song-audio://`. Null when it came with none. */
  coverFile: string | null;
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
   * `"package"` — a rhythm-game song folder or `.sng`: a person charted it
   * against this exact audio, so it needs no syncing. `"midi"` — a MIDI file the
   * player supplied. `"transcribed"` — generated from the audio by the offline
   * model.
   *
   * This exists so the app can never be quiet about it. Charting from audio is
   * forbidden as a silent FALLBACK (CLAUDE.md critical rule 2) because a score
   * against invented notes is meaningless; an explicitly requested
   * transcription is fine, but only while every screen can still say the notes
   * are a guess. Songs written before this field default to `"midi"`, which is
   * true of all of them.
   */
  chartSource: ChartSource;
  /**
   * Instrument tracks still waiting to be mixed into one file, or null.
   *
   * Game songs often ship as separate guitar/bass/drums/vocals files. Only the
   * renderer can decode audio, so import copies them and the renderer mixes them
   * straight after. Until then `audioFile` is one of them, so a song whose mix
   * failed still plays something.
   */
  pendingStems: string[] | null;
  /**
   * The recording without its drums, when the song came with them on a separate track.
   * Null otherwise; practice can then subtract `analysisAudioFile` instead.
   */
  backingAudioFile: string | null;
  /** The player has fixed notes. The chart as it arrived is kept beside it. */
  chartEdited: boolean;
}

export type ChartSource = "package" | "midi" | "transcribed";

export interface SongWithChart extends SongMeta {
  chart: ChartNote[];
  structure: SongStructure | null;
}

export interface ImportSongInput {
  /** Playback audio. More than one means instrument stems to be mixed together. */
  audioPaths: string[];
  /** A .mid/.midi/.chart file, or a .sng (which also contains the audio). */
  chartPath: string;
  name?: string;
  chartSource: ChartSource;
  /** Optional drum stem to attach as Sync's analysis audio at import time. */
  analysisAudioPath?: string;
}

/**
 * What a pile of dropped files amounts to. Best kind first — see
 * main/services/intake.ts for how each is recognised.
 */
export interface ImportPlan {
  /** `"audio"` has no chart: it can only be played after generating one. */
  kind: ChartSource | "audio";
  name: string;
  audioPaths: string[];
  chartPath: string | null;
  /** An isolated drum track, if one was among the files. */
  drumStemPath: string | null;
}

export interface IntakeResult {
  plans: ImportPlan[];
  /** Things we were given and couldn't use, phrased for the player. */
  problems: string[];
}

/** A freshly imported song, plus anything the player should know about its chart. */
export interface ImportResult {
  song: SongMeta;
  warnings: string[];
  /** True when these files were imported before: `song` is that one, not a copy. */
  alreadyHere: boolean;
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
  /**
   * How each part of the song went, to say what to practice. Absent from results saved
   * before this was kept.
   */
  pieces?: PieceResult[];
}

export interface PieceResult {
  name: string;
  /** Seconds in the recording. */
  from: number;
  to: number;
  hit: number;
  total: number;
}

export type ResultInput = Omit<SongResult, "id" | "playedAt">;

/** The fastest a passage has been played clean, on every drum in it. */
export interface PracticeMark {
  /** Seconds in the recording. */
  from: number;
  to: number;
  /** 1 is full speed. */
  speed: number;
  difficulty: Difficulty;
  playedAt: number;
}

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
  librarySort: LibrarySort;
}

export interface LibrarySort {
  by: "added" | "title" | "artist" | "album";
  descending: boolean;
}
