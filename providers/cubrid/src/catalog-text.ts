/** The names and the cells of the package's own queries over the server's catalog. */
import { CubridError, MalformedError, refusedBeforeSend } from "./errors";
import type { Row } from "./result";

/** `text` as a string in a statement. */
export function literal(text: string): string {
  if (text.includes("\0")) throw refusedBeforeSend("A name may not hold a NUL character.");
  return `'${text.replaceAll("'", "''")}'`;
}

/** `path` as the qualified name of an object in a statement. */
export function qualified(path: readonly string[]): string {
  return path.map((name) => `"${name.replaceAll('"', '""')}"`).join(".");
}

export function textAt(row: Row, at: number): string {
  const value = row[at];
  if (typeof value !== "string") throw new MalformedError();
  return value;
}

export function textOrNull(row: Row, at: number): string | null {
  return row[at] === null ? null : textAt(row, at);
}

/** A count or a size. The server answers one past 2^53 as text, which is as near as a number comes. */
export function numberAt(row: Row, at: number): number {
  const value = Number(row[at] ?? Number.NaN);
  if (!Number.isFinite(value)) throw new MalformedError();
  return value;
}

/** `rows`, which the query bounded at one more than `most`. @throws {CubridError} Where there are more than `most`. */
export function bounded(rows: readonly Row[], most: number): readonly Row[] {
  if (rows.length <= most) return rows;
  throw new CubridError("query", `This list holds more than ${most} names, which is more than Studio reads.`);
}
