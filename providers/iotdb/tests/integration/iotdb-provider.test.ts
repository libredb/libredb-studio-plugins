/** The tree model as Studio's host reaches it, over what each version answered and over a server that is told what to. */
import { describe, expect, test } from "bun:test";
import { PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { replayed, VERSIONS } from "../helpers/captures";
import { type FakeAnswer, type FakeOptions, texts } from "../helpers/fake-iotdb";
import { opened, provider, until } from "../helpers/record";
import { callContext, readAll, refusalOf } from "../helpers/served";

/* oxlint-disable no-await-in-loop -- each test asks one thing after the other. */

const NUMBERS = [{ name: "n", type: "INT32" }];
const numbers = (...parts: readonly (readonly number[])[]): FakeAnswer => ({
  columns: NUMBERS,
  parts: parts.map((part) => [part.map((each) => [each])]),
});
const positionOf = (error: unknown): unknown =>
  Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value;

describe.each(VERSIONS.tree)("over what IoTDB %s answered", (version) => {
  const answers: FakeOptions = {
    version,
    precision: version.startsWith("1.") ? null : "ms",
    answer: (sql) => replayed(version, "tree", sql),
  };

  test("a read has every type with its value", async () => {
    const { execute } = await opened(answers);
    const answer = await execute("select * from root.plant.types");
    const types = Object.fromEntries(
      answer.results[0]!.columns.map(({ name, type }) => [name.replace("root.plant.types.", ""), type]),
    );
    expect(types).toMatchObject({ Time: "TIMESTAMP", s_int32: "INT32", s_int64: "INT64", s_text: "TEXT" });
    const { rows, rowCount } = await readAll(answer);
    expect([rows.length, rowCount]).toEqual([4, 4]);
    expect(JSON.stringify(rows)).toContain('"9223372036854775807"');
  });

  test("columns of one name are told apart", async () => {
    const { execute } = await opened(answers);
    const answer = await execute("select temperature, temperature, running from root.plant.line1.pump1");
    const names = answer.results[0]!.columns.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    await readAll(answer);
  });

  test("a plan is the server's own", async () => {
    const { execute, asked } = await opened(answers, { policy: { refuseWrites: true } });
    const { rows } = await readAll(await execute("select temperature from root.plant.line1.pump1", { plan: true }));
    expect(rows.length).toBeGreaterThan(5);
    expect(asked()).toEqual(["EXPLAIN select temperature from root.plant.line1.pump1"]);
  });

  test("a text the server cannot read is told with its place", async () => {
    const { execute } = await opened(answers);
    const statement = "select temperature frm root.plant.line1.pump1";
    const thrown = await execute(statement).catch((error: unknown) => error);
    expect(positionOf(thrown)).toBe(statement.indexOf("frm") + 1);
    expect(await refusalOf(Promise.reject(thrown))).toMatchObject({ kind: "query" });
  });

  test("the tree, a source, the panels and the health", async () => {
    const { handle, tree, source, panel } = await opened(answers);
    expect(await tree({ action: "containers" })).toMatchObject({
      containers: expect.arrayContaining([expect.objectContaining({ name: "root.plant.line1" })]),
    });
    expect(await tree({ action: "count", container: ["root.plant.line1"] })).toEqual({
      counts: { device: { count: 2 } },
    });
    expect(await tree({ action: "list", container: ["root.plant.line1"], kind: "device" })).toMatchObject({
      objects: [{ name: "pump1" }, { name: "pump2" }],
    });
    const path = ["root.plant.line1", "pump1"];
    expect(await tree({ action: "describe", path, kind: "device" })).toMatchObject({
      detail: { path, columns: [{ name: "Time" }, { name: "running" }, { name: "temperature" }] },
    });
    expect((await source(path, "device")).parts.map(({ id }) => id)).toEqual(["series", "device"]);
    expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version, tableCount: 27 } });
    expect(await panel({ panel: "activeSessions", limit: 50 })).toEqual({ activeSessions: [] });
    expect(await panel({ panel: "storage" })).toHaveProperty("storage");
    expect((await provider.health(handle, callContext())).description).toStartWith(`Apache IoTDB ${version} (`);
  });
});

describe("a read", () => {
  test("of a later page runs the statement again, and leaves the server no result", async () => {
    const { execute, asked, server } = await opened({ answer: () => numbers([1, 2, 3], [4, 5]) });
    for (const [offset, expected] of [
      [0, [[1], [2]]],
      [2, [[3], [4]]],
    ] as const) {
      const answer = await execute("select n from root.x", { limit: 2, offset });
      expect(answer.pageApplied).toBe(true);
      expect((await readAll(answer)).rows).toEqual(expected as never);
    }
    expect(asked()).toEqual(["select n from root.x", "select n from root.x"]);
    await until(() => server.open() === 0);
    for (const { calls } of server.sessions.slice(1)) expect(calls.at(-1)).toBe("closeSession");
  });

  test("whole says so, and has its count", async () => {
    const { execute } = await opened({ answer: () => numbers([1], [2]) });
    const answer = await execute("select n from root.x;", { unlimited: true });
    expect(answer.pageApplied).toBe(false);
    expect(await readAll(answer)).toEqual({ rows: [[1], [2]], rowCount: 2, warnings: [] });
  });

  test("asks for its rows with the time a call has left, or the connection's own where that is less", async () => {
    const { execute, server } = await opened({ answer: () => numbers([1]) }, { statementTimeoutMs: 7_000 });
    await readAll(await execute("select 1 from root.x"));
    await readAll(await execute("select 1 from root.x", { deadlineMs: 4_000 }));
    const [first, second] = server.sessions.slice(1).map(({ times }) => times[0]!);
    expect(first).toBe(7_000);
    expect(second).toBeWithin(2_500, 3_001);
  });
});

