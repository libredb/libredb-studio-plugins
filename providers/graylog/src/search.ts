/**
 * One search: its body, built from a closed form with one query and one search type, and its answer. The text of the
 * editor is the value of `query_string` and stands nowhere else.
 */
import { isObject, type JsonObject } from "./answer";
import type { Send } from "./client";
import { notGraylog } from "./errors";
import { isoMillis } from "./times";

/** What a search reads, whatever it asks of it. */
export interface Scope {
  readonly query: string;
  /** In milliseconds: `start` is inside the range, `end` is not. */
  readonly start: number;
  readonly end: number;
  /** Ids of streams; every one the sign-in may read where there is none. */
  readonly streams: readonly string[];
}

export interface MessagesAsked {
  readonly offset: number;
  readonly limit: number;
  readonly newestFirst: boolean;
}

/** The figures of a search over groups, as the server takes them: each with the id its value comes back under. */
export interface Series {
  readonly id: string;
  readonly type: string;
  readonly field?: string;
  readonly percentile?: number;
}

export interface FiguresAsked {
  /** The fields to group by, and the most groups to answer, the one without any of them beside it. */
  readonly groups?: { readonly fields: readonly string[]; readonly limit: number };
  /** The length of a step, as the server writes it. */
  readonly step?: string;
  readonly series: readonly Series[];
}

const QUERY_ID = "q";

const requestOf = ({ query, start, end, streams }: Scope, searchType: JsonObject): JsonObject => ({
  queries: [
    {
      id: QUERY_ID,
      query: { type: "elasticsearch", query_string: query },
      timerange: { type: "absolute", from: isoMillis(start), to: isoMillis(end) },
      ...(streams.length === 0
        ? {}
        : { filter: { type: "or", filters: streams.map((id) => ({ type: "stream", id })) } }),
      search_types: [searchType],
    },
  ],
});

export function messagesRequest(scope: Scope, { offset, limit, newestFirst }: MessagesAsked): JsonObject {
  const sort = [{ field: "timestamp", order: newestFirst ? "DESC" : "ASC" }];
  return requestOf(scope, { id: "m", type: "messages", limit, offset, sort });
}

export function figuresRequest(scope: Scope, { groups, step, series }: FiguresAsked): JsonObject {
  return requestOf(scope, {
    id: "p",
    type: "pivot",
    // The groups stand before the steps, so that their limit chooses them for the whole range and not in each step.
    row_groups: [
      ...(groups === undefined ? [] : [{ type: "values", fields: groups.fields, limit: groups.limit }]),
      ...(step === undefined
        ? []
        : [{ type: "time", fields: ["timestamp"], interval: { type: "timeunit", timeunit: step } }]),
    ],
    column_groups: [],
    series,
    sort: [],
    rollup: false,
  });
}

/** What a search answered of its one search type, and what the answer took. */
export interface Found {
  readonly result: JsonObject;
  readonly bytes: number;
}

const member = (value: unknown, name: string): unknown => (isObject(value) ? value[name] : undefined);

/** Sends a search of `scope`, and answers its result once it is one over the very range that was asked for. */
async function found(
  send: Send,
  scope: Scope,
  body: JsonObject,
  { id, askForLess }: { readonly id: "m" | "p"; readonly askForLess: string },
): Promise<Found> {
  const { data, bytes } = await send({ route: "search", body, query: scope.query, askForLess });
  const result = member(member(member(member(data, "results"), QUERY_ID), "search_types"), id);
  if (!isObject(result)) throw notGraylog();
  const { effective_timerange: read } = result;
  if (member(read, "from") !== isoMillis(scope.start) || member(read, "to") !== isoMillis(scope.end)) {
    throw notGraylog();
  }
  return { result, bytes };
}

export const findMessages = (send: Send, scope: Scope, asked: MessagesAsked): Promise<Found> =>
  found(send, scope, messagesRequest(scope, asked), { id: "m", askForLess: " Narrow the query." });

export const findFigures = (send: Send, scope: Scope, asked: FiguresAsked): Promise<Found> =>
  found(send, scope, figuresRequest(scope, asked), {
    id: "p",
    askForLess:
      asked.step === undefined
        ? " Take fewer fields or figures, or narrow the query."
        : " Take a longer step, a lower limit, or fewer fields or figures, or narrow the query.",
  });

/** A count the server states, as of everything a search matches. */
export function countOf(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw notGraylog();
  return value as number;
}
