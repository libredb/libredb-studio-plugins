/**
 * The body of a search and the check of its answer. One request may hold several searches of the same text, each for
 * another window of its hits, and the server answers each by itself, in their order.
 *
 * What the package adds to the text: no text is sent to the model of another service, no search is counted among those
 * of users, no highlight is written twice, and a document always comes with its id.
 */
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import type { Answer, Send } from "./client";
import { notTypesense } from "./errors";
import type { SearchRequest } from "./request";

/** A stretch of the hits, counted from the first one that matches. */
export interface Window {
  readonly offset: number;
  readonly limit: number;
}

export interface Hit {
  readonly document: JsonObject;
  /** Whether a curation or the text itself put it at its place. */
  readonly curated: boolean;
  /** The whole entry, with what the server says of the hit beside its document. */
  readonly said: JsonObject;
}

/** What one search answered. */
export interface Found {
  readonly hits: readonly Hit[];
  /** How many documents match. */
  readonly found: number;
  /** Whether the server stopped the search after its time. */
  readonly cut: boolean;
  readonly body: JsonObject;
}

/** The fields of the documents themselves that a text of `include_fields` names, and not those of a reference. */
export function ownFields(fields: string): readonly string[] {
  const names: string[] = [];
  let depth = 0;
  let name = "";
  for (const character of `${fields},`) {
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character !== "," || depth > 0) {
      name += character;
      continue;
    }
    const own = name.trim();
    // A star alone names every field where it stands alone, and none beside the name of one.
    if (own !== "" && own !== "*" && !own.startsWith("$")) names.push(own);
    name = "";
  }
  return names;
}

/** `include_fields` with the id, where it names fields: a text that names none brings every field, the id with them. */
function withId(fields: unknown): JsonObject {
  if (typeof fields !== "string") return {};
  const own = ownFields(fields);
  return own.length === 0 || own.includes("id") ? {} : { include_fields: `${fields},id` };
}

/** The JSON of a request with one search of `request` for each of `windows`. */
export function bodyOf({ collection, body, facets }: SearchRequest, windows: readonly Window[]): string {
  const search = {
    collection,
    ...body,
    ...withId(body.include_fields),
    // 29.1 knows curations as overrides, and each version takes the other's name without a word.
    ...(body.enable_curations === undefined ? {} : { enable_overrides: body.enable_curations }),
    ...(facets ? { facet_strategy: "exhaustive" } : {}),
    enable_highlight_v1: false,
    enable_analytics: false,
    remote_embedding_num_tries: 0,
  };
  return JSON.stringify({ searches: windows.map(({ offset, limit }) => ({ ...search, offset, limit })) });
}

/** One search's answer, of at most `limit` hits. */
function foundIn(body: unknown, limit: number): Found {
  const [hits, found] = [memberOf(body, "hits"), figureOf(memberOf(body, "found"))];
  if (!isObject(body) || !Array.isArray(hits) || hits.length > limit || found === undefined) throw notTypesense();
  return {
    hits: hits.map((said: unknown) => {
      const document = memberOf(said, "document");
      if (!isObject(said) || !isObject(document)) throw notTypesense();
      return { document, curated: said.curated === true, said };
    }),
    found,
    cut: memberOf(body, "search_cutoff") === true,
    body,
  };
}

/** Asks for `windows` of the hits in one request. `maxMib` bounds its answer below what any may have. */
export async function searchFor(
  send: Send,
  request: SearchRequest,
  windows: readonly Window[],
  maxMib?: number,
): Promise<{ readonly found: readonly Found[]; readonly weight: Answer["weight"] }> {
  const { body, weight } = await send({
    route: "search",
    name: request.collection,
    body: bodyOf(request, windows),
    ...(maxMib === undefined ? {} : { maxMib }),
    remedy: request.facets
      ? "Take fewer values with max_facet_values."
      : "Name the fields to read in include_fields, or leave large ones out with exclude_fields.",
  });
  const results = memberOf(body, "results");
  if (!Array.isArray(results) || results.length !== windows.length) throw notTypesense();
  return { found: results.map((each, at) => foundIn(each, windows[at]?.limit ?? 0)), weight };
}
