/** The tree of both dialects over the answers the emulator gave, and its bounds. */
import { afterEach, describe, expect, test } from "bun:test";
import type { TreeRequest } from "@libredb/provider-sdk/calls";
import { OBJECT_SENTENCES as S } from "../../src/objects";
import { catalogOf } from "../helpers/catalog";
import { type Answer, type Script, stopServers, table } from "../helpers/fake-spanner";
import { callContext, type Engine, type Opened, opened, refusalOf } from "../helpers/served";

afterEach(stopServers);

// oxlint-disable-next-line typescript/no-explicit-any -- a test reads the answer of its own request.
const treeOf = ({ impl, session }: Opened, request: object): Promise<any> =>
  Promise.resolve(impl.objects?.tree?.(session, request as TreeRequest, callContext()));
const on = (engine: Engine, script: Script = catalogOf(engine)) => opened(script, { engine });
const sourceOf = async ({ impl, session }: Opened, path: readonly string[], kind: string) =>
  (await impl.objects?.source?.(session, { path, kind }, callContext()))?.parts[0] as Record<string, unknown>;

describe("GoogleSQL's tree", () => {
  test("has no schemas, and counts each kind; a kind the catalog does not have says so", async () => {
    const it = await on("spanner");
    expect(await treeOf(it, { action: "containers" })).toEqual({ containers: [] });
    expect((await treeOf(it, { action: "count", container: [] })).counts).toEqual({
      table: { count: 5 },
      view: { count: 1 },
      "property-graph": { count: 1 },
      "change-stream": { count: 1 },
      sequence: { count: 1 },
      model: { count: 1 },
      function: { unavailable: S.noCatalog("ROUTINES") },
    });
  });

  test("names an object of a named schema with it", async () => {
    const it = await on("spanner");
    const { objects } = await treeOf(it, { action: "list", container: [], kind: "table" });
    expect(objects.map(({ path }: { path: string[] }) => path)).toEqual([
      ["Albums"],
      ["Pairs"],
      ["Refs"],
      ["Singers"],
      ["sales.Orders"],
    ]);
    expect(objects[4]).toEqual({ path: ["sales.Orders"], name: "sales.Orders", kind: "table" });
  });

  test("describes a table with its key, its indexes and what makes a column", async () => {
    const it = await on("spanner");
    const { detail } = await treeOf(it, { action: "describe", path: ["Singers"], kind: "table" });
    expect(detail.columns[0]).toEqual({ name: "SingerId", type: "INT64", nullable: false, isPrimary: true });
    expect(detail.columns.find(({ name }: { name: string }) => name === "Upper").defaultExpression).toBe("UPPER(Name)");
    expect(detail.columns.find(({ name }: { name: string }) => name === "Qty").defaultExpression).toBe("1");
    expect(detail.indexes).toEqual([
      { name: "PRIMARY_KEY", columns: ["SingerId"], unique: true, constraint: "primary-key" },
      { name: "SingersTok", columns: ["Tok"], unique: false },
    ]);
  });

  test("gives a foreign key of two columns its pairs in the order of the key, from the DDL", async () => {
    const it = await on("spanner");
    const { detail } = await treeOf(it, { action: "describe", path: ["Refs"], kind: "table" });
    const to = { referencedTable: "Pairs", referencedPath: ["Pairs"] };
    expect(detail.foreignKeys).toEqual([
      { columnName: "X", ...to, referencedColumn: "B" },
      { columnName: "Y", ...to, referencedColumn: "A" },
    ]);
    expect(it.fake.count("GetDatabaseDdl")).toBe(1);
  });

  test("asks for no DDL where every key has one column", async () => {
    const it = await on("spanner");
    const { detail } = await treeOf(it, { action: "describe", path: ["sales.Orders"], kind: "table" });
    expect(detail.foreignKeys).toEqual([
      { columnName: "SingerId", referencedTable: "Singers", referencedPath: ["Singers"], referencedColumn: "SingerId" },
    ]);
    expect(it.fake.count("GetDatabaseDdl")).toBe(0);
  });

  test("leaves a key of two columns out where the credential may not read the DDL", async () => {
    const script = catalogOf("spanner");
    const it = await on("spanner", {
      ...script,
      fate: (name) => (name === "GetDatabaseDdl" ? { status: 7, details: "Denied" } : undefined),
    });
    const { detail } = await treeOf(it, { action: "describe", path: ["Refs"], kind: "table" });
    expect(detail.foreignKeys).toEqual([]);
    expect(await sourceOf(it, ["Refs"], "table")).toEqual({ id: "ddl", label: "DDL", unavailable: S.ddl });
  });
});

