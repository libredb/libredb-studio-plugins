/**
 * D1's provider, end to end through the record Studio's host serves: the real provider, the real transport and the
 * SDK's request against the loopback stand-in of Cloudflare's D1 REST API (tests/helpers/d1-server.ts).
 *
 * The stand-in answers in the shape a live D1 database answered in (tests/live/d1-live.ts reads one again).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { ANSWER_MAX_PARTS } from "../../src/answer";
import { d1ProviderImpl, NO_EGRESS_SERVICE, NO_READ_ONLY_MODE, ROUNDED_INTEGERS } from "../../src/provider";
import { ANSWER_MAX_BYTES, CLOUDFLARE_API, D1Transport, ERROR_MAX_CHARACTERS, MAY_HAVE_RUN } from "../../src/transport";
import { type Answer, type D1Server, failed, ok, result, startD1Server } from "../helpers/d1-server";
import { selfSignedPair } from "../helpers/self-signed";
import {
  ACCOUNT_ID,
  callContext,
  DATABASE_ID,
  openContext,
  opened,
  refusalOf,
  rejection,
  resultsOf,
  run,
  served,
  TOKEN,
} from "../helpers/served";

let server: D1Server;

beforeAll(async () => {
  server = await startD1Server();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.received.length = 0;
  server.answer = () => ok([result(["1"], [[1]])]);
});

/** A stand-in no other test connects to, for a test that counts connections, closed at the end of its block. */
async function ownServer(): Promise<D1Server & AsyncDisposable> {
  const own = await startD1Server();
  own.answer = () => ok([result(["1"], [[1]])]);
  return Object.assign(own, { [Symbol.asyncDispose]: () => own.close() });
}

const RAW_PATH = `/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/raw`;

describe("open", () => {
  test("the open proves the database with one SELECT 1 to the raw endpoint under the bearer token", async () => {
    await opened(server.port);
    expect(server.received).toEqual([
      { method: "POST", path: RAW_PATH, authorization: `Bearer ${TOKEN}`, body: { sql: "SELECT 1" } },
    ]);
  });

  test("a connection with no account ID is refused before anything is sent", async () => {
    const error = await rejection(served(server.port).open(openContext({ accountId: undefined })));
    expect(refusalOf(error)).toEqual({ kind: "config", message: expect.stringContaining("Account ID") });
    expect(server.received).toEqual([]);
  });

  test("a database ID holding a path character is refused before anything is sent", async () => {
    const error = await rejection(served(server.port).open(openContext({ database: "../../user/tokens" })));
    expect(refusalOf(error)).toEqual({ kind: "config", message: expect.stringContaining("Database ID") });
    expect(server.received).toEqual([]);
  });

  test("a connection with no API token is refused before anything is sent", async () => {
    const error = await rejection(served(server.port).open(openContext({ password: undefined })));
    expect(refusalOf(error)).toEqual({ kind: "config", message: expect.stringContaining("API token") });
    expect(server.received).toEqual([]);
  });

  test("a token Cloudflare refuses is an authentication failure carrying Cloudflare's words", async () => {
    server.answer = () => failed(403, [{ code: 10000, message: "Authentication error" }]);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error)).toEqual({
      kind: "authentication",
      message:
        "Cloudflare refused the API token for this account: Authentication error (HTTP 403). Check the token, its D1 permission and the Account ID.",
    });
  });

  test("an answer of 401 is an authentication failure", async () => {
    server.answer = () => failed(401, []);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error).kind).toBe("authentication");
  });

  test("a database the account does not hold is a configuration failure", async () => {
    server.answer = () => failed(404, [{ code: 7404, message: "The database could not be found" }]);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error)).toEqual({
      kind: "config",
      message: "Cloudflare found no such D1 database: The database could not be found (HTTP 404). Check both IDs.",
    });
  });

  test("a 403 that is no refused credential is a permission failure", async () => {
    server.answer = () => failed(403, [{ code: 7403, message: "not allowed here" }]);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error)).toEqual({ kind: "permission", message: expect.stringContaining("not allowed here") });
  });

  test("an open that fails leaves no connection behind", async () => {
    await using own = await ownServer();
    // A good status under a wrong envelope: after a failed status the SDK's request drops the socket by itself.
    own.answer = () => ({ status: 200, body: '{"success":true}' });
    await rejection(served(own.port).open(openContext()));
    expect(own.received).toHaveLength(1);
    await own.idle();
  });

  test.each(["refuseWrites", "readOnly"] as const)(
    "an open under %s is refused before anything is sent",
    async (rule) => {
      const ctx = openContext();
      const error = await rejection(served(server.port).open({ ...ctx, policy: { ...ctx.policy, [rule]: true } }));
      expect(refusalOf(error)).toEqual({ kind: "config", message: NO_READ_ONLY_MODE });
      expect(server.received).toEqual([]);
    },
  );
});

