/**
 * The record against a server in CrateDB's place: that every way a text can take passes the gate, what each statement
 * answers, what a stop sends, and what is said beside an answer that may hold less than there is.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import type { ExecuteRequest, PageBound } from "@libredb/provider-sdk/calls";
import { PASSWORD } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import {
  type Answer,
  done,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  KILLED,
  LOOKUP,
  markOf,
  MISSING,
  missing,
  NO_SYS,
  OPEN,
  opened,
  table,
} from "../helpers/fake-server";
import {
  callContext,
  type CallOptions,
  openContext,
  type Opening,
  pull,
  readAll,
  refusalOf,
  served,
} from "../helpers/served";

const closes: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- the connection before its server.
    await close();
  }
});

const ALL: PageBound = { unlimited: true };
/** As the host opens a connection whose own settings say so. */
const READ_ONLY: Opening = { policy: { refuseWrites: true } };

async function connected(answers: Readonly<Record<string, Handler>> = {}, opening: Opening = {}) {
  const server = await fakeServer(answers);
  closes.push(() => server.close());
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (isOpen) await record.close(handle, callContext());
    isOpen = false;
  };
  closes.push(close);
  const execute = (request: Partial<ExecuteRequest> & { statement: string }, options?: CallOptions) =>
    record.console!.execute(handle, { page: ALL, ...request }, callContext(options));
  const run = (statement: string, options?: CallOptions) => execute({ statement }, options);
  const cancel = (runId: string) => record.console!.cancel!(handle, { runId }, callContext());
  const tree = (request: Parameters<NonNullable<NonNullable<typeof record.objects>["tree"]>>[1]) =>
    record.objects!.tree!(handle, request, callContext());
  return { server, record, handle, execute, run, cancel, tree, close };
}

const messages = ({ warnings = [] }: { warnings?: readonly { message: string }[] }): string[] =>
  warnings.map(({ message }) => message);

/** Waits until `isSo`, and fails where it never is. */
async function until(isSo: () => boolean): Promise<void> {
  for (let left = 1_000; !isSo(); left -= 1) {
    if (left === 0) throw new Error("it never came");
    // oxlint-disable-next-line no-await-in-loop -- one look after the other.
    await pause(5);
  }
}

describe("an open", () => {
  test("asks once who it is, as the user of the connection", async () => {
    const { server } = await connected({}, { connection: { database: "MySchema" } });
    expect(server.requests.map(({ sql }) => sql)).toEqual([OPEN]);
    expect(server.requests[0]?.headers).toMatchObject({ "default-schema": "MySchema" });
  });

  test("is refused without the egress service, and where that refuses the host", async () => {
    const server = await fakeServer();
    closes.push(() => server.close());
    const refused = new Error("no private host");
    expect((await refusalOf(served().open(openContext(server.port, { egress: null })))).kind).toBe("config");
    await expect(served().open(openContext(server.port, { egress: throwingEgress(refused) }))).rejects.toBe(refused);
    expect(server.requests).toEqual([]);
  });

  const OTHER = "The answer is not one of CrateDB. Check Host and Port.";
  test.each<[string, Answer, string, string]>([
    [
      "another web server",
      { body: "<html>It works</html>", headers: { "content-type": "text/html" } },
      "connection",
      OTHER,
    ],
    ["another server of JSON", { body: { status: "ok" } }, "connection", OTHER],
    ["a server that knows no such address", { status: 404, body: "<html>not found" }, "connection", OTHER],
    [
      "another database",
      opened().body === undefined
        ? {}
        : table(["version text", "name text", "schema text"], [["PostgreSQL 16", "a", "b"]]),
      "connection",
      OTHER,
    ],
    [
      "a wrong password",
      { status: 401, body: 'password authentication failed for user "a"' },
      "authentication",
      "The server refused the user name or the password.",
    ],
    [
      "a server that is starting",
      errorAnswer(503, "ClusterBlockException[not ready]", 5001),
      "database",
      "The server is not ready yet, or a part of it is away: not ready.",
    ],
  ])("of %s says so, and leaves no connection", async (_what, answer, kind, message) => {
    const server = await fakeServer({ [OPEN]: answer });
    closes.push(() => server.close());
    expect(await refusalOf(served().open(openContext(server.port)))).toMatchObject({ kind, message });
    await until(() => server.sockets.open === 0);
  });
});

test("a server that repeats the password in its version and its user is told of without it", async () => {
  const password = "fixture7x9Kq";
  const { record, handle } = await connected(
    { [OPEN]: opened(`6.5.4-${password}`, `a${password}`), "*": table(["one integer"], []) },
    { connection: { user: "a", password } },
  );
  const told = [
    await record.health(handle, callContext()),
    await record.testConnection?.check?.(handle, callContext()),
    await record.monitoring!.panel!(handle, { panel: "overview" }, callContext()),
  ];
  expect(JSON.stringify(told)).not.toContain(password);
  expect(JSON.stringify(told)).toContain("withheld");
});

