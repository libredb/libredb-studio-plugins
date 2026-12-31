/** What an answer's text becomes: every digit kept, and nothing parsed that is over a bound. */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  figureOf,
  isObject,
  listOf,
  MAX_DEPTH,
  MAX_PARTS,
  memberOf,
  parseExact,
  scan,
  wholeOf,
} from "../../src/answer";

const nested = (levels: number, inside = "") => `${"[".repeat(levels)}${inside}${"]".repeat(levels)}`;

describe("a text over its bound", () => {
  test("is told by its depth or by its parts, and brackets inside a text are none", () => {
    expect(scan(nested(MAX_DEPTH))).toEqual({ over: undefined, parts: MAX_DEPTH });
    expect(scan(nested(MAX_DEPTH + 1)).over).toBe("depth");
    expect(scan(`[${"0,".repeat(MAX_PARTS - 1)}0]`)).toEqual({ over: undefined, parts: MAX_PARTS });
    expect(scan(`[${"0,".repeat(MAX_PARTS)}0]`).over).toBe("parts");
    expect(scan(JSON.stringify('[,"\\'.repeat(MAX_PARTS))).over).toBeUndefined();
    expect(scan('"without an end [').over).toBeUndefined();
  });

  // In a process of its own: without the bound the parse takes the stack or the memory of the one it runs in.
  test("of 200,000 levels and of 20 million values is refused within a small memory", async () => {
    const script = `
      const { scan } = await import(${JSON.stringify(path.join(import.meta.dir, "..", "..", "src", "answer.ts"))});
      const deep = scan("[".repeat(200_000)).over;
      const wide = scan("[" + "0,".repeat(20_000_000) + "0]").over;
      console.log(deep, wide);`;
    const child = Bun.spawn([process.execPath, "--smol", "-e", script], {
      stdout: "pipe",
      stderr: "inherit",
      timeout: 20_000,
    });
    expect((await new Response(child.stdout).text()).trim()).toBe("depth parts");
    expect(await child.exited).toBe(0);
    expect(child.resourceUsage()?.maxRSS ?? Number.POSITIVE_INFINITY).toBeLessThan(400 * 1_048_576);
  }, 30_000);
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
});

test("a member is one of the object's own", () => {
  const value = parseExact('{"__proto__":{"x":1},"constructor":"c"}');
  expect(memberOf(value, "__proto__")).toEqual({ x: 1 });
  expect(memberOf(value, "constructor")).toBe("c");
  expect(memberOf(value, "toString")).toBeUndefined();
  for (const none of [null, [], "text", 1, undefined]) expect(memberOf(none, "length")).toBeUndefined();
});

test("a figure is a number however it was spelled, and nothing else is one", () => {
  expect(figureOf(3)).toBe(3);
  expect(figureOf(parseExact("1e400"))).toBe(Number.POSITIVE_INFINITY);
  for (const none of ["3", null, undefined, {}]) expect(figureOf(none)).toBeUndefined();
});

test("a whole number has every digit it was written with", () => {
  const large = BigInt("9223372036854775807");
  expect(wholeOf(parseExact("9223372036854775807"))).toBe(large);
  expect(wholeOf(0)).toBe(BigInt(0));
  for (const value of [-1, 1.5, "7", null, parseExact("-9223372036854775808"), parseExact("1e400")]) {
    expect(wholeOf(value)).toBeUndefined();
  }
});

test("a value that is no list has nothing in it", () => {
  expect(listOf([1])).toEqual([1]);
  expect(listOf({ 0: 1 })).toEqual([]);
});
