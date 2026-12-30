/** The record as Studio's host reaches it, over a server in Exasol's place. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { encodedRowBytes, type MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { PASSWORD, USER } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { type FakeAnswer, type FakeOptions, MATERIAL, NO_PREPROCESSOR, oneText } from "../helpers/fake-exasol";
import { closeAll, opened, provider, READ_ONLY, start, until } from "../helpers/opened";
import { callContext, openContext, readAll, refusalOf } from "../helpers/served";

afterEach(closeAll);

/* oxlint-disable no-await-in-loop -- each test asks one thing after the other. */

const N = { name: "N", type: "DECIMAL", precision: 18, scale: 0 };
const upTo = (count: number): readonly (readonly number[])[] => Array.from({ length: count }, (_, at) => [at + 1]);
const numbers = (count: number, more: Partial<{ inline: number; part: number }> = {}): FakeAnswer => ({
  columns: [N],
  rows: upTo(count),
  ...more,
});
const only =
  (answer: FakeAnswer): FakeOptions["answer"] =>
  (sql) =>
    sql.startsWith("select") ? answer : undefined;

describe("an open", () => {
  test("signs in once over TLS, as a session that commits nothing, and holds no socket", async () => {
    const { server } = await opened({}, { connection: { database: "SALES" } });
    expect(server.sessions.map(({ signIn }) => signIn)).toEqual([
      {
        username: USER,
        password: PASSWORD,
        useCompression: false,
        clientName: "LibreDB Studio",
        attributes: { currentSchema: "SALES", autocommit: false },
      },
    ]);
    expect(server.sessions[0]!.statements).toEqual([NO_PREPROCESSOR]);
    await until(() => server.open() === 0);
  });

  test("is refused with the words of the sign-in, and never tried twice", async () => {
    const server = await start();
    expect(await refusalOf(provider.open(openContext(server.port, { connection: { password: "another" } })))).toEqual({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    expect(server.sessions).toHaveLength(1);
  });

  test("is given up where the server answers its sign-in with something large, or not at all", async () => {
    const large = await start({ login: { publicKeyPem: "x".repeat(70_000) } });
    expect(await refusalOf(provider.open(openContext(large.port)))).toEqual({
      kind: "connection",
      message: "The answer is not one of Exasol. Check Host and Port.",
    });
    const silent = await start({ signIn: "silent" });
    const real = globalThis.setTimeout;
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms: number) =>
      real(work, ms === 8_000 ? 200 : ms)) as never);
    try {
      expect(await refusalOf(provider.open(openContext(silent.port)))).toEqual({
        kind: "connection",
        message: "The server did not answer in time. Check Host and Port.",
      });
      await until(() => silent.open() === 0);
    } finally {
      set.mockRestore();
    }
  });

  test("names a schema that is not there", async () => {
    const server = await start({
      signIn: { code: "08004", text: "Connection exception - schema NOPE not found. (Session: 1234567890)" },
    });
    expect(await refusalOf(provider.open(openContext(server.port, { connection: { database: "NOPE" } })))).toEqual({
      kind: "config",
      message: "The schema NOPE does not exist, or this user may not see it.",
    });
  });

  test("passes a refusal of the egress service on as the very object, and dials nothing", async () => {
    const server = await start();
    const refusal = new Error("this address is not allowed");
    const thrown = await provider
      .open(openContext(server.port, { egress: throwingEgress(refusal) }))
      .catch((error: unknown) => error);
    expect(thrown).toBe(refusal);
    expect(server.open()).toBe(0);
  });
});