describe("the gate", () => {
  const WRITE = "insert into t values (1)";
  /** Every way a text of the editor, of the grid or of a click takes. */
  const WAYS: Readonly<Record<string, Partial<ExecuteRequest>>> = {
    run: {},
    "named run": { runId: "a" },
    page: { page: { limit: 51, offset: 0 } },
  };

  test.each(Object.keys(WAYS))("lets no write out on a read-only connection by way of a %s", async (way) => {
    for (const policy of [{ readOnly: true, sendsStatements: false }, { refuseWrites: true }]) {
      // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
      const { server, execute } = await connected({ "*": done(1) }, { policy });
      for (const statement of [
        WRITE,
        `/* select */ ${WRITE}`,
        `explain analyze ${WRITE}`,
        'UPDATE "doc"."t" SET "v" = \'a\' WHERE "id" = 1',
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const refusal = await refusalOf(execute({ ...WAYS[way], statement }));
        expect(refusal).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
        expect(refusal.message).toContain("this connection is read-only");
      }
      expect(server.executed()).toEqual([]);
    }
  });

  test.each(Object.keys(WAYS))("lets a read out on a read-only connection by way of a %s", async (way) => {
    const { server, execute } = await connected({ "*": table(["a integer"], [[1]]) }, READ_ONLY);
    // What a click on a table, its count and its first rows write.
    const clicks = ['SELECT * FROM "doc"."t"', 'SELECT COUNT(*) FROM "doc"."t"', "SELECT 1"];
    for (const statement of clicks) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await readAll(await execute({ ...WAYS[way], statement }));
    }
    expect(server.executed()).toEqual(clicks);
  });

  test("lets no plan of a write out on a read-only connection, and none there is none of on any", async () => {
    const readOnly = await connected({ "*": done(1) }, READ_ONLY);
    for (const statement of [WRITE, "copy t from 'x'"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await refusalOf(readOnly.execute({ statement, plan: true }))).message).toContain("is read-only");
    }
    const writable = await connected({ "*": done(1) });
    for (const statement of ["delete from t", "analyze select 1", "drop table t"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(writable.execute({ statement, plan: true }))).message).toContain(
        "CrateDB has no plan of",
      );
    }
    expect([readOnly.server.executed(), writable.server.executed()]).toEqual([[], []]);
  });

  test("reads the word the server will read: nothing it passes over is sent in front of the statement", async () => {
    const { server, run } = await connected({ "*": table(["a integer"], [[1]]) }, READ_ONLY);
    await run("-- a\n /* b */ select 1 -- c");
    expect(server.requests.at(-1)?.sent ?? "").toMatch(/^\/\* libredb-[0-9a-f]{16} \*\/ select 1 -- c$/);
  });

  test("lets a statement out on a connection that is not read-only", async () => {
    const { server, run } = await connected({ [WRITE]: done(1) });
    expect((await run(WRITE)).results[0]?.rowCount).toBe(1);
    expect(server.executed()).toEqual([WRITE]);
  });

  test.each([
    ["a text above 1 MiB", `select '${"x".repeat(1_048_576)}'`, "The text is larger than 1 MiB"],
    ["half of a character", "select '\ud800'", "The text holds half of a character"],
    ["no statement", " -- a", "The editor holds no statement."],
    ["a letter that is folded", "\u0131nsert into t values (1)", "A statement begins with a word"],
  ])("sends nothing of %s", async (_what, statement, sentence) => {
    const { server, run } = await connected({ "*": done(1) });
    expect(await refusalOf(run(statement))).toMatchObject({
      kind: "refused-before-send",
      message: expect.stringContaining(sentence),
    });
    expect(server.executed()).toEqual([]);
  });
});

