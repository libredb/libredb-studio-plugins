/** An answer that repeats a secret is found, however its JSON wrote it. */
import { expect, test } from "bun:test";
import { holdsSecret } from "../../src/secrets";

const SECRET = 'abc/def"ghi\\jkl+mno';

const escaped = (text: string) =>
  [...text].map((each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

test("it is found as it stands, and with the escapes JSON may write", () => {
  for (const written of [
    SECRET,
    JSON.stringify(SECRET).slice(1, -1),
    SECRET.replaceAll("/", "\\/").replaceAll('"', '\\"').replaceAll("\\jkl", "\\\\jkl"),
    escaped(SECRET),
    escaped(SECRET).toUpperCase().replaceAll("\\U", "\\u"),
  ]) {
    expect([written, holdsSecret(`{"a":"${written}"}`, [SECRET])]).toEqual([written, true]);
  }
  expect(holdsSecret('{"a":"another"}', [SECRET])).toBe(false);
});

test("it is found wherever it stands in a long answer", () => {
  const written = escaped(SECRET);
  for (const before of [0, 65_500, 65_536, 131_000, 131_072, 200_001]) {
    for (const first of ["", "\\n"]) {
      const text = `${first}${"x".repeat(before)}${written}${"y".repeat(70_000)}`;
      expect([before, holdsSecret(text, [SECRET])]).toEqual([before, true]);
    }
  }
});

test("a short one is not searched for, since an answer may hold it by chance", () => {
  expect(holdsSecret('{"a":"admin"}', ["admin"])).toBe(false);
  expect(holdsSecret("anything", [])).toBe(false);
});
