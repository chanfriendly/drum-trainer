/**
 * Library Service — song import, storage, and retrieval.
 *
 * Songs live under `<userData>/songs/<id>/`:
 *   - the imported audio file (original extension preserved)
 *   - `song.json`       — metadata + parsed chart (source of truth for notes)
 *   - `sync-hints.json` — the MIDI's other instruments, read only by auto-sync
 *   - `cover.jpg`       — the album art, shrunk, if the files came with any
 *   - `results.json`    — performance history (owned by results-service)
 *
 * A chart FILE is the only source of notes; nothing is ever inferred from audio
 * here. See CLAUDE.md → Critical rules.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app, nativeImage } from "electron";

import type {
  ChartNote,
  ImportResult,
  ImportSongInput,
  SongAlignment,
  SongMeta,
  SongStructure,
  SongWithChart,
  SyncHints,
} from "../../shared/types.js";
import { NO_ALIGNMENT } from "../../shared/types.js";
import { upgradeAlignment } from "../../shared/upgrade-alignment.js";
import { logger } from "../logger.js";
import {
  chartShape,
  difficultyFor,
  looksCollapsed,
  looksHarmonic,
  notesPerSecond,
  parseChart,
} from "./chart.js";
import { detailsFor, readTags, songLabel, TAG_BYTES, type SongDetails, type Tags } from "./details.js";
import { hasGameDrums, parseGameChart, parseIni } from "./game-chart.js";
import { isGameAudio } from "./intake.js";
import { parseSng } from "./sng.js";

/**
 * `app.getPath` is SYNCHRONOUS in Electron — the Glaze sources awaited it, and
 * awaiting a non-promise happens to work, which is exactly why the mistake
 * survives review. Kept sync here so the whole cached-promise dance the Glaze
 * version needed just disappears.
 */
function songsRoot(): string {
  return path.join(app.getPath("userData"), "songs");
}

export function getSongDir(id: string): string {
  return path.join(songsRoot(), id);
}

