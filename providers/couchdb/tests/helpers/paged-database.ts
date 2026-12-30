/**
 * A database behind a `Send`, which answers a query by bookmark and rows by key as CouchDB does: `startkey` and
 * `startkey_docid` name the first row, `skip` counts from there, `key` and `keys` choose, and a reduced view has rows
 * without an id. Every request is recorded, one can be held back or made to fail, and an answer of more characters than
 * it may have, by the test or by its request, is refused as the client refuses it. The rows can be changed between two requests.
 */
import type { JsonObject } from "../../src/answer";
import type { Send } from "../../src/client";
import { CouchdbError } from "../../src/errors";
import type { CouchRequest } from "../../src/routes";
import { answerOf } from "./scripted";

export interface PagedDatabase {
  readonly send: Send;
  readonly requests: CouchRequest[];
  /** The bodies of the requests so far, parsed. */
  bodies(): JsonObject[];
  /** The documents of a query, or the rows of a view in its order. */
  rows: readonly JsonObject[];
  /** What the next request waits for, and fails with where it rejects. */
  gate: Promise<unknown> | undefined;
}

export interface PagedDatabaseOptions {
  readonly mostCharacters?: number;
  readonly warning?: string;
  readonly signal?: AbortSignal;
}

export const numbered = (count: number, more: (at: number) => JsonObject = () => ({})): JsonObject[] =>
  Array.from({ length: count }, (_, at) => ({ _id: at, ...more(at) }));

/** The rows of a view, whose order the test states. */
export const emitted = (rows: readonly (readonly [key: unknown, id: string])[]): JsonObject[] =>
  rows.map(([key, id], value) => ({ id, key, value }));

const TOO_LARGE = new CouchdbError("byte-budget-refusal", "too large");
/** Whether the row stands at the start or after it, in the order of numbers and of texts. */
const reached = (row: JsonObject, startkey: unknown, id: unknown): boolean =>
  same(row.key, startkey)
    ? id === undefined || String(row.id) >= String(id)
    : (row.key as string | number) > (startkey as string | number);
const same = (one: unknown, other: unknown): boolean => JSON.stringify(one) === JSON.stringify(other);

function chosen(rows: readonly JsonObject[], body: JsonObject): readonly JsonObject[] {
  const { key, keys, startkey, startkey_docid: id, skip = 0, limit } = body;
  let found = rows;
  if (Array.isArray(keys)) found = keys.flatMap((each: unknown) => rows.filter((row) => same(row.key, each)));
  if ("startkey" in body) {
    const first = found.findIndex((row) => reached(row, startkey, id));
    found = first === -1 ? [] : found.slice(first);
  }
  if ("key" in body) found = found.filter((row) => same(row.key, key));
  return found.slice(skip as number, (skip as number) + (limit as number));
}

export function pagedDatabase(
  rows: readonly JsonObject[],
  { mostCharacters = Number.POSITIVE_INFINITY, warning, signal }: PagedDatabaseOptions = {},
): PagedDatabase {
  const database: PagedDatabase = {
    requests: [],
    bodies: () => database.requests.map(({ body = "" }) => JSON.parse(body) as JsonObject),
    rows,
    gate: undefined,
    async send(request) {
      database.requests.push(request);
      const { gate } = database;
      database.gate = undefined;
      if (gate !== undefined) {
        const stopped = new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        await Promise.race([gate, stopped]);
      }
      const body = JSON.parse(request.body ?? "") as JsonObject;
      let said: JsonObject;
      if (request.route === "find") {
        const { bookmark, skip = 0, limit } = body;
        const from = bookmark === undefined ? (skip as number) : Number(bookmark);
        const docs = database.rows.slice(from, from + (limit as number));
        const next = docs.length === 0 ? "nil" : String(from + docs.length);
        said = { docs, bookmark: next, ...(warning === undefined ? {} : { warning }) };
      } else {
        said = { total_rows: database.rows.length, offset: 0, rows: chosen(database.rows, body) };
      }
      const text = JSON.stringify(said);
      if (text.length > Math.min(mostCharacters, (request.maxMib ?? 32) * 1_048_576)) throw TOO_LARGE;
      return answerOf(text);
    },
  };
  return database;
}
