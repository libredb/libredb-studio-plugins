/** The shapes of the server's answers: what is a list, an error and a number, and what is none. */
import { describe, expect, test } from "bun:test";
import { ask, errorAtEnd, errorOf, figureOf, jsonOf, memberOf, parsed, rowsOf } from "../../src/answer";

test("a text of more values than are read at once is refused before it is parsed", () => {
  expect(parsed("[1,2]")).toEqual([1, 2]);
  expect(() => parsed(`[${"0,".repeat(2_000_001)}0]`)).toThrow("more than 2,000,000 values at once");
  expect(() => jsonOf(`[${"[],".repeat(1_000_001)}0]`)).toThrow("more than 2,000,000 values at once");
  expect(jsonOf("{")).toBeUndefined();
});

test("a number is one where every digit is kept", () => {
  expect(["5", "-7", 5, "9007199254740991"].map(figureOf)).toEqual([5, -7, 5, 9_007_199_254_740_991]);
  expect(["9007199254740993", "1.5", 1.5, "", "x", null, undefined, true].map(figureOf)).toEqual(
    Array.from({ length: 8 }, () => undefined),
  );
});

test("a member is a value's own", () => {
  expect(memberOf({ a: 1 }, "a")).toBe(1);
  expect(memberOf({}, "toString")).toBeUndefined();
  expect(memberOf([1], "length")).toBeUndefined();
});

test("an error is words, with a place written as a number or as a text", () => {
  expect(errorOf({ error: "no", position: "3" })).toEqual({ words: "no", at: 3 });
  expect(errorOf({ error: "no" })).toEqual({ words: "no", at: undefined });
  expect(errorOf({ error: 1 })).toBeUndefined();
});

describe("an error at the end of a text", () => {
  test("is read with its escapes, with and without the space the server writes", () => {
    expect(errorAtEnd('1]],"count":2,"error":"a \\"b\\" \\u00fc", "errorPos":7}\n')).toEqual({
      words: 'a "b" ü',
      at: 7,
    });
    expect(errorAtEnd('],"count":2,"error":"x","errorPos":0}')).toEqual({ words: "x", at: 0 });
  });

  test("is none in another text, and costs the time of its length", () => {
    const started = performance.now();
    for (const text of [
      "",
      '],"count":2}',
      '],"count":2,"error":"x","errorPos":0} more',
      '],"count":2,"error":"\\q","errorPos":0}',
      '],"count":'.repeat(6_000),
      `],"count":2,"error":"${"\\".repeat(65_000)}`,
      `],"count":2,"error":"${'\\"'.repeat(30_000)}`,
    ]) {
      expect(errorAtEnd(text)).toBeUndefined();
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});

test("the rows of a whole answer stand under their columns, and another shape is refused", async () => {
  const columns = [{ name: "a", type: "INT" }];
  expect(rowsOf({ body: { columns, dataset: [[1], [2]] } })).toEqual([{ a: 1 }, { a: 2 }]);
  for (const body of [{}, { columns }, { columns, dataset: [1] }, { columns, dataset: [[1, 2]] }, { dataset: [[1]] }]) {
    expect(() => rowsOf({ body })).toThrow("The answer is not one of QuestDB");
  }
  const sent: unknown[] = [];
  await ask(async (request) => {
    sent.push(request);
    return { body: { columns, dataset: [] }, bytes: 0 };
  }, "SELECT 1");
  expect(sent).toEqual([{ route: "exec", sql: "SELECT 1" }]);
});