function generateId(): string {
  return `song_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Part of a drum track's file name while it waits to be mixed. The renderer looks for it. */
const DRUM_STEM = "-drums";

interface ParsedSource {
  chart: ChartNote[];
  duration: number;
  bpm: number | null;
  /** What the chart says about the song. MIDIs say nothing. */
  details: SongDetails | null;
  cover: Uint8Array | null;
  hints: SyncHints;
  structure: SongStructure;
  warnings: string[];
  /** Audio that came INSIDE the chart file (a .sng). */
  audio: { name: string; data: Uint8Array }[];
}

/** What rhythm games call the album cover. */
const GAME_COVER = /^album\.(png|jpe?g)$/i;

/** Read any chart file we accept. Throws messages written for the player. */
async function parseSource(chartPath: string): Promise<ParsedSource> {
  const file = path.basename(chartPath);
  const data = new Uint8Array(await fs.readFile(chartPath));
  const kind = path.extname(chartPath).toLowerCase();

  const fromGame = (
    bytes: Uint8Array,
    format: "chart" | "mid",
    ini: Record<string, string>,
    cover: Uint8Array | null,
    audio: ParsedSource["audio"] = [],
  ): ParsedSource => {
    const { delaysMs, title, artist, album, ...game } = parseGameChart(bytes, format, ini);
    const details = title ? { title, artist, album } : null;
    return { ...game, details, cover, hints: { pitched: [], delaysMs }, audio };
  };

  if (kind === ".sng") {
    const { metadata, files } = parseSng(data);
    const chart = files.find((f) => /^notes\.(chart|mid)$/i.test(f.name));
    if (!chart) throw new Error(`"${file}" has no chart inside it.`);
    const named = files.filter((f) => isGameAudio(f.name));
    const audio = named.length > 0 ? named : files.filter((f) => /\.(ogg|opus|mp3|wav)$/i.test(f.name));
    if (audio.length === 0) throw new Error(`"${file}" has no audio inside it.`);
    const cover = files.find((f) => GAME_COVER.test(f.name))?.data ?? null;
    return fromGame(chart.data, /chart$/i.test(chart.name) ? "chart" : "mid", metadata, cover, audio);
  }

  // A game chart is recognised by its contents: Rock Band-style .mid files use
  // note numbers that mean something else entirely to a normal MIDI reader.
  const format = kind === ".chart" ? "chart" : "mid";
  if (format === "chart" || hasGameDrums(data, "mid")) {
    const dir = path.dirname(chartPath);
    const iniText = await fs.readFile(path.join(dir, "song.ini"), "utf-8").catch(() => "");
    const picture = (await fs.readdir(dir)).find((n) => GAME_COVER.test(n));
    const cover = picture ? await fs.readFile(path.join(dir, picture)).catch(() => null) : null;
    return fromGame(data, format, parseIni(iniText), cover);
  }

  let parsed: ReturnType<typeof parseChart>;
  try {
    parsed = parseChart(data);
  } catch (error) {
    logger.warn("library", "MIDI parse failed", error);
    throw new Error(`Could not read "${file}" as a MIDI file. Pick a valid .mid or .midi file.`);
  }
  const { chart, duration, bpm, usedPercussionTracks, pitched, structure } = parsed;
  if (chart.length === 0) {
    throw new Error("No drum notes found in that MIDI file. Pick one that contains a drum track.");
  }

  // Refuse chord/melody exports before they become a "song" that plays as
  // nonsense. See looksHarmonic() for why this is worth a hard stop: the
  // failure mode presents as broken judging, not as a bad file.
  const shape = chartShape(chart);
  if (looksHarmonic(shape, usedPercussionTracks)) {
    logger.warn("library", "Rejected harmonic MIDI as a drum chart", {
      midiPath: file,
      chordRatio: shape.chordRatio,
      medianGapSec: shape.medianGapSec,
    });
    throw new Error(
      `"${file}" looks like a chord or melody track, not a drum chart. ` +
        `${Math.round(shape.chordRatio * 100)}% of its notes are struck in chords, ` +
        `about ${shape.medianGapSec.toFixed(1)}s apart, and it has no drum (percussion) track.\n\n` +
        `Audio-to-MIDI services export chords, bass and vocals — not drums. ` +
        `Look for a MIDI with a real drum track, or export one from a drum score.`,
    );
  }
  const hints = { pitched, delaysMs: [] };
  return {
    chart,
    duration,
    bpm,
    structure,
    details: null,
    cover: null,
    hints,
    warnings: [],
    audio: [],
  };
}

/** Import a song from files already on disk (or, for a .sng, inside one). */
export async function importSong(input: ImportSongInput): Promise<ImportResult> {
  // Parse BEFORE copying anything: a bad chart should fail the import without
  // leaving a half-written song directory behind.
  const source = await parseSource(input.chartPath);
  const { chart, duration, bpm, hints, warnings } = source;
  if (chart.length === 0) throw new Error("That chart has no drum notes in it.");
  if (input.chartSource === "transcribed" && looksCollapsed(chart)) {
    warnings.push(
      "The app couldn't make out this song's drums: it heard nearly everything as toms. " +
        "Don't practise this chart. Look for a MIDI of the song instead.",
    );
  }

  const sources: ((dest: string) => Promise<void>)[] = [];
  const names: string[] = [];
  for (const { name, data } of source.audio) {
    sources.push((dest) => fs.writeFile(dest, data));
    names.push(name);
  }
  if (sources.length === 0) {
    for (const p of input.audioPaths) {
      // Fail before writing if the audio is unreadable.
      await fs.access(p).catch(() => {
        throw new Error(`Could not read the audio file "${path.basename(p)}".`);
      });
      sources.push((dest) => fs.copyFile(p, dest));
      names.push(path.extname(p) ? path.basename(p) : `${path.basename(p)}.mp3`);
    }
  }
  if (sources.length === 0) throw new Error("Import needs the song's audio as well as a chart.");

  // A drum track is marked as one, so that mixing can also make a version without it.
  const isDrums = names.map((n) => /^drums(_\d+)?\./i.test(n));
  const files = names.map((n, i) => {
    const what = names.length === 1 ? "audio" : `stem-${i + 1}${isDrums[i] ? DRUM_STEM : ""}`;
    return what + path.extname(n).toLowerCase();
  });
  const writeAudio = (dir: string): Promise<void[]> =>
    Promise.all(sources.map((write, i) => write(path.join(dir, files[i]))));
  // A guessed chart is written at a made-up tempo, so its beats mean nothing.
  const structure = input.chartSource === "transcribed" ? null : source.structure;

  const twin = await findTwin(input, chart);
  if (twin) {
    // Nothing to add but what the first import may not have known.
    const { id, chart: twinChart, structure: twinStructure, ...rest } = twin;
    if (isDrums.includes(true) && isDrums.includes(false) && !rest.backingAudioFile) {
      await writeAudio(getSongDir(id));
      rest.pendingStems = files;
    }
    const coverFile = (source.cover && (await saveCover(getSongDir(id), source.cover))) ?? twin.coverFile;
    const details = source.details ? { ...source.details, name: songLabel(source.details) } : {};
    const song = { ...rest, id, ...details, coverFile };
    await writeSong({ ...song, chart: twinChart, structure: structure ?? twinStructure });
    logger.info("library", "Already imported", { id, name: song.name });
    return { song, warnings: [], alreadyHere: true };
  }

  const fileName =
    input.name?.trim() || path.basename(input.chartPath, path.extname(input.chartPath));
  // A game chart names its own song. Anything else goes by the recording.
  const tags = source.details || !input.audioPaths[0] ? null : await tagsOf(input.audioPaths[0]);
  const details = source.details ?? detailsFor(fileName, tags ?? NO_TAGS);
  const picture = source.cover ?? tags?.cover ?? null;

  const id = generateId();
  const dir = getSongDir(id);
  await fs.mkdir(dir, { recursive: true });

  try {
    const stems = files.length > 1;
    await writeAudio(dir);

    // Until the renderer mixes them, stand in with the biggest: silence is small.
    let audioFile = files[0];
    if (stems) {
      const sizes = await Promise.all(files.map(async (f) => (await fs.stat(path.join(dir, f))).size));
      audioFile = files[sizes.indexOf(Math.max(...sizes))];
    }

    const name = songLabel(details);
    const meta: SongMeta = {
      id,
      name,
      ...details,
      coverFile: picture && (await saveCover(dir, picture)),
      duration,
      noteCount: chart.length,
      difficulty: difficultyFor(notesPerSecond(chart.length, duration)),
      audioFile,
      createdAt: Date.now(),
      bpm,
      // Import cannot estimate alignment: the audio decoder lives in the
      // renderer (Web Audio). The renderer syncs straight after import and calls
      // songs:setAlignment. Until then `source: "none"` marks it unaligned, and
      // gameplay should say so rather than silently judging a drifting chart.
      alignment: NO_ALIGNMENT,
      analysisAudioFile: null,
      chartSource: input.chartSource,
      pendingStems: stems ? files : null,
      backingAudioFile: null,
      chartEdited: false,
    };

    // Copy the analysis stem in the same breath as the audio, so a transcribed
    // song arrives already able to Sync well instead of needing a second step.
    if (input.analysisAudioPath) {
      try {
        const ext = path.extname(input.analysisAudioPath) || ".wav";
        meta.analysisAudioFile = `analysis${ext}`;
        await fs.copyFile(input.analysisAudioPath, path.join(dir, meta.analysisAudioFile));
      } catch (error) {
        // A missing stem must not fail the import — it is an optimisation for
        // Sync, not part of the song.
        meta.analysisAudioFile = null;
        logger.warn("library", "Could not copy analysis audio", error);
      }
    }

    const full: SongWithChart = { ...meta, chart, structure };
    await fs.writeFile(path.join(dir, "song.json"), JSON.stringify(full), "utf-8");
    await fs.writeFile(path.join(dir, HINTS_FILE), JSON.stringify(hints), "utf-8");

    logger.info("library", "Imported song", {
      id,
      name,
      chartSource: meta.chartSource,
      noteCount: chart.length,
      difficulty: meta.difficulty,
      stems: files.length,
    });
    return { song: meta, warnings, alreadyHere: false };
  } catch (error) {
    // Never leave a partial song directory — it would show up in the library as
    // an entry that cannot be played or deleted cleanly.
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    logger.error("library", "Import failed, rolled back", error);
    throw error;
  }
}

const NO_TAGS: Tags = { title: null, artist: null, album: null, cover: null };

async function tagsOf(audioPath: string): Promise<Tags> {
  const file = await fs.open(audioPath).catch(() => null);
  if (!file) return NO_TAGS;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(TAG_BYTES), 0, TAG_BYTES, 0);
    return readTags(buffer.subarray(0, bytesRead));
  } catch (error) {
    logger.warn("library", "Could not read tags", error);
    return NO_TAGS;
  } finally {
    await file.close();
  }
}

/** Twice the size it's shown at. The originals run to 3 MB each. */
const COVER_PX = 160;

/** Null if it isn't a picture we can open. A song is fine without one. */
async function saveCover(dir: string, picture: Uint8Array): Promise<string | null> {
  const image = nativeImage.createFromBuffer(Buffer.from(picture));
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const small =
    Math.min(width, height) <= COVER_PX
      ? image
      : image.resize(width < height ? { width: COVER_PX } : { height: COVER_PX });
  await fs.writeFile(path.join(dir, "cover.jpg"), small.toJPEG(85));
  return "cover.jpg";
}

/**
 * The song these files already made, if they were imported before.
 *
 * Same notes is enough for a game song, which brings its own audio. A MIDI can be
 * paired with another recording, so there the audio has to be the same too.
 */
async function findTwin(input: ImportSongInput, chart: ChartNote[]): Promise<SongWithChart | null> {
  const notes = JSON.stringify(chart);
  for (const entry of await fs.readdir(songsRoot()).catch(() => [])) {
    const song = await readSong(entry);
    if (!song || song.chartSource !== input.chartSource) continue;
    // By the notes it arrived with, whatever the player has fixed since.
    if (JSON.stringify((await readOriginalChart(song)) ?? song.chart) !== notes) continue;
    if (input.chartSource === "package") return song;
    const sizes = await Promise.all(
      [path.join(getSongDir(entry), song.audioFile), ...input.audioPaths].map(
        async (f) => (await fs.stat(f).catch(() => null))?.size,
      ),
    );
    if (sizes.length === 2 && sizes[0] === sizes[1]) return song;
  }
  return null;
}

/** Whole or not at all: a half-written song.json is a lost song. */
async function writeSong(song: SongWithChart): Promise<void> {
  const file = path.join(getSongDir(song.id), "song.json");
  await fs.writeFile(`${file}.part`, JSON.stringify(song), "utf-8");
  await fs.rename(`${file}.part`, file);
}

/** Kept out of song.json: a full band is thousands of notes the list never needs. */
const HINTS_FILE = "sync-hints.json";

/** Songs imported before hints were kept simply have none. */
export async function getSyncHints(id: string): Promise<SyncHints> {
  try {
    const raw = await fs.readFile(path.join(getSongDir(id), HINTS_FILE), "utf-8");
    return JSON.parse(raw) as SyncHints;
  } catch {
    return { pitched: [], delaysMs: [] };
  }
}

/** The files the renderer uploads finished mixes to, over song-audio://. */
export const MIX_FILE = "audio.wav";
export const BACKING_FILE = "backing.wav";

/** The renderer has mixed the stems: play that from now on, and drop the pieces. */
export async function adoptMix(id: string): Promise<SongMeta> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  const dir = getSongDir(id);
  const mix = await fs.stat(path.join(dir, MIX_FILE)).catch(() => null);
  if (!mix || mix.size < 1000) throw new Error("The mixed audio didn't arrive.");

  const backing = await fs.stat(path.join(dir, BACKING_FILE)).catch(() => null);
  const updated: SongWithChart = {
    ...song,
    audioFile: MIX_FILE,
    pendingStems: null,
    backingAudioFile: backing && backing.size >= 1000 ? BACKING_FILE : null,
  };
  await fs.writeFile(path.join(dir, "song.json"), JSON.stringify(updated), "utf-8");
  for (const stem of song.pendingStems ?? []) await fs.rm(path.join(dir, stem), { force: true });

  return toMeta(updated);
}

/** Lists and replies leave out the bulky parts. */
function toMeta({ chart: _chart, structure: _structure, ...meta }: SongWithChart): SongMeta {
  return meta;
}

/** The chart as it arrived, once the player has fixed notes in it. */
const ORIGINAL_CHART_FILE = "chart-original.json";

async function readOriginalChart(song: SongWithChart): Promise<ChartNote[] | null> {
  if (!song.chartEdited) return null;
  try {
    const raw = await fs.readFile(path.join(getSongDir(song.id), ORIGINAL_CHART_FILE), "utf-8");
    return JSON.parse(raw) as ChartNote[];
  } catch {
    return null;
  }
}

/** Save where the bars start, once the player has corrected the app's guess. */
export async function setStructure(id: string, structure: SongStructure): Promise<void> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  await writeSong({ ...song, structure });
}

/** Save the player's fixes. The first one sets the original aside, so all can be undone. */
export async function setChart(id: string, notes: ChartNote[]): Promise<SongMeta> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  if (notes.length === 0) throw new Error("A chart needs at least one note.");
  const chart = [...notes].sort((a, b) => a.time - b.time);
  if (!song.chartEdited) {
    const file = path.join(getSongDir(id), ORIGINAL_CHART_FILE);
    await fs.writeFile(file, JSON.stringify(song.chart), "utf-8");
  }
  return saveChart(song, chart, true);
}

/** Drop every fix and go back to the chart as it arrived. */
export async function restoreChart(id: string): Promise<SongMeta> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  const original = await readOriginalChart(song);
  if (!original) throw new Error("There is no original chart to go back to.");
  return saveChart(song, original, false);
}

async function saveChart(
  song: SongWithChart,
  chart: ChartNote[],
  chartEdited: boolean,
): Promise<SongMeta> {
  const updated = { ...song, chart, noteCount: chart.length, chartEdited };
  await writeSong(updated);
  logger.info("library", "Changed chart", { id: song.id, noteCount: chart.length, chartEdited });
  return toMeta(updated);
}

async function readSong(id: string): Promise<SongWithChart | null> {
  try {
    const raw = await fs.readFile(path.join(getSongDir(id), "song.json"), "utf-8");
    const song = JSON.parse(raw) as SongWithChart;
    // Songs written before these fields existed lack them. Default rather than
    // letting `undefined` reach the renderer's judging math or the Sync screen.
    return {
      ...song,
      title: song.title ?? song.name,
      artist: song.artist ?? null,
      album: song.album ?? null,
      coverFile: song.coverFile ?? null,
      alignment: upgradeAlignment(song.alignment ?? NO_ALIGNMENT),
      bpm: song.bpm ?? null,
      analysisAudioFile: song.analysisAudioFile ?? null,
      // Everything imported before this field existed came from a real MIDI.
      chartSource: song.chartSource ?? "midi",
      pendingStems: song.pendingStems ?? null,
      backingAudioFile: song.backingAudioFile ?? null,
      chartEdited: song.chartEdited ?? false,
      structure: song.structure ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Persist an alignment. Separate from import because only the renderer can
 * decode audio, so the estimate necessarily arrives later.
 */
export async function setAlignment(id: string, alignment: SongAlignment): Promise<SongMeta> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);

  if (!Number.isFinite(alignment.offsetMs) || !Number.isFinite(alignment.tempoScale)) {
    throw new Error("Alignment offsetMs and tempoScale must be finite numbers.");
  }
  // A tempoScale far from 1 means the estimate is nonsense, not that the song is
  // exotic; applying it would scatter the chart across the song.
  if (alignment.tempoScale < 0.5 || alignment.tempoScale > 2) {
    throw new Error(`Implausible tempoScale: ${alignment.tempoScale}`);
  }
  // Time running backwards would put notes on screen in the wrong order.
  const anchors = alignment.warp?.anchors ?? [];
  if (anchors.some(([c, a], i) => i > 0 && (c <= anchors[i - 1][0] || a <= anchors[i - 1][1]))) {
    throw new Error("Alignment anchors must move forward in time.");
  }

  const updated: SongWithChart = { ...song, alignment };
  await fs.writeFile(path.join(getSongDir(id), "song.json"), JSON.stringify(updated), "utf-8");

  logger.info("library", "Saved alignment", {
    id,
    offsetMs: Math.round(alignment.offsetMs),
    tempoScale: alignment.tempoScale,
    source: alignment.source,
    confidence: alignment.confidence,
    anchors: anchors.length,
    skipped: alignment.warp?.skip.length ?? 0,
    trusted: alignment.check?.trusted,
  });
  return toMeta(updated);
}

/** Where the audio the player hears lives on disk. */
export async function getAudioPath(id: string): Promise<string> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  return path.join(getSongDir(id), song.audioFile);
}

/**
 * Attach (path) or remove (null) a separate analysis stem for Sync.
 *
 * The file is COPIED into the song directory, like import does for the main
 * audio: a song must stay playable if the original download is deleted.
 */
export async function setAnalysisAudio(id: string, sourcePath: string | null): Promise<SongMeta> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  const dir = getSongDir(id);

  // Remove the old file in both paths: replacing an .mp3 stem with a .flac one
  // must not leave a stale analysis.mp3 behind.
  if (song.analysisAudioFile) {
    await fs.rm(path.join(dir, song.analysisAudioFile), { force: true }).catch(() => {});
  }

  let analysisAudioFile: string | null = null;
  if (sourcePath !== null) {
    const src = sourcePath.trim();
    try {
      await fs.access(src);
    } catch {
      throw new Error(`Could not read the audio file "${path.basename(src)}".`);
    }
    // "analysis" never collides with the main audio, which is always "audio.<ext>".
    analysisAudioFile = `analysis${path.extname(src) || ".mp3"}`;
    await fs.copyFile(src, path.join(dir, analysisAudioFile));
  }

  const updated: SongWithChart = { ...song, analysisAudioFile };
  await fs.writeFile(path.join(dir, "song.json"), JSON.stringify(updated), "utf-8");
  logger.info("library", "Set analysis audio", { id, analysisAudioFile });
  return toMeta(updated);
}

/**
 * Songs imported before artist, album and cover were kept get them now, from the
 * recording's tags or their old name. Once each: afterwards they have a title.
 */
async function addMissingDetails(): Promise<void> {
  for (const id of await fs.readdir(songsRoot()).catch(() => [])) {
    try {
      const raw = await fs.readFile(path.join(getSongDir(id), "song.json"), "utf-8").catch(() => null);
      if (raw === null) continue;
      const song = JSON.parse(raw) as SongWithChart;
      if (song.title !== undefined) continue;
      const tags = await tagsOf(path.join(getSongDir(id), song.audioFile));
      const details = detailsFor(song.name, tags);
      const name = songLabel(details);
      const coverFile = tags.cover && (await saveCover(getSongDir(id), tags.cover));
      await writeSong({ ...song, id, name, ...details, coverFile });
      logger.info("library", "Added details", { id, was: song.name, name, album: details.album });
    } catch (error) {
      logger.warn("library", `Could not add details to ${id}`, error);
    }
  }
}
let detailsAdded: Promise<void> | null = null;

/** List all songs (metadata only — the chart can be thousands of notes). */
export async function listSongs(): Promise<SongMeta[]> {
  await (detailsAdded ??= addMissingDetails());
  let entries: string[];
  try {
    entries = await fs.readdir(songsRoot());
  } catch {
    return []; // No songs directory yet — an empty library, not an error.
  }

  const songs = await Promise.all(entries.map((id) => readSong(id)));

  return songs
    .filter((song): song is SongWithChart => song !== null)
    .map(toMeta)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Get a single song including its full chart. */
export async function getSong(id: string): Promise<SongWithChart> {
  const song = await readSong(id);
  if (!song) throw new Error(`Song not found: ${id}`);
  return song;
}

/** Delete a song and everything under it (audio, chart, results history). */
export async function deleteSong(id: string): Promise<void> {
  // Guard: an id containing path separators would escape the songs root.
  if (id.includes("/") || id.includes("\\") || id.includes("..")) {
    throw new Error(`Invalid song id: ${id}`);
  }
  await fs.rm(getSongDir(id), { recursive: true, force: true });
  logger.info("library", "Deleted song", { id });
}
