/** One part of a result, held against its bytes before a value of it is read. */
import { expect, test } from "bun:test";
import { Reader } from "../../src/codec";
import { IgniteError } from "../../src/errors";
import { type Part, readPart } from "../../src/parts";
import { capturedRead, replayed, SERVERS } from "../helpers/captures";
import { i32, part } from "../helpers/fake-ignite";

const read = (bytes: Buffer, columns: number, most = 100): Part => readPart(new Reader(bytes), columns, most);
const kind = (work: () => unknown): string => {
  try {
    work();
    return "read";
  } catch (error) {
    if (error instanceof IgniteError) return error.message;
    throw error;
  }
};
const UNREADABLE = "Ignite sent a message this package cannot read.";

test("the rows are read by their places, and what comes behind them is told", () => {
  const rows = [
    [null, "a"],
    [1, "b"],
    [2, null],
  ] as const;
  const some = read(part(rows, true), 2);
  expect([some.rows, some.more, some.failure]).toEqual([3, true, undefined]);
  expect([some.row(2), some.row(0)]).toEqual([
    [2, null],
    [null, "a"],
  ]);
  expect(some.first(0)).toEqual({ code: 3, cell: 1 });
  expect(read(part([[null]], false), 1).first(0)).toBeUndefined();
});

test("a captured part is no part with a byte less or one more", () => {
  for (const server of SERVERS) {
    const { body } = replayed(server, "SELECT * FROM T_ALL ORDER BY ID") as { body: Buffer };
    const reader = new Reader(body);
    reader.i64();
    const columns = Array.from({ length: reader.i32() }, () => reader.text()).length;
    const bytes = body.subarray(reader.at);
    expect(read(bytes, columns).rows).toBe(4);
    for (let cut = 0; cut < bytes.length; cut += 1) {
      expect([cut, kind(() => read(bytes.subarray(0, cut), columns))]).toEqual([cut, UNREADABLE]);
    }
    expect(kind(() => read(Buffer.concat([bytes, Buffer.from([0])]), columns))).toBe(UNREADABLE);
  }
});

test("more rows than were asked for, and than the bytes can hold, are no answer", () => {
  expect(kind(() => read(part([[1], [2]], false), 1, 1))).toBe(UNREADABLE);
  expect(kind(() => read(i32(0x7fffffff), 1))).toBe(UNREADABLE);
  expect(kind(() => read(i32(-1), 1))).toBe(UNREADABLE);
});

test("a value of an unknown code ends the rows in front of its own", () => {
  const bytes = Buffer.concat([i32(3), Buffer.from([101, 101, 101, 200, 1, 2, 3])]);
  const some = read(bytes, 2);
  expect([some.rows, some.more, some.failure?.message]).toEqual([
    1,
    false,
    "The result holds a value of type code 200, which this package does not know.",
  ]);
});

test("a date asks for the zone, and a number that is none for a word on it", async () => {
  const bodyOf = (sql: string): Part => {
    const { body } = replayed("2.18.0-h2", sql) as { body: Buffer };
    const reader = new Reader(body);
    reader.i64();
    const columns = Array.from({ length: reader.i32() }, () => reader.text()).length;
    return readPart(reader, columns, 1_024);
  };
  expect(bodyOf("SELECT * FROM T_ALL ORDER BY ID").moments).toBe(true);
  const numbers = bodyOf("SELECT CAST('NaN' AS DOUBLE), CAST(1 AS DOUBLE)");
  expect([numbers.moments, [...numbers.noNumbers]]).toEqual([false, [0]]);
  expect(await capturedRead("2.18.0-h2")("SELECT NULL", 1)).toMatchObject({ rows: [[null]] });
});
