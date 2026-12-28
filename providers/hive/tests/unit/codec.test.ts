/** Thrift's binary protocol: what is written is what a server reads, and nothing a peer states is believed unchecked. */
import { describe, expect, test } from "bun:test";
import { MalformedError } from "../../src/errors";
import {
  decodeReply,
  encodeCall,
  MAX_DEPTH,
  MAX_FIELDS,
  MessageScanner,
  ThriftException,
  type ThriftStruct,
  TYPE,
} from "../../src/thrift/codec";
import { readCall, type WireField, wireMessage, type WireValue } from "../helpers/wire";

const MAX = 1024 * 1024;

function reply(...fields: WireField[]): Buffer {
  return wireMessage("Call", 7, fields);
}

function read(...fields: WireField[]): ThriftStruct {
  return decodeReply(reply(...fields), "Call", 7);
}

/** Where a scanner that is handed `bytes` in chunks of `size` says the message ends, or undefined. */
function scanned(bytes: Buffer, size: number, maxBytes = MAX): number | undefined {
  const scanner = new MessageScanner(maxBytes);
  for (let at = 0; at < bytes.length; at += size) {
    const end = scanner.feed(bytes.subarray(at, at + size));
    if (end !== undefined) return at + end;
  }
  return undefined;
}

const EVERY: readonly WireField[] = [
  [1, { bool: true }],
  [2, { byte: -3 }],
  [3, { double: 1.5 }],
  [4, { i16: -300 }],
  [5, { i32: -70_000 }],
  [6, { i64: BigInt("-9223372036854775808") }],
  [7, { string: "çöğ" }],
  [8, { struct: [[1, { string: "in" }]] }],
  [9, { list: [{ string: "a" }, { string: "" }], of: 11 }],
  [10, { list: [{ i64: 1 }, { i64: 2 }], of: 10 }],
  [
    11,
    {
      map: [
        [{ string: "k" }, { i64: 5 }],
        [{ string: "l" }, { i64: 6 }],
      ],
      key: 11,
      value: 10,
    },
  ],
  [
    12,
    {
      list: [
        { list: [{ i32: 1 }], of: 8 },
        { list: [], of: 8 },
      ],
      of: 15,
    },
  ],
  [13, { list: [{ struct: [] }, { struct: [[1, { bool: false }]] }], of: 12 }],
  [14, { map: [], key: 0, value: 0 }],
];

describe("a call", () => {
  test("a call is written as the server reads it, and a field without a value is left out", () => {
    const bytes = encodeCall("ExecuteStatement", 3, [
      [
        1,
        TYPE.struct,
        [
          [1, TYPE.string, "SELECT 1"],
          [2, TYPE.string, Buffer.from([0xff, 0x00])],
          [3, TYPE.bool, true],
          [4, TYPE.i32, -5],
          [5, TYPE.i64, BigInt("9223372036854775807")],
          [6, TYPE.map, { "use:database": "shop" }],
          [7, TYPE.string, undefined],
          [8, TYPE.i16, 4],
        ],
      ],
    ]);
    expect(readCall(bytes)).toEqual({
      name: "ExecuteStatement",
      sequence: 3,
      request: {
        1: "SELECT 1",
        2: "ff00",
        3: true,
        4: -5,
        5: BigInt("9223372036854775807"),
        6: { "use:database": "shop" },
        8: 4,
      },
      bytes: bytes.length,
    });
  });
});

describe("a reply", () => {
  test("every type is read as it was written", () => {
    const answer = read(...EVERY);
    expect(answer.boolean(1)).toBe(true);
    expect(answer.number(2)).toBe(-3);
    expect(answer.number(3)).toBe(1.5);
    expect(answer.number(4)).toBe(-300);
    expect(answer.number(5)).toBe(-70_000);
    expect(answer.bigint(6)).toBe(BigInt("-9223372036854775808"));
    expect(answer.text(7)).toBe("çöğ");
    expect(answer.struct(8)?.text(1)).toBe("in");
    expect([...(answer.list(9)?.texts() ?? [])]).toEqual(["a", ""]);
    expect([...(answer.list(10)?.values() ?? [])]).toEqual([BigInt(1), BigInt(2)]);
    expect([...(answer.map(11)?.entries() ?? [])]).toEqual([
      [Buffer.from("k"), BigInt(5)],
      [Buffer.from("l"), BigInt(6)],
    ]);
    expect(answer.list(12)?.count).toBe(2);
    expect([...(answer.list(13)?.structs() ?? [])].map((each) => each.boolean(1))).toEqual([undefined, false]);
    expect(answer.map(14)?.count).toBe(0);
    expect(answer.text(99)).toBeUndefined();
    expect(answer.first()).toEqual([1, true]);
  });

  test("a value of another type than the caller reads is malformed", () => {
    const answer = read([1, { string: "text" }], [2, { i32: 1 }]);
    const wrong = [
      () => answer.number(1),
      () => answer.bigint(1),
      () => answer.boolean(1),
      () => answer.struct(1),
      () => answer.list(1),
      () => answer.map(1),
      () => answer.bytes(2),
    ];
    for (const reading of wrong) expect(reading).toThrow(MalformedError);
    const numbers = read([1, { list: [{ i32: 1 }], of: 8 }]).list(1);
    expect(() => [...(numbers?.texts() ?? [])]).toThrow(MalformedError);
    expect(() => [...(numbers?.structs() ?? [])]).toThrow(MalformedError);
  });

  test("an exception of the protocol is told from a reply, with the server's words", () => {
    const bytes = wireMessage(
      "Call",
      7,
      [
        [1, { string: "Invalid method name" }],
        [2, { i32: 1 }],
      ],
      3,
    );
    expect(() => decodeReply(bytes, "Call", 7)).toThrow(ThriftException);
  });

  test("another version, name, sequence number, kind of message, or a byte more or less is malformed", () => {
    const whole = reply(...EVERY);
    const version = Buffer.from(whole);
    version[1] = 2;
    expect(() => decodeReply(version, "Call", 7)).toThrow(MalformedError);
    expect(() => decodeReply(whole, "Other", 7)).toThrow(MalformedError);
    expect(() => decodeReply(whole, "Call", 8)).toThrow(MalformedError);
    expect(() => decodeReply(wireMessage("Call", 7, [], 1), "Call", 7)).toThrow(MalformedError);
    expect(() => decodeReply(Buffer.concat([whole, Buffer.of(0)]), "Call", 7)).toThrow(MalformedError);
    for (let cut = 0; cut < whole.length; cut++) {
      expect(() => decodeReply(whole.subarray(0, cut), "Call", 7)).toThrow(MalformedError);
    }
  });

  test("a field given twice is malformed", () => {
    expect(() => read([1, { i32: 1 }], [1, { i32: 2 }])).toThrow(MalformedError);
  });
});

