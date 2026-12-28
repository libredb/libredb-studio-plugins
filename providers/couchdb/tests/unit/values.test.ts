/** A member of a document as a cell: that no digit of a number is lost, and that an odd value stays readable. */
import { describe, expect, test } from "bun:test";
import { memberOf } from "../../src/answer";
import { cellsOf } from "../../src/rows";
import { cellOf } from "../../src/values";
import { captured, VERSIONS } from "../helpers/captures";
import { answerOf } from "../helpers/scripted";

const cell = (text: string) => cellOf(answerOf(`{"v":${text}}`).body as never) as { value: { v: unknown } };
const member = (text: string) => cellOf(memberOf(answerOf(`{"v":${text}}`).body, "v"));

describe("a member", () => {
  test.each([
    ["1", 1],
    ["9007199254740992", "9007199254740992"],
    ["9007199254740993", "9007199254740993"],
    ["-9223372036854775808", "-9223372036854775808"],
    ["123456789012345678901234567890", "123456789012345678901234567890"],
    ["1.5e-10", 1.5e-10],
    ["true", true],
    ["null", null],
    ['"9007199254740993"', "9007199254740993"],
    ["[1,[2,{}]]", [1, [2, {}]]],
  ])("%s", (text, value) => {
    expect(member(text)).toEqual({ value });
  });

  test("a list or an object that holds a long integer keeps its own text", () => {
    const text = '{"big":9007199254740993,"l":[1,12345678901234567890],"s":"9007199254740993"}';
    expect(member(text)).toEqual({
      value: { big: "9007199254740993", l: [1, "12345678901234567890"], s: "9007199254740993" },
      text,
    });
  });

  test("one named like a member every object has stays the document's own", () => {
    const { value } = cell('{"constructor":1,"__proto__":{"big":9007199254740993}}');
    expect(JSON.stringify(value)).toBe('{"v":{"constructor":1,"__proto__":{"big":"9007199254740993"}}}');
  });
});

test("a member that is not there is no cell, also one every object has", () => {
  expect(cellsOf([{ a: 1 }, { constructor: "own" }], ["a", "constructor"], 0, [])).toEqual([
    [1, undefined],
    [undefined, "own"],
  ]);
});

test.each(VERSIONS)("the documents of CouchDB %s keep every integer", (version) => {
  const body = '{"selector":{},"limit":500}';
  const { docs } = captured(version, "POST /types/_find", body).body as { docs: Record<string, unknown>[] };
  const [n] = docs.filter(({ _id }) => _id === "n") as [Record<string, unknown>];
  const names = ["int", "big", "neg", "huge", "dec", "one", "small"];
  expect(cellsOf([n], names, 0, [])).toEqual([
    [1, "9007199254740993", "-9223372036854775808", "123456789012345678901234567890", 1.1, 1, 1.5e-10],
  ]);
});