describe("the answer to a read", () => {
  const ROWS = Array.from({ length: 120 }, (_, at) => [at]);
  const answers = { "select a from t": table(["a integer"], ROWS) };
  const statement = "select a from t";

  test("has the rows, their columns and their number", async () => {
    const { execute } = await connected(answers);
    const answer = await execute({ statement });
    expect(answer.results[0]?.columns).toEqual([{ name: "a", type: "integer" }]);
    expect(answer.executionTimeMs).toBeNumber();
    expect(await readAll(answer)).toEqual({ rows: ROWS, end: { rowCount: 120 } });
  });

  test.each([
    [51, 51, false],
    [119, 119, false],
    // The one behind the last is what says that there is no more.
    [120, 120, false],
    [121, 120, true],
    [500, 120, true],
  ])("of a page of %i has %i rows, and a number only where they are all", async (limit, count, isAll) => {
    const { execute } = await connected(answers);
    const answer = await execute({ statement, page: { limit, offset: 0 } });
    expect(answer.pageApplied).toBe(true);
    const { rows, end } = await readAll(answer);
    expect(rows).toEqual(ROWS.slice(0, count));
    expect(end).toEqual(isAll ? { rowCount: 120 } : {});
  });

  test("gives its connection up once a page has what it asked for, and the next run has another", async () => {
    let written = 0;
    const endless: Handler = (_request, response) => {
      const head = JSON.stringify(table(["a integer"], [[0]]).body).split("]]")[0];
      response.writeHead(200, { "content-type": "application/json" });
      response.write(`${head}]`);
      const more = (): void => {
        while (!response.destroyed && response.write(`,[${"1".repeat(9)}]`.repeat(1_000))) written += 1;
      };
      response.on("drain", more);
      more();
      return undefined;
    };
    const { server, execute } = await connected({ ...answers, endless, "select 1": endless });
    const answer = await execute({ statement: "select 1", page: { limit: 5, offset: 0 } });
    expect((await pull(answer)).rows).toHaveLength(5);
    await answer.results[0]?.close();
    await pause(50);
    const soFar = written;
    await pause(100);
    expect(written).toBe(soFar);
    expect((await readAll(await execute({ statement }))).rows).toHaveLength(120);
    expect(server.requests.filter(({ sql }) => sql === LOOKUP)).toEqual([]);
  });

  test("that breaks off is a failure, and the rows before it are not taken for all", async () => {
    const broken: Handler = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"cols":["a"],"col_types":[9],"rows":[[1],[2]');
      setTimeout(() => response.destroy(), 30);
      return undefined;
    };
    const { execute } = await connected({ "select 1": broken });
    const answer = await execute({ statement: "select 1" });
    expect(await refusalOf(readAll(answer))).toMatchObject({
      kind: "connection",
      message: "The answer broke off before its end, so the rows shown are not all.",
    });
  });
});

describe("a plan", () => {
  test("is asked for in front of the statement, and is one of the server's", async () => {
    const plan = table(["QUERY PLAN text"], [["Collect[doc.t]"]]);
    const { server, execute } = await connected({ "EXPLAIN select 1": plan }, READ_ONLY);
    const answer = await execute({ statement: "-- a\nselect 1", plan: true });
    expect((await readAll(answer)).rows).toEqual([["Collect[doc.t]"]]);
    expect(server.executed()).toEqual(["EXPLAIN select 1"]);
    expect(messages(answer)).toEqual([]);
  });
});

describe("a statement without a result", () => {
  const CARRIED_OUT = "The statement was carried out.";
  const ONCE = `${CARRIED_OUT} It held for this request alone, since each statement is sent on its own.`;
  const LATER =
    "A table shows its changes to other statements after its next refresh, which comes every second unless it is set otherwise. REFRESH TABLE shows them at once.";

  test.each<[string, number, number | undefined, readonly string[]]>([
    ["insert into t values (1)", 2, 2, [LATER]],
    ["update t set a = 1", 0, 0, [LATER]],
    ["delete from t", -1, undefined, [`${CARRIED_OUT} The server does not say how many rows it changed.`, LATER]],
    ["copy t from 'x'", 9, 9, [LATER]],
    ["create table t (a int)", 1, undefined, [CARRIED_OUT]],
    ["refresh table t", 1, undefined, [CARRIED_OUT]],
    ["set search_path = 'a'", 0, undefined, [ONCE]],
    ["SET SESSION a = 1", 0, undefined, [ONCE]],
    ["begin", 0, undefined, [ONCE]],
    ["reset a", 0, undefined, [ONCE]],
    ["set global a = 1", 1, undefined, [CARRIED_OUT]],
    ["set /* x */ GLOBAL persistent a = 1", 1, undefined, [CARRIED_OUT]],
    ["reset global a", 1, undefined, [CARRIED_OUT]],
    ["set license 'x'", 1, undefined, [CARRIED_OUT]],
  ])("%j", async (statement, count, affected, warnings) => {
    const { run } = await connected({ [statement]: done(count) });
    const answer = await run(statement);
    expect((await readAll(answer)).rows).toEqual([]);
    expect(answer.results[0]?.rowCount).toBe(affected);
    expect(answer.results[0]?.columns).toEqual([]);
    expect(messages(answer)).toEqual([...warnings]);
  });

  test("with RETURNING has its rows, and says when others see them", async () => {
    const statement = "insert into t values (1) returning a";
    const { run } = await connected({ [statement]: table(["a integer"], [[1]]) });
    const answer = await run(statement);
    expect((await readAll(answer)).rows).toEqual([[1]]);
    expect(messages(answer)).toEqual([LATER]);
  });

  test("leaves its connection behind, so that what it set reaches no other statement", async () => {
    const { server, run } = await connected({ "set a = 1": done(0), "select 1": table(["a integer"], [[1]]) });
    await run("set a = 1");
    await readAll(await run("select 1"));
    const [set, select] = server.executed().map((sql) => server.requests.find((each) => each.sql === sql)?.socket);
    expect(select).not.toBe(set);
  });
});

