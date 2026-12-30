/**
 * An index behind a `Send`, which pages its documents as Meilisearch does: in the order of the places they are kept in,
 * or sorted with the place to break a tie. A document that is deleted leaves its place free, and one that is added takes
 * the lowest free place. Every request is recorded, one can be held back or made to fail, and an answer of more
 * characters than it may have is refused as the client refuses it.
 */
import type { JsonObject } from "../../src/answer";
import type { Send } from "../../src/client";
import { valueAt } from "../../src/documents-form";
import { MeilisearchError } from "../../src/errors";
import type { MeilisearchRequest } from "../../src/routes";
import { answerOf } from "./scripted";

export type Stored = JsonObject & { readonly id: number };

export interface PagedIndex {
  readonly send: Send;
  readonly requests: MeilisearchRequest[];
  /** The bodies of the requests for documents so far, parsed. */
  bodies(): JsonObject[];
  /** Adds the documents, each in the place of the one with its id where there is one. */
  add(documents: readonly Stored[]): void;
  remove(ids: readonly number[]): void;
  /** What the next request for documents waits for, and fails with where it rejects. */
  gate: Promise<unknown> | undefined;
  /** Runs ahead of each request for documents, with its number from 0. */
  before: ((at: number) => void) | undefined;
  primaryKey: string | null;
}

export interface PagedIndexOptions {
  readonly mostCharacters?: number;
  readonly signal?: AbortSignal;
}

export const numbered = (count: number, more: (at: number) => JsonObject = () => ({})): Stored[] =>
  Array.from({ length: count }, (_, at) => ({ id: at, ...more(at) }));

/** `document` with the members `fields` names alone, whose dots lead into its objects. */
function narrowed(document: JsonObject, fields: readonly string[]): JsonObject {
  const members: Record<string, unknown> = {};
  for (const field of fields) {
    const value = valueAt(document, field);
    if (value === undefined) continue;
    const [head = "", ...rest] = Object.hasOwn(document, field) ? [field] : field.split(".");
    members[head] =
      rest.length === 0
        ? value
        : { ...(members[head] as object), ...narrowed(document[head] as JsonObject, [rest.join(".")]) };
  }
  return members;
}

export function pagedIndex(
  documents: readonly Stored[],
  { mostCharacters = Number.POSITIVE_INFINITY, signal }: PagedIndexOptions = {},
): PagedIndex {
  /** The document in each place, undefined where the place is free. */
  const places: (Stored | undefined)[] = [];
  const placeOf = new Map<number, number>();
  const free = new Set<number>();
  let writes = 0;

  function matching({ filter, sort, ids }: JsonObject): readonly Stored[] {
    const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : undefined;
    const found = places.filter(
      (each) =>
        each !== undefined &&
        (filter === undefined || each.n === 1) &&
        (wanted === undefined || wanted.has(String(each.id))),
    ) as Stored[];
    return sort === undefined ? found : found.toSorted((left, right) => Number(left.g) - Number(right.g));
  }

  const index: PagedIndex = {
    requests: [],
    bodies: () =>
      index.requests.flatMap(({ route, body }) => (route === "fetch" ? [JSON.parse(body ?? "") as JsonObject] : [])),
    gate: undefined,
    before: undefined,
    primaryKey: "id",
    add(added) {
      writes += 1;
      const lowest = [...free].toSorted((left, right) => left - right);
      for (const document of added) {
        const place = placeOf.get(document.id) ?? lowest.shift() ?? places.length;
        places[place] = document;
        placeOf.set(document.id, place);
        free.delete(place);
      }
    },
    remove(ids) {
      writes += 1;
      for (const id of ids) {
        const place = placeOf.get(id);
        if (place === undefined) continue;
        places[place] = undefined;
        placeOf.delete(id);
        free.add(place);
      }
    },
    async send(request) {
      if (request.route === "index") {
        index.requests.push(request);
        return answerOf({ uid: request.index, primaryKey: index.primaryKey, updatedAt: `write ${writes}` });
      }
      index.before?.(index.bodies().length);
      index.requests.push(request);
      const { gate } = index;
      index.gate = undefined;
      if (gate !== undefined) {
        const stopped = new Promise((_, reject) => {
          if (signal?.aborted === true) reject(new Error("aborted"));
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        await Promise.race([gate, stopped]);
      }
      const body = JSON.parse(request.body ?? "") as JsonObject;
      const { offset = 0, limit = 20, fields } = body as { offset?: number; limit?: number; fields?: string[] };
      const part = matching(body).slice(offset, offset + limit);
      const results = Array.isArray(fields) ? part.map((each) => narrowed(each, fields)) : part;
      const text = JSON.stringify({ results, offset, limit });
      if (text.length > Math.min(mostCharacters, (request.maxMib ?? 32) * 1_048_576))
        throw new MeilisearchError("byte-budget-refusal", "too large");
      return answerOf(text);
    },
  };
  index.add(documents);
  return index;
}
