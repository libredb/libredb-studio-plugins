/** The package's own reads of the catalog and the statistics: fixed statements with parameters, their rows held whole. */
import type { CallTime, SpannerClient } from "./client";
import { SpannerError } from "./errors";
import type { ResultBudget } from "./part-decoder";
import { beginQuery, type Holder, letGo } from "./query-call";
import { RowAssembler } from "./rows";
import type { Sessions } from "./sessions";

export interface ReadScope {
  readonly client: SpannerClient;
  readonly sessions: Sessions;
  readonly time: CallTime;
  /** What the answers of the whole call may become. */
  readonly budget: ResultBudget;
}

/**
 * The rows of `sql`. `take`, where it is given, is handed each row in its place, and answers whether it wants the next.
 */
export async function readRows(
  { client, sessions, time, budget }: ReadScope,
  sql: string,
  params: Readonly<Record<string, string | null>> = {},
  take?: (row: readonly unknown[]) => boolean,
): Promise<readonly (readonly unknown[])[]> {
  const holder: Holder = {};
  try {
    const call = { client, sessions, use: "own", sql, params, time, budget, isRead: true } as const;
    const { session, stream, first } = await beginQuery(call, holder);
    const assembler = new RowAssembler(first?.fields ?? []);
    const rows: unknown[][] = [];
    for (let part = first; part !== undefined;) {
      for (const row of assembler.take(part)) {
        if (take === undefined) rows.push(row);
        else if (!take(row)) {
          letGo(sessions, holder, undefined);
          return rows;
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- the parts of one answer come one after the other.
      part = await stream.read();
    }
    if (!assembler.isWhole)
      throw new SpannerError("connection", "Spanner's answer ended before its last row was whole.");
    sessions.release(session);
    return rows;
  } catch (error) {
    letGo(sessions, holder, error);
    if (time.signal.aborted) throw new SpannerError("cancelled", "The read was ended.");
    throw error;
  }
}

export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
