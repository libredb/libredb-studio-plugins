/** What an answer that is no success becomes: its kind, its sentence, and what of the server's text it repeats. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { PASSWORD } from "../helpers/credentials";

interface Given {
  readonly type?: string;
  readonly signedIn?: boolean;
}

const refused = (status: number, text: string, { type = "text/plain", signedIn = false }: Given = {}) => {
  const { kind, message } = refusalOf(
    { status, contentType: type, text },
    { secretForms: signedIn ? secretForms([PASSWORD]) : [] },
  );
  return [kind, message];
};

const HTML = { type: "text/html;charset=utf-8" };
const QUERY = "SELECT * { ?secret ?p 'of the user' }";
const qlever = (exception: string) =>
  JSON.stringify({ exception, query: QUERY, resultsize: 0, runtimeInformation: { x: "y".repeat(100_000) } }, null, 4);
const tomcat = (said: string) => `<!doctype html><html><body><h1>HTTP Status</h1><p>${said}</p></body></html>`;

const NO_QUERY =
  "The address does not take a query. Check Query path: it is the path of the query endpoint, such as /ds/query.";
const OWN_LIMIT =
  "The server ended the query at its own time limit. Narrow the query, or raise timeout= in Query path.";

describe("a sign-in", () => {
  test("is asked for, or was refused", () => {
    expect(refused(401, "")).toEqual([
      "authentication",
      "The server asks for a sign-in: write User and Password, or a token alone.",
    ]);
    expect(refused(401, "", { signedIn: true })).toEqual([
      "authentication",
      "The server refused the user name, the password or the token, or it asks for HTTP Digest, which this provider does not speak.",
    ]);
  });

  test("that may not is told the server's words", () => {
    expect(refused(403, "Access token was provided but it was invalid")).toEqual([
      "permission",
      "This sign-in may not run the query: Access token was provided but it was invalid.",
    ]);
    expect(refused(403, "No.")[1]).toBe("This sign-in may not run the query: No.");
    expect(refused(403, tomcat("x"), HTML)[1]).toBe("This sign-in may not run the query.");
  });
});

test.each([
  [404, "Unknown repository: nope", "The server has no such repository: Unknown repository: nope. Check Query path."],
  [404, "", NO_QUERY],
  [404, tomcat("Not found"), NO_QUERY],
  [405, "x", NO_QUERY],
  [406, "The accept header does not provide any accepted format", NO_QUERY],
  [415, "Unsupported MIME type: application/x-www-form-urlencoded", NO_QUERY],
  [400, "SPARQL Update: No 'update=' parameter", NO_QUERY],
  [400, "The URL query parameter update must be set", NO_QUERY],
  [418, "x", "The server answered HTTP 418."],
])("%i %j is about the address", (status, text, said) => {
  expect(refused(status, text)).toEqual(["connection", said]);
});

test.each([
  ['Parse error: Encountered " "}" "} "" at line 2, column 7.\n', 'Encountered " "}" "} "" at line 2, column 7.'],
  ["MALFORMED QUERY: QName 'foo:bar' uses an undefined prefix", "QName 'foo:bar' uses an undefined prefix"],
  ["error at 2:8: expected one of FILTER, [_]", "error at 2:8: expected one of FILTER, [_]"],
  [
    `Virtuoso 37000 Error SP030: SPARQL compiler, line 2: syntax error at '}' before '}'\n\nSPARQL query:\n${QUERY}`,
    "Virtuoso 37000 Error SP030: SPARQL compiler, line 2: syntax error at '}' before '}'",
  ],
  ["", "The server refused the query and gave no reason."],
])("a query the server refuses is told its reason: %j", (text, said) => {
  expect(refused(400, text)).toEqual(["query", said]);
});

test("the reason of an answer in JSON is its exception, whole or cut off behind it, and never the query", () => {
  const body = qlever('Invalid SPARQL query: "}" \u00e9\n at line 1');
  for (const text of [body, body.slice(0, 65_536)]) {
    expect(refused(400, text, { type: "application/json" })).toEqual([
      "query",
      'Invalid SPARQL query: "}" \u00e9 at line 1',
    ]);
  }
  expect(refused(400, '{"exception":5}', { type: "application/json" })[1]).toBe('{"exception":5}');
});

test.each([
  [408, ""],
  [504, tomcat("x")],
  [503, "Query timed out\n"],
  [503, tomcat("Query evaluation took too long")],
  [429, qlever("Operation timed out. Last operation: GroupBy")],
  [500, "Virtuoso S1TAT Error SR171: Transaction timed out"],
  [500, tomcat("java.util.NoSuchElementException: The iteration has been closed.")],
])("%i %j is the server's own time limit", (status, text) => {
  expect(refused(status, text)).toEqual(["timeout", OWN_LIMIT]);
});

test.each([
  [413, "query", "The query is longer than the server or its gateway takes."],
  [414, "query", "The query is longer than the server or its gateway takes."],
  [431, "query", "The query is longer than the server or its gateway takes."],
  [429, "database", "The server takes no more requests now: Slow down"],
  [500, "database", "Slow down"],
  [502, "database", "Slow down"],
  [503, "database", "Slow down"],
])("%i is %s", (status, kind, said) => {
  expect(refused(status, "Slow down")).toEqual([kind, said]);
});

test("a gateway's page is never quoted", () => {
  expect(refused(502, "<html>\r\n<center>nginx</center>", HTML)[1]).toBe(
    "The server or its gateway answered HTTP 502 and gave no reason.",
  );
  expect(refused(429, "<html>", HTML)[1]).toBe("The server takes no more requests now. Run the query again later.");
});

test("a text is quoted on one line, at most 400 characters, and withheld where it holds the password", () => {
  const long = String(refused(400, `a\r\n\tb\u202e${"c".repeat(1_000)}`)[1]);
  expect(long).toStartWith("a b\\u202ecc");
  expect(long.length).toBeLessThanOrEqual(403);
  expect(long).toEndWith("...");
  const held = `${"x".repeat(1_000)} ${PASSWORD}`;
  expect(refused(400, held, { signedIn: true })[1]).toBe(
    "(the server's text was withheld because it contained the configured credential)",
  );
  expect(refused(400, `Parse error: ${PASSWORD}`, { signedIn: true })[1]).not.toContain(PASSWORD);
});
