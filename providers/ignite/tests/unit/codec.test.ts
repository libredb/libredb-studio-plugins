/** The bytes of the protocol both ways, and that a reader never looks past what it was given. */
import { expect, test } from "bun:test";
import { Reader, Writer } from "../../src/codec";

const UNREADABLE = "Ignite sent a message this package cannot read.";

test("a message is written little endian behind its length", () => {
  const message = new Writer().u8(1).i16(-2).i32(3).i64(BigInt(-4)).flags(true, false).message();
  expect(message.toString("hex")).toBe(`11000000${"01"}feff03000000fcffffffffffffff0100`);
  expect(
    new Writer()
      .text("é")
      .text(undefined)
      .bytes(Buffer.from([7]))
      .message()
      .toString("hex"),
  ).toBe("0e0000000902000000c3a9650c0100000007");
});

test("a reader answers what was written", () => {
  const bytes = new Writer().u8(200).i16(-2).i32(-3).i64(BigInt(5)).flags(true).text("a").text(undefined).message();
  const reader = new Reader(bytes.subarray(4));
  expect([reader.u8(), reader.i16(), reader.i32(), reader.i64(), reader.flag()]).toEqual([
    200,
    -2,
    -3,
    BigInt(5),
    true,
  ]);
  expect([reader.text(), reader.text()]).toEqual(["a", undefined]);
  expect(() => reader.end()).not.toThrow();
  const floats = Buffer.alloc(12);
  floats.writeFloatLE(0.5, 0);
  floats.writeDoubleLE(-0.25, 4);
  const numbers = new Reader(floats);
  expect([numbers.f32(), numbers.f64()]).toEqual([0.5, -0.25]);
});

test("a UUID is two halves, each backwards", () => {
  const bytes = Buffer.from("d4419be2000e8455000044556644a716", "hex");
  expect(new Reader(bytes).uuid()).toBe("55840e00-e29b-41d4-16a7-446655440000");
});

test.each<readonly [string, string, (reader: Reader) => unknown]>([
  ["a number cut short", "0102", (reader) => reader.i32()],
  ["a length below zero", "09ffffffff", (reader) => reader.text()],
  ["a length past the end", "090200000061", (reader) => reader.text()],
  ["a text behind another code", "0a0100000061", (reader) => reader.text()],
  ["null where a text is due", "65", (reader) => reader.words()],
  ["fewer things than none", "ffffffff", (reader) => reader.count(1)],
  ["a step backwards", "00", (reader) => reader.skip(-1)],
  ["more things than bytes of their size", "030000000000000000", (reader) => reader.count(2)],
  ["more things than bytes", "03000000ffff", (reader) => reader.count(1)],
  ["bytes behind the end", "00", (reader) => reader.end()],
])("%s is no message", (_, hex, read) => {
  expect(() => read(new Reader(Buffer.from(hex, "hex")))).toThrow(UNREADABLE);
});

test("a code of two bytes has no sign", () => {
  expect(new Reader(Buffer.from("feff", "hex")).u16()).toBe(65_534);
});
