/**
 * Thrift's binary protocol as the package writes and reads it: a call in the bytes the server takes, and an answer
 * that is cut, lies about a length or nests without an end, which is a failure and never a hang or a store of memory.
 */
import { describe, expect, test } from "bun:test";
import { decodeReply, encodeCall, MAX_DEPTH, MAX_FIELDS, ThriftException, TYPE } from "../../src/thrift";
import { exception, type Fields, fieldsOf, readMessage, reply } from "../helpers/wire";

const UNREADABLE = "The server sent a message this package cannot read.";
const decode = (body: Buffer) => decodeReply(body, "call", 7);

test("a call holds its name, its number and every field that has a value", () => {
  const body = encodeCall("call", 7, [
    [
      1,
      TYPE.struct,
      [
        [1, TYPE.i64, BigInt("-9223372036854775808")],
        [2, TYPE.string, "é"],
        [3, TYPE.i32, -1],
        [4, TYPE.bool, true],
        [5, TYPE.map, { a: "b", ü: "" }],
        [6, TYPE.i64, undefined],
      ],
    ],
  ]);
  expect(body.subarray(0, 4)).toEqual(Buffer.from([0x80, 0x01, 0, 1]));
  const { name, sequence, args } = readMessage(body);
  expect({ name, sequence }).toEqual({ name: "call", sequence: 7 });
  expect(args[1]).toEqual({
    1: BigInt("-9223372036854775808"),
    2: Buffer.from("é"),
    3: -1,
    4: true,
    5: new Map([
      ["a", Buffer.from("b")],
      ["ü", Buffer.alloc(0)],
    ]),
  });
});

const ANSWER: Fields = {
  0: {
    struct: {
      1: { struct: { 1: { i32: 200 }, 2: { string: "ok" } } },
      2: { i64: 42 },
      3: { strings: ["Time", "root.a"] },
      4: { map: { timestamp_precision: "ms" } },
      5: { bool: true },
      9: { map: { "root.a": 0 } },
      17: { numbers: [-1, 0] },
    },
  },
};

