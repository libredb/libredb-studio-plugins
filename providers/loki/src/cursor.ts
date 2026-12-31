/**
 * Where a read of lines goes on. The server reads by time and knows no other place, and many lines can share one
 * nanosecond. So the next request begins at the nanosecond of the last line that was read, that one included, and what
 * was read there is taken out of its answer again: each line by its text and all its labels, as often as it was read.
 *
 * What is remembered of a line is a digest, so the memory of thousands of long lines stays small.
 */
import { createHash } from "node:crypto";
import type { Direction } from "./range-line";

/** Labels by name, sorted. */
export type Labels = readonly (readonly [name: string, value: string])[];

const NANOSECOND = BigInt(1);

export interface LineRow {
  readonly ns: bigint;
  readonly line: string;
  /** Those of its stream, of the line itself and of a parser together, as the server answers them. */
  readonly labels: Labels;
}

export interface Cursor {
  /** The window of the next request: `start` is inside, `end` is not. */
  readonly start: bigint;
  readonly end: bigint;
  /** How often each line at the window's edge was read, by its digest. */
  readonly seen: ReadonlyMap<string, number>;
}

function digestOf({ line, labels }: LineRow): string {
  return createHash("sha256")
    .update(JSON.stringify([line, labels]))
    .digest("base64");
}

/** The nanosecond a cursor with lines it has seen goes on at. */
export const edgeOf = ({ start, end }: Cursor, direction: Direction): bigint =>
  direction === "backward" ? end - NANOSECOND : start;

/** How many lines the next answer holds that were read before. */
export function seenCount({ seen }: Cursor): number {
  let count = 0;
  for (const times of seen.values()) count += times;
  return count;
}

/** The cursor behind `rows`, which were read from `cursor` on. */
export function advanced(cursor: Cursor, rows: readonly LineRow[], direction: Direction): Cursor {
  const last = rows.at(-1);
  if (last === undefined) return cursor;
  const seen = new Map(last.ns === edgeOf(cursor, direction) ? cursor.seen : []);
  for (const row of rows) {
    if (row.ns !== last.ns) continue;
    const digest = digestOf(row);
    seen.set(digest, (seen.get(digest) ?? 0) + 1);
  }
  return direction === "backward"
    ? { start: cursor.start, end: last.ns + NANOSECOND, seen }
    : { start: last.ns, end: cursor.end, seen };
}

/** The rows of an answer that were not read before. */
export function unseen(rows: readonly LineRow[], cursor: Cursor, direction: Direction): readonly LineRow[] {
  if (cursor.seen.size === 0) return rows;
  const edge = edgeOf(cursor, direction);
  const left = new Map(cursor.seen);
  return rows.filter((row) => {
    if (row.ns !== edge) return true;
    const digest = digestOf(row);
    const times = left.get(digest) ?? 0;
    if (times > 0) left.set(digest, times - 1);
    return times === 0;
  });
}

/** The cursor behind the nanosecond it stands at, whatever was not read there. */
export function behindEdge(cursor: Cursor, direction: Direction): Cursor {
  const edge = edgeOf(cursor, direction);
  return direction === "backward"
    ? { start: cursor.start, end: edge, seen: new Map() }
    : { start: edge + NANOSECOND, end: cursor.end, seen: new Map() };
}
