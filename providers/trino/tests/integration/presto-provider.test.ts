/**
 * The served record on a Presto session, over the package's own transport and a coordinator stand-in
 * (tests/helpers/presto-coordinator.ts): what differs from Trino on the wire, in the statements and in the words.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, ROW_MAX_PARTS, staysTextWarning } from "@libredb/provider-sdk/calls";
import { PRODUCTS } from "../../src/product";
import { loopbackEgress } from "../helpers/egress";
import {
  callContext,
  CATALOGS_SQL,
  openContext,
  openSession as openOn,
  type OpenOptions,
  pageOf,
  type PrestoCoordinator,
  prestoCoordinator,
  refusalOf,
  rowsOf,
  servedRecord,
  type,
  VERSION_SQL,
} from "../helpers/presto-coordinator";

let presto: PrestoCoordinator;
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  presto = await prestoCoordinator();
  cleanups.push(() => presto.close());
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the session is closed before the server it is on.
    await cleanup();
  }
});

async function openSession(options: OpenOptions = {}) {
  const session = await openOn(presto, options);
  cleanups.push(session.close);
  return session;
}

/** The answer of an open with `options`, its session closed after the test. */
async function open(options: OpenOptions = {}) {
  const provider = servedRecord();
  const answer = await provider.open(openContext(presto.port, options));
  cleanups.push(() => provider.close(answer.handle, callContext()));
  return answer;
}

const TO_TRINO = { kind: "config", message: "This server is Trino: choose Trino as the connection's type." };

describe("the open", () => {
  test("asks one row, then the version, then the catalogs where one is pinned", async () => {
    const answer = await open({ connection: { database: "tpch", schema: "tiny" } });

    expect(presto.submissions.map(({ statement }) => statement)).toEqual(["SELECT 1", VERSION_SQL, CATALOGS_SQL]);
    expect(answer.engineUser).toBe("libredb");
    expect(answer.cautions).toBeUndefined();
    expect(presto.submissions[0]?.headers).toMatchObject({
      "x-presto-user": "libredb",
      "x-presto-source": "libredb-studio",
      "x-presto-time-zone": "UTC",
      "x-presto-catalog": "tpch",
      "x-presto-schema": "tiny",
    });
    expect(presto.submissions.flatMap(({ headers }) => Object.keys(headers)).join()).not.toContain("trino");
  });

  test("reads no catalog list where none is pinned", async () => {
    await open();
    expect(presto.taken()).toEqual(["SELECT 1", VERSION_SQL]);
  });

  test("cautions where the pinned catalog is not there", async () => {
    expect((await open({ connection: { database: "gone" } })).cautions).toEqual([{ id: "pinned-catalog-missing" }]);
  });

  test("goes on where the server refuses to say its version", async () => {
    presto.scripts.set(VERSION_SQL, {
      error: { errorName: "PERMISSION_DENIED", errorType: "USER_ERROR", message: "Access Denied: Cannot select" },
    });
    expect((await open()).engineUser).toBe("libredb");
  });

  test("refuses a session for an agent's statements with nothing sent, whatever the connection holds", async () => {
    const connections: Record<string, string>[] = [{}, { host: "" }, { database: "system" }];
    for (const connection of connections) {
      // oxlint-disable-next-line no-await-in-loop -- one open after the other.
      expect(await refusalOf(open({ connection, policy: { readOnly: true, sendsStatements: true } }))).toEqual({
        kind: "execution-profile",
        message: "Agent mode is closed for Presto: this provider proves no read-only boundary on it. Nothing was sent.",
        reasonCode: "PROFILE_UNSUPPORTED_TARGET",
      });
    }
    expect(presto.requests).toEqual([]);
  });

  test("names Trino where a Trino server answers", async () => {
    const body = "Basic authentication or X-Trino-Original-User or X-Trino-User must be sent";
    presto.scripts.set("SELECT 1", { refused: { status: 401, body } });
    expect(await refusalOf(open())).toMatchObject(TO_TRINO);
  });

  test("names Trino where a server took the statement and has a version of Trino's form", async () => {
    presto.scripts.set(VERSION_SQL, rowsOf(["version"], ["476"]));
    expect(await refusalOf(open())).toMatchObject(TO_TRINO);
  });

  test("of the type Trino names Presto where a Presto server answers", async () => {
    expect(await refusalOf(open({ engine: "trino" }))).toMatchObject({
      kind: "config",
      message: "This server is Presto: choose Presto as the connection's type.",
    });
  });

  test("tells a refused credential as one, without the page the server drew for a browser", async () => {
    const body = "<html><head><title>Error 401 Unauthorized</title></head><body><h2>HTTP ERROR 401</h2></body></html>";
    presto.scripts.set("SELECT 1", { refused: { status: 401, body, contentType: "text/html" } });
    expect(await refusalOf(open())).toMatchObject({
      kind: "authentication",
      message: "Presto refused the credentials (HTTP 401 Unauthorized)",
    });
  });

  test("names Presto in what the package refuses itself", async () => {
    expect(await refusalOf(open({ connection: { host: "" } }))).toMatchObject({ message: "Presto requires a host" });
    expect(await refusalOf(open({ connection: { password: "a word" } }))).toMatchObject({
      kind: "authentication",
      message:
        "No password is sent to Presto over plain HTTP. Enable TLS on the connection, or remove the password to connect as an unauthenticated user.",
    });
    expect(presto.requests).toEqual([]);
  });
});

