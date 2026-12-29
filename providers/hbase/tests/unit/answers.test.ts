import { describe, expect, test } from "bun:test";
import { parseExact } from "../../src/answer";
import {
  cellsIn,
  clusterVersionIn,
  familiesIn,
  namespacesIn,
  regionsIn,
  restVersionIn,
  statusIn,
  tablesIn,
} from "../../src/answers";
import { STATUS } from "../helpers/hbase-server";

const NOT = "The server's answer is not one of HBase. Check Host, Port and Path prefix.";
const b64 = (value: string) => Buffer.from(value, "latin1").toString("base64");

test("each answer is taken by its members", () => {
  expect(restVersionIn({ Version: "2.6.7", REST: "0.0.3" })).toBe("2.6.7");
  expect(clusterVersionIn({ Version: "2.6.4-amzn-2" })).toBe("2.6.4-amzn-2");
  expect(namespacesIn({ Namespace: ["a", "b"] })).toEqual(["a", "b"]);
  expect(tablesIn({ table: [{ name: "t" }] })).toEqual(["t"]);
  expect(familiesIn({ ColumnSchema: [{ name: "d", VERSIONS: "3" }] })).toEqual([{ name: "d", VERSIONS: "3" }]);
  expect(regionsIn({ Region: [{ id: 5, startKey: b64("a\0"), endKey: "", location: "h:1", name: "t,a,5" }] })).toEqual([
    { id: 5, start: Buffer.from("a\0"), end: Buffer.alloc(0), location: "h:1" },
  ]);
  const { loads, ...status } = statusIn(STATUS);
  expect(status).toEqual({ live: 1, dead: 0, regions: 2, requests: 5, averageLoad: 2 });
  expect(loads[1]).toMatchObject({ storeFileMib: 3, memStoreMib: 2 });
});

test("a figure that is none is left out", () => {
  const { averageLoad, requests } = statusIn({ LiveNodes: [], DeadNodes: [], averageLoad: "NaN", requests: -1 });
  expect([averageLoad, requests]).toEqual([undefined, undefined]);
});

describe("the cells of a scan", () => {
  const cell = (column: string, timestamp = "1", value = "v") =>
    `{"column":"${b64(column)}","timestamp":${timestamp},"$":"${b64(value)}"}`;
  const answer = (...cells: string[]) => parseExact(`{"Row":[{"key":"${b64("r")}","Cell":[${cells.join(",")}]}]}`);

  test("keep their bytes and every digit", () => {
    expect(cellsIn(answer(cell("d:q:x"), cell("d:", "9223372036854775806")), 2)).toEqual([
      { row: Buffer.from("r"), family: Buffer.from("d"), qualifier: Buffer.from("q:x"), timestamp: 1, value: "dg==" },
      {
        row: Buffer.from("r"),
        family: Buffer.from("d"),
        qualifier: Buffer.alloc(0),
        timestamp: "9223372036854775806",
        value: "dg==",
      },
    ]);
    expect(cellsIn({ Row: [] }, 1)).toEqual([]);
  });
  test("hold values of base64 alone, as their names do", () => {
    const valued = (value: string) => answer(cell("d:a").replace(/"\$":"[^"]*"/, `"$":"${value}"`));
    for (const value of ["", "dg==", "+/+/"]) expect(cellsIn(valued(value), 1)[0]?.value).toBe(value);
    for (const value of ["!!!!", "dg=", "dg", "d===", "_-_-", " dg="]) {
      expect(() => cellsIn(valued(value), 1)).toThrow(NOT);
    }
  });
  test("are no more than asked for, each with a column", () => {
    expect(() => cellsIn(answer(cell("d:a"), cell("d:b")), 1)).toThrow(NOT);
    expect(() => cellsIn(answer(cell("d")), 1)).toThrow(NOT);
    expect(() => cellsIn(answer(cell("d:a", '"1"')), 1)).toThrow(NOT);
  });
});

test("an answer of another form is none of HBase", () => {
  for (const wrong of [null, [], {}, "text", 5, { Version: 5 }, { Version: "a\u202e" }]) {
    expect(restVersionIn(wrong)).toBeUndefined();
    const readers = [clusterVersionIn, namespacesIn, tablesIn, familiesIn, regionsIn, statusIn];
    for (const read of readers) expect(() => read(wrong)).toThrow(NOT);
    expect(() => cellsIn(wrong, 1)).toThrow(NOT);
  }
  expect(() => familiesIn({ ColumnSchema: ["d"] })).toThrow(NOT);
  for (const startKey of ["a", "a===", "????"]) {
    expect(() => regionsIn({ Region: [{ startKey, endKey: "", location: "" }] })).toThrow(NOT);
  }
});
