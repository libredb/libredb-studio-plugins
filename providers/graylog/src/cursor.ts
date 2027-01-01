/**
 * Where a read of messages goes on. The server orders them by time and then by the message's own id, but begins an
 * answer at a time alone, and many messages can share one millisecond. So the next request begins at the millisecond
 * of the last message that was read, and passes over what was read there by its number.
 */
import type { Direction } from "./range-line";

export interface MessageRow {
  readonly ms: number;
  /** The index and the id: a message that is stored in two index sets is answered from each, under one id. */
  readonly key: string;
  readonly fields: ReadonlyMap<string, unknown>;
}

export interface Cursor {
  /** The window of the next request, in milliseconds: `start` is inside, `end` is not. */
  readonly start: number;
  readonly end: number;
  /** The keys of what was read at the window's edge, in the order it was answered in. */
  readonly seen: readonly string[];
}

/** The millisecond a cursor with messages it has seen goes on at. */
export const edgeOf = ({ start, end }: Cursor, direction: Direction): number =>
  direction === "backward" ? end - 1 : start;

/** The cursor behind `rows`, which were read from `cursor` on. */
export function advanced(cursor: Cursor, rows: readonly MessageRow[], direction: Direction): Cursor {
  const last = rows.at(-1);
  if (last === undefined) return cursor;
  const before = last.ms === edgeOf(cursor, direction) ? cursor.seen : [];
  const seen = [...before, ...rows.filter(({ ms }) => ms === last.ms).map(({ key }) => key)];
  return direction === "backward"
    ? { start: cursor.start, end: last.ms + 1, seen }
    : { start: last.ms, end: cursor.end, seen };
}

/** The cursor behind the millisecond it stands at, whatever was not read there. */
export function behindEdge(cursor: Cursor, direction: Direction): Cursor {
  const edge = edgeOf(cursor, direction);
  return direction === "backward"
    ? { start: cursor.start, end: edge, seen: [] }
    : { start: edge + 1, end: cursor.end, seen: [] };
}
