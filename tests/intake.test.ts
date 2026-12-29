/** Sorting "whatever the player had" into songs. Real files in a temp folder. */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { inspect } from "../src/main/services/intake.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "intake-"));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

/** Create files (path → contents) and return their full paths. */
async function put(...names: (string | [string, string])[]): Promise<string[]> {
  return Promise.all(
    names.map(async (n) => {
      const [name, content] = typeof n === "string" ? [n, "x"] : n;
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
      return file;
    }),
  );
}
const names = (paths: string[]) => paths.map((p) => path.basename(p)).sort();
const DRUM_CHART: [string, string] = ["Band - Song/notes.chart", "[ExpertDrums]\n{\n}"];

describe("inspect", () => {
  it("recognises a game song folder and takes every instrument track", async () => {
    await put(
      DRUM_CHART,
      "Band - Song/song.ini",
      "Band - Song/song.ogg",
      "Band - Song/drums_1.ogg",
      "Band - Song/drums_2.ogg",
      "Band - Song/preview.ogg",
      "Band - Song/crowd.ogg",
      "Band - Song/album.png",
    );
    const { plans, problems } = await inspect([path.join(root, "Band - Song")]);
    expect(problems).toEqual([]);
    expect(plans).toHaveLength(1);
    expect(plans[0].kind).toBe("package");
    expect(names(plans[0].audioPaths)).toEqual(["drums_1.ogg", "drums_2.ogg", "song.ogg"]);
  });

  it("finds every song in a folder of songs", async () => {
    await put(
      ["Setlist/A/notes.chart", "[ExpertDrums]"], "Setlist/A/song.ogg",
      ["Setlist/Deeper/B/notes.mid", "MThd PART DRUMS"], "Setlist/Deeper/B/song.opus",
      "Setlist/C.sng",
    );
    const { plans } = await inspect([path.join(root, "Setlist")]);
    expect(plans.map((p) => [p.name, p.kind]).sort()).toEqual([
      ["A", "package"],
      ["B", "package"],
      ["C", "package"],
    ]);
  });

  it("finds the rest of the folder when only the chart was picked", async () => {
    const [chart] = await put(DRUM_CHART, "Band - Song/song.ogg");
    const { plans } = await inspect([chart]);
    expect(plans[0]).toMatchObject({ kind: "package", name: "Band - Song", chartPath: chart });
  });

  it("explains a game song with no drums", async () => {
    await put(["G/notes.chart", "[ExpertSingle]"], "G/song.ogg");
    const { problems } = await inspect([path.join(root, "G")]);
    expect(problems[0]).toMatch(/no drum part/);
  });

  it("puts a recording and a MIDI together whatever they're called", async () => {
    const [audio, midi] = await put("01 Track.mp3", "asdf.mid");
    const { plans } = await inspect([midi, audio]);
    expect(plans).toEqual([
      { kind: "midi", name: "01 Track", audioPaths: [audio], chartPath: midi, drumStemPath: null },
    ]);
  });

  it("matches several songs to their own MIDIs by name", async () => {
    const files = await put(
      "Queen - Another One Bites The Dust.mp3",
      "Toto - Rosanna.flac",
      "rosanna_toto.mid",
      "another-one-bites-the-dust.mid",
    );
    const { plans, problems } = await inspect(files);
    expect(problems).toEqual([]);
    expect(plans.map((p) => [p.name, path.basename(p.chartPath!)]).sort()).toEqual([
      ["Queen - Another One Bites The Dust", "another-one-bites-the-dust.mid"],
      ["Toto - Rosanna", "rosanna_toto.mid"],
    ]);
  });

  it("uses a drum stem for listening, not as a second song", async () => {
    const [mix, stem, midi] = await put("Song.mp3", "Song (drums).wav", "Song.mid");
    const { plans } = await inspect([mix, stem, midi]);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ audioPaths: [mix], drumStemPath: stem, chartPath: midi });
  });

  it("rebuilds a song from split stems when there's no full recording", async () => {
    await put("Rosanna/drums.wav", "Rosanna/bass.wav", "Rosanna/other.wav", "Rosanna/vocals.wav");
    const { plans } = await inspect([path.join(root, "Rosanna")]);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ kind: "audio", name: "Rosanna" });
    expect(plans[0].audioPaths).toHaveLength(4);
    expect(path.basename(plans[0].drumStemPath!)).toBe("drums.wav");
  });

  it("doesn't mistake a drummer in the title for a drum stem", async () => {
    const files = await put("Little Drummer Boy.mp3", "Other Tune.mp3");
    const { plans } = await inspect(files);
    expect(plans.map((p) => p.kind)).toEqual(["audio", "audio"]);
    expect(plans.every((p) => p.drumStemPath === null)).toBe(true);
  });

  it("says what to do about files it can't use", async () => {
    const files = await put("song.mid", "pack.zip", "score.gp5", "score.pdf", "mystery.xyz");
    const { plans, problems } = await inspect(files);
    expect(plans).toEqual([]);
    expect(problems.join("\n")).toMatch(/needs the song's audio/);
    expect(problems.join("\n")).toMatch(/Unzip/);
    expect(problems.join("\n")).toMatch(/Guitar Pro/);
    expect(problems).toHaveLength(5);
  });
});
