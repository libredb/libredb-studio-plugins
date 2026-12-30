/**
 * How a read goes on after a part of it. The server pages by a number of records alone, in the order they were added,
 * so a record deleted before the place would make a plain offset pass over another one that is still there.
 *
 * Each part after the first is therefore followed by a look at the ids of the records before its place and at it. The
 * part stands where one of its records is found there with nothing but read ones before it: whatever stood before that
 * record as the part was read stands before it still. Else the part is asked for again behind those that were read.
 *
 * What was read and stayed comes first on the server, then what was not read, then what was deleted and added again. So
 * a look that begins at a record that was read passes over nothing, as long as it reaches back to those that stayed:
 * fewer than 299 of the records that were read are deleted since the part before. Past that the read ends with an error
 * where the look begins at a record that was not read or answers none, and may leave records out where 300 or more were
 * deleted and some of them added again.
 */
import type { JsonObject } from "./answer";
import type { Send } from "./client";
import { ChromadbError, isTooLarge } from "./errors";
import { idsOf, recordsOfGet, type Row } from "./rows";
import type { Place } from "./writes";

/** A place in the records of a read, by which the next part is asked for. */
export interface Point {
  /** The server's number of the next record. */
  readonly offset: number;
  /** The ids that were read or left out by the text: those before the place last, in their order. */
  readonly before: readonly string[];
  /** Whether every record the text leaves out is known, so that an unread one at the very start is a new one. */
  readonly whole: boolean;
}

export interface Reading {
  readonly send: Send;
  readonly place: Place;
  /** What chooses the records, and what is asked of each. */
  readonly filter: JsonObject;
  readonly include: ReadonlySet<string>;
}

export interface Part {
  /** The records of the part that were not read before. */
  readonly rows: readonly Row[];
  /** Where the next part starts, undefined at the end. */
  readonly next: Point | undefined;
  readonly leftOut: number;
  /** About what the part and the ids of its next place take in memory. */
  readonly weight: number;
  /** The same of the answer alone. */
  readonly answerWeight: number;
}

/** The records before the place whose ids one look asks for: with the one there 300, the most a hosted Chroma answers. */
const LOOK_BACK = 299;
/** The ids kept: far more than a look holds, as records that are deleted or enter a filter move the place back. */
const KEPT = 10_000;
/** The characters they may have together, since the server bounds no id. */
const KEPT_CHARACTERS = 8 * 1_048_576;
/** What one id takes in memory beside its characters. */
const ID_BYTES = 32;
/**
 * The most MiB of an answer of several records, for the pages of many people are read at the same time. One record alone
 * may have a whole answer.
 */
export const PART_MIB = 4;
const TRIES = 5;
const LOST = "Records were deleted or moved faster than this read can follow. Run it again, or read by ids or a where.";

const lost = () => new ChromadbError("query", LOST);

/** The point `offset`, with the last of `ids` that may be kept. */
function pointAt(offset: number, ids: readonly string[], whole: boolean): Point {
  let from = ids.length;
  for (let characters = 0; from > 0 && ids.length - from < KEPT; from -= 1) {
    characters += (ids[from - 1] as string).length;
    if (characters > KEPT_CHARACTERS) break;
  }
  return {
    offset,
    before: from === 0 ? ids : ids.slice(from),
    whole: whole && ids.length - from >= Math.min(KEPT, ids.length),
  };
}

/** The ids of `limit` records from `start` on, or undefined where they are too large for one answer. */
async function look({ send, place, filter }: Reading, start: number, limit: number) {
  const body = JSON.stringify({ ...filter, include: [], limit, offset: start });
  try {
    return idsOf((await send({ route: "get", ...place, body })).body, limit);
  } catch (error) {
    if (isTooLarge(error)) return undefined;
    throw error;
  }
}

/** The point of a read's first part, whose text leaves out the first `offset` records. */
export const firstPoint = (offset: number): Point => ({ offset, before: [], whole: offset === 0 });

/**
 * The same for a read that may have a second part: the records before the first one count as read, or they would be
 * taken for new ones once their numbers changed.
 */
export async function firstOfMany(reading: Reading, offset: number): Promise<Point> {
  if (offset === 0) return firstPoint(offset);
  const start = Math.max(0, offset - LOOK_BACK);
  const ids = await look(reading, start, offset - start);
  // Fewer than were asked for: there is no record at the offset.
  if (ids === undefined || ids.length < offset - start) return firstPoint(offset);
  return pointAt(offset, ids, start === 0);
}

