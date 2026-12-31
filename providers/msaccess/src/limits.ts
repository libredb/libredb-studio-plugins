/** The package's limits, all in one place. The document and the sentences of errors.ts state the same numbers. */
export interface Limits {
  /** The heap of one reader, in MiB. */
  readonly heapMiB: number;
  /**
   * The resident memory of one reader, in MiB, since buffers and long texts are outside its heap. The most a read of a
   * sound file took was 261 MiB, for twelve rows with a binary value of 11 MiB each.
   */
  readonly residentMiB: number;
  /** The readers that run at once in the whole process. */
  readonly readers: number;
  /** The time of a read or a count. */
  readonly readMs: number;
  /** The time of anything else: an open, the tree, a source, the overview. */
  readonly lookMs: number;
}

export const LIMITS: Limits = Object.freeze({
  heapMiB: 128,
  residentMiB: 512,
  readers: 2,
  readMs: 60_000,
  lookMs: 15_000,
});

const MIB = 1024 * 1024;

/** One row, as JSON. */
export const ROW_BYTES = 16 * MIB;
/** One answer of a read is full at the first of the two. */
export const ANSWER_ROWS = 500;
export const ANSWER_BYTES = 256 * 1024;
/** One line of a reader. The largest is a full answer and one row of the largest size behind it. */
export const LINE_BYTES = 24 * MIB;
/** All descriptions of one call. */
export const DESCRIPTIONS_BYTES = 8 * MIB;
export const LISTED_TABLES = 10_000;
/** The editor's text. */
export const REQUEST_BYTES = 256 * 1024;
