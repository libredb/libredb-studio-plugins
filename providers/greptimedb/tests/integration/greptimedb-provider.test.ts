/**
 * The whole record as Studio's host reaches it, over a server that replays what GreptimeDB was captured to answer and
 * answers what a test scripts: the open, a run with its page, the gate before it, every way a run ends, and the calls
 * of the tree and the panels.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import { VERSION_QUERY } from "../../src/opening";
import { READ_KINDS, WRITE_KINDS } from "../live/kinds";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD, USER } from "../helpers/credentials";
import { loopbackEgress, passThroughEgress } from "../helpers/egress";
import {
  affected,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  records,
  table,
} from "../helpers/fake-server";
import { callContext, openContext, type Opening, pull, readAll, refusalOf, served } from "../helpers/served";

const record = served();
let server: FakeServer;
const handles: ServedHandle[] = [];

beforeEach(async () => {
  server = await fakeServer();
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => record.close(handle, callContext())));
  await server.close();
});

async function open(opening: Opening = {}): Promise<ServedHandle> {
  const { handle } = await record.open(openContext(server.port, opening));
  handles.push(handle);
  return handle;
}
const guarded = (opening: Opening = {}) => open({ ...opening, policy: { refuseWrites: true } });

const ALL = { unlimited: true } as const;
const run = (
  handle: ServedHandle,
  statement: string,
  more: Partial<ExecuteRequest> = {},
  call: Parameters<typeof callContext>[0] = {},
) => record.console.execute(handle, { statement, page: ALL, ...more } as ExecuteRequest, callContext(call));

/** The front of an answer whose first row is followed by enough of others that it is told apart from the end. */
const FRONT = JSON.stringify(records(["x Int64"], [[1]])).split("]]")[0] ?? "";
const streaming =
  (then?: (response: ServerResponse) => void): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write(`${FRONT}],${Array.from({ length: 40 }, () => "[2]").join(",")},`);
    then?.(response);
    return undefined;
  };
const silent: Handler = () => undefined;

const CANCELLED = "The statement was cancelled.";
const READ_CLOSED =
  "The statement was cancelled. The connection to the server was closed, and the server may go on computing it for some time.";
const NEVER_SENT = "The statement was cancelled before it was sent. Nothing was run.";
const WRITE_CLOSED =
  "The connection to the server was closed. An INSERT or DELETE ends there and keeps the rows it changed by then; a CREATE, ALTER or DROP is carried out. Look at the data before you run it again.";

