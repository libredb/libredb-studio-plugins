/** What each refusal of a server or of the gateway in front of it becomes. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import type { RouteName } from "../../src/routes";
import { secretForms } from "../../src/server-text";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { htmlAnswer } from "../helpers/fake-server";

interface Case {
  readonly status: number;
  readonly text?: string;
  readonly contentType?: string | null;
  readonly route?: RouteName;
  readonly basePath?: string;
  readonly signedIn?: boolean;
}
const FORMS = secretForms([PASSWORD, BASIC, TOKEN]);
const refused = ({ status, text = "", contentType = "text/plain", signedIn = true, ...rest }: Case) =>
  refusalOf(
    { status, contentType, text },
    { route: "queryRange", basePath: "/logs", secretForms: signedIn ? FORMS : [], ...rest },
  );
const SERIES =
  "maximum number of series (3) reached for a single query; consider reducing query cardinality by adding more specific stream selectors";
const LONG = "the query time range exceeds the limit (query length: 960h1m0s, limit: 30d1h)";
const HTML = String(htmlAnswer(400).body);

test.each<[string, Case, string, string]>([
  [
    "no tenant",
    { status: 401, text: "no org id\n" },
    "authentication",
    "This server asks for a tenant: write it in Tenant.",
  ],
  [
    "no sign-in",
    { status: 401, text: "no\n", signedIn: false },
    "authentication",
    "The server asks for a sign-in: write User and Password, or a token alone.",
  ],
  [
    "a wrong sign-in",
    { status: 401, text: HTML },
    "authentication",
    "The server refused the user name, the password or the token.",
  ],
  ["a query that is not allowed", { status: 403 }, "permission", "This sign-in may not run this query."],
  [
    "a listing that is not allowed",
    { status: 403, route: "labels" },
    "permission",
    "This sign-in may not list labels.",
  ],
  [
    "a path that is none of Loki's",
    { status: 404, route: "labels", text: "404 page not found\n" },
    "connection",
    "Loki does not answer under /logs/loki/api/v1. Check Path prefix.",
  ],
  [
    "an address an older server does not have",
    { status: 404, route: "limits" },
    "query",
    "This server does not serve drilldown-limits.",
  ],
  [
    "a mistake",
    { status: 400, text: "parse error at line 1, col 6: syntax error\n" },
    "query",
    "parse error at line 1, col 6: syntax error",
  ],
  [
    "a range that is too long",
    { status: 400, text: LONG },
    "query",
    `${LONG}. Write a shorter range in the first line.`,
  ],
  ["a range that is too long for the tree", { status: 400, text: LONG, route: "labels" }, "query", LONG],
  ["too many series", { status: 400, text: SERIES }, "query", SERIES],
  ["a page", { status: 400, text: HTML, contentType: null }, "connection", "The server answered HTTP 400."],
  [
    "a page by its type",
    { status: 400, text: "no", contentType: "text/html" },
    "connection",
    "The server answered HTTP 400.",
  ],
  [
    "a long address",
    { status: 414, text: HTML },
    "query",
    "The query makes an address longer than the server or its gateway takes. Shorten it.",
  ],
  [
    "a long header",
    { status: 431 },
    "query",
    "The query makes an address longer than the server or its gateway takes. Shorten it.",
  ],
  [
    "too many requests",
    { status: 429, text: "too many outstanding requests" },
    "database",
    "The server takes no more requests now: too many outstanding requests",
  ],
  [
    "too many requests without a word",
    { status: 429 },
    "database",
    "The server takes no more requests now: it gave no reason.",
  ],
  [
    "the gateway's own time",
    { status: 504, text: HTML },
    "timeout",
    "The server ended the query at its own time limit. Narrow the range or the labels.",
  ],
  [
    "the server's own time",
    { status: 500, text: "rpc error: context deadline exceeded" },
    "timeout",
    "The server ended the query at its own time limit. Narrow the range or the labels.",
  ],
  ["a fault", { status: 500, text: "broken\n" }, "database", "broken"],
  [
    "a fault without a word",
    { status: 503 },
    "database",
    "The server or its gateway answered HTTP 503 and gave no reason.",
  ],
  [
    "a page of the gateway",
    { status: 502, text: HTML },
    "database",
    "The server or its gateway answered HTTP 502 and gave no reason.",
  ],
  ["another status", { status: 418, text: "teapot" }, "query", "teapot"],
])("%s", (_what, given, kind, message) => {
  const error = refused(given);
  expect<unknown>({ kind: error.kind, message: error.message, status: error.facts.status }).toEqual({
    kind,
    message,
    status: given.status,
  });
});

describe("what the server states beside its words", () => {
  test("the entry limit", () => {
    const text = "max entries limit per query exceeded, limit > max_entries_limit_per_query (5001 > 5000)\n";
    expect(refused({ status: 400, text }).facts).toEqual({ status: 400, entryLimit: 5000 });
    const older = "max entries limit per query exceeded, limit > max_entries_limit (406 > 200)\n";
    expect(refused({ status: 400, text: older }).facts).toEqual({ status: 400, entryLimit: 200 });
    expect(refused({ status: 400, text: `x ${text}` }).facts).toEqual({ status: 400 });
    expect(refused({ status: 500, text }).facts).toEqual({ status: 500 });
  });

  test("a part its own processes could not hand over", () => {
    const text =
      "rpc error: code = ResourceExhausted desc = trying to send message larger than max (20005209 vs. 4194304)";
    expect(refused({ status: 500, text }).facts).toEqual({ status: 500, partTooLarge: true });
    expect(refused({ status: 400, text }).facts).toEqual({ status: 400 });
  });
});

describe("the server's words", () => {
  test("keep their line breaks and are cut", () => {
    expect(refused({ status: 400, text: "a\nb\n" }).message).toBe("a\nb");
    expect(refused({ status: 400, text: "x".repeat(3_000) }).message).toBe(`${"x".repeat(2_000)}...`);
  });

  test("are left out where they hold a form of the credential", () => {
    for (const secret of [PASSWORD, BASIC, TOKEN, encodeURIComponent(PASSWORD)]) {
      for (const status of [400, 429, 500]) {
        expect(refused({ status, text: `you sent ${secret}` }).message).not.toContain(secret);
      }
    }
  });
});

test.each([
  "max entries limit per query exceeded, limit > max_entries_limit_per_query (",
  "rpc error: code = ResourceExhausted ",
  "context deadline ",
  "1",
  "\\u0061",
  " ",
  "\ufffd",
])("a text of %j over and over is read at once", (piece) => {
  const started = performance.now();
  refused({ status: 500, text: piece.repeat(Math.ceil(65_536 / piece.length)) });
  refused({ status: 400, text: piece.repeat(Math.ceil(65_536 / piece.length)) });
  expect(performance.now() - started).toBeLessThan(500);
});
