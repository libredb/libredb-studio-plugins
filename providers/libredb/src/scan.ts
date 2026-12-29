import type { Transaction } from "@libredb/libredb";

/** A key as the lenses read it: a U+FEFF in front of it is a part of it. */
const KEY_TEXT = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Give the memory of a copy that the kernel handed out back at once. V8 lets such copies lie: at 150 MB of values of
 * 100 KB, ten looks left 50 MB of them in a bare Node process, and five left 220 MiB in Studio's, where the sixth ended
 * a container of 512 MiB. What has no more than 64 bytes lies in the heap.
 */
function giveBack(copy: Uint8Array): void {
  if (copy.length > 64) (copy.buffer as ArrayBuffer).transfer(0);
}

/**
 * The entries from `start` up to `end`, one at a time, each value good until the next one is asked for. The key-value
 * lens makes a text of every value of a range before it hands out the first: a second copy of the store, in the heap.
 */
export function* entriesOf(
  tx: Transaction,
  start: Uint8Array,
  end: Uint8Array,
): Generator<{ readonly key: string; readonly value: Uint8Array }> {
  for (const { key, value } of tx.getRange(start, end)) {
    try {
      yield { key: KEY_TEXT.decode(key), value };
    } finally {
      giveBack(value);
    }
  }
}