describe.each(VERSIONS)("GreptimeDB %s", (version) => {
  beforeEach(() => {
    for (const [name, answer] of Object.entries(capturedAnswers(version))) server.answers.set(name, answer);
  });

  test("opens, and answers its health, tree, sources, panels and cautions", async () => {
    const handle = await open({ connection: { database: "shop" } });
    expect((await record.health(handle, callContext())).description).toBe(`GreptimeDB ${version}`);
    const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
    const container = ["shop"];
    const { containers = [] } = (await tree({ action: "containers" })) as { containers?: { name: string }[] };
    expect(containers.map(({ name }) => name)).toContain("my-db");
    expect(containers.filter((each) => (each as { isSessionDefault?: boolean }).isSessionDefault)).toMatchObject([
      { name: "shop" },
    ]);
    expect(await tree({ action: "count", container })).toMatchObject({
      counts: { table: { count: 11 }, view: { count: 3 }, flow: { count: 1 } },
    });
    expect(await tree({ action: "list", container, kind: "view" })).toMatchObject({ objects: [{}, {}, {}] });
    expect(await tree({ action: "describe", path: ["shop", "plain"], kind: "table" })).toMatchObject({
      detail: { columns: [{ name: "n" }, { name: "txt" }, { name: "ts" }] },
    });
    expect(await tree({ action: "describeMany", container, kind: "table" })).toMatchObject({
      details: Array.from({ length: 11 }, () => ({})),
    });
    expect(await tree({ action: "describeMany", container, kind: "view" })).toMatchObject({ details: [{}, {}] });
    const source = await record.objects?.source?.(handle, { path: ["shop", "cpu"], kind: "table" }, callContext());
    expect(source?.parts.map(({ id }) => id)).toEqual(["definition", "state", "partitions", "regions"]);
    const panel = (request: object) => record.monitoring?.panel?.(handle, request as never, callContext());
    expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version, tableCount: 12 } });
    expect(await panel({ panel: "tables" })).toHaveProperty("tables");
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
    expect(server.requests.every(({ params }) => params.db === "shop")).toBe(true);
  });

  test("shows every type with its exact value", async () => {
    const answer = await run(await guarded(), "SELECT * FROM shop.types ORDER BY k");
    const names = answer.results[0]?.columns.map(({ name }) => name) ?? [];
    const { rows } = await readAll(answer);
    const [bound, ordinary, empty, none] = rows.map((row) =>
      Object.fromEntries(row.map((cell, at) => [names[at], cell])),
    );
    expect(bound).toEqual({
      k: 1,
      small: -5e-324,
      i8: -128,
      i64: "-9223372036854775808",
      i64s: 9007199254740991,
      u64: "18446744073709551615",
      f32: 1.5,
      f64: 1.7976931348623157e308,
      dec: "1234567890123456789012345678.0123456789",
      b: true,
      s: "",
      bin: "0x00ff10",
      d: "9999-12-31",
      t0: "1969-12-31T23:59:59Z",
      t3: "1969-12-31T23:59:59.999Z",
      t6: "1969-12-31T23:59:59.999999Z",
      t9: "1969-12-31T23:59:59.999999999Z",
      j: { a: "9007199254740993", b: [1.5] },
      v: "0x0000803f0000004000004040",
      ts: "1970-01-01T00:00:00.001Z",
    });
    expect(ordinary).toMatchObject({
      i64: "9007199254740993",
      i64s: -9007199254740991,
      u64: 7,
      f64: -0.1,
      small: 5e-324,
      dec: "1.1000000000",
      s: 'vär "q" \\ \u{1f600}',
      d: "2024-02-29",
      t9: "2024-02-29T12:34:56.123456789Z",
      j: [],
    });
    expect(Object.entries(empty ?? {}).filter(([, cell]) => cell !== null)).toEqual([
      ["k", 3],
      ["ts", "1970-01-01T00:00:00.003Z"],
    ]);
    // The server writes what is no number as it writes what is not there.
    expect(none).toMatchObject({ k: 4, f64: null });
  });

  test("a read-only connection sends every read as typed and nothing of the others", async () => {
    const handle = await guarded();
    const before = server.requests.length;
    for (const statement of READ_KINDS) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      await readAll(await run(handle, statement));
    }
    expect(server.requests.slice(before).map(({ sql }) => sql)).toEqual([...READ_KINDS]);
    const sent = server.requests.length;
    for (const statement of WRITE_KINDS) {
      for (const plan of [false, true]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const refused = await refusalOf(run(handle, statement, plan ? { plan } : {}));
        expect([statement, refused.kind, refused.outcome]).toEqual([statement, "refused-before-send", "not-sent"]);
      }
    }
    expect(server.requests).toHaveLength(sent);
  });
});

describe("an open", () => {
  test("signs in with every request, and names the database beside it", async () => {
    await open({ connection: { database: "greptime-my-db" } });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/sql",
      params: { db: "greptime-my-db", format: "greptimedb_v1" },
      sql: VERSION_QUERY,
      headers: { authorization: `Basic ${BASIC}` },
    });
    expect(server.requests[0]?.address).not.toContain("SELECT");
  });

  test("is refused for a wrong password, without it in the refusal, and leaves no socket", async () => {
    server.answers.set(VERSION_QUERY, errorAnswer(401, 7002, `wrong: ${USER} ${PASSWORD} ${BASIC}`));
    const { kind, message } = await refusalOf(record.open(openContext(server.port)));
    expect([kind, message]).toEqual(["authentication", "The server refused the user name or the password."]);
    await pause(30);
    expect(server.sockets.open).toBe(0);
  });

  test("is refused for a database that is not there, for another server, and without the egress service", async () => {
    server.answers.set(VERSION_QUERY, errorAnswer(400, 4004, "Database not found: x"));
    expect(await refusalOf(record.open(openContext(server.port)))).toMatchObject({
      kind: "config",
      message: expect.stringContaining("The server has no database of this name."),
    });
    server.answers.set(VERSION_QUERY, { body: { hello: "world" } });
    expect((await refusalOf(record.open(openContext(server.port)))).message).toBe(
      "The answer is not one of GreptimeDB. Check Host and Port.",
    );
    const before = server.requests.length;
    expect((await refusalOf(record.open(openContext(server.port, { egress: null })))).kind).toBe("config");
    expect(server.requests).toHaveLength(before);
  });

  test("dials through the egress service alone", async () => {
    const egress = passThroughEgress();
    await open({ connection: { host: "localhost" }, egress });
    expect([egress.asked.length > 0, new Set(egress.asked)]).toEqual([true, new Set(["localhost"])]);
  });

  test("tells what Test Connection found", async () => {
    server.answers.set(VERSION_QUERY, table(["version String", "signed_in String"], [["2.0.0", "greptime"]]));
    server.answers.set("SET time_zone = 'UTC'", affected(0));
    const of = async (handle: ServedHandle) => {
      const { cautions = [] } = (await record.testConnection?.check?.(handle, callContext())) ?? {};
      return cautions.map(({ id }) => id);
    };
    expect(await of(await open())).toEqual(["version-not-tested"]);
    expect(await of(await guarded())).toEqual(["version-not-tested", "user-may-write"]);
    // Of a sign-in, the connection knows no more than that it has none.
    expect(await of(await guarded({ connection: { user: "", password: "" } }))).toEqual([
      "version-not-tested",
      "no-sign-in",
    ]);
  });
});