/** A reply whose field 1 has `type` and then the bytes of `rest`, which state more than they hold. */
function stating(type: number, ...rest: readonly (number | bigint)[]): Buffer {
  const whole = reply([1, { bool: true }]);
  return Buffer.concat([
    whole.subarray(0, whole.length - 5),
    Buffer.of(type, 0, 1),
    ...rest.map(asBytes),
    Buffer.of(0, 0),
  ]);
}

/** A bigint as an i32, a number as one byte. */
function asBytes(value: number | bigint): Buffer {
  if (typeof value === "number") return Buffer.of(value);
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(Number(value));
  return bytes;
}

function nested(depth: number): WireValue {
  let value: WireValue = { struct: [] };
  for (let level = 1; level < depth; level++) value = { struct: [[1, value]] };
  return value;
}

/** Hostile messages, each refused by the reader and by the scanner alike. */
const HOSTILE: readonly (readonly [string, Buffer])[] = [
  ["a negative string length", stating(11, BigInt(-1))],
  ["a string longer than the message", stating(11, BigInt(2_147_483_647))],
  ["a negative list count", stating(15, 8, BigInt(-1))],
  ["a list of more strings than the bytes left hold", stating(15, 11, BigInt(2_147_483_647))],
  ["a list of more numbers than the bytes left hold", stating(15, 10, BigInt(268_435_456))],
  ["a map of more pairs than the bytes left hold", stating(13, 11, 11, BigInt(2_147_483_647))],
  ["a list of an unknown type", stating(15, 5, BigInt(1))],
  ["a field of an unknown type", stating(9)],
  ["a nest one deeper than the limit", reply([1, nested(MAX_DEPTH)])],
  [
    "a struct with one field more than the limit",
    reply(...Array.from({ length: MAX_FIELDS + 1 }, (_, id): WireField => [id, { bool: true }])),
  ],
];

describe("the bounds", () => {
  test.each(HOSTILE.map(([label, bytes]) => ({ label, bytes })))("$label is malformed", ({ bytes }) => {
    expect(() => decodeReply(bytes, "Call", 7)).toThrow(MalformedError);
    expect(() => scanned(bytes, 3)).toThrow(MalformedError);
  });

  test("a nest and a struct at the limit are read", () => {
    const deep = reply([1, nested(MAX_DEPTH - 1)]);
    const wide = reply(...Array.from({ length: MAX_FIELDS }, (_, id): WireField => [id, { bool: true }]));
    for (const bytes of [deep, wide]) {
      expect(() => decodeReply(bytes, "Call", 7)).not.toThrow();
      expect(scanned(bytes, 5)).toBe(bytes.length);
    }
  });
});

describe("the end of a message with no length in front", () => {
  test("the scanner finds it however the message is cut, and leaves what follows", () => {
    const whole = reply(...EVERY);
    const followed = Buffer.concat([whole, Buffer.from("next")]);
    for (let size = 1; size <= followed.length; size++) expect(scanned(followed, size)).toBe(whole.length);
  });

  test("the scanner says nothing before the last byte", () => {
    const whole = reply(...EVERY);
    for (let cut = 0; cut < whole.length; cut++) expect(scanned(whole.subarray(0, cut), 4)).toBeUndefined();
  });

  test("a version word of another protocol is malformed at once", () => {
    expect(() => scanned(Buffer.from("GET / HTTP/1.1"), 14)).toThrow(MalformedError);
  });
});
