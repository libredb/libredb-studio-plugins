/** An object's source: its statement with the name quoted, and what its shards and partitions are. */
import { describe, expect, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { CratedbError } from "../../src/errors";
import { asIdentifier } from "../../src/names";
import { readSource } from "../../src/source";
import { scripted } from "../helpers/captures";

const PARTITION = ["partition_ident text", "values object", "closed boolean", "number_of_shards integer"];

/** A table with `partitions` partitions, and as many shards as `shards`. */
const tableOf = (definition: string, partitions = 0, shards = 1) =>
  scripted((sql) => {
    if (sql.startsWith("SHOW")) return [["SHOW CREATE TABLE text"], [[definition]]];
    if (sql.includes("sys.shards")) return [["rows bigint", "bytes bigint", "shards bigint"], [[3, 100, shards]]];
    return [PARTITION, Array.from({ length: partitions }, (_, at) => [`p${at}`, { d: String(at) }, false, 2])];
  });

test("a name is quoted, and a quote in it is doubled", () => {
  expect(["a", 'a"b', "select", '"; drop table t'].map(asIdentifier)).toEqual([
    ...['"a"', '"a""b"', '"select"', '"""; drop table t"'],
  ]);
});

describe("of a table", () => {
  test("is its statement, its storage and its partitions", async () => {
    const { send, asked } = tableOf("CREATE TABLE x", 2);
    const { parts } = await readSource(send, ["a'b", 'c"d'], "table");
    expect(asked[0]).toEqual([`SHOW CREATE TABLE "a'b"."c""d"`, undefined]);
    expect(asked.slice(1).map(([, args]) => args)).toEqual([
      ["a'b", 'c"d'],
      ["a'b", 'c"d'],
    ]);
    expect(parts).toMatchObject([
      { id: "definition", text: "CREATE TABLE x", language: "sql", form: "complete", origin: "regenerated" },
      { id: "storage", language: "json", form: "partial", origin: "rendered" },
      { id: "partitions", language: "json" },
    ]);
    const texts = parts.map((part) => ("text" in part ? part.text : ""));
    expect(JSON.parse(texts[1] ?? "")).toEqual({ rows: 3, bytes: 100, shards: 1 });
    expect(texts[2]?.split("\n")).toHaveLength(4);
    expect(JSON.parse(texts[2] ?? "")).toHaveLength(2);
  });

  test("without a shard or a partition is its statement alone", async () => {
    const { parts } = await readSource(tableOf("CREATE TABLE x", 0, 0).send, ["doc", "a"], "table");
    expect(parts.map(({ id }) => id)).toEqual(["definition"]);
  });

  test("of more than 1,000 partitions says so, and a text past the bound is cut", async () => {
    const { parts } = await readSource(
      tableOf("x".repeat(SOURCE_CHARACTER_LIMIT + 1), 1_001).send,
      ["doc", "a"],
      "table",
    );
    expect(parts[0]).toHaveProperty("truncated");
    expect(parts[2]).toMatchObject({
      truncated: { limit: 1_000, reason: "Only the first 1,000 partitions were read." },
    });
  });
});

test("of a view is the query the server keeps, with the name as an argument", async () => {
  const { send, asked } = scripted(() => [["text text"], [["SELECT 1"]]]);
  const { parts } = await readSource(send, ["doc", 'v"w'], "view");
  expect(parts).toEqual([
    { id: "definition", label: "Definition", text: "SELECT 1", language: "sql", form: "partial", origin: "stored" },
  ]);
  expect(asked.map(([, args]) => args)).toEqual([["doc", 'v"w']]);
  await expect(readSource(scripted(() => [["text text"], []]).send, ["doc", "v"], "view")).rejects.toThrow(
    "The server has no view of this name, or this user has no right to it.",
  );
});

describe("what the server refuses", () => {
  const failing = (pattern: RegExp, error: Error): Send => {
    const { send } = tableOf("CREATE TABLE x");
    return (request) => (pattern.test(request.sql) ? Promise.reject(error) : send(request));
  };
  const path = ["doc", "a"];

  test("is said in the place of the statement, and the rest is there", async () => {
    const refused = new CratedbError("query", "It is closed.", { status: 400, code: 4007 });
    const { parts } = await readSource(failing(/^SHOW/, refused), path, "table");
    expect(parts.map((part) => ("unavailable" in part ? part.unavailable : part.id))).toEqual([
      "It is closed.",
      "storage",
    ]);
  });

  test("of the shards leaves them out where this user may not see them, and is told otherwise", async () => {
    const unseen = new CratedbError("query", "unknown", { status: 404, code: 4045 });
    expect((await readSource(failing(/sys\.shards/, unseen), path, "table")).parts).toHaveLength(1);
    const broken = new CratedbError("database", "It failed.", { status: 500, code: 5000 });
    await expect(readSource(failing(/sys\.shards/, broken), path, "table")).rejects.toBe(broken);
    await expect(readSource(failing(/^SHOW/, broken), path, "table")).rejects.toBe(broken);
  });
});
