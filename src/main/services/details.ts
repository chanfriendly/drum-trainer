/**
 * Who, what and which album — from a recording's own tags, or failing that its name.
 *
 * Tags are read here rather than by a library because only two containers matter:
 * ID3 (mp3) and FLAC. Anything else falls back to the file name, which is where the
 * details of most downloads are anyway.
 *
 * Recordings come from strangers, so nothing a header claims is trusted: a length
 * that runs off the end yields nothing instead of throwing.
 */

export interface SongDetails {
  title: string;
  artist: string | null;
  album: string | null;
}

export interface Tags {
  title: string | null;
  artist: string | null;
  album: string | null;
  cover: Uint8Array | null;
}

/** Tags sit at the front of the file. Generous: covers can be a few MB. */
export const TAG_BYTES = 8_000_000;

export const songLabel = ({ artist, title }: SongDetails): string =>
  artist ? `${artist} – ${title}` : title;

/** The best details to be had for a recording called `name`. */
export function detailsFor(name: string, tags: Tags): SongDetails {
  const named = detailsFromName(name);
  // A ripped video is tagged with its uploader and the video's title ("Queen Official",
  // "Queen – Bohemian Rhapsody (Official Video)"). Its name says it better.
  const ripped = !tags.album && tags.title !== null && DASH.test(tags.title);
  if (!tags.title || ripped) return named;
  return {
    title: tidy(tags.title),
    artist: tags.artist ?? named.artist,
    album: tags.album ?? named.album,
  };
}

const DASH = /\s+[-–—]\s+/;
/** "(Official Video)", "[Lyrics]" — about the upload, not the song. */
const NOISE = /\s*[([][^()[\]]*\b(official|lyrics?|audio|video|visuali[sz]er)\b[^()[\]]*[)\]]/gi;

function tidy(text: string): string {
  const left = text.replace(NOISE, "").trim();
  return left === "" || /[-–—]$/.test(left) ? text.trim() : left; // a song called "(Audio)"
}

/**
 * "Artist - Album - 02 - Title", "Artist - Title", "02 - Title" or just "Title".
 *
 * A number only counts as a track number with something after it, so the songs
 * "505" and "22" keep their names.
 */
export function detailsFromName(name: string): SongDetails {
  const parts = tidy(name.replace(/^(\d{1,2}[.)]|0\d)\s+(?=[^\s–—-])/, "")).split(DASH);
  const track = parts.findIndex((p, i) => /^\d{1,3}$/.test(p) && i < parts.length - 1);
  if (track === 0) return detailsFromName(parts.slice(1).join(" - "));
  if (track > 0) {
    const [artist, ...album] = parts.slice(0, track);
    return {
      title: parts.slice(track + 1).join(" - "),
      artist,
      album: album.join(" - ") || null,
    };
  }
  if (parts.length === 1) return { title: parts[0], artist: null, album: null };
  return { title: parts.slice(1).join(" - "), artist: parts[0], album: null };
}

export function readTags(data: Uint8Array): Tags {
  const file = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tags: Tags = { title: null, artist: null, album: null, cover: null };
  if (file.toString("latin1", 0, 3) === "ID3") readId3(file, tags);
  else if (file.toString("latin1", 0, 4) === "fLaC") readFlac(file, tags);
  return tags;
}

const FRONT_COVER = 3;

// ── ID3v2 (mp3) ───────────────────────────────────────────────────────

const ID3_TEXT: Record<string, "title" | "artist" | "album"> = {
  TIT2: "title",
  TPE1: "artist",
  TALB: "album",
  TT2: "title",
  TP1: "artist",
  TAL: "album",
};

function readId3(file: Buffer, tags: Tags): void {
  if (file.length < 10) return;
  const version = file[3];
  const flags = file[5];
  let body = file.subarray(10, 10 + syncsafe(file, 6));
  // "Unsynchronised": a 0 was slipped in after every 0xFF. Newer tags do it per frame.
  if (flags & 0x80 && version < 4) body = resync(body);

  const old = version === 2;
  const [idSize, headSize] = old ? [3, 6] : [4, 10];
  let at = 0;
  if (flags & 0x40 && !old && body.length >= 4) {
    at = version === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4; // extended header
  }
  while (at + headSize <= body.length && body[at] !== 0) {
    const id = body.toString("latin1", at, at + idSize);
    const size = old
      ? body.readUIntBE(at + 3, 3)
      : version === 4
        ? syncsafe(body, at + 4)
        : body.readUInt32BE(at + 4);
    const format = version === 4 ? body[at + 9] : 0;
    const start = at + headSize;
    at = start + size;
    if (size === 0 || at > body.length) return;

    let frame = body.subarray(start, at);
    if (format & 0x01) frame = frame.subarray(4); // says its length again
    if (format & 0x02) frame = resync(frame);
    const field = ID3_TEXT[id];
    if (field) tags[field] ??= id3Text(frame.subarray(1), frame[0]);
    else if (id === "APIC" || id === "PIC") readId3Picture(frame, old, tags);
  }
}

