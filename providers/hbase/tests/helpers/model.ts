/**
 * A table of hostile keys, and what a reading of it answers by its own words: every cell of a plain read that a start, a
 * stop, columns, versions and a most let through. The tests hold the reading against it, and so does the live check.
 */
import type { ColumnName, Range } from "../../src/command";
import { type HBaseServer, inOrder, type StoredCell } from "./hbase-server";

const ALPHABET = [...Buffer.from("\0'\\%ab*,/ :()+\"#&=?;", "latin1"), 0x7f, 0x80, 0xc1, 0xc3, 0xa9, 0xf0, 0xff];
export const FAMILIES = ["a", "ab", "b"] as const;

/** A generator of the same numbers for the same seed. */
export function numbers(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
  const upTo = (least: number, most: number): number => least + Math.floor(next() * (most - least + 1));
  const one = <Each>(items: readonly Each[]): Each => items[upTo(0, items.length - 1)] as Each;
  const bytes = (least: number, most: number): Buffer =>
    Buffer.from(Array.from({ length: upTo(least, most) }, () => one(ALPHABET)));
  return { upTo, one, bytes };
}
type Numbers = ReturnType<typeof numbers>;

/**
 * How long the text is that a long key begins with. An address holds a key several times, and a filter that seeks holds
 * as many prefixes of it as fit: many behind a short text, two or three behind one of 1,200, and one behind 1,800.
 */
const HEADS = [14, 94, 95, 96, 300, 1_200, 1_800] as const;

/** A key of few bytes, or one of a long text with bytes behind it that are often none. */
function keyFrom({ upTo, one, bytes }: Numbers): Buffer {
  if (upTo(0, 1) === 0) return bytes(1, 4);
  return Buffer.concat([Buffer.alloc(one(HEADS), "a"), one([Buffer.alloc(0), bytes(1, 3)])]);
}

/** The cells of the table, at most three versions of each. */
export function hostileCells(random: Numbers, rows = 110): readonly StoredCell[] {
  const { upTo, one, bytes } = random;
  const cells = new Map<string, StoredCell>();
  for (const timestamp of ["100", "200", "300"]) {
    for (let count = 0; count < rows; count += 1) {
      const row = keyFrom(random);
      for (let each = one([1, 2, 9]); each > 0; each -= 1) {
        const family = Buffer.from(one(FAMILIES));
        const qualifier = bytes(0, 3);
        const key = [row, family, qualifier].map((part) => part.toString("hex")).join(":");
        cells.set(`${key}@${timestamp}`, { row, family, qualifier, timestamp, value: Buffer.from(`${upTo(0, 999)}`) });
      }
    }
  }
  return [...cells.values()].sort(inOrder);
}

/** One reading: a range over the table, or one row as a get reads it. */
export function readingOf(random: Numbers, cells: readonly StoredCell[]): Range {
  const { upTo, one } = random;
  const some = (): ColumnName => one(cells);
  const family = (name: string): ColumnName => ({ family: Buffer.from(name), qualifier: undefined });
  const columns = one<readonly ColumnName[]>([
    [],
    [],
    [family("a")],
    [family("b"), { family: Buffer.from("a"), qualifier: Buffer.alloc(0) }],
    [some(), some(), some()],
    [family("ab"), some()],
  ]);
  const start = one([Buffer.alloc(0), keyFrom(random), one(cells).row, one(cells).row]);
  const behind = Buffer.concat([start, Buffer.alloc(1)]);
  return {
    start,
    stop: one([undefined, undefined, keyFrom(random), one(cells).row, behind]),
    columns: columns.map(({ family: of, qualifier }) => ({ family: of, qualifier })),
    versions: one([1, 1, 3]),
    time: one([undefined, undefined, ["150", "300"] as const]),
    most: one([undefined, undefined, upTo(1, 30)]),
  };
}

/** What `range` answers of `cells`, read without a request. */
export function expectedOf(
  { start, stop, columns, versions, time, most }: Range,
  cells: readonly StoredCell[],
): readonly StoredCell[] {
  const answered: StoredCell[] = [];
  let rows = 0;
  let last: StoredCell | undefined;
  let seen = 0;
  for (const cell of cells) {
    if (Buffer.compare(cell.row, start) < 0 || (stop !== undefined && Buffer.compare(cell.row, stop) >= 0)) continue;
    const named = columns.some(
      ({ family, qualifier }) => family.equals(cell.family) && (qualifier?.equals(cell.qualifier) ?? true),
    );
    if (columns.length > 0 && !named) continue;
    if (time !== undefined && (Number(cell.timestamp) < Number(time[0]) || Number(cell.timestamp) >= Number(time[1]))) {
      continue;
    }
    const sameRow = last?.row.equals(cell.row) === true;
    const sameColumn =
      sameRow && last?.family.equals(cell.family) === true && last.qualifier.equals(cell.qualifier) === true;
    seen = sameColumn ? seen + 1 : 1;
    if (seen > versions) continue;
    if (!sameRow) {
      if (rows === most) break;
      rows += 1;
    }
    last = cell;
    answered.push(cell);
  }
  return answered;
}

export const textOfCell = ({
  row,
  family,
  qualifier,
  timestamp,
}: Omit<StoredCell, "value" | "timestamp"> & {
  readonly timestamp: number | string;
}): string =>
  [row, family, qualifier]
    .map((each) => each.toString("hex"))
    .join("/")
    .concat(`@${timestamp}`);

/** Puts a table of hostile keys into the double. */
export function seedModel(server: HBaseServer, cells: readonly StoredCell[]): void {
  server.tables.set("model", { families: FAMILIES, cells: [...cells] });
}