describe("a call of the tree", () => {
  test("bounds the answers together, and tells the tables whose columns were read by then", async () => {
    const columns = ["table_name", "column_name", "data_type", "column_key", "is_nullable"].map((c) => `${c} String`);
    const filler = "x".repeat(5 * 1_048_576);
    server.answers.set("*", ({ sql }) => {
      const named = [...sql.matchAll(/'(t\d+)'/g)].map((match) => match[1]);
      if (sql.includes("information_schema.columns")) {
        const rows = named.map((name) => [name, "a", "int", "", "NO"]);
        return { body: { ...records(columns, rows), filler } };
      }
      if (sql.includes("information_schema.statistics")) return table(["table_name String", "index_name String"]);
      return table(
        ["table_name String"],
        Array.from({ length: 1_600 }, (_, at) => [`t${1_000 + at}`]),
      );
    });
    const request = { action: "describeMany", container: ["shop"], kind: "table", limit: 1_600 } as const;
    expect(await record.objects?.tree?.(await open(), request as never, callContext())).toMatchObject({
      details: Array.from({ length: 1_200 }, () => ({ columns: [{ name: "a" }] })),
      truncated: { limit: 1_200, reason: expect.stringContaining("larger than 32 MiB together") },
    });
  });

  test("is ended by the caller's signal and by its deadline", async () => {
    server.answers.set("*", silent);
    const handle = await open();
    const controller = new AbortController();
    const tree = (call: Parameters<typeof callContext>[0]) =>
      refusalOf(record.objects?.tree?.(handle, { action: "containers" } as never, callContext(call)));
    const ended = tree({ signal: controller.signal });
    await pause(30);
    controller.abort();
    expect((await ended).kind).toBe("cancelled");
    expect((await tree({ deadlineMs: 100 })).kind).toBe("timeout");
  });
});