describe("a statement of the editor", () => {
  test.each([
    ["SELECT * FROM t OFFSET 10 LIMIT 5"],
    ["select * from t offset 10"],
    ["/* a */ SELECT 1 -- b\n/*+ c */ OFFSET 1"],
  ])("is sent with the property its OFFSET needs: %j", async (statement) => {
    const { execute } = await openSession();
    await execute(statement);
    expect(presto.submissions[0]?.headers["x-presto-session"]).toBe("offset_clause_enabled=true");
  });

  test.each([
    ["SELECT * FROM t LIMIT 5"],
    ["SELECT 'OFFSET', \"offset\" FROM t -- OFFSET"],
    ["SELECT /* OFFSET */ /*+ OFFSET */ offsets, my_offset FROM t"],
  ])("is sent with no property where it pages without one: %j", async (statement) => {
    const { execute } = await openSession();
    await execute(statement);
    expect(presto.submissions[0]?.headers).not.toHaveProperty("x-presto-session");
  });

  test("answers its arrays, maps and rows as values", async () => {
    presto.scripts.set("SELECT held", {
      columns: {
        n: type("bigint"),
        list: type("array", type("array", type("bigint"))),
        map: type("map", type("varchar"), type("row", type("bigint"), type("varchar"))),
        text: type("varchar"),
      },
      pages: [
        [
          [1, '[ "[ 1, 9007199254740993 ]", null ]', '{ "k" : "[ 1, \\"x\\" ]" }', "[1]"],
          [2, null, "not a map", null],
        ],
        [[3, "[ ]", "{ }", "{}"]],
      ],
    });
    expect((await pageOf(await (await openSession()).execute("SELECT held"))).rows).toEqual([
      [1, [[1, "9007199254740993"], null], { k: [1, "x"] }, "[1]"],
      [2, null, "not a map", null],
      [3, [], {}, "{}"],
    ]);
  });

  test("shows them as their texts in a row with very many items, and says in which columns", async () => {
    const list = type("array", type("map", type("varchar"), type("bigint")));
    // Two items each: the one of the list around it, and its own.
    const maps = JSON.stringify(Array.from({ length: ROW_MAX_PARTS / 2 + 1 }, () => '{ "k" : 1 }'));
    expect(maps.length).toBeGreaterThan(BATCH_MAX_BYTES);
    presto.scripts.set("SELECT many", {
      columns: { a: list, b: list, c: list },
      pages: [
        [
          ['[ "{ \\"k\\" : 1 }" ]', null, "[ ]"],
          [null, maps, "[ ]"],
        ],
        [['[ "{ }" ]', "[ ]", maps]],
      ],
    });
    const page = await pageOf(await (await openSession()).execute("SELECT many"));
    expect(page.rows.map((row) => row.map((cell) => (cell === maps ? "maps" : cell)))).toEqual([
      [[{ k: 1 }], null, []],
      [null, "maps", "[ ]"],
      ['[ "{ }" ]', "[ ]", "maps"],
    ]);
    expect(page.sourceEnd).toEqual({ rowCount: 3, warnings: [staysTextWarning(["a", "b", "c"])] });
  });

  test("that names what is not there is told with its place", async () => {
    presto.scripts.set("SELECT * FROM memory.app.gone", {
      error: {
        errorName: "SYNTAX_ERROR",
        errorType: "USER_ERROR",
        message: "line 1:15: Table memory.app.gone does not exist",
        errorLocation: { lineNumber: 1, columnNumber: 15 },
      },
    });
    const { execute } = await openSession();
    expect(await refusalOf(execute("SELECT * FROM memory.app.gone"))).toMatchObject({
      message: "line 1:15: Table memory.app.gone does not exist",
    });
  });
});