describe("PostgreSQL's tree", () => {
  test("has its schemas, public marked", async () => {
    const it = await on("spannerpg");
    expect(await treeOf(it, { action: "containers" })).toEqual({
      containers: [
        { path: ["public"], name: "public", level: 0, isSessionDefault: true },
        { path: ["sales"], name: "sales", level: 0 },
      ],
    });
    const { counts } = await treeOf(it, { action: "count", container: ["sales"] });
    expect(Object.keys(counts)).toEqual(["table", "view", "change-stream", "sequence", "function"]);
    expect(counts.table).toEqual({ count: 1 });
  });

  test("describes a table with its schema, and a key of two columns in its order", async () => {
    const it = await on("spannerpg");
    const { detail } = await treeOf(it, { action: "describe", path: ["public", "refs"], kind: "table" });
    const to = { referencedTable: "public.pairs", referencedPath: ["public", "pairs"] };
    expect(detail.foreignKeys).toEqual([
      { columnName: "x", ...to, referencedColumn: "b" },
      { columnName: "y", ...to, referencedColumn: "a" },
    ]);
    expect(detail.columns.map(({ type }: { type: string }) => type)).toEqual(["bigint", "bigint", "bigint"]);
  });

  /** The table `t` with two keys over the same two columns, which the DDL gives no name. */
  const twoKeys = async (first: string, second: string, tables: readonly [string, string]) => {
    const key = (name: string, table: string) =>
      ["a", "b"].map((column) => ["public", "t", column, "public", table, column, name]);
    const columns = Object.fromEntries(Array.from({ length: 7 }, (_, at) => [`c${at}`, "STRING"]));
    const it = await on("spannerpg", {
      ddl: [`CREATE TABLE t (a bigint, b bigint, ${first}, ${second}, PRIMARY KEY (a))`],
      answer: catalogOf("spannerpg", (sql) => {
        if (/column_default/.test(sql)) return table(columns, [["public", "t", "a", "bigint", "YES", null, null]]);
        if (/referential_constraints/.test(sql))
          return table(columns, [...key("FK_t_1", tables[0]), ...key("FK_t_2", tables[1])]);
        return undefined;
      }).answer as NonNullable<Script["answer"]>,
    });
    return (await treeOf(it, { action: "describe", path: ["public", "t"], kind: "table" })).detail;
  };

  test("leaves two keys without a name out where nothing tells which is which", async () => {
    const detail = await twoKeys("FOREIGN KEY (a, b) REFERENCES u (b, a)", "FOREIGN KEY (a, b) REFERENCES u (a, b)", [
      "u",
      "u",
    ]);
    expect(detail.foreignKeys).toEqual([]);
  });

  test("tells two keys without a name over the same columns apart by the table each names", async () => {
    const detail = await twoKeys("FOREIGN KEY (a, b) REFERENCES u (b, a)", "FOREIGN KEY (a, b) REFERENCES v (a, b)", [
      "u",
      "v",
    ]);
    expect(
      detail.foreignKeys.map((each: Record<string, string>) => [
        each.columnName,
        each.referencedTable,
        each.referencedColumn,
      ]),
    ).toEqual([
      ["a", "public.u", "b"],
      ["b", "public.u", "a"],
      ["a", "public.v", "a"],
      ["b", "public.v", "b"],
    ]);
  });

  test("takes no path of another form", async () => {
    const it = await on("spannerpg");
    for (const path of [["albums"], ["a", "b", "c"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const told = await refusalOf(treeOf(it, { action: "describe", path, kind: "table" }));
      expect(told.kind).toBe("refused-before-send");
    }
    expect((await refusalOf(treeOf(it, { action: "count", container: [] }))).kind).toBe("refused-before-send");
    expect(it.fake.received).toEqual([]);
  });
});

test.each(["spanner", "spannerpg"] as const)("%s: all of a kind are described as each one is", async (engine) => {
  const it = await on(engine);
  const container = engine === "spanner" ? [] : ["public"];
  for (const kind of ["table", "view"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    const { details, truncated } = await treeOf(it, { action: "describeMany", container, kind });
    expect(truncated).toBeUndefined();
    for (const each of details) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await treeOf(it, { action: "describe", path: each.path, kind })).detail).toEqual(each);
    }
    expect(details.length).toBeGreaterThan(0);
  }
  expect(await treeOf(it, { action: "describeMany", container, kind: "sequence" })).toEqual({ details: [] });
});