describe("the server's certificate", () => {
  const verifying = { mode: "verify-full", caCert: MATERIAL.ca } as const;

  test.each([
    ["by an authority nobody named", { mode: "verify-system" } as const, {}, "certificate"],
    ["by another authority", { mode: "verify-ca", caCert: MATERIAL.otherCa } as const, {}, "certificate"],
    ["for another name", verifying, { host: "db.example" }, "TLS server name"],
  ])("ends the open %s, before the sign-in", async (_, tls, connection, words) => {
    const server = await start();
    const { kind, message } = await refusalOf(
      provider.open(openContext(server.port, { tls, connection, egress: loopbackEgress() })),
    );
    expect(kind).toBe("connection");
    expect(message).toContain(words);
    expect(server.sessions).toEqual([]);
  });

  test("is checked for the name the connection gives in the place of its host", async () => {
    const connection = { host: "db.example", tlsServerName: "localhost" };
    const { server } = await opened({}, { connection, tls: verifying, egress: loopbackEgress() });
    expect(server.sessions).toHaveLength(1);
  });

  test("is that of the far end behind a tunnel", async () => {
    const far = { tunnelFarEnd: { host: "db.example", port: 8563 }, tls: verifying };
    const server = await start();
    expect((await refusalOf(provider.open(openContext(server.port, far)))).message).toContain("db.example:8563");
    const named = { ...far, connection: { tlsServerName: "localhost" } };
    await provider.open(openContext(server.port, named));
    expect(server.sessions).toHaveLength(1);
  });
});

describe("a read", () => {
  test("answers its columns, its rows and their count", async () => {
    const { execute, server } = await opened({ answer: only(numbers(3)) });
    const answer = await execute("select n from t");
    expect(answer).toMatchObject({ pageApplied: true, warnings: [] });
    expect(answer.results[0]!.columns).toEqual([{ name: "N", type: "DECIMAL(18,0)" }]);
    expect(await readAll(answer)).toEqual({ rows: [[1], [2], [3]], rowCount: 3, warnings: [] });
    await until(() => server.open() === 0);
  });

  test("of a later page runs the statement again as it was typed, and tells the count only where it is known", async () => {
    const { execute, server } = await opened({ answer: only(numbers(5)) });
    expect(await readAll(await execute("select n from t -- all", { limit: 2 }))).toEqual({
      rows: [[1], [2]],
      warnings: [],
    });
    expect((await readAll(await execute("select n from t -- all", { limit: 2, offset: 2 }))).rows).toEqual([[3], [4]]);
    expect(await readAll(await execute("select n from t -- all", { limit: 2, offset: 4 }))).toEqual({
      rows: [[5]],
      rowCount: 5,
      warnings: [],
    });
    expect(server.statements()).toEqual(Array(3).fill("select n from t -- all"));
  });

  test("asks the server for the rows up to the end of its page, and for all where that has no number", async () => {
    const { execute, server } = await opened({ answer: only(numbers(5)) });
    for (const [offset, limit, most] of [
      [0, 501, 501],
      [1_000, 501, 1_501],
      [2_147_483_000, 647, 2_147_483_647],
      [2_147_483_000, 648, 0],
    ] as const) {
      await readAll(await execute("select n from t", { offset, limit }));
      expect(server.sessions.at(-1)!.most.at(-1)).toBe(most);
    }
  });

  test("whose refusal repeats the password as it was sent is told without the server's words", async () => {
    const answer: FakeOptions["answer"] = (_, { encrypted }) => ({ code: "42000", text: `no ${encrypted}` });
    const { execute, server } = await opened({ answer });
    const { message } = await refusalOf(execute("select n from t"));
    expect(server.sessions.at(-1)!.encrypted.length).toBeGreaterThan(100);
    expect(message).toContain("(the server's text was withheld");
  });

  test("of a long result asks for the rows of its page alone, part by part, and for none ahead", async () => {
    const { execute, server } = await opened({ answer: only(numbers(5_000, { part: 700 })) });
    const answer = await execute("select n from t", { limit: 1_500, offset: 1_200 });
    const commands = () => server.sessions.at(-1)!.commands.filter((command) => command === "fetch").length;
    expect(commands()).toBe(0);
    expect((await readAll(answer)).rows).toEqual(upTo(2_700).slice(1_200));
    expect(commands()).toBe(3);
  });

  test("that breaks off behind its first rows is told as a part", async () => {
    const breaking = (reading: "broken" | { code: string; text: string }): FakeOptions => ({
      answer: only({ columns: [N], rows: upTo(1_200), inline: 100, reading: () => reading }),
    });
    const lost = await opened(breaking("broken"));
    expect(await refusalOf(lost.execute("select n from t", { limit: 1_100 }).then(readAll))).toEqual({
      kind: "connection",
      message: "The connection ended before the result's end, so the rows shown are not all.",
    });
    const failed = await opened(breaking({ code: "40004", text: "Out of memory (Session: 1234567890)" }));
    expect(await refusalOf(failed.execute("select n from t", { limit: 1_100 }).then(readAll))).toEqual({
      kind: "connection",
      message:
        "The server could not read the result to its end, so the rows shown are not all. The server said: Out of memory (code 40004)",
    });
  });

  test("with a row over a batch's bytes is told of it before the row is built", async () => {
    const wide = "x".repeat(1_100_000);
    const { execute } = await opened({
      answer: only({ columns: [{ name: "V", type: "VARCHAR", size: 2_000_000 }], rows: [["a"], [wide], ["b"]] }),
    });
    const answer = await execute("select v from t");
    const [result] = answer.results;
    const limit = { maxRows: 1_000, maxBytes: 4_194_304, measure: encodedRowBytes, readsNextRowBytes: true as const };
    const first = await result!.next(limit);
    expect(first).toMatchObject({ rows: [["a"]], done: false });
    expect(first.nextRowBytes).toBeGreaterThanOrEqual(1_100_000);
    expect((await readAll(answer)).rows).toEqual([[wide], ["b"]]);
  });

  test("says where a statement went wrong", async () => {
    const { execute } = await opened({
      answer: only({ code: "42000", text: "object NOPE not found [line 2, column 6] (Session: 1234567890)" }),
    });
    const thrown = (await execute("select 1\nfrom nope").catch((error: unknown) => error)) as Error;
    expect(thrown.message).toBe(
      "The statement cannot be read, or it names something that is not there. The server said: object NOPE not found [line 2, column 6] (code 42000)",
    );
    expect(Object.getOwnPropertyDescriptor(thrown, PROVIDER_ERROR_POSITION_KEY)?.value).toBe(15);
  });
});