describe("an edit of a cell, as Studio's grid writes it", () => {
  const EDIT = `UPDATE "doc"."t" SET "v" = 'a' WHERE "id" = '9007199254740993'`;
  const REFRESH = 'REFRESH TABLE "doc"."t"';
  const LATER = /^A table shows its changes to other statements after its next refresh/;

  test("is shown to the read behind it, since its table is refreshed before it is answered", async () => {
    const { server, run } = await connected({ [EDIT]: done(1), [REFRESH]: done(1) });
    const answer = await run(EDIT);
    expect(answer.results[0]?.rowCount).toBe(1);
    expect(messages(answer)).toEqual([]);
    expect(server.executed()).toEqual([EDIT, REFRESH]);
  });

  test.each<[string, Handler]>([
    ["is refused", errorAnswer(401, "MissingPrivilegeException[Missing 'DQL' privilege for user 'a']", 4011)],
    ["fails", errorAnswer(500, "X[a]", 5000)],
    ["does not come", () => undefined],
  ])("is carried out all the same where the refresh %s, and says when it is shown", async (_how, refresh) => {
    const { server, run } = await connected({ [EDIT]: done(1), [REFRESH]: refresh });
    const started = performance.now();
    const answer = await run(EDIT);
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(answer.results[0]?.rowCount).toBe(1);
    expect(messages(answer)).toEqual([expect.stringMatching(LATER)]);
    expect(server.executed()).toEqual([EDIT, REFRESH]);
  });

  test("is carried out where the call ends while its table is refreshed", async () => {
    const controller = new AbortController();
    const { run } = await connected({ [EDIT]: done(1), [REFRESH]: () => void controller.abort() });
    const answer = await run(EDIT, { signal: controller.signal });
    expect(answer.results[0]?.rowCount).toBe(1);
    expect(messages(answer)).toEqual([expect.stringMatching(LATER)]);
  });

  test.each<[string, string, Answer]>([
    ["that changed no row", EDIT, done(0)],
    ["that is not told how many", EDIT, done(-1)],
    ["that the user wrote another way", "update t set v = 'a' where id = 1", done(1)],
  ])("%s refreshes nothing", async (_what, statement, answer) => {
    const { server, run } = await connected({ [statement]: answer });
    expect(messages(await run(statement)).at(-1)).toMatch(LATER);
    expect(server.executed()).toEqual([statement]);
  });

  test("that fails refreshes nothing", async () => {
    const { server, run } = await connected({ [EDIT]: errorAnswer(400, "X[a]", 4000) });
    await refusalOf(run(EDIT));
    expect(server.executed()).toEqual([EDIT]);
  });
});

describe("a fault in the statement", () => {
  const fault = (line: number, column: number): Handler => errorAnswer(400, `X[line ${line}:${column}: wrong]`, 4000);
  const MARK_LENGTH = "/* libredb-0123456789abcdef */ ".length;

  test.each<[string, string, readonly [number, number], number | undefined, string]>([
    ["in the first line", "selec 1", [1, MARK_LENGTH + 1], 1, "Line 1, column 1: wrong."],
    ["behind a comment that was not sent", "-- a\r\n  selec 1", [1, MARK_LENGTH + 1], 9, "Line 2, column 3: wrong."],
    ["in a later line", "select 1\nfrom\n  nope x", [3, 8], 22, "Line 3, column 8: wrong."],
    // The server counts a letter of two units as one, and no carriage return as the end of a line.
    ["behind an emoji", "select '\u{1f600}' x y", [1, MARK_LENGTH + 13], 14, "Line 1, column 14: wrong."],
    ["behind a carriage return", "select 1\rfrom x y", [1, MARK_LENGTH + 17], 17, "Line 2, column 8: wrong."],
    ["that is out of the text", "select 1", [4, 1], undefined, "wrong."],
    ["in the mark", "select 1", [1, 3], 1, "Line 1, column 1: wrong."],
  ])("%s", async (_where, statement, [line, column], position, message) => {
    const { run } = await connected({ "*": fault(line, column) });
    expect(await refusalOf(run(statement))).toEqual({
      kind: "query",
      ...(position === undefined ? {} : { position }),
      message,
    });
  });

  test("of a plan is in the text without the word the package wrote", async () => {
    const { execute } = await connected({ "*": fault(1, MARK_LENGTH + "EXPLAIN ".length + 8) });
    expect(await refusalOf(execute({ statement: "select nope", plan: true }))).toMatchObject({ position: 8 });
  });
});

