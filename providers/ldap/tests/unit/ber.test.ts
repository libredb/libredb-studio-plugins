import { describe, expect, test } from "bun:test";
import { bodyOf, boolean, element, elements, integer, numberOf, octets, sizeAt, TAG } from "../../src/ber";
import { int, tlv } from "../helpers/ldap-server";

const hex = (text: string): Buffer => Buffer.from(text.replaceAll(" ", ""), "hex");
const NOT_LDAP = "This is no LDAP server, or its answer breaks the protocol. Check Host and Port.";

describe("writing", () => {
  test.each([
    [0, "020100"],
    [127, "02017f"],
    [128, "02020080"],
    [255, "020200ff"],
    [256, "02020100"],
    [32_768, "0203008000"],
    [1_000_000, "02030f4240"],
    [2_147_483_647, "02047fffffff"],
  ])("the number %i takes as few bytes as it can, and stays positive", (value, bytes) => {
    expect(integer(value).toString("hex")).toBe(bytes);
    expect(integer(value)).toEqual(int(value));
  });

  test.each([
    [127, "047f"],
    [128, "048180"],
    [256, "04820100"],
    [65_536, "0483010000"],
  ])("a length of %i is in the definite form", (count, head) => {
    expect(octets(Buffer.alloc(count)).toString("hex", 0, head.length / 2)).toBe(head);
  });

  test("a truth is all bits", () => {
    expect([boolean(true), boolean(false)].map((each) => each.toString("hex"))).toEqual(["0101ff", "010100"]);
  });
});

describe("reading", () => {
  test("elements come back as they were written, whatever form their length has", () => {
    const inside = [octets("a"), element(0x30, integer(5)), octets(Buffer.alloc(300, 7))];
    expect(Array.from(elements(Buffer.concat(inside)), ({ tag, body }) => [tag, body.length])).toEqual([
      [0x04, 1],
      [0x30, 3],
      [0x04, 300],
    ]);
    expect(Array.from(elements(tlv(0x04, "x".repeat(200))), ({ body }) => body.length)).toEqual([200]);
  });

  test.each([
    ["a tag in the high form", "1f0100"],
    ["a length without an end", "3080 0201 01 0000"],
    ["a length of five bytes", "04850000000001 61"],
    ["an element past the end of its parent", "0405 6162"],
    ["a length that is cut", "048201"],
    ["a tag alone", "04"],
  ])("%s is refused", (_, bytes) => {
    expect(() => [...elements(hex(bytes))]).toThrow(NOT_LDAP);
  });

  test("the size of an element is known as soon as its header is there", () => {
    expect(sizeAt(hex("30"), 0)).toBeUndefined();
    expect(sizeAt(hex("3084 0100"), 0)).toBeUndefined();
    expect(sizeAt(hex("3084 01000000"), 0)).toEqual({ header: 6, whole: 16_777_222 });
  });

  test.each([
    ["00", 0],
    ["ff", -1],
    ["0080", 128],
    ["7fffffff", 2_147_483_647],
  ])("the number %s is %i", (bytes, value) => {
    expect(numberOf(hex(bytes))).toBe(value);
  });

  test.each(["", "0000000001"])("a number of no byte or of more than four is refused", (bytes) => {
    expect(() => numberOf(hex(bytes))).toThrow(NOT_LDAP);
  });

  test("another tag than the one that belongs there is refused, and so is nothing", () => {
    expect(() => bodyOf({ tag: 0x02, body: Buffer.alloc(1) }, TAG.octets)).toThrow(NOT_LDAP);
    expect(() => bodyOf(undefined, TAG.octets)).toThrow(NOT_LDAP);
  });
});
