import { describe, expect, it } from "vitest";

import { sortSongs } from "../src/renderer/lib/sort-songs.js";
import type { LibrarySort, SongMeta } from "../src/shared/types.js";

const song = (title: string, artist: string | null, album: string | null, createdAt: number) =>
  ({ title, artist, album, createdAt }) as SongMeta;

const SONGS = [
  song("Rush", "Troye Sivan", "Something", 1),
  song("Road to Nowhere", null, null, 2),
  song("505", "Arctic Monkeys", "Favourite Worst Nightmare", 3),
  song("All These Things", "The Killers", "Hot Fuss", 4),
  song("R U Mine?", "Arctic Monkeys", "AM", 5),
  song("Brianstorm", "arctic monkeys", "Favourite Worst Nightmare", 6),
];
const titles = (by: LibrarySort["by"], descending = false) =>
  sortSongs(SONGS, { by, descending }).map((s) => s.title);

describe("sortSongs", () => {
  it("groups an artist's songs by album, whatever the capitals, and files The Killers under K", () => {
    expect(titles("artist")).toEqual([
      "R U Mine?", "505", "Brianstorm", "All These Things", "Rush", "Road to Nowhere",
    ]);
  });
  it("flips only the artist, and still leaves the unknown one last", () => {
    expect(titles("artist", true)).toEqual([
      "Rush", "All These Things", "R U Mine?", "505", "Brianstorm", "Road to Nowhere",
    ]);
  });
  it("sorts by title, album and date", () => {
    expect(titles("title")[0]).toBe("505");
    expect(titles("album").slice(0, 3)).toEqual(["R U Mine?", "505", "Brianstorm"]);
    expect(titles("added", true)[0]).toBe("Brianstorm");
  });
  it("leaves the list it was given alone", () => {
    const before = [...SONGS];
    titles("title");
    expect(SONGS).toEqual(before);
  });
});
