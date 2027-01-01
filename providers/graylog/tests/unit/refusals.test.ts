/** What each refusal of a server, of the gateway in front of it and of a search becomes. */
import { describe, expect, test } from "bun:test";
import { failureOf, refusalOf } from "../../src/refusals";
import type { RouteName } from "../../src/routes";
import { secretForms } from "../../src/server-text";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { htmlAnswer } from "../helpers/fake-server";

interface Case {
  readonly status: number;
  readonly text?: string;
  readonly contentType?: string | null;
  readonly route?: RouteName;
}
const FORMS = secretForms([PASSWORD, BASIC, TOKEN]);
const context = (route: RouteName = "search", query = "level:3") => ({
  request: { route, query },
  basePath: "/logs",
  secretForms: FORMS,
});
const refused = ({ status, text = "", contentType = "application/json", route }: Case) =>
  refusalOf({ status, contentType, text }, context(route));
const HTML = String(htmlAnswer(400).body);
const own = (type: string, message: string, more: object = {}) => JSON.stringify({ type, message, ...more });
const ID = "6b371bce449fd658c3ae420a";
const OTHER = "6b371bce449fd658c3ae420b";
const missing = (streams: unknown) => own("MissingStreamPermission", "Not authorized to access streams.", { streams });
const FORM_REFUSED =
  "Graylog did not take the form of this request. This version may be too new or too old for the provider.";
const NO_STREAM = "This sign-in may read no stream. Ask for a stream to be shared with it.";
const TOO_LONG = "The query is longer than the server or its gateway takes. Shorten it.";

test.each<[string, Case, string, string]>([
  [
    "a wrong sign-in",
    { status: 401, contentType: null },
    "authentication",
    "The server refused the user name, the password or the token. Check User and Password, or the token.",
  ],
  ["a query that is not allowed", { status: 403 }, "permission", "This sign-in may not run this query."],
  [
    "a list that is not allowed",
    { status: 403, route: "streams", text: HTML },
    "permission",
    "This sign-in may not list streams.",
  ],
  [
    "a stream of others",
    { status: 403, text: missing([ID]) },
    "permission",
    `This sign-in may not read the stream ${ID}.`,
  ],
  [
    "two streams of others",
    { status: 403, text: missing([ID, OTHER]) },
    "permission",
    `This sign-in may not read these streams: ${ID}, ${OTHER}.`,
  ],
  ["no stream at all", { status: 403, text: missing([]) }, "permission", NO_STREAM],
  ["ids that are none", { status: 403, text: missing(["<b>", 5]) }, "permission", NO_STREAM],
  [
    "a path that is none of Graylog's",
    { status: 404, route: "system", contentType: null },
    "connection",
    "Graylog does not answer under /logs/api. Check Path prefix.",
  ],
  [
    "an address the server does not have",
    { status: 404, route: "storage" },
    "query",
    "This server does not serve system/indexer/cluster/health.",
  ],
  [
    "a gateway that takes a header out",
    {
      status: 400,
      text: own("ApiError", 'CSRF protection header is missing. Please add a "X-Requested-By" header to your request.'),
    },
    "database",
    "A gateway in front of Graylog takes out the header X-Requested-By, which Graylog asks for.",
  ],
  [
    "a member a newer version does not know",
    { status: 400, text: own("RequestError", "Unable to map property nosuch.\nKnown properties include: query") },
    "database",
    FORM_REFUSED,
  ],
  [
    "the same of an older one",
    { status: 400, text: own("ApiError", "Unable to map property nosuch.") },
    "database",
    FORM_REFUSED,
  ],
  ["a page", { status: 400, text: HTML, contentType: null }, "connection", "The server answered HTTP 400."],
  [
    "a page by its type",
    { status: 400, text: "no", contentType: "text/html" },
    "connection",
    "The server answered HTTP 400.",
  ],
  [
    "another server",
    { status: 400, text: '{"error":"no handler found for uri [/api/system]"}' },
    "connection",
    'The server answered HTTP 400: {"error":"no handler found for uri [/api/system]"}',
  ],
  ["a body that is too long", { status: 413, text: HTML }, "query", TOO_LONG],
  ["a long address", { status: 414 }, "query", TOO_LONG],
  [
    "too many requests",
    { status: 429, text: "slow down" },
    "database",
    "The server takes no more requests now: slow down",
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
    "The gateway in front of Graylog ended the request at its own time limit. Narrow the range or the query.",
  ],
  [
    "a server without memory",
    { status: 500, text: "<html><pre>java.lang.OutOfMemoryError: Java heap space</pre></html>" },
    "database",
    "Graylog had no memory left for this request. Ask for fewer messages or a shorter range, and wait some minutes.",
  ],
  ["a fault", { status: 500, text: own("ApiError", "broken\n") }, "database", "broken"],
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
  [
    "the storage's own port",
    { status: 400, route: "system", text: '{"error":"no handler found for uri [/api/system]"}' },
    "connection",
    "The server answered HTTP 400, as Graylog does not here. Check Host, Port and Path prefix.",
  ],
  ["another status", { status: 418, text: "teapot" }, "connection", "The server answered HTTP 418: teapot"],
])("%s", (_what, given, kind, message) => {
  const error = refused(given);
  expect<unknown>({ kind: error.kind, message: error.message, status: error.status }).toEqual({
    kind,
    message,
    status: given.status,
  });
});

