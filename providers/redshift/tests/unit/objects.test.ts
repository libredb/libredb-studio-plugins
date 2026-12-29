/** The tree and the source of an object, from the answers AWS's documents print. */
import { afterEach, describe, expect, test } from "bun:test";
import { kindOfRelation, MAX_CONTAINERS, MAX_DESCRIBED, MAX_DESCRIBED_COLUMNS, MAX_LISTED } from "../../src/objects";
import { documentedText, tableOf, textOf } from "../helpers/documented";
import { fakeRedshift, type FakeServer, type Reply } from "../helpers/fake-redshift";
import { failure } from "../helpers/messages";
import { opened, type Opened, refusalOf } from "../helpers/served";

let server: FakeServer;
let on: Opened;
const endings: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const end of endings.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- the connection goes before its server.
    await end();
  }
});

async function start(answer: (sql: string) => Reply): Promise<void> {
  server = await fakeRedshift({ answer });
  on = await opened(server.port);
  endings.push(on.close, server.stop);
}

/** A server that answers a statement by its first words, the first entry that fits. */
async function serving(answers: Readonly<Record<string, Reply>>): Promise<void> {
  await start((sql) => Object.entries(answers).find(([start]) => sql.startsWith(start))?.[1] ?? { columns: [["x"]] });
}

const TABLES = {
  "SHOW TABLES": tableOf("tables"),
  "SHOW FUNCTIONS": tableOf("functions"),
  "SHOW PROCEDURES": tableOf("procedures"),
};
const DENIED: Reply = { error: failure("42501", "permission denied for schema s1") };
const named = (column: string, count: number): Reply => ({
  columns: [[column]],
  rows: Array.from({ length: count }, (_, index) => [`o${String(index).padStart(6, "0")}`]),
});

test("databases and schemas are listed, the server's own last, and the session's are marked", async () => {
  await serving({ "SHOW DATABASES": tableOf("databases"), "SHOW SCHEMAS": tableOf("schemas") });
  expect(await on.tree({ action: "containers" })).toEqual({
    containers: [
      { path: ["awsdatacatalog"], name: "awsdatacatalog", level: 0 },
      { path: ["dev"], name: "dev", level: 0, isSessionDefault: true },
    ],
  });
  const { containers } = await on.tree({ action: "containers", parent: ["dev"] });
  expect(containers.map(({ name }) => name)).toEqual([
    "public",
    "schemad79cd6d93bf043",
    "information_schema",
    "pg_automv",
    "pg_catalog",
  ]);
  expect(containers.filter(({ isSessionDefault }) => isSessionDefault)).toEqual([
    { path: ["dev", "public"], name: "public", level: 1, isSessionDefault: true },
  ]);
  const other = await on.tree({ action: "containers", parent: ["awsdatacatalog"] });
  expect(other.containers.some(({ isSessionDefault }) => isSessionDefault)).toBe(false);
});

describe("a schema", () => {
  test("is counted and listed by kind, a routine with the types of its arguments", async () => {
    await serving(TABLES);
    expect(await on.tree({ action: "count", container: ["dev", "s1"] })).toEqual({
      counts: {
        table: { count: 1 },
        external_table: { count: 0 },
        view: { count: 1 },
        late_binding_view: { count: 1 },
        materialized_view: { count: 1 },
        function: { count: 3 },
        procedure: { count: 3 },
      },
    });
    const { objects } = await on.tree({ action: "list", container: ["dev", "s1"], kind: "materialized_view" });
    expect(objects).toEqual([{ path: ["dev", "s1", "manual_mv"], name: "manual_mv", kind: "materialized_view" }]);
    const routines = await on.tree({ action: "list", container: ["dev", "s1"], kind: "function" });
    expect(routines.objects.map(({ name }) => name)).toContain("f_calculate_discount(numeric, integer)");
  });

  test("of which one list is refused shows the others", async () => {
    await serving({ ...TABLES, "SHOW FUNCTIONS": DENIED });
    const { counts } = await on.tree({ action: "count", container: ["dev", "s1"] });
    expect(counts.function).toEqual({ unavailable: "permission denied for schema s1" });
    expect(counts.table).toEqual({ count: 1 });
    expect(counts.procedure).toEqual({ count: 3 });
  });

  test("that is too long is refused with the way to read it, at the row behind the bound", async () => {
    await serving({
      "SHOW TABLES": named("table_name", MAX_LISTED + 1),
      "SHOW SCHEMAS": named("schema_name", MAX_CONTAINERS),
    });
    const list = { action: "list", container: ["dev", "s1"], kind: "table" } as const;
    expect((await refusalOf(on.tree(list))).message).toBe(
      "This schema holds more than 50,000 objects, the most the tree lists. Query SVV_ALL_TABLES in the editor.",
    );
    expect((await on.tree({ action: "containers", parent: ["dev"] })).containers).toHaveLength(MAX_CONTAINERS);
  });
});

