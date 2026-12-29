/** An object's source: its parts over what each version was captured to answer, their bounds and their refusals. */
import { describe, expect, test } from "bun:test";
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import type { Send } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import type { Kind } from "../../src/objects";
import { readSource } from "../../src/source";
import { captured, scripted, VERSIONS } from "../helpers/captures";

const replay =
  (version: string): Send =>
  async ({ sql = "" }) => ({ body: JSON.parse(captured(version, sql).text), bytes: 1 });

const textOf = (part: ObjectSourcePart | undefined): string => (part !== undefined && "text" in part ? part.text : "");
async function partsOf(send: Send, name: string, kind: Kind) {
  const { path, kind: answered, parts } = await readSource(send, [name], kind);
  expect([path, answered]).toEqual([[name], kind]);
  return Object.fromEntries(parts.map((part) => [part.id, part]));
}

describe.each(VERSIONS)("QuestDB %s", (version) => {
  test("a table: its statement, its state and its partitions", async () => {
    const { definition, state, partitions } = await partsOf(replay(version), "trades", "table");
    expect(definition).toMatchObject({ language: "sql", form: "partial", origin: "regenerated" });
    expect(textOf(definition)).toStartWith("CREATE TABLE 'trades' (");
    const stated = JSON.parse(textOf(state)) as object;
    expect(stated).toMatchObject({
      ...{ designatedTimestamp: "timestamp", partitionBy: "DAY", walEnabled: true, dedup: true },
      wal: { writerTxn: "1", sequencerTxn: "1" },
      upsertKeys: ["symbol", "timestamp"],
      symbols: [
        { name: "symbol", symbolCapacity: 256 },
        { name: "side", symbolCapacity: 256 },
      ],
    });
    expect(Object.keys(stated)).not.toContain("ttlValue");
    expect(textOf(state)).toContain('\n  "partitionBy"');
    expect(JSON.parse(textOf(partitions))).toHaveLength(7);
    expect(textOf(partitions).split("\n")).toHaveLength(9);
  });

  test.each([
    ["btc", "view", ["definition", "state"], { view_status: "valid" }],
    ["broken", "view", ["definition", "state"], { view_status: "invalid" }],
    [
      "trades_1h",
      "materialized_view",
      ["definition", "state", "partitions"],
      { base_table_name: "trades", refresh_type: "immediate", view_status: "valid", partitionBy: "WEEK" },
    ],
    ...(version === "10.4.0"
      ? ([["lv", "live_view", ["definition", "state", "partitions"], { base_table_name: "trades" }]] as const)
      : []),
  ] as const)("%s, a %s", async (name, kind, ids, stated) => {
    const parts = await partsOf(replay(version), name, kind);
    expect(Object.keys(parts)).toEqual([...ids]);
    expect(parts.definition).toMatchObject({ form: "complete" });
    expect(JSON.parse(textOf(parts.state))).toMatchObject(stated);
    if (kind === "view") expect(textOf(parts.state)).not.toContain("wal");
  });
});

const TABLE = { columns: ["table_name", "walEnabled", "ttlValue", "ttlUnit"], rows: [["t", false, 12, "WEEK"]] };
const answers =
  (more: Readonly<Record<string, { columns: readonly string[]; rows: readonly (readonly unknown[])[] }>>) =>
  (sql: string) => {
    const found = Object.entries(more).find(([part]) => sql.includes(part));
    if (found !== undefined) return found[1];
    if (sql.startsWith("SHOW CREATE")) return { columns: ["ddl"], rows: [["CREATE TABLE t"]] };
    return sql.includes("FROM tables()") ? TABLE : { columns: ["name"], rows: [] };
  };

test("a time to live is stated where there is one, and a table without partitions has none", async () => {
  const { state, partitions } = await partsOf(scripted(answers({})).send, "t", "table");
  expect(JSON.parse(textOf(state))).toEqual({ walEnabled: false, ttlValue: 12, ttlUnit: "WEEK" });
  expect(textOf(partitions)).toBe("[]");
});

test("each part is within the bound of a source, and only the first partitions are read", async () => {
  const long = "x".repeat(1_200_000);
  const { send } = scripted(
    answers({
      "SHOW CREATE": { columns: ["ddl"], rows: [[long]] },
      "table_columns(": {
        columns: ["column", "type", "symbolCapacity"],
        rows: Array.from({ length: 9_000 }, (_, at) => [`${at}${"c".repeat(60)}`, "SYMBOL", 1]),
      },
      "table_partitions(": { columns: ["name"], rows: Array.from({ length: 1_001 }, (_, at) => [`p${at}`]) },
    }),
  );
  const { definition, state, partitions } = await partsOf(send, "t", "table");
  expect(textOf(definition).length).toBeLessThanOrEqual(1_000_000);
  expect(definition).toHaveProperty("truncated");
  // Within the bound as it is, and over it once it is indented, so it stays on one line.
  expect(textOf(state)).not.toContain("\n");
  expect(textOf(state).length).toBeLessThanOrEqual(1_000_000);
  expect(partitions).toMatchObject({
    truncated: { limit: 1_000, reason: "Only the first 1,000 partitions were read." },
  });
  expect(JSON.parse(textOf(partitions))).toHaveLength(1_000);
});

test("a part the server refuses says so in its place, and a table that is gone or a lost connection is the answer", async () => {
  const failing =
    (part: string, error: Error): Send =>
    async (request) => {
      if (request.sql?.includes(part) === true) throw error;
      return scripted(answers({})).send(request);
    };
  const refused = new QuestdbError("query", "It is locked.", { status: 400 });
  for (const [part, id] of [
    ["SHOW CREATE", "definition"],
    ["table_columns", "state"],
    ["table_partitions", "partitions"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    const parts = await partsOf(failing(part, refused), "t", "table");
    expect(Object.values(parts).filter((each) => "unavailable" in each)).toEqual([
      { id, label: `${id[0]?.toUpperCase()}${id.slice(1)}`, unavailable: "It is locked." },
    ]);
  }
  const lost = new QuestdbError("connection", "Gone.");
  await expect(readSource(failing("SHOW CREATE", lost), ["t"], "table")).rejects.toBe(lost);
  const { send } = scripted(answers({ "FROM tables()": { columns: ["table_name"], rows: [] } }));
  await expect(readSource(send, ["t"], "table")).rejects.toThrow("This server has no table or view of this name.");
  const odd = scripted(answers({ "SHOW CREATE": { columns: ["ddl"], rows: [] } }));
  await expect(readSource(odd.send, ["t"], "table")).rejects.toThrow("The answer is not one of QuestDB");
  await expect(readSource(send, ["a'b"], "table")).rejects.toThrow("is not a name QuestDB can have");
});
