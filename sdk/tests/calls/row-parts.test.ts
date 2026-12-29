/**
 * When the documents and lists of a row stay the text they came as (src/calls/row-parts.ts): what counts as a part, from
 * how large a row on it is counted, what a result says of such rows, and how the text of one is written that came as
 * none.
 */
import { describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  PAGE_MAX_BYTES,
  ROW_MAX_PARTS,
  staysText,
  staysTextWarning,
  textInPieces,
} from "@libredb/provider-sdk/calls";

/** A list of `items` as text, with as many parts as items: its bracket and the comma between two. */
const listOf = (items: number, item: string): string => `[${Array(items).fill(item).join(",")}]`;

/** `text` made long enough for its row to be counted, by spaces, which are no parts. */
const long = (text: string): string => text.padEnd(BATCH_MAX_BYTES, " ");

describe("staysText", () => {
  test("a row of 1 MiB with more than a quarter of a million parts stays its text, and one part less does not", () => {
    expect(ROW_MAX_PARTS).toBe(250_000);
    expect(staysText([long(listOf(ROW_MAX_PARTS, "1"))])).toBe(false);
    expect(staysText([long(listOf(ROW_MAX_PARTS + 1, "1"))])).toBe(true);
  });

  test("a row that is smaller than that is not counted", () => {
    const text = listOf(ROW_MAX_PARTS + 1, "1");
    expect(staysText([text.padEnd(BATCH_MAX_BYTES - 1, " ")])).toBe(false);
    expect(staysText([long(text)])).toBe(true);
    expect(staysText([])).toBe(false);
  });

  test("its size is what it takes as UTF-8, whatever its letters are", () => {
    /** A list with one part too many, whose last item is as many of `letter` as keep it within `bytes` bytes. */
    const listOfBytes = (bytes: number, letter: string): string => {
      const commas = ",".repeat(ROW_MAX_PARTS);
      return `[${commas}"${letter.repeat((bytes - commas.length - 4) / Buffer.byteLength(letter))}"]`;
    };
    for (const letter of ["ж", "字", "😀"]) {
      const large = listOfBytes(BATCH_MAX_BYTES + 3, letter);
      expect(large.length).toBeLessThan(BATCH_MAX_BYTES);
      expect(staysText([large])).toBe(true);
      expect(staysText([listOfBytes(BATCH_MAX_BYTES - 1, letter)])).toBe(false);
    }
  });

  test("the parts and the sizes of a row's texts count together", () => {
    const half = listOf(ROW_MAX_PARTS / 2 + 1, "1").padEnd(BATCH_MAX_BYTES / 2, " ");
    expect(staysText([half])).toBe(false);
    expect(staysText([half, half])).toBe(true);
  });

  test.each([
    { name: "each opening bracket of a list", text: `[${"[]".repeat(ROW_MAX_PARTS)}]` },
    { name: "each opening bracket of an object", text: `[${"{}".repeat(ROW_MAX_PARTS)}]` },
    { name: "each comma", text: `[${",".repeat(ROW_MAX_PARTS)}]` },
  ])("a part is $name", ({ text }) => {
    expect(staysText([long(text)])).toBe(true);
    expect(staysText([long(text.slice(0, -3))])).toBe(false);
  });

  test("what stands in a string is no part, whatever it is escaped with", () => {
    // Long enough by itself for its row to be counted.
    const inside = "[{,".repeat(BATCH_MAX_BYTES / 2);
    expect(staysText([`["${inside}"]`])).toBe(false);
    // An escaped quote ends no string, and one after an escaped backslash does.
    expect(staysText([`["\\"${inside}"]`])).toBe(false);
    expect(staysText([`["\\\\"${inside}]`])).toBe(true);
    expect(staysText([`["\\\\\\"${inside}"]`])).toBe(false);
    expect(staysText([`["\\\\\\\\"${inside}]`])).toBe(true);
    // A text that ends inside of a string.
    expect(staysText([`["${inside}`])).toBe(false);
  });
});

test("what a result says of such rows names their columns, the first five of many", () => {
  const said = "A row with more than 250,000 items in its documents and lists shows them as text, here in";
  expect(staysTextWarning(["doc"])).toEqual({ message: `${said} column "doc".` });
  expect(staysTextWarning(["doc", "tags"])).toEqual({ message: `${said} columns "doc", "tags".` });
  expect(staysTextWarning(["a", "b", "c", "d", "e"])).toEqual({ message: `${said} columns "a", "b", "c", "d", "e".` });
  expect(staysTextWarning(["a", "b", "c", "d", "e", "f", "g"])).toEqual({
    message: `${said} columns "a", "b", "c", "d", "e" and 2 more.`,
  });
  // An expression without a name of its own may be named by its whole text.
  expect(staysTextWarning(["x".repeat(60), "y".repeat(61)])).toEqual({
    message: `${said} columns "${"x".repeat(60)}", "${"y".repeat(60)}...".`,
  });
  // The last letter shown may take two units, and half of them is no text.
  expect(staysTextWarning([`${"x".repeat(59)}😀`])).toEqual({
    message: `${said} column "${"x".repeat(59)}\u{fffd}...".`,
  });
});

describe("textInPieces", () => {
  test("is its pieces in their order, however many and of whatever characters", () => {
    const text = textInPieces();
    expect(text.toString()).toBe("");
    const pieces = Array.from({ length: 50_000 }, (_, at) => `${at},\u{1F600}`);
    for (const piece of pieces) text.add(piece);
    expect(text.toString() === pieces.join("")).toBe(true);
    text.add("end");
    expect(text.toString() === `${pieces.join("")}end`).toBe(true);
  });

  test("says when it is longer than a page can show, and holds no piece from then on", () => {
    const text = textInPieces();
    const half = "x".repeat(PAGE_MAX_BYTES / 2);
    text.add(half);
    text.add(half);
    expect(text.isTooLong).toBe(false);
    text.add("!");
    expect(text.isTooLong).toBe(true);
    text.add(half);
    expect(text.toString().length).toBe(PAGE_MAX_BYTES + 1);
  });
});