test("a relation the server has a new word for is listed as what it is nearest to", () => {
  expect(kindOfRelation("EXTERNAL TABLE")).toBe("external_table");
  expect(kindOfRelation("EXTERNAL TABLE", "ICEBERG MATERIALIZED VIEW")).toBe("materialized_view");
  expect(kindOfRelation("EXTERNAL TABLE", "ICEBERG TABLE")).toBe("external_table");
  expect(kindOfRelation("table")).toBe("table");
  expect(kindOfRelation("VIEW", "SOME NEW VIEW")).toBe("view");
  expect(kindOfRelation("STREAM", "constructor")).toBe("table");
  expect(kindOfRelation()).toBe("table");
});

test("names go into a statement as bound values, whatever they hold, and case is kept once it matters", async () => {
  await serving({ "SHOW TABLES": tableOf("tables") });
  const names = ['a"b', "a'b", "a\\b", "a;b", "A", "\u00c9"];
  for (const name of names) {
    // oxlint-disable-next-line no-await-in-loop -- one read after another.
    await on.tree({ action: "list", container: ["dev", name], kind: "table" });
  }
  const shown = server.sent.filter(({ sql }) => sql.startsWith("SHOW"));
  expect(new Set(shown.map(({ sql }) => sql))).toEqual(new Set(["SHOW TABLES FROM SCHEMA $1.$2"]));
  expect(shown.map(({ values }) => values)).toEqual(names.map((name) => ["dev", name]));
  expect(server.statements().filter((sql) => sql.startsWith("SET"))).toEqual([
    "SET enable_case_sensitive_identifier TO true",
  ]);
  expect(server.statements()[4]).toStartWith("SET");
});

describe("an object", () => {
  const path = ["demo_db", "demo_schema", "compound_sort_table"];

  test("is described with its types and its foreign keys, and none of its columns is called a key", async () => {
    await serving({ "SHOW COLUMNS": tableOf("columns"), "SHOW CONSTRAINTS": tableOf("foreignKeys") });
    const { detail } = await on.tree({ action: "describe", path, kind: "table" });
    expect(detail).toEqual({
      path,
      columns: [
        { name: "id", type: "integer", nullable: true, isPrimary: false },
        { name: "name", type: "character varying(50)", nullable: true, isPrimary: false },
        { name: "date_col", type: "date", nullable: true, isPrimary: false },
        { name: "amount", type: "numeric(10,2)", nullable: true, isPrimary: false },
      ],
      indexes: [],
      foreignKeys: ["i", "j", "c"].map((column) => ({
        columnName: column,
        referencedTable: "pk1",
        referencedPath: ["demo_db", "demo_schema", "pk1"],
        referencedColumn: column,
      })),
    });
  });

  test("keeps its columns where the foreign keys are refused, and a view is not asked for any", async () => {
    await serving({ "SHOW COLUMNS": tableOf("columns"), "SHOW CONSTRAINTS": DENIED });
    expect((await on.tree({ action: "describe", path, kind: "table" })).detail.columns).toHaveLength(4);
    await on.tree({ action: "describe", path, kind: "view" });
    expect(server.statements().filter((sql) => sql.startsWith("SHOW CONSTRAINTS"))).toHaveLength(1);
  });

  test("that has no columns is one that is not there", async () => {
    await serving({ "SHOW COLUMNS": { columns: [["column_name"], ["data_type"]] } });
    const { message } = await refusalOf(on.tree({ action: "describe", path, kind: "table" }));
    expect(message).toBe("demo_db.demo_schema.compound_sort_table does not exist, or this user may not see it.");
  });

  test("from an answer without a column that is needed is an error that names it", async () => {
    await serving({ "SHOW COLUMNS": { columns: [["column_name"]], rows: [["a"]] } });
    const { message } = await refusalOf(on.tree({ action: "describe", path, kind: "table" }));
    expect(message).toBe("The server's answer to SHOW COLUMNS FROM TABLE has no column data_type.");
  });
});

