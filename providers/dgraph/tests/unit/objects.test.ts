/** The tree: the three kinds, in the order of their names, and what each object says of itself. */
import { describe, expect, test } from "bun:test";
import { countObjects, describeObject, describeObjects, listObjects } from "../../src/objects";
import { reading, SCHEMA } from "../helpers/store";

const { read } = reading(SCHEMA);
const column = (name: string, type: string) => ({ name, type, nullable: true, isPrimary: false });
const ID = { name: "uid", type: "uid", nullable: false, isPrimary: true };

test("each kind is counted and listed from one answer, by code point", async () => {
  const { read: counted, asked } = reading(SCHEMA);
  expect(await countObjects(counted)).toEqual({ type: { count: 2 }, predicate: { count: 6 }, edge: { count: 2 } });
  expect(asked).toHaveLength(1);
  const names = async (kind: "type" | "predicate" | "edge") => (await listObjects(read, kind)).map(({ name }) => name);
  expect(await names("type")).toEqual(["Empty", "Person"]);
  expect(await names("predicate")).toEqual(["age", "email", "name", "nick", "\uff5a", "\u{1f600}"]);
  expect(await listObjects(read, "edge")).toEqual([
    { path: ["boss"], name: "boss", kind: "edge" },
    { path: ["friend"], name: "friend", kind: "edge" },
  ]);
});

test("more than 10,000 of a kind are not listed", async () => {
  const many = Array.from({ length: 10_001 }, (_, at) => ({ predicate: `p${at}`, type: "int" }));
  await expect(listObjects(reading({ schema: many }).read, "predicate")).rejects.toThrow(
    "This store has more than 10,000 predicates, more than the tree lists.",
  );
  expect(await listObjects(reading({ schema: many }).read, "type")).toEqual([]);
  // The other kinds keep their number.
  expect(await countObjects(reading({ schema: many }).read)).toEqual({
    type: { count: 0 },
    predicate: { unavailable: "This store has more than 10,000 predicates, more than the tree lists." },
    edge: { count: 0 },
  });
});

describe("what an object says of itself", () => {
  test("a type has its fields, one from the other end of an edge and one nobody may read", async () => {
    expect(await describeObject(read, ["Person"], "type")).toEqual({
      path: ["Person"],
      columns: [
        ID,
        column("name", "string @lang"),
        column("age", "int"),
        column("friend", "[uid]"),
        column("~friend", "[uid]"),
        column("gone", "not readable or not declared"),
      ],
      indexes: [
        { name: "name (term)", columns: ["name"], unique: false },
        { name: "name (exact)", columns: ["name"], unique: false },
        { name: "friend @reverse", columns: ["friend"], unique: false },
        { name: "friend @count", columns: ["friend"], unique: false },
      ],
      foreignKeys: [],
    });
  });

  test("a predicate and an edge have themselves", async () => {
    expect(await describeObject(read, ["email"], "predicate")).toMatchObject({
      columns: [column("email", "string")],
      indexes: [
        { name: "email (hash)", unique: false },
        { name: "email @upsert", unique: false },
        { name: "email @unique", unique: true },
      ],
    });
    expect((await describeObject(read, ["nick"], "predicate")).columns).toEqual([column("nick", "[string]")]);
    expect((await describeObject(read, ["boss"], "edge")).columns).toEqual([column("boss", "uid")]);
  });

  test("one that is gone, or is of another kind, is not there", async () => {
    for (const [name, kind] of [
      ["nope", "type"],
      ["nope", "edge"],
      ["age", "edge"],
      ["friend", "predicate"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its object.
      await expect(describeObject(read, [name], kind)).rejects.toThrow("Dgraph does not have this object");
    }
    await expect(describeObject(read, ["a", "b"], "type")).rejects.toThrow("by its name alone. Nothing was sent.");
  });

  test("all of a kind are described from one answer, up to the limit", async () => {
    const { read: once, asked } = reading(SCHEMA);
    const all = await describeObjects(once, "predicate", 2);
    expect(all.details.map(({ path }) => path)).toEqual([["age"], ["email"]]);
    expect(all.truncated).toEqual({ limit: 2, reason: "The first 2 predicates by name are described." });
    expect(asked).toHaveLength(1);
    expect(await describeObjects(read, "type")).not.toHaveProperty("truncated");
  });
});