describe("a write", () => {
  test("is committed by a session of its own, which keeps the server's pre-processor", async () => {
    const { execute, server } = await opened({ answer: () => ({ changed: 3 }) });
    const written = await execute("insert into t values (1)");
    expect(written.pageApplied).toBe(false);
    expect(await readAll(written)).toEqual({ rows: [], rowCount: 3, warnings: [] });
    const { signIn, statements } = server.sessions.at(-1)!;
    expect(signIn?.attributes).toEqual({});
    expect(statements).toEqual(["insert into t values (1)"]);
    await until(() => server.open() === 0);
  });

  test("that counts nothing answers no number", async () => {
    const { execute } = await opened({ answer: () => ({ changed: 0 }) });
    expect(await readAll(await execute("create table t (i int)"))).toEqual({ rows: [], warnings: [] });
  });

  test.each([
    ["insert into t values (1)", "The statement was carried out whole or not at all: look before you run it again."],
    ["execute script s()", "The script may have been carried out in whole or in part: look before you run it again."],
    [
      "import into t from local csv file 'a'",
      "The database took all of the import or nothing: look before you run it again.",
    ],
    ["export t into local csv file 'a'", "A part of the file may be there: look before you run it again."],
  ])("that ends without an answer says what may be there: %s", async (statement, sentence) => {
    const { execute } = await opened({ answer: () => "broken" });
    expect(await refusalOf(execute(statement))).toEqual({
      kind: "connection",
      message: `The connection ended before the server's answer. ${sentence}`,
    });
  });

  test.each([
    ["execute script s()", " What the script had committed before stays."],
    ["export t into local csv file 'a'", " A part of the file may be there."],
    ["insert into t values (1)", ""],
  ])("that the server refuses says what stays: %s", async (statement, sentence) => {
    const { execute } = await opened({ answer: () => ({ code: "22012", text: "division by zero" }) });
    expect((await refusalOf(execute(statement))).message).toBe(
      `A value does not fit. The server said: division by zero (code 22012)${sentence}`,
    );
  });
});