describe("many objects", () => {
  const container = ["tickit_db", "public"];
  const describeMany = (limit?: number) =>
    on.tree({ action: "describeMany", container, kind: "table", ...(limit === undefined ? {} : { limit }) });

  test("are described with one query on the names of the database and the schema", async () => {
    const tables: Reply = { columns: [["table_name"]], rows: [["tickit_sales_redshift"], ["empty"]] };
    await serving({ "SHOW TABLES": tables, "SELECT table_name": tableOf("allColumns") });
    const { details, truncated } = await describeMany();
    expect(truncated).toBeUndefined();
    expect(details.map(({ path }) => path)).toEqual([[...container, "tickit_sales_redshift"]]);
    // By their position, whatever order they came in.
    expect(details[0]?.columns.map(({ name }) => name)).toEqual([
      "listid",
      "buyerid",
      "eventid",
      "dateid",
      "commission",
    ]);
    expect(details[0]?.columns.at(-1)).toMatchObject({ type: "numeric(8,2)", nullable: true });
    expect(server.sent.at(-1)?.values).toEqual(container);
  });

  test("past the bound are cut, and the answer says where", async () => {
    await serving({
      "SHOW TABLES": named("table_name", MAX_DESCRIBED + 1),
      "SELECT table_name": {
        columns: [["table_name"], ["column_name"], ["data_type"]],
        rows: [["o000001", "a", "date"]],
      },
    });
    expect((await describeMany()).truncated).toEqual({
      limit: MAX_DESCRIBED,
      reason: `Only the first ${MAX_DESCRIBED} of ${MAX_DESCRIBED + 1} objects are described.`,
    });
    expect((await describeMany(1)).truncated?.limit).toBe(1);
  });

  test("of more columns than are read lose the last object, which may be cut", async () => {
    // A hundred and one tables, the last of which is cut behind its first column.
    const nameAt = (index: number): string => `t${String(Math.floor(index / 1_000)).padStart(3, "0")}`;
    const rows = Array.from({ length: MAX_DESCRIBED_COLUMNS + 1 }, (_, at) => [nameAt(at), `c${at}`, "integer"]);
    await serving({
      "SHOW TABLES": { columns: [["table_name"]], rows: Array.from({ length: 101 }, (_, at) => [nameAt(at * 1_000)]) },
      "SELECT table_name": { columns: [["table_name"], ["column_name"], ["data_type"]], rows },
    });
    const { details, truncated } = await describeMany();
    expect(details).toHaveLength(100);
    expect(truncated).toMatchObject({ limit: 100 });
  });

  test("of which the view knows nothing are described one by one, and one that is refused leaves the others", async () => {
    let asked = 0;
    await start((sql) => {
      if (sql.startsWith("SHOW TABLES")) return named("table_name", 120);
      if (sql.startsWith("SHOW COLUMNS")) {
        asked += 1;
        return asked === 2 ? DENIED : tableOf("columns");
      }
      return { columns: [["table_name"], ["column_name"], ["data_type"]] };
    });
    const { details, truncated } = await describeMany();
    expect([details.length, asked]).toEqual([99, 100]);
    expect(truncated).toEqual({ limit: 100, reason: "Columns were read for the first 100 objects of this schema." });
  });
});

