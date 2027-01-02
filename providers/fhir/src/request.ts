/**
 * The editor's text as one of four requests: a search of one kind, one record, its history, or one version of it. The
 * text is the standard's own form of an address behind the base path, written over several lines where it is long.
 *
 * The reading is pure and refuses every other form. A search's filters are held to what the server states in
 * filters.ts.
 */
import { type Description, OF_THE_ANSWER } from "./description";
import { notSent } from "./errors";
import { checkFilters, isOfTheAnswer, type Pair } from "./filters";
import { type Addresses, pastedRest } from "./links";
import { isId, KIND } from "./routes";
import { shownName } from "./shown";

export interface SearchRequest {
  readonly reads: "search";
  readonly kind: string;
  /** Filters and what the answer holds, in the order of the text, without `_count`. */
  readonly pairs: readonly Pair[];
  /** The names of the filters alone, each as often as it stands. */
  readonly filters: readonly string[];
  /** The most matches, as `_count` says. */
  readonly limit: number | undefined;
  /** Whether it asks for their number alone. */
  readonly countOnly: boolean;
  /** Whether the server states no filter of the kind, so the names were not checked. */
  readonly isUnchecked: boolean;
  /** Whether a value holds a plus sign, which others write for a blank. */
  readonly hasPlus: boolean;
  /** Whether a date is a day alone, which servers read in two ways. */
  readonly hasBareDay: boolean;
  /** The values of the filters, which no sentence about the request repeats. */
  readonly hides: readonly string[];
}

export interface RecordRequest {
  readonly reads: "record" | "history" | "version";
  readonly kind: string;
  readonly id: string;
  readonly version?: string;
}

export type ReadRequest = SearchRequest | RecordRequest;

const MAX_TEXT = 65_536;
const MAX_PARAMETERS = 100;

const NO_TEXT = "Write one request, such as GET Patient?name=...";
const TOO_LONG = `A request has at most ${MAX_TEXT.toLocaleString("en-US")} characters.`;
const TOO_MANY = `A search has at most ${MAX_PARAMETERS} parameters.`;
const ONE_LINE =
  "A request is one line. It goes on in the next one where that starts with &, or with the first ? of the request.";
const GET_ALONE = "Only GET is taken: this package reads and writes nothing.";
const NO_KIND = "Name the kind of record first, such as Patient?name=...";
const OPERATION = "Operations such as $everything are not run. Search each kind by itself.";
const METADATA = "The description of the server is in the tree: open the source of a kind.";
const HISTORY_OF_ONE = "The history of one record is read, such as GET Patient/123/_history.";
const NO_PARAMETERS = "A single record takes no parameters.";
const NO_ID = "An id holds letters, digits, - and . alone, at most 64 of them.";
const FORMS =
  "Write a search, a record, its history or a version: Patient?name=..., Patient/123, Patient/123/_history or Patient/123/_history/2.";
const NO_VALUE = "Each parameter is written as name=value, with %26 for an & in a value.";
const BROKEN_ESCAPE = "A % in an address starts an escape such as %20. Write %25 for the sign itself.";

/** The lines of `text` as one, without those that are blank or a comment. */
function joined(text: string): string {
  if (text.length > MAX_TEXT) throw notSent(TOO_LONG);
  const lines = text
    .split(/\r\n|[\r\n]/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const [first, ...others] = lines;
  if (first === undefined) throw notSent(NO_TEXT);
  const goesOn = (line: string, at: number): boolean =>
    line.startsWith("&") || (line.startsWith("?") && at === 0 && !first.includes("?"));
  if (!others.every(goesOn)) throw notSent(ONE_LINE);
  return lines.join("");
}

/** What stands behind the word of the method, which is GET or left out. */
function withoutMethod(line: string): string {
  const [, word, rest = ""] = /^([A-Z]+)(?:\s+(.*))?$/.exec(line) ?? [];
  if (word === undefined || (rest === "" && word !== "GET")) return line;
  if (word !== "GET") throw notSent(GET_ALONE);
  return rest;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw notSent(BROKEN_ESCAPE);
  }
}