test("a text whose comments were blanked out keeps its places", async () => {
  const { execute, asked } = await opened({
    answer: (sql) => ({ code: 700, message: `line 2:${sql.split("\n")[1]!.indexOf("frm")} mismatched input 'frm'` }),
  });
  const statement = "select a -- the 1\n, b /* 2 */ frm root.x";
  const thrown = await execute(statement).catch((error: unknown) => error);
  expect(positionOf(thrown)).toBe(statement.indexOf("frm") + 1);
  expect(asked()[0]).toHaveLength(statement.length);
  // A plan's own word in front is no part of the user's text.
  const planned = await opened({ answer: () => ({ code: 700, message: "line 1:8 mismatched input 'x'" }) });
  const plan = await planned.execute("x", { plan: true }).catch((error: unknown) => error);
  expect(positionOf(plan)).toBe(1);
});

test("a place is counted in signs of the text, from 0 in the tree model and from 1 in the table model", async () => {
  // The sign in front of it takes two places in the editor's text and one in the server's count.
  const statement = "select '\u{1d4b3}' frm";
  const signs = [...statement];
  for (const [engine, first] of [
    ["iotdb", 0],
    ["iotdbtable", 1],
  ] as const) {
    const placeOf = async (at: number): Promise<unknown> => {
      const { execute } = await opened(
        { answer: () => ({ code: 700, message: `line 1:${at + first} mismatched input` }) },
        { engine },
      );
      return positionOf(await execute(statement).catch((error: unknown) => error));
    };
    expect(await placeOf(0)).toBe(1);
    expect(await placeOf(signs.indexOf("f"))).toBe(statement.indexOf("frm") + 1);
    // The end of the text is where something was missing, and nothing lies behind it.
    expect(await placeOf(signs.length)).toBe(statement.length + 1);
    expect(await placeOf(signs.length + 1)).toBeUndefined();
  }
});

test("a write answers no rows and no count", async () => {
  const { execute } = await opened({ answer: () => "done" });
  const written = await execute("insert into root.x(time, a) values (1, 1)");
  expect(written.pageApplied).toBe(false);
  expect(await readAll(written)).toEqual({ rows: [], warnings: [] });
});

test("a write that failed in part says that a part of it may stand", async () => {
  const { execute } = await opened({ answer: () => ({ code: 507, message: "failed to insert measurements [a]" }) });
  expect((await refusalOf(execute("insert into root.x(time, a) values (1, 'x')"))).message).toEndWith(
    "Part of it may have been stored.",
  );
});

describe("a read-only connection", () => {
  test("is one by the connection's own setting and by the profile it is opened under", async () => {
    for (const policy of [{ refuseWrites: true }, { readOnly: true, sendsStatements: false }]) {
      const { execute, server } = await opened({ answer: () => "done" }, { policy });
      const sessions = server.sessions.length;
      for (const statement of [
        "delete from root.x.a",
        "select a into root.y(a) from root.x",
        "select nofunc(a) from root.x",
        "select ^",
      ]) {
        for (const plan of [undefined, true] as const) {
          const refused = await refusalOf(execute(statement, plan === true ? { plan } : {}));
          expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
        }
      }
      expect(server.sessions).toHaveLength(sessions);
    }
  });

  test("sends a function's name only to a server that has it for itself", async () => {
    for (const [version, sent] of [
      ["1.3.7", []],
      ["2.0.12", ["select corr(a, b) from root.x"]],
    ] as const) {
      const { execute, asked } = await opened(
        { version, answer: (sql) => (sql.includes("corr") ? numbers([1]) : undefined) },
        { policy: { refuseWrites: true } },
      );
      await execute("select corr(a, b) from root.x").then(readAll, () => {});
      expect(asked()).toEqual([...sent]);
    }
  });
});

test("two runs of one name are not both taken, and one without a name goes on beside them", async () => {
  const { execute, cancel, server } = await opened({
    answer: (sql) => {
      if (sql === "slow") return "running";
      return sql.startsWith("select") ? numbers([1]) : undefined;
    },
  });
  const slow = refusalOf(execute("slow", { runId: "a" }));
  await until(() => server.running.size === 1);
  expect((await refusalOf(execute("select 1 from root.x", { runId: "a" }))).message).toContain("already running");
  await readAll(await execute("select 1 from root.x"));
  expect(await cancel("b")).toEqual({ cancelled: false });
  expect(await cancel("a")).toEqual({ cancelled: true });
  expect((await slow).kind).toBe("cancelled");
});

test("a close ends what is still open", async () => {
  const { execute, handle, server } = await opened({ answer: (sql) => (sql === "slow" ? "silent" : undefined) });
  const run = refusalOf(execute("slow"));
  await until(() => server.sessions.at(-1)!.statements.length === 1 && server.sessions.length === 2);
  await provider.close(handle, callContext());
  expect(await run).toMatchObject({
    kind: "connection",
    message: expect.stringContaining("This connection was closed."),
  });
  await until(() => server.open() === 0);
});

test("a panel whose time is over says so and leaves no socket", async () => {
  const { panel, server } = await opened({ answer: (sql) => (sql === "SHOW QUERIES" ? "silent" : undefined) });
  expect(await refusalOf(panel({ panel: "activeSessions", limit: 50 }, { deadlineMs: 60 }))).toEqual({
    kind: "timeout",
    message: "The server did not answer within the time of the call.",
  });
  await until(() => server.open() === 0);
});

test("many devices are described on one session", async () => {
  const { tree } = await opened({ answer: () => texts(["Device", "IsAligned"], [["root.a.d", "true"]]) });
  expect(await tree({ action: "describeMany", container: ["root.a"], kind: "device" })).toMatchObject({
    details: [{ path: ["root.a", "d"] }],
  });
});
