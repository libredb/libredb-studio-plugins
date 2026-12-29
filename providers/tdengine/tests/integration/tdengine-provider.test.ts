/** The record as Studio's host reaches it, over a server in taosAdapter's place. */
import { afterEach, describe, expect, test } from "bun:test";
import type { MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { replayed, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import { type FakeOptions, type FakeTdengine, fakeTdengine, oneText } from "../helpers/fake-tdengine";
import { callContext, type Opening, openContext, readAll, refusalOf, served } from "../helpers/served";

const provider = served();
const servers: FakeTdengine[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(options: FakeOptions = {}): Promise<FakeTdengine> {
  const server = await fakeTdengine(options);
  servers.push(server);
  return server;
}

/* oxlint-disable no-await-in-loop -- each test asks one thing after the other. */
async function opened(options: FakeOptions = {}, opening: Opening = {}) {
  const server = await start(options);
  const { handle } = await provider.open(openContext(server.port, opening));
  const execute = (statement: string, more: { limit?: number; offset?: number; plan?: true; runId?: string } = {}) => {
    const { limit = 501, offset = 0, ...rest } = more;
    return provider.console!.execute(handle, { statement, page: { limit, offset }, ...rest }, callContext());
  };
  return { server, handle, execute };
}

const NUMBERS = [{ name: "n", type: 4 }];

describe("an open", () => {
  test("signs in once, names what it asks for and holds no socket", async () => {
    const { server } = await opened({}, { connection: { database: "power" } });
    expect(server.sessions.map(({ signIn }) => signIn)).toEqual([
      { req_id: 1, user: USER, password: PASSWORD, db: "power", tz: "UTC", app: "LibreDB-Studio" },
    ]);
    for (let waited = 0; server.open() > 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
    expect(server.open()).toBe(0);
  });

  test("is refused with the words of the sign-in, and never tried twice", async () => {
    const server = await start();
    const opening = openContext(server.port, { connection: { password: "another" } });
    expect(await refusalOf(provider.open(opening))).toEqual({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    expect(server.sessions).toHaveLength(1);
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

describe("the zone a time is read in", () => {
  const zone = (text: string): FakeOptions => ({
    answer: (sql) => (sql === "SELECT timezone()" ? oneText("timezone()", text) : undefined),
  });

  test("is told at the sign-in, and is the one the server then says, whatever its rules for the zone are", async () => {
    for (const offset of ["+0530", "+0600"]) {
      const { server } = await opened(zone(`Asia/Kolkata (IST, ${offset})`), { timezone: "Asia/Kolkata" });
      expect(server.sessions[0]!.signIn?.tz).toBe("Asia/Kolkata");
    }
  });

  test("is refused where the server reads in UTC instead", async () => {
    const server = await start(zone("Asia/Kolkata (UTC, +0000)"));
    expect(await refusalOf(provider.open(openContext(server.port, { timezone: "Asia/Kolkata" })))).toEqual({
      kind: "config",
      message:
        "The server does not know the time zone Asia/Kolkata. Take its full name in the tz database, such as Europe/Rome.",
    });
  });
});

describe("a read", () => {
  test("answers its columns, its rows and their count", async () => {
    const { execute } = await opened({ answer: () => ({ columns: NUMBERS, blocks: [[[1], [null]], [], [[3]]] }) });
    const answer = await execute("select n from t");
    expect(answer).toMatchObject({ pageApplied: true, warnings: [] });
    expect(answer.results[0]!.columns).toEqual([{ name: "n", type: "INT" }]);
    expect(await readAll(answer)).toEqual({ rows: [[1], [null], [3]], rowCount: 3, warnings: [] });
  });

  test("of a later page runs the statement again, as it was typed", async () => {
    const { execute, server } = await opened({
      answer: () => ({
        columns: NUMBERS,
        blocks: [
          [[1], [2], [3]],
          [[4], [5]],
        ],
      }),
    });
    expect((await readAll(await execute("select n from t -- all", { limit: 2 }))).rows).toEqual([[1], [2]]);
    expect((await readAll(await execute("select n from t -- all", { limit: 2, offset: 2 }))).rows).toEqual([[3], [4]]);
    expect(server.statements()).toEqual(["select n from t -- all", "select n from t -- all"]);
  });

  test("as a plan has EXPLAIN in front", async () => {
    const { execute, server } = await opened(
      { answer: () => oneText("QUERY_PLAN", "-> Table Scan") },
      { policy: { refuseWrites: true } },
    );
    expect((await readAll(await execute("select 1", { plan: true }))).rows).toEqual([["-> Table Scan"]]);
    expect(server.statements()).toEqual(["EXPLAIN select 1"]);
  });

  test("that breaks off behind its first rows is told as a part, with the server's code", async () => {
    const failure = { code: 1_312, message: "Out of memory" };
    const { execute } = await opened({ answer: () => ({ columns: NUMBERS, blocks: [[[1]], failure] }) });
    expect(await refusalOf(execute("select n from t").then(readAll))).toEqual({
      kind: "connection",
      message:
        "The server could not read the result to its end, so the rows shown are not all: Out of memory (code 1312)",
    });
    const broken = await opened({ answer: () => ({ columns: NUMBERS, blocks: [[[1]], "broken"] }) });
    expect((await refusalOf(broken.execute("select n from t").then(readAll))).message).toStartWith(
      "The connection broke off before the result's end",
    );
  });
});

test("a write answers the rows it changed, and one that counts none answers no number", async () => {
  const { execute } = await opened({ answer: (sql) => ({ affected: sql.startsWith("insert") ? 3 : 0 }) });
  const written = await execute("insert into t values (now, 1)");
  expect(written.pageApplied).toBe(false);
  expect(await readAll(written)).toEqual({ rows: [], rowCount: 3, warnings: [] });
  expect(await readAll(await execute("create table t (ts timestamp, v int)"))).toEqual({ rows: [], warnings: [] });
});

describe("a read-only connection", () => {
  test("is one by the connection's own setting and by the profile it is opened under", async () => {
    for (const policy of [{ refuseWrites: true }, { readOnly: true, sendsStatements: false }]) {
      const { execute } = await opened({ answer: () => ({ affected: 1 }) }, { policy });
      expect((await refusalOf(execute("insert into t values (now, 1)"))).kind).toBe("refused-before-send");
    }
  });

  test("sends a function's name only to a server that has it for itself", async () => {
    for (const [version, sent] of [
      ["3.3.8.8.community", []],
      ["3.4.4.2.community", ["select rank(v) from t"]],
    ] as const) {
      const { execute, server } = await opened(
        { version, answer: (sql) => (sql.includes("rank") ? { columns: NUMBERS, blocks: [] } : undefined) },
        { policy: { refuseWrites: true } },
      );
      await execute("select rank(v) from t").then(readAll, () => {});
      expect(server.statements()).toEqual([...sent]);
    }
  });

  test("opens no socket for what is no read", async () => {
    const { execute, server } = await opened(
      { answer: () => ({ columns: NUMBERS, blocks: [] }) },
      { policy: { refuseWrites: true } },
    );
    const sessions = server.sessions.length;
    for (const statement of [
      "insert into t values (now, 1)",
      "select nofunc(1)",
      "select 1 $$",
      "explain analyze insert into t select * from s",
      "select 1; select 2",
      "",
    ]) {
      const refused = await refusalOf(execute(statement));
      expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      expect((await refusalOf(execute(statement, { plan: true }))).kind).toBe("refused-before-send");
    }
    expect([server.sessions.length, server.statements()]).toEqual([sessions, []]);
    await readAll(await execute("select 1"));
    expect(server.statements()).toEqual(["select 1"]);
  });
});

test("two runs of one name are not both taken, and one without a name goes on beside them", async () => {
  const { execute, handle } = await opened({
    answer: (sql) => (sql === "slow" ? "running" : sql === "select 1" ? { columns: NUMBERS, blocks: [] } : undefined),
  });
  const slow = refusalOf(execute("slow", { runId: "a" }));
  await Bun.sleep(30);
  expect((await refusalOf(execute("select 1", { runId: "a" }))).message).toContain("already running");
  await readAll(await execute("select 1"));
  await provider.console!.cancel!(handle, { runId: "a" }, callContext());
  expect((await slow).kind).toBe("cancelled");
});

test("a close ends what is still open", async () => {
  const { execute, handle, server } = await opened({ answer: () => "silent" }, { policy: { refuseWrites: true } });
  const run = refusalOf(execute("select 1"));
  await Bun.sleep(30);
  await provider.close(handle, callContext());
  expect(await run).toEqual({ kind: "connection", message: "This connection was closed." });
  for (let waited = 0; server.open() > 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
  expect(server.open()).toBe(0);
});

describe.each(VERSIONS)("the calls beside the editor, over what TDengine %s answered", (version) => {
  const answers: FakeOptions = { version, answer: (sql) => replayed(version, sql) };

  test("the tree, a source and the health", async () => {
    const { handle } = await opened(answers, { connection: { database: "power" } });
    const tree = provider.objects!.tree!;
    const containers = await tree(handle, { action: "containers" }, callContext());
    expect(containers).toMatchObject({
      containers: expect.arrayContaining([expect.objectContaining({ name: "power" })]),
    });
    const { counts } = (await tree(handle, { action: "count", container: ["power"] }, callContext())) as {
      counts: Record<string, { count?: number; unavailable?: string }>;
    };
    expect(counts.subtable!.count).toBeGreaterThanOrEqual(4);
    expect(counts.topic).toEqual({ count: 1 });
    // What was not captured is refused by the server's stand-in, and only its own count says so.
    expect(counts.stream!.unavailable).toBeString();
    const path = ["power", "meters"];
    const { detail } = (await tree(
      handle,
      { action: "describe", path, kind: "supertable" },
      callContext(),
    )) as unknown as {
      detail: { columns: unknown[] };
    };
    expect(detail.columns).toHaveLength(6);
    const source = await provider.objects!.source!(handle, { path, kind: "supertable" }, callContext());
    expect(source.parts.map(({ id }) => id)).toEqual(["definition", "state", "subtables"]);
    expect((await provider.health(handle, callContext())).description).toBe(`TDengine ${version}`);
    const check = await provider.testConnection!.check!(handle, callContext());
    expect(check).toEqual({ cautions: [] });
  });
});

test("a panel is answered, and a call whose time is over says so", async () => {
  const { handle, server } = await opened({ answer: (sql) => (sql.includes("perf_queries") ? "silent" : undefined) });
  const panel = (request: MonitoringPanelRequest, deadlineMs = 5_000) =>
    provider.monitoring!.panel!(handle, request, callContext({ deadlineMs }));
  expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version: "3.4.4.2", uptime: "N/A" } });
  expect((await refusalOf(panel({ panel: "storage" }))).kind).toBe("query");
  expect(await refusalOf(panel({ panel: "activeSessions", limit: 50 }, 60))).toEqual({
    kind: "timeout",
    message: "The server did not answer within the time of the call.",
  });
  for (let waited = 0; server.open() > 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
  expect(server.open()).toBe(0);
});