/** Holds the answer to `request` until the test lets go of it. */
function hold(request: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  presto.holds.set(request, promise);
  cleanups.push(async () => resolve());
  return resolve;
}

describe("a cancel of a run that is not in a transaction", () => {
  const SLOW = "INSERT INTO slow VALUES 1";
  const pages = (count: number) => ({
    columns: { rows: type("bigint") },
    pages: Array.from({ length: count }, (_, at) => [[at]]),
  });
  const deletes = () => presto.requests.filter((request) => request.startsWith("DELETE"));

  test("ends a statement the cluster runs with one request, which waits for no page", async () => {
    presto.scripts.set(SLOW, pages(3));
    const release = hold(`GET ${SLOW}#2`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(SLOW, "run-1"));
    await presto.came(`GET ${SLOW}#2`);
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    release();
    expect(await run).toMatchObject({ kind: "cancelled", message: "Query was canceled" });
    expect(deletes()).toEqual([`DELETE ${SLOW}`]);
  });

  test("before the cluster took the statement up waits for that, then ends it", async () => {
    presto.scripts.set(SLOW, pages(3));
    const release = hold(`GET ${SLOW}#1`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(SLOW, "run-1"));
    await presto.came(`GET ${SLOW}#1`);
    const cancelled = cancel("run-1");
    // One end goes out at once, for a statement the cluster has already. It ends nothing here.
    await presto.came(`DELETE ${SLOW}`);
    expect(presto.ended).toEqual([]);
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(deletes()).toEqual([`DELETE ${SLOW}`, `DELETE ${SLOW}`]);
    expect(presto.ended).toEqual([SLOW]);
  });

  /** Waits until the first link of the slow statement was asked for `times` times. */
  async function followed(times: number): Promise<void> {
    const end = Date.now() + 5000;
    while (presto.requests.filter((request) => request === `GET ${SLOW}#1`).length < times) {
      if (Date.now() > end) throw new Error(`what came: ${presto.requests.join(" | ")}`);
      // oxlint-disable-next-line no-await-in-loop -- looked for again after a moment.
      await sleep(1);
    }
  }

  test.each(["an abort and then a cancel", "a cancel and then an abort", "an abort alone"])(
    "%s before the cluster took the statement up follows its link again, then ends it",
    async (order) => {
      presto.scripts.set(SLOW, pages(3));
      const release = hold(`GET ${SLOW}#1`);
      const { execute, cancel } = await openSession();
      const caller = new AbortController();
      const run = refusalOf(execute(SLOW, "run-1", callContext(caller.signal)));
      await presto.came(`GET ${SLOW}#1`);
      if (order !== "a cancel and then an abort") caller.abort();
      const cancelled = order === "an abort alone" ? undefined : cancel("run-1");
      if (order === "a cancel and then an abort") caller.abort();
      await followed(2);
      // One end goes out beside the link, for a statement the cluster has already. It ends nothing here.
      await presto.came(`DELETE ${SLOW}`);
      expect(presto.ended).toEqual([]);
      release();
      expect((await run).kind).toBe("cancelled");
      expect(await cancelled).toEqual(cancelled && { cancelled: true });
      expect(deletes()).toEqual([`DELETE ${SLOW}`, `DELETE ${SLOW}`]);
      expect(presto.ended).toEqual([SLOW]);
    },
  );

  test.each(["an abort and then a cancel", "a cancel and then an abort", "an abort alone", "a cancel alone"])(
    "%s while the first answer is on its way back ends the statement before its link is answered again",
    async (order) => {
      presto.scripts.set(SLOW, pages(3));
      const release = hold(`answer to GET ${SLOW}#1`);
      const { execute, cancel } = await openSession();
      const caller = new AbortController();
      const run = refusalOf(execute(SLOW, "run-1", callContext(caller.signal)));
      await presto.came(`GET ${SLOW}#1`);
      if (order.startsWith("an abort")) caller.abort();
      const cancelled = order === "an abort alone" ? undefined : cancel("run-1");
      if (order === "a cancel and then an abort") caller.abort();
      await presto.came(`DELETE ${SLOW}`);
      expect(presto.ended).toEqual([SLOW]);
      release();
      expect((await run).kind).toBe("cancelled");
      expect(await cancelled).toEqual(cancelled && { cancelled: true });
      expect(deletes()).toEqual([`DELETE ${SLOW}`, `DELETE ${SLOW}`]);
    },
  );

  test.each(["an abort and then a cancel", "a cancel and then an abort", "an abort alone", "a cancel alone"])(
    "%s while the first link waits for its connection never asks for it, so the statement never runs",
    async (order) => {
      presto.scripts.set(SLOW, pages(3));
      // The link needs a connection of its own, whose lookup does not answer.
      presto.hangsUp.add(SLOW);
      const { promise: dialled, resolve: dials } = Promise.withResolvers<void>();
      let isHeld = false;
      const answered = loopbackEgress();
      const { execute, cancel } = await openSession({
        socketEgress: {
          lookup: (host) => {
            const lookup = answered.lookup(host);
            return (...asked) => {
              if (!isHeld) return lookup(...asked);
              isHeld = false;
              dials();
            };
          },
        },
      });
      const submitted = hold(`POST ${SLOW}`);
      const caller = new AbortController();
      const run = refusalOf(execute(SLOW, "run-1", callContext(caller.signal)));
      await presto.came(`POST ${SLOW}`);
      isHeld = true;
      submitted();
      await dialled;
      if (order.startsWith("an abort")) caller.abort();
      const cancelled = order === "an abort alone" ? undefined : cancel("run-1");
      if (order === "a cancel and then an abort") caller.abort();
      expect((await run).kind).toBe("cancelled");
      expect(await cancelled).toEqual(cancelled && { cancelled: true });
      expect(presto.requests).not.toContain(`GET ${SLOW}#1`);
      expect(deletes()).toEqual([`DELETE ${SLOW}`]);
    },
  );

  test("sixteen aborts at once follow their links beside each other", async () => {
    const { execute } = await openSession();
    const caller = new AbortController();
    const statements = Array.from({ length: 16 }, (_, at) => `INSERT INTO slow VALUES ${at + 100}`);
    const releases = statements.map((statement) => {
      presto.scripts.set(statement, pages(3));
      return hold(`GET ${statement}#1`);
    });
    const runs = statements.map((statement) => refusalOf(execute(statement, undefined, callContext(caller.signal))));
    await Promise.all(statements.map((statement) => presto.came(`GET ${statement}#1`)));
    presto.requests.length = 0;
    caller.abort();
    await Promise.all(statements.map((statement) => presto.came(`GET ${statement}#1`)));
    for (const release of releases) release();
    await Promise.all(runs);
    expect(presto.ended.toSorted()).toEqual(statements.toSorted());
  }, 15_000);

  test("with an abort, whose link is not answered in time, sends the end all the same and says that it ended nothing", async () => {
    presto.scripts.set(SLOW, pages(3));
    hold(`GET ${SLOW}#1`);
    const { execute, cancel } = await openSession();
    const caller = new AbortController();
    const run = refusalOf(execute(SLOW, "run-1", callContext(caller.signal)));
    await presto.came(`GET ${SLOW}#1`);
    const started = performance.now();
    caller.abort();
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect((await run).kind).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(5000);
    expect(deletes()).toEqual([`DELETE ${SLOW}`, `DELETE ${SLOW}`]);
  }, 15_000);

  test.each([false, true])(
    "while the statement's id is on its way never asks for its link, refused end: %p",
    async (refused) => {
      presto.scripts.set(SLOW, pages(3));
      presto.refusesCancels = refused;
      const release = hold(`POST ${SLOW}`);
      const { execute, cancel } = await openSession();
      const run = refusalOf(execute(SLOW, "run-1"));
      await presto.came(`POST ${SLOW}`);
      const cancelled = cancel("run-1");
      release();
      expect(await cancelled).toEqual({ cancelled: true });
      expect((await run).kind).toBe("cancelled");
      expect(presto.requests).toEqual([`POST ${SLOW}`, ...(refused ? [] : [`DELETE ${SLOW}`])]);
    },
  );

  test("is not what follows a first link again that failed by itself, so the statement never begins", async () => {
    presto.scripts.set(SLOW, pages(3));
    // The coordinator never takes it: the connection is closed without an answer.
    const lost = Promise.reject(new Error("lost"));
    lost.catch(() => {});
    presto.holds.set(`GET ${SLOW}#1`, lost);
    const { execute } = await openSession();
    await expect(execute(SLOW, "run-1")).rejects.toThrow("could not be reached");
    expect(presto.requests).toEqual([`POST ${SLOW}`, `GET ${SLOW}#1`, `DELETE ${SLOW}`]);
  });

  test("leaves it to the server to say that the statement was over already", async () => {
    const { execute, cancel } = await openSession();
    const release = hold("GET INSERT done#1");
    const run = execute("INSERT done", "run-1");
    await presto.came("GET INSERT done#1");
    const cancelled = cancel("run-1");
    release();
    expect(await cancelled).toEqual({ cancelled: true });
    expect((await run).results[0]?.rowCount).toBe(1);
  });

  test("waits once for a submission that is not answered, says that it ended nothing, and still ends it", async () => {
    presto.scripts.set(SLOW, pages(3));
    const release = hold(`POST ${SLOW}`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(SLOW, "run-1"));
    await presto.came(`POST ${SLOW}`);
    const started = performance.now();
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    expect(performance.now() - started).toBeWithin(4500, 7000);
    release();
    expect((await run).kind).toBe("cancelled");
    expect(deletes()).toEqual([`DELETE ${SLOW}`]);
  }, 15_000);

  test("of a statement that only waits for its turn sends nothing", async () => {
    const { execute, cancel } = await openSession();
    const held = Array.from({ length: 16 }, (_, at) => `SELECT held ${at}`);
    const releases = held.map((statement) => hold(`GET ${statement}#1`));
    const runs = held.map((statement) => execute(statement));
    await Promise.all(held.map((statement) => presto.came(`GET ${statement}#1`)));
    const run = refusalOf(execute(SLOW, "run-1"));
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    for (const release of releases) release();
    await Promise.all(runs);
    expect(presto.submissions.map(({ statement }) => statement)).not.toContain(SLOW);
  });

  test("that the server refuses once it took the statement up says so, and the next one asks again", async () => {
    presto.scripts.set(SLOW, pages(3));
    const first = hold(`GET ${SLOW}#1`);
    const second = hold(`GET ${SLOW}#2`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(SLOW, "run-1"));
    await presto.came(`GET ${SLOW}#1`);
    presto.refusesCancels = true;
    const early = cancel("run-1");
    first();
    expect(await early).toEqual({ cancelled: false });
    await presto.came(`GET ${SLOW}#2`);
    presto.refusesCancels = false;
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    second();
    expect((await run).kind).toBe("cancelled");
    expect(deletes()).toEqual([`DELETE ${SLOW}`]);
  });

  test("that the server refuses says so, and the next one asks again", async () => {
    presto.scripts.set(SLOW, pages(3));
    const release = hold(`GET ${SLOW}#2`);
    const { execute, cancel } = await openSession();
    const run = refusalOf(execute(SLOW, "run-1"));
    await presto.came(`GET ${SLOW}#2`);
    presto.refusesCancels = true;
    expect(await cancel("run-1")).toEqual({ cancelled: false });
    presto.refusesCancels = false;
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    release();
    expect((await run).kind).toBe("cancelled");
  });
});

