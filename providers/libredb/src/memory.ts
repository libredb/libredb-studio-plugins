/**
 * What a store may take of the server's memory: the check every open of this package goes through.
 *
 * LibreDB keeps every record in memory, and this package opens it in Studio's own process. A heap that runs out ends
 * that process for everybody who uses it, and no code can catch it: under the 384 MB heap of Studio's image, opening a
 * file of 100 MB with 741,000 short records did. So the log is looked at when the kernel reads it, before the kernel
 * builds anything from it, and a store that needs more than is left for it is refused with what it needs.
 *
 * WHAT A STORE NEEDS, measured with @libredb/libredb 0.3.0 under Node 22, 24 and 26: about 480 bytes of the heap for
 * each record, whatever its size, for the objects around its key and its value, and the bytes of each of the two that
 * has no more than 64, which V8 keeps in the heap as well. That is about 600 at the most, and every record is reckoned at it.
 * Beside the heap the keys and values themselves, about the size of the file, and while the store opens the file as it
 * was read as well.
 *
 * WHAT IS LEFT FOR IT: half of the heap's limit and half of the memory the process may use, less what the stores that
 * are open already took. The other half is Studio's. How large a file that allows depends on its records, so the size
 * alone decides only what is certain, that a file the memory cannot hold twice is not read at all.
 */
import { hash } from "node:crypto";
import * as os from "node:os";
import { getHeapStatistics } from "node:v8";
import type { FileSystem } from "@libredb/libredb";
import { formatBytes } from "@libredb/provider-sdk/values";
import { LibreDBConnectionError } from "./errors";

/** The most heap a record takes. */
const RECORD_HEAP_BYTES = 600;

/** The most a JavaScript `Set` holds. */
const SET_MAX = 2 ** 24;

/** What the process may use. */
export interface ServerMemory {
  /**
   * V8's limit for the heap, which `--max-old-space-size` moves. It counts the young generation too, where no record
   * stays: 24 MB of it as every launcher of Studio starts Node, up to 192 MB by Node's own default.
   */
  readonly heap: number;
  /** The machine's memory, or the container's limit where there is one. */
  readonly total: number;
}

/** This process's own. Bun, which runs the package's tests, gives its heap no limit. */
function serverMemory(): ServerMemory {
  return {
    heap: process.versions.bun === undefined ? getHeapStatistics().heap_size_limit : Infinity,
    // Where nothing limits the process, the answer is 0 or more than any machine has.
    total: Math.min(os.totalmem(), process.constrainedMemory() || Infinity),
  };
}

/** What the stores that are open took, in every session of this process. */
const taken = { heap: 0, total: 0 };

/** A key as the count remembers it: its text, or from 64 bytes on its SHA-256, so that long keys never fill the heap. */
function nameOf(bytes: Buffer, start: number, end: number): string {
  return end - start < 64 ? bytes.toString("latin1", start, end) : hash("sha256", bytes.subarray(start, end), "hex");
}

/**
 * The most records the kernel holds at one time while it replays `log`: exact up to `enough`, and from there on
 * reckoned from the part of the log it took to find so many.
 *
 * A key that is written again stays one record and a deleted one is gone, so the size of a log says little: the kernel
 * never shortens it by itself. Each commit is a header and its changes one after the other, a set as a 1, the key's
 * length, the key, the value's length and the value, a delete as a 0, the key's length and the key. Bytes that do not
 * read this way are passed over, since the kernel, which reads them next, refuses the file or drops them in its own
 * words.
 */
export function liveRecords(log: Uint8Array, enough: number): number {
  const bytes = Buffer.from(log.buffer, log.byteOffset, log.byteLength);
  // In front of the first commit "LRDB", the format's version and two reserved bytes; in front of each commit its
  // length and two checksums. A file of LibreDB 0.1 has no header, and one checksum.
  const legacy = bytes.toString("latin1", 0, 4) !== "LRDB";
  const header = legacy ? 8 : 12;
  let commit = legacy ? 0 : 8;
  const live = new Set<string>();
  let most = 0;
  while (commit + header <= bytes.length) {
    let at = commit + header;
    const end = at + bytes.readUInt32BE(commit);
    if (end > bytes.length) break; // cut short by a crash
    while (at + 5 <= end) {
      const sets = bytes[at] === 1;
      const keyEnd = at + 5 + bytes.readUInt32BE(at + 1);
      if (keyEnd + (sets ? 4 : 0) > end) break;
      const key = nameOf(bytes, at + 5, keyEnd);
      if (sets) live.add(key);
      else live.delete(key);
      at = sets ? keyEnd + 4 + bytes.readUInt32BE(keyEnd) : keyEnd;
      most = Math.max(most, live.size);
      if (most >= enough) return Math.ceil((most * bytes.length) / Math.min(at, end));
    }
    commit = end;
  }
  return most;
}

/** Refuse what needs more than is `left`, in one sentence each for what it is, what it needs and what helps. */
function assertRoom(what: string, need: number, left: number, remedy: string): void {
  if (need <= left) return;
  throw new LibreDBConnectionError(
    `${what}. That takes about ${formatBytes(need)}, and this server has ${formatBytes(left)} left for LibreDB files. ${remedy}`,
  );
}

/** `fs`, with every store opened through it held to what is left of `limit`, and its share given back at its close. */
export function withinMemory(fs: FileSystem, limit: ServerMemory = serverMemory()): FileSystem {
  return {
    ...fs,
    open(path) {
      const file = fs.open(path);
      let heap = 0;
      let total = 0;
      return {
        ...file,
        // The kernel reads its log once, whole, when it opens it.
        read(offset, length) {
          const heapLeft = Math.max(0, limit.heap / 2 - taken.heap);
          const totalLeft = Math.max(0, limit.total / 2 - taken.total);
          const assertTotal = (need: number): void =>
            assertRoom(
              `${path} is ${formatBytes(length)}, and LibreDB keeps the whole file in memory`,
              need,
              totalLeft,
              `The operator makes room by giving Studio ${formatBytes(2 * (need + taken.total))} of memory, in a container by its limit.`,
            );
          assertTotal(2 * length);
          const log = file.read(offset, length);
          const records = liveRecords(log, Math.min(Math.floor(heapLeft / RECORD_HEAP_BYTES) + 1, SET_MAX));
          const needed = records * RECORD_HEAP_BYTES;
          assertRoom(
            `${path} holds about ${records.toLocaleString("en-US")} records, and LibreDB keeps every one of them in memory`,
            needed,
            heapLeft,
            `The operator makes room by starting Studio with --max-old-space-size=${Math.ceil((2 * (needed + taken.heap)) / 2 ** 20)} in NODE_OPTIONS.`,
          );
          assertTotal(2 * length + needed);
          const kept = length + needed; // the log itself goes once the kernel has built the store from it
          heap += needed;
          total += kept;
          taken.heap += needed;
          taken.total += kept;
          return log;
        },
        close() {
          taken.heap -= heap;
          taken.total -= total;
          heap = 0;
          total = 0;
          file.close();
        },
      };
    },
  };
}
