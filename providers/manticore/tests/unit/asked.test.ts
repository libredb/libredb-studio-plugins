/** What the package's own statements answer is held to what was asked. */
import { expect, test } from "bun:test";
import { asked, askedPairs, figureOf } from "../../src/asked";
import { scripted } from "../helpers/captures";
import { set, sets, table, written } from "../helpers/fake-server";
import { refusal } from "../helpers/runs";

test("one set of rows under the named columns, or under the other names", async () => {
  const { send } = scripted(() => table(["a", "b"], [["1", "2"]]));
  expect((await asked(send, "x", ["a", "b"])).rows).toEqual([["1", "2"]]);
  expect((await asked(send, "x", ["c"], ["a", "b"])).rows).toEqual([["1", "2"]]);
  expect((await asked(send, "x", 2)).rows).toEqual([["1", "2"]]);
  expect(await askedPairs(send, "x", ["a", "b"])).toEqual(new Map([["1", "2"]]));
});

test.each([
  ["another name", table(["a", "c"])],
  ["another order", table(["b", "a"])],
  ["one column more", table(["a", "b", "c"])],
  ["no rows at all", written()],
  ["two sets", sets(set(["a", "b"]), set(["a", "b"]))],
  [
    "a row that leaves out a cell",
    { body: '[{"columns":[{"a":{"type":"string"}},{"b":{"type":"string"}}],"data":[{"a":"1"}],"total":1,"error":""}]' },
  ],
])("%s is no answer to it", async (_name, answer) => {
  expect((await refusal(asked(scripted(() => answer).send, "x", ["a", "b"]))).kind).toBe("connection");
});

test("a figure is digits or a number, and what is none is never 0", () => {
  expect(["0", "12", 7, 0, "9007199254740991"].map(figureOf)).toEqual([0, 12, 7, 0, 9_007_199_254_740_991]);
  for (const cell of [
    "",
    "-",
    "-1",
    "1.5",
    "0.00%",
    null,
    undefined,
    -1,
    1.5,
    "9007199254740993",
    "99999999999999999999",
    Number.NaN,
  ]) {
    expect(figureOf(cell)).toBeUndefined();
  }
});