describe("shards that are away", () => {
  const SELECT = table(["a integer"], [[1]]);
  const AWAY = missing(["doc", "plain", "", 2], ["doc", "parted", "04132", 1], ["my", "x\u202e", "04133", 1_200]);
  const of = async (answers: Readonly<Record<string, Handler>>, statement: string) => {
    const connection = await connected({ "*": SELECT, ...answers });
    const answer = await connection.run(statement);
    await readAll(answer);
    return { ...connection, notices: messages(answer) };
  };
  const READS =
    "Shards of these partitioned tables are not available, so a read of them leaves out rows: doc.parted (1 shard), my.x\\u202e (1,200 shards).";

  test.each(["select 1", "with a as (select 1) select * from a", "values ((select count(*) from parted))"])(
    "are named beside %j",
    async (statement) => {
      expect((await of({ [MISSING]: AWAY }, statement)).notices).toEqual([READS]);
    },
  );

  test.each([
    "update t set a = 1 where b in (select b from parted)",
    "delete from t where b not in (select b from parted)",
    "create table t as select * from parted",
  ])("are named beside %j, which goes by what a read of them finds", async (statement) => {
    expect((await of({ [MISSING]: AWAY, [statement]: done(1) }, statement)).notices).toContain(READS);
  });

  test("are named beside a write, with every table", async () => {
    const { notices } = await of({ [MISSING]: AWAY, "insert into t values (1)": done(1) }, "insert into t values (1)");
    expect(notices[0]).toBe(
      "Shards of these tables are not available, so a write to them can store less than was sent, and a read of them can leave out rows: doc.plain (2 shards), doc.parted (1 shard), my.x\\u202e (1,200 shards). Compare the number of affected rows.",
    );
  });

  test("are told of without a name that repeats the password", async () => {
    const { notices } = await of({ [MISSING]: missing(["doc", `a${PASSWORD}`, "1", 1]) }, "select 1");
    expect(notices[0]).toContain("withheld");
    expect(notices[0]).not.toContain(PASSWORD);
  });

  test("of a table without partitions are not named beside a read, which fails where it needs them", async () => {
    expect((await of({ [MISSING]: missing(["doc", "plain", "", 2]) }, "select 1")).notices).toEqual([]);
  });

  test("are three at most, and more are said to be there", async () => {
    const rows = ["a", "b", "c", "d"].map((name) => ["doc", name, "1", 1]);
    expect((await of({ [MISSING]: missing(...rows) }, "select 1")).notices[0]).toEndWith(
      "doc.a (1 shard), doc.b (1 shard), doc.c (1 shard) and more.",
    );
  });

  test.each(["show tables", "refresh table t", "drop table t"])("are not asked for beside %j", async (statement) => {
    const { server } = await of({ [MISSING]: AWAY }, statement);
    expect(server.requests.filter(({ sql }) => sql === MISSING)).toEqual([]);
  });

  test("are asked for once in ten seconds", async () => {
    const { server, run } = await of({ [MISSING]: AWAY }, "select 1");
    expect(messages(await run("select 2"))).toEqual([READS]);
    expect(server.requests.filter(({ sql }) => sql === MISSING)).toHaveLength(1);
  });

  test("are found a second after a node is lost, although none were missing at the look before", async () => {
    const { server, run } = await of({ [MISSING]: missing() }, "select 1");
    server.answers.set(MISSING, AWAY);
    await pause(1_100);
    expect(messages(await run("select 2"))).toEqual([READS]);
  });

  test("are not asked for again where this user may not see them, and are after another failure", async () => {
    const unseen = await of({ [MISSING]: NO_SYS }, "select 1");
    await unseen.run("select 2");
    expect(unseen.server.requests.filter(({ sql }) => sql === MISSING)).toHaveLength(1);
    const failing = await of({ [MISSING]: errorAnswer(500, "X[a]", 5000) }, "select 1");
    failing.server.answers.set(MISSING, AWAY);
    expect(messages(await failing.run("select 2"))).toEqual([READS]);
    expect([unseen.notices, failing.notices]).toEqual([[], []]);
  });

  test("never hold the answer up for long", async () => {
    const started = performance.now();
    expect((await of({ [MISSING]: () => undefined }, "select 1")).notices).toEqual([]);
    expect(performance.now() - started).toBeWithin(1_900, 6_000);
  });
});

