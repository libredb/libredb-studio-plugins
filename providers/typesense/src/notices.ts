/** What is said of a search beside its rows. Each sentence has its one condition here. */
import type { JsonObject } from "./answer";
import type { AtOnce, SearchRequest } from "./request";
import { ownFields } from "./search";
import { shownSentence } from "./shown";

const count = (value: number): string => value.toLocaleString("en-US");

/** The server stopped the search after its time. */
export const CUT =
  "The server stopped this search after its time, so rows may be missing. Narrow it, or raise search_cutoff_ms.";

/** The server gave fewer hits than it says there are. */
export const bounded = (found: number, given: number): string =>
  `${count(found)} documents match, and the server gives none behind the first ${count(given)}: the key or a setting of the server bounds the hits of a search.`;

/** Other rows were read than there are at the end. */
export const uneven = (given: number, there: number): string =>
  `${count(given)} rows were read where ${count(there)} are now, so some may be missing or come twice: the collection changed meanwhile, or a curation or the key gives each request another order.`;

const WHY_AT_ONCE: Readonly<Record<AtOnce, string>> = {
  random: "each request would sort them by chance anew",
  buckets: "a sort with buckets is one of each request by itself",
  fused: "a rank of text and vector together is one of each request by itself",
  "no-k": "vector_query has no k. Write one there to page through more",
  ids: "what include_fields takes from a reference may stand in the place of their ids",
};

/** The hits were read with one request, and there may be more. */
export const readAtOnce = (rows: number, why: AtOnce): string =>
  `The first ${count(rows)} hits of this search are all that is read, because ${WHY_AT_ONCE[why]}.`;

const isFalse = (value: unknown): boolean => value === false || value === "false";

/** What placed the curated rows. */
function curation({ body }: SearchRequest): string | undefined {
  if (body.pinned_hits === undefined) {
    return 'A curation of this collection placed the rows with _curated, whether they match or not, and it may hide others. "enable_curations": false switches it off.';
  }
  return isFalse(body.enable_curations)
    ? undefined
    : "pinned_hits or a curation of this collection placed the rows with _curated, whether they match or not.";
}

/** How many documents match, as a sentence begins. */
function matching(found: number): string {
  if (found === 0) return "No document matches";
  return found === 1 ? "1 document matches" : `${count(found)} documents match`;
}

/** What `limit` and `offset` leave out of the `found` hits. */
function leftOut({ limit, offset }: SearchRequest, found: number): readonly string[] {
  const match = matching(found);
  if (limit === 0) return [`${match}.`];
  if (found === 0 || (offset === 0 && (limit === undefined || limit >= found))) return [];
  const members = [...(limit === undefined ? [] : ["limit"]), ...(offset === 0 ? [] : ["offset"])];
  return [`${match}, and this text takes a part of them with ${members.join(" and ")}.`];
}

/** What is said of the first rows of a page. */
export function aboutRows(
  request: SearchRequest,
  { rows, found, isFirstPage }: { rows: readonly JsonObject[]; found: number; isFirstPage: boolean },
): readonly string[] {
  const { include_fields: fields, exclude_fields: without } = request.body;
  const named = typeof fields === "string" ? ownFields(fields).filter((name) => name !== "id") : [];
  const hasNone =
    isFirstPage &&
    rows.length > 0 &&
    named.length > 0 &&
    without === undefined &&
    rows.every((row) => Object.keys(row).every((name) => name === "id" || name.startsWith("_")));
  const placed = rows.some((row) => row._curated === true) ? curation(request) : undefined;
  return [
    ...(isFirstPage ? leftOut(request, found) : []),
    ...(placed === undefined ? [] : [placed]),
    ...(hasNone ? ["No document here has a field that include_fields names."] : []),
  ];
}

/** The facet `name` as a sentence holds it. */
const shown = (name: string): string => shownSentence(name.slice(0, 64));

/** The server has more values of a facet than it was asked for. */
export const fewerValues = (name: string, given: number, all: number): string =>
  `${count(given)} of ${count(all)} values of ${shown(name)} are shown. Raise max_facet_values, or look for some with facet_query.`;

export const estimated = (name: string): string =>
  `The counts of ${shown(name)} are an estimate: the server counted a part of the documents.`;

export const noValue = (name: string): string => `The documents that match have no value of ${shown(name)}.`;
