/** The table model as Studio's host reaches it, over what the server answered. */
import { describe, expect, test } from "bun:test";
import { PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { replayed, VERSIONS } from "../helpers/captures";
import { type FakeOptions, texts } from "../helpers/fake-iotdb";
import { databaseOf, opened, provider } from "../helpers/record";
import { callContext, type Opening, readAll, refusalOf } from "../helpers/served";

const TABLE = { engine: "iotdbtable" } as const satisfies Opening;

describe.each(VERSIONS.table)("over what IoTDB %s answered", (version) => {
  const answers: FakeOptions = { version, answer: (sql) => replayed(version, "table", sql) };
  const open = (opening: Opening = {}) => opened(answers, { ...TABLE, ...opening });

  test("a read has every type with its value", async () => {
    const { execute } = await open();
    const answer = await execute("select * from plant.types order by time");
    const types = Object.fromEntries(answer.results[0]!.columns.map(({ name, type }) => [name, type]));
    expect(types).toMatchObject({ time: "TIMESTAMP", s_int64: "INT64", s_double: "DOUBLE" });
    const { rows } = await readAll(answer);
    expect(rows[0]![0]).toBe("1970-01-01T00:00:00.001Z");
  });

  test("two columns of one name are told apart, and a float that is no number is null and told", async () => {
    const { execute } = await open();
    const answer = await execute(
      "select time, s_int64 as a, s_double as a, cast('NaN' as double) as n from plant.types order by time",
    );
    expect(answer.results[0]!.columns.map(({ name }) => name)).toEqual(["time", "a", "a (2)", "n"]);
    const { rows, warnings } = await readAll(answer);
    expect(rows.map((row) => row[3])).toEqual(rows.map(() => null));
    expect(warnings).toEqual(["n holds NaN or an infinity, shown as null."]);
  });

  test("a text the server cannot read is told with its place, a refused one with its code", async () => {
    const { execute } = await open();
    const statement = "select temperature frm plant.pumps";
    const thrown = await execute(statement).catch((error: unknown) => error);
    expect(Object.getOwnPropertyDescriptor(thrown, PROVIDER_ERROR_POSITION_KEY)?.value).toBeWithin(20, 35);
    expect((await refusalOf(execute("create database plant"))).message).toContain("(code 501)");
  });

  test("the tree, a source, the panels and the health", async () => {
    const { handle, tree, source, panel } = await open({ connection: { database: "PLANT" } });
    expect(await tree({ action: "containers" })).toMatchObject({
      containers: [{ name: "information_schema" }, { name: "odd" }, { name: "plant", isSessionDefault: true }],
    });
    expect(await tree({ action: "count", container: ["plant"] })).toEqual({
      counts: { table: { count: 2 }, view: { count: 1 } },
    });
    const path = ["plant", "pumps"];
    expect(await tree({ action: "describe", path, kind: "table" })).toMatchObject({
      detail: { path, columns: [{ name: "time" }, { name: "line" }, { name: "pump" }, {}, { name: "temperature" }] },
    });
    expect((await source(path, "table")).parts.map(({ id }) => id)).toEqual(["definition", "devices"]);
    expect(await panel({ panel: "overview" })).toMatchObject({
      overview: { version, tableCount: 18, activeConnections: 1 },
    });
    expect(await panel({ panel: "storage" })).toHaveProperty("storage");
    expect((await provider.health(handle, callContext())).description).toStartWith(`Apache IoTDB ${version} (`);
    expect(await provider.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
  });
});

const DATABASES = (sql: string) => (sql === "SHOW DATABASES" ? texts(["Database"], [["plant"]]) : undefined);

test("each session of a run is in the connection's database, and the text is sent as it was typed", async () => {
  const { execute, server, asked } = await opened(
    { answer: (sql) => DATABASES(sql) ?? texts(["a"], [["x"]]) },
    { ...TABLE, connection: { database: "plant" } },
  );
  await readAll(await execute("select a from pumps -- all;"));
  expect(asked()).toEqual(["select a from pumps -- all;"]);
  expect(databaseOf(server.sessions.at(-1)!)).toBe("plant");
});

test("a read-only connection opens no socket for what is no read", async () => {
  const { execute, server } = await opened({}, { ...TABLE, policy: { refuseWrites: true } });
  const sessions = server.sessions.length;
  for (const statement of [
    "delete from plant.pumps",
    "execute immediate 'drop table plant.pumps'",
    "explain analyze insert into a select * from b",
    "select * from read_tsfile(paths => '/data/x')",
    "select * from forecast(model_id => 'x')",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
    const refused = await refusalOf(execute(statement));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  expect(server.sessions).toHaveLength(sessions);
});
