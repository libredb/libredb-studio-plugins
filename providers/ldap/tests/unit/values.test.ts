import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { cellOf, isTime, textOf, timeOf } from "../../src/values";

const bytes = (...values: readonly (string | Buffer)[]): readonly Buffer[] =>
  values.map((value) => (typeof value === "string" ? Buffer.from(value) : value));
const shown = (attribute: string, ...values: readonly (string | Buffer)[]) => cellOf(attribute, bytes(...values)).value;
const hex = (text: string): Buffer => Buffer.from(text, "hex");

describe("a cell", () => {
  test("is a text of one value, a list of several and nothing of none", () => {
    expect(shown("cn", "Ada")).toBe("Ada");
    expect(shown("cn", "Ada", "Grace")).toEqual(["Ada", "Grace"]);
    expect(shown("cn")).toBeUndefined();
    expect(shown("cn", "")).toBe("");
  });

  test("shows bytes that are no text in base64", () => {
    expect(shown("jpegPhoto", hex("ffd8ffe0"))).toBe("/9j/4A==");
    expect(shown("x", hex("610062"))).toBe("YQBi");
    expect(shown("cn", "日本")).toBe("日本");
  });

  test("shows a GUID and a security identifier in the form they are known by", () => {
    expect(shown("objectGUID", hex("33221100554477668899aabbccddeeff"))).toBe("00112233-4455-6677-8899-aabbccddeeff");
    expect(shown("objectSid", hex("010500000000000515000000010000000200000003000000f4010000"))).toBe(
      "S-1-5-21-1-2-3-500",
    );
    expect(shown("tokenGroups", hex("01020000000000052000000020020000"), hex("01010000000000050b000000"))).toEqual([
      "S-1-5-32-544",
      "S-1-5-11",
    ]);
    // Of another length they are bytes, or the text they are.
    expect(shown("objectGUID", "a-text")).toBe("a-text");
    expect(shown("objectSid", hex("0105ff"))).toBe("AQX/");
  });

  // Security: a hash that stands in an attribute of another purpose is not shown.
  test("holds the word withheld in the place of a hash", () => {
    expect(shown("description", "{SSHA}c29tZQ==", "a text")).toEqual(["(withheld: a password hash)", "a text"]);
    // What stands behind the scheme may be bytes that are no text.
    expect(shown("description", Buffer.concat([Buffer.from("{SSHA}"), hex("ff00fe")]))).toBe(
      "(withheld: a password hash)",
    );
  });

  test("holds 256 KiB of whole values, and a part of the first where it is longer", () => {
    const most = BOUNDS.cellBytes;
    expect(cellOf("a", bytes("x".repeat(most)))).toEqual({ value: "x".repeat(most), isCut: false });
    expect(cellOf("a", bytes("x".repeat(most + 1)))).toEqual({ value: "x".repeat(most), isCut: true });
    // A character of three bytes is not cut in two.
    const long = cellOf("a", bytes(`${"x".repeat(most - 1)}日`));
    expect(long).toEqual({ value: "x".repeat(most - 1), isCut: true });
    expect(cellOf("a", [Buffer.alloc(most, 0xff)])).toMatchObject({ isCut: true });
    expect((cellOf("a", [Buffer.alloc(most, 0xff)]).value as string).length).toBe(most);
    // A list has room for its quotation marks and commas as well.
    const half = "x".repeat(most / 2 - 3);
    expect(cellOf("a", bytes(half, half))).toEqual({ value: [half, half], isCut: false });
    expect(cellOf("a", bytes(half, half, "y"))).toEqual({ value: [half, half], isCut: true });
    expect((cellOf("a", bytes(...Array<string>(200_000).fill(""))).value as string[]).length).toBe(87_381);
    // A list stays a list where one value of it is shown.
    expect(Array.isArray(cellOf("a", bytes("x".repeat(most), "y")).value)).toBeTrue();
  });
});

describe("a time", () => {
  const at = (attribute: string, ...values: readonly string[]) => timeOf(attribute, bytes(...values));

  test.each([
    ["20270101123456Z", "2027-01-01T12:34:56.000Z"],
    ["20270101123456.5Z", "2027-01-01T12:34:56.500Z"],
    ["20270101123456,123456789Z", "2027-01-01T12:34:56.123Z"],
    ["202701011234Z", "2027-01-01T12:34:00.000Z"],
    ["2027010112Z", "2027-01-01T12:00:00.000Z"],
    ["2027010112.5Z", "2027-01-01T12:30:00.000Z"],
    ["20270101123456+0230", "2027-01-01T10:04:56.000Z"],
    ["20270101123456-05", "2027-01-01T17:34:56.000Z"],
    ["20270101123456.0Z", "2027-01-01T12:34:56.000Z"],
    ["00990101000000Z", "0099-01-01T00:00:00.000Z"],
  ])("%s is %s", (text, instant) => {
    expect(at("createTimestamp", text)).toBe(instant);
  });

  test.each(["", "000001010000Z", "20270230000000Z", "20271301000000Z", "20270101240000Z", "20270101", "2027-01-01"])(
    "%j states none",
    (text) => {
      expect(at("createTimestamp", text)).toBeUndefined();
    },
  );

  test.each([
    ["pwdLastSet", "133801632000000000", "2025-01-01T00:00:00.000Z"],
    ["lastLogon", "0", undefined],
    ["accountExpires", "0", "never"],
    ["accountExpires", "9223372036854775807", "never"],
    ["msDS-UserPasswordExpiryTimeComputed", "9223372036854775807", "never"],
    ["pwdLastSet", "9223372036854775807", "+030828-09-14T02:48:05.477Z"],
    ["pwdLastSet", "-1", undefined],
    ["pwdLastSet", "soon", undefined],
  ])("%s %s is %s", (attribute, text, instant) => {
    expect(at(attribute, text)).toBe(instant as never);
  });

  test("is stated of the attributes that hold one, whatever their capitals, and of one value", () => {
    expect([isTime("WHENCREATED"), isTime("pwdLastSet"), isTime("cn")]).toEqual([true, true, false]);
    expect(at("createTimestamp", "20270101123456Z", "20270101123456Z")).toBeUndefined();
    expect(at("createTimestamp")).toBeUndefined();
  });
});

test("a text is one without a NUL and in UTF-8", () => {
  expect([textOf(Buffer.from("a")), textOf(hex("00")), textOf(hex("ff"))]).toEqual(["a", undefined, undefined]);
});
