/** The served record, on the answers three releases of rqlite gave to the package's own calls (captures.ts). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { jsonOf } from "../../src/answer";
import { EFFECTS, MODULES, READS } from "../../src/functions";
import { statementOf } from "../../src/texts";
import { captured, everyCall, replay, STATEMENTS, VERSIONS } from "../helpers/captured";
import { type FakeServer, LISTS_FUNCTIONS } from "../helpers/fake-server";
import {
  callContext,
  type Handle,
  type Loose,
  openContext,
  panelOf,
  refusalOf,
  run,
  served,
  treeOf,
} from "../helpers/served";

const provider = served();
const ctx = () => callContext();

/** The names a release lists of its functions and modules. */
function namesOf(version: string): readonly string[] {
  const { body } = captured(version).answers[`/db/query ${JSON.stringify([LISTS_FUNCTIONS])}`] as { body: string };
  const { results } = jsonOf(body) as { results: readonly [{ values: readonly (readonly [string])[] }] };
  return results[0].values.map(([name]) => name.toLowerCase());
}

describe.each(VERSIONS)("rqlite %s", (version) => {
  let server: FakeServer;
  let handle: Handle;
  beforeAll(async () => {
    server = await replay(version);
    ({ handle } = await provider.open(openContext(server.port)));
  });
  afterAll(async () => {
    await provider.close(handle, ctx());
    await server.close();
  });
  const execute = (statement: string) => run(provider, handle, statement);
  const tree = (request: object) => treeOf(provider, handle, request);

  test("shows each value as the server sent it, every digit kept", async () => {
    const { columns, rows, warnings } = await execute(STATEMENTS.city);
    expect(columns?.map(({ name, type }) => `${name}: ${type}`)).toEqual([
      ...["id: integer", "country: text", "name: text", "founded on: date", "changed: datetime", "capital: boolean"],
      ...["area: real", "flag: blob", "label: text"],
    ]);
    expect(rows[0]).toEqual([
      ...[1, "NL", "Amsterdam", "1275-10-27T00:00:00Z", "2026-12-29T10:11:12Z", true, 219.32],
      ...[Uint8Array.of(0, 255, 16), "AMSTERDAM"],
    ]);
    expect(rows.slice(1).map(([id]) => id)).toEqual(
      expect.arrayContaining([BigInt("9007199254740993"), BigInt("-9223372036854775808")]),
    );
    expect(rows.slice(1).map((row) => row[3])).toEqual(["0001-01-01T00:00:00Z", "0001-01-01T00:00:00Z"]);
    expect(warnings).toEqual([
      "rqlite sends the dates of founded on, changed in a form of its own. CAST(column AS TEXT) shows what is stored. 0001-01-01T00:00:00Z may stand for a text that is no date.",
    ]);
    const [undeclared] = (await execute(STATEMENTS.undeclared)).rows;
    expect(undeclared?.slice(0, 4)).toEqual([BigInt("9007199254740993"), 9_007_199_254_740_992, 1e20, 0.1 + 0.2]);
    expect(undeclared?.slice(5)).toEqual([null, 1]);
  });

  test("keeps the columns of a read without rows, and gives each a name of its own", async () => {
    expect(await execute(STATEMENTS.empty)).toMatchObject({ rows: [], warnings: [], changed: undefined });
    expect((await execute(STATEMENTS.empty)).columns).toHaveLength(9);
    const names = (await execute(STATEMENTS.sameNames)).columns?.map(({ name }) => name) ?? [];
    expect(new Set(names).size).toBe(3);
  });

  test("tells the changed rows of a change alone", async () => {
    expect(await execute(STATEMENTS.insert)).toMatchObject({ rows: [], changed: 2 });
    expect(await execute(STATEMENTS.none)).toMatchObject({ rows: [], changed: 0 });
    expect(await execute(STATEMENTS.create)).toMatchObject({ rows: [], changed: undefined });
    expect(await execute(STATEMENTS.returning)).toMatchObject({ rows: [["FR", "FRANCE"]] });
  });

  test("tells SQLite's own refusal of a statement", async () => {
    const said = async (statement: string) => (await refusalOf(execute(statement))).message;
    expect(await refusalOf(execute(STATEMENTS.gone))).toEqual({ kind: "query", message: "no such table: gone." });
    expect(await said(STATEMENTS.syntax)).toBe('near "SELCT": syntax error.');
    expect(await said(STATEMENTS.constraint)).toBe("UNIQUE constraint failed: country.code.");
    expect(await said(STATEMENTS.parameter)).toEndWith(
      "This package sends no parameters: write the value in the statement.",
    );
    if (version.startsWith("10.")) expect((await execute(STATEMENTS.infinite)).rows).toEqual([["Infinity"]]);
    else expect(await said(STATEMENTS.infinite)).toContain("unsupported value: +Inf");
  });

  test("lists and counts what the database holds, without what SQLite made for itself", async () => {
    const names = async (kind: string) =>
      (await tree({ action: "list", container: [], kind })).objects.map(({ path }: { path: string[] }) =>
        path.join(" / "),
      );
    expect(await names("table")).toEqual(["city", "country", "made", "notes", "od'd [t]able"]);
    expect(await names("view")).toEqual(["broken", "capitals"]);
    expect(await names("index")).toEqual(["by name"]);
    expect(await names("trigger")).toEqual(["capitals / through", "city / touched"]);
    expect((await tree({ action: "count", container: [] })).counts).toEqual({
      table: { count: 5 },
      view: { count: 2 },
      index: { count: 1 },
      trigger: { count: 2 },
    });
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
  });

  test("describes a table: its columns, keys and indexes", async () => {
    const { detail } = await tree({ action: "describe", path: ["city"], kind: "table" });
    expect(detail.columns.slice(0, 3)).toEqual([
      { name: "id", type: "INTEGER", nullable: true, isPrimary: true },
      { name: "country", type: "TEXT", nullable: false, isPrimary: false },
      {
        ...{ name: "name", type: "TEXT", nullable: true, isPrimary: false },
        ...{ defaultValue: "it's new", defaultExpression: "'it''s new'" },
      },
    ]);
    expect(detail.columns.map(({ name }: { name: string }) => name)).toContain("label");
    expect(detail.indexes).toEqual([
      { name: "by name", columns: ["area"], unique: false },
      { name: "sqlite_autoindex_city_1", columns: ["country", "name"], unique: true, constraint: "unique" },
    ]);
    expect(detail.foreignKeys).toEqual([
      { columnName: "country", referencedTable: "country", referencedColumn: "code" },
    ]);
    const { detail: quoted } = await tree({ action: "describe", path: ["od'd [t]able"], kind: "table" });
    expect(quoted.columns.map(({ name }: { name: string }) => name)).toEqual(['a "b', "parent"]);
    expect(quoted.foreignKeys).toEqual(
      expect.arrayContaining([
        { columnName: "parent", referencedTable: "missing", referencedColumn: "" },
        { columnName: "parent", referencedTable: "city", referencedColumn: "id" },
      ]),
    );
  });

  test("describes a virtual table without its own hidden columns, and a view", async () => {
    const columnsOf = async (path: string, kind: string) =>
      (await tree({ action: "describe", path: [path], kind })).detail.columns.map(({ name }: { name: string }) => name);
    expect(await columnsOf("notes", "table")).toEqual(["body"]);
    expect(await columnsOf("capitals", "view")).toEqual(["id", "name"]);
    expect((await refusalOf(tree({ action: "describe", path: ["broken"], kind: "view" }))).message).toBe(
      "no such table: main.gone.",
    );
    const of = { path: ["by name"], columns: [], indexes: [], foreignKeys: [] };
    expect((await tree({ action: "describe", path: ["by name"], kind: "index" })).detail).toEqual(of);
  });

  test("describes all of a kind, and leaves out only the view whose table is gone", async () => {
    const paths = async (kind: string) =>
      (await tree({ action: "describeMany", container: [], kind })).details.map(
        ({ path }: { path: string[] }) => path[0],
      );
    expect(await paths("view")).toEqual(["capitals"]);
    expect(await paths("table")).toHaveLength(5);
  });

  test("shows the statement that made an object, or says that there is none", async () => {
    const source = async (path: string[], kind: string) =>
      (await provider.objects?.source?.(handle, { path, kind }, ctx()))?.parts[0] as Record<string, unknown>;
    expect(await source(["city"], "table")).toMatchObject({ language: "sql", form: "complete", origin: "stored" });
    expect((await source(["capitals", "through"], "trigger")).text).toStartWith("CREATE TRIGGER through INSTEAD OF");
    expect((await source(["sqlite_autoindex_city_1"], "index")).unavailable).toStartWith("SQLite made this index");
  });

  test("answers its panels, its health and what its test tells", async () => {
    expect((await provider.health(handle, ctx())).description).toBe(`rqlite ${version}`);
    const overview = await panelOf(provider, handle, "overview");
    expect(overview).toMatchObject({ version, tableCount: 5, indexCount: 1, maxConnections: 0 });
    expect(overview.databaseSizeBytes).toBeGreaterThan(4_096);
    expect(overview.startTime).toBeInstanceOf(Date);
    const metrics = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
    expect(metrics).toMatchObject({ role: "Leader", leader: "open", nodes: "1 of 1", "foreign-keys": "checked" });
    expect(metrics["applied-index"]).toBeGreaterThan(1);
    expect(metrics.files).toBeGreaterThan(1);
    const tables = await panelOf(provider, handle, "tables");
    // The virtual table `notes` has no pages of its own, and those of its tables are not shown.
    expect(tables.map(({ tableName }: Loose) => tableName).toSorted()).toEqual([
      "city",
      "country",
      "made",
      "od'd [t]able",
    ]);
    const [city] = tables.filter(({ tableName }: Loose) => tableName === "city");
    expect(city).toMatchObject({
      schemaName: "",
      tableSizeBytes: 4_096,
      indexSizeBytes: 8_192,
      totalSizeBytes: 12_288,
    });
    expect(city.rowCount).toBeUndefined();
  });

  test("runs its maintenance", async () => {
    const maintain = (request: object) => provider.maintenance?.run?.(handle, request as never, ctx());
    expect(await maintain({ operation: "check" })).toMatchObject({ success: true, message: "ok" });
    for (const request of [{ operation: "reindex", target: "city" }, { operation: "reindex" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await maintain(request)).toMatchObject({ success: true, message: "The indexes were built again." });
    }
  });

  test("answers the plan of a statement in the form its reader reads", async () => {
    const { columns, rows } = await execute(STATEMENTS.plan);
    expect(columns?.map(({ name }) => name)).toEqual(["id", "parent", "notused", "detail"]);
    expect(rows[0]?.[3]).toStartWith("SEARCH city USING INDEX");
  });

  test("sends each statement alone, and every one is one that this package forms", async () => {
    server.requests.length = 0;
    await everyCall(provider, handle);
    expect(server.requests.length).toBeGreaterThan(40);
    for (const { path, method, text, statements } of server.requests) {
      expect(`${method} ${path}`).toMatch(/^(?:POST \/db\/(?:query|execute)|GET \/(?:status|nodes))$/);
      if (method === "GET") expect(text).toBe("");
      // What is sent is the statement itself: no text before it, none behind it, and no second one.
      for (const statement of statements) expect(statementOf(statement)).toBe(statement as never);
    }
  });

  test("knows each function and module it lists, and each by one effect", () => {
    const names = namesOf(version).filter((name) => !name.startsWith("pragma_"));
    expect(names.length).toBeGreaterThan(150);
    expect(names.filter((name) => !READS.has(name) && !EFFECTS.has(name) && !MODULES.has(name))).toEqual([]);
    expect([...EFFECTS].filter((name) => READS.has(name) || MODULES.has(name))).toEqual([]);
  });
});

test("each name this package knows is one a release lists", () => {
  const listed = new Set(VERSIONS.flatMap(namesOf));
  expect([...READS, ...EFFECTS].filter((name) => !listed.has(name))).toEqual([]);
});
