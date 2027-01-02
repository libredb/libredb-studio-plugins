/**
 * The editor's text as one of nine requests: a search of studies, series or instances, by itself or below a study or a
 * series, or the metadata of a study, a series or an instance. The text is the standard's own form of an address behind
 * the base path, written over several lines where it is long.
 *
 * The reading is pure and refuses every other form. What a filter and its value may be is in filters.ts.
 */
import { numberOf } from "./elements";
import { notSent } from "./errors";
import { checkTogether, type Filter, filterOf } from "./filters";
import { isAddress, pastedRest } from "./links";
import { isUid, type MetadataRoute, queryOf, type SearchRoute, type Uids } from "./routes";
import { namedElement } from "./shown";

/** A filter of the text, by the name it was written with. */
export interface Asked {
  readonly filter: Filter;
  readonly name: string;
  readonly value: string;
}

export interface SearchRequest {
  readonly reads: "search";
  readonly route: SearchRoute;
  readonly uids: Uids;
  /** In the order of the text. */
  readonly filters: readonly Asked[];
  /** The elements of includefield as they were typed, `all` among them. */
  readonly fields: readonly string[];
  /** Whether names that sound alike are asked for. */
  readonly fuzzy: boolean;
  /** What is sent of it with each request, without the place in the result. */
  readonly query: string;
  /** The most rows of the whole result. */
  readonly limit: number | undefined;
  /** Where the result begins. */
  readonly offset: number;
  /** The values of the filters and the UIDs of the path, which no sentence about the request repeats. */
  readonly hides: readonly string[];
}

export interface MetadataRequest {
  readonly reads: "metadata";
  readonly route: MetadataRoute;
  readonly uids: Uids;
  readonly hides: readonly string[];
}

export type ReadRequest = SearchRequest | MetadataRequest;

const MAX_TEXT = 65_536;
const MAX_PARAMETERS = 100;
/** The most characters of a search as an address. Some gateways take 8,192, and the place in the result stands behind. */
const MAX_ADDRESS = 8_000;
const MOST = 1_000_000;

const NO_TEXT = "Write one request, such as GET /studies?PatientID=...";
const TOO_LONG = `A request has at most ${MAX_TEXT.toLocaleString("en-US")} characters.`;
const TOO_MANY = `A search has at most ${MAX_PARAMETERS} parameters.`;
const LONG_ADDRESS = `This request is longer than ${MAX_ADDRESS.toLocaleString("en-US")} characters as an address. Name fewer filters or UIDs.`;
const ONE_LINE =
  "A request is one line. It goes on in the next one where that starts with &, or with the first ? of the request.";
const GET_ALONE = "Only GET is taken: this package reads and writes nothing.";
const IMAGES =
  "This would fetch the images themselves, which this package does not. Add /metadata, or /series or /instances to search in it.";
const BYTES = "Images and their bytes are not read. This package reads what the archive says about them.";
const NO_UID = "A UID holds digits and dots alone, at most 64 of them, such as 1.2.840.113619.2.55.3.";
const FORMS =
  "Write a search or metadata: /studies, /series, /instances, /studies/<UID>/series, or /studies/<UID>/metadata.";
const NO_PARAMETERS = "Metadata takes no parameters. To choose elements, search the instances with includefield.";
const NO_VALUE = "Each parameter is written as name=value, with ? for an & in a value.";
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
  if (word === undefined) return line;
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

type Pair = readonly [name: string, value: string];

/** The parameters of `query`. A plus sign stays one, since others write it for a blank and a value may hold it. */
function pairsIn(query: string): readonly Pair[] {
  const parts = query.split("&").filter((part) => part !== "");
  if (parts.length > MAX_PARAMETERS) throw notSent(TOO_MANY);
  return parts.map((part) => {
    const at = part.indexOf("=");
    if (at < 1) throw notSent(NO_VALUE);
    return [decoded(part.slice(0, at)), decoded(part.slice(at + 1))];
  });
}

/** The routes by the words of their path, with a UID behind each word that another follows. */
const SEARCHES: Readonly<Record<string, SearchRoute>> = {
  studies: "studies",
  series: "series",
  instances: "instances",
  "studies/series": "studySeries",
  "studies/instances": "studyInstances",
  "studies/series/instances": "seriesInstances",
};
const METADATA: Readonly<Record<string, MetadataRoute>> = {
  "studies/metadata": "studyMetadata",
  "studies/series/metadata": "seriesMetadata",
  "studies/series/instances/metadata": "instanceMetadata",
};
/** The places that answer an image, and those below them. */
const OF_IMAGES = ["studies", "studies/series", "studies/series/instances"];
const OF_BYTES = /^(?:frames|rendered|thumbnail|bulkdata|pixeldata)$/i;