describe("a bound of the tree", () => {
  const names = (count: number): Answer =>
    table(
      { s: "STRING", n: "STRING" },
      Array.from({ length: count }, (_, at) => ["", `t${at}`]),
    );

  test("10,000 objects of a kind are listed, and one more is told", async () => {
    for (const [count, isListed] of [
      [10_000, true],
      [10_001, false],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const it = await on(
        "spanner",
        catalogOf("spanner", (sql) => (/TABLE_TYPE = @type AND.*LIMIT/.test(sql) ? names(count) : undefined)),
      );
      const listed = treeOf(it, { action: "list", container: [], kind: "table" });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (isListed) expect((await listed).objects).toHaveLength(count);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      else expect(await refusalOf(listed)).toEqual({ kind: "query", message: S.objects("tables") });
    }
  });

  test("1,000 schemas are listed, and one more is told", async () => {
    const schemas = table(
      { s: "STRING" },
      Array.from({ length: 1_001 }, (_, at) => [`s${at}`]),
    );
    const it = await on(
      "spannerpg",
      catalogOf("spannerpg", (sql) => (/schemata/.test(sql) ? schemas : undefined)),
    );
    expect((await refusalOf(treeOf(it, { action: "containers" }))).message).toBe(S.schemas);
  });

  test("a limit cuts behind a whole object and says so", async () => {
    const it = await on("spanner");
    const { details, truncated } = await treeOf(it, { action: "describeMany", container: [], kind: "table", limit: 2 });
    expect(details.map(({ path }: { path: string[] }) => path[0])).toEqual(["Albums", "Pairs"]);
    expect(details[0].columns).toHaveLength(3);
    expect(truncated).toEqual({ limit: 2, reason: S.described(2) });
  });

  test("32 MiB of columns cut behind a whole object", async () => {
    const long = "x".repeat(1_048_576);
    const rows = Array.from({ length: 60 }, (_, at) => [
      "",
      `t${Math.floor(at / 3)}`,
      `c${at}`,
      "INT64",
      "YES",
      long,
      null,
    ]);
    const columns = Object.fromEntries("abcdefg".split("").map((name) => [name, "STRING"]));
    const parts = rows.map((row, at) => {
      const [part] = table(columns, [row]);
      return at === 0 ? part : { values: part?.values ?? [] };
    }) as Answer;
    const it = await on(
      "spanner",
      catalogOf("spanner", (sql) => (/COLUMN_DEFAULT/.test(sql) ? parts : undefined)),
    );
    const { details, truncated } = await treeOf(it, { action: "describeMany", container: [], kind: "view" });
    expect(truncated.limit).toBe(details.length);
    expect(details.length).toBeGreaterThan(2);
    expect(details.length).toBeLessThan(20);
    for (const each of details) expect(each.columns).toHaveLength(3);
  });

  test("a schema of more than 32 MiB of DDL is told", async () => {
    const ddl = Array.from({ length: 33 }, (_, at) => `CREATE TABLE t${at} (${"x".repeat(1_100_000)} INT64)`);
    const it = await on("spanner", { ...catalogOf("spanner"), ddl });
    const told = await refusalOf(sourceOf(it, ["t1"], "table"));
    // One answer is larger than a message may be.
    expect(told.kind).toBe("byte-budget-refusal");
  });
});

test("2,000 tables with a key of two columns each, and one with 60,000 columns in its indexes, are described at once", async () => {
  const count = 2_000;
  const named = (nth: number) => `T${String(nth).padStart(4, "0")}`;
  const all = Array.from({ length: count }, (_, nth) => named(nth));
  const wide = Array.from({ length: 60_000 }, (_, nth) => ["", named(0), `I${nth}`, "INDEX", false, false, "X"]);
  const rows = (width: number, values: readonly (readonly unknown[])[]): Answer =>
    table(Object.fromEntries(Array.from({ length: width }, (_, nth) => [`c${nth}`, "STRING"])), values);
  const it = await on("spanner", {
    ddl: all.map(
      (name) =>
        `CREATE TABLE ${name} (X INT64, Y INT64, CONSTRAINT k_${name} FOREIGN KEY (X, Y) REFERENCES P (B, A)) PRIMARY KEY (X)`,
    ),
    answer: catalogOf("spanner", (sql) => {
      if (/COLUMN_DEFAULT/.test(sql))
        return rows(
          7,
          all.map((name) => ["", name, "X", "INT64", "YES", null, null]),
        );
      if (/INDEX_COLUMNS/.test(sql)) return rows(7, wide);
      if (/REFERENTIAL_CONSTRAINTS/.test(sql)) {
        return rows(
          7,
          all.flatMap((name) => ["X", "Y"].map((column) => ["", name, column, "", "P", "A", `k_${name}`])),
        );
      }
      return undefined;
    }).answer as NonNullable<Script["answer"]>,
  });
  const started = performance.now();
  const { details } = await treeOf(it, { action: "describeMany", container: [], kind: "table" });
  expect(details).toHaveLength(count);
  expect(details[0].indexes).toHaveLength(60_000);
  expect(details.at(-1).foreignKeys.map((key: { referencedColumn: string }) => key.referencedColumn)).toEqual([
    "B",
    "A",
  ]);
  expect(performance.now() - started).toBeLessThan(4_000);
}, 60_000);

describe("an object's source", () => {
  test("is the statement that makes it, a table's indexes with it", async () => {
    const it = await on("spanner");
    const part = await sourceOf(it, ["Albums"], "table");
    expect(part).toMatchObject({ language: "sql", form: "complete", origin: "regenerated" });
    expect(String(part.text)).toMatch(
      /^CREATE TABLE Albums \([^]*;\n\nCREATE UNIQUE NULL_FILTERED INDEX AlbumsByTitle ON Albums\(Title\);$/,
    );
    for (const [path, kind, begins] of [
      ["Names", "view", "CREATE VIEW Names"],
      ["G", "property-graph", "CREATE PROPERTY GRAPH G"],
      ["AllChanges", "change-stream", "CREATE CHANGE STREAM AllChanges"],
      ["Seq", "sequence", "CREATE SEQUENCE Seq"],
      ["M", "model", "CREATE MODEL M"],
      ["sales.Twice", "function", "CREATE FUNCTION sales.Twice"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(String((await sourceOf(it, [path], kind)).text)).toStartWith(begins);
    }
  });

  test("that is not there any more is told", async () => {
    const it = await on("spanner");
    expect(await sourceOf(it, ["Gone"], "table")).toEqual({ id: "ddl", label: "DDL", unavailable: S.notThere });
    expect((await refusalOf(treeOf(it, { action: "describe", path: ["Gone"], kind: "table" }))).message).toBeDefined();
  });
});

test("a count whose connection is lost fails whole", async () => {
  const it = await on("spanner", {
    ...catalogOf("spanner"),
    fate: (name) => (name === "ExecuteStreamingSql" ? { status: 14 } : undefined),
  });
  expect((await refusalOf(treeOf(it, { action: "count", container: [] }))).kind).toBe("connection");
});
