/**
 * How a read goes on after a part of it. The server pages by a number of records alone, in the order they were added,
 * so a record deleted before the place would make a plain offset pass over another one that is still there.
 *
 * Each part therefore asks once more for the record before its place, the one read last. Where another record stands
 * there, the ids around the place are compared with those that were read: up to the first that was not read, all were,
 * and the read goes on there. Where no record that was read is left to tell the place, the read ends with an error.
 */
import type { JsonObject } from "./answer";
import type { Send } from "./client";
import { ChromadbError } from "./errors";
import { idsOf, recordsOfGet, type Row } from "./rows";
import type { Place } from "./writes";

/** A place in the records of a read, by which the next part is asked for. */
export interface Point {
  /** The server's number of the next record. */
  readonly offset: number;
  /** The ids of the records before it, in their order, the last ones alone. */
  readonly before: readonly string[];
}

export interface Reading {
  readonly send: Send;
  readonly place: Place;
  /** What chooses the records, and what is asked of each. */
  readonly filter: JsonObject;
  readonly include: ReadonlySet<string>;
  /** The records the text leaves out before the first one. */
  readonly first: number;
}

export interface Part {
  /** The records of the part that were not read before. */
  readonly rows: readonly Row[];
  /** Where the next part starts, undefined at the end. */
  readonly next: Point | undefined;
  readonly leftOut: number;
  /** About what the part takes in memory. */
  readonly weight: number;
}

/** How far back the ids are compared, `LOOKED_AT` with each request. */
const LOOK_BACK = 1_500;
const LOOKED_AT = 300;
/** The ids kept: all of those looked at, and some more, as records may enter a filter before the place. */
const KEPT = LOOK_BACK + 250;
const TRIES = 5;
const LOST = "Records were deleted or moved faster than this read can follow. Run it again, or read by ids or a where.";

const lost = () => new ChromadbError("query", LOST);

export const firstPoint = (first: number): Point => ({ offset: first, before: [] });

/**
 * How many of `ids`, which start at `start`, stand before the place: those that were read, up to the first that was
 * not. Undefined where `ids` do not say, since records before them may be unread as well.
 */
function endOfRead(ids: readonly string[], read: ReadonlySet<string>, start: number, first: number) {
  // Records the text leaves out may stand here too, and were never read: they end where the first that was read stands.
  const from = start < first ? ids.findIndex((id) => read.has(id)) : 0;
  let end = from;
  while (end < ids.length && read.has(ids[end] as string)) end += 1;
  // From the very first record on nothing can be passed over.
  return end > from || (start === 0 && first === 0) ? { from, end } : undefined;
}

/** The point behind the records that were read, as the server numbers them now. */
async function foundAgain({ send, place, filter, first }: Reading, { offset, before }: Point): Promise<Point> {
  const read = new Set(before);
  // The nearest ids first: the fewer requests this takes, the less can change meanwhile.
  for (let stop = offset; stop > Math.max(0, offset - LOOK_BACK); stop -= LOOKED_AT) {
    const start = Math.max(0, stop - LOOKED_AT);
    const limit = stop - start;
    const body = JSON.stringify({ ...filter, include: [], limit, offset: start });
    // oxlint-disable-next-line no-await-in-loop -- further back is asked for only where this did not tell.
    const ids = idsOf((await send({ route: "get", ...place, body })).body, limit);
    const found = endOfRead(ids, read, start, first);
    if (found !== undefined) {
      const passed = ids.slice(found.from, found.end);
      const again = new Set(passed);
      return { offset: start + found.end, before: [...before.filter((id) => !again.has(id)), ...passed] };
    }
  }
  throw lost();
}

/** The at most `count` records from `point` on. */
export async function readPart(reading: Reading, point: Point, count: number): Promise<Part> {
  const { send, place, filter, include } = reading;
  let at = point;
  for (let tried = 0; ; tried += 1) {
    const { offset, before } = at;
    const last = before.at(-1);
    const overlap = offset > 0 && last !== undefined ? 1 : 0;
    const limit = count + overlap;
    const body = JSON.stringify({ ...filter, include: [...include], limit, offset: offset - overlap });
    // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after its place has moved.
    const answer = await send({ route: "get", ...place, body });
    const { ids, rows, leftOut } = recordsOfGet(answer.body, include, limit);
    if (overlap === 0 || ids[0] === last) {
      const read = new Set(before);
      const next = { offset: offset - overlap + ids.length, before: [...before, ...ids.slice(overlap)].slice(-KEPT) };
      return {
        rows: rows.filter((_, row) => row >= overlap && !read.has(ids[row] as string)),
        next: ids.length < limit ? undefined : next,
        leftOut,
        weight: answer.weight,
      };
    }
    if (tried === TRIES) throw lost();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    at = await foundAgain(reading, at);
  }
}
