/** Which names are sent, and the order the server lists them in. */
import { describe, expect, test } from "bun:test";
import { compareNames, keyRefusal, nameRefusal, prefixRefusal, writtenKeyRefusal } from "../../src/keys";

const SIZE = "A key has 1 to 4,096 bytes of text in Studio.";

test("a key is held to its size alone, in bytes", () => {
  for (const key of ["a", "a//b", "a/./b", "../a", "/a", "a/", " a ", "a\u0000b", "\u{1f600}".repeat(1_024)]) {
    expect(keyRefusal(key)).toBeUndefined();
  }
  for (const key of ["", "a".repeat(4_097), `${"\u{1f600}".repeat(1_024)}a`, "a\ud800", "\udc00a"]) {
    expect(keyRefusal(key)).toBe(SIZE);
  }
  expect(keyRefusal("a".repeat(4_096))).toBeUndefined();
});

describe("a name that is listed under or written", () => {
  test.each(["a/", "a/b", "a b/c", "a%2Fb", "a..b/.c", "\u00fc/\u{1f600}", "-a"])("%j is taken", (name) => {
    expect([prefixRefusal(name), writtenKeyRefusal(name)]).toEqual([undefined, undefined]);
  });

  test.each(["/", "/a", "a//b", "a//", "a/./b", ".", "..", "../a", "a/..", " a", "a ", "a\n", "a\u007f", "a\u0000b"])(
    "%j is not",
    (name) => {
      expect(prefixRefusal(name)).toStartWith("Studio does not list a name that begins with /");
      expect(writtenKeyRefusal(name)).toStartWith("Studio does not write a name that begins with /");
    },
  );

  test("every name is listed under the empty prefix, and none is written there", () => {
    expect(prefixRefusal("")).toBeUndefined();
    expect(writtenKeyRefusal("")).toBe(SIZE);
    expect(prefixRefusal("a".repeat(4_097))).toBe(SIZE);
  });
});

test("a service or a node is asked for by any name an address can carry", () => {
  for (const name of ["web", "a/b", "a//b", "a/../b", " lead", "q?x", "\u00fc"])
    expect(nameRefusal(name)).toBeUndefined();
  for (const name of ["", ".", "..", "nl\nx", "\ud800", "x".repeat(1_025)]) {
    expect(nameRefusal(name)).toBe("This name cannot be asked for.");
  }
});

test("names are ordered by their bytes, which code units are not", () => {
  const names = [
    "",
    "a",
    "a/",
    "a/b",
    "ab",
    "\u00e9",
    "\ud7ff",
    "\ue000",
    "\uffee",
    "\ufffd",
    "\u{10000}",
    "\u{1f600}",
  ];
  const bytes = (left: string, right: string) => Math.sign(Buffer.compare(Buffer.from(left), Buffer.from(right)));
  for (const left of names) {
    for (const right of names) expect(Math.sign(compareNames(left, right))).toBe(bytes(left, right));
  }
  expect([...names].sort()).not.toEqual(names);
  expect([...names].reverse().sort(compareNames)).toEqual(names);
});