function readId3Picture(frame: Buffer, old: boolean, tags: Tags): void {
  const encoding = frame[0];
  const typeAt = old ? 4 : frame.indexOf(0, 1) + 1;
  if (typeAt === 0 || typeAt >= frame.length) return;
  // A description follows, ended by one zero or, in the 16-bit encodings, two.
  let at = typeAt + 1;
  if (encoding === 1 || encoding === 2) {
    while (at + 1 < frame.length && (frame[at] !== 0 || frame[at + 1] !== 0)) at += 2;
    at += 2;
  } else {
    while (at < frame.length && frame[at] !== 0) at++;
    at += 1;
  }
  if (at < frame.length && (!tags.cover || frame[typeAt] === FRONT_COVER)) {
    tags.cover = frame.subarray(at);
  }
}

function id3Text(bytes: Buffer, encoding: number): string | null {
  let text: string;
  if (encoding === 1 || encoding === 2) {
    const bigEndian = encoding === 2 || (bytes[0] === 0xfe && bytes[1] === 0xff);
    const even = Buffer.from(bytes.subarray(0, bytes.length & ~1));
    text = (bigEndian ? even.swap16() : even).toString("utf16le").replace(/^\ufeff/, "");
  } else {
    text = bytes.toString(encoding === 3 ? "utf8" : "latin1");
  }
  return text.split("\0")[0].trim() || null; // several values are zero-separated
}

/** Four 7-bit bytes, so a size can never look like audio. */
function syncsafe(b: Buffer, at: number): number {
  return ((b[at] & 127) << 21) | ((b[at + 1] & 127) << 14) | ((b[at + 2] & 127) << 7) | (b[at + 3] & 127);
}

function resync(b: Buffer): Buffer {
  const out = Buffer.alloc(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    out[n++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0) i++;
  }
  return out.subarray(0, n);
}

// ── FLAC ──────────────────────────────────────────────────────────────

function readFlac(file: Buffer, tags: Tags): void {
  let at = 4;
  for (let last = false; !last && at + 4 <= file.length; ) {
    last = (file[at] & 0x80) !== 0;
    const type = file[at] & 0x7f;
    const start = at + 4;
    at = start + file.readUIntBE(at + 1, 3);
    if (at > file.length) return;
    const block = file.subarray(start, at);
    if (type === 4) readFlacComments(block, tags);
    else if (type === 6) readFlacPicture(block, tags);
  }
}

function readFlacComments(block: Buffer, tags: Tags): void {
  let at = 0;
  const string = (): string | null => {
    if (at + 4 > block.length) return null;
    const start = at + 4;
    const end = start + block.readUInt32LE(at);
    if (end > block.length) return null;
    at = end;
    return block.toString("utf8", start, end);
  };
  if (string() === null) return; // who wrote the file
  at += 4; // how many follow; running out says the same
  for (let line = string(); line !== null; line = string()) {
    const [, key, value] = /^(title|artist|album)=(.*)$/is.exec(line) ?? [];
    if (key) tags[key.toLowerCase() as "title" | "artist" | "album"] ??= value.trim() || null;
  }
}

function readFlacPicture(block: Buffer, tags: Tags): void {
  let at = 4;
  for (let i = 0; i < 2; i++) {
    if (at + 4 > block.length) return;
    at += 4 + block.readUInt32BE(at); // its MIME type, then a description
  }
  at += 16; // width, height, depth, colours
  if (at + 4 > block.length) return;
  const end = at + 4 + block.readUInt32BE(at);
  if (end <= block.length && (!tags.cover || block.readUInt32BE(0) === FRONT_COVER)) {
    tags.cover = block.subarray(at + 4, end);
  }
}
