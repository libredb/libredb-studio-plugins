/** An element read as the members of a row: each value with all its digits, and no value lost to another. */
import { describe, expect, test } from "bun:test";
import { rowOf as filteredRowOf } from "../../src/members";

/** A row of an answer whose texts hold no credential. */
const rowOf = (text: string, counts: readonly string[]) => filteredRowOf(text, counts, (said) => said);

/** The values of `text` by their names, as the cells show them. */
const cells = (text: string) => rowOf(text, []).members.map(({ name, value }) => [name, value]);

test("a value is a cell, and a list or an object is one cell", () => {
  expect(
    cells('{"uid":"0x1","n\\u00e9":"a\\"b","age":36,"alive":false,"none":null,"nick":["B","A"],"boss":{"uid":"0x2"}}'),
  ).toEqual([
    ["uid", "0x1"],
    ["né", 'a"b'],
    ["age", 36],
    ["alive", false],
    ["none", null],
    ["nick", ["B", "A"]],
    ["boss", { uid: "0x2" }],
  ]);
  expect(cells("{}")).toEqual([]);
  expect(cells('{"__proto__":{"a":1},"constructor":2}').map(([name]) => name)).toEqual(["__proto__", "constructor"]);
  expect(cells('{ "a" : 1 , "b" : [ 1 , 2 ] }')).toEqual([
    ["a", 1],
    ["b", [1, 2]],
  ]);
});

test("a number a double would change is the text of its digits, and its document keeps its own text", () => {
  const { members } = rowOf(
    '{"big":9223372036854775807,"worth":1.23456789012345678901234567890123456789e+29,"h":0.100000,"scores":[3,9007199254740993],"vec":[1E+00,2.5E+00]}',
    [],
  );
  expect(members.map(({ name, value, text }) => [name, value, text])).toEqual([
    ["big", "9223372036854775807", undefined],
    ["worth", "1.23456789012345678901234567890123456789e+29", undefined],
    ["h", 0.1, undefined],
    ["scores", [3, "9007199254740993"], "[3,9007199254740993]"],
    ["vec", [1, 2.5], undefined],
  ]);
});

describe("one name twice in a node", () => {
  test("is one value where both are the same", () => {
    expect(cells('{"name":"Ada","age":1,"name":"Ada"}')).toEqual([
      ["name", "Ada"],
      ["age", 1],
    ]);
    expect(cells('{"friend":[{"name":"Ada","name":"Ada"}]}')).toEqual([["friend", [{ name: "Ada" }]]]);
  });

  test.each([
    '{"name":36,"name":"Ada"}',
    '{"x":1,"friend":[{"uid":"0x1"},{"name":"A","n\\u0061me":"B"}]}',
    '{"friend":[{"boss":{"name":[1],"name":[1,2]}}]}',
  ])("is refused with two values, since one would be lost: %s", (text) => {
    expect(() => rowOf(text, [])).toThrow(
      'The answer holds the name "name" twice in one node, with two values. Give one of them another name with an alias.',
    );
  });

  test("the same name in two nodes is none", () => {
    expect(
      cells('{"name":"A","boss":{"name":"B","boss":{"name":"C"}},"friend":[{"name":"D"},{"name":"E"}]}'),
    ).toHaveLength(3);
  });

  test("the sentence shows a name of any length and of any sign on one line", () => {
    const refusalOf = (name: string): string => {
      try {
        rowOf(`{"${name}":1,"${name}":2}`, []);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("It was not refused");
    };
    expect(refusalOf("n".repeat(300))).toContain(`"${"n".repeat(100)}..."`);
    expect(refusalOf("a\\u202eb")).toContain('"a\\u202eb"');
  });
});

test("a list of exactly a thousand nodes is told, and a list of as many values is not", () => {
  const nodes = (count: number) => JSON.stringify(Array.from({ length: count }, (_, at) => ({ uid: `0x${at}` })));
  expect(rowOf(`{"friend":${nodes(1_000)}}`, []).hasThousand).toBe(true);
  expect(rowOf(`{"friend":[{"pal":${nodes(1_000)}}]}`, []).hasThousand).toBe(true);
  expect(rowOf(`{"friend":${nodes(999)}}`, []).hasThousand).toBe(false);
  expect(rowOf(`{"friend":${nodes(1_001)}}`, []).hasThousand).toBe(false);
  expect(rowOf(`{"vec":${JSON.stringify(Array(1_000).fill(1))}}`, []).hasThousand).toBe(false);
});

test("a thousand is a count only under a name the text counts by, and alone in its object", () => {
  const told = (text: string, ...counts: readonly string[]) => rowOf(text, counts).hasThousand;
  expect(told('{"count":1000}', "count")).toBe(true);
  expect(told('{"friend":[{"stock":1},{"total":1000}]}', "count", "total")).toBe(true);
  expect(told('{"total":999}', "total")).toBe(false);
  expect(told('{"price":1000}', "count")).toBe(false);
  expect(told('{"count":1000}')).toBe(false);
  expect(told('{"name":"a","item":[{"stock":1000}]}', "count")).toBe(false);
  // A group says how many nodes it has beside what they have in common.
  expect(told('{"@groupby":[{"age":5,"count":1000}]}', "count")).toBe(false);
});

test("lists and objects of too many parts stay their text", () => {
  const text = `[${"{},".repeat(400_000)}{}]`;
  const { members } = rowOf(`{"uid":"0x1","friend":${text},"boss":{"uid":"0x2"}}`, []);
  expect(members.map(({ value, isText }) => [typeof value, isText])).toEqual([
    ["string", false],
    ["string", true],
    ["string", true],
  ]);
  expect(members[1]?.value).toBe(text);
});

test.each(["1", '"a"', "[]", "null", '{"a":}', '{"a"}', '{"a":1', '{"a":1 2}', '{"a":1,}'])(
  "an element that is no node is none of Dgraph's: %s",
  (text) => {
    expect(() => rowOf(text, [])).toThrow("not one of Dgraph");
  },
);