describe("a run", () => {
  test("pages, plans, and states its rows where they are all of them", async () => {
    server.answers.set("SELECT x", table(["x Int64"], [[1], [2]]));
    server.answers.set("EXPLAIN SELECT x", table(["plan_type String", "plan String"], [["logical_plan", "Scan"]]));
    const handle = await open();
    const whole = await run(handle, "SELECT x");
    expect(whole.pageApplied).toBe(false);
    expect(whole.results[0]?.rowCount).toBe(2);
    expect((await readAll(whole)).rows).toEqual([[1], [2]]);
    expect(server.requests.at(-1)?.params).not.toHaveProperty("limit");
    const counts = [];
    for (const limit of [2, 3]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const [first] = (await run(handle, "SELECT x", { page: { limit, offset: 0 } })).results;
      counts.push(first?.rowCount);
    }
    // More rows may stand behind a page that is full.
    expect(counts).toEqual([undefined, 2]);
    expect((await readAll(await run(handle, "SELECT x", { plan: true }))).rows).toEqual([["logical_plan", "Scan"]]);
  });

  test("tells columns of one name apart", async () => {
    server.answers.set("SELECT x", table(["x Int64", "x Int64", " Int64"], [[1, 2, 3]]));
    const answer = await run(await open(), "SELECT x");
    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual(["x", "x (2)", "(No column name)"]);
    expect((await readAll(answer)).rows).toEqual([[1, 2, 3]]);
  });

  test("says what a statement without rows came to", async () => {
    server.answers.set("INSERT INTO t VALUES (1)", affected(3));
    server.answers.set("DROP TABLE t", affected(0));
    const handle = await open();
    const [insert, drop] = [await run(handle, "INSERT INTO t VALUES (1)"), await run(handle, "DROP TABLE t")];
    expect([insert.results[0]?.rowCount, insert.warnings]).toEqual([3, []]);
    expect(drop.warnings?.map(({ message }) => message)).toEqual(["The statement was carried out."]);
  });

  test("the place of an error is in the text as typed", async () => {
    const text = "SELECT '\u{1f600}',\n  nope nope FROM t";
    const at = text.indexOf("nope nope") + 5;
    const words = (column: number) => `Invalid SQL syntax: unexpected token at Line: 2, Column: ${column}`;
    server.answers.set(text, errorAnswer(400, 2000, words(8)));
    server.answers.set(`EXPLAIN ${text}`, errorAnswer(400, 2000, words(8)));
    const handle = await open();
    for (const plan of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(run(handle, text, plan ? { plan } : {}))).toEqual({
        kind: "query",
        message: `${words(8)}.`,
        position: at + 1,
      });
    }
  });

  test("a result that ends early is no whole one", async () => {
    server.answers.set(
      "SELECT x",
      streaming((response) => void setTimeout(() => response.end(), 30)),
    );
    const answer = await run(await open(), "SELECT x");
    const refused = refusalOf(readAll(answer));
    expect((await refused).message).toContain("broke off");
  });

  test("a result that is closed before its end lets the connection go, and its name", async () => {
    server.answers.set("SELECT x", streaming());
    const handle = await open();
    const answer = await run(handle, "SELECT x", { runId: "a" });
    await pull(answer);
    await answer.results[0]?.close();
    await pause(30);
    expect(server.sockets.open).toBe(0);
    await (await run(handle, "SELECT x", { runId: "a" })).results[0]?.close();
  });

  test("a close of the connection ends what is out", async () => {
    server.answers.set("DROP TABLE t", silent);
    const handle = await open();
    const running = refusalOf(run(handle, "DROP TABLE t"));
    await pause(30);
    await record.close(handle, callContext());
    handles.splice(0);
    expect(await running).toEqual({
      kind: "connection",
      message:
        "The connection was closed while the request was out. The statement may have been carried out. Look at the data before you run it again.",
    });
  });

  test("a write whose connection breaks may have been carried out, and is not sent again", async () => {
    server.answers.set("DROP TABLE t", (_, response) => {
      response.destroy();
      return undefined;
    });
    const refused = await refusalOf(run(await open(), "DROP TABLE t"));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(
      "The statement may have been carried out. Look at the data before you run it again.",
    );
    expect(server.statements()).toEqual(["DROP TABLE t"]);
  });
});

describe("the gate on every way a statement takes", () => {
  test("a session opened under a read-only profile is held to it as a read-only connection is", async () => {
    const handle = await open({ policy: { readOnly: true, sendsStatements: false } });
    for (const statement of ["DROP TABLE t", "SELECT flush_table('t')", "SELECT renew(1)"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(run(handle, statement))).toMatchObject({
        kind: "refused-before-send",
        outcome: "not-sent",
      });
    }
    expect(server.statements()).toEqual([]);
  });

  test("a connection that may write sends them", async () => {
    server.answers.set("*", affected(0));
    const handle = await open();
    const statements = ["DROP TABLE t", "SELECT flush_table('t')", "SELECT renew(1)", "ADMIN flush_table('t')"];
    for (const statement of statements) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await run(handle, statement);
    }
    expect(server.statements()).toEqual(statements);
  });
});

const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;

/** Stops a run in one of the orders Studio does; answers what the run and the cancel said. */
async function stopped(handle: ServedHandle, order: (typeof ORDERS)[number], statement: string) {
  const controller = new AbortController();
  const answer = run(handle, statement, { runId: "a" }, { signal: controller.signal });
  const refused = refusalOf(answer.then(readAll));
  await pause(40);
  if (order === "abort, then cancel") controller.abort();
  const told = order === "abort alone" ? undefined : record.console.cancel?.(handle, { runId: "a" }, callContext());
  if (order === "cancel, then abort" || order === "abort alone") controller.abort();
  return { refused: await refused, told: await told };
}

