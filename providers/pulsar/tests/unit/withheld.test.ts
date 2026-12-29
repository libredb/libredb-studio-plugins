/** The search for the connection's own sign-in: in which forms it is found, and at which cut. */
import { expect, test } from "bun:test";
import { searchFor } from "../../src/withheld";

const SECRET = "eyJhbGciOi/JIUzI1NiJ9+abc.def";

test("a secret is found as it is, as JSON writes it and as an address does", () => {
  const { inText, inBytes, longest } = searchFor([SECRET]);
  const encoded = encodeURIComponent(SECRET);
  for (const form of [
    SECRET,
    SECRET.replaceAll("/", "\\/"),
    encoded,
    encoded
      .toLowerCase()
      .replace(/^.*?%/, `${SECRET.split("/")[0]}%`)
      .replace("jiuzi1nij9", "JIUzI1NiJ9"),
  ]) {
    expect(inText(`before ${form} behind`), form).toBe(true);
    expect(inBytes(Buffer.from(`before ${form} behind`))).toBe(true);
  }
  expect(inText(SECRET.slice(1))).toBe(false);
  expect(longest).toBe(encoded.length);
});

test("a text that was cut inside it is found by its start", () => {
  const { inText } = searchFor([SECRET]);
  expect(inText(`x ${SECRET.slice(0, 16)}`, true)).toBe(true);
  expect(inText(`x ${SECRET.slice(0, 28)}`, true)).toBe(true);
  expect(inText(`x ${SECRET.slice(0, 28)}`)).toBe(false);
  expect(inText(`x ${SECRET.slice(0, 15)}`, true)).toBe(false);
  expect(inText(`${SECRET.slice(0, 20)} and more`, true)).toBe(false);
});

test("a short one is not searched for, and without one nothing is found", () => {
  expect(searchFor(["fifteen-letters"]).inText("fifteen-letters")).toBe(false);
  expect(searchFor([]).inText("anything")).toBe(false);
  expect(searchFor([]).longest).toBe(0);
});
