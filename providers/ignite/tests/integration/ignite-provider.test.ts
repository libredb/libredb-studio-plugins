/** The record as Studio's host reaches it, over a server in a node's place. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { replayed, SERVERS } from "../helpers/captures";
import { PASSWORD, SIGN_IN } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import { type FakeIgnite, type FakeOptions, fakeIgnite, framed, i32 } from "../helpers/fake-ignite";
import { callContext, type Opening, openContext, readAll, refusalOf, served } from "../helpers/served";

const provider = served();
const servers: FakeIgnite[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(options: FakeOptions = {}): Promise<FakeIgnite> {
  const server = await fakeIgnite(options);
  servers.push(server);
  return server;
}

async function opened(options: FakeOptions = {}, opening: Opening = {}) {
  const server = await start(options);
  const { handle } = await provider.open(openContext(server.port, opening));
  const execute = (statement: string, more: { limit?: number; offset?: number; plan?: true; runId?: string } = {}) => {
    const { limit = 501, offset = 0, ...rest } = more;
    return provider.console!.execute(handle, { statement, page: { limit, offset }, ...rest }, callContext());
  };
  const before = server.asked.length;
  return { server, handle, execute, statements: () => server.asked.slice(before).map(({ sql }) => sql) };
}

/** Waits until no connection is open, and fails where one stays. */
async function untilClosed(server: FakeIgnite): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  for (let waited = 0; server.open() > 0 && waited < 900; waited += 5) await Bun.sleep(5);
  expect(server.open()).toBe(0);
}

const INACTIVE = { status: 1, message: "50000: Can not perform the operation because the cluster is inactive." };
const NUMBERS = (count: number): FakeOptions => ({
  answer: () => ({ columns: ["N"], rows: Array.from({ length: count }, (_, at) => [at]) }),
});