/** The parameters of `query`. A plus sign stays one, since a code or a time zone holds it as such. */
function pairsIn(query: string): readonly Pair[] {
  const parts = query.split("&").filter((part) => part !== "");
  if (parts.length > MAX_PARAMETERS) throw notSent(TOO_MANY);
  return parts.map((part) => {
    const at = part.indexOf("=");
    if (at < 1) throw notSent(NO_VALUE);
    return [decoded(part.slice(0, at)), decoded(part.slice(at + 1))];
  });
}

/** Refuses a path that is none of the four, by what it most likely was meant to be. */
function refusedPath(segments: readonly string[], { kinds }: Description): never {
  const [kind = "", second = "", third = ""] = segments;
  if (segments.some((segment) => segment.includes("$"))) throw notSent(OPERATION);
  if (kind === "metadata") throw notSent(METADATA);
  if (kind === "_history" || (second === "_history" && segments.length === 2)) throw notSent(HISTORY_OF_ONE);
  if (kind === "" || kind === "_search") throw notSent(NO_KIND);
  if (segments.length === 3 && KIND.test(third) && isId(second)) {
    const word = kind.toLowerCase();
    const isFilter = kinds.get(third)?.all.has(word) === true;
    const meant = isFilter ? ` Write GET ${third}?${word}=${kind}/...` : "";
    throw notSent(`A search inside one record is not sent.${meant}`);
  }
  if (segments.length === 2 && !isId(second)) throw notSent(NO_ID);
  throw notSent(FORMS);
}

function searchOf(kind: string, query: string, description: Description): SearchRequest {
  const pairs = pairsIn(query);
  const { isUnchecked, hasBareDay } = checkFilters(kind, pairs, description);
  const asked = new Map(pairs.filter(([name]) => OF_THE_ANSWER.includes(name)));
  const count = asked.get("_count");
  const filters = pairs.filter(([name]) => !isOfTheAnswer(name));
  return {
    reads: "search",
    kind,
    pairs: pairs.filter(([name]) => name !== "_count"),
    filters: filters.map(([name]) => name),
    limit: count === undefined ? undefined : Number(count),
    countOnly: asked.get("_summary") === "count",
    isUnchecked,
    hasPlus: filters.some(([, value]) => value.includes("+")),
    hasBareDay,
    hides: filters.map(([, value]) => value),
  };
}

export function readRequest(text: string, description: Description, addresses: Addresses): ReadRequest {
  const line = withoutMethod(joined(text));
  const rest = /^https?:\/\//i.test(line) ? pastedRest(line, addresses) : line;
  const behindSlash = rest.replace(/^\//, "");
  const at = behindSlash.indexOf("?");
  const [path, query] = at === -1 ? [behindSlash, undefined] : [behindSlash.slice(0, at), behindSlash.slice(at + 1)];
  const segments = path.split("/");
  const [kind = "", id = "", history, version = ""] = segments;
  const isSearch = segments.length === 1 && KIND.test(kind);
  const isRecord =
    KIND.test(kind) &&
    isId(id) &&
    (segments.length === 2 ||
      (history === "_history" && (segments.length === 3 || (segments.length === 4 && isId(version)))));
  if (!isSearch && !isRecord) refusedPath(segments, description);
  if (!description.kinds.has(kind)) throw notSent(`This server states no kind "${shownName(kind)}". See the tree.`);
  if (isSearch) return searchOf(kind, query ?? "", description);
  if (query !== undefined) throw notSent(NO_PARAMETERS);
  if (segments.length === 2) return { reads: "record", kind, id };
  return segments.length === 3 ? { reads: "history", kind, id } : { reads: "version", kind, id, version };
}
