/** The bound before a parse, and the forms an answer has. */
import { describe, expect, test } from "bun:test";
import { countedOf, listOf, objectsOf, refusesParse, textsIn } from "../../src/answer";

const NONE = "not one of VictoriaLogs";

describe("what a parse may cost", () => {
  test("a million parts and 32 levels are parsed, and one more is not", () => {
    expect(refusesParse(`[${"0,".repeat(999_999)}0]`)).toBeNull();
    expect(refusesParse(`[${"0,".repeat(1_000_000)}0]`)).toBe("parts");
    expect(refusesParse(`${"[".repeat(32)}${"]".repeat(32)}`)).toBeNull();
    expect(refusesParse("[".repeat(33))).toBe("depth");
  });

  test("the lines of an answer count together, and each begins at no depth", () => {
    expect(refusesParse('{"a":"b"}\n'.repeat(100_000))).toBeNull();
    expect(refusesParse('{"a":"b"}\n'.repeat(1_000_001))).toBe("parts");
  });

  test("a line of a log counts for nothing, whatever stands in it", () => {
    expect(refusesParse(JSON.stringify({ a: '"[{,\\'.repeat(100_000) }))).toBeNull();
    expect(refusesParse('"never closed')).toBeNull();
  });
});

test("a list is a list, and its objects are objects", () => {
  expect(listOf([1])).toEqual([1]);
  for (const other of [undefined, null, "x", 1, {}, true]) expect(() => listOf(other)).toThrow(NONE);
  expect(objectsOf([{}])).toEqual([{}]);
  for (const other of [[{}, null], [[]], undefined]) expect(() => objectsOf(other)).toThrow(NONE);
});

test("the fields of a line are texts, whatever they are called", () => {
  const line = JSON.parse('{"b":"1","__proto__":"p","constructor":"c"}') as unknown;
  expect([...textsIn(line)]).toEqual([
    ["b", "1"],
    ["__proto__", "p"],
    ["constructor", "c"],
  ]);
  for (const other of [undefined, null, [], { a: 1 }, { a: null }, { a: {} }])
    expect(() => textsIn(other)).toThrow(NONE);
});

test("a list of names holds each with its lines, and the empty one stands for none", () => {
  const values = [
    { value: "b", hits: 2 },
    { value: "", hits: 9 },
    { value: "a", hits: 0 },
  ];
  expect(countedOf({ values })).toEqual([values[0]!, values[2]!]);
  expect(countedOf({ values: [] })).toEqual([]);
  for (const other of [
    undefined,
    {},
    { values: null },
    { values: [{ value: "a" }] },
    { values: [{ value: 1, hits: 1 }] },
  ])
    expect(() => countedOf(other)).toThrow(NONE);
});