/* oxlint-disable no-await-in-loop -- each test asks one thing after the other. */
describe("an open", () => {
  test("signs in once, asks what the server is and holds no socket", async () => {
    const { server, handle } = await opened({
      signIn: SIGN_IN,
      version: null,
      answer: ({ sql }) => replayed("2.18.0-h2", sql),
    });
    expect([server.connections(), server.asked.map(({ sql }) => sql.split(" ")[1])]).toEqual([
      1,
      ["VERSION", "QUERY_ENGINE()", '"VALUE"'],
    ]);
    await untilClosed(server);
    expect(await provider.testConnection!.check!(handle, callContext())).toEqual({
      cautions: [expect.objectContaining({ id: "sign-in-off" })],
    });
  });

  test("is refused with the words of the sign-in, and never tried twice", async () => {
    const server = await start({ signIn: SIGN_IN });
    const opening = openContext(server.port, { connection: { password: "another" } });
    expect(await refusalOf(provider.open(opening))).toEqual({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    expect(server.connections()).toBe(1);
  });

  test("is refused where the schema is not there, with what to look at", async () => {
    // One engine takes no statement at all with a schema it does not have, and does not say why.
    const server = await start({
      version: null,
      answer: ({ sql, schema }) =>
        schema === "public"
          ? { status: 1, message: "class org.apache.ignite.IgniteCheckedException: null" }
          : replayed("2.18.0-calcite", sql),
    });
    expect(await refusalOf(provider.open(openContext(server.port, { connection: { database: "public" } })))).toEqual({
      kind: "config",
      message: "The schema public does not exist. Names are compared with their letter case: PUBLIC, not public.",
    });
    const { handle } = await provider.open(openContext(server.port, { connection: { database: "PUBLIC" } }));
    expect(server.asked.every(({ schema }) => schema === undefined)).toBe(true);
    await refusalOf(
      provider.console!.execute(handle, { statement: "SELECT 1", page: { limit: 1, offset: 0 } }, callContext()),
    );
    expect(server.asked.at(-1)!.schema).toBe("PUBLIC");
  });

  test("passes a refusal of the egress service on as the very object, and dials nothing", async () => {
    const server = await start();
    const refusal = new Error("this address is not allowed");
    const thrown = await provider
      .open(openContext(server.port, { egress: throwingEgress(refusal) }))
      .catch((error: unknown) => error);
    expect(thrown).toBe(refusal);
    expect(server.connections()).toBe(0);
  });

  test("of a cluster that is not active works, and says what to do", async () => {
    const { handle, execute } = await opened({ version: null, answer: () => INACTIVE });
    const told = "The cluster is not active, and no statement runs until it is: control.sh --set-state ACTIVE.";
    expect(await provider.testConnection!.check!(handle, callContext())).toEqual({
      cautions: [{ id: "cluster-inactive", text: told }],
    });
    expect((await provider.health(handle, callContext())).description).toBe(`Apache Ignite. ${told}`);
    expect(await refusalOf(execute("SELECT 1"))).toEqual({ kind: "connection", message: told });
  });
});

describe("a read", () => {
  test("answers its columns, its rows and their count", async () => {
    const { execute, server } = await opened(NUMBERS(300));
    const answer = await execute("SELECT N FROM T;");
    expect(answer).toMatchObject({ pageApplied: true, warnings: [] });
    expect(answer.results[0]!.columns).toEqual([{ name: "N", type: "INT" }]);
    const { rows, rowCount } = await readAll(answer);
    expect([rows.length, rows[299], rowCount]).toEqual([300, [299], 300]);
    expect(server.asked.at(-1)).toMatchObject({ sql: "SELECT N FROM T", partRows: 128 });
    await untilClosed(server);
  });

  test("of a later page runs the statement again, as it was typed", async () => {
    const { execute, statements } = await opened(NUMBERS(5));
    expect((await readAll(await execute("SELECT N -- all", { limit: 2 }))).rows).toEqual([[0], [1]]);
    expect((await readAll(await execute("SELECT N -- all", { limit: 2, offset: 2 }))).rows).toEqual([[2], [3]]);
    expect(statements()).toEqual(["SELECT N -- all", "SELECT N -- all"]);
  });

  test("as a plan has EXPLAIN PLAN FOR in front, on a read-only connection too", async () => {
    const { execute, statements } = await opened(
      { answer: () => ({ columns: ["PLAN"], rows: [["scan"]] }) },
      { policy: { refuseWrites: true } },
    );
    expect((await readAll(await execute("SELECT 1;", { plan: true }))).rows).toEqual([["scan"]]);
    expect(statements()).toEqual(["EXPLAIN PLAN FOR SELECT 1"]);
  });

  test("whose first column has the name of a count is no write", async () => {
    const { execute } = await opened({ version: null, answer: ({ sql }) => replayed("2.18.0-h2", sql) });
    const answer = await execute("SELECT 1 AS UPDATED");
    expect(answer.results[0]!.columns).toEqual([{ name: "UPDATED", type: "INT" }]);
    expect((await readAll(answer)).rows).toEqual([[1]]);
  });

  test("that breaks off behind its first rows is told as a part", async () => {
    const { execute } = await opened({ ...NUMBERS(300), onNext: () => "close" });
    expect((await refusalOf(execute("SELECT N FROM T").then(readAll))).message).toBe(
      "The connection broke off before the result's end, so the rows shown are not all.",
    );
    const closed = await opened({ ...NUMBERS(300), onNext: () => ({ status: 1_011, message: "gone" }) });
    expect((await refusalOf(closed.execute("SELECT N FROM T").then(readAll))).message).toBe(
      "The server closed this result. Run the statement again.",
    );
  });
});

describe("a write", () => {
  test("answers the rows it changed, and one that counts none answers no number", async () => {
    for (const as of ["UPDATED", "ROWCOUNT"] as const) {
      const { execute } = await opened({ answer: ({ sql }) => ({ changed: sql.startsWith("INSERT") ? 3 : 0, as }) });
      const written = await execute("INSERT INTO T VALUES (1)");
      expect(written.pageApplied).toBe(false);
      expect(await readAll(written)).toEqual({ rows: [], rowCount: 3, warnings: [] });
      expect(await readAll(await execute("CREATE TABLE T (A INT PRIMARY KEY)"))).toEqual({ rows: [], warnings: [] });
      expect((await readAll(await execute("WITH A AS (SELECT 1) UPDATE T SET A = 1"))).rowCount).toBe(0);
    }
  });

  test("answered in another form shows what came, and says so", async () => {
    const { execute } = await opened(NUMBERS(2));
    const answer = await execute("INSERT INTO T VALUES (1)");
    expect(answer.warnings).toEqual([
      { message: "The server answered this statement in a form this package does not know." },
    ]);
    expect((await readAll(answer)).rows).toEqual([[0], [1]]);
    // A count is one number of 8 bytes; anything else under its name is shown and not counted.
    for (const rows of [[[BigInt(3)], [BigInt(4)]], [[3]], [["3"]], [[null]], []]) {
      const odd = await opened({ answer: () => ({ columns: ["UPDATED"], rows }) });
      const shown = await odd.execute("INSERT INTO T VALUES (1)");
      expect(shown.warnings).toHaveLength(1);
      expect((await readAll(shown)).rows).toHaveLength(rows.length);
    }
  });

  test("whose answer cannot be read may have been carried out, and says so", async () => {
    const { execute } = await opened({ answer: () => ({ body: Buffer.from("broken") }) });
    expect((await refusalOf(execute("INSERT INTO T VALUES (1)"))).message).toEndWith(
      "The statement may have been carried out, in part or whole. Look at the data before you run it again.",
    );
    const odd = await opened({ answer: () => ({ raw: framed(i32(1)) }) });
    expect((await refusalOf(odd.execute("DELETE FROM T"))).message).toEndWith("before you run it again.");
    expect((await refusalOf(odd.execute("SELECT 1"))).message).toBe("Ignite sent a message this package cannot read.");
    const unknown = await opened({ answer: () => ({ columns: ["N"], rows: [[Buffer.from([200])]] }) });
    expect((await refusalOf(unknown.execute("DELETE FROM T"))).message).toEndWith("before you run it again.");
    expect((await refusalOf(unknown.execute("SELECT 1"))).message).toEndWith("which this package does not know.");
  });

  test("that failed in its middle says that what it changed stays, and one that never began does not", async () => {
    const { execute } = await opened({
      answer: ({ sql }) => ({
        status: 1,
        message: sql.includes("NOWHERE") ? '42000: Table "NOWHERE" not found' : "23000: Failed to INSERT some keys",
      }),
    });
    const told = async (sql: string): Promise<string> => (await refusalOf(execute(sql))).message;
    expect(await told("INSERT INTO T SELECT * FROM S")).toBe(
      "The server refused it. The server said: Failed to INSERT some keys. Rows it changed before that stay.",
    );
    for (const sql of ["UPDATE T SET A = 1", "DELETE FROM T", "MERGE INTO T USING S ON 1 = 1"]) {
      expect(await told(sql)).toEndWith("Rows it changed before that stay.");
    }
    expect(await told("INSERT INTO NOWHERE SELECT * FROM S")).not.toContain("stay");
    expect(await told("SELECT * FROM S")).not.toContain("stay");
  });
});

describe("a read-only connection", () => {
  test("is one by the connection's own setting and by the profile it is opened under", async () => {
    for (const policy of [{ refuseWrites: true }, { readOnly: true, sendsStatements: false }]) {
      const { execute } = await opened({ answer: () => ({ changed: 1 }) }, { policy });
      expect((await refusalOf(execute("INSERT INTO T VALUES (1)"))).kind).toBe("refused-before-send");
    }
  });

  test("sends a function's name only to a server that has it for itself", async () => {
    for (const [server, sent] of [
      ["2.16.0-calcite", []],
      ["2.18.0-h2", []],
      ["2.18.0-calcite", ["SELECT SECH(1)"]],
    ] as const) {
      const { execute, statements } = await opened(
        { version: null, answer: ({ sql }) => replayed(server, sql) ?? { columns: ["N"], rows: [] } },
        { policy: { refuseWrites: true } },
      );
      await execute("SELECT SECH(1)").then(readAll, () => {});
      expect(statements()).toEqual([...sent]);
    }
  });

  test("opens no socket for what is no read", async () => {
    const { execute, server, statements } = await opened(NUMBERS(1), { policy: { refuseWrites: true } });
    const connections = server.connections();
    for (const statement of [
      "INSERT INTO T VALUES (1)",
      "WITH a AS (SELECT 1) DELETE FROM T",
      "SELECT NOFUNCTION(1)",
      "SELECT 1; SELECT 2",
      "SELECT $$a$$",
      "KILL QUERY 'x'",
      "",
    ]) {
      expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      expect((await refusalOf(execute(statement, { plan: true }))).kind).toBe("refused-before-send");
    }
    expect([server.connections(), statements()]).toEqual([connections, []]);
    await readAll(await execute("SELECT 1"));
    expect(statements()).toEqual(["SELECT 1"]);
  });
});

test("two runs of one name are not both taken, and one without a name goes on beside them", async () => {
  const { execute, handle } = await opened({
    answer: ({ sql }) =>
      sql === "SELECT 2" ? "silence" : sql === "SELECT 1" ? { columns: ["N"], rows: [] } : undefined,
  });
  const slow = refusalOf(execute("SELECT 2", { runId: "a" }));
  await Bun.sleep(20);
  expect((await refusalOf(execute("SELECT 1", { runId: "a" }))).message).toContain("already running");
  await readAll(await execute("SELECT 1"));
  await provider.close(handle, callContext());
  expect(await slow).toEqual({ kind: "connection", message: "This connection was closed." });
});

test("a close ends what is still open", async () => {
  const { execute, handle, server } = await opened({
    answer: ({ sql }) => (sql === "SELECT 1" ? "silence" : undefined),
  });
  const run = refusalOf(execute("SELECT 1"));
  await Bun.sleep(20);
  await provider.close(handle, callContext());
  expect(await run).toEqual({ kind: "connection", message: "This connection was closed." });
  await untilClosed(server);
});

test("a close ends a call whose connection is still being opened, and at once", async () => {
  const options: { greeting?: "silence" } = {};
  const { execute, handle, server } = await opened(options);
  options.greeting = "silence";
  const run = refusalOf(execute("SELECT 1"));
  await Bun.sleep(20);
  expect(server.open()).toBe(1);
  await provider.close(handle, callContext());
  expect(await run).toEqual({ kind: "connection", message: "This connection was closed." });
  await untilClosed(server);
});

test("a call leaves nothing on the connection that waits for its close", async () => {
  const { execute, handle } = await opened(NUMBERS(1));
  const [added, removed] = [
    spyOn(AbortSignal.prototype, "addEventListener"),
    spyOn(AbortSignal.prototype, "removeEventListener"),
  ];
  try {
    await readAll(await execute("SELECT 1"));
    await provider.health(handle, callContext()).catch(() => {});
    expect(added.mock.calls.length).toBeGreaterThan(0);
    const gone = new Set(removed.mock.calls.map(([, listener]) => listener));
    expect(added.mock.calls.filter(([, listener]) => !gone.has(listener))).toEqual([]);
  } finally {
    added.mockRestore();
    removed.mockRestore();
  }
});

test("no failure holds the password, whatever repeats it", async () => {
  const { execute, handle } = await opened({ answer: () => ({ status: 1, message: `50000: no ${PASSWORD} here` }) });
  for (const work of [execute("SELECT 1"), provider.objects!.tree!(handle, { action: "containers" }, callContext())]) {
    const { message } = await refusalOf(work);
    expect(message).toStartWith("The server refused it.");
    expect(message).not.toContain(PASSWORD);
  }
});

describe.each(SERVERS)("the calls beside the editor, over what %s answered", (server) => {
  test("the tree, a source, the health and the check", async () => {
    const { handle } = await opened(
      { version: null, answer: ({ sql }) => replayed(server, sql) },
      { connection: { user: "", password: "" } },
    );
    const tree = provider.objects!.tree!;
    const containers = await tree(handle, { action: "containers" }, callContext());
    expect(containers).toMatchObject({
      containers: expect.arrayContaining([expect.objectContaining({ name: "PUBLIC", isSessionDefault: true })]),
    });
    const counted = await tree(handle, { action: "count", container: ["PUBLIC"] }, callContext());
    expect(counted).toMatchObject({ counts: { table: { count: 6 } } });
    const listed = await tree(handle, { action: "list", container: ["PUBLIC"], kind: "table" }, callContext());
    expect((listed as { objects: unknown[] }).objects).toHaveLength(6);
    const path = ["PUBLIC", "CITY"];
    const described = await tree(handle, { action: "describe", path, kind: "table" }, callContext());
    expect((described as unknown as { detail: { columns: unknown[] } }).detail.columns).toHaveLength(16);
    // What was not captured is refused by the stand-in, and only the object it belongs to is left out.
    const many = await tree(
      handle,
      { action: "describeMany", container: ["PUBLIC"], kind: "table", limit: 10 } as never,
      callContext(),
    );
    expect((many as unknown as { details: { path: string[] }[] }).details.map(({ path: [, name] }) => name)).toContain(
      "CITY",
    );
    const source = await provider.objects!.source!(handle, { path, kind: "table" }, callContext());
    expect(source.parts.map(({ id }) => id)).toEqual(["state", "structure"]);
    expect((await provider.health(handle, callContext())).description).toBe(`Apache Ignite ${server.split("-")[0]}`);
    expect(await provider.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
  });
});

test("a panel is answered, and a call whose time is over says so", async () => {
  const { handle, server } = await opened({
    version: null,
    answer: ({ sql }) => (sql.includes("SQL_QUERIES") ? "silence" : replayed("2.18.0-h2", sql)),
  });
  const panel = (request: MonitoringPanelRequest, deadlineMs = 5_000) =>
    provider.monitoring!.panel!(handle, request, callContext({ deadlineMs }));
  expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version: "2.18.0", tableCount: 9 } });
  expect(await panel({ panel: "storage" })).toMatchObject({ storage: expect.any(Array) });
  expect(await refusalOf(panel({ panel: "activeSessions", limit: 50 }, 60))).toEqual({
    kind: "timeout",
    message: "The server did not answer within the time of the call.",
  });
  await untilClosed(server);
});

test("a call that is not the editor's keeps to the time of a statement too", async () => {
  const { handle } = await opened(
    { answer: ({ sql }) => (sql.includes("SQL_QUERIES") ? "silence" : undefined) },
    { statementTimeoutMs: 60 },
  );
  const started = performance.now();
  const panel = provider.monitoring!.panel!(handle, { panel: "activeSessions", limit: 5 }, callContext());
  expect((await refusalOf(panel)).kind).toBe("timeout");
  expect(performance.now() - started).toBeLessThan(1_000);
});
/* oxlint-enable no-await-in-loop */
