/**
 * The editor's text as one request: a JSON object with the one operation of the closed table, a search. The reading is
 * pure.
 *
 * It refuses a member the operation does not have, a key written twice, and a value the package bounds. What else a
 * member may be is the server's to say, whose words name it. What is sent is written from the text's own number
 * literals, so none loses a digit on its way.
 */
import { jsonSize, repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject, isRawNumber, type JsonObject, memberOf, parseLiteral } from "./answer";
import { FACET_MEMBERS, HIT_MEMBERS, notSent, TYPESENSE_OPERATIONS } from "./operations";
import { shownSentence } from "./shown";

/** Why the hits of a search are read with one request: the order of a second one would not be that of the first. */
export type AtOnce = "random" | "buckets" | "fused" | "no-k" | "ids";

export interface SearchRequest {
  readonly collection: string;
  readonly q: string;
  /** What the text says beside `collection`, `limit` and `offset`, with what the package bounds as it is sent. */
  readonly body: JsonObject;
  /** The most rows it asks for, or undefined for every one. */
  readonly limit: number | undefined;
  readonly offset: number;
  readonly facets: boolean;
  readonly atOnce: AtOnce | undefined;
}

type Reading = SearchRequest | { readonly refusal: string };

const MAX_TEXT_BYTES = 262_144;
const MAX_LEVELS = 8;
const MAX_NAME_SHOWN = 64;
const MAX_COLLECTION = 512;
const MAX_LIMIT = 10_000;
/** What the server takes as `offset`. */
const MAX_OFFSET = 4_294_967_295;
const MAX_CUTOFF_MS = 30_000;
/** How long the server works on one search, so the four of one request stay below the minute a read has. */
const CUTOFF_MS = 15_000;
const MAX_FACET_VALUES = 10_000;
const FACET_VALUES = 100;

const NOT_A_REQUEST = 'The editor takes one JSON request such as {"search": {"collection": "books", "q": "*"}}.';

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });
const count = (value: number): string => value.toLocaleString("en-US");

/** A number of the text as the double it reads as; anything else is itself. */
const plain = (value: unknown): unknown => (isRawNumber(value) ? Number(value.rawJSON) : value);

/** The members that are whole numbers of a range, each with what is said beside the range. */
const RANGES: readonly (readonly [name: string, least: number, most: number, more: string])[] = [
  ["limit", 0, MAX_LIMIT, " Leave it out to page through every hit."],
  ["offset", 0, MAX_OFFSET, ""],
  ["search_cutoff_ms", 1, MAX_CUTOFF_MS, ""],
  ["max_facet_values", 1, MAX_FACET_VALUES, ""],
];

/** The JSON of `text` with every number as it was typed, or undefined for a text that is none. */
function parsed(text: string): unknown {
  // The text is at most 256 KiB, which bounds its values too, so only its nesting is looked at.
  if (jsonSize(text, { parts: Number.POSITIVE_INFINITY, depth: MAX_LEVELS }).over !== undefined) return undefined;
  try {
    return parseLiteral(text);
  } catch {
    return undefined;
  }
}

/** Why the search does not take the member `name`. */
function notAMember(name: string): string {
  const members = TYPESENSE_OPERATIONS.search.members.join(", ");
  return (
    notSent(name) ?? `search takes no member ${shownSentence(name.slice(0, MAX_NAME_SHOWN))} here. It takes ${members}.`
  );
}

function refusesMembers(value: JsonObject): string | undefined {
  for (const [name, member] of Object.entries(value)) {
    if (!(TYPESENSE_OPERATIONS.search.members as readonly string[]).includes(name)) return notAMember(name);
    if (typeof member !== "string" && typeof member !== "boolean" && !isRawNumber(member)) {
      return `${name} takes a text, a number, or true or false. Write a list as one text with commas.`;
    }
  }
  return undefined;
}

function refusesValues(value: JsonObject): string | undefined {
  const { collection, q } = value;
  if (typeof collection !== "string" || collection === "" || collection.length > MAX_COLLECTION) {
    return `search needs collection, the name as a text of 1 to ${MAX_COLLECTION} characters.`;
  }
  if (q === undefined) return 'search needs q. "*" matches every document.';
  for (const [name, least, most, more] of RANGES) {
    const given = plain(value[name]);
    if (given === undefined) continue;
    if (!Number.isSafeInteger(given) || (given as number) < least || (given as number) > most) {
      return `${name} is a whole number from ${least} to ${count(most)}.${more}`;
    }
  }
  const facets = value.facet_by !== undefined;
  const beside = (facets ? HIT_MEMBERS : FACET_MEMBERS).find((name) => value[name] !== undefined);
  if (beside === undefined) return undefined;
  return facets
    ? `facet_by answers the counts alone. Leave out ${beside}, or leave out facet_by.`
    : `${beside} belongs to facet_by.`;
}

/** A member as the text it is sent as. */
const textOf = (value: unknown): string => (isRawNumber(value) ? value.rawJSON : String(value ?? ""));

/** Whether what `include_fields` takes from a reference may stand where the document's own id would. */
const replacesId = (fields: string): boolean => /\bstrategy\s*:\s*merge\b|\)\s*as\s+id\b/.test(fields);

/** Why a second search would not go on in the order of the first, or undefined where it does. */
function atOnceOf(value: JsonObject): AtOnce | undefined {
  const { q, query_by, sort_by, vector_query, include_fields } = value;
  const sort = textOf(sort_by);
  if (/_rand\s*\(/.test(sort)) return "random";
  if (/\bbucket(?:s|_size)\s*:/.test(sort)) return "buckets";
  const vector = textOf(vector_query);
  if (vector.trim() !== "") {
    if (textOf(q) !== "*" && textOf(query_by) !== "") return "fused";
    // The server looks for as many neighbours as the window reaches, and which it finds depends on how many.
    // The field stands before the bracket and may be named k itself.
    if (!/[(,]\s*k\s*:/.test(vector)) return "no-k";
  }
  return replacesId(textOf(include_fields)) ? "ids" : undefined;
}

export function readRequest(text: string): Reading {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 256 KiB, the most the editor sends.");
  }
  const request = parsed(text);
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The JSON request names one member twice.");
  const value = memberOf(request, "search");
  if (Object.keys(request).length !== 1 || !isObject(value)) return refusal(NOT_A_REQUEST);
  const refused = refusesMembers(value) ?? refusesValues(value);
  if (refused !== undefined) return refusal(refused);
  const { collection, limit, offset, ...rest } = value;
  const facets = value.facet_by !== undefined;
  return {
    collection: collection as string,
    q: textOf(value.q),
    body: {
      ...rest,
      search_cutoff_ms: plain(value.search_cutoff_ms) ?? CUTOFF_MS,
      ...(facets ? { max_facet_values: plain(value.max_facet_values) ?? FACET_VALUES } : {}),
    },
    limit: plain(limit) as number | undefined,
    offset: (plain(offset) as number | undefined) ?? 0,
    facets,
    atOnce: atOnceOf(value),
  };
}