describe("console.execute", () => {
  test("a SELECT answers its columns and rows, and its row count", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () =>
      ok([
        result(
          ["id", "name"],
          [
            [1, "Ada"],
            [2, null],
          ],
        ),
      ]);
    const answer = await run(provider, handle, "SELECT id, name FROM people");
    expect(await resultsOf(answer)).toEqual([
      {
        fields: ["id", "name"],
        rows: [
          [1, "Ada"],
          [2, null],
        ],
        rowCount: 2,
      },
    ]);
    expect(answer.pageApplied).toBe(false);
    expect(server.received.at(-1)?.body).toEqual({ sql: "SELECT id, name FROM people" });
  });

  test("several statements answer one result each, in order, a write counting the rows it changed", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result([], [], { changes: 3, changed_db: true, rows_written: 3 }), result(["n"], [[3]])]);
    const answer = await run(provider, handle, "UPDATE t SET a = 1; SELECT COUNT(*) AS n FROM t");
    expect(await resultsOf(answer)).toEqual([
      { fields: [], rows: [], rowCount: 3 },
      { fields: ["n"], rows: [[3]], rowCount: 1 },
    ]);
  });

  // What a live database answers for 9007199254740993 and the least 64-bit integer: both rounded before they are sent.
  test.each([
    ["the integer past 2^53 it was rounded to", 9_007_199_254_740_992],
    ["the least 64-bit integer, rounded", -9_223_372_036_854_776_000],
  ])("%s stays a number, never text that looks exact, and brings the warning", async (_label, value) => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["n"], [[1]]), result(["big"], [[1], [value]])]);
    const answer = await run(provider, handle, "SELECT 1 AS n; SELECT big FROM t");
    const [, second] = await resultsOf(answer);
    expect(second?.rows).toEqual([[1], [value]]);
    expect(answer.warnings).toEqual([{ message: ROUNDED_INTEGERS }]);
  });

  test("a safe integer, a fraction, a REAL no integer reaches and digits in text bring no warning", async () => {
    const { provider, handle } = await opened(server.port);
    const row = [Number.MAX_SAFE_INTEGER, 1.5, 2e300, "9007199254740993", null];
    server.answer = () => ok([result(["a", "b", "c", "d", "e"], [row])]);
    const answer = await run(provider, handle, "SELECT * FROM t");
    expect((await resultsOf(answer))[0]?.rows).toEqual([row]);
    expect(answer.warnings).toEqual([]);
  });

  test("a repeated column name keeps both values under unique names", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["a", "a"], [[1, 2]])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT 1 AS a, 2 AS a"));
    expect(first?.fields).toEqual(["a", "a (2)"]);
    expect(first?.rows).toEqual([[1, 2]]);
  });

  test("a BLOB, which D1 sends as a list of its bytes, reaches the grid as those bytes", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["blob"], [[[1, 2, 255]], [[]]])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT x'0102FF' AS blob"));
    expect(first?.rows).toEqual([[Buffer.from([1, 2, 255])], [Buffer.alloc(0)]]);
  });

  test("a value of no form D1 has is its JSON text, so nothing is dropped", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["a", "b", "c", "d"], [[[256], [-1], [1.5], { x: 1 }]])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT * FROM t"));
    expect(first?.rows).toEqual([["[256]", "[-1]", "[1.5]", '{"x":1}']]);
  });

  test("a statement D1 refuses is a query failure carrying D1's own message", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => failed(400, [{ code: 7500, message: "no such table: missing: SQLITE_ERROR" }]);
    const error = await rejection(run(provider, handle, "SELECT * FROM missing"));
    expect(refusalOf(error)).toEqual({ kind: "query", message: "no such table: missing: SQLITE_ERROR" });
  });

  test("Cloudflare's own words are cut to a readable length", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => failed(400, [{ code: 7500, message: "x".repeat(100_000) }]);
    const { message } = refusalOf(await rejection(run(provider, handle, "SELECT 1")));
    expect(message).toBe(`${"x".repeat(ERROR_MAX_CHARACTERS)}...`);
  });

  test("a statement the API marks as failed is a query failure, never an empty result", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({
      status: 200,
      body: JSON.stringify({ success: true, errors: [], result: [{ success: false, error: "no such table: x" }] }),
    });
    expect(refusalOf(await rejection(run(provider, handle, "SELECT * FROM x")))).toEqual({
      kind: "query",
      message: `D1 reports that a statement failed: no such table: x. ${MAY_HAVE_RUN}`,
    });
    const long = { success: false, error: "x".repeat(100_000) };
    server.answer = () => ({ status: 200, body: JSON.stringify({ success: true, result: [long] }) });
    const { message } = refusalOf(await rejection(run(provider, handle, "SELECT * FROM x")));
    expect(message).toContain(`: ${"x".repeat(ERROR_MAX_CHARACTERS)}. ${MAY_HAVE_RUN}`);
  });

  test("an envelope marked as failed is a failure whatever its status", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({ status: 200, body: JSON.stringify({ success: false, errors: [], result: [] }) });
    expect(refusalOf(await rejection(run(provider, handle, "SELECT 1")))).toEqual({
      kind: "database",
      message: `Cloudflare's D1 API answered HTTP 200. ${MAY_HAVE_RUN}`,
    });
  });

  test("a rate limit is a database failure that names the status and ran nothing", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => failed(429, [{ code: 7429, message: "Too many requests" }]);
    const error = await rejection(run(provider, handle, "SELECT 1"));
    expect(refusalOf(error)).toEqual({
      kind: "database",
      message: "Cloudflare's D1 API answered Too many requests (HTTP 429)",
    });
  });

  test.each([
    ["no object", "<html>gateway</html>"],
    ["no result list", JSON.stringify({ success: true, errors: [], result: {} })],
    ["an entry that is no object", JSON.stringify({ success: true, result: [7] })],
    ["an entry with no results", JSON.stringify({ success: true, result: [{ success: true, meta: {} }] })],
    ["results as a list of objects", JSON.stringify({ success: true, result: [{ results: [{ a: 1 }] }] })],
    ["a column that is no text", JSON.stringify({ success: true, result: [{ results: { columns: [1], rows: [] } }] })],
    ["a row wider than its columns", JSON.stringify({ result: [{ results: { columns: ["a"], rows: [[1, 2]] } }] })],
    [
      "a row narrower than its columns",
      JSON.stringify({ result: [{ results: { columns: ["a", "b"], rows: [[1]] } }] }),
    ],
    ["no rows", JSON.stringify({ result: [{ results: { columns: ["a"] } }] })],
    ["a row that is no list", JSON.stringify({ result: [{ results: { columns: ["a"], rows: [{ a: 1 }] } }] })],
    [
      "a cell nested past any answer",
      `{"result":[{"results":{"columns":["a"],"rows":[[${"[".repeat(40)}${"]".repeat(40)}]]}}]}`,
    ],
    ["lists nested past any parser", `${"[".repeat(100_000)}${"]".repeat(100_000)}`],
  ])("an answer that holds %s is a database failure, never an empty result", async (_label, body) => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({ status: 200, body });
    const error = await rejection(run(provider, handle, "SELECT 1"));
    expect(refusalOf(error)).toEqual({
      kind: "database",
      message: `Cloudflare's D1 API answered something that is not its JSON envelope, so no result was read. ${MAY_HAVE_RUN}`,
    });
  });

  test("commas, brackets, quotes and backslashes inside a text count as no values", async () => {
    const { provider, handle } = await opened(server.port);
    const commas = ",".repeat(ANSWER_MAX_PARTS + 1);
    // The escaped quote comes before the commas and the escaped backslash ends the first text, so a scan that misread
    // either would count the commas of the first or of the second text.
    const row = [`"${"[".repeat(40)}${commas}\\`, commas];
    server.answer = () => ok([result(["a", "b"], [row])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT a, b FROM t"));
    // Compared without the matcher, which would print both texts.
    expect(first?.rows[0]?.every((value, index) => value === row[index])).toBe(true);
  });

  test("an answer of too many values is refused before it is parsed, and says how to ask for less", async () => {
    const { provider, handle } = await opened(server.port);
    const rows = `[0]${",[0]".repeat(ANSWER_MAX_PARTS / 2)}`;
    server.answer = () => ({ status: 200, body: `{"result":[{"results":{"columns":["a"],"rows":[${rows}]}}]}` });
    const error = await rejection(run(provider, handle, "SELECT a FROM t"));
    expect(refusalOf(error)).toEqual({
      kind: "database",
      message: expect.stringContaining("1,000,000 cells and rows"),
    });
    expect(refusalOf(error).message).toContain("add a LIMIT");
    expect(refusalOf(error).message).toEndWith(`. ${MAY_HAVE_RUN}`);
  });

  test("an answer past the byte bound is refused", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({ status: 200, body: " ".repeat(ANSWER_MAX_BYTES + 1) });
    const error = await rejection(run(provider, handle, "SELECT a FROM t"));
    expect(refusalOf(error)).toEqual({ kind: "database", message: expect.stringContaining(String(ANSWER_MAX_BYTES)) });
    expect(refusalOf(error).message).toEndWith(`. ${MAY_HAVE_RUN}`);
  });
});