const OF_STORAGE = "Unable to perform search query: \n\nOpenSearch exception";
const DONE = { done: true, cancelled: false, completed_exceptionally: false };
const inQuery = (description: unknown) => ({
  execution: DONE,
  results: { q: { errors: [{ type: "search_type", description }], state: "COMPLETED", search_types: {} } },
});
const PARSE =
  "Graylog cannot read this query. A quote, a bracket or an operator may be left over, or it has more parts than the storage takes. A word that begins with * or ? is taken only where Graylog is set to allow it.";
const RANGE = "Graylog is set to search a shorter range only. Write a shorter one in the first line.";
const NO_REASON = "Graylog ended the search and gave no reason.";
const INCOMPLETE = "Graylog ended this search before it was complete. Narrow the range or the query.";

describe("a search that is answered with 200", () => {
  test("and no error is none, whatever its state is called", () => {
    const answer = { execution: DONE, results: { q: { errors: [], state: "COMPLETED", search_types: {} } } };
    expect(failureOf(answer, context())).toBeUndefined();
    expect(failureOf({ ...answer, errors: [] }, context())).toBeUndefined();
  });

  test.each([
    [
      "the range limit of 7.2, whose results are empty",
      {
        execution: { done: true, cancelled: false, completed_exceptionally: true },
        results: {},
        errors: [{ type: "query_time_range_limit", description: "Search out of allowed time range limit" }],
      },
      "query",
      RANGE,
    ],
    [
      "the range limit of 6.0, which is not done",
      {
        execution: { done: false, cancelled: false, completed_exceptionally: false },
        results: {},
        errors: [{ type: "query", description: "Search out of allowed time range limit" }],
      },
      "query",
      RANGE,
    ],
    [
      "a bracket left open",
      inQuery(`${OF_STORAGE} [type=query_shard_exception, reason=Failed to parse query [lvl:(error]].`),
      "query",
      PARSE,
    ],
    [
      "more parts than the storage takes",
      inQuery("Unable to perform search query: \n\nYour query exceeded the maxClauseCount setting of OpenSearch."),
      "query",
      "The query has more parts than the storage takes.",
    ],
    [
      "a search that failed in every part, which the older version says of any mistake",
      inQuery("OpenSearch exception [type=search_phase_execution_exception, reason=all shards failed]."),
      "query",
      "The storage could not run this query and gives no reason. A quote, a bracket or an operator may be left over, a word may begin with * or ?, or a figure or a group may be over a field of text.",
    ],
    [
      "a figure over text",
      inQuery(
        `${OF_STORAGE} [type=illegal_argument_exception, reason=Field [zip] of type [keyword] is not supported for aggregation [avg]].`,
      ),
      "query",
      "avg needs a field of numbers, and zip is text in one of the indices.",
    ],
    [
      "a group by full text",
      inQuery(`${OF_STORAGE} [type=script_exception, reason=runtime error].`),
      "query",
      "Graylog cannot group by one of these fields: a field of full text, such as message, has no groups.",
    ],
    [
      "too many rows",
      inQuery(
        "OpenSearch exception [type=too_many_buckets_exception, reason=Trying to create too many buckets. Must be less than or equal to: [65535] but was [74813]. This limit can be set by changing the [search.max_buckets] cluster level setting.].",
      ),
      "query",
      "These groups and steps make more than the 65535 rows the storage takes. Take a longer step, a shorter range or fewer groups.",
    ],
    [
      "another text",
      inQuery("No series handler registered for: nosuch."),
      "query",
      "No series handler registered for: nosuch.",
    ],
    ["the text null", inQuery("null"), "database", NO_REASON],
    ["an empty text", inQuery(""), "database", NO_REASON],
    ["no text", inQuery(null), "database", NO_REASON],
    ["one that was stopped", { execution: { ...DONE, cancelled: true }, results: {} }, "database", INCOMPLETE],
    ["one that broke", { execution: { ...DONE, completed_exceptionally: true }, results: {} }, "database", INCOMPLETE],
    ["one that goes on", { execution: { ...DONE, done: false }, results: {} }, "database", INCOMPLETE],
  ])("%s", (_what, answer, kind, message) => {
    const error = failureOf(answer, context());
    expect<unknown>({ kind: error?.kind, message: error?.message }).toEqual({ kind, message });
  });

  test("that is another document is no answer of Graylog", () => {
    for (const answer of [
      undefined,
      null,
      [],
      {},
      { results: {} },
      { execution: {} },
      { execution: [], results: [] },
    ]) {
      expect(failureOf(answer, context())?.message).toContain("not one of Graylog");
    }
  });

  test("leaves the query out, whose own words are not taken for the server's", () => {
    const query = `script_exception OR "Failed to parse query" ${"x ".repeat(8_000)}`.trim();
    const error = failureOf(inQuery(`A new failure for [${query}] in [graylog_0].`), context("search", query));
    expect(error?.message).toBe("A new failure for [...] in [graylog_0].");
  });
});

