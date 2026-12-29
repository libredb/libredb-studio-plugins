/** The count of a message's fields, against the encoder's own bytes, and what the decoder would read in another way. */
import { describe, expect, test } from "bun:test";
import type { WireResponse } from "../../src/frames";
import { allowlistedServices, decoded } from "../../src/grpc-client";
import { SURREALDB_DESCRIPTOR } from "../../src/proto/descriptor";
import { countParts, MAX_MESSAGE_DEPTH, MAX_PARTS, wireShape } from "../../src/wire-parts";
import { begin, int, NONE, one, record, rows, text } from "../helpers/fake-server";
import { held } from "../helpers/raw-server";

const SHAPE = wireShape(SURREALDB_DESCRIPTOR, "surrealdb.protocol.rpc.v1.QueryResponse");

const encoded = (message: WireResponse): Uint8Array =>
  (allowlistedServices().Query as { responseSerialize: (message: object) => Uint8Array }).responseSerialize(message);
const partsOf = (message: WireResponse): number => countParts(encoded(message), SHAPE);
const walk = (bytes: Uint8Array | readonly number[]) => () => countParts(Uint8Array.from(bytes), SHAPE);

/** A frame of one value that is `depth` lists deep, which no encoder of a bounded depth writes. */
function nested(depth: number): Uint8Array {
  let value = held(20, "");
  for (let each = 1; each < depth; each += 1) value = held(20, held(1, value));
  return held(2, Buffer.concat([Buffer.from([0x18, 1]), held(7, held(1, value))]));
}

describe("the count", () => {
  test("follows every field that holds a message", () => {
    // The frame and its number.
    expect(partsOf(begin(2))).toBe(2);
    // The frame, the statement, its kind, the values, the value and its text.
    expect(partsOf(one(0, text("a")))).toBe(6);
    // The frame, the statement, the part, the kind, the values; then the value, the object, and for each member the
    // member, its key, its value and what it holds.
    expect(partsOf(rows(1, [record({ a: int(1), b: NONE })], { part: 1 }))).toBe(5 + 2 + 4 + 4);
  });

  test("ends at the bound", () => {
    const empties = (count: number) => Buffer.alloc(count * 2, Buffer.from([0x0a, 0]));
    expect(countParts(empties(MAX_PARTS), SHAPE)).toBe(MAX_PARTS);
    expect(() => countParts(empties(MAX_PARTS + 1), SHAPE)).toThrow("holds more than 2,500,000 fields and values");
  });

  test("lets a value of a hundred levels to the decoder, and names a deeper one than it reads", () => {
    expect(decoded("Query", nested(100)).message).toMatchObject({ frame: "batch" });
    expect(() => decoded("Query", nested(MAX_MESSAGE_DEPTH))).toThrow("nested deeper than 100 levels");
  });

  test("leaves bytes that end early to the decoder, whose failure is an answer that broke off", () => {
    for (const bytes of [[0x12, 5, 0x32, 90], [0x12], [0x12, 0xff]]) expect(walk(bytes)).not.toThrow();
    expect(() => decoded("Query", Uint8Array.from([0x12, 5, 0x32, 90]))).toThrow(
      "The answer broke off before its end.",
    );
  });

  test("an unknown field of a known form is passed over, as the decoder does", () => {
    expect(walk([0x78, 1, 0x7a, 1, 0, 0x79, 0, 0, 0, 0, 0, 0, 0, 0, 0x7d, 0, 0, 0, 0])).not.toThrow();
  });
});

describe("bytes the decoder reads in another way are refused", () => {
  /** A frame of the beginning, whose one field is a number. */
  const inBegin = (...bytes: number[]) => held(1, Uint8Array.from(bytes));
  const kind = (...bytes: number[]) => held(2, Uint8Array.from([0x18, ...bytes]));

  test.each<[string, Uint8Array | readonly number[]]>([
    ["a group", inBegin(0x5b, 0x5c)],
    ["the end of a group", [0x0c]],
    ["a wire type nobody defined", [0x0e]],
    ["a tag with a bit past 32", [0x8a, 0x80, 0x80, 0x80, 0x10, 0]],
    ["a tag padded to six bytes", [0x8a, 0x80, 0x80, 0x80, 0x80, 0x00, 0]],
    ["a length with a bit past 32", [0x0a, 0x81, 0x80, 0x80, 0x80, 0x10, 0]],
    ["a message sent as a number", [0x08, 2, 0x22, 0]],
    ["a kind padded to six bytes", kind(0x81, 0x80, 0x80, 0x80, 0x80, 0x00)],
    ["a kind of eleven bytes", kind(...Array<number>(10).fill(0x80), 0)],
  ])("%s", (_name, bytes) => {
    expect(walk(bytes)).toThrow("The answer broke off before its end.");
  });
});

test("a descriptor that names a type it does not hold is a defect, said by name", () => {
  const root = { nested: { p: { nested: { M: { fields: { a: { type: "Gone", id: 1 } } } } } } };
  expect(() => wireShape(root, "p.M")).toThrow("Gone");
});
