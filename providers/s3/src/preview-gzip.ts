/**
 * The S3 preview's one gzip layer. Server-only (`node:zlib`). `gunzipSync` throws on a
 * truncated prefix and `maxOutputLength` throws instead of truncating, so the layer is a stream with Z_SYNC_FLUSH,
 * measured to decode a prefix and to stop a 64 MiB bomb within one 64 KiB chunk of the cap on Node and Bun.
 */
import { constants, createGunzip, gunzipSync } from "node:zlib";

export type GunzipResult =
  | {
      readonly bad: false;
      readonly bytes: Uint8Array;
      readonly ended: boolean;
      /** Decoded content follows `bytes`: past the cap, past the stored prefix, or lost to an error. */
      readonly more: boolean;
      /** The decoder failed: the stored gzip data itself is damaged, or something else follows its last member. */
      readonly damaged: boolean;
    }
  | { readonly bad: true };

function join(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

/**
 * True when `stored` is a gzip stream that reaches its end, trailer included, within `produced` decoded bytes. The
 * stream with Z_SYNC_FLUSH ends on a cut input too, so this decodes `stored` once more with `produced` as the output
 * limit, which a cut stream or a missing trailer fails.
 */
function streamComplete(stored: Uint8Array, produced: number): boolean {
  try {
    gunzipSync(stored, { maxOutputLength: Math.max(1, produced) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Decodes the gzip prefix `stored` to at most `cap` bytes. `whole` says `stored` is the entire object; `ended` is true
 * only when the stream ended by itself, its trailer read, within the cap on a whole object (an empty `stored`
 * counts as an empty stream that ended). An error keeps the output pushed
 * before the failing native call as a cut with `ended` false and `damaged` true; that call's own output, under one
 * 64 KiB chunk, is lost, so a damaged object whose good part fits in one chunk reads as `bad`. A prefix that was not
 * read to its end holds padding after the last member, which decodes to nothing, so there `more` is false.
 */
export function gunzipPrefix(stored: Uint8Array, cap: number, whole: boolean): Promise<GunzipResult> {
  return new Promise((resolve) => {
    const gunzip = createGunzip({ finishFlush: constants.Z_SYNC_FLUSH, chunkSize: 65_536 });
    const chunks: Uint8Array[] = [];
    let produced = 0;
    let settled = false;
    const finish = (result: GunzipResult): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      resolve(result);
    };
    const collected = (ended: boolean, more: boolean, damaged = false): GunzipResult => ({
      bad: false,
      bytes: join(chunks, produced).subarray(0, Math.min(cap, produced)),
      ended,
      more,
      damaged,
    });
    gunzip.on("data", (chunk: Uint8Array) => {
      chunks.push(chunk);
      produced += chunk.length;
      if (produced > cap) finish(collected(false, true));
    });
    gunzip.on("end", () => {
      const ended = whole && (stored.length === 0 || streamComplete(stored, produced));
      finish(collected(ended, !whole && gunzip.bytesWritten === stored.length));
    });
    gunzip.on("error", () => finish(produced === 0 ? { bad: true } : collected(false, true, true)));
    gunzip.end(stored);
  });
}
