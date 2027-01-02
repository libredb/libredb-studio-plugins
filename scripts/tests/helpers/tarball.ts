/** Tarballs of a test's own making, in the ustar form npm packs, whole or with a header npm would not write. */
import { gzipSync } from "node:zlib";

/** One entry: its ustar header, its bytes and their padding. `type` is ustar's, `0` for a regular file. */
export function tarEntry(name: string, body: string | Uint8Array, type = "0"): Buffer {
  const bytes = Buffer.from(body as Uint8Array);
  const header = Buffer.alloc(512);
  header.write(name, 0, "latin1");
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header.write(type, 156, "latin1");
  header.write("ustar\u000000", 257, "latin1");
  return Buffer.concat([header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}

/** The gzipped tarball of `entries`. */
export function tarballOf(...entries: readonly Buffer[]): Uint8Array {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}