describe("a stop", () => {
  const ID = "5ab5ae06-7a3a-b4f0-4d0c-0f0d5b4a4a4a";
  const OTHER_ID = "00000000-0000-0000-0000-000000000001";
  const LONG = "select count(*) from a, b";
  const ENDED = "The server ended the statement.";

  /** A server that runs every statement until it is killed, and lists it under `ID`. */
  async function holding(more: Readonly<Record<string, Handler>> = {}, opening: Opening = READ_ONLY) {
    const held = new Map<string, ServerResponse>();
    const connection = await connected(
      {
        "*": ({ sent }, response) => void held.set(markOf(sent), response),
        [LOOKUP]: ({ args }) => {
          const mark = String(args?.[0]).slice(0, -1);
          return table(["id text"], [...held.keys()].some((each) => each.startsWith(mark)) ? [[ID]] : []);
        },
        [`KILL '${ID}'`]: () => {
          for (const response of held.values()) {
            response.writeHead(500, { "content-type": "application/json" });
            response.end(JSON.stringify(KILLED.body));
          }
          held.clear();
          return done(1);
        },
        ...more,
      },
      opening,
    );
    return { ...connection, held };
  }
  const kills = (server: FakeServer): string[] => server.executed().filter((sql) => /kill/i.test(sql));

  test("ends the statement on the server by its own mark, on a read-only connection too", async () => {
    const { server, held, execute, cancel } = await holding();
    const refusal = refusalOf(execute({ statement: LONG, runId: "a" }));
    await until(() => held.size === 1);
    const mark = [...held.keys()][0];
    expect(await cancel("a")).toEqual({ cancelled: true });
    expect(await refusal).toMatchObject({ kind: "cancelled", message: ENDED });
    const lookups = server.requests.filter(({ sql }) => sql === LOOKUP);
    expect(new Set(lookups.map(({ args }) => args?.[0]))).toEqual(new Set([`${mark?.trimEnd()}%`]));
    expect(kills(server)).toEqual([`KILL '${ID}'`]);
  });

  test("ends one of as many as run at once, and waits behind none of them", async () => {
    const { held, execute, cancel } = await holding();
    const all = ["a", "b", "c", "d", "e", "f"].map((runId) => refusalOf(execute({ statement: LONG, runId })));
    await until(() => held.size === 6);
    expect(await cancel("a")).toEqual({ cancelled: true });
    expect((await Promise.all(all)).map(({ kind }) => kind)).toEqual(["cancelled", ...Array(5).fill("database")]);
  });

  test("of a write says that what it had stored stays", async () => {
    const { held, execute, cancel } = await holding({}, {});
    const refusal = refusalOf(execute({ statement: "insert into a select * from b", runId: "a" }));
    await until(() => held.size === 1);
    await cancel("a");
    expect((await refusal).message).toBe(`${ENDED} Rows it had stored by then stay.`);
  });

  test.each([
    ["KILL invoked by user: a", "The statement was ended on the server."],
    ["statement_timeout (1s)", "The server ended the statement at its own time limit."],
  ])("that is not its own says the same of a write: %s", async (why, sentence) => {
    const killed = errorAnswer(500, `JobKilledException[Job killed. ${why}]`, 5005);
    const { run } = await connected({ "update t set a = 1": killed, "select 1": killed });
    expect((await refusalOf(run("update t set a = 1"))).message).toBe(`${sentence} Rows it had stored by then stay.`);
    expect((await refusalOf(run("select 1"))).message).toBe(sentence);
  });

  test("sends no other id than one the server lists for the mark, and nothing that is none", async () => {
    const wrong = ["1' or '1", "ALL", `${ID}' --`, ID.toUpperCase(), 5, null, `${ID}\n`];
    const { server, held, execute, cancel } = await holding({
      [LOOKUP]: table(["id text"], [...wrong.map((id) => [id]), [ID]]),
      [`KILL '${OTHER_ID}'`]: done(1),
    });
    const refusal = refusalOf(execute({ statement: LONG, runId: "a" }));
    await until(() => held.size === 1);
    await cancel("a");
    await refusal;
    expect(new Set(kills(server))).toEqual(new Set([`KILL '${ID}'`]));
  });

  test("ends each of two runs alone", async () => {
    const { server, held, execute, cancel } = await holding({
      [`KILL '${ID}'`]: () => done(0),
    });
    const [first, second] = ["a", "b"].map((runId) => refusalOf(execute({ statement: LONG, runId })));
    await until(() => held.size === 2);
    const [markA] = [...held.keys()];
    const waiting = cancel("a");
    await until(() => kills(server).length > 0);
    const asked = server.requests.filter(({ sql }) => sql === LOOKUP).map(({ args }) => args?.[0]);
    expect(new Set(asked)).toEqual(new Set([`${markA?.trimEnd()}%`]));
    for (const response of held.values()) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify(KILLED.body));
    }
    expect(await waiting).toEqual({ cancelled: true });
    expect((await first)?.message).toBe(ENDED);
    // Nobody of this run ended the other one.
    expect((await second)?.message).toBe("The statement was ended on the server.");
  });

  test("comes again until the statement is listed, since its request may still be on its way", async () => {
    let looks = 0;
    const { held, server, execute, cancel } = await holding({
      [LOOKUP]: () => {
        looks += 1;
        return table(["id text"], looks < 4 ? [] : [[ID]]);
      },
    });
    const refusal = refusalOf(execute({ statement: LONG, runId: "a" }));
    await until(() => held.size === 1);
    expect(await cancel("a")).toEqual({ cancelled: true });
    expect((await refusal).message).toBe(ENDED);
    expect([looks, kills(server).length]).toEqual([4, 1]);
  });

  test("of a statement that ended by itself leaves its answer as it is", async () => {
    const { held, execute, cancel } = await holding({
      [LOOKUP]: () => {
        for (const response of held.values()) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(table(["a integer"], [[1]]).body));
        }
        return table(["id text"]);
      },
    });
    const answer = execute({ statement: LONG, runId: "a" }).then(readAll);
    await until(() => held.size === 1);
    void cancel("a");
    // The rows are there, and a stop that came before them still closes what reads them.
    expect(
      await answer.then(
        ({ rows }) => rows,
        ({ message }: Error) => message,
      ),
    ).toBeOneOf([[[1]], "The statement was cancelled."]);
  });

  test("comes at the end of the statement's own time, and at the end of the call", async () => {
    const TOOK = "The statement took longer than its time, and the server ended it.";
    const own = await holding({}, { ...READ_ONLY, statementTimeoutMs: 80 });
    expect(await refusalOf(own.run(LONG))).toMatchObject({ kind: "timeout", message: TOOK });
    const call = await holding();
    const started = performance.now();
    expect(await refusalOf(call.run(LONG, { deadlineMs: 3_000 }))).toMatchObject({ kind: "timeout", message: TOOK });
    // A part of the call's time is kept for the stop.
    expect(performance.now() - started).toBeLessThan(3_000);
    expect([kills(own.server), kills(call.server)]).toEqual([[`KILL '${ID}'`], [`KILL '${ID}'`]]);
  });

  test("by the signal of the call is a cancel", async () => {
    const { held, run } = await holding();
    const controller = new AbortController();
    const refusal = refusalOf(run(LONG, { signal: controller.signal }));
    await until(() => held.size === 1);
    controller.abort();
    expect(await refusal).toMatchObject({ kind: "cancelled", message: ENDED });
  });

  test("before the statement is sent sends nothing", async () => {
    const { server, run } = await holding();
    const controller = new AbortController();
    const refusal = refusalOf(run(LONG, { signal: controller.signal }));
    controller.abort();
    expect(await refusal).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent. Nothing was run.",
    });
    expect(server.executed()).toEqual([]);
  });

  test("while the rows are read closes their connection, and asks the server for nothing", async () => {
    const slow: Handler = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"cols":["a"],"col_types":[9],"rows":[[1],[2]');
      return undefined;
    };
    const { server, execute, cancel } = await holding({ "select 1": slow });
    const answer = await execute({ statement: "select 1", runId: "a" });
    expect((await pull(answer)).rows).toEqual([[1]]);
    const rest = refusalOf(pull(answer));
    expect(await cancel("a")).toEqual({ cancelled: true });
    expect(await rest).toMatchObject({ kind: "cancelled", message: "The statement was cancelled." });
    expect(server.requests.filter(({ sql }) => sql === LOOKUP)).toEqual([]);
  });

  test("of no run that is out is none", async () => {
    const { cancel, run } = await holding({ "select 1": table(["a integer"], [[1]]) });
    await readAll(await run("select 1"));
    expect(await cancel("a")).toEqual({ cancelled: false });
  });

  const MAY_STILL_RUN = "The statement may still run on the server";
  test.each<[string, Readonly<Record<string, Handler>>, string]>([
    ["may not see its statements", { [LOOKUP]: NO_SYS }, "this user may not read sys.jobs, which a cancel needs"],
    [
      "meets a node that takes no KILL",
      { [`KILL '${ID}'`]: errorAnswer(403, "ReadOnlyException[Only read operations allowed on this node]", 4031) },
      "this node takes no KILL",
    ],
    ["finds no such statement", { [LOOKUP]: table(["id text"]) }, "which does not list it"],
  ])("that %s closes the connection and says that the statement may still run", async (_what, more, sentence) => {
    const { server, held, execute, cancel } = await holding(more);
    const refusal = refusalOf(execute({ statement: LONG, runId: "a" }));
    await until(() => held.size === 1);
    expect(await cancel("a")).toEqual({ cancelled: false });
    const { kind, message } = await refusal;
    expect(kind).toBe("connection");
    expect(message).toStartWith(MAY_STILL_RUN);
    expect(message).toContain(sentence);
    await until(() => [...held.values()].every((response) => response.destroyed));
    expect(server.executed().filter((sql) => sql === LONG)).toHaveLength(1);
  });

  test("that is never confirmed ends after ten seconds", async () => {
    const { held, execute, cancel } = await holding({ [`KILL '${ID}'`]: done(0) });
    const refusal = refusalOf(execute({ statement: LONG, runId: "a" }));
    await until(() => held.size === 1);
    const started = performance.now();
    expect(await cancel("a")).toEqual({ cancelled: false });
    expect((await refusal).message).toStartWith("The server did not confirm the cancel");
    expect(performance.now() - started).toBeWithin(9_500, 15_000);
  }, 30_000);
});

