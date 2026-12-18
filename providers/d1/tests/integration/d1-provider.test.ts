/**
 * D1's provider, end to end through the record Studio's host serves: the real provider, the real transport and the
 * SDK's request against the loopback stand-in of Cloudflare's D1 REST API (tests/helpers/d1-server.ts).
 *
 * The stand-in answers in the shape Cloudflare's API reference documents for the `/raw` endpoint; no answer here was
 * captured from a live account.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type D1Server, failed, ok, result, startD1Server } from "../helpers/d1-server";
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
      message: expect.stringContaining("Authentication error"),
    });
  });

  test("an answer of 401 is an authentication failure", async () => {
    server.answer = () => failed(401, [{ code: 9109, message: "Invalid access token" }]);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error).kind).toBe("authentication");
  });

  test("a database the account does not hold is a configuration failure", async () => {
    server.answer = () => failed(404, [{ code: 7404, message: "Database not found" }]);
    const error = await rejection(served(server.port).open(openContext()));
    expect(refusalOf(error)).toEqual({ kind: "config", message: expect.stringContaining("Database not found") });
  });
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

  test("an integer past 2^53 arrives as its exact decimal text, never rounded", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({
      status: 200,
      body: `{"errors":[],"messages":[],"result":[{"results":{"columns":["big"],"rows":[[9007199254740993]]},"meta":{"changes":0},"success":true}],"success":true}`,
    });
    const [first] = await resultsOf(await run(provider, handle, "SELECT 9007199254740993 AS big"));
    expect(first?.rows).toEqual([["9007199254740993"]]);
  });

  test("a repeated column name keeps both values under unique names", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["a", "a"], [[1, 2]])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT 1 AS a, 2 AS a"));
    expect(first?.fields).toEqual(["a", "a (2)"]);
    expect(first?.rows).toEqual([[1, 2]]);
  });

  test("a cell that is neither text, a number nor null reaches the grid as its JSON text", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["blob"], [[[1, 2, 255]]])]);
    const [first] = await resultsOf(await run(provider, handle, "SELECT x'0102FF' AS blob"));
    expect(first?.rows).toEqual([["[1,2,255]"]]);
  });

  test("a statement D1 refuses is a query failure carrying D1's own message", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => failed(400, [{ code: 7500, message: "no such table: missing: SQLITE_ERROR" }]);
    const error = await rejection(run(provider, handle, "SELECT * FROM missing"));
    expect(refusalOf(error)).toEqual({ kind: "query", message: expect.stringContaining("no such table: missing") });
  });

  test("a rate limit or a server failure is a database failure naming the status", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => failed(503, [{ code: 7000, message: "Service unavailable" }]);
    const error = await rejection(run(provider, handle, "SELECT 1"));
    expect(refusalOf(error)).toEqual({ kind: "database", message: expect.stringContaining("503") });
  });

  test("an answer that is not Cloudflare's envelope is a database failure, never an empty result", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({ status: 200, body: "<html>gateway</html>" });
    const error = await rejection(run(provider, handle, "SELECT 1"));
    expect(refusalOf(error).kind).toBe("database");
  });

  test("an envelope whose result is not one entry per statement is a database failure", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ({ status: 200, body: JSON.stringify({ success: true, errors: [], result: {} }) });
    const error = await rejection(run(provider, handle, "SELECT 1"));
    expect(refusalOf(error).kind).toBe("database");
  });
});

describe("health and close", () => {
  test("health reads the database size D1 reports after a SELECT 1", async () => {
    const { provider, handle } = await opened(server.port);
    server.answer = () => ok([result(["1"], [[1]], { size_after: 2_097_152 })]);
    const health = await provider.health(handle, callContext());
    expect(health).toMatchObject({ databaseSize: "2.0 MB", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] });
  });

  test("close sends nothing", async () => {
    const { provider, handle } = await opened(server.port);
    const before = server.received.length;
    await provider.close(handle, callContext());
    expect(server.received.length).toBe(before);
  });
});

describe("the network", () => {
  test("an origin nothing listens on is a connection failure", async () => {
    const error = await rejection(served(REFUSED_LOOPBACK_PORT).open(openContext()));
    expect(refusalOf(error).kind).toBe("connection");
  });
});