/** What `path` names, by its words and its UIDs. */
function placeOf(path: string): Pick<ReadRequest, "route" | "uids"> {
  const segments = path.replace(/^\//, "").split("/");
  const words = segments.filter((_, at) => at % 2 === 0);
  const [study, series, instance] = segments.filter((_, at) => at % 2 === 1);
  const name = words.join("/");
  if (words.some((word) => OF_BYTES.test(word))) throw notSent(BYTES);
  if (segments.length % 2 === 0) throw notSent(OF_IMAGES.includes(name) ? IMAGES : FORMS);
  const route = Object.hasOwn(SEARCHES, name)
    ? SEARCHES[name]
    : Object.hasOwn(METADATA, name)
      ? METADATA[name]
      : undefined;
  if (route === undefined) throw notSent(FORMS);
  const uids = {
    ...(study === undefined ? {} : { study }),
    ...(series === undefined ? {} : { series }),
    ...(instance === undefined ? {} : { instance }),
  };
  if (!Object.values(uids).every(isUid)) throw notSent(NO_UID);
  return { route, uids };
}

/** What a search says of its answer, by the names the standard gives. */
const OF_THE_ANSWER = ["limit", "offset", "includefield", "fuzzymatching"] as const;
type OfTheAnswer = (typeof OF_THE_ANSWER)[number];
const isOfTheAnswer = (name: string): name is OfTheAnswer => (OF_THE_ANSWER as readonly string[]).includes(name);
/** The names of the standard, or of an archive, that another one may pass over. */
const NOT_SENT = ["orderby", "emptyvaluematching", "multiplevaluematching"];

/** A whole number from `least` to a million, or undefined where it is not stated. */
function countOf(name: string, value: string | undefined, least: 0 | 1): number | undefined {
  if (value === undefined) return undefined;
  const count = /^(?:0|[1-9]\d{0,6})$/.test(value) ? Number(value) : Number.NaN;
  if (count >= least && count <= MOST) return count;
  const all = least === 1 ? ", since an archive may answer everything for 0" : "";
  throw notSent(`${name} is a whole number from ${least} to ${MOST.toLocaleString("en-US")}${all}.`);
}

/** The elements that `value` names, each one of the standard's or a number. */
function fieldsOf(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  const fields = value.split(",");
  const unknown = fields.find((field) => field !== "all" && numberOf(field) === undefined);
  if (unknown === undefined) return fields;
  throw notSent(
    `includefield takes all, the words of the standard such as PatientAge, and numbers of eight hexadecimal digits, with a comma between them. ${unknown === "" ? "One is empty" : `${namedElement(unknown) ?? "One"} is none of these`}.`,
  );
}

function searchOf(route: SearchRoute, uids: Uids, query: string): SearchRequest {
  const answer = new Map<OfTheAnswer, string>();
  const filters: Asked[] = [];
  for (const [name, value] of pairsIn(query)) {
    if (isOfTheAnswer(name)) {
      if (answer.has(name)) throw notSent(`${name} stands twice.`);
      answer.set(name, value);
    } else if (NOT_SENT.includes(name)) {
      throw notSent(`${name} is not sent: an archive may pass over it. An archive answers in an order of its own.`);
    } else filters.push({ filter: filterOf(route, name, value), name, value });
  }
  checkTogether(filters);
  const fuzzy = answer.get("fuzzymatching");
  if (fuzzy !== undefined && fuzzy !== "true" && fuzzy !== "false") throw notSent("fuzzymatching is true or false.");
  const fields = fieldsOf(answer.get("includefield"));
  return {
    reads: "search",
    route,
    uids,
    filters,
    fields,
    fuzzy: fuzzy === "true",
    query: queryOf([
      // A number goes out as the standard writes it, in capitals.
      ...filters.map(({ filter: { word, number }, name, value }) => [name === word ? word : number, value] as const),
      ...(fields.length === 0 ? [] : [["includefield", fields.join(",")] as const]),
      ...(fuzzy === undefined ? [] : [["fuzzymatching", fuzzy] as const]),
    ]),
    limit: countOf("limit", answer.get("limit"), 1),
    offset: countOf("offset", answer.get("offset"), 0) ?? 0,
    hides: [...filters.map(({ value }) => value), ...Object.values(uids)],
  };
}

/** The request in `text`; `address` is the connection's own, without an end slash. */
export function readRequest(text: string, address: string): ReadRequest {
  const line = withoutMethod(joined(text));
  const rest = isAddress(line) ? pastedRest(line, address) : line;
  const at = rest.indexOf("?");
  const [path, query] = at === -1 ? [rest, undefined] : [rest.slice(0, at), rest.slice(at + 1)];
  const { route, uids } = placeOf(path);
  if (isMetadata(route)) {
    if (query !== undefined) throw notSent(NO_PARAMETERS);
    return { reads: "metadata", route, uids, hides: Object.values(uids) };
  }
  const request = searchOf(route, uids, query ?? "");
  if (address.length + path.length + request.query.length > MAX_ADDRESS) throw notSent(LONG_ADDRESS);
  return request;
}

const isMetadata = (route: SearchRoute | MetadataRoute): route is MetadataRoute => route.endsWith("Metadata");
