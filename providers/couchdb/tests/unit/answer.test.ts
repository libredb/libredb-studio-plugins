/** What an answer's text becomes: every digit kept, and a value nested too deep read as its text. */
import { describe, expect, test } from "bun:test";
import {
  figureOf,
  isObject,
  MAX_DEPTH,
  MAX_PARTS,
  memberOf,
  parseExact,
  parseLiteral,
  shallow,
} from "../../src/answer";

const nested = (levels: number, inside = "") => `${"[".repeat(levels)}${inside}${"]".repeat(levels)}`;

describe("a value below the deepest level read", () => {
  test("becomes the text of its own characters, and what stands beside it is read", () => {
    expect(shallow(nested(MAX_DEPTH))).toEqual({ text: nested(MAX_DEPTH), cut: false });
    const deep = `{"a":${nested(MAX_DEPTH + 2, '"]\\"["')},"b":[1],"c":${nested(MAX_DEPTH, "{}")}}`;
    const read = shallow(deep);
    expect(read?.cut).toBe(true);
    const { a: first, b } = JSON.parse(read?.text ?? "") as { a: unknown; b: unknown };
    expect(b).toEqual([1]);
    let a = first;
    for (let level = 1; level < MAX_DEPTH; level += 1) [a] = a as unknown[];
    expect(a).toBe(nested(3, '"]\\"["'));
  });

  test("each is replaced by itself where one list holds several", () => {
    const text = nested(MAX_DEPTH, '{"x":1},{"y":[2]},3');
    const read = shallow(text)?.text ?? "";
    expect(read).toBe(nested(MAX_DEPTH, '"{\\"x\\":1}","{\\"y\\":[2]}",3'));
  });

  test("a text that ends inside one is no JSON", () => {
    for (const text of ["[".repeat(200_000), `${"[".repeat(300)}"`, `${"[".repeat(300)}${"]".repeat(199)}`]) {
      expect(() => parseExact(shallow(text)?.text ?? "")).toThrow(SyntaxError);
    }
  });
});

test("a text of too many parts is not read", () => {
  expect(shallow(`[${"0,".repeat(MAX_PARTS - 1)}0]`)?.cut).toBe(false);
  expect(shallow(`[${"0,".repeat(MAX_PARTS)}0]`)).toBeUndefined();
  // Brackets and commas inside a text are none.
  expect(shallow(JSON.stringify("[,".repeat(MAX_PARTS)))?.cut).toBe(false);
});

describe("numbers", () => {
  test.each(["9007199254740993", "-9223372036854775808", "1e400", "0.1000000000000000055511151231257827"])(
    "%s keeps its digits",
    (literal) => {
      expect(JSON.stringify(parseExact(`{"n":[${literal}]}`))).toBe(`{"n":[${literal}]}`);
      expect(isObject(parseExact(literal))).toBe(false);
    },
  );

  test.each(["1", "-1.5", "1.10", "1.0e21", "1e+21", "1.7976931348623157e308", "9007199254740991"])(
    "%s is a number",
    (literal) => {
      expect(parseExact(literal)).toBe(Number(literal));
    },
  );

  test("a request's are sent as they are written", () => {
    const text = '{"a":1.10,"b":[9007199254740993,1E3,-0],"__proto__":{"c":1.0}}';
    expect(JSON.stringify(parseLiteral(text))).toBe(text);
  });

  test("a figure is a number, whatever kept it", () => {
    expect(figureOf(3)).toBe(3);
    expect(figureOf(parseExact("9007199254740993"))).toBe(9_007_199_254_740_992);
    expect(figureOf("3")).toBeUndefined();
  });
});

test("a member is one of the object's own", () => {
  const value = parseExact('{"__proto__":{"x":1},"constructor":"c"}');
  expect(memberOf(value, "__proto__")).toEqual({ x: 1 });
  expect(memberOf(value, "constructor")).toBe("c");
  expect(memberOf(value, "toString")).toBeUndefined();
  for (const none of [null, [], "text", 1, undefined]) expect(memberOf(none, "length")).toBeUndefined();
});