describe("the server's words", () => {
  test("stand in one line, are cut, and show what is drawn as nothing", () => {
    expect(failureOf(inQuery("a\n\n b\u202e"), context())?.message).toBe("a b\\u202e");
    expect(refused({ status: 500, text: "x".repeat(3_000) }).message).toBe(`${"x".repeat(2_000)}...`);
  });

  test("are left out where they hold a form of the credential", () => {
    for (const secret of [PASSWORD, BASIC, TOKEN, encodeURIComponent(PASSWORD)]) {
      for (const status of [400, 429, 500]) {
        expect(refused({ status, text: `you sent ${secret}` }).message).not.toContain(secret);
        expect(refused({ status, text: own("ApiError", `you sent ${secret}`) }).message).not.toContain(secret);
      }
      const field = `Field [${secret}] of type [keyword] is not supported for aggregation [avg]`;
      for (const text of [`you sent ${secret}`, field]) {
        expect(failureOf(inQuery(text), context())?.message).not.toContain(secret);
      }
    }
  });
});

test("a search that ends without a reason is told what asks for less", () => {
  const request = { route: "search", askForLess: " Take a longer step." } as const;
  const error = failureOf(inQuery("null"), { request, basePath: "", secretForms: [] });
  expect(error?.message).toBe(`${NO_REASON} Take a longer step.`);
});

test.each([
  "too_many_buckets",
  "Field [",
  "exceeded the maxClauseCount",
  "] of type [",
  "1",
  "\\u0061",
  " ",
  "\ufffd",
  "[",
])("a text of %j over and over is read at once", (piece) => {
  const text = piece.repeat(Math.ceil(65_536 / piece.length));
  const started = performance.now();
  refused({ status: 500, text });
  refused({ status: 400, text });
  failureOf(inQuery(text), context());
  failureOf(inQuery(text.repeat(4)), context());
  expect(performance.now() - started).toBeLessThan(1_000);
});
