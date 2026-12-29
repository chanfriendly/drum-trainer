/** Write a `.sng` container, so tests never need someone else's song. */
export function buildSng(
  metadata: Record<string, string>,
  files: { name: string; data: Uint8Array }[],
  offsets: "file" | "data" = "file",
): Uint8Array {
  const enc = new TextEncoder();
  const u64 = (n: number) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
    return b;
  };
  const i32 = (n: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, n, true);
    return b;
  };
  const join = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  const mask = Uint8Array.from({ length: 16 }, (_, i) => (i * 37 + 11) & 255);
  const pairs = Object.entries(metadata).flatMap(([k, v]) => {
    const [key, value] = [enc.encode(k), enc.encode(v)];
    return [i32(key.length), key, i32(value.length), value];
  });
  const meta = join([u64(Object.keys(metadata).length), ...pairs]);
  const names = files.map((f) => enc.encode(f.name));
  const indexSize = 8 + names.reduce((s, n) => s + 1 + n.length + 16, 0);

  let offset = offsets === "data" ? 0 : 6 + 4 + 16 + 8 + meta.length + 8 + indexSize + 8;
  const index: Uint8Array[] = [u64(files.length)];
  files.forEach((f, i) => {
    index.push(Uint8Array.of(names[i].length), names[i], u64(f.data.length), u64(offset));
    offset += f.data.length;
  });
  const body = files.map((f) => f.data.map((b, i) => b ^ mask[i & 15] ^ (i & 255)));
  return join([
    enc.encode("SNGPKG"),
    i32(1),
    mask,
    u64(meta.length),
    meta,
    u64(indexSize),
    ...index,
    u64(body.reduce((s, b) => s + b.length, 0)),
    ...body,
  ]);
}
