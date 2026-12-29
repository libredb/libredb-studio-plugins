/**
 * What a store may take of the server's memory: the check every open of this package goes through.
 *
 * LibreDB keeps every record in memory, and this package opens it in Studio's own process. A heap that runs out ends
 * that process for everybody who uses it, and no code can catch it: under a heap of 384 MB, opening a file of 37 MB
 * with 1,100,000 short records did. So the log is walked once before the kernel sees it, and a store that needs more
 * than is left for it is refused with what it needs.
 *
 * WHAT A STORE NEEDS, measured with @libredb/libredb 0.4.0 under Node 24 and 26: 480 to 520 bytes of the heap for each
 * record, whatever its size, for the objects around its key and its value, and the bytes of each of the two that has
 * no more than 64, which V8 keeps in the heap as well: 612 with both at 64. Every record is reckoned at 600. Beside
 * the heap each longer key and value, with about 200 bytes that V8 and the allocator add to it. While the store opens,
 * two things more: the piece of the log the kernel reads and the one before it, 4 MiB each or a longer commit whole,
 * and what the log holds of values that are written over by now, of which V8 lets up to 128 MiB lie before it collects
 * them.
 *
 * WHAT IS LEFT FOR IT: half of the heap's limit and half of the memory the process may use, less what the stores that
 * are open already took. The other half is Studio's. The size of a file decides nothing: the log of a store that is
 * written over and over is many times what is live in it.
 */
import { createHash, hash } from "node:crypto";
import * as os from "node:os";
import { getHeapStatistics } from "node:v8";
import type { FileSystem, WalFile } from "@libredb/libredb";
import { formatBytes } from "@libredb/provider-sdk/values";
import { LibreDBConnectionError } from "./errors";

/** The most heap a record takes. */
const RECORD_HEAP_BYTES = 600;

/** The most a JavaScript `Map` holds. */
const MAP_MAX = 2 ** 24;

/** The longest key or value V8 keeps in the heap, and what a longer one takes beside its bytes. */
const IN_HEAP = 64;
const OUTSIDE_OVERHEAD = 200;

/** How much memory outside the heap V8 lets lie before it collects it. */
const UNCOLLECTED_MAX = 2 ** 27;

/** How much of its log the kernel reads at a time; only a longer commit is read in one piece. */
const PIECE = 2 ** 22;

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

/** What the kernel has to hold of a log: its records, what they take outside the heap, and the longest commit. */
export interface LogNeed {
  readonly records: number;
  readonly outside: number;
  readonly commit: number;
  /** The share of the log that was walked: 1, or less where the walk had found too much and the rest is reckoned. */
  readonly share: number;
}

/** What a key or a value of `length` bytes takes outside the heap. */
const outsideOf = (length: number): number => (length > IN_HEAP ? length + OUTSIDE_OVERHEAD : 0);

/**
 * The most the kernel holds at one time while it replays the log behind `file`: exact up to `enough`, and once there is
 * more than that of either, reckoned from the part of the log it took to find so much.
 *
 * A key that is written again stays one record and a deleted one is gone, so the size of a log says little: the kernel
 * never shortens it by itself. Each commit is a header and its changes one after the other, a set as a 1, the key's
 * length, the key, the value's length and the value, a delete as a 0, the key's length and the key. The values are
 * stepped over. Bytes that do not read this way are passed over, and a read that comes back short ends the walk, since
 * the kernel, which reads them next, refuses the file or drops them in its own words.
 */