describe("a read-only connection", () => {
  test("is one by the connection's own setting and by the profile it is opened under", async () => {
    for (const policy of [{ refuseWrites: true }, { readOnly: true, sendsStatements: false }]) {
      const { execute } = await opened({ answer: () => ({ changed: 1 }) }, { policy });
      expect((await refusalOf(execute("insert into t values (1)"))).kind).toBe("refused-before-send");
    }
  });

  test("runs in a session that commits nothing and has no pre-processor", async () => {
    const { execute, server } = await opened({ answer: only(numbers(1)) }, READ_ONLY);
    await readAll(await execute("select n from t"));
    const { signIn, statements } = server.sessions.at(-1)!;
    expect(signIn?.attributes).toEqual({ autocommit: false });
    expect(statements).toEqual([NO_PREPROCESSOR, "select n from t"]);
    expect(server.sessions.flatMap((session) => session.statements).join()).not.toMatch(/commit/i);
  });

  test("sends nothing where the pre-processor cannot be turned off", async () => {
    let isOpen = false;
    const refused = { code: "42500", text: "insufficient privileges for ALTER SESSION" };
    const { execute, server } = await opened({ preprocessor: () => (isOpen ? refused : undefined) }, READ_ONLY);
    isOpen = true;
    expect((await refusalOf(execute("select 1"))).kind).toBe("permission");
    expect(server.statements()).toEqual([]);
  });

  test("sends a function's name only to a server that has it for itself", async () => {
    for (const [release, sent] of [
      ["2025.1.4", []],
      ["2026.2.0-nano.9", ["select last_day(d) from t"]],
    ] as const) {
      const { execute, server } = await opened({ release, answer: only(numbers(1)) }, READ_ONLY);
      await execute("select last_day(d) from t").then(readAll, () => {});
      expect(server.statements()).toEqual([...sent]);
    }
  });

  test("opens no socket for what is no read", async () => {
    const { execute, server } = await opened({ answer: only(numbers(1)) }, READ_ONLY);
    const sessions = server.sessions.length;
    for (const statement of [
      "insert into t values (1)",
      "select * into table x from t",
      "select mine(1)",
      "select * from (import from local csv file 'a')",
      "select 1; select 2",
      "commit",
      "",
    ]) {
      expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    }
    expect([server.sessions.length, server.statements()]).toEqual([sessions, []]);
  });
});

test("two runs of one name are not both taken, and one without a name goes on beside them", async () => {
  const { execute, cancel, server } = await opened({
    answer: (sql) => (sql === "slow" ? "running" : only(numbers(1))!(sql, undefined as never)),
  });
  const slow = refusalOf(execute("slow", { runId: "a" }));
  await until(() => server.statements().includes("slow"));
  expect((await refusalOf(execute("select 1", { runId: "a" }))).message).toContain("already running");
  await readAll(await execute("select 1"));
  await cancel("a");
  expect((await slow).kind).toBe("cancelled");
  for (let again = 0; again < 2; again += 1) {
    await readAll(await execute("select 1", { runId: "a" }));
  }
});

test("a close ends what is still open", async () => {
  const { execute, handle, server } = await opened({ answer: () => "silent" }, READ_ONLY);
  const run = refusalOf(execute("select 1"));
  await until(() => server.statements().length === 1);
  await provider.close(handle, callContext());
  expect(await run).toEqual({ kind: "connection", message: "This connection was closed." });
  await until(() => server.open() === 0);
});

test("a cell whose digits the session's format cuts is told once, in the first answer", async () => {
  const { execute } = await opened({
    answer: only({
      columns: [{ name: "TS", type: "TIMESTAMP", precision: 9 }],
      rows: [["2024-07-01 12:00:00.123456"]],
    }),
  });
  const { warnings } = await execute("select ts from t");
  expect(warnings).toEqual([
    {
      message:
        "TS keeps 9 digits of a second and the session's format shows 6. Use TO_CHAR(TS, 'YYYY-MM-DD HH24:MI:SS.FF9') to see all.",
    },
  ]);
});

