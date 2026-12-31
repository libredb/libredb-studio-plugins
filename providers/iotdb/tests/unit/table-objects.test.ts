/** The tree of the table model: over what the server answered, and at its bounds. */
import { describe, expect, test } from "bun:test";
import { IotdbError } from "../../src/errors";
import { describeOne, readSource } from "../../src/objects";
import type { Reader } from "../../src/reads";
import { tableTree } from "../../src/table-objects";
import { VERSIONS } from "../helpers/captures";
import { overCaptures, scripted } from "../helpers/read";

const tree = tableTree("Plant");

describe.each(VERSIONS.table)("over what %s answered", (version) => {
  const over = <T>(work: (read: Reader) => Promise<T>): Promise<T> => overCaptures(version, "table", work);

  test("every database is a container, and the connection's own is marked", async () => {
    expect((await over((read) => tree.containers(read))).containers).toEqual([
      { path: ["information_schema"], name: "information_schema", level: 0 },
      { path: ["odd"], name: "odd", level: 0 },
      { path: ["plant"], name: "plant", level: 0, isSessionDefault: true },
    ]);
  });

  test("tables and views are counted and listed apart, a system view as a view", async () => {
    expect(await over((read) => tree.count(read, "plant"))).toEqual({ table: { count: 2 }, view: { count: 1 } });
    const listed = (container: string, kind: string) => over((read) => tree.list(read, container, kind));
    expect((await listed("plant", "table")).map(({ name }) => name)).toEqual(["pumps", "types"]);
    expect(await listed("plant", "view")).toEqual([
      { path: ["plant", "pumps_of_tree"], name: "pumps_of_tree", kind: "view" },
    ]);
    const system = await over((read) => tree.count(read, "information_schema"));
    expect(system.table).toEqual({ count: 0 });
    expect((system.view as { count: number }).count).toBeGreaterThan(10);
    expect(await over((read) => tree.count(read, "nowhere"))).toEqual({ table: { count: 0 }, view: { count: 0 } });
  });

  test("a column has its category, and its time and tags are its key", async () => {
    const { columns } = await over((read) => describeOne(tree, read, ["plant", "pumps"]));
    expect(columns[0]).toEqual({
      name: "time",
      type: "TIMESTAMP TIME",
      baseType: "TIMESTAMP",
      nullable: false,
      isPrimary: true,
    });
    expect(columns).toContainEqual({
      name: "temperature",
      type: "DOUBLE FIELD",
      baseType: "DOUBLE",
      nullable: true,
      isPrimary: false,
    });
    expect(columns.filter(({ type }) => type.endsWith(" TAG")).every(({ isPrimary }) => isPrimary)).toBe(true);
    await expect(over((read) => describeOne(tree, read, ["plant", "nowhere"]))).rejects.toMatchObject({ code: 550 });
  });

  test("the source of a table is its definition and its devices, that of a view its definition", async () => {
    const table = await over((read) => readSource(tree, read, ["plant", "pumps"], "table"));
    expect(table.parts.map(({ id }) => id)).toEqual(["definition", "devices"]);
    expect(table.parts[0]).toMatchObject({ language: "sql", text: expect.stringContaining("CREATE TABLE") });
    const view = await over((read) => readSource(tree, read, ["plant", "pumps_of_tree"], "view"));
    expect(view.parts.map(({ id }) => id)).toEqual(["definition"]);
    const system = await over((read) => readSource(tree, read, ["information_schema", "queries"], "view"));
    expect(system.parts[0]).toMatchObject({ unavailable: "The server keeps no definition of its system views." });
  });
});

test("a name stands in the statement as one name and one value, whatever it holds", async () => {
  const read = scripted(() => ({ columns: ["table_name", "table_type", "status"], rows: [["t", "BASE TABLE", "x"]] }));
  expect(await tree.list(read, "o'd", "table")).toEqual([
    { path: ["o'd", "t"], name: "t", kind: "table", status: "x" },
  ]);
  await describeOne(tree, read, ['a"b', "t a.b"]);
  expect(read.asked[0]).toContain("WHERE database = 'o''d' ORDER BY");
  expect(read.asked[1]).toBe('DESCRIBE "a""b"."t a.b" DETAILS');
});

test("10,000 tables are listed, and more are told", async () => {
  const read = (count: number) =>
    scripted(() => ({
      columns: ["table_name", "table_type", "status"],
      rows: Array.from({ length: count }, (_, at) => [`t${at}`, "BASE TABLE", "USING"]),
    }));
  expect(await tree.count(read(10_000), "d")).toEqual({ table: { count: 10_000 }, view: { count: 0 } });
  await expect(tree.count(read(10_001), "d")).rejects.toThrow("more than 10,000 tables");
});

test("1,000 devices of a table are shown, and the cut is told", async () => {
  const read = scripted((sql) =>
    sql.startsWith("SHOW CREATE")
      ? { columns: ["Table", "Create Table"], rows: [["t", "CREATE TABLE t"]] }
      : { columns: ["site"], rows: Array.from({ length: 1_001 }, (_, at) => [`s${at}`]) },
  );
  const { parts } = await readSource(tree, read, ["d", "t"], "table");
  expect(parts[1]).toMatchObject({ truncated: { limit: 1_000 } });
});

test("a table that is gone has no definition, and a kind the tree does not hold is refused", async () => {
  const empty = scripted(() => ({ columns: ["Table", "Create Table"], rows: [] }));
  const unavailable = async (read: Reader) =>
    (await readSource(tree, read, ["d", "t"], "view")).parts.map((part) => "unavailable" in part && part.unavailable);
  expect(await unavailable(empty)).toEqual([expect.stringContaining("The server no longer has it")]);
  await expect(tree.list(empty, "d", "device")).rejects.toMatchObject({ kind: "refused-before-send" });
  expect(await unavailable(scripted(() => new IotdbError("query", "no", 701)))).toEqual(["no"]);
  const broken = new IotdbError("connection", "gone");
  await expect(unavailable(scripted(() => broken))).rejects.toBe(broken);
});
