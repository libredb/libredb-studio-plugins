/** What the package's own statements answer, held to what was asked: one set of rows under the columns it names. */
import type { ResultSet } from "./answer";
import type { Send } from "./client";
import { notManticore } from "./errors";

/**
 * The one set `sql` answers.
 *
 * @param columns The names of its columns word for word, or their number where the server names them by itself.
 * @param others The names it may have instead.
 * @throws {ManticoreError} For any other answer, which is none to this statement.
 */
export async function asked(
  send: Send,
  sql: string,
  columns: readonly string[] | number,
  others: readonly string[] = [],
): Promise<ResultSet> {
  const { sets } = await send(sql);
  const [set] = sets;
  const names = set?.columns?.map(({ name }) => name);
  if (set === undefined || sets.length !== 1 || names === undefined || set.leftOut > 0) throw notManticore();
  const isIt =
    typeof columns === "number"
      ? names.length === columns
      : [columns, others].some((list) => list.length > 0 && list.join("\n") === names.join("\n"));
  if (!isIt) throw notManticore();
  return set;
}

/** The rows of a statement that answers names and values. */
export async function askedPairs(
  send: Send,
  sql: string,
  columns: readonly [name: string, value: string],
): Promise<ReadonlyMap<string, string>> {
  const { rows } = await asked(send, sql, columns);
  return new Map(rows.map(([name, value]) => [String(name), String(value)]));
}

/** A cell the server writes as a text whatever it holds, or undefined where it is none. */
export const textOf = (cell: unknown): string | undefined => (typeof cell === "string" ? cell : undefined);

/** A figure, written as a number or as the digits of one; undefined for anything else, and never 0. */
export function figureOf(cell: unknown): number | undefined {
  const value = typeof cell === "string" && /^\d{1,16}$/.test(cell) ? Number(cell) : cell;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
