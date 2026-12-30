/** What happens to saved songs. Real files in a temp folder; Electron is stubbed. */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import tonejs from "@tonejs/midi";

let root = "";
vi.mock("electron", () => ({
  app: { getPath: () => root, isPackaged: false },
  nativeImage: {
    createFromBuffer: (data: Buffer) => ({
      isEmpty: () => data.length === 0,
      getSize: () => ({ width: 100, height: 100 }),
      toJPEG: () => data,
    }),
  },
}));

type Library = typeof import("../src/main/services/library-service.js");
let library: Library;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "library-"));
  vi.resetModules(); // each test is a fresh launch
  library = await import("../src/main/services/library-service.js");
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function file(name: string, data: string | Uint8Array): Promise<string> {
  const p = path.join(root, name);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
  return p;
}

async function midi(name: string, notes = 40): Promise<string> {
  const song = new tonejs.Midi();
  const track = song.addTrack();
  track.channel = 9;
  for (let i = 0; i < notes; i++) track.addNote({ midi: [36, 42, 38, 42][i % 4], time: i / 4, duration: 0.1 });
  return file(name, song.toArray());
}

const chart = `[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[ExpertDrums]\n{\n${Array.from({ length: 40 }, (_, i) => `  ${i * 96} = N ${i % 2} 0`).join("\n")}\n}\n`;

it("adding the same MIDI and recording twice makes one song", async () => {
  const input = {
    audioPaths: [await file("in/Dixie Chicks - Goodbye Earl.mp3", "audio")],
    chartPath: await midi("in/earl.mid"),
    name: "Dixie Chicks - Goodbye Earl",
    chartSource: "midi" as const,
  };
  const first = await library.importSong(input);
  const second = await library.importSong(input);
  expect([first.alreadyHere, second.alreadyHere]).toEqual([false, true]);
  expect(second.song.id).toBe(first.song.id);
  expect(await library.listSongs()).toHaveLength(1);
  expect(first.song).toMatchObject({ artist: "Dixie Chicks", title: "Goodbye Earl" });
});

it("the same MIDI with another recording is another song", async () => {
  const chartPath = await midi("in/earl.mid");
  for (const audio of ["short", "a longer one"]) {
    const audioPaths = [await file(`in/${audio}.mp3`, audio)];
    await library.importSong({ audioPaths, chartPath, name: audio, chartSource: "midi" });
  }
  expect(await library.listSongs()).toHaveLength(2);
});

it("re-adding a game song fills in what an older version dropped, keeping its sync", async () => {
  const input = {
    audioPaths: [await file("in/song/song.ogg", "audio")],
    chartPath: await file("in/song/notes.chart", chart),
    chartSource: "package" as const,
  };
  await file("in/song/song.ini", "[song]\nname = 505\nartist = Arctic Monkeys\nalbum = FWN\n");
  await file("in/song/album.jpg", "picture");
  const { song } = await library.importSong(input);
  expect(song).toMatchObject({ name: "Arctic Monkeys – 505", album: "FWN", coverFile: "cover.jpg" });

  // As the previous version would have left it, and since synced.
  const saved = path.join(root, "songs", song.id, "song.json");
  const { title, artist, album, coverFile, ...old } = JSON.parse(await fs.readFile(saved, "utf8"));
  old.alignment = { offsetMs: 16, tempoScale: 1, source: "auto", confidence: 1 };
  await fs.writeFile(saved, JSON.stringify(old));

  const again = await library.importSong(input);
  expect(again).toMatchObject({ alreadyHere: true, song: { id: song.id, title, artist, album, coverFile } });
  expect((await library.getSong(song.id)).alignment.offsetMs).toBe(16);
  expect((await library.getSong(song.id)).chart).toHaveLength(40);
});

it("gives older songs their details once, and changes nothing else", async () => {
  const old = {
    id: "song_old",
    name: "Harry Styles - Harry’s House - 11 - Satellite",
    noteCount: 1,
    audioFile: "audio.flac",
    createdAt: 5,
    alignment: { offsetMs: -12, tempoScale: 1, source: "auto", confidence: 1 },
    chart: [{ time: 1, midiNote: 36, velocity: 90 }],
  };
  await file("songs/song_old/song.json", JSON.stringify(old));
  await file("songs/song_old/audio.flac", "not really flac");
  await file("songs/broken/song.json", "{ half a fi");

  const [song] = await library.listSongs();
  const details = { title: "Satellite", artist: "Harry Styles", album: "Harry’s House" };
  expect(song).toMatchObject({ ...details, name: "Harry Styles – Satellite", coverFile: null });

  const saved = path.join(root, "songs/song_old/song.json");
  expect(JSON.parse(await fs.readFile(saved, "utf8"))).toEqual({
    ...old,
    ...details,
    name: "Harry Styles – Satellite",
    coverFile: null,
  });
  expect(await fs.readFile(path.join(root, "songs/broken/song.json"), "utf8")).toBe("{ half a fi");
});

const folder = async (tracks: string[]): Promise<string[]> =>
  Promise.all(tracks.map((t) => file(`in/song/${t}.ogg`, t)));

it("a game song keeps its beats, and a drum track that arrives later joins it without re-syncing", async () => {
  const chartPath = await file("in/song/notes.chart", chart);
  const base = { chartPath, chartSource: "package" as const, name: "505" };
  const { song } = await library.importSong({ ...base, audioPaths: await folder(["guitar", "drums_1"]) });
  expect(song.pendingStems).toEqual(["stem-1.ogg", "stem-2-drums.ogg"]);
  expect("structure" in song || "chart" in song).toBe(false);
  expect((await library.getSong(song.id)).structure?.beats.slice(0, 3)).toEqual([0, 0.5, 1]);

  // Mixed and synced, but by a version that didn't keep the drums apart.
  await file(`songs/${song.id}/audio.wav`, "x".repeat(2000));
  await library.adoptMix(song.id);
  const synced = { offsetMs: 9, tempoScale: 1, source: "auto" as const, confidence: 1 };
  await library.setAlignment(song.id, synced);

  const again = await library.importSong({ ...base, audioPaths: await folder(["guitar", "drums_1"]) });
  expect(again.song).toMatchObject({ id: song.id, audioFile: "audio.wav", alignment: { offsetMs: 9 } });
  expect(again.song.pendingStems).toHaveLength(2);
  await file(`songs/${song.id}/backing.wav`, "x".repeat(2000));
  expect(await library.adoptMix(song.id)).toMatchObject({
    backingAudioFile: "backing.wav",
    pendingStems: null,
    alignment: { offsetMs: 9 },
  });
});

it("fixed notes can be put back, and the song is still recognised", async () => {
  const input = {
    audioPaths: [await file("in/a.mp3", "audio")],
    chartPath: await midi("in/a.mid"),
    name: "a",
    chartSource: "midi" as const,
  };
  const { song } = await library.importSong(input);
  const before = (await library.getSong(song.id)).chart;
  const fixed = [...before.slice(1), { time: 0.1, midiNote: 38, velocity: 100 }];
  expect(await library.setChart(song.id, fixed)).toMatchObject({ chartEdited: true, noteCount: 40 });
  await library.setChart(song.id, fixed.slice(5));
  expect((await library.getSong(song.id)).chart[0].time).toBe(0.1);
  expect((await library.importSong(input)).alreadyHere).toBe(true);
  expect((await library.getSong(song.id)).chart).toHaveLength(35);

  expect(await library.restoreChart(song.id)).toMatchObject({ chartEdited: false, noteCount: 40 });
  expect((await library.getSong(song.id)).chart).toEqual(before);
});
