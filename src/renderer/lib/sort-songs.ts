/** Library order. Ties fall through, so an artist's songs stay grouped by album. */

import type { LibrarySort, SongMeta } from "../../shared/types.js";

const THEN: Record<Exclude<LibrarySort["by"], "added">, ("title" | "artist" | "album")[]> = {
  title: ["title", "artist"],
  artist: ["artist", "album", "title"],
  album: ["album", "title"],
};

const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
/** "The Killers" belongs under K, as in any record shop. */
const key = (text: string): string => text.replace(/^the\s+/i, "");

export function sortSongs(songs: SongMeta[], { by, descending }: LibrarySort): SongMeta[] {
  const way = descending ? -1 : 1;
  if (by === "added") return [...songs].sort((a, b) => way * (a.createdAt - b.createdAt));
  return [...songs].sort((a, b) => {
    for (const field of THEN[by]) {
      const [x, y] = [a[field], b[field]];
      // Unknown goes last either way up: it's never what someone is looking for.
      if (!x || !y) {
        if (x || y) return x ? -1 : 1;
        continue;
      }
      // Only the clicked column flips; within an artist, albums still run A to Z.
      const order = compare(key(x), key(y)) * (field === by ? way : 1);
      if (order !== 0) return order;
    }
    return b.createdAt - a.createdAt;
  });
}