describe("an answer", () => {
  test("is read by the number of each field, and one of another type is refused", () => {
    const answer = decode(reply("call", 7, ANSWER)).struct(0)!;
    expect(answer.struct(1)?.number(1)).toBe(200);
    expect(answer.struct(1)?.text(2)).toBe("ok");
    expect(answer.bigint(2)).toBe(BigInt(42));
    expect(Array.from(answer.list(3)!.binaries(), String)).toEqual(["Time", "root.a"]);
    expect(Array.from(answer.map(4)!.entries(), ([key, value]) => [String(key), String(value)])).toEqual([
      ["timestamp_precision", "ms"],
    ]);
    expect(answer.boolean(5)).toBe(true);
    expect([...answer.map(9)!.entries()].map(([, value]) => value)).toEqual([0]);
    expect([...answer.list(17)!.numbers()]).toEqual([-1, 0]);
    expect([answer.list(10), answer.struct(99)]).toEqual([undefined, undefined]);
    for (const read of [() => answer.number(2), () => answer.text(1), () => answer.list(9), () => answer.map(1)]) {
      expect(read).toThrow(UNREADABLE);
    }
  });

  test("may hold fields of every type the protocol has, and of no other", () => {
    const head = reply("call", 7, {}).subarray(0, -1);
    const field = (type: number, bytes: number[]) =>
      decode(Buffer.concat([head, Buffer.from([type, 0, 9, ...bytes, 0])]));
    const sizes = { 2: 1, 3: 1, 4: 8, 6: 2, 8: 4, 10: 8 };
    for (const [type, size] of Object.entries(sizes)) {
      expect(() => field(Number(type), Array(size).fill(0))).not.toThrow();
      // A list and a set of two such values, and a map of one to another.
      for (const many of [14, 15]) {
        expect(() => field(many, [Number(type), 0, 0, 0, 2, ...Array(2 * size).fill(0)])).not.toThrow();
      }
      expect(() => field(13, [Number(type), Number(type), 0, 0, 0, 1, ...Array(2 * size).fill(0)])).not.toThrow();
    }
    expect(() => field(15, [12, 0, 0, 0, 2, 0, 0])).not.toThrow();
    for (const type of [1, 5, 7, 9, 16, 99, 255]) expect(() => field(type, Array(8).fill(0))).toThrow(UNREADABLE);
  });

  test("cut at any byte, or with one behind it, is refused", () => {
    const body = reply("call", 7, ANSWER);
    for (let length = 0; length < body.length; length += 1) {
      expect(() => decode(body.subarray(0, length))).toThrow(UNREADABLE);
    }
    expect(() => decode(Buffer.concat([body, Buffer.alloc(1)]))).toThrow(UNREADABLE);
  });

  test("of another call, another number or another version is refused", () => {
    expect(() => decode(reply("other", 7, ANSWER))).toThrow(UNREADABLE);
    expect(() => decode(reply("call", 8, ANSWER))).toThrow(UNREADABLE);
    expect(() => decode(encodeCall("call", 7, []))).toThrow(UNREADABLE);
    const old = reply("call", 7, ANSWER);
    old[1] = 2;
    expect(() => decode(old)).toThrow(UNREADABLE);
  });

  test.each([0x7fffffff, -1, 1_000])("that states a length of %i is refused before anything is kept", (length) => {
    for (const fields of [{ 0: { string: "abc" } }, { 0: { strings: ["abc"] } }, { 0: { map: { a: "b" } } }]) {
      const body = reply("call", 7, fields as Fields);
      // The first length of the value stands behind the head of the message and that of the field.
      const at = 4 + 8 + 4 + 3 + ("map" in fields[0] ? 2 : "strings" in fields[0] ? 1 : 0);
      body.writeInt32BE(length, at);
      expect(() => decode(body)).toThrow(UNREADABLE);
    }
  });

  test("that states less than nothing of a list or a map without a value is refused", () => {
    for (const fields of [{ 0: { strings: [] } }, { 0: { map: {} } }] satisfies Fields[]) {
      const body = reply("call", 7, fields);
      expect(() => decode(body)).not.toThrow();
      // The count stands in front of the end of the struct.
      body.writeInt32BE(-1, body.length - 5);
      expect(() => decode(body)).toThrow(UNREADABLE);
    }
  });

  test("that states a field twice is refused, wherever it stands", () => {
    const field = fieldsOf({ 1: { i32: 1 } }).subarray(0, -1);
    const twice = Buffer.concat([field, field, Buffer.alloc(1)]);
    const head = reply("call", 7, {}).subarray(0, -1);
    expect(() => decode(Buffer.concat([head, field, Buffer.alloc(1)]))).not.toThrow();
    expect(() => decode(Buffer.concat([head, twice]))).toThrow(UNREADABLE);
    // The same inside the one struct of a list, which nobody has read.
    const list = Buffer.from([15, 0, 9, 12, 0, 0, 0, 1]);
    expect(() => decode(Buffer.concat([head, list, twice, Buffer.alloc(1)]))).toThrow(UNREADABLE);
  });

  test("whose list holds values of another type gives none of them", () => {
    const lists = decode(reply("call", 7, { 1: { numbers: [1] }, 2: { strings: ["a"] }, 3: { strings: [] } }));
    expect(() => [...lists.list(1)!.binaries()]).toThrow(UNREADABLE);
    expect(() => [...lists.list(2)!.numbers()]).toThrow(UNREADABLE);
    // A server may name any type for a list of nothing.
    expect([...lists.list(3)!.numbers()]).toEqual([]);
  });

  test("nests no deeper and has no more fields than the package reads", () => {
    const nested = (depth: number): Fields => (depth === 0 ? {} : { 1: { struct: nested(depth - 1) } });
    expect(() => decode(reply("call", 7, nested(MAX_DEPTH - 2)))).not.toThrow();
    expect(() => decode(reply("call", 7, nested(MAX_DEPTH + 1)))).toThrow(UNREADABLE);
    const wide = (count: number): Fields =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [at + 1, { bool: true }]));
    expect(() => decode(reply("call", 7, wide(MAX_FIELDS)))).not.toThrow();
    expect(() => decode(reply("call", 7, wide(MAX_FIELDS + 1)))).toThrow(UNREADABLE);
  });

  test("that is an exception holds the server's words and number", () => {
    const thrown = (() => {
      try {
        return decode(exception("call", 7, "Invalid method name", 1));
      } catch (error) {
        return error;
      }
    })();
    expect(thrown).toBeInstanceOf(ThriftException);
    expect(thrown).toMatchObject({ text: "Invalid method name", number: 1 });
  });
});
