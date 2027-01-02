/** What each version was captured to answer, read through the whole package: every type of a cell, the tree and the panels. */
import { afterEach, describe, expect, test } from "bun:test";
import { EDITOR, SHOWN } from "../live/captures";
import { replay, VERSIONS } from "../helpers/captures";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { callContext, openContext, readAll, refusalOf, served } from "../helpers/served";

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe.each(VERSIONS)("CrateDB %s", (version) => {
  /** What a call answered, as the one of its forms the test asked for. */
  const as = async <T>(answer: Promise<unknown>): Promise<T> => (await answer) as T;

  async function opened(user: string) {
    const server = await fakeServer(replay(version, user));
    servers.push(server);
    const record = served();
    const { handle } = await record.open(openContext(server.port));
    const ctx = () => callContext();
    return {
      tree: (request: Parameters<NonNullable<NonNullable<typeof record.objects>["tree"]>>[1]) =>
        record.objects!.tree!(handle, request, ctx()),
      source: (path: readonly string[], kind: string) => record.objects!.source!(handle, { path, kind }, ctx()),
      panel: (panel: "overview" | "tables") => record.monitoring!.panel!(handle, { panel }, ctx()),
      sessions: () => record.monitoring!.panel!(handle, { panel: "activeSessions", limit: 50 }, ctx()),
      check: () => record.testConnection!.check!(handle, ctx()),
      run: (statement: string) => record.console!.execute(handle, { statement, page: { limit: 51, offset: 0 } }, ctx()),
    };
  }

  test("every type of a column has its name, and a value of it is written out", async () => {
    const { run } = await opened("owner");
    const answer = await run(EDITOR[0] ?? "");
    const columns = answer.results[0]?.columns ?? [];
    const { rows } = await readAll(answer);
    const [empty = [], full = []] = rows;
    const cells = Object.fromEntries(columns.map(({ name, type }, at) => [name, [type, full[at]]]));
    expect(cells).toMatchObject({
      id: ["bigint", "9007199254740993"],
      d: ["object", { a: 1, n: { x: "y" }, email: "ann@example.test", big: "9007199254740993" }],
      ig: ["object", { zz: "free" }],
      arr: ["object_array", [{ q: 1 }, { q: 2 }]],
      gp: ["geo_point", [1.5, 2.5]],
      fv: ["float_vector", [1, 2, 3]],
      b: ["bit", "B'1010'"],
      c: ["character", "ab "],
      ts: ["timestamp with time zone", "2024-02-29T12:34:56.789Z"],
      gen: ["timestamp with time zone", "2024-02-29T00:00:00.000Z"],
      num: ["numeric", "12345.67890"],
      ip: ["ip", "10.0.0.1"],
      tz: ["timestamp without time zone", "2024-02-29T12:34:56.000"],
      nn: ["text", `it's "x"`],
      r: ["real", 1.1],
      dp: ["double precision", 0.1],
      sm: ["smallint", 3],
      bo: ["boolean", true],
      li: ["bigint_array", [1, "9007199254740993"]],
      tl: ["timestamp with time zone_array", ["2024-02-29T00:00:00.000Z"]],
    });
    const nulls = Object.fromEntries(columns.map(({ name }, at) => [name, empty[at]]));
    expect(nulls).toMatchObject({ id: 2, d: null, nn: "", ts: "0001-01-01T00:00:00.000Z", r: "NaN", dp: "Infinity" });
  });

  test("what a statement writes out of its own is told apart", async () => {
    const { run } = await opened("owner");
    const answer = await run(EDITOR[2] ?? "");
    const names = answer.results[0]?.columns.map(({ name, type }) => `${name}: ${type}`);
    expect(names).toEqual([
      ...["big: bigint", "num: numeric", "day: date", "clock: time with time zone", "span: interval"],
      ...["list: text_array", "a: integer", "a (2): integer", "__proto__: integer"],
    ]);
    expect((await readAll(answer)).rows).toEqual([
      ["9007199254740993", "1.10", "2024-02-29", "12:34:56.789+02:00", "1 year 2 days 00:00:00", ["a", null], 1, 2, 3],
    ]);
    expect((await readAll(await run(EDITOR[3] ?? ""))).rows).toEqual([
      ["1969-12-31T23:59:59.999Z", "9999-12-31T00:00:00.000", null, "NaN"],
    ]);
  });

  test("each statement of the editor answers or is refused with words of its own", async () => {
    const { run } = await opened("owner");
    for (const statement of EDITOR) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      const message = await run(statement)
        .then(readAll)
        .then(
          () => "",
          ({ message: words }: Error) => words,
        );
      expect(message).not.toMatch(/Exception|null|undefined/);
    }
  });

  test("the tree has the schemas, the kinds and what each object is", async () => {
    const { tree, source } = await opened("owner");
    const { containers } = await as<{ containers: { name: string }[] }>(tree({ action: "containers" }));
    expect(containers.map(({ name }) => name)).toEqual([
      ...["MySchema", "blob", "doc", "information_schema", "odd", "pg_catalog", "sys"],
    ]);
    expect(await tree({ action: "count", container: ["doc"] })).toEqual({
      counts: { table: { count: 5 }, view: { count: 2 }, foreign_table: { count: 1 } },
    });
    const listed = async (container: string, kind: string): Promise<unknown> => {
      const { objects } = await as<{
        objects: { name: string; status?: string }[];
      }>(tree({ action: "list", container: [container], kind }));
      return objects.map(({ name, status }) => (status === undefined ? name : `${name} (${status})`));
    };
    expect(await listed("doc", "table")).toEqual(["edits", "pair", "parted", "shut (closed)", "ty"]);
    expect(await listed("doc", "view")).toEqual(["orphan", "vw"]);
    expect(await listed("doc", "foreign_table")).toEqual(["ft"]);
    expect(await listed("odd", "table")).toEqual(["-dash", "a%b", "q'uote", "select", "漢字"]);
    const described = await as<{
      detail: { columns: { name: string; isPrimary: boolean; nullable: boolean }[]; indexes: { columns: string[] }[] };
    }>(tree({ action: "describe", path: ["doc", "pair"], kind: "table" }));
    expect(described.detail.columns.map(({ name, isPrimary, nullable }) => [name, isPrimary, nullable])).toEqual([
      ["a", true, false],
      ["b", true, false],
      ["v", false, true],
    ]);
    expect(described.detail.indexes[0]?.columns).toEqual(["a", "b"]);
    for (const [path, kind] of SHOWN.slice(0, -1)) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { parts } = await source(path, kind);
      const [first] = parts;
      expect([path, first !== undefined && "unavailable" in first]).toEqual([path, /shut|cluster/.test(path[1] ?? "")]);
    }
    expect((await refusalOf(tree({ action: "describe", path: ["doc", "nothere"], kind: "table" }))).message).toBe(
      "The server has no table of this name, or this user has no right to it.",
    );
  });

  test("the panels have what the server states", async () => {
    const { panel, sessions, check } = await opened("owner");
    const { overview } = await as<{ overview: { metrics: { id: string; value: number }[] } }>(panel("overview"));
    const figures = Object.fromEntries(overview.metrics.map(({ id, value }) => [id, value]));
    expect(figures).toMatchObject({ views: 2, nodes: 1, "missing-shards": 0, "under-replicated-shards": 0 });
    for (const id of ["heap", "disk"]) expect(figures[id]).toBeWithin(0, 101);
    const { tables } = await as<{ tables: { schemaName: string; tableName: string }[] }>(panel("tables"));
    expect(tables.map(({ tableName }) => tableName)).toContain("ty");
    // The one that asks is not listed.
    expect(await sessions()).toEqual({ activeSessions: [] });
    expect(await check()).toEqual({ cautions: [] });
  });

  test("a user with one table sees that one, and is told what is not there", async () => {
    const { tree, source, check, panel } = await opened("single");
    expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "doc" }] });
    expect(await tree({ action: "count", container: ["doc"] })).toMatchObject({ counts: { table: { count: 1 } } });
    expect((await source(["doc", "parted"], "table")).parts.map(({ id }) => id)).toEqual(["definition", "partitions"]);
    expect(await source(["doc", "ty"], "table")).toMatchObject({
      parts: [{ id: "definition", unavailable: expect.stringContaining("A name this user has no right to") }],
    });
    expect((await check()).cautions?.map(({ id }) => id)).toEqual(["state-not-readable"]);
    expect(await panel("overview")).toMatchObject({ overview: { databaseSize: "N/A" } });
  });
});