describe.each(ORDERS)("a stop: %s", (order) => {
  const toldAs = (cancelled: boolean) => (order === "abort alone" ? undefined : { cancelled });

  test("a write is let go of and told as one that may have been carried out", async () => {
    server.answers.set("INSERT INTO t SELECT 1", silent);
    const { refused, told } = await stopped(await open(), order, "INSERT INTO t SELECT 1");
    expect(refused).toEqual({ kind: "connection", message: WRITE_CLOSED });
    expect(told).toEqual(toldAs(false));
    await pause(30);
    expect(server.sockets.open).toBe(0);
  });

  test("a read without rows yet is let go of and not told as stopped, on either connection", async () => {
    server.answers.set("SELECT x", silent);
    for (const opened of [open, guarded]) {
      // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
      const { refused, told } = await stopped(await opened(), order, "SELECT x");
      expect(refused).toEqual({ kind: "cancelled", message: READ_CLOSED });
      expect(told).toEqual(toldAs(false));
    }
    expect(server.statements()).toEqual(["SELECT x", "SELECT x"]);
  });

  test("rows that come are ended by closing them", async () => {
    server.answers.set("SELECT x", streaming());
    const { refused, told } = await stopped(await open(), order, "SELECT x");
    expect(refused).toEqual({ kind: "cancelled", message: CANCELLED });
    expect(told).toEqual(toldAs(true));
  });

  test("a statement that waits for a socket is never sent", async () => {
    server.answers.set("SELECT wait", silent);
    const handle = await open();
    const waiting = Array.from({ length: 6 }, () => refusalOf(run(handle, "SELECT wait")));
    await pause(40);
    const { refused, told } = await stopped(handle, order, "DROP TABLE t");
    expect(refused.message).toBe(NEVER_SENT);
    expect(told).toEqual(toldAs(true));
    await pause(50);
    expect(server.statements()).not.toContain("DROP TABLE t");
    await record.close(handle, callContext());
    handles.splice(0);
    await Promise.all(waiting);
  });
});

describe("a stop", () => {
  test("behind the end of a run ends nothing and sends nothing", async () => {
    const handle = await open();
    await readAll(await run(handle, "SELECT 1", { runId: "a" }));
    const { length } = server.requests;
    expect(await record.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: false });
    expect(server.requests).toHaveLength(length);
  });

  test("of a statement whose host is still looked up is told as one that was never sent", async () => {
    let looks = true;
    const egress = loopbackEgress();
    const handle = await open({
      connection: { host: "localhost" },
      egress: {
        lookup(host) {
          const lookup = egress.lookup(host);
          return ((...asked: Parameters<typeof lookup>) => {
            if (looks) lookup(...asked);
          }) as typeof lookup;
        },
      },
    });
    // The kept connection of the open is let go, so that the next one looks the host up.
    server.answers.set("SELECT 1", { ...table(["x Int64"], [[1]]), headers: { connection: "close" } });
    await readAll(await run(handle, "SELECT 1"));
    looks = false;
    const { refused, told } = await stopped(handle, "cancel alone", "DROP TABLE t");
    expect(refused).toEqual({ kind: "cancelled", message: NEVER_SENT });
    expect(told).toEqual({ cancelled: true });
    expect(server.statements()).toEqual(["SELECT 1"]);
  });
});

describe("the time of a statement", () => {
  test("ends a write inside the call, and says what may have come of it", async () => {
    server.answers.set("DROP TABLE t", silent);
    const started = performance.now();
    const refused = await refusalOf(run(await open(), "DROP TABLE t", {}, { deadlineMs: 800 }));
    expect(refused).toEqual({ kind: "timeout", message: WRITE_CLOSED });
    expect(performance.now() - started).toBeLessThan(800);
  });

  test("is the connection's own where that is shorter, also while rows come", async () => {
    server.answers.set("SELECT x", streaming());
    const answer = await run(await open({ statementTimeoutMs: 300 }), "SELECT x");
    expect(await refusalOf(readAll(answer))).toEqual({
      kind: "timeout",
      message: "The statement took longer than its time, so it was ended.",
    });
  });
});
