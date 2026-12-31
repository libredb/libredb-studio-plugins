/**
 * A collection behind a `Send`, as the server pages one with a cursor: a request answers at most its limit and the mark
 * to go on from, which past the last document is the one that was sent. Every request is recorded, and one can be held
 * back, made to fail or cut short.
 */
import type { JsonObject } from "../../src/answer";
import type { Send } from "../../src/client";
import { SolrError } from "../../src/errors";
import type { SolrRequest } from "../../src/routes";
import { answered, refused } from "./scripted";

export interface PagedCollection {
  readonly send: Send;
  /** The body of every search, in order. */
  readonly searches: JsonObject[];
  readonly requests: SolrRequest[];
  /** What the next search waits for, and fails with where it rejects. */
  gate: Promise<unknown> | undefined;
  /** How many documents the next search finds before the server stops it, undefined for one it ends. */
  partial: number | undefined;
  /** Whether the mark of a search that was stopped moves on all the same. */
  partialMoves: boolean;
}

export interface PagedCollectionOptions {
  readonly uniqueKey?: string | number;
  readonly highlighting?: (doc: JsonObject) => object;
  readonly signal?: AbortSignal;
  /** An answer of more characters is refused as the client refuses it, as is one of more than its request allows. */
  readonly mostCharacters?: number;
}

export const numbered = (count: number, more: (at: number) => object = () => ({})): JsonObject[] =>
  Array.from({ length: count }, (_, at) => ({ id: String(at), ...more(at) }));

const START = "*";

export function pagedCollection(
  docs: readonly JsonObject[],
  { uniqueKey = "id", highlighting, signal, mostCharacters = Number.POSITIVE_INFINITY }: PagedCollectionOptions = {},
): PagedCollection {
  const collection: PagedCollection = {
    searches: [],
    requests: [],
    gate: undefined,
    partial: undefined,
    partialMoves: false,
    async send(request) {
      collection.requests.push(request);
      if (request.route === "uniqueKey") {
        if (typeof uniqueKey === "number") throw refused(uniqueKey, request, "null");
        return answered({ uniqueKey });
      }
      const body = JSON.parse(request.body ?? "") as JsonObject;
      collection.searches.push(body);
      const { gate, partial } = collection;
      collection.gate = undefined;
      collection.partial = undefined;
      if (gate !== undefined) {
        const stopped = new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        await Promise.race([gate, stopped]);
      }
      const mark = String((body.params as JsonObject).cursorMark);
      const from = mark === START ? 0 : Number(mark);
      const found = docs.slice(from, from + Math.min(Number(body.limit), partial ?? Number.POSITIVE_INFINITY));
      const cut = partial !== undefined;
      const answer = {
        responseHeader: { status: 0, ...(cut ? { partialResults: true } : {}) },
        response: { numFound: docs.length, start: 0, numFoundExact: true, docs: found },
        ...(highlighting === undefined
          ? {}
          : { highlighting: Object.fromEntries(found.map((doc) => [String(doc.id), highlighting(doc)])) }),
        nextCursorMark: (cut && !collection.partialMoves) || found.length === 0 ? mark : String(from + found.length),
      };
      if (JSON.stringify(answer).length > Math.min(mostCharacters, (request.maxMib ?? 32) * 1_048_576)) {
        throw new SolrError("byte-budget-refusal", "too large");
      }
      return answered(answer);
    },
  };
  return collection;
}