/** A memory catalog of one table, one view and one materialized view, as `information_schema` lists them. */
const SCOPE = `FROM "memory".information_schema.tables t WHERE t.table_schema <> 'information_schema'`;

describe("the tree", () => {
  test("lists the catalogs without the column 0.287 has not", async () => {
    const { tree } = await openSession();
    const answer = await tree({ action: "containers" });
    expect(answer).toMatchObject({ containers: [{ name: "memory" }, { name: "tpch" }] });
    expect(presto.taken()).toEqual([CATALOGS_SQL]);
  });

  test("counts and lists tables and views alone, asking for no list of materialized views", async () => {
    const counts =
      `SELECT kind AS "kind", count(*) AS "n" FROM ( SELECT CASE t.table_type WHEN 'BASE TABLE' THEN 'table' ` +
      `WHEN 'VIEW' THEN 'view' ELSE 'unknown:' || t.table_type END AS kind ${SCOPE} AND t.table_schema = 'app' ) ` +
      "GROUP BY kind";
    presto.scripts.set(counts, {
      columns: { kind: type("varchar"), n: type("bigint") },
      pages: [
        [
          ["table", 2],
          ["view", 1],
        ],
      ],
    });
    const { tree } = await openSession();
    expect(await tree({ action: "count", container: ["memory", "app"] })).toMatchObject({
      counts: { table: { count: 2 }, view: { count: 1 } },
    });
    expect(presto.taken()).toEqual([counts]);
    await tree({ action: "list", container: ["memory", "app"], kind: "table" });
    expect(presto.taken()).toEqual([
      `SELECT t.table_schema AS "schemaName", t.table_name AS "objectName" ${SCOPE} ` +
        "AND t.table_schema = 'app' AND t.table_type IN ('BASE TABLE')",
    ]);
  });
});

