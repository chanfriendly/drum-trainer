/**
 * Rhythm-game charts (Clone Hero, YARG, Rock Band customs) → our chart.
 *
 * WHY THESE ARE THE BEST SOURCE THERE IS. A person listened to this exact
 * recording and placed every hit against it, so both questions this app
 * struggles with — "which drum?" and "when?" — arrive already answered.
 *
 * What they don't say is which General MIDI drum a coloured lane means, and our
 * charts store GM numbers (CLAUDE.md → Conventions). `drumFor` is that mapping.
 */

import { drumTypes, noteFlags, noteTypes, parseChartFile } from "scan-chart";

import type { ChartNote, SongStructure } from "../../shared/types.js";
import { songStructure } from "./structure.js";

export interface GameChart {
  chart: ChartNote[];
  duration: number;
  bpm: number | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  structure: SongStructure;
  /** Ways the author may have said the audio is shifted. Usually empty. */
  delaysMs: number[];
  warnings: string[];
}

/** Does this file have a drum part we can read? Cheap: no parsing. */
export function hasGameDrums(data: Uint8Array, format: "chart" | "mid"): boolean {
  const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return format === "chart"
    ? /\[(Expert|Hard|Medium|Easy)Drums\]/.test(raw.toString("utf8"))
    : raw.includes("PART DRUMS");
}

/** song.ini, or the same key/value pairs from a .sng. Keys lower-cased. */
export function parseIni(textContent: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of textContent.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*([^=;[\]]+?)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

const LEVELS = ["expert", "hard", "medium", "easy"] as const;

export function parseGameChart(
  data: Uint8Array,
  format: "chart" | "mid",
  ini: Record<string, string> = {},
): GameChart {
  const yes = (key: string): boolean => /^(true|1)$/i.test(ini[key] ?? "");
  let parsed: ReturnType<typeof parseChartFile>;
  try {
    parsed = parseChartFile(data, format, {
      pro_drums: yes("pro_drums"),
      five_lane_drums: yes("five_lane_drums"),
    });
  } catch (error) {
    // This parser throws bare strings.
    throw new Error(`Could not read that chart: ${error instanceof Error ? error.message : error}`);
  }

  const drums = parsed.trackData.filter((t) => t.instrument === "drums");
  const track = LEVELS.map((level) => drums.find((t) => t.difficulty === level)).find(
    (t) => t && t.noteEventGroups.length > 0,
  );
  if (!track) throw new Error("That song has no drum part charted.");

  const warnings: string[] = [];
  if (track.difficulty !== "expert") {
    warnings.push(
      `Only an "${track.difficulty}" drum chart exists for this song, so some hits you hear ` +
        "were left out on purpose.",
    );
  }
  if (parsed.drumType === drumTypes.fourLane) {
    warnings.push(
      "This chart doesn't mark which hits are toms and which are cymbals, so tom fills will " +
        "show up on the cymbal lanes. Look for a version labelled “Pro Drums”.",
    );
  }

  const chart: ChartNote[] = [];
  for (const note of track.noteEventGroups.flat()) {
    const midiNote = drumFor(note.type, note.flags, parsed.drumType);
    if (midiNote === null) continue;
    const velocity = note.flags & noteFlags.ghost ? 40 : note.flags & noteFlags.accent ? 120 : 95;
    chart.push({ time: note.msTime / 1000, midiNote, velocity });
  }
  chart.sort((a, b) => a.time - b.time);

  // Both fields mean "the audio is shifted", but games disagree on the sign and
  // most charts leave them at 0. Offer both directions; the audio decides.
  const declared = [Number(ini.delay), parsed.metadata.delay ?? 0].filter(
    (ms) => Number.isFinite(ms) && Math.abs(ms) >= 5 && Math.abs(ms) <= 30_000,
  );

  // Ticks → seconds, by the tempo in force. scan-chart gives each tempo's own time.
  const tempos = parsed.tempos;
  const perQuarter = parsed.resolution;
  const toSeconds = (tick: number): number => {
    let i = 0;
    while (i + 1 < tempos.length && tempos[i + 1].tick <= tick) i++;
    const { tick: from, msTime, beatsPerMinute } = tempos[i];
    return msTime / 1000 + ((tick - from) / perQuarter) * (60 / beatsPerMinute);
  };
  const structure = songStructure({
    ticksPerQuarter: perQuarter,
    signatures: parsed.timeSignatures.map((s) => ({
      tick: s.tick,
      beats: s.numerator,
      unit: s.denominator,
    })),
    sections: parsed.sections,
    lastTick: Math.max(...track.noteEventGroups.flat().map((n) => n.tick)),
    toSeconds,
  });

  // Names can carry markup the games draw with, like <color=#fff>.
  const plain = (s: string | undefined): string | null => s?.replace(/<[^>]*>/g, "").trim() || null;

  return {
    chart,
    duration: chart.length > 0 ? chart[chart.length - 1].time : 0,
    bpm: parsed.tempos[0]?.beatsPerMinute ?? null,
    title: plain(ini.name ?? parsed.metadata.name),
    artist: plain(ini.artist ?? parsed.metadata.artist),
    album: plain(ini.album ?? parsed.metadata.album),
    structure,
    delaysMs: [...new Set(declared.flatMap((ms) => [ms, -ms]))],
    warnings,
  };
}

/**
 * Which drum a lane means.
 *
 * Four-lane "pro" charts share three colours between a cymbal and a tom. "Disco
 * flip" is a section where the game swaps red and yellow to keep the hands
 * comfortable; the drummer on the record did not swap, and neither do we.
 */
function drumFor(type: number, flags: number, drumType: number | null): number | null {
  const isTom = (flags & noteFlags.tom) !== 0 && drumType !== drumTypes.fourLane;
  const flipped = (flags & noteFlags.disco) !== 0;
  switch (type) {
    case noteTypes.kick:
      return flags & noteFlags.doubleKick ? 35 : 36;
    case noteTypes.redDrum:
      return flipped ? 42 : 38;
    case noteTypes.yellowDrum:
      return flipped ? 38 : isTom ? 48 : 42;
    case noteTypes.blueDrum:
      return isTom ? 45 : 51;
    case noteTypes.greenDrum:
      return isTom ? 43 : 49;
    default:
      return null;
  }
}
