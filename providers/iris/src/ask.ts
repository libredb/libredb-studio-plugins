/** How the tree, the source and the panels ask: one statement of the package's own, whose rows are all wanted. */
import type { Cell } from "./answer";
import type { Client } from "./client";
import { IrisError } from "./errors";

export type Row = readonly Cell[];

/** The rows of one statement, at most `max`; the parameters are texts that go beside it. */
export type Ask = (sql: string, parameters: readonly string[], max: number) => Promise<readonly Row[]>;

const MAX_ANSWER_MIB = 8;

export function asker(client: Client, bounds: () => { readonly signal: AbortSignal; readonly timeoutMs: number }): Ask {
  return async (sql, parameters, max) => {
    const [set] = await client.query({ sql, parameters, max }, { ...bounds(), maxMiB: MAX_ANSWER_MIB });
    return set?.rows ?? [];
  };
}

/** `ask` for a list that is refused whole past `most`, since a list that was cut looks complete. */
export async function askWithin(
  ask: Ask,
  sql: string,
  parameters: readonly string[],
  most: number,
): Promise<readonly Row[]> {
  const rows = await ask(sql, parameters, most + 1);
  if (rows.length <= most) return rows;
  throw new IrisError(
    "byte-budget-refusal",
    `The server has more than ${most.toLocaleString("en-US")} of these, more than the tree reads. Ask INFORMATION_SCHEMA in the editor.`,
  );
}

/** What stands in front of a text the server would otherwise send as an object where it reads as one. */
const FRONT = "\u0002";

/** A column of the catalog whose text may read as JSON, and its cell without what was put in front. */
export const guarded = (column: string): string => `CHAR(2) || ${column}`;
export const unguarded = (text: string): string => (text.startsWith(FRONT) ? text.slice(1) : text);