describe("the source", () => {
  test("of a table is the server's statement, whole or in lines", async () => {
    for (const isInLines of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      await serving({ "SHOW TABLE ": textOf("table", isInLines) });
      // oxlint-disable-next-line no-await-in-loop -- the same.
      expect(await on.source(["dev", "public", 'sa"les'], "table")).toEqual({
        id: "ddl",
        label: "DDL",
        text: documentedText("table"),
        language: "sql",
        form: "complete",
        origin: "regenerated",
      });
      expect(server.statements()).toEqual(['SHOW TABLE "public"."sa""les"']);
    }
  });

  test("of a view is its query, and says that CREATE VIEW is not in it", async () => {
    await serving({ "SHOW VIEW": textOf("view") });
    expect(await on.source(["dev", "public", "v"], "late_binding_view")).toMatchObject({
      label: "The view's SELECT, without CREATE VIEW",
      form: "partial",
      text: documentedText("view"),
    });
  });

  test("of an external table is asked for with its database", async () => {
    await serving({ "SHOW EXTERNAL TABLE": textOf("externalTable") });
    expect(await on.source(["other", "s", "t"], "external_table")).toMatchObject({ form: "complete" });
    expect(server.statements()).toEqual(['SHOW EXTERNAL TABLE "other"."s"."t"']);
    // Only a view's text is called a view's.
    await serving({ "SHOW EXTERNAL TABLE": { columns: [["x"]], rows: [["TABLE s.t (a int)"]] } });
    const part = await on.source(["other", "s", "t"], "external_table");
    expect(part).toMatchObject({ form: "partial" });
    expect(JSON.stringify(part)).not.toContain("CREATE VIEW");
  });

  test("of a procedure is asked for with the types the server lists, and never with the path's", async () => {
    await serving({ "SHOW PROCEDURES": tableOf("procedures"), "SHOW PROCEDURE ": textOf("procedure") });
    const path = ["dev", "demo_schema", "sp_process_data(numeric, numeric)"];
    expect(await on.source(path, "procedure")).toMatchObject({ form: "complete", text: documentedText("procedure") });
    expect(server.statements().at(-1)).toBe('SHOW PROCEDURE "demo_schema"."sp_process_data"(numeric, numeric)');
    const { message } = await refusalOf(on.source(["dev", "demo_schema", 'x"(int); DROP TABLE t'], "procedure"));
    expect(message).toContain("does not exist");
    expect(server.statements().at(-1)).toStartWith("SHOW PROCEDURES");
  });

  test("of a procedure whose types cannot be written, of a function and of another database is told to be missing", async () => {
    const odd: Reply = { columns: [["procedure_name"], ["argument_list"]], rows: [["p", 'int); DROP TABLE "t']] };
    await serving({ "SHOW PROCEDURES": odd });
    const missing = async (path: string[], kind: string) => {
      const part = await on.source(path, kind);
      return "unavailable" in part ? part.unavailable : part;
    };
    expect(await missing(["dev", "s", 'p(int); DROP TABLE "t)'], "procedure")).toContain("cannot be written");
    expect(await missing(["dev", "s", "f(integer)"], "function")).toContain("Read prosrc in pg_proc");
    expect(await missing(["other", "s", "t"], "table")).toContain("only in the object's own database");
    expect(server.statements()).toEqual(["SHOW PROCEDURES FROM SCHEMA $1.$2"]);
  });

  test("longer than Studio shows is cut and says so, and an empty one is no source", async () => {
    await serving({
      "SHOW TABLE ": { columns: [["x"]], rows: Array.from({ length: 9 }, () => [`CREATE ${"x".repeat(120_000)}`]) },
    });
    const part = await on.source(["dev", "s", "t"], "table");
    expect("text" in part ? [part.text.length, part.form, part.truncated?.limit] : part).toEqual([
      1_000_000,
      "partial",
      1_000_000,
    ]);
    await serving({ "SHOW TABLE ": { columns: [["x"]], rows: [[null]] } });
    expect(await on.source(["dev", "s", "t"], "table")).toMatchObject({
      unavailable: "The server answered no statement.",
    });
  });
});
