/** The source of each kind: which parts it has, what the server wrote in them and how a part that cannot be read says so. */
import { describe, expect, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { TdengineError } from "../../src/errors";
import type { Read, WholeAnswer } from "../../src/reads";
import { readSource } from "../../src/source";
import { VERSIONS } from "../helpers/captures";
import { capturedRead } from "../helpers/read";

type Loose = {
  id: string;
  text: string;
  form: string;
  origin: string;
  language: string;
  unavailable?: string;
  truncated?: { limit: number };
};

function scripted(answers: Readonly<Record<string, WholeAnswer["rows"] | WholeAnswer | Error>>): Read {
  return async (sql) => {
    const found = Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
    if (found instanceof Error) throw found;
    return "columns" in found ? (found as WholeAnswer) : { columns: ["sql"], rows: found as WholeAnswer["rows"] };
  };
}

async function partsOf(read: Read, kind: string, name = "s"): Promise<Record<string, Loose>> {
  const { parts } = await readSource(read, ["power", name], kind);
  return Object.fromEntries((parts as unknown as Loose[]).map((part) => [part.id, part]));
}

describe.each(VERSIONS)("TDengine %s", (version) => {
  /** The captures hold no answer with a time of their own, so the state is scripted. */
  const read: Read = (sql, most) =>
    /ins_(?:stables|tables) WHERE.*(?:stable_name|table_name) = '/.test(sql) && sql.startsWith("SELECT *")
      ? Promise.resolve({ columns: ["stable_name", "uid", "comment"], rows: [["meters", "42", null]] })
      : capturedRead(version)(sql, most);

  test("a supertable is its definition, its state and its subtables with their tags", async () => {
    const { definition, state, subtables } = await partsOf(read, "supertable", "meters");
    expect(definition).toMatchObject({ language: "sql", form: "partial", origin: "regenerated" });
    expect(definition!.text).toMatch(
      /^CREATE STABLE `meters` \(`ts` TIMESTAMP.* TAGS \(`groupid` INT.*`location` VARCHAR\(24\)/,
    );
    expect(JSON.parse(state!.text)).toEqual({ stable_name: "meters", subtables: 3 });
    expect(JSON.parse(subtables!.text)).toEqual(
      expect.arrayContaining([
        { subtable: "d1001", tags: { groupid: 2, location: "North.First" } },
        { subtable: "d 1003 x", tags: { groupid: 4, location: "Zürich" } },
      ]),
    );
    expect(subtables!.text.split("\n")).toHaveLength(5);
  });

  test("a subtable is its definition, its tags and its state", async () => {
    const { definition, tags } = await partsOf(read, "subtable", "d1001");
    expect(definition!.text).toStartWith("CREATE TABLE `d1001` USING `meters`");
    expect(JSON.parse(tags!.text)).toEqual([
      { name: "groupid", type: "INT", value: "2" },
      { name: "location", type: expect.stringMatching(/^VARCHAR/), value: "North.First" },
    ]);
  });

  test("a stream and a topic are the statement each was made with", async () => {
    const stream = capturedRead(version);
    const read: Read = (sql, most) =>
      sql.includes("message") ? Promise.resolve({ columns: ["status"], rows: [["Running"]] }) : stream(sql, most);
    const { definition, state } = await partsOf(read, "stream", "s1");
    expect(definition).toMatchObject({ form: "complete", origin: "stored" });
    expect(definition!.text).toContain("create stream power.s1");
    expect(state!.text).toBe('{\n  "status": "Running"\n}');
    const topic = await partsOf(read, "topic", "tp1");
    expect(topic.definition).toMatchObject({ form: "partial", origin: "stored" });
    expect(topic.definition!.text).toContain("select ts, voltage from power.meters");
  });

  test("a table of the server's own has no definition", async () => {
    const answer = await readSource(read, ["information_schema", "ins_tables"], "table");
    expect(answer.parts[0]).toMatchObject({ id: "definition" });
    const part = answer.parts[0] as unknown as Loose;
    expect(part.unavailable ?? part.text).toBeString();
  });
});

describe("a part that cannot be read", () => {
  test("says why, and the others are there", async () => {
    const read = scripted({
      "SHOW CREATE": new TdengineError("permission", "no", 771),
      ins_tables: { columns: ["a", "bytes"], rows: [["9007199254740993", Uint8Array.of(0, 255)]] },
    });
    const { definition, state } = await partsOf(read, "table");
    expect(definition).toEqual({ id: "definition", label: "Definition", unavailable: "no" } as never);
    expect(JSON.parse(state!.text)).toEqual({ a: "9007199254740993", bytes: "00ff" });
  });

  test("is told as gone where the server's tables hold it no longer, and a broken connection ends the call", async () => {
    const { definition, state } = await partsOf(scripted({}), "stream");
    expect([definition!.unavailable, state!.unavailable]).toEqual(
      Array.from({ length: 2 }, () => "The server's own tables no longer hold it: refresh the tree."),
    );
    await expect(partsOf(scripted({ SHOW: new TdengineError("connection", "cut") }), "table")).rejects.toThrow("cut");
    expect((await partsOf(scripted({ SHOW: [["t", ""]] }), "table")).definition!.unavailable).toBe(
      "The server keeps no definition of its own tables.",
    );
  });
});

describe("a long source", () => {
  test("is cut at the contract's bound and says so", async () => {
    const { definition } = await partsOf(scripted({ SHOW: [["t", "x".repeat(SOURCE_CHARACTER_LIMIT + 1)]] }), "table");
    expect(definition!.text).toHaveLength(SOURCE_CHARACTER_LIMIT);
    expect(definition!.truncated?.limit).toBe(SOURCE_CHARACTER_LIMIT);
  });

  test("of many small tags is not indented where that would pass the bound", async () => {
    const tag = ["a", "b", "c"];
    const count = Math.floor(SOURCE_CHARACTER_LIMIT / 50);
    const { tags } = await partsOf(scripted({ ins_tags: Array.from({ length: count }, () => tag) }), "subtable");
    expect(tags!.text.includes("\n")).toBe(false);
    expect(JSON.parse(tags!.text)).toHaveLength(count);
    const few = await partsOf(scripted({ ins_tags: [tag, ['q"{', null, "[],:"]] }), "subtable");
    expect(few.tags!.text).toBe(
      JSON.stringify(
        [
          { name: "a", type: "b", value: "c" },
          { name: 'q"{', type: null, value: "[],:" },
        ],
        null,
        2,
      ),
    );
  });

  test("of more subtables than are read says how many there are", async () => {
    const described = {
      columns: [],
      rows: [
        ["ts", "TIMESTAMP", 8, ""],
        ["__proto__", "INT", 4, "TAG"],
      ],
    };
    const of = (count: number) =>
      partsOf(
        scripted({ DESCRIBE: described, "SELECT TAGS": Array.from({ length: count }, (_, at) => [`t${at}`, at]) }),
        "supertable",
      );
    const all = (await of(1_000)).subtables!;
    expect(all.truncated).toBeUndefined();
    // A tag called like a member of every object is a tag like another.
    expect(all.text.split("\n")[1]).toBe('{"subtable":"t0","tags":{"__proto__":0}},');
    const cut = (await of(1_001)).subtables!;
    expect(cut.truncated?.limit).toBe(1_000);
    expect(JSON.parse(cut.text)).toHaveLength(1_000);
    expect((await of(0)).subtables!.text).toBe("[]");
  });
});