describe("a write whose answer never comes", () => {
  const cut: Handler = (_request, response) => void response.destroy();

  test("may have been carried out, and is not sent again", async () => {
    const { server, run } = await connected({ "insert into t values (1)": cut, "select 1": cut });
    expect((await refusalOf(run("insert into t values (1)"))).message).toEndWith(
      "The statement may have been carried out, in whole or in part. Look at the data before you run it again.",
    );
    expect((await refusalOf(run("select 1"))).message).not.toContain("carried out");
    expect(server.executed()).toEqual(["insert into t values (1)", "select 1"]);
  });
});

describe("the calls beside the editor", () => {
  test("answer the tree, a source, health, a panel and a check", async () => {
    const { record, handle, tree } = await connected({
      "*": ({ sql }) => {
        if (sql.includes("schemata")) return table(["name text"], [["doc"]]);
        if (sql.includes("GROUP BY 1, 2"))
          return table(["s text", "t text", "n bigint", "bytes bigint"], [["doc", "a", 1, 1]]);
        if (sql.startsWith("SHOW")) return table(["a text"], [["CREATE TABLE a"]]);
        if (sql.includes("table_type = ?")) return table(["name text", "closed boolean"], [["a", false]]);
        if (sql.includes("GROUP BY 1")) return table(["kind text", "n bigint"], [["BASE TABLE", 1]]);
        if (sql.includes("information_schema.columns")) {
          return table(
            ["t text", "name text", "type text", "nullable boolean", "fallback text", "made text"],
            [["a", "x", "integer", true, null, null]],
          );
        }
        if (sql.includes("key_column")) return table(["t text", "k text", "name text"]);
        return table(["one integer"]);
      },
    });
    const ctx = () => callContext();
    expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "doc" }] });
    expect(await tree({ action: "count", container: ["doc"] })).toMatchObject({ counts: { table: { count: 1 } } });
    expect(await tree({ action: "list", container: ["doc"], kind: "table" })).toMatchObject({
      objects: [{ name: "a" }],
    });
    expect(await tree({ action: "describe", path: ["doc", "a"], kind: "table" })).toMatchObject({
      detail: { columns: [{ name: "x" }] },
    });
    expect(await tree({ action: "describeMany", container: ["doc"], kind: "table" })).toMatchObject({
      details: [{ path: ["doc", "a"] }],
    });
    const source = await record.objects!.source!(handle, { path: ["doc", "a"], kind: "table" }, ctx());
    expect(source.parts[0]).toMatchObject({ text: "CREATE TABLE a" });
    expect(await record.health!(handle, ctx())).toMatchObject({ description: "CrateDB 6.5.4" });
    expect(await record.monitoring!.panel!(handle, { panel: "tables" }, ctx())).toMatchObject({
      tables: [{ tableName: "a" }],
    });
    expect(await record.monitoring!.panel!(handle, { panel: "activeSessions", limit: 50 }, ctx())).toMatchObject({
      activeSessions: [],
    });
    expect(await record.testConnection!.check!(handle, ctx())).toEqual({ cautions: [] });
  });

  test("end at the statement's time limit, and a failure is the host's", async () => {
    const { record, handle } = await connected({ "*": () => undefined }, { statementTimeoutMs: 60 });
    expect(await refusalOf(record.health!(handle, callContext()))).toMatchObject({ kind: "timeout" });
  });

  test("name the password in no failure, whatever the server writes", async () => {
    const { record, handle, run } = await connected({ "*": errorAnswer(400, `X[${PASSWORD} is wrong]`, 4000) });
    const found = [await refusalOf(run("select 1")), await refusalOf(record.health!(handle, callContext()))];
    for (const { message } of found) expect(message).toStartWith("(the server's text was withheld");
  });
});

test("a close ends the statement that is out", async () => {
  const { server, close, run } = await connected({ "select 1": () => undefined });
  const refusal = refusalOf(run("select 1"));
  await until(() => server.executed().length === 1);
  await close();
  expect(await refusal).toMatchObject({ message: "The connection was closed while the request was out." });
  await until(() => server.sockets.open === 0);
});
