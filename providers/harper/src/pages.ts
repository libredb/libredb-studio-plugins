/**
 * What is sent of a SELECT for one page. Harper answers an OFFSET behind the last row with rows that are none of the
 * result, so a page is asked for with every row in front of it, and those are dropped here (execute.ts).
 *
 * A SELECT of plain columns of one table is ordered by the table's key. Without an order Harper reads the whole table
 * into its memory for it, however few rows are asked for. One that is `whole` (order.ts) gets no LIMIT.
 */
import type { Plain, Verdict } from "./gate";
import { canBeQuoted, type Reading, type Statement, withClauses } from "./texts";

export interface Page {
  readonly offset: number;
  /** The most rows of the page, or undefined for all of them. */
  readonly limit: number | undefined;
}

/** What is sent for the page, `key` being the key of the table of a plain SELECT, where it is known. */
export function pagedStatement(
  { statement, tokens }: Reading,
  { bounded, plain, whole }: Verdict,
  { offset, limit }: Page,
  key?: string,
): Statement {
  const last = tokens.at(-1);
  if (whole !== undefined) return withClauses(statement, whole.last, []);
  if (last === undefined) return statement;
  const ordered = plain !== undefined && key !== undefined && canBeQuoted(key) ? plain : undefined;
  // Harper reads LIMIT 0 as no limit, so a page of no rows is asked for as one row.
  const rows = bounded || limit === undefined ? ordered?.limit : String(Math.max(1, offset + limit));
  if (ordered === undefined && rows === undefined) return statement;
  return withClauses(statement, ordered?.last ?? last, [
    ...(ordered === undefined ? [] : [`ORDER BY \`${key}\``]),
    ...(rows === undefined ? [] : [`LIMIT ${rows}`]),
  ]);
}

/** Whether the key of the table is worth asking for. A table without its database is one the server has no key for. */
export const wantsKey = (plain: Plain | undefined): plain is Plain & { readonly database: string } =>
  plain?.database !== undefined;