describe("the source", () => {
  const TOTALS = ["memory", "app", "totals"];
  const TABLE = 'SHOW CREATE TABLE "memory"."app"."totals"';
  const MATERIALIZED = 'SHOW CREATE MATERIALIZED VIEW "memory"."app"."totals"';
  const definition = "CREATE MATERIALIZED VIEW memory.app.totals AS\nSELECT 1 one\n";
  const failure = (message: string) => ({ error: { errorName: "NOT_SUPPORTED", errorType: "USER_ERROR", message } });

  test("of a table is its own statement alone", async () => {
    presto.scripts.set(TABLE, rowsOf(["Create Table"], ["CREATE TABLE memory.app.totals (\n   n bigint\n)"]));
    const { source } = await openSession();
    const { parts } = await source(TOTALS, "table");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ text: "CREATE TABLE memory.app.totals (\n   n bigint\n)", label: "Create Table" });
    expect(parts[0]).not.toHaveProperty("edit");
    expect(presto.taken()).toEqual([TABLE]);
  });

  test("of a materialized view among the tables is its own definition", async () => {
    presto.scripts.set(TABLE, failure("Relation 'memory.app.totals' is a materialized view, not a table"));
    presto.scripts.set(MATERIALIZED, rowsOf(["Create Materialized View"], [definition]));
    const { source } = await openSession();
    const { parts } = await source(TOTALS, "table");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ text: definition, label: "Create Materialized View" });
    expect(presto.taken()).toEqual([TABLE, MATERIALIZED]);
  });

  test.each([
    "Relation 'memory.app.totals' is a view, not a table",
    "line 1:1: Table 'memory.app.totals' does not exist",
    "a materialized view, not a table, is what this is not",
  ])("sends no second statement after another failure: %s", async (message) => {
    presto.scripts.set(TABLE, failure(message));
    const { source } = await openSession();
    expect((await refusalOf(source(TOTALS, "table"))).message).toContain(message);
    expect(presto.taken()).toEqual([TABLE]);
  });
});

