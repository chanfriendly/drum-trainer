/** Artist, title and album: from names people's files really have, and from tags. */

import { describe, expect, it } from "vitest";

import { detailsFor, detailsFromName, readTags, songLabel } from "../src/main/services/details.js";

const NONE = { title: null, artist: null, album: null, cover: null };

describe("detailsFromName", () => {
  it.each([
    ["Harry Styles - Harry’s House - 11 - Satellite", "Harry Styles", "Harry’s House", "Satellite"],
    ["Kate Bush - Hounds of Love - 02 - Hounds of Love", "Kate Bush", "Hounds of Love", "Hounds of Love"],
    ["Dixie Chicks - Goodbye Earl", "Dixie Chicks", null, "Goodbye Earl"],
    ["Olivia Rodrigo – all-american bitch", "Olivia Rodrigo", null, "all-american bitch"],
    ["Road to Nowhere", null, null, "Road to Nowhere"],
    ["practice-groove", null, null, "practice-groove"],
    ["02 - Japanese Breakfast - Be Sweet", "Japanese Breakfast", null, "Be Sweet"],
    ["07. Rush", null, null, "Rush"],
    ["02 Be Sweet", null, null, "Be Sweet"],
  ])("%s", (name, artist, album, title) => {
    expect(detailsFromName(name)).toEqual({ artist, album, title });
  });

  it.each([
    ["Arctic Monkeys – 505", "505"],
    ["Taylor Swift - 22", "22"],
    ["99 Problems", "99 Problems"],
    ["7 rings", "7 rings"],
    ["1979", "1979"],
  ])("keeps a number that IS the title: %s", (name, title) => {
    expect(detailsFromName(name).title).toBe(title);
  });

  it.each([
    ["Kenny Loggins - Footloose (Official Audio)", "Footloose"],
    ["Matchbox 20 - How far we've come (lyrics)", "How far we've come"],
    ["Queen – Bohemian Rhapsody (Official Video Remastered)", "Bohemian Rhapsody"],
    ["Shoji Meguro & Lotus Juice (feat. Lyn) – I Believe", "I Believe"],
    ["A - Song (Live)", "Song (Live)"],
    ["A - (Audio)", "(Audio)"],
  ])("drops what describes the upload, and nothing else: %s", (name, title) => {
    expect(detailsFromName(name).title).toBe(title);
  });
});

describe("detailsFor", () => {
  it("prefers tags, filling gaps from the name", () => {
    const tags = { ...NONE, title: "Crank", album: "Worst Girl" };
    expect(detailsFor("Slayyyter - X - 05 - CRANK", tags)).toEqual({
      title: "Crank",
      artist: "Slayyyter",
      album: "Worst Girl",
    });
  });

  it("ignores a ripped video's tags: they name the uploader", () => {
    const tags = { ...NONE, artist: "Queen Official", title: "Queen – Bohemian Rhapsody (Official Video)" };
    const details = detailsFor("Queen – Bohemian Rhapsody (Official Video)", tags);
    expect(songLabel(details)).toBe("Queen – Bohemian Rhapsody");
  });

  it("does not mistake an album track with a dash in its title for one", () => {
    const tags = { ...NONE, artist: "Queen", title: "Under Pressure - Remastered", album: "Hot Space" };
    expect(detailsFor("x", tags)).toMatchObject({ artist: "Queen", title: "Under Pressure - Remastered" });
  });
});

// ── Tag files, built by hand from the two formats' specs ──────────────

const be = (n: number, bytes = 4) => [...Array(bytes).keys()].map((i) => (n >> (8 * (bytes - 1 - i))) & 255);
const syncsafe = (n: number) => [21, 14, 7, 0].map((s) => (n >> s) & 127);
const latin = (s: string) => [...Buffer.from(s, "latin1")];
const PICTURE = [0xff, 0xd8, 0xff, 0x00, 0x12];

function id3(version: 3 | 4, frames: [string, number[]][], flags = 0): Uint8Array {
  const size = version === 4 ? syncsafe : be;
  const body = frames.flatMap(([id, data]) => [...latin(id), ...size(data.length), 0, 0, ...data]);
  return Uint8Array.from([...latin("ID3"), version, 0, flags, ...syncsafe(body.length + 20), ...body, ...Array(20).fill(0)]);
}
const utf16 = (s: string) => [0xff, 0xfe, ...Buffer.from(s, "utf16le")];
const apic = (type: number, data: number[]) => [0, ...latin("image/jpeg"), 0, type, ...latin("x"), 0, ...data];

describe("readTags: ID3", () => {
  it("reads text in every encoding, and the picture", () => {
    const tags = readTags(
      id3(3, [
        ["TIT2", [1, ...utf16("Señorita")]],
        ["TPE1", [0, ...latin("Beyoncé"), 0]],
        ["TALB", [3, ...Buffer.from("Harry’s House")]],
        ["APIC", apic(3, PICTURE)],
      ]),
    );
    expect(tags).toMatchObject({ title: "Señorita", artist: "Beyoncé", album: "Harry’s House" });
    expect([...tags.cover!]).toEqual(PICTURE);
  });

  it("reads version 4 sizes, past 127 bytes", () => {
    const long = Array(300).fill(7);
    const tags = readTags(id3(4, [["APIC", apic(3, long)], ["TIT2", [3, ...latin("After")]]]));
    expect(tags.cover!.length).toBe(300);
    expect(tags.title).toBe("After");
  });

  it("prefers the front cover to other pictures", () => {
    for (const order of [[3, 4], [4, 3]]) {
      const frames = order.map((type): [string, number[]] => ["APIC", apic(type, [type, 9])]);
      expect([...readTags(id3(3, frames)).cover!]).toEqual([3, 9]);
    }
  });

  it("undoes unsynchronisation", () => {
    const stuffed = apic(3, PICTURE).flatMap((b) => (b === 0xff ? [0xff, 0] : [b]));
    // The size is written before stuffing in version 3.
    const file = id3(3, [["APIC", stuffed]], 0x80);
    file.set(be(apic(3, PICTURE).length), 14);
    expect([...readTags(file).cover!]).toEqual(PICTURE);
  });
});

describe("readTags: FLAC", () => {
  const le = (n: number) => be(n).reverse();
  const string = (s: string) => [...le(Buffer.byteLength(s)), ...Buffer.from(s)];
  const block = (type: number, data: number[], last = false) => [type | (last ? 128 : 0), ...be(data.length, 3), ...data];
  const comments = block(4, [...string("enc"), ...le(3), ...string("TITLE=Rush"), ...string("artist=Troye Sivan"), ...string("ALBUM=A=B")]);
  const picture = block(
    6,
    [...be(3), ...be(10), ...latin("image/jpeg"), ...be(0), ...Array(16).fill(0), ...be(PICTURE.length), ...PICTURE],
    true,
  );
  const file = Uint8Array.from([...latin("fLaC"), ...block(0, Array(34).fill(0)), ...comments, ...picture]);

  it("reads comments whatever their case, and the picture", () => {
    const tags = readTags(file);
    expect(tags).toMatchObject({ title: "Rush", artist: "Troye Sivan", album: "A=B" });
    expect([...tags.cover!]).toEqual(PICTURE);
  });

  it("survives being cut off anywhere", () => {
    for (let n = 0; n < file.length; n++) expect(() => readTags(file.subarray(0, n))).not.toThrow();
    const mp3 = id3(3, [["TIT2", [1, ...utf16("Hi")]], ["APIC", apic(3, PICTURE)]]);
    for (let n = 0; n < mp3.length; n++) expect(() => readTags(mp3.subarray(0, n))).not.toThrow();
  });
});
