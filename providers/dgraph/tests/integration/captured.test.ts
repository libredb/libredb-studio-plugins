/**
 * Every call Studio makes, over the answers two versions of Dgraph gave to them (tests/live/captures.ts). What both
 * versions answer alike is written here once.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { capturedAnswers, capturedOf, VERSIONS } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { fakeServer } from "../helpers/fake-server";
import { openContext, type Read } from "../helpers/served";

type Answers = Awaited<ReturnType<typeof everyCall>>;

test("both tested versions were captured", () => {
  expect(VERSIONS).toEqual(["24.1.9", "25.5.2"]);
  for (const version of VERSIONS) expect(capturedOf(version).length).toBeGreaterThan(25);
});

describe.each(VERSIONS)("Dgraph %s", (version) => {
  let all: Answers;
  beforeAll(async () => {
    const server = await fakeServer(capturedAnswers(version));
    try {
      all = await everyCall(openContext(server.port));
    } finally {
      await server.close();
    }
  });
  const answer = (name: keyof Answers["answers"]): Read => {
    const read = all.answers[name];
    if (typeof read !== "object") throw new Error(`${name} answered ${read}`);
    return read;
  };
  const rows = (name: keyof Answers["answers"]) => answer(name).rows;

  test("says its version, and gives no caution", () => {
    expect(all.description).toBe(`Dgraph v${version}`);
    expect(all.cautions).toEqual([]);
    expect(all.panel).toMatchObject({ overview: { version: `v${version}`, tableCount: 3 } });
  });

  test("fills the tree", () => {
    expect(all.counts).toEqual({ counts: { type: { count: 3 }, predicate: { count: 14 }, edge: { count: 3 } } });
    const { details } = all.described as unknown as {
      details: { path: string[]; columns: { name: string; type: string }[] }[];
    };
    expect(details.map(({ path }) => path[0])).toEqual(["Person", "User", "film/Show"]);
    expect(details[0]?.columns.map(({ name, type }) => [name, type])).toEqual([
      ["uid", "uid"],
      ["name", "string @lang"],
      ["age", "int"],
      ["email", "string"],
      ["height", "float"],
      ["worth", "bigfloat"],
      ["big", "int"],
      ["born", "datetime"],
      ["alive", "bool"],
      ["nick", "[string]"],
      ["place", "geo"],
      ["secret", "password"],
      ["friend", "[uid]"],
      ["boss", "uid"],
    ]);
    expect(details[2]?.columns.at(-1)).toMatchObject({ name: "~friend", type: "[uid]" });
  });

  test("answers a click with every field but a password", () => {
    expect(rows("click").map(({ uid, name }) => [uid, name])).toEqual([
      ["0x10", "Ada"],
      ["0x11", "Bob"],
      ["0x12", "\u015eule"],
    ]);
    expect(Object.keys(rows("click")[0] ?? {})).not.toContain("secret");
    expect(rows("edge")[0]?.friend).toEqual([{ uid: "0x11" }, { uid: "0x12" }]);
    expect(rows("count")).toEqual([{ count: 3 }]);
  });

  test("answers each kind of value as it was written", () => {
    const { nick, worth, ...row } = rows("values")[0] ?? {};
    expect(row).toEqual({
      ...{ uid: "0x10", name: "Ada", "name@tr": "Ada in Turkish", age: 36, height: 1.7, big: "9007199254740993" },
      ...{ born: "1990-12-10T09:30:00Z", alive: true, place: { type: "Point", coordinates: [28.97, 41.01] } },
    });
    expect((nick as string[]).toSorted()).toEqual(["A", "Countess"]);
    expect(String(worth).replaceAll(/\D/g, "")).toStartWith("12345678901234567890123456789");
  });

  test("answers the forms of the language as rows", () => {
    expect(rows("blocks")).toEqual([
      { block: "old", name: "Bob" },
      { block: "old", name: "\u015eule" },
      { block: "all", "film/title": "A film" },
    ]);
    expect(rows("facets")[0]).toMatchObject({ name: "Ada", "name|origin": "made up" });
    expect(rows("groups")).toEqual([
      { age: 36, count: 1 },
      { age: 42, count: 2 },
    ]);
    expect(rows("normalized").map(({ f }) => f)).toEqual(["Bob", "\u015eule"]);
    expect(rows("recursed")).toHaveLength(1);
    expect(
      rows("path")
        .map(({ block }) => block)
        .toSorted(),
    ).toEqual(["_path_", "q", "q"]);
    expect(rows("variables")).toEqual([{ "avg(val(a))": 40 }, { "max(val(a))": 42 }]);
    expect(rows("schema").map(({ predicate }) => predicate)).toEqual(["friend", "name"]);
  });

  test("warns of a name nobody declared, and refuses one name with two values", () => {
    expect(answer("unknown")).toMatchObject({ rows: [] });
    expect(answer("unknown").warnings[0]).toStartWith("Dgraph knows no predicates agee, nope for this user.");
    expect(all.answers.twice).toStartWith('The answer holds the name "name" twice in one node, with two values.');
  });

  test("tells where a fault is, and takes no text that writes", () => {
    expect(all.faults.syntax).toEqual({
      kind: "query",
      message: "Line 3, column 10: Unrecognized character in lexText: U+0029 ')'.",
      position: 35,
    });
    expect(all.faults.function).toEqual({
      kind: "query",
      message: "Line 2, column 9: Function name: foo is not valid.",
      position: 11,
    });
    expect(all.faults.index).toMatchObject({ kind: "query", message: "Predicate height is not indexed." });
    expect(all.faults.order).toMatchObject({ kind: "query", message: "Cannot sort by unknown attribute nobody." });
    for (const fault of ["repeated", "unused", "undefined"] as const) {
      expect(all.faults[fault]).toMatchObject({ kind: "query" });
    }
    expect(all.faults.write).toMatchObject({ kind: "query" });
  });
});
