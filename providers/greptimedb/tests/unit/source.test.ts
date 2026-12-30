/** An object's source over what each version was captured to answer, and what a source without a part says of it. */
import { describe, expect, test } from "bun:test";
import { type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { GreptimedbError } from "../../src/errors";
import { readSource } from "../../src/source";
import { replay, VERSIONS } from "../helpers/captures";
import { records, scripted } from "../helpers/fake-server";

const idsOf = ({ parts }: ObjectSourceDocument) => parts.map(({ id }) => id);
const textOf = ({ parts }: ObjectSourceDocument, id: string): string => {
  const part = parts.find((each) => each.id === id);
  if (part === undefined || !("text" in part)) throw new Error(`no text of ${id}`);
  return part.text;
};
const CREATED = { body: records(["Table String", "Create Table String"], [["t", "CREATE TABLE t"]]) };
const NOTHING = { body: records(["a String"], []) };

describe.each(VERSIONS)("GreptimeDB %s", (version) => {
  const send = replay(version);

  test("a table that is divided has its partitions and its regions beside its statement", async () => {
    const source = await readSource(send, ["shop", "cpu"], "table");
    expect(source).toMatchObject({ path: ["shop", "cpu"], kind: "table" });
    expect(source.parts.map((part) => ({ ...part, text: "" }))).toEqual([
      { id: "definition", text: "", label: "Definition", language: "sql", form: "complete", origin: "regenerated" },
      { id: "state", text: "", label: "State", language: "json", form: "partial", origin: "rendered" },
      { id: "partitions", text: "", label: "Partitions", language: "json", form: "partial", origin: "rendered" },
      { id: "regions", text: "", label: "Regions", language: "json", form: "partial", origin: "rendered" },
    ]);
    expect(textOf(source, "definition")).toStartWith('CREATE TABLE IF NOT EXISTS "cpu" (\n  "host" STRING NULL');
    expect(JSON.parse(textOf(source, "state"))).toMatchObject({ engine: "mito", table_comment: "load of each host" });
    expect(JSON.parse(textOf(source, "partitions"))).toMatchObject([
      { partition_description: "host < m" },
      { partition_description: "host >= m" },
    ]);
    expect(textOf(source, "partitions").split("\n")).toHaveLength(4);
    expect(JSON.parse(textOf(source, "regions"))).toMatchObject([{ region_rows: 1 }, { region_rows: 1 }]);
  });

  test("a table that is not divided has no partitions, and what is empty is not named", async () => {
    const source = await readSource(send, ["shop", "plain"], "table");
    expect(idsOf(source)).toEqual(["definition", "state", "regions"]);
    expect(Object.keys(JSON.parse(textOf(source, "state")))).toEqual([
      "table_id",
      "table_type",
      "engine",
      "create_time",
    ]);
    expect(idsOf(await readSource(send, ["shop", "a.b"], "table"))).toEqual(["definition", "state", "regions"]);
  });

  test("a view has the statement that was stored, a broken one too", async () => {
    for (const [name, text] of [
      ["busy_named", 'CREATE VIEW "shop"."busy_named" (h, u) AS SELECT host, "usage" FROM shop.cpu'],
      ["broken", 'CREATE VIEW "shop"."broken" AS SELECT n FROM shop.gone'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const source = await readSource(send, ["shop", name], "view");
      expect(idsOf(source)).toEqual(["definition", "state"]);
      expect(source.parts[0]).toMatchObject({ text, origin: "stored" });
    }
  });

  test("a flow has its statement and its times", async () => {
    const source = await readSource(send, ["shop", "cpu_avg"], "flow");
    expect(idsOf(source)).toEqual(["definition", "state"]);
    expect(textOf(source, "definition")).toStartWith('CREATE FLOW IF NOT EXISTS "cpu_avg"\nSINK TO shop.cpu_avg_sink');
    const state = JSON.parse(textOf(source, "state"));
    expect(state).toMatchObject({ expire_after: 3600, sink_table_name: "greptime.shop.cpu_avg_sink" });
    expect(state.created_time).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  });

  test("a table that is not there says so in the server's words", async () => {
    expect((await readSource(send, ["shop", "nothing"], "table")).parts).toEqual([
      { id: "definition", label: "Definition", unavailable: "Table not found: nothing." },
    ]);
  });
});

test("a part the server refuses says so in its place, and a lost connection ends the call", async () => {
  const refused = new GreptimedbError("permission", "Not allowed.", { status: 403 });
  const { send } = scripted((sql) => {
    if (sql.startsWith("SHOW CREATE")) return CREATED;
    return sql.includes("region_statistics") ? refused : NOTHING;
  });
  expect((await readSource(send, ["a", "t"], "table")).parts.at(-1)).toEqual({
    id: "regions",
    label: "Regions",
    unavailable: "Not allowed.",
  });
  const lost = new GreptimedbError("connection", "Gone.");
  await expect(readSource(scripted(() => lost).send, ["a", "t"], "table")).rejects.toBe(lost);
});

test("a flow whose name cannot stand in a statement is not asked for", async () => {
  const { send, asked } = scripted(() => NOTHING);
  const { parts } = await readSource(send, ["a", 'f"; DROP FLOW g'], "flow");
  const unavailable = `f"; DROP FLOW g is not a name GreptimeDB can have. Nothing was sent.`;
  expect(parts).toEqual([
    { id: "definition", label: "Definition", unavailable },
    { id: "state", label: "State", unavailable },
  ]);
  expect(asked).toEqual([]);
});

test("a long list and a long text are cut, and say so", async () => {
  const long = "x".repeat(SOURCE_CHARACTER_LIMIT + 1);
  const { send } = scripted((sql) => {
    if (sql.startsWith("SHOW CREATE")) {
      return { body: records(["Table String", "Create Table String"], [["t", long]]) };
    }
    const rows = Array.from({ length: 1_001 }, (_, at) => [at]);
    return sql.includes("region_statistics") ? { body: records(["region_id Int64"], rows) } : NOTHING;
  });
  const source = await readSource(send, ["a", "t"], "table");
  expect(textOf(source, "definition")).toHaveLength(SOURCE_CHARACTER_LIMIT);
  expect(source.parts[0]).toHaveProperty("truncated");
  expect(JSON.parse(textOf(source, "regions"))).toHaveLength(1_000);
  expect(source.parts.at(-1)).toMatchObject({
    truncated: { limit: 1_000, reason: "Only the first 1,000 regions were read." },
  });
});

test("an answer without a statement is not one of GreptimeDB", async () => {
  await expect(readSource(scripted(() => NOTHING).send, ["a", "t"], "view")).rejects.toThrow(
    "The answer is not one of GreptimeDB.",
  );
});
