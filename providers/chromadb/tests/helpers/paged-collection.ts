/**
 * A collection behind a `Send`, which pages its records by `limit` and `offset` in their order as Chroma does. Every
 * request is recorded, one can be held back or made to fail, and an answer of more characters than it may have is
 * refused as the client refuses it. The records can be changed between two requests, and by `before` ahead of each.
 */
import type { JsonObject } from "../../src/answer";
import type { Send } from "../../src/client";
import { ChromadbError } from "../../src/errors";
import type { ChromaRequest } from "../../src/routes";
import { answerOf } from "./scripted";

export interface StoredRecord {
  readonly id: string;
  readonly document?: string | null;
  readonly metadata?: JsonObject | null;
}

export interface PagedCollection {
  readonly send: Send;
  readonly requests: ChromaRequest[];
  /** The bodies of the requests so far, parsed. */
  bodies(): JsonObject[];
  records: readonly StoredRecord[];
  /** What the next request waits for, and fails with where it rejects. */
  gate: Promise<unknown> | undefined;
  /** Runs ahead of each request, with its number from 0. */
  before: ((at: number) => void) | undefined;
}

export interface PagedCollectionOptions {
  readonly mostCharacters?: number;
  /** The most records one answer holds, whatever was asked for. */
  readonly mostRecords?: number;
  readonly signal?: AbortSignal;
}

export const idAt = (at: number): string => `r${at}`;
export const numbered = (count: number, more: (at: number) => Partial<StoredRecord> = () => ({})): StoredRecord[] =>
  Array.from({ length: count }, (_, at) => ({ id: idAt(at), ...more(at) }));

export function pagedCollection(
  records: readonly StoredRecord[],
  {
    mostCharacters = Number.POSITIVE_INFINITY,
    mostRecords = Number.POSITIVE_INFINITY,
    signal,
  }: PagedCollectionOptions = {},
): PagedCollection {
  const collection: PagedCollection = {
    requests: [],
    bodies: () => collection.requests.map(({ body = "" }) => JSON.parse(body) as JsonObject),
    records,
    gate: undefined,
    before: undefined,
    async send(request) {
      collection.before?.(collection.requests.length);
      collection.requests.push(request);
      const { gate } = collection;
      collection.gate = undefined;
      if (gate !== undefined) {
        const stopped = new Promise((_, reject) => {
          if (signal?.aborted === true) reject(new Error("aborted"));
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        await Promise.race([gate, stopped]);
      }
      const {
        include,
        limit,
        offset = 0,
      } = JSON.parse(request.body ?? "") as {
        readonly include: readonly string[];
        readonly limit: number;
        readonly offset?: number;
      };
      const found = collection.records.slice(offset, offset + Math.min(limit, mostRecords));
      const part = (name: string, of: (record: StoredRecord) => unknown) =>
        include.includes(name) ? found.map(of) : null;
      const text = JSON.stringify({
        ids: found.map(({ id }) => id),
        documents: part("documents", ({ document = null }) => document),
        metadatas: part("metadatas", ({ metadata = null }) => metadata),
        embeddings: part("embeddings", () => [1, 2]),
        uris: part("uris", () => null),
        include,
      });
      if (text.length > Math.min(mostCharacters, (request.maxMib ?? 32) * 1_048_576))
        throw new ChromadbError("byte-budget-refusal", "too large");
      return answerOf(text);
    },
  };
  return collection;
}
