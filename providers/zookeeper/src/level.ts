/**
 * The children of a node, in the order of their names and part by part, for the editor and the Keys panel. The server
 * has no paging, so each part lists the names again and goes on behind the last one: a name that stays is neither
 * missed nor told twice while others come and go, and nothing is held between two parts but that name.
 */
import type { Reader } from "./client";
import { hasCode } from "./errors";
import type { Part, Reading, Row } from "./pages";
import { childOf, pathRefusal } from "./paths";
import type { Stat } from "./records";
import { CODES } from "./refusals";
import { childRow } from "./rows";
import { CUT, shownData } from "./values";

/** The most children of one part, the most that are asked for at once, and the most data that is. */
const PART = 5_000;
const AT_ONCE = 500;
const GROUP_BYTES = 8 * 1_048_576;
/** The most of a group that is kept, whatever the figures said of its values. */
const GROUP_MOST = 2 * GROUP_BYTES;
/** The largest value one answer can bring. */
const MAX_VALUE = 32 * 1_048_576 - 1_024;

const NOT_READ = "Some children may not be read by this sign-in.";
const NOT_WRITTEN = "Some children have names Studio cannot write.";
const NOT_ASKED = "Some values are too large to read.";

export interface Child {
  readonly name: string;
  readonly path: string;
  /** Undefined where this sign-in may not read the node. */
  readonly stat: Stat | undefined;
}

export interface Level {
  readonly children: readonly Child[];
  /** The names of this part Studio cannot write. */
  readonly skipped: readonly string[];
  /** The last name this part looked at, where others are behind it. */
  readonly last: string | undefined;
}

/** The first `count` of `names` in the order of their code units, without sorting all of them. */
function firstOf(names: Iterable<string>, count: number): string[] {
  let kept: string[] = [];
  let bound: string | undefined;
  for (const name of names) {
    if (bound !== undefined && name >= bound) continue;
    kept.push(name);
    if (kept.length < 2 * count) continue;
    kept = kept.toSorted(byCodeUnit).slice(0, count);
    bound = kept.at(-1);
  }
  return kept.toSorted(byCodeUnit).slice(0, count);
}

const byCodeUnit = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);

/** `work` over `items`, in groups of at most `AT_ONCE` that are out together. */
async function eachOf<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) {
    // oxlint-disable-next-line no-await-in-loop -- the next group waits for this one, so that few are out at once.
    done.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(work))));
  }
  return done;
}

/** At most `count` children of `parent` whose name begins with `prefix` and stands behind `after`. */
export async function childrenOf(
  reader: Reader,
  parent: string,
  { prefix = "", after }: { readonly prefix?: string; readonly after?: string | undefined },
  count: number,
): Promise<Level> {
  const { names } = await reader.read({ name: "getChildren", path: parent });
  const behind = names.filter((name) => name.startsWith(prefix) && (after === undefined || name > after));
  const listed = firstOf(behind, count);
  const isWritable = (name: string) => !name.includes("/") && pathRefusal(childOf(parent, name)) === undefined;
  const writable = listed.filter(isWritable);
  const children = await eachOf(writable, async (name): Promise<Child | undefined> => {
    const path = childOf(parent, name);
    try {
      return { name, path, stat: await reader.read({ name: "exists", path }) };
    } catch (error) {
      // It was deleted after the names were read.
      if (hasCode(error, CODES.noNode)) return undefined;
      if (hasCode(error, CODES.noAuth)) return { name, path, stat: undefined };
      throw error;
    }
  });
  return {
    children: children.filter((child) => child !== undefined),
    skipped: listed.filter((name) => !isWritable(name)),
    last: listed.length < behind.length ? listed.at(-1) : undefined,
  };
}

/** About what a row takes in memory. */
const weightOf = (rows: readonly Row[]): number =>
  rows.reduce(
    (sum, row) => row.reduce<number>((all, cell) => all + (typeof cell === "string" ? cell.length : 8), sum),
    0,
  );

interface Told {
  readonly row: Row;
  readonly notice?: string;
}

async function valueRow(reader: Reader, { name, path, stat }: Child): Promise<Told | undefined> {
  if (stat === undefined) return { row: [...childRow(name, stat, false), null, null], notice: NOT_READ };
  if (stat.dataLength > MAX_VALUE) return { row: [...childRow(name, stat, true), null, null], notice: NOT_ASKED };
  try {
    const answer = await reader.read({ name: "getData", path });
    const { value, encoding, cut } = shownData(answer.data);
    return { row: [...childRow(name, answer.stat, true), value, encoding], ...(cut ? { notice: CUT } : {}) };
  } catch (error) {
    if (hasCode(error, CODES.noNode)) return undefined;
    // Releases before 3.10 tell the figures of a node to everyone, and its data to those who may read it.
    if (hasCode(error, CODES.noAuth)) return { row: [...childRow(name, stat, false), null, null], notice: NOT_READ };
    throw error;
  }
}

/** How many of `children`, one at least, have at most `GROUP_BYTES` of data together. */
function groupOf(children: readonly Child[]): number {
  let bytes = 0;
  const end = children.findIndex(({ stat }, at) => {
    bytes += stat === undefined || stat.dataLength > MAX_VALUE ? 0 : stat.dataLength;
    return at > 0 && bytes > GROUP_BYTES;
  });
  return end === -1 ? children.length : end;
}

/** A child whose value is left to the next group. */
const LEFT = Symbol("left");

/**
 * The rows of `children` with their data, as many as one group holds; `next` goes on behind them all. The group is
 * chosen by the figures and ends by what arrived, since a value may be larger by then than its figures said. The
 * answers come in the order of the requests, so what is left begins with the first child that is.
 */
async function withData(
  reader: Reader,
  children: readonly Child[],
  notices: readonly string[],
  next: Reading | undefined,
): Promise<Part> {
  let kept = 0;
  const read = await eachOf(
    children.slice(0, groupOf(children)),
    async (child): Promise<Told | undefined | typeof LEFT> => {
      if (kept > GROUP_MOST) return LEFT;
      const each = await valueRow(reader, child);
      if (kept > GROUP_MOST) return LEFT;
      kept += each === undefined ? 0 : weightOf([each.row]);
      return each;
    },
  );
  const left = read.indexOf(LEFT);
  const end = left === -1 ? read.length : left;
  const told = read.slice(0, end).filter((each) => each !== undefined && each !== LEFT);
  const rows = told.map(({ row }) => row);
  const rest = children.slice(end);
  return {
    rows,
    next: rest.length === 0 ? next : (again) => withData(again, rest, [], next),
    notices: [...notices, ...told.flatMap(({ notice }) => (notice === undefined ? [] : [notice]))],
    weight: weightOf(rows) + rest.length * 400,
  };
}

/** The rows of `ls`. */
export function readLevel(path: string, data: boolean, after?: string): Reading {
  return async (reader, count) => {
    const { children, skipped, last } = await childrenOf(reader, path, { after }, Math.min(count, PART));
    const next = last === undefined ? undefined : readLevel(path, data, last);
    const notices = skipped.length === 0 ? [] : [NOT_WRITTEN];
    if (data) return withData(reader, children, notices, next);
    const rows = children.map(({ name, stat }) => childRow(name, stat, stat !== undefined));
    const unread = children.some(({ stat }) => stat === undefined) ? [NOT_READ] : [];
    return { rows, next, notices: [...notices, ...unread], weight: weightOf(rows) };
  };
}
