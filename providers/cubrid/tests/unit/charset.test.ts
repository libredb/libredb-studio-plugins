/** Text in the three encodings of a CUBRID database, both ways. */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { charsetOf } from "../../src/charset";
import { runUnderNode } from "../helpers/node-child";
import { digestOfPairs } from "../helpers/pairs";

const bytes = (hex: string): Buffer => Buffer.from(hex, "hex");

describe("utf-8", () => {
  const { decode, encode } = charsetOf("utf-8");

  test("keeps every character and a mark at the front, and shows broken bytes as U+FFFD", () => {
    const text = "\ufeffa\u0000 가 𝄞 é";
    expect(decode(encode(text) as Buffer)).toBe(text);
    expect(decode(bytes("61ff62"))).toBe("a\ufffdb");
  });

  test("half of a surrogate pair is not encoded, since it would be stored as another character", () => {
    expect(encode("a\ud834")).toBeUndefined();
    expect(encode("\udd1ea")).toBeUndefined();
  });
});

describe("iso-8859-1", () => {
  const { decode, encode } = charsetOf("iso-8859-1");

  test("is each byte's own character, the ones from 0x80 to 0x9f too", () => {
    const every = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
    expect(Array.from(decode(every), (character) => character.charCodeAt(0))).toEqual([...every]);
    expect(encode(decode(every))).toEqual(every);
  });

  test("has no other character", () => {
    expect(encode("€")).toBeUndefined();
    expect(encode("aĀ")).toBeUndefined();
  });
});

describe("euc-kr", () => {
  const { decode, encode } = charsetOf("euc-kr");

  test("reads and writes ASCII and the characters of two bytes", () => {
    expect(encode("가a나")).toEqual(bytes("b0a161b3aa"));
    expect(decode(bytes("b0a161b3aa"))).toBe("가a나");
    expect(encode("plain")).toEqual(Buffer.from("plain"));
    expect(decode(Buffer.from("plain\0"))).toBe("plain\0");
    expect(decode(encode("\u20ac\u00ae") as Buffer)).toBe("\u20ac\u00ae");
  });

  test("shows a byte that starts no character as U+FFFD and goes on behind it", () => {
    expect(decode(bytes("b0"))).toBe("\ufffd");
    expect(decode(bytes("b041"))).toBe("\ufffdA");
    expect(decode(bytes("80b0a1"))).toBe("\ufffd가");
    // A pair of the wider code page of Windows is no EUC-KR.
    expect(decode(bytes("8141"))).toBe("\ufffdA");
  });

  test("has no character outside its plane, and none that was replaced", () => {
    for (const text of ["é", "𝄞", "\ufffd", "갂", "\ud834", "\ue000"])
      expect([text, encode(text)]).toEqual([text, undefined]);
  });
});

test("the three are read the same on Node", async () => {
  const child = path.join(import.meta.dir, "..", "helpers", "charset-child.ts");
  expect(await runUnderNode(child, [], { heapMiB: 256, timeoutMs: 20_000 })).toBe(digestOfPairs());
}, 30_000);
