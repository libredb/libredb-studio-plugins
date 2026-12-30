/** The closed table of requests: that none changes anything, and that no name reaches an address unchecked. */
import { expect, test } from "bun:test";
import { type ApiRequest, locatorOf, requestOf, TOKEN_REQUEST } from "../../src/operations";

const LOCATOR = "01gRO0000016PIAYA2-2000";
const NAMES = Array.from({ length: 1_000 }, (_, at) => `Made_up_${at}__c`);

const EVERY: readonly ApiRequest[] = [
  { operation: "versions" },
  { operation: "root" },
  { operation: "objects" },
  { operation: "objects", since: "Tue, 29 Dec 2026 10:00:00 GMT" },
  { operation: "query", statement: "SELECT Id FROM Account", batchSize: 200 },
  { operation: "more", locator: LOCATOR, batchSize: 2_000 },
  ...NAMES.map((name) => ({ operation: "describe", name }) as const),
  ...Array.from(
    { length: 40 },
    (_, at) => ({ operation: "describeMany", names: NAMES.slice(at * 25, at * 25 + 25) }) as const,
  ),
];

test("every request is a GET, or a composite whose every part is a GET of a description", () => {
  for (const request of EVERY) {
    const { method, path, body } = requestOf(request);
    expect(path).toMatch(/^\/services\/data\//);
    if (request.operation !== "describeMany") {
      expect({ request, method, body }).toEqual({ request, method: "GET", body: undefined });
      continue;
    }
    expect({ method, path }).toEqual({ method: "POST", path: "/services/data/v67.0/composite" });
    const { allOrNone, compositeRequest: parts } = JSON.parse(body as string) as Record<string, any>;
    expect(allOrNone).toBe(false);
    expect(parts).toEqual(
      request.names.map((name, at) => ({
        method: "GET",
        url: `/services/data/v67.0/sobjects/${name}/describe/`,
        referenceId: `r${at}`,
      })),
    );
  }
  // The one other POST asks for a token.
  expect(TOKEN_REQUEST).toEqual({
    method: "POST",
    path: "/services/oauth2/token",
    form: { grant_type: "client_credentials" },
  });
});

test.each(["", "a/b", "..", "../query", "a%2Fb", "a b", "1a", "_a", "a-b", "a?b", "a#b", "é", "a\n", "a".repeat(256)])(
  "the name %j is refused before anything is sent",
  (name) => {
    for (const request of [
      { operation: "describe", name },
      { operation: "describeMany", names: ["Account", name] },
    ] as const) {
      expect(() => requestOf(request)).toThrow("This is no name of a Salesforce object. Nothing was sent.");
    }
  },
);

test("a statement is encoded, so that the + of a time zone stays one", () => {
  const statement = "SELECT Id FROM A WHERE D > 2026-01-01T00:00:00+02:00 AND N = 'a&b#c%d\u00e9'";
  const { query } = requestOf({ operation: "query", statement, batchSize: 200 });
  expect(query).toBe(
    "q=SELECT%20Id%20FROM%20A%20WHERE%20D%20%3E%202026-01-01T00%3A00%3A00%2B02%3A00%20AND%20N%20%3D%20'a%26b%23c%25d%C3%A9'",
  );
  expect(new URLSearchParams(query).get("q")).toBe(statement);
});

test("an address of more than 12,000 characters is refused before it is sent", () => {
  const of = (length: number) => ({ operation: "query", statement: "x".repeat(length), batchSize: 200 }) as const;
  const beside = "/services/data/v67.0/query/?q=".length;
  expect(requestOf(of(12_000 - beside)).query).toHaveLength(12_000 - beside + 2);
  expect(() => requestOf(of(12_001 - beside))).toThrow("This statement is too long for one request.");
  // What is encoded takes three times its length.
  expect(() => requestOf({ operation: "query", statement: ">".repeat(4_000), batchSize: 200 })).toThrow("too long");
});

test("of the address of the next records only a place of the known form is taken", () => {
  expect(locatorOf(`/services/data/v67.0/query/${LOCATOR}`)).toBe(LOCATOR);
  for (const address of [
    undefined,
    null,
    7,
    "",
    LOCATOR,
    `https://example.org/services/data/v67.0/query/${LOCATOR}`,
    `//example.org/services/data/v67.0/query/${LOCATOR}`,
    `/services/data/v66.0/query/${LOCATOR}`,
    `/services/data/v67x0/query/${LOCATOR}`,
    `/services/data/v67.0/query/${LOCATOR}/../../sobjects/`,
    `/services/data/v67.0/query/${LOCATOR}?q=x`,
    `/services/data/v67.0/query/${LOCATOR}\n`,
    "/services/data/v67.0/query/01g-2000",
    "/services/data/v67.0/query/01gRO0000016PIAYA2-",
    "/services/data/v67.0/queryAll/01gRO0000016PIAYA2-2000",
  ]) {
    expect(() => locatorOf(address)).toThrow("Salesforce named the next rows in a form this package does not know.");
  }
  expect(() => requestOf({ operation: "more", locator: "../sobjects", batchSize: 200 })).toThrow("does not know");
});
