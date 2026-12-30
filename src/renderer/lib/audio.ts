/**
 * Audio loading and preview playback.
 *
 * This is the renderer's half of the alignment feature: it decodes a song's
 * audio with Web Audio (no native dependency, no ffmpeg, works in the packaged
 * app) and hands PCM to the pure estimator in alignment.ts.
 *
 * The bytes come over `song-audio://`, never IPC — see CLAUDE.md → Architecture.
 */

import type { SongMeta } from "../../shared/types.js";
import { ANALYSIS_SAMPLE_RATE } from "./alignment.js";
import { subtractStem } from "./backing.js";
import type { PlayNote } from "./play-notes.js";
import { encodeWav } from "./wav.js";

export function songAudioUrl(song: SongMeta, file = song.audioFile): string {
  const params = new URLSearchParams({ id: song.id, file });
  return `song-audio://audio?${params.toString()}`;
}

/**
 * The last song decoded for playback, so repeated previews don't decode again.
 * Only ever one: a decoded song is ~90MB, and adding a folder decodes them all.
 */
let lastDecoded: { url: string; buffer: AudioBuffer } | null = null;

/** Decode a song-audio:// file at the hardware's rate. */
async function decodeUrl(url: string, label: string): Promise<AudioBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load audio (HTTP ${response.status}). The file may be missing.`);
  }
  const bytes = await response.arrayBuffer();

  // A bare AudioContext decodes at the hardware rate; that's fine here because
  // analysis resamples separately below and preview wants full quality.
  const ctx = new AudioContext();
  try {
    return await ctx.decodeAudioData(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown";
    throw new Error(
      `Could not decode "${label}". The file may be corrupt or in an unsupported format. (${detail})`,
    );
  } finally {
    void ctx.close();
  }
}

export async function decodeSongAudio(song: SongMeta): Promise<AudioBuffer> {
  const url = songAudioUrl(song);
  if (lastDecoded?.url !== url) {
    lastDecoded = null; // let the old one go before holding two
    lastDecoded = { url, buffer: await decodeUrl(url, song.audioFile) };
  }
  return lastDecoded.buffer;
}

/**
 * One of a song's files as mono PCM at ANALYSIS_SAMPLE_RATE, for sync to read.
 *
 * Resampling goes through an OfflineAudioContext rather than naive decimation:
 * dropping samples aliases high frequencies down into the spectrum, and the
 * onset detector reads exactly those bands (cymbals, snare rattle). Aliased
 * garbage there would degrade the estimate in a way that's hard to attribute.
 */
export async function loadMono(song: SongMeta, file: string): Promise<Float32Array> {
  const buffer = await decodeUrl(songAudioUrl(song, file), file);
  const frames = Math.ceil(buffer.duration * ANALYSIS_SAMPLE_RATE);
  const offline = new OfflineAudioContext(1, frames, ANALYSIS_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  return (await offline.startRendering()).getChannelData(0);
}

/** Practice always works at this rate: the one separators use, so a stem fits exactly. */
export const PRACTICE_RATE = 44100;

/** One of a song's files, in stereo at PRACTICE_RATE. */
async function loadStereo(song: SongMeta, file: string): Promise<Float32Array[]> {
  const response = await fetch(songAudioUrl(song, file));
  if (!response.ok) throw new Error(`Could not load audio (HTTP ${response.status}).`);
  const ctx = new OfflineAudioContext(2, 1, PRACTICE_RATE); // decodes at its own rate
  const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
  return [buffer.getChannelData(0), buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1))];
}

export interface PracticeAudio {
  full: Float32Array[];
  /** The band without the drums, or null when there is no way to get it. */
  band: Float32Array[] | null;
}

export async function loadPracticeAudio(song: SongMeta): Promise<PracticeAudio> {
  const full = await loadStereo(song, song.audioFile);
  // Neither is required, so a file that won't open only costs the choice of no drums.
  if (song.backingAudioFile) {
    return { full, band: await loadStereo(song, song.backingAudioFile).catch(() => null) };
  }
  if (!song.analysisAudioFile) return { full, band: null };
  const stem = await loadStereo(song, song.analysisAudioFile).catch(() => null);
  return { full, band: stem && subtractStem(full, stem, PRACTICE_RATE) };
}

/** What Sync should analyse: the attached drum stem if there is one, else the mix. */
export function loadAnalysisPcm(song: SongMeta): Promise<Float32Array> {
  return loadMono(song, song.analysisAudioFile ?? song.audioFile);
}

/**
 * Add a song's instrument tracks back together, as the game would play them, and save
 * that. If the drums came on tracks of their own, save a version without them too.
 *
 * One at a time, keeping only the running total: ten decoded stems at once is
 * close to a gigabyte. Drums go last, so one total serves both versions.
 */
export async function mixStems(song: SongMeta): Promise<void> {
  const drums = (song.pendingStems ?? []).filter((f) => /-drums\./.test(f));
  const band = (song.pendingStems ?? []).filter((f) => !drums.includes(f));
  let left = new Float32Array(0);
  let right = new Float32Array(0);
  let rate = 0;
  const addIn = async (file: string): Promise<void> => {
    const buffer = await decodeUrl(songAudioUrl(song, file), file);
    rate = buffer.sampleRate; // the hardware's, so the same for every stem
    if (buffer.length > left.length) {
      left = extend(left, buffer.length);
      right = extend(right, buffer.length);
    }
    const l = buffer.getChannelData(0);
    const r = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : l;
    for (let i = 0; i < l.length; i++) {
      left[i] += l[i];
      right[i] += r[i];
    }
  };
  for (const file of band) await addIn(file);
  if (band.length > 0 && drums.length > 0) {
    await uploadMix(song, "backing.wav", encodeWav(left, right, rate));
  }
  for (const file of drums) await addIn(file);
  await uploadMix(song, "audio.wav", encodeWav(left, right, rate));
}

function extend(x: Float32Array, length: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(length);
  out.set(x);
  return out;
}

/**
 * Hand the mix to main to save. A POST with no content type is a "simple"
 * request, which keeps Chromium from sending an OPTIONS preflight first.
 */
async function uploadMix(song: SongMeta, file: string, wav: Blob): Promise<void> {
  const response = await fetch(songAudioUrl(song, file), { method: "POST", body: wav });
  if (!response.ok) throw new Error(`Could not save the mixed audio. (${await response.text()})`);
}

/**
 * Preview player: plays the song from a given point with a click on each charted
 * kick and snare, so the player can HEAR whether the chart lines up.
 *
 * This is the confirmation step that makes auto-alignment safe. The estimator
 * cannot tell which bar is correct (a groove looks identical shifted a bar), so
 * a human ear is the oracle. Scheduling is done on the Web Audio clock, which is
 * sample-accurate, rather than setTimeout.
 */
/**
 * The song is ducked under the clicks. A commercial master is limited to near
 * 0dBFS, so a click mixed at unity against it is masked — and an inaudible
 * click makes this whole screen useless, since the preview IS the verdict.
 * Loud enough to still hear where the drums are, quiet enough to hear the tick
 * against them.
 */
const PREVIEW_MUSIC_GAIN = 0.4;

/**
 * Low for the kick, high for the snare, over an octave apart. With one sound for both
 * you can hear that the beat is right but not that it is on the right drum.
 */
const CLICK_HZ = { kick: 600, snare: 1800 };

/** The drums that carry the beat. Clicking the hats too would be a blur. */
export type ClickNote = PlayNote & { drumType: keyof typeof CLICK_HZ };
export const isClickNote = <T extends PlayNote>(note: T): note is T & ClickNote =>
  note.drumType in CLICK_HZ;

export class AlignmentPreview {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;

  /**
   * @returns how many clicks were scheduled — zero means the caller picked a
   *   window with nothing in it, which must not look like silence-as-success.
   */
  async play(
    song: SongMeta,
    notes: ClickNote[],
    fromSeconds: number,
    durationSeconds: number,
  ): Promise<number> {
    this.stop();

    const buffer = await decodeSongAudio(song);
    const ctx = new AudioContext();
    this.ctx = ctx;

    const music = ctx.createGain();
    music.gain.value = PREVIEW_MUSIC_GAIN;
    music.connect(ctx.destination);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(music);
    this.source = source;

    // Everything is scheduled relative to this instant on the audio clock.
    const startAt = ctx.currentTime + 0.15; // small lead so scheduling isn't late
    source.start(startAt, fromSeconds, durationSeconds);

    let scheduled = 0;
    for (const { audioTime, drumType } of notes) {
      if (audioTime < fromSeconds || audioTime > fromSeconds + durationSeconds) continue;
      this.scheduleClick(ctx, startAt + (audioTime - fromSeconds), CLICK_HZ[drumType]);
      scheduled++;
    }
    return scheduled;
  }

  /**
   * A short bright tick — deliberately unlike a drum, so it's distinguishable.
   *
   * Two partials rather than one sine: a bare 1800Hz tone sits inside the same
   * band as hats and vocal sibilance and blends into them. The octave above
   * gives it an edge that reads as "not part of the music".
   */
  private scheduleClick(ctx: AudioContext, when: number, pitch: number): void {
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.9, when);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.04);

    for (const [freq, level] of [
      [pitch, 1],
      [2 * pitch, 0.5],
    ]) {
      const osc = ctx.createOscillator();
      const partial = ctx.createGain();
      partial.gain.value = level;
      osc.frequency.value = freq;
      osc.connect(partial);
      partial.connect(gain);
      osc.start(when);
      osc.stop(when + 0.05);
    }
  }

  stop(): void {
    try {
      this.source?.stop();
    } catch {
      /* already stopped */
    }
    this.source = null;
    void this.ctx?.close();
    this.ctx = null;
  }
}