export function needOf(file: Pick<WalFile, "size" | "read">, enough: Pick<LogNeed, "records" | "outside">): LogNeed {
  const size = file.size();
  let start = 0;
  let piece: Buffer = Buffer.alloc(0);
  // The `length` bytes at `offset`, good until the next call, or undefined where the file has not got them.
  const bytesAt = (offset: number, length: number): Buffer | undefined => {
    if (offset + length > size) return undefined;
    if (offset < start || offset + length > start + piece.length) {
      const read = file.read(offset, Math.min(Math.max(length, PIECE), size - offset));
      piece = Buffer.from(read.buffer, read.byteOffset, read.length);
      start = offset;
      if (piece.length < length) return undefined;
    }
    return piece.subarray(offset - start, offset - start + length);
  };
  // A key as the count remembers it: its text, or from 64 bytes on its SHA-256, so that long keys never fill the heap.
  // One of any length is read a piece at a time: two that each fit could end the process together.
  const nameAt = (offset: number, length: number): string | undefined => {
    if (length < 64) return bytesAt(offset, length)?.toString("latin1");
    if (length <= PIECE) {
      const bytes = bytesAt(offset, length);
      return bytes && hash("sha256", bytes, "hex");
    }
    const sum = createHash("sha256");
    for (let at = offset; at < offset + length; at += PIECE) {
      const part = bytesAt(at, Math.min(PIECE, offset + length - at));
      if (part === undefined) return undefined;
      sum.update(part);
    }
    return sum.digest("hex");
  };
  // In front of the first commit "LRDB", the format's version and two reserved bytes; in front of each commit its
  // length and two checksums. A file of LibreDB 0.1 has no header, and one checksum.
  const legacy = bytesAt(0, 4)?.toString("latin1") !== "LRDB";
  const header = legacy ? 8 : 12;
  const live = new Map<string, number>();
  const most = { records: 0, outside: 0, commit: 0, share: 1 };
  let outside = 0;
  for (let commit = legacy ? 0 : 8, end = 0; ; commit = end) {
    const length = bytesAt(commit, header)?.readUInt32BE(0);
    if (length === undefined) return most;
    let at = commit + header;
    end = at + length;
    if (end > size) return most; // cut short by a crash
    if (commit === 0 && length === 0) return most; // zeros: LibreDB 0.1 never began a file with an empty commit
    most.commit = Math.max(most.commit, length);
    while (at + 5 <= end) {
      const change = bytesAt(at, 5);
      if (change === undefined) return most;
      const sets = change[0] === 1;
      const keyLength = change.readUInt32BE(1);
      const keyEnd = at + 5 + keyLength;
      if (keyEnd + (sets ? 4 : 0) > end) break;
      const name = nameAt(at + 5, keyLength);
      const valueLength = sets ? bytesAt(keyEnd, 4)?.readUInt32BE(0) : 0;
      if (name === undefined || valueLength === undefined) return most;
      at = keyEnd + (sets ? 4 + valueLength : 0);
      if (at > end) break;
      outside -= live.get(name) ?? 0;
      if (sets) {
        const both = outsideOf(keyLength) + outsideOf(valueLength);
        live.set(name, both);
        outside += both;
      } else {
        live.delete(name);
      }
      most.records = Math.max(most.records, live.size);
      most.outside = Math.max(most.outside, outside);
      if (most.records > enough.records || most.outside > enough.outside) {
        // More than enough up to here, and the rest of the log is taken to be like the part in front of it.
        const whole = size / at;
        return {
          ...most,
          records: Math.ceil(most.records * whole),
          outside: Math.ceil(most.outside * whole),
          share: at / size,
        };
      }
    }
  }
}

/** Refuse what needs more than is `left`, in one sentence each for what it is, what it needs and what helps. */
function assertRoom(what: string, need: number, left: number, remedy: string): void {
  if (need <= left) return;
  throw new LibreDBConnectionError(
    `${what}. That takes about ${formatBytes(need)}, and this server has ${formatBytes(left)} left for LibreDB files. ${remedy}`,
  );
}

/** Take the share of the store behind `file` from what is left of `limit`, or refuse it. Answers its return. */
function take(path: string, file: WalFile, limit: ServerMemory): () => void {
  const heapLeft = Math.max(0, limit.heap / 2 - taken.heap);
  const totalLeft = Math.max(0, limit.total / 2 - taken.total);
  const { records, outside, commit, share } = needOf(file, {
    records: Math.min(Math.floor(heapLeft / RECORD_HEAP_BYTES), MAP_MAX - 1),
    outside: totalLeft,
  });
  const heap = records * RECORD_HEAP_BYTES;
  const percent = Math.floor(share * 100);
  const reckoned =
    share < 1
      ? ` That is reckoned from ${percent < 1 ? "less than 1%" : `the first ${percent}%`} of the file; where the rest writes the same records again, less is enough.`
      : "";
  const what = `${path} holds about ${records.toLocaleString("en-US")} records, and LibreDB keeps every one of them in memory`;
  assertRoom(
    what,
    heap,
    heapLeft,
    `The operator makes room by starting Studio with --max-old-space-size=${Math.ceil((2 * (heap + taken.heap)) / 2 ** 20)} in NODE_OPTIONS.${reckoned}`,
  );
  const size = file.size();
  const kept = heap + outside;
  const pieces = Math.min(size, PIECE) + Math.min(size, Math.max(PIECE, commit));
  const opening = kept + pieces + Math.max(0, Math.min(size - outside, UNCOLLECTED_MAX));
  assertRoom(
    what,
    opening,
    totalLeft,
    `The operator makes room by giving Studio ${formatBytes(2 * (opening + taken.total))} of memory, in a container by its limit.${reckoned}`,
  );
  taken.heap += heap;
  taken.total += kept;
  return () => {
    taken.heap -= heap;
    taken.total -= kept;
  };
}

/** `fs`, with every store opened through it held to what is left of `limit`, and its share given back at its close. */
export function withinMemory(fs: FileSystem, limit: ServerMemory = serverMemory()): FileSystem {
  return {
    ...fs,
    open(path) {
      const file = fs.open(path);
      let giveBack: () => void;
      try {
        giveBack = take(path, file, limit);
      } catch (error) {
        file.close(); // the kernel closes only a file it was handed
        throw error;
      }
      return {
        ...file,
        close() {
          giveBack();
          file.close();
        },
      };
    },
  };
}
