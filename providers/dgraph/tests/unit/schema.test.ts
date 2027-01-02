/** What the package asks about the predicates of a store, and how it reads the answers. */
import { describe, expect, test } from "bun:test";
import { inBrackets, shownName } from "../../src/names";
import { askTrial, readSchema, unknownOf } from "../../src/schema";
import { reading, SCHEMA } from "../helpers/store";

describe("a name", () => {
  test.each(["age", "film/title", "a.b", "1a", "http://example.org/n#x", "şehir", "a(b)", "a,b"])(
    "%s can be asked for",
    (name) => {
      expect(inBrackets(name)).toBe(`<${name}>`);
    },
  );

  test.each(["", "a b", "a>b", "a<b", "a{b", 'a"b', "a\\b", "a|b", "a^b", "a`b", "a\nb", "\ud800", "a\u202eb"])(
    "%j cannot",
    (name) => {
      expect(inBrackets(name)).toBeUndefined();
    },
  );

  test("is shown short, with what would be drawn as nothing written out", () => {
    expect(shownName("x".repeat(65))).toBe(`${"x".repeat(64)}...`);
    expect(shownName("a\u202eb")).toBe("a\\u202eb");
  });
});

describe("the whole schema", () => {
  test("is one question, and leaves out the names of the server's own", async () => {
    const { read, asked } = reading(SCHEMA);
    const { predicates, types } = await readSchema(read);
    expect(asked).toEqual(["schema {}"]);
    expect([...predicates.keys()]).not.toContain("dgraph.type");
    expect(Object.fromEntries(types)).toEqual({ Person: ["name", "age", "friend", "~friend", "gone"], Empty: [] });
    expect(predicates.get("email")).toEqual({
      ...{ name: "email", type: "string", tokenizers: ["hash"], upsert: true, unique: true },
      ...{ isList: false, hasLanguages: false, reverse: false, count: false },
    });
  });

  test("of a user who may read nothing is empty, and a store may have no type", async () => {
    expect((await readSchema(reading({}).read)).predicates.size).toBe(0);
    expect((await readSchema(reading({ schema: SCHEMA.schema }).read)).types.size).toBe(0);
  });

  test.each([
    { schema: 5 },
    { schema: [{}] },
    { schema: [{ predicate: "a" }] },
    { types: [{ name: "T", fields: [5] }] },
  ])("%j is no answer of Dgraph", async (data) => {
    await expect(readSchema(reading(data).read)).rejects.toThrow("The answer is not one of Dgraph.");
  });
});

describe("the names of a text", () => {
  test("are asked for once, and those that are not answered are unknown", async () => {
    const { read, asked } = reading({ schema: [{ predicate: "age" }, { predicate: "film/title" }] });
    expect(await unknownOf(read, ["age", "agee", "film/title", "a b"])).toEqual(["agee"]);
    expect(asked).toEqual(["schema(pred: [<age>, <agee>, <film/title>]) { type }"]);
  });

  test("are all unknown in an empty answer", async () => {
    expect(await unknownOf(reading({}).read, ["a", "b"])).toEqual(["a", "b"]);
  });

  test("are not asked for where there is none that can be", async () => {
    const { read, asked } = reading({});
    expect(await unknownOf(read, [])).toEqual([]);
    expect(await unknownOf(read, ["a b"])).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("are asked for up to 200", async () => {
    const { read, asked } = reading({});
    const names = Array.from({ length: 201 }, (_, at) => `n${at}`);
    expect(await unknownOf(read, names)).toHaveLength(200);
    expect(asked[0]).not.toContain("<n200>");
  });
});

test("the trial reads no node, and is answered with nothing too", async () => {
  const { read, asked } = reading({});
  await askTrial(read);
  expect(asked).toEqual(["schema(pred: dgraph.type) { type }"]);
  await expect(askTrial(reading([]).read)).rejects.toThrow("The answer is not one of Dgraph.");
});
