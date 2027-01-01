/** What each refusal of a server or of the gateway in front of it becomes. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import type { ApiRequest } from "../../src/routes";
import { secretForms } from "../../src/server-text";
import { BASIC, PASSWORD, TOKEN } from "../helpers/credentials";
import { htmlAnswer } from "../helpers/fake-server";

interface Case extends Partial<ApiRequest> {
  readonly status: number;
  readonly text?: string;
  readonly contentType?: string | null;
  readonly basePath?: string;
  readonly signedIn?: boolean;
}
const FORMS = secretForms([PASSWORD, BASIC, TOKEN]);
const refused = ({
  status,
  text = "",
  contentType = "text/plain; charset=utf-8",
  basePath = "/logs",
  signedIn = true,
  route = "query",
  answers,
}: Case) =>
  refusalOf(
    { status, contentType, text },
    {
      request: { route, ...(answers === undefined ? {} : { answers }) },
      basePath,
      secretForms: signedIn ? FORMS : [],
    },
  );
const HTML = String(htmlAnswer(400).body);
const NODE =
  'cannot connect to storage node at "http://vlstorage-2.internal:9428/internal/rpc/select/query": dial tcp4';
const TOO_LONG =
  "too big time range selected: [2026-12-20T10:00:00Z, 2026-12-22T10:59:59.999999999Z]; it cannot exceed -search.maxQueryTimeRange=24h0m0s; see https://docs.example/";
const TOO_LONG_SAID = "too big time range selected: [2026-12-20T10:00:00Z, 2026-12-22T10:59:59.999999999Z]";
const NO_MEMORY =
  'cannot execute query [_time:5m "a; not enough memory" | uniq by (_msg) limit 900]: cannot calculate [uniq by (_msg) limit 900]: not enough memory: the running queries may use up to 60MB together; possible solutions: retry the query later';
const MORE_MEMORY =
  "cannot execute query [* | sort by (_time) limit 502]: cannot calculate [sort by (_time) limit 502], since it requires more than 24MB of memory";
const MORE_MEMORY_SAID = "The server cannot run this query: it requires more than 24MB of memory.";
const NO_MEMORY_SAID = "not enough memory: the running queries may use up to 60MB together.";
const ENDED = "The server ended the query at its own time limit. Narrow the range or the query.";
const json = (error: string, status = 422) => JSON.stringify({ status: "error", errorType: String(status), error });

test.each<[string, Case, string, string]>([
  [
    "no sign-in",
    { status: 401, text: HTML, signedIn: false },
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
    { status: 403, route: "fields" },
    "permission",
    "This sign-in may not list stream fields.",
  ],
  [
    "nothing under the prefix",
    { status: 400, text: 'unsupported path requested: "/logs/select/logsql/stream_field_names"\n', route: "fields" },
    "connection",
    "VictoriaLogs does not answer under /logs/select. Check Path prefix.",
  ],
  [
    "a gateway without the address",
    { status: 404, text: HTML, route: "fields", basePath: "" },
    "connection",
    "VictoriaLogs does not answer under /select. Check Path prefix.",
  ],
  [
    "an address the server does not have",
    { status: 400, text: 'unsupported path requested: "/select/logsql/query_time_range"\n', route: "timeRange" },
    "query",
    "This server does not serve logsql/query_time_range.",
  ],
  [
    "a query that is too long",
    {
      status: 400,
      text: `the \`query\` arg length cannot exceed -search.maxQueryLen=16384 bytes; the current query length is 16385 bytes; query=${"* ".repeat(8_000)}`,
    },
    "query",
    "The query is longer than the 16,384 bytes this server takes. Shorten it.",
  ],
  [
    "a request that is too long",
    { status: 414, text: HTML },
    "query",
    "The query is longer than the server or its gateway takes. Shorten it.",
  ],
  [
    "a body that is too long",
    { status: 413, text: HTML },
    "query",
    "The query is longer than the server or its gateway takes. Shorten it.",
  ],
  [
    "a range that is too long",
    { status: 400, text: TOO_LONG },
    "query",
    `${TOO_LONG_SAID}. Write a shorter range in the first line.`,
  ],
  [
    "the same of a table over time",
    { status: 422, text: json(TOO_LONG), contentType: "application/json", route: "steps" },
    "query",
    `${TOO_LONG_SAID}. Write a shorter range in the first line.`,
  ],
  [
    "a range that is too long for the tree",
    { status: 400, text: TOO_LONG, route: "values" },
    "query",
    `${TOO_LONG_SAID}.`,
  ],
  [
    "too little memory for lines",
    { status: 400, text: NO_MEMORY, answers: "lines" },
    "query",
    `${NO_MEMORY_SAID} Read fewer lines with limit, or a shorter range.`,
  ],
  [
    "too little memory for rows",
    { status: 400, text: NO_MEMORY, answers: "rows" },
    "query",
    `${NO_MEMORY_SAID} Narrow the range or the query.`,
  ],
  [
    "a part of the storage that is gone",
    { status: 502, text: `cannot execute query [*]: ${NODE}` },
    "database",
    "Part of the server's storage does not answer, so the server refuses the query.",
  ],
  [
    "the same of a table over time",
    { status: 502, text: json(`cannot execute query [*]: ${NODE}`, 502), route: "steps" },
    "database",
    "Part of the server's storage does not answer, so the server refuses the query.",
  ],
  [
    "the same of a table over time in the words of 1.40",
    { status: 422, text: json(`cannot execute query [*]: ${NODE}`), contentType: "application/json", route: "steps" },
    "database",
    "Part of the server's storage does not answer, so the server refuses the query.",
  ],
  [
    "a query that names a storage node",
    { status: 422, text: json('cannot parse query ["storage node" |]: missing pipe'), route: "steps" },
    "query",
    'cannot parse query ["storage node" |]: missing pipe',
  ],
  [
    "too little memory for lines in the words of 1.40",
    { status: 400, text: MORE_MEMORY, answers: "lines" },
    "query",
    `${MORE_MEMORY_SAID} Read fewer lines with limit, or a shorter range.`,
  ],
  [
    "the same of a storage node, for rows",
    {
      status: 400,
      text: `cannot execute query [*]: unexpected response status code from "http://vlstorage-2.internal:9428/internal/select/query": 400; want 200; response: ${JSON.stringify(`${MORE_MEMORY}\n`)}`,
      answers: "rows",
    },
    "query",
    `${MORE_MEMORY_SAID} Narrow the range or the query.`,
  ],
  [
    "the server's own time",
    { status: 503, text: "the request couldn't be executed in 2.001 seconds; x" },
    "timeout",
    ENDED,
  ],
  ["the gateway's own time", { status: 504, text: HTML }, "timeout", ENDED],
  [
    "a server that is busy",
    { status: 503, text: "couldn't start executing the request in 1.191 seconds, since -search.max" },
    "database",
    "The server is busy with other queries and did not start this one. Run it again later.",
  ],
  [
    "a table over time of a query without one",
    { status: 422, text: json("missing `| stats ...` pipe in the query [*]"), route: "steps" },
    "query",
    "step asks for a table over time, and this query has no | stats at its end. Add one, or take step out.",
  ],
  [
    "a query that is none",
    { status: 400, text: "cannot parse `query` arg [* |]: missing query; context: [* |]\n" },
    "query",
    "cannot parse `query` arg [* |]: missing query; context: [* |]",
  ],
  ["JSON without an error", { status: 400, text: '{"a":1}' }, "query", '{"a":1}'],
  ["JSON that is none", { status: 400, text: "{x" }, "query", "{x"],
  ["a page", { status: 400, text: HTML, contentType: null }, "connection", "The server answered HTTP 400."],
  [
    "a page by its type",
    { status: 400, text: "no", contentType: "text/html" },
    "connection",
    "The server answered HTTP 400.",
  ],
  [
    "too many requests",
    { status: 429, text: "too many requests" },
    "database",
    "The server takes no more requests now: too many requests",
  ],
  [
    "too many requests without a word",
    { status: 429 },
    "database",
    "The server takes no more requests now: it gave no reason.",
  ],
  ["a fault", { status: 500, text: "broken\n" }, "database", "broken"],
  [
    "a page of the gateway",
    { status: 502, text: HTML },
    "database",
    "The server or its gateway answered HTTP 502 and gave no reason.",
  ],
])("%s", (_what, given, kind, message) => {
  const error = refused(given);
  expect<unknown>({ kind: error.kind, message: error.message, status: error.facts.status }).toEqual({
    kind,
    message,
    status: given.status,
  });
});

test("what the package acts on is told apart from a query that holds the same words", () => {
  expect(refused({ status: 400, text: NO_MEMORY }).facts).toEqual({ status: 400, outOfMemory: true });
  const unknown = 'unsupported path requested: "/select/buildinfo"';
  expect(refused({ status: 400, text: unknown, route: "buildInfo" }).facts).toEqual({ status: 400, unknownPath: true });
  expect(refused({ status: 404, text: HTML, route: "buildInfo" }).facts).toEqual({ status: 404 });
  expect(refused({ status: 400, text: MORE_MEMORY }).facts).toEqual({ status: 400, outOfMemory: true });
  for (const words of [
    "not enough memory: the running queries may use up to",
    "since it requires more than 24MB of memory",
    unknown,
    "too big time range selected",
  ]) {
    const text = `cannot parse \`query\` arg ["${words}" |]: missing query`;
    expect(refused({ status: 400, text })).toMatchObject({ message: text, facts: { status: 400 } });
  }
});

describe("the server's words", () => {
  test("stand on one line, and the repeated query is left out of their middle", () => {
    expect(refused({ status: 400, text: "a\r\nb\tc\u202e\n" }).message).toBe("a b c\\u202e");
    expect(refused({ status: 400, text: "x".repeat(600) }).message).toBe("x".repeat(600));
    const long = `cannot parse \`query\` arg [${"word ".repeat(3_000)}]: unexpected token ")"`;
    const { message } = refused({ status: 400, text: long });
    expect(message).toBe(`${long.slice(0, 200)} ... ${long.slice(-380)}`);
    expect(refused({ status: 400, text: "\u{1f600}".repeat(1_000) }).message.isWellFormed()).toBeTrue();
  });

  test("of a long query end where the server stopped reading it, without the rest of the query", () => {
    const [front, rest] = ["a:b or ".repeat(300), `) or ${"c:d or ".repeat(300)}`];
    const stopped = `cannot parse query [${front}${rest}]: unexpected unparsed tail after [${front.trim()}]; context: [${front.slice(-49)})]`;
    const { message } = refused({ status: 400, text: `${stopped}; tail: [${rest}]` });
    expect(message).toBe(`${stopped.slice(0, 200)} ... ${stopped.slice(-380)}`);
  });

  test("of a query that is not that long are shown whole up to that place", () => {
    const rest = `) or ${"c:d or ".repeat(45)}`;
    const stopped = `cannot parse query [a:b${rest}]: unexpected unparsed tail after [a:b]; context: [a:b)]`;
    expect(refused({ status: 400, text: `${stopped}; tail: [${rest}]` }).message).toBe(stopped);
  });

  test("are left out where they hold a form of the credential", () => {
    for (const secret of [PASSWORD, BASIC, TOKEN, encodeURIComponent(PASSWORD)]) {
      for (const text of [
        `you sent ${secret}`,
        json(secret),
        NO_MEMORY.replace("a;", secret),
        `${TOO_LONG_SAID}${secret}`,
      ]) {
        for (const status of [400, 429, 500]) expect(refused({ status, text }).message).not.toContain(secret);
      }
    }
    expect(refused({ status: 400, text: NO_MEMORY.replace("a;", PASSWORD) }).message).toBe(
      "The server has not enough memory for this query. Narrow the range or the query.",
    );
  });
});

test.each([
  "the `query` arg length cannot exceed -search.maxQueryLen=",
  "too big time range selected",
  "cannot execute query [",
  "storage ",
  "1",
  "\\u0061",
  " ",
  "\ufffd",
  '{"',
])("a text of %j over and over is read at once", (piece) => {
  const started = performance.now();
  refused({ status: 500, text: piece.repeat(Math.ceil(65_536 / piece.length)) });
  refused({ status: 502, text: piece.repeat(Math.ceil(65_536 / piece.length)) });
  refused({ status: 400, text: piece.repeat(Math.ceil(65_536 / piece.length)) });
  expect(performance.now() - started).toBeLessThan(500);
});
