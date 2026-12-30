import type { Kv, Transaction } from "@libredb/libredb";
import type { LibreDBReadCommand } from "./command";

const TEXT = new TextDecoder("utf-8", { ignoreBOM: true });

/** A key or a value as the lenses read it: a U+FEFF in front of it is a part of it. */
export const textOf = (bytes: Uint8Array): string => TEXT.decode(bytes);

/**
 * Give the memory of a copy that the kernel handed out back at once. V8 lets such copies lie: at 150 MB of values of
 * 100 KB, ten looks left 50 MB of them in a bare Node process, and five left 220 MiB in Studio's, where the sixth ended
 * a container of 512 MiB. What has no more than 64 bytes lies in the heap.
 */
function giveBack(copy: Uint8Array): void {
  if (copy.length > 64) (copy.buffer as ArrayBuffer).transfer(0);
}

/** The keys of a scan: from `start` up to `end`, which is not one of them. */
export interface KeyRange {
  readonly start: Uint8Array;
  readonly end: Uint8Array;
}

/**
 * The keys that `command` reads. The lens is asked for them first, so that it refuses what it cannot read in its own
 * words; it reads nothing before it is asked for a row.
 */
export function rangeOf(store: Kv, command: Exclude<LibreDBReadCommand, { readonly verb: "get" }>): KeyRange {
  if (command.verb === "range") {
    store.range(command.start, command.end);
    return { start: Buffer.from(command.start), end: Buffer.from(command.end) };
  }
  store.prefix(command.prefix);
  const end = Buffer.from(command.prefix);
  end[end.length - 1] += 1; // no byte of UTF-8 is 0xFF
  return { start: Buffer.from(command.prefix), end };
}

/** How many bytes the value of `key` has, 0 where there is none. */
export function sizeOf(tx: Transaction, key: string): number {
  const value = tx.get(Buffer.from(key));
  if (value === undefined) return 0;
  const { length } = value;
  giveBack(value);
  return length;
}

/** The first key behind `key`. */
export const behind = (key: Uint8Array): Uint8Array => Buffer.concat([key, Uint8Array.of(0)]);

/**
 * The entries from `start` up to `end`, one at a time, each value good until the next one is asked for. The key-value
 * lens makes a text of every value of a range before it hands out the first: a second copy of the store, in the heap.
 */
export function* entriesOf(
  tx: Transaction,
  start: Uint8Array,
  end: Uint8Array,
): Generator<{ readonly key: string; readonly bytes: Uint8Array; readonly value: Uint8Array }> {
  for (const { key, value } of tx.getRange(start, end)) {
    try {
      yield { key: textOf(key), bytes: key, value };
    } finally {
      giveBack(value);
    }
  }
}
