/**
 * How good are generated charts? Scored against human ones, song by song.
 *
 *   npm run eval:songs -- ~/some/folder
 *
 * The folder holds pairs with matching names: `Song.mp3` and `Song.mid`, where the
 * MIDI is a human chart. Each song is transcribed exactly as the app would do it,
 * then compared with its human chart in the RECORDING's time.
 *
 * Getting the human chart into the recording's time is the part that went wrong
 * before: a straight-line fit scores even a perfect transcription badly on a song
 * that drifts (scripts/eval/README.md). So this uses the app's own autoSync, and
 * leaves songs it doesn't trust out of the mean, because their score would say
 * more about the alignment than the transcription.
 *
 * To score charts made some other way, put them beside the pair as
 * `Song.generated.mid` and they are used instead of running the model.
 *
 * Needs ffmpeg, and .venv-adt unless every song has a `.generated.mid`.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseChart } from "../../src/main/services/chart.js";
import { ANALYSIS_SAMPLE_RATE } from "../../src/renderer/lib/alignment.js";
import { audioFeatures, autoSync, toAlignment } from "../../src/renderer/lib/autosync.js";
import { DEFAULT_MIDI_MAPPING } from "../../src/renderer/lib/drums.js";
import { buildPlayNotes, type PlayNote } from "../../src/renderer/lib/play-notes.js";
import { NO_ALIGNMENT, type DrumType } from "../../src/shared/types.js";

const AUDIO = [".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus", ".aac"];
const LANES: DrumType[] = ["kick", "snare", "hihat", "tom", "crash", "ride"];
/** The app's Perfect window, and the one research papers report. */
const TOLERANCES = [0.025, 0.05];
const REPO = path.resolve(import.meta.dirname, "../..");

function loadMono(file: string): Float32Array {
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-ac", "1", "-ar", `${ANALYSIS_SAMPLE_RATE}`, "-f", "f32le", "-"],
    { maxBuffer: 1 << 30 },
  );
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

function transcribe(audio: string): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "eval-"));
  const stdout = execFileSync(
    path.join(REPO, ".venv-adt/bin/python"),
    [path.join(REPO, "scripts/transcribe/chart_from_audio.py"), audio, out],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  return (JSON.parse(stdout) as { midiPath: string }).midiPath;
}

/** Most notes that can be paired one-to-one within the tolerance. Both sorted. */
function matches(a: number[], b: number[], tolerance: number): number {
  let i = 0;
  let j = 0;
  let count = 0;
  while (i < a.length && j < b.length) {
    if (Math.abs(a[i] - b[j]) <= tolerance) {
      count++;
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
  }
  return count;
}

function f1(human: PlayNote[], generated: PlayNote[], tolerance: number, only?: DrumType): number {
  const times = (notes: PlayNote[], lane: DrumType): number[] =>
    notes.filter((n) => n.drumType === lane).map((n) => n.audioTime);
  let hit = 0;
  let total = 0;
  for (const lane of only ? [only] : LANES) {
    const [h, g] = [times(human, lane), times(generated, lane)];
    hit += matches(h, g, tolerance);
    total += h.length + g.length;
  }
  return total === 0 ? NaN : (200 * hit) / total;
}

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: npm run eval:songs -- <folder of matching audio + human .mid files>");
  process.exit(1);
}

const rows: { trusted: boolean; scores: number[] }[] = [];
const cell = (x: number): string => (Number.isNaN(x) ? "-" : x.toFixed(0)).padStart(6);
console.log("song".padEnd(28), "synced", ...["±25ms", "±50ms", ...LANES].map((s) => s.padStart(6)));

for (const file of fs.readdirSync(folder).sort()) {
  const { name, ext } = path.parse(file);
  const human = path.join(folder, `${name}.mid`);
  if (!AUDIO.includes(ext.toLowerCase()) || !fs.existsSync(human)) continue;
  try {
    const audio = path.join(folder, file);
    const { chart, pitched, bpm } = parseChart(new Uint8Array(fs.readFileSync(human)));
    const found = autoSync(audioFeatures(loadMono(audio)), chart, { bpm, pitched });
    if (!found) throw new Error("too few notes in the human chart to line it up");
    const alignment = toAlignment(found);

    const ready = path.join(folder, `${name}.generated.mid`);
    const midi = fs.existsSync(ready) ? ready : transcribe(audio);
    const guess = parseChart(new Uint8Array(fs.readFileSync(midi))).chart;

    const a = buildPlayNotes(chart, DEFAULT_MIDI_MAPPING, alignment);
    const b = buildPlayNotes(guess, DEFAULT_MIDI_MAPPING, NO_ALIGNMENT);
    const scores = TOLERANCES.map((t) => f1(a, b, t));
    const trusted = alignment.check?.trusted === true;
    rows.push({ trusted, scores });
    const lanes = LANES.map((lane) => f1(a, b, TOLERANCES[0], lane));
    console.log(name.slice(0, 28).padEnd(28), trusted ? "yes   " : "UNSURE", ...[...scores, ...lanes].map(cell));
  } catch (error) {
    console.log(name.slice(0, 28).padEnd(28), "FAILED", error instanceof Error ? error.message : error);
  }
}

const sure = rows.filter((r) => r.trusted);
if (sure.length > 0) {
  const mean = TOLERANCES.map((_, i) => sure.reduce((s, r) => s + r.scores[i], 0) / sure.length);
  console.log(`\nmean of ${sure.length} trusted (of ${rows.length})`.padEnd(37), ...mean.map(cell));
}
