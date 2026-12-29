import { describe, expect, test } from "bun:test";
import { behindPrefix, plainText, quotedForm, shownBytes, shownValue, textHead } from "../../src/bytes";
import { readLine } from "../../src/literals";

/** The bytes the editor reads in `text`. */
function read(text: string): Buffer {
  const [value] = readLine(`get ${text}`).values;
  if (value?.kind !== "text") throw new Error("expected a text");
  return value.bytes;
}

test("every byte is read back from its quoted form", () => {
  for (let byte = 0; byte < 256; byte += 1) {
    const form = quotedForm(Buffer.from([byte]));
    expect(form).toMatch(/^"[ -~]+"$/);
    expect(read(form)).toEqual(Buffer.from([byte]));
  }
});

test("random bytes are read back from the form they are shown in", () => {
  for (let count = 0; count < 500; count += 1) {
    const bytes = Buffer.from(crypto.getRandomValues(new Uint8Array(count % 40)));
    expect(read(quotedForm(bytes))).toEqual(bytes);
  }
});

test("the quoted form is the hbase shell's", () => {
  expect(quotedForm(Buffer.from([0, 0x2a, 0xff]))).toBe('"\\x00*\\xFF"');
  expect(quotedForm(Buffer.from('a"\\#{b}'))).toBe('"a\\"\\\\\\#{b}"');
});

describe("plain text", () => {
  test("is UTF-8 whose every character is seen", () => {
    for (const text of ["", "row-1", "é漢字\u{1F600}", "a b", 'a"b', "\\"])
      expect(plainText(Buffer.from(text))).toBe(text);
  });
  test("is none with a control, a format or a line character, and none of broken UTF-8", () => {
    for (const text of ["a\0", "a\n", "\u007f", "a\u200bb", "\u202e", "\u2028", "\u2029", "\ufeffa"]) {
      expect(plainText(Buffer.from(text))).toBeUndefined();
      expect(shownBytes(Buffer.from(text))).toStartWith('"');
    }
    for (const bytes of [[0xff], [0xc2], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
      expect(plainText(Buffer.from(bytes))).toBeUndefined();
    }
  });
});

test("a value of bytes is base64 above 65,536 bytes, and text never is", () => {
  expect(shownValue(Buffer.alloc(65_536, 0xff))).toMatchObject({ form: "quoted" });
  expect(shownValue(Buffer.alloc(65_537, 0xff))).toEqual({
    form: "base64",
    text: Buffer.alloc(65_537, 0xff).toString("base64"),
  });
  expect(shownValue(Buffer.alloc(100_000, 0x61)).form).toBe("text");
  expect(shownValue(Buffer.alloc(0))).toEqual({ form: "text", text: "" });
});

test("the head of bytes is their longest beginning that is text", () => {
  const head = (...bytes: number[]) => [...textHead(Buffer.from(bytes))];
  expect(head()).toEqual([]);
  expect(head(0x61, 0xff, 0x62)).toEqual([0x61]);
  expect(head(0xff)).toEqual([]);
  expect(head(0x61, 0xc3)).toEqual([0x61]);
  expect(head(0xc3, 0xa9, 0x80)).toEqual([0xc3, 0xa9]);
  expect(head(0xed, 0xa0, 0x80)).toEqual([]);
  expect(head(0xf0, 0x9f, 0x98, 0x80, 0xf5)).toEqual([0xf0, 0x9f, 0x98, 0x80]);
  for (let count = 0; count < 500; count += 1) {
    const bytes = Buffer.from(crypto.getRandomValues(new Uint8Array(6)));
    let longest = 0;
    for (let length = 1; length <= 6; length += 1) {
      const part = bytes.subarray(0, length);
      if (Buffer.from(part.toString("utf8")).equals(part)) longest = length;
    }
    expect(textHead(bytes).length).toBe(longest);
  }
});

test("the row behind a prefix is the first that does not begin with it", () => {
  const behind = (...bytes: number[]) => behindPrefix(Buffer.from(bytes))?.toString("hex");
  expect(behind(0x61)).toBe("62");
  expect(behind(0x61, 0xff, 0xff)).toBe("62");
  expect(behind(0x61, 0x7f)).toBe("6180");
  expect(behind(0xff, 0xff)).toBeUndefined();
  expect(behind()).toBeUndefined();
});
