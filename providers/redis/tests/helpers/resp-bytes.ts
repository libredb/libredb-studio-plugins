/** Replies as a server writes them in RESP2, and random ones, for the tests of the package's own reader. */

/** A reply by its parts: a text, `{ line }` a line as it stands, nil, or a list. */
export type RespPart = string | Buffer | null | { readonly line: string } | readonly RespPart[];

export function respBytes(reply: RespPart): Buffer {
  if (reply === null) return Buffer.from("$-1\r\n");
  if (typeof reply === "string") return respBytes(Buffer.from(reply));
  if (Buffer.isBuffer(reply)) return Buffer.concat([Buffer.from(`$${reply.length}\r\n`), reply, Buffer.from("\r\n")]);
  if ("line" in reply) return Buffer.from(`${reply.line}\r\n`);
  return Buffer.concat([Buffer.from(`*${reply.length}\r\n`), ...reply.map(respBytes)]);
}

/** Numbers from 0 to below 1 that are the same on every run for one `seed` (mulberry32). */
export function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A random reply, no deeper than `depth` lists. */
export function randomReply(random: () => number, depth = 4): RespPart {
  const kind = Math.floor(random() * (depth > 0 ? 8 : 6));
  if (kind === 0) return null;
  if (kind === 1) return { line: random() < 0.2 ? "*-1" : `:${Math.floor((random() - 0.5) * 2 ** 40)}` };
  if (kind === 2) return { line: `+${"status ".repeat(Math.floor(random() * 4))}` };
  if (kind === 3) return { line: `-ERR ${Math.floor(random() * 1000)} d\u00e9` };
  if (kind < 6) {
    const text = Buffer.alloc(Math.floor(random() * 40));
    for (let at = 0; at < text.length; at += 1)
      text[at] = "\r\n$*:+-0\u0000\u00ffab".charCodeAt(Math.floor(random() * 12));
    return text;
  }
  return Array.from({ length: Math.floor(random() * 5) }, () => randomReply(random, depth - 1));
}
