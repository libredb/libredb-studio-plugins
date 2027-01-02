/**
 * What the server states of itself, reduced to what the package asks of it: its product and version, the version of the
 * standard, and the kinds of record with the filters each takes. A description has megabytes, so a session holds this
 * and not the answer.
 */
import { listOf, memberOf, textOf } from "./answer";
import type { Answer } from "./client";
import { FhirError, notFhir } from "./errors";
import { KIND } from "./routes";

/** What every server takes as a filter of every kind, whether it states so or not, each with its type. */
const COMMON: Readonly<Record<string, string>> = {
  _id: "token",
  _lastUpdated: "date",
  _tag: "token",
  _security: "token",
  _profile: "reference",
  _source: "uri",
  _list: "special",
};

/** Parameters about the answer and not about the records, which some servers list among the filters. */
export const OF_THE_ANSWER: readonly string[] = [
  "_sort",
  "_count",
  "_include",
  "_revinclude",
  "_summary",
  "_total",
  "_elements",
];

/** What is refused by its name: each is taken without a word where a server does not support it. */
export const PASSED_OVER: readonly string[] = [
  "_text",
  "_content",
  "_filter",
  "_query",
  "_contained",
  "_containedType",
  "_type",
  "_offset",
  "_page",
  "_format",
  "_pretty",
];

export interface Kind {
  /** The filters the server states for it, each with its type. */
  readonly filters: ReadonlyMap<string, string>;
  /** The common filters beside them. */
  readonly all: ReadonlyMap<string, string>;
}

export interface Description {
  /** The product, its version and that of the standard. */
  readonly version: string;
  /** Every kind the server states. */
  readonly kinds: ReadonlyMap<string, Kind>;
  /** The kinds that can be searched, in the order of the alphabet. */
  readonly searchable: readonly string[];
  /** The address the server states as its own. */
  readonly url: string | undefined;
}

/** A filter's name and its type. They stand in the editor too, where a text of another form could be a request. */
const FILTER = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
const TYPE = /^[a-z]{1,32}$/;

const MAX_SHOWN = 64;
const SPOKEN = /^(?:4\.0|4\.3|5\.0)\.\d/;

/** The part of a description that says what a server takes, or undefined where it has none. */
const serverPart = (body: unknown): unknown =>
  listOf(body, "rest").find((each) => memberOf(each, "mode") === "server") ?? listOf(body, "rest")[0];

/** The entries of the kinds in a description, by their names. */
export function kindsIn(body: unknown): ReadonlyMap<string, unknown> {
  const named = listOf(serverPart(body), "resource").map((entry) => [textOf(entry, "type") ?? "", entry] as const);
  return new Map(named.filter(([name]) => KIND.test(name)));
}

function filtersIn(entry: unknown): readonly (readonly [string, string])[] {
  return listOf(entry, "searchParam").flatMap((each) => {
    const [name, type] = [textOf(each, "name"), textOf(each, "type")];
    if (name === undefined || type === undefined || !FILTER.test(name) || !TYPE.test(type)) return [];
    return name === "_has" || OF_THE_ANSWER.includes(name) || PASSED_OVER.includes(name) ? [] : [[name, type] as const];
  });
}

/** Whether the kind's entry states a search. A server that states it of no kind is taken to search each. */
const statesSearch = (entry: unknown): boolean =>
  listOf(entry, "interaction").some((each) => memberOf(each, "code") === "search-type");

/** Reads the answer to the request for the description; `quotes` lets a text of it into a sentence. */
export function readDescription({ body }: Answer, quotes: (text: string) => string): Description {
  const standard = textOf(body, "fhirVersion");
  if (memberOf(body, "resourceType") !== "CapabilityStatement" || standard === undefined) throw notFhir();
  const shown = (text: string): string => quotes(text).slice(0, MAX_SHOWN);
  if (!SPOKEN.test(standard)) {
    const sentence = `This server speaks FHIR ${shown(standard)}. The package reads 4.0.1, 4.3.0 and 5.0.0.`;
    throw new FhirError("connection", sentence);
  }
  const entries = kindsIn(body);
  if (entries.size === 0) throw new FhirError("connection", "This server states no kind of record.");
  const everywhere = filtersIn(serverPart(body));
  const kinds = new Map<string, Kind>();
  for (const [name, entry] of entries) {
    const filters = new Map([...everywhere, ...filtersIn(entry)]);
    kinds.set(name, { filters, all: new Map([...Object.entries(COMMON), ...filters]) });
  }
  const names = [...entries.keys()].toSorted();
  const searched = names.filter((name) => statesSearch(entries.get(name)));
  const software = memberOf(body, "software");
  const product = [textOf(software, "name") ?? "FHIR server", textOf(software, "version")];
  return {
    version: `${product
      .filter((each) => each !== undefined)
      .map(shown)
      .join(" ")} (FHIR ${shown(standard)})`,
    kinds,
    searchable: searched.length === 0 ? names : searched,
    url: textOf(memberOf(body, "implementation"), "url"),
  };
}
