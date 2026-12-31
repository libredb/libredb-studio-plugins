/** Every call Studio makes, answered as each release answered it, which comes to the same on all of them. */
import { describe, expect, test } from "bun:test";
import { CAPTURED_VERSIONS, captured, everyCall, keyOf } from "../helpers/captured";
import { session } from "../helpers/session";

type Told = Record<string, Record<string, unknown> & Record<string, unknown>[]>;

async function told(version: string): Promise<Told> {
  const answers = captured(version);
  const { provider, handle, server } = await session({
    seed: (made) => {
      made.take = (request) => {
        const known = answers[keyOf(request)];
        if (known === undefined) throw new Error(`nothing was captured for ${request.target}`);
        return known;
      };
    },
  });
  const calls = (await everyCall(provider, handle)) as Told;
  expect(server.writes()).toBe(3);
  return calls;
}
const NOT_READ =
  "The server could not read this table. It may be disabled, or one of its regions may not be served right now.";
const NO_FAMILY = "This table has no such column family. describe lists them.";

describe.each(CAPTURED_VERSIONS)("HBase %s", (version) => {
  test("answers each call of the editor", async () => {
    const calls = await told(version);
    const cells = (name: string) =>
      calls[name]?.map(({ row, column, timestamp, value }) => [row, column, timestamp, value]);
    const [first, amount, empty, name] = [
      ['"\\x00\\xFF"', '"d:\\x01"', 100, '"\\x00*\\xFF"'],
      ["r1", "d:amount", 200, "12"],
      ["r1", "e:", 100, ""],
      ["r2", "d:name", 100, "grüße, 世界"],
    ];
    expect(cells("scan 'orders'")).toEqual([first, amount, empty, name] as never);
    expect(cells("scan 'orders', {VERSIONS => 3, ROWPREFIXFILTER => 'r1'}")).toEqual([
      amount,
      ["r1", "d:amount", 100, "10"],
      empty,
    ] as never);
    expect(cells("scan 'orders', {COLUMNS => ['d:amount', 'e'], TIMERANGE => [100, 200], LIMIT => 1}")).toEqual([
      ["r1", "d:amount", 100, "10"],
      empty,
    ] as never);
    expect(cells(`get 'orders', "\\x00\\xFF"`)).toEqual([first] as never);
    expect(cells("get 'orders', 'none'")).toEqual([]);
    expect(cells("get 'work', 'written'")).toEqual([["written", "d:q", "9223372036854775806", "1"]]);
    expect(calls["put 'work', 'written', 'd:q', '1', 9223372036854775806"]).toEqual([
      { row: "written", column: "d:q", status: "written" },
    ] as never);
    expect(calls["deleteall 'work', 'written'"]).toEqual([
      { row: "written", column: null, status: "deleted" },
    ] as never);
    expect(calls["list_namespace"]?.map(({ namespace }) => namespace)).toEqual(["default", "shop", "hbase"]);
    expect(calls["list_namespace_tables 'shop'"]).toEqual([{ table: "orders" }] as never);
    expect(calls["describe 'orders'"]).toMatchObject([
      { family: "d", VERSIONS: "3" },
      { family: "e", VERSIONS: "1" },
    ]);
    const refusals = Object.fromEntries(Object.entries(calls).filter(([, answer]) => typeof answer === "string"));
    expect(refusals as object).toEqual({
      "list_namespace_tables 'none'": "There is no namespace of this name.",
      "describe 'none'": "There is no table of this name.",
      "scan 'orders', {COLUMN => 'none'}": NO_FAMILY,
      "scan 'none'": "There is no table of this name.",
      "scan 'resting'": NOT_READ,
      "put 'orders', 'r1', 'none:q', '1'": `${NO_FAMILY} Nothing was written.`,
      "put 'resting', 'r', 'd:q', '2'": `${NOT_READ} Nothing was written.`,
      "deleteall 'resting', 'r'": `${NOT_READ} Nothing was written.`,
    });
  });

  test("answers the tree, the source, the panels, health and Test Connection", async () => {
    const calls = await told(version);
    expect(calls.containers).toMatchObject({ containers: [{ name: "default" }, { name: "shop" }, { name: "hbase" }] });
    expect(calls.count).toMatchObject({ counts: { table: { count: 1 } } });
    const columns = (of: string) =>
      (calls[of]?.detail as { columns: { name: string }[] } | undefined)?.columns.map(({ name }) => name);
    expect(columns("a table")).toEqual(["row", "d", "e", '"d:\\x01"', "d:amount", "d:name", "e:"]);
    expect(columns("a disabled table")).toEqual(["row", "d"]);
    const [schema, regions] = (calls["source of a split table"]?.parts ?? []) as { text: string }[];
    expect(JSON.parse(schema?.text ?? "")).toMatchObject({ name: "split", ColumnSchema: [{ name: "d" }] });
    expect(JSON.parse(regions?.text ?? "")).toMatchObject({
      regions: ["", '"\\x00/*"', "abc", "abc!", '"\\x7F"'].map((startKey) => ({
        startKey,
        location: "region-server.example:16020",
      })),
    });
    expect(calls.overview).toMatchObject({
      overview: {
        version,
        tableCount: 13,
        metrics: [{ id: "region-servers", value: 1 }, { id: "dead-servers", value: 0 }, {}, {}, {}, {}],
      },
    });
    const sizes = (calls["largest tables"]?.tables ?? []) as { schemaName: string; tableName: string }[];
    // A table that was just disabled may be among them, and the server's own tables differ by release.
    expect(sizes.filter(({ schemaName }) => schemaName !== "hbase").map(({ tableName }) => tableName)).toEqual(
      expect.arrayContaining([
        "keys",
        "large",
        "many",
        "model",
        "namespaces",
        "orders",
        "split",
        "version",
        "wide",
        "work",
      ]),
    );
    expect(sizes).toContainEqual(expect.objectContaining({ schemaName: "shop", tableName: "orders" }));
    expect(calls.health).toMatchObject({ description: `HBase ${version}` });
    expect(calls.check).toEqual({ cautions: [] } as never);
  });
});