/** What a look tells of the part that was read before it. */
interface Seen {
  /** The point behind the records that were read, as the server numbers them now. */
  readonly now: Point;
  /** The ids up to that point and the one there, by the server's number of the first. */
  readonly start: number;
  readonly ids: readonly string[];
  /** Whether the server has no further record, and each of these was read. */
  readonly ended: boolean;
}

/** The ids of a look with those a server left out that answers fewer than it was asked for. */
async function withRest(reading: Reading, start: number, limit: number, first: readonly string[]) {
  const ids = [...first];
  let isEnd = ids.length === 0;
  while (!isEnd && ids.length < limit) {
    // From the last id on, which shows that no place has moved since.
    // oxlint-disable-next-line no-await-in-loop -- each request goes on from the answer before it.
    const more = await look(reading, start + ids.length - 1, limit - ids.length + 1);
    if (more === undefined || more[0] !== ids.at(-1)) break;
    isEnd = more.length === 1;
    ids.push(...more.slice(1));
  }
  return { ids, isEnd };
}

/** Looks at the ids before the place and at it, as far as one of `part` is found or the records end. */
async function lookBack(reading: Reading, { offset, before, whole }: Point, part: readonly string[]): Promise<Seen> {
  // No further back than the ids that are kept, which are fewer where they are long.
  const start = Math.max(0, offset - Math.min(LOOK_BACK, before.length));
  const limit = offset - start + 1;
  const first = await look(reading, start, limit);
  // Records that were read stood there, so none is a list that became shorter than the look can tell.
  if (first === undefined || (first.length === 0 && start > 0)) throw lost();
  const read = new Set(before);
  const here = new Set(part);
  const isEnough = first.length === limit || first.some((id) => here.has(id) || !read.has(id));
  const { ids, isEnd } = isEnough ? { ids: first, isEnd: false } : await withRest(reading, start, limit, first);
  const unread = ids.findIndex((id) => !read.has(id));
  if (unread === 0 && !(start === 0 && whole)) throw lost();
  const passed = unread === -1 ? ids : ids.slice(0, unread);
  const again = new Set(passed);
  const others = before.filter((id) => !again.has(id));
  return {
    now: pointAt(start + passed.length, [...others, ...passed], whole),
    start,
    ids: ids.slice(0, passed.length + 1),
    ended: unread === -1 && isEnd,
  };
}

/** The server's number behind the records of a part, or undefined where the look does not show that it stands. */
function endOfPart(ids: readonly string[], { now, start, ids: seen, ended }: Seen): number | undefined {
  const at = new Map(ids.map((id, row) => [id, row]));
  const shared = seen.findLastIndex((id) => at.has(id));
  if (shared !== -1) return start + shared + ids.length - (at.get(seen[shared] as string) as number);
  return ended ? now.offset : undefined;
}

/** The at most `count` records from `point` on. */
export async function readPart(reading: Reading, point: Point, count: number): Promise<Part> {
  const { send, place, filter, include } = reading;
  let at = point;
  for (let tried = 0; tried <= TRIES; tried += 1) {
    const { offset, before } = at;
    const body = JSON.stringify({ ...filter, include: [...include], limit: count, offset });
    // oxlint-disable-next-line no-await-in-loop -- a part is asked for again only after its place has moved.
    const answer = await send({ route: "get", ...place, body, ...(count === 1 ? {} : { maxMib: PART_MIB }) });
    const { ids, rows, leftOut } = recordsOfGet(answer.body, include, count);
    let end: number | undefined = offset + ids.length;
    let now = at;
    // Nothing stands before the very first record.
    if (offset > 0 && before.length > 0) {
      // oxlint-disable-next-line no-await-in-loop -- the look says whether the part above stands.
      const seen = await lookBack(reading, at, ids);
      ({ now } = seen);
      end = endOfPart(ids, seen);
    }
    if (end !== undefined) {
      const read = new Set(before);
      const here = new Set(ids);
      const next = pointAt(end, [...now.before.filter((id) => !here.has(id)), ...ids], now.whole);
      return {
        rows: rows.filter((_, row) => !read.has(ids[row] as string)),
        next: ids.length < count ? undefined : next,
        leftOut,
        weight: next.before.reduce((sum, id) => sum + 2 * id.length + ID_BYTES, answer.weight),
        answerWeight: answer.weight,
      };
    }
    at = now;
  }
  throw lost();
}
