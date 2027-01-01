/** What each refusal of the server becomes: its kind, its words, and what another module may act on. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import { type RouteName, TYPESENSE_ROUTES, type TypesenseRequest } from "../../src/routes";
import { capturedRefusal, type Refused, VERSIONS } from "../helpers/captures";
import { KEY } from "../helpers/credentials";

const SEARCH: TypesenseRequest = { route: "search", name: "orders" };
const of = (status: number, said: unknown, request = SEARCH) =>
  refusalOf(status, said, { request, secretForms: [KEY] });

/** The refusal the server was captured to give, of the answer or of the search inside it. */
function captured(version: (typeof VERSIONS)[number], what: Refused, request = SEARCH) {
  const { status, body } = capturedRefusal(version, what);
  const said = JSON.parse(body);
  const [search] = said.results ?? [];
  return search === undefined ? of(status, said.message, request) : of(search.code, search.error, request);
}

describe.each(VERSIONS)("the captured refusals of %s", (version) => {
  test("a key that may not search is told what it lacks", () => {
    for (const what of ["no key", "a wrong key", "a key without the action", "a key for another collection"] as const) {
      const { kind, message } = captured(version, what);
      expect([kind, message]).toEqual([
        "permission",
        "This key may not search this collection: that needs the action documents:search. It may also have expired.",
      ]);
    }
  });

  test("a collection that is not there is named by what was asked", () => {
    for (const what of ["a collection that is not there", "a search of a collection that is not there"] as const) {
      expect(captured(version, what)).toMatchObject({
        kind: "query",
        message: 'The collection "orders" does not exist.',
        cause: { is: "no-object" },
      });
    }
  });

  test.each<[Refused, string]>([
    ["a field no sort may name", "Could not find a field named `nope` in the schema for sorting."],
    ["a filter that does not parse", "Error with filter field `n`: Not an int32."],
    ["a field that is no facet", "Could not find a facet field named `name` in the schema."],
    ["a search without its fields", "No search fields specified for the query."],
  ])("%s is the server's own sentence", (what, message) => {
    const refused = captured(version, what);
    expect(refused).toMatchObject({ kind: "query", message });
    expect(refused.cause).toBeUndefined();
  });

  test("more hits than one search gives says how many it gives", () => {
    expect(captured(version, "more hits than one search gives")).toMatchObject({
      kind: "query",
      cause: { is: "page-too-large", most: 250 },
    });
  });
});

test("a list one version keeps elsewhere is a path it does not have", () => {
  for (const [version, what] of [
    ["29.1", "a list that is not there"],
    ["30.2", "an address that is not there"],
  ] as const) {
    expect(captured(version, what)).toMatchObject({ kind: "connection", cause: { is: "no-route" } });
  }
});

test.each(Object.keys(TYPESENSE_ROUTES) as RouteName[])("a 401 names the action that %s needs", (route) => {
  const { kind, message } = of(401, "Forbidden", { route, name: "x" });
  const { does, ...rest } = TYPESENSE_ROUTES[route];
  const needs = "action" in rest ? `: that needs the action ${rest.action}` : "";
  expect([kind, message]).toEqual(["permission", `This key may not ${does}${needs}. It may also have expired.`]);
});

test.each<[number, unknown, TypesenseRequest, string, string]>([
  [408, "Request Timeout", SEARCH, "timeout", "The server stopped this search after its time and has no row."],
  [429, "Rate limit exceeded", SEARCH, "database", "The server takes no more requests from this key or address"],
  [503, undefined, { route: "health" }, "database", "This node is not ready"],
  [503, "Not Ready or Lagging", SEARCH, "database", "This node is not ready"],
  [500, "Something broke", SEARCH, "database", "Something broke."],
  [500, undefined, SEARCH, "database", "The server failed without a word."],
  [503, { a: 1 }, SEARCH, "database", "The server failed without a word."],
  [418, undefined, SEARCH, "connection", "The server answered HTTP 418 without a word of Typesense."],
  [206, "half", SEARCH, "connection", "The server answered HTTP 206 without a word of Typesense."],
  [404, "Collection not found", { route: "aliases" }, "query", "Collection not found."],
  [
    400,
    "`remote_embedding_num_tries` must be greater than 0.",
    SEARCH,
    "query",
    "This search would send its text to the model of another service, so it was not run.",
  ],
  [
    400,
    "Prefix search is not supported for remote embedders. Please set `prefix=false`.",
    SEARCH,
    "query",
    "This search would send its text to the model of another service, so it was not run.",
  ],
])("%d with %j of %j", (status, said, request, kind, sentence) => {
  const refused = of(status, said, request);
  expect(refused.kind).toBe(kind as never);
  expect(refused.message).toStartWith(sentence);
});

test("a text of the server is bounded, and withheld where it repeats the key", () => {
  expect(of(400, "x ".repeat(5_000)).message.length).toBeLessThanOrEqual(2_001);
  const { message } = of(400, `sent ${KEY}`);
  expect(message).toContain("withheld");
  expect(message).not.toContain(KEY);
  expect(of(422, "Only upto 99999999999999999999 hits can be fetched per page.").cause).toBeUndefined();
});
