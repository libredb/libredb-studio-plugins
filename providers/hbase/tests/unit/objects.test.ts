import { describe, expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { HBASE_FUNCTIONS } from "../../src/functions";
import { each } from "../../src/tables";
import { MARKED } from "../helpers/hbase-server";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

test("the namespaces stand with the default one first and HBase's own last", async () => {
  const { tree } = await session({ seed: ({ namespaces }) => namespaces.push("alpha") });
  const { containers } = await tree({ action: "containers" });
  expect(containers).toEqual(["default", "alpha", "shop", "hbase"].map((name) => ({ path: [name], name, level: 0 })));
});

test("a namespace has its tables, by name", async () => {
  const { tree, server } = await session();
  server.tables.set("alpha", { families: ["d"], cells: [] });
  expect(await tree({ action: "count", container: ["default"] })).toEqual({ counts: { table: { count: 2 } } });
  const { objects } = await tree({ action: "list", container: ["default"], kind: "table" });
  expect(objects).toEqual([
    { path: ["default", "alpha"], name: "alpha", kind: "table" },
    { path: ["default", "orders"], name: "orders", kind: "table" },
  ]);
  expect((await tree({ action: "list", container: ["hbase"], kind: "table" })).objects[0].path).toEqual([
    "hbase",
    "meta",
  ]);
});

test("a namespace that went is told as gone, and a server that fails as failing", async () => {
  const { tree, server } = await session();
  const list = () => refusalOf(tree({ action: "list", container: ["gone"], kind: "table" }));
  expect(await list()).toMatchObject({ kind: "query", message: "There is no namespace of this name." });
  server.namespaces.push("gone");
  server.take = ({ path }) => (path.endsWith("/tables") ? { status: 500, body: MARKED } : undefined);
  expect((await list()).message).toBe("The server answered with status 500.");
});

describe("a table", () => {
  test("has its row, its families and the columns of its first rows, without their values", async () => {
    const { tree, server, asked } = await session();
    server.seed("shop:orders", "a", Buffer.from("d:\xff", "latin1"), "secret");
    server.seed("shop:orders", "b", "d:name", "secret");
    server.seed("shop:orders", "c", "d:name", "secret");
    const { detail } = await tree({ action: "describe", path: ["shop", "orders"], kind: "table" });
    expect(detail).toEqual({
      path: ["shop", "orders"],
      columns: [
        { name: "row", type: "row key", nullable: false, isPrimary: true },
        { name: "d", type: "column family", nullable: true, isPrimary: false },
        { name: "d:name", type: "bytes", nullable: true, isPrimary: false, provenance: "sampled" },
        { name: '"d:\\xFF"', type: "bytes", nullable: true, isPrimary: false, provenance: "sampled" },
      ],
      indexes: [],
      foreignKeys: [],
    });
    const scan = asked().find((target) => target.includes("*")) ?? "";
    const query = new URLSearchParams(scan.split("?")[1]);
    expect([query.get("limit"), query.get("batchsize")]).toEqual(["20", "100"]);
    expect(Buffer.from(query.get("filter_b64") ?? "", "base64url").toString()).toBe("KeyOnlyFilter()");
  });
  test("with a wide row shows at most 200 names", async () => {
    const { tree, server } = await session();
    for (let at = 0; at < 300; at += 1) server.seed("orders", "a", `d:${1_000 + at}`, "v");
    const { detail } = await tree({ action: "describe", path: ["default", "orders"], kind: "table" });
    expect(detail.columns).toHaveLength(3 + 200);
  });
  test("that cannot be read has its families alone", async () => {
    const { tree, server } = await session();
    (server.tables.get("orders") as { disabled?: boolean }).disabled = true;
    const { detail } = await tree({ action: "describe", path: ["default", "orders"], kind: "table" });
    expect(detail.columns.map(({ name }: { name: string }) => name)).toEqual(["row", "d", "e"]);
  });
  test("with a family called row is shown with both", async () => {
    const { tree, server } = await session();
    server.tables.set("rows", { families: ["row"], cells: [] });
    const { detail } = await tree({ action: "describe", path: ["default", "rows"], kind: "table" });
    expect(detail.columns).toHaveLength(2);
  });
  test("is asked for by a name HBase can have alone", async () => {
    const { tree, asked } = await session();
    for (const path of [
      ["orders"],
      ["default", "a/b"],
      ["default", "shop:orders"],
      ["default", "orders", "x"],
      ["", "orders"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one path after another.
      expect((await refusalOf(tree({ action: "describe", path, kind: "table" }))).kind).toBe("refused-before-send");
    }
    expect(asked()).toEqual([]);
  });
});

describe("the tables of a namespace together", () => {
  test("have their families, and none is read", async () => {
    const { tree, server, asked } = await session();
    server.tables.set("alpha", { families: ["x"], cells: [] });
    const { details, truncated } = await tree({ action: "describeMany", container: ["default"], kind: "table" });
    expect(details.map(({ columns }: { columns: { name: string }[] }) => columns.map(({ name }) => name))).toEqual([
      ["row", "x"],
      ["row", "d", "e"],
    ]);
    expect(truncated).toBeUndefined();
    expect(asked().some((target) => target.includes("*"))).toBe(false);
  });
  test("are at most 200, and one that went is left out", async () => {
    const { tree, server } = await session();
    for (let at = 0; at < 250; at += 1) server.tables.set(`t${1_000 + at}`, { families: ["d"], cells: [] });
    server.take = ({ path }) => (path === "/default%3At1000/schema" ? { status: 404, body: MARKED } : undefined);
    const { details, truncated } = await tree({ action: "describeMany", container: ["default"], kind: "table" });
    expect(details).toHaveLength(199);
    expect(truncated).toEqual({ limit: 200, reason: "The first 200 tables by name are described." });
  });
  test("take at most 64 MiB of answers", async () => {
    const { tree, server } = await session();
    for (const name of ["a", "b", "c"]) server.tables.set(name, { families: ["d"], cells: [] });
    const body = `{"ColumnSchema":[]${" ".repeat(20 * 1_048_576)}}`;
    server.take = ({ path }) => (path.endsWith("/schema") ? { body } : undefined);
    const refused = refusalOf(tree({ action: "describeMany", container: ["default"], kind: "table" }));
    expect((await refused).message).toContain("larger than 64 MiB together");
  });
  test("none is begun behind one that failed", async () => {
    const begun: number[] = [];
    const work = each(
      Array.from({ length: 50 }, (_, at) => at),
      async (at) => {
        begun.push(at);
        await Bun.sleep(1);
        if (at === 0) throw new Error("the first");
        await Bun.sleep(5);
      },
    );
    await expect(work).rejects.toThrow("the first");
    await Bun.sleep(30);
    expect(begun).toEqual([0, 1, 2, 3]);
  });
  test("that may not be read at all are refused", async () => {
    const { tree, server } = await session();
    server.take = ({ path }) => (path.endsWith("/schema") ? { status: 403, body: MARKED } : undefined);
    const refused = refusalOf(tree({ action: "describeMany", container: ["default"], kind: "table" }));
    expect((await refused).kind).toBe("permission");
  });
});

test("the command Studio writes for a table reads that table", () => {
  const { hbaseTableRequest } = HBASE_FUNCTIONS.hbase;
  expect(hbaseTableRequest(["shop", "orders"])).toBe("scan 'shop:orders', {LIMIT => 50}");
  for (const [path, table] of [
    [["default", "o.r-d_1"], "o.r-d_1"],
    [["hbase", "acl"], "hbase:acl"],
  ] as const) {
    expect(readCommand(hbaseTableRequest(path))).toMatchObject({ name: "scan", table, range: { most: 50 } });
  }
});
