/**
 * A table behind a `Send`, as the API pages one: a request evaluates at most its `Limit` or a server page, whichever is
 * less, and answers the key to go on from until the table ends. Every request is recorded, and one can be held back or
 * made to fail.
 */
import type { Answer, DynamoRequest, JsonObject, Send } from "../../src/client";

export interface PagedTable {
  readonly send: Send;
  readonly requests: DynamoRequest[];
  /** What the next request waits for, and fails with where it rejects. */
  gate: Promise<unknown> | undefined;
  /** Whether a request that waits ends with the run's signal. */
  stops: boolean;
}

export interface PagedTableOptions {
  /** How many items the server evaluates in one request without a limit. */
  readonly serverPage?: number;
  /** Which of the evaluated items are answered; every one unless told. */
  readonly answers?: (item: JsonObject) => boolean;
  readonly signal?: AbortSignal;
}

export const numbered = (count: number, more: (at: number) => JsonObject = () => ({})): JsonObject[] =>
  Array.from({ length: count }, (_, at) => ({ id: { N: String(at) }, ...more(at) }));

export function pagedTable(
  items: readonly JsonObject[],
  { serverPage = 1_000, answers = () => true, signal }: PagedTableOptions = {},
): PagedTable {
  const table: PagedTable = {
    requests: [],
    gate: undefined,
    stops: true,
    async send(request) {
      table.requests.push(request);
      const { gate } = table;
      table.gate = undefined;
      if (gate !== undefined) {
        const stopped = new Promise((_, reject) => {
          if (table.stops) signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        await Promise.race([gate, stopped]);
      }
      const { body, operation } = request;
      const partiql = operation === "ExecuteStatement";
      const key = partiql ? body.NextToken : (body.ExclusiveStartKey as { readonly at: string } | undefined)?.at;
      const from = key === undefined ? 0 : Number(key);
      const end = Math.min(from + Math.min((body.Limit as number | undefined) ?? serverPage, serverPage), items.length);
      const evaluated = items.slice(from, end);
      const next = partiql ? { NextToken: String(end) } : { LastEvaluatedKey: { at: String(end) } };
      const answer: JsonObject = {
        Items: evaluated.filter(answers),
        ...(partiql ? {} : { ScannedCount: evaluated.length }),
        ...(end < items.length ? next : {}),
      };
      return { body: answer, bytes: JSON.stringify(answer).length } satisfies Answer;
    },
  };
  return table;
}
