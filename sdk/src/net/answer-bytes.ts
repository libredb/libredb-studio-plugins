/**
 * The bytes of an answer, or of the rest of one, that is read whole, kept in memory in proportion to them however small
 * its parts are.
 *
 * A part costs an object beside its bytes, which a small one is far smaller than, so small parts are copied one behind
 * the other into blocks. A larger part is kept as it came: copying those too, into one buffer that doubles, made a
 * large answer slower and its peak higher.
 */

/** A part of fewer bytes than this is copied into a block. */
const SMALL_PART_BYTES = 1024;
/** The size of a block, so at most a sixteenth of one is left empty by a small part that no longer fits. */
const BLOCK_BYTES = 16 * SMALL_PART_BYTES;

export interface AnswerBytes {
  /** Keeps `part` behind what came before. */
  add(part: Buffer): void;
  /** Everything kept so far, as one buffer of its own. */
  bytes(): Buffer;
}

export function answerBytes(): AnswerBytes {
  const parts: Buffer[] = [];
  let block = Buffer.alloc(0);
  /** Where the small parts begin that are in the block and not in `parts` yet, and where the next one goes. */
  let start = 0;
  let end = 0;
  const seal = (): void => {
    if (end > start) parts.push(block.subarray(start, end));
    start = end;
  };
  return {
    add(part) {
      if (part.length >= SMALL_PART_BYTES) {
        // The block stays in use behind it, so small parts between large ones take no block each.
        seal();
        parts.push(part);
        return;
      }
      if (end + part.length > block.length) {
        seal();
        block = Buffer.allocUnsafe(BLOCK_BYTES);
        start = 0;
        end = 0;
      }
      part.copy(block, end);
      end += part.length;
    },
    bytes() {
      seal();
      return Buffer.concat(parts);
    },
  };
}