describe("the calls beside the editor", () => {
  const rows = (...values: readonly (readonly unknown[])[]): FakeAnswer => ({
    columns: (values[0] ?? [null]).map((_, at) => ({ name: `C${at}`, type: "VARCHAR", size: 128 })),
    rows: values,
  });
  const answer = (sql: string): FakeAnswer | undefined => {
    if (sql.includes("EXA_ALL_SCHEMAS ORDER BY")) return rows(["HR"], ["SALES"]);
    if (sql.startsWith("SELECT OBJECT_TYPE")) return rows(["TABLE", 2], ["SCRIPT", 1]);
    if (sql.includes("FROM SYS.EXA_ALL_TABLES T")) {
      return sql.startsWith("SELECT T.TABLE_SCHEMA") ? rows(["SALES", "ORDERS", 7, 4_096]) : rows(["ORDERS", 7, 4_096]);
    }
    if (sql.includes("EXA_ALL_COLUMNS")) return rows(["ORDERS", "ID", "DECIMAL(18,0)", false, null]);
    if (sql.includes("EXA_ALL_CONSTRAINT_COLUMNS")) return rows(["ORDERS", "PRIMARY KEY", "ID", null, null, null]);
    if (sql.includes("VIEW_TEXT")) return oneText("VIEW_TEXT", "CREATE VIEW SALES.V AS SELECT 1");
    if (sql.includes("OBJECT_TYPE = 'SCHEMA' ORDER BY")) return rows(["SALES", 4_096]);
    return undefined;
  };

  test("the health repeats no password a server states as its release", async () => {
    const { handle } = await opened({ answer: (sql) => (sql.includes("EXA_METADATA") ? rows([PASSWORD]) : undefined) });
    expect((await provider.health(handle, callContext())).description).toStartWith(
      "Exasol (the server's text was withheld",
    );
  });

  test("the tree, a source, the health and the check", async () => {
    const { handle } = await opened({ answer }, { connection: { database: "sales" } });
    const tree = provider.objects!.tree!;
    expect(await tree(handle, { action: "containers" }, callContext())).toEqual({
      containers: [
        { path: ["HR"], name: "HR", level: 0 },
        { path: ["SALES"], name: "SALES", level: 0, isSessionDefault: true },
      ],
    });
    expect(await tree(handle, { action: "count", container: ["SALES"] }, callContext())).toEqual({
      counts: { table: { count: 2 }, view: { count: 0 }, function: { count: 0 }, script: { count: 1 } },
    });
    expect(await tree(handle, { action: "list", container: ["SALES"], kind: "table" }, callContext())).toEqual({
      objects: [{ path: ["SALES", "ORDERS"], name: "ORDERS", kind: "table", rowCount: 7, sizeBytes: 4_096 }],
    });
    const columns = [{ name: "ID", type: "DECIMAL(18,0)", nullable: false, isPrimary: true }];
    const detail = { path: ["SALES", "ORDERS"], columns, indexes: [], foreignKeys: [] };
    expect(await tree(handle, { action: "describe", path: ["SALES", "ORDERS"], kind: "table" }, callContext())).toEqual(
      { detail },
    );
    expect(
      await tree(handle, { action: "describeMany", container: ["SALES"], kind: "table", limit: 200 }, callContext()),
    ).toEqual({ details: [detail] });
    const source = await provider.objects!.source!(handle, { path: ["SALES", "V"], kind: "view" }, callContext());
    expect(source.parts).toMatchObject([
      { id: "definition", text: "CREATE VIEW SALES.V AS SELECT 1", language: "sql" },
    ]);
    expect((await provider.health(handle, callContext())).description).toBe("Exasol 2026.2.0");
    expect(await provider.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
  });

  test("a panel is answered, and a call whose time is over says so", async () => {
    const { handle, server } = await opened({
      answer: (sql) => (sql.startsWith("SELECT SESSION_ID") ? "silent" : answer(sql)),
    });
    const panel = (request: MonitoringPanelRequest, deadlineMs = 5_000) =>
      provider.monitoring!.panel!(handle, request, callContext({ deadlineMs }));
    expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version: "2026.2.0", uptime: "N/A" } });
    expect(await panel({ panel: "tables" })).toMatchObject({ tables: [{ tableName: "ORDERS", rowCount: 7 }] });
    expect(await panel({ panel: "storage" })).toMatchObject({ storage: [{ name: "SALES", sizeBytes: 4_096 }] });
    expect(await refusalOf(panel({ panel: "activeSessions", limit: 50 }, 300))).toEqual({
      kind: "timeout",
      message: "The server did not answer within the time of the call.",
    });
    await until(() => server.open() === 0);
  });
});
