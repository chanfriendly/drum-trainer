/**
 * `.sng` — a whole rhythm-game song (chart, audio, details) in one file.
 *
 * Layout, little-endian:
 *   "SNGPKG" · u32 version · 16-byte mask
 *   u64 length · u64 count · (i32 len, key, i32 len, value) × count
 *   u64 length · u64 count · (u8 len, name, u64 size, u64 offset) × count
 *   u64 length · file bytes, masked
 *
 * The mask is obfuscation, not protection: the key is in the header, and it only
 * exists so generic tools don't mistake the container for loose audio.
 *
 * These files come from strangers on the internet, so every length is checked
 * against what's actually there before it is believed.
 */

export interface SngFile {
  /** What would have been in song.ini, keys lower-cased. */
  metadata: Record<string, string>;
  files: { name: string; data: Uint8Array }[];
}

const MAX_ENTRIES = 10_000;

export function parseSng(data: Uint8Array): SngFile {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const text = new TextDecoder();
  let at = 0;

  const take = (n: number): number => {
    if (!Number.isSafeInteger(n) || n < 0 || at + n > data.length) {
      throw new Error("This .sng file is damaged or incomplete.");
    }
    const start = at;
    at += n;
    return start;
  };
  const u64 = (): number => Number(view.getBigUint64(take(8), true));
  const string = (length: number): string => {
    const start = take(length);
    return text.decode(data.subarray(start, start + length));
  };
  const count = (): number => {
    const n = u64();
    if (n > MAX_ENTRIES) throw new Error("This .sng file is damaged or incomplete.");
    return n;
  };

  if (data.length < 26 || string(6) !== "SNGPKG") throw new Error("Not a .sng file.");
  take(4); // version: only 1 exists
  const maskAt = take(16);
  const mask = data.subarray(maskAt, maskAt + 16);

  const metadata: Record<string, string> = {};
  u64();
  for (let i = count(); i > 0; i--) {
    const key = string(view.getInt32(take(4), true));
    metadata[key.toLowerCase()] = string(view.getInt32(take(4), true));
  }

  u64();
  const index: { name: string; size: number; offset: number }[] = [];
  for (let i = count(); i > 0; i--) {
    index.push({ name: string(view.getUint8(take(1))), size: u64(), offset: u64() });
  }
  u64();
  // Offsets normally count from the start of the .sng. One that would land inside
  // the header can only be counting from here instead.
  const from = index.some((f) => f.offset < at) ? at : 0;

  const files = index.map(({ name, size, offset }) => {
    const start = from + offset;
    if (start + size > data.length) throw new Error("This .sng file is damaged or incomplete.");
    const out = new Uint8Array(size);
    for (let b = 0; b < size; b++) out[b] = data[start + b] ^ mask[b & 15] ^ (b & 255);
    return { name, data: out };
  });
  return { metadata, files };
}
