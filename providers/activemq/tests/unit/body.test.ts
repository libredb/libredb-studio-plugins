/** The bytes a broker shows of a body, and the word for the form they are shown in. */
import { expect, test } from "bun:test";
import { byteBody, encodedBody } from "../../src/body";

/** As both brokers write a byte: from -128 to 127. */
const written = (text: string): number[] => [...new Int8Array(Buffer.from(text))];

test.each([
  ["a text", written("line\n\tbreak"), "line\n\tbreak", "bytes as text"],
  ["letters of several bytes", written("\u0130zmir \ud83d\ude00"), "\u0130zmir \ud83d\ude00", "bytes as text"],
  ["a sign that is cut at the end", written("ab\ud83d\ude00").slice(0, -1), "ab", "bytes as text"],
  ["nothing but a part of a sign", written("\ud83d\ude00").slice(0, 2), "0xf09f", "bytes"],
  ["a byte order mark", [-17, -69, -65, 97], "\ufeffa", "bytes as text"],
  ["a control sign", [97, 0], "0x6100", "bytes"],
  ["bytes that are no text", [-1, -2, 1], "0xfffe01", "bytes"],
  ["no bytes", [], "", "bytes as text"],
])("%s", (_what, preview, text, form) => {
  expect(byteBody(preview, 300_000)).toEqual({ text, form, bytes: 300_000 });
});

test("what the broker encoded itself is never read as a text", () => {
  expect(encodedBody(written("abc"))).toEqual({ text: "0x616263", form: "bytes, as the broker holds them" });
});

test.each([undefined, "abc", [256], [1.5], ["a"], {}])("%p is no preview", (preview) => {
  expect(() => byteBody(preview)).toThrow("The answer is not one of the broker's bridge.");
});