describe("a statement whose outcome nobody knows", () => {
  /** The refusal of a write the stand-in answers with `answer`. */
  async function refusedWrite(answer: Answer | "drop" | "hold", ctx = callContext()) {
    const { provider, handle } = await opened(server.port);
    server.answer = () => answer;
    const page = { limit: 500, offset: 0 };
    return refusalOf(await rejection(provider.console.execute(handle, { statement: "DELETE FROM t", page }, ctx)));
  }

  test("a connection lost after the request was sent says that D1 may have run it", async () => {
    const { kind, message } = await refusedWrite("drop");
    expect(kind).toBe("connection");
    expect(message).toEndWith(`. ${MAY_HAVE_RUN}`);
  });

  test("a deadline that passes says so too, as a timeout", async () => {
    const { kind, message } = await refusedWrite("hold", callContext(300));
    expect(kind).toBe("timeout");
    expect(message).toEndWith(`. ${MAY_HAVE_RUN}`);
  });

  test("a call the host stops ends at once, as cancelled", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const { kind, message } = await refusedWrite("hold", { ...callContext(), signal: stop.signal });
    expect(kind).toBe("cancelled");
    expect(message).toEndWith(`. ${MAY_HAVE_RUN}`);
  });

  test("a server failure says so too", async () => {
    const { kind, message } = await refusedWrite(failed(502, []));
    expect(kind).toBe("database");
    expect(message).toBe(`Cloudflare's D1 API answered HTTP 502. ${MAY_HAVE_RUN}`);
  });

  test("a refusal without Cloudflare's own words, as a proxy gives it, says so too", async () => {
    const { kind, message } = await refusedWrite({ status: 408, body: "" });
    expect(kind).toBe("database");
    expect(message).toBe(`Cloudflare's D1 API answered HTTP 408. ${MAY_HAVE_RUN}`);
  });

  test("a connection that is refused sent nothing, and says nothing of the kind", async () => {
    const transport = new D1Transport(
      { scheme: "http", host: "127.0.0.1", port: REFUSED_LOOPBACK_PORT },
      { accountId: ACCOUNT_ID, databaseId: DATABASE_ID, token: TOKEN },
      () => dnsLookup as unknown as LookupFunction,
    );
    const { kind, message } = refusalOf(await rejection(transport.execute("DELETE FROM t", callContext().signal)));
    transport.close();
    expect(kind).toBe("connection");
    expect(message).not.toContain(MAY_HAVE_RUN);
  });

  test("a statement D1 refused, and undid, says nothing of the kind", async () => {
    const { message } = await refusedWrite(failed(400, [{ code: 7500, message: "UNIQUE constraint failed: t.id" }]));
    expect(message).toBe("UNIQUE constraint failed: t.id");
  });

  test("an open that got no answer says nothing of it, since it only reads", async () => {
    server.answer = () => "drop";
    const { kind, message } = refusalOf(await rejection(served(server.port).open(openContext())));
    expect(kind).toBe("connection");
    expect(message).not.toContain(MAY_HAVE_RUN);
  });
});