describe("the panels", () => {
  test("read what differs with Presto's own statements", async () => {
    const { panel } = await openSession({ connection: { database: "tpch" } });
    presto.scripts.set(`${PRODUCTS.presto.statements.activeQueries} LIMIT 10`, {
      columns: { queryId: type("varchar"), state: type("varchar"), createdAt: type("varchar") },
      pages: [[["20261228_220707_00413_hgs2k", "RUNNING", "2026-12-28T22:07:07.120Z"]]],
    });
    expect(await panel({ panel: "activeSessions", limit: 10 })).toMatchObject({
      activeSessions: [{ pid: "20261228_220707_00413_hgs2k", queryStart: new Date("2026-12-28T22:07:07.120Z") }],
    });
    const [sessions] = presto.taken();
    expect(sessions).toContain(`to_iso8601(created AT TIME ZONE 'UTC') AS "createdAt"`);
    expect(sessions).toEndWith(" LIMIT 10");
    await panel({ panel: "performance" });
    expect(presto.taken()).toEqual([
      'SELECT "completedqueries.oneminute.rate" AS "completedPerSecond" ' +
        'FROM jmx.current."com.facebook.presto.execution:name=querymanager" LIMIT 1',
    ]);
  });

  test("have no rate where the server has no jmx catalog, and fail for another reason", async () => {
    const rate =
      'SELECT "completedqueries.oneminute.rate" AS "completedPerSecond" ' +
      'FROM jmx.current."com.facebook.presto.execution:name=querymanager" LIMIT 1';
    const { panel } = await openSession({ connection: { database: "tpch" } });
    const failWith = (message: string) =>
      presto.scripts.set(rate, { error: { errorName: "SYNTAX_ERROR", errorType: "USER_ERROR", message } });
    failWith("Catalog jmx does not exist");
    const answer = await panel({ panel: "performance" });
    expect(JSON.stringify(answer)).not.toContain("queriesPerSecond");
    failWith("line 1:1: mismatched input 'SELECT'");
    expect((await refusalOf(panel({ panel: "performance" }))).message).toContain("mismatched input");
  });

  test("count the rows of the tables beside a view, whose statistics the server refuses", async () => {
    const list =
      'SELECT table_schema AS "schemaName", table_name AS "tableName" FROM "memory".information_schema.tables ' +
      "WHERE table_schema <> 'information_schema' AND table_type <> 'VIEW' ORDER BY table_schema, table_name";
    presto.scripts.set(list, rowsOf(["schemaName", "tableName"], ["app", "orders"], ["app", "dropped"]));
    presto.scripts.set('SHOW STATS FOR "memory"."app"."orders"', {
      columns: { column_name: type("varchar"), data_size: type("double"), row_count: type("double") },
      pages: [
        [
          ["name", 12, null],
          [null, null, 2],
        ],
      ],
    });
    // A table that went between the two reads.
    const message = "line 1:1: Table memory.app.dropped not found";
    presto.scripts.set('SHOW STATS FOR "memory"."app"."dropped"', {
      error: { errorName: "SYNTAX_ERROR", errorType: "USER_ERROR", message },
    });
    const { panel } = await openSession({ connection: { database: "memory" } });
    expect(await panel({ panel: "tables", schema: "app" })).toMatchObject({
      tables: [{ schemaName: "app", tableName: "orders", rowCount: 2 }],
    });
  });

  test("terminate a query with the message Presto asks for", async () => {
    const { kill } = await openSession();
    const answer = await kill("20261228_220707_00413_hgs2k");
    expect(answer.success).toBe(true);
    expect(answer.message).toContain("Presto");
    const [call] = presto.taken();
    expect(call).toStartWith("CALL system.runtime.kill_query(query_id => '20261228_220707_00413_hgs2k', message => '");
  });

  test("need a catalog, in the product's name", async () => {
    const { health } = await openSession();
    const refused = await refusalOf(health());
    expect(refused.message).toContain("Presto");
    expect(refused.message).not.toContain("Trino");
  });
});
