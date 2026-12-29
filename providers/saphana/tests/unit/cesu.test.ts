/** Text to SAP HANA's CESU-8 and back: a character over U+FFFF is two halves of three bytes, and no bytes fail a read. */
import { expect, test } from "bun:test";
import { fromCesu, toCesu } from "../../src/cesu";

test("a character over U+FFFF is sent as its two halves and read back as one", () => {
  expect(toCesu("a😀é").toString("hex")).toBe("61eda0bdedb880c3a9");
  expect(fromCesu(toCesu("a😀é"))).toBe("a😀é");
  expect(fromCesu(Buffer.from("a😀é"))).toBe("a😀é");
});

test("every other character is the bytes of UTF-8, those that start like a half too", () => {
  for (const text of ["", "plain", "ü\u07ff\u0800\ud7ff\ue000\uffff\0"]) {
    expect(toCesu(text)).toEqual(Buffer.from(text, "utf8"));
    expect(fromCesu(Buffer.from(text, "utf8"))).toBe(text);
  }
});

test("a half alone, two of one kind and broken bytes become U+FFFD and keep what stands beside them", () => {
  const broken = {
    "61eda0bd62": "a\ufffdb",
    "61edb88062": "a\ufffdb",
    eda0bdeda0bdedb880: "\ufffd😀",
    "61ff62": "a\ufffdb",
    "61eda0bdedb880ff": "a😀\ufffd",
  };
  for (const [hex, text] of Object.entries(broken))
    expect([hex, fromCesu(Buffer.from(hex, "hex"))]).toEqual([hex, text]);
  expect(fromCesu(toCesu("a\ud83db"))).toBe("a\ufffdb");
});