describe("health and close", () => {
  test("health reads the database size D1 reports after a SELECT 1", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["1"], [[1]], { size_after: 2_097_152 })]);
    const health = await provider.health(handle, callContext());
    expect(health).toMatchObject({ databaseSize: "2 MB", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] });
  });

  test("health with no size in the answer reads N/A", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["1"], [[1]], { size_after: undefined })]);
    expect(await provider.health(handle, callContext())).toMatchObject({ databaseSize: "N/A" });
  });

  test("health with no result at all is a failure", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([]);
    expect(refusalOf(await rejection(provider.health(handle, callContext()))).kind).toBe("database");
  });

  test("close sends nothing and leaves no connection behind", async () => {
    await using own = await ownServer();
    const { provider, handle } = await opened(own.port);
    expect(own.connections()).toBe(1);
    await provider.close(handle, callContext());
    await own.idle();
    expect(own.received).toHaveLength(1);
  });
});

describe("the network", () => {
  test("the package's own record asks the egress service for Cloudflare's API and for nothing else", async () => {
    const asked: string[] = [];
    const refusal = new Error("refused by the egress service");
    const socketEgress = {
      lookup: (host: string) => {
        asked.push(host);
        throw refusal;
      },
    };
    expect(CLOUDFLARE_API).toEqual({ scheme: "https", host: "api.cloudflare.com", port: 443 });
    expect(await rejection(d1ProviderImpl().open({ ...openContext(), socketEgress }))).toBe(refusal);
    expect(asked).toEqual(["api.cloudflare.com"]);
  });

  test("an open handed no egress service dials nothing", async () => {
    const error = await rejection(d1ProviderImpl().open({ ...openContext(), socketEgress: undefined }));
    expect(refusalOf(error)).toEqual({ kind: "config", message: NO_EGRESS_SERVICE });
  });

  test("a certificate nobody trusts is a connection failure, and the token is not sent", async () => {
    const secure = await startD1Server(selfSignedPair());
    try {
      const origin = { scheme: "https", host: "localhost", port: secure.port } as const;
      const error = await rejection(d1ProviderImpl({ origin }).open(openContext()));
      expect(refusalOf(error)).toEqual({ kind: "connection", message: expect.stringContaining("TLS connection to") });
      expect(secure.received).toEqual([]);
    } finally {
      await secure.close();
    }
  });

  test("an origin nothing listens on is a connection failure", async () => {
    const error = await rejection(served(REFUSED_LOOPBACK_PORT).open(openContext()));
    expect(refusalOf(error).kind).toBe("connection");
  });
});
