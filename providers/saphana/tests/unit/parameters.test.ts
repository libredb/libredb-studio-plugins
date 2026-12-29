/** What a statement is bound to: every value as text the server converts, bytes as bytes, and nothing by guess. */
import { expect, test } from "bun:test";
import { HanaError } from "../../src/errors";
import { PARAMETERS_MAX_BYTES, parametersPart } from "../../src/parameters";
import { sized } from "../helpers/wire";

const text = (value: string): Buffer => Buffer.concat([Buffer.of(11), sized(value)]);

test("each value is sent in the form the server converts from", () => {
  const values: readonly (readonly [unknown, Buffer])[] = [
    ["é", text("é")],
    ["", text("")],
    ["😀", Buffer.concat([Buffer.of(11, 6), Buffer.from("eda0bdedb880", "hex")])],
    [1.5, text("1.5")],
    [BigInt("9223372036854775807"), text("9223372036854775807")],
    [true, text("true")],
    [new Date("2024-01-02T03:04:05.678Z"), text("2024-01-02 03:04:05.6780000")],
    [new Uint8Array([0, 255]).subarray(1), Buffer.of(13, 1, 255)],
    [null, Buffer.of(0x8b)],
    [undefined, Buffer.of(0x8b)],
    ["x".repeat(300), text("x".repeat(300))],
  ];
  for (const [value, bytes] of values) expect([value, parametersPart([value]).body]).toEqual([value, bytes]);
  expect(parametersPart(values.map(([value]) => value))).toEqual({
    kind: 32,
    count: 1,
    body: Buffer.concat(values.map(([, bytes]) => bytes)),
  });
});

test("a value of another kind, and more than 16 MiB together, are refused by their place", () => {
  const cases: readonly (readonly [unknown, string])[] = [
    [Number.NaN, "Parameter 2 is not a finite number, which SAP HANA does not store. Nothing was sent."],
    [new Date(Number.NaN), "Parameter 2 is a date that does not exist. Nothing was sent."],
    [new Date(Date.UTC(12_000, 0)), "Parameter 2 is a date outside the years 1 to 9999. Nothing was sent."],
    [{ a: 1 }, "Parameter 2 is neither a text, a number, a boolean, a date nor bytes. Nothing was sent."],
    [new Uint8Array(PARAMETERS_MAX_BYTES), "The parameters come to more than 16 MiB. Nothing was sent."],
  ];
  for (const [value, sentence] of cases) {
    expect(() => parametersPart([1, value])).toThrow(HanaError);
    expect(() => parametersPart([1, value])).toThrow(sentence);
  }
});
