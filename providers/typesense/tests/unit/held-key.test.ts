/** The search for the key in an answer: each way it can stand there, and what it may not be taken for. */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { searchFor } from "../../src/held-key";
import { KEY } from "../helpers/credentials";

const holds = searchFor(KEY);
const packed = (value: unknown, times: number): string => {
  let text = JSON.stringify(value);
  for (let each = 1; each < times; each += 1) text = JSON.stringify(text);
  return text;
};
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("it is found", () => {
  test.each<[string, string]>([
    ["as it is", `x ${KEY} x`],
    ["in JSON", JSON.stringify({ a: KEY })],
    ["as a name", JSON.stringify({ [KEY]: 1 })],
    ["with its slash escaped", JSON.stringify(KEY).replaceAll("/", "\\/")],
    ["in escapes", JSON.stringify(KEY).replaceAll(/[a-z]/g, (each) => `\\u00${each.charCodeAt(0).toString(16)}`)],
    ["in an address", `https://x/?k=${encodeURIComponent(KEY)}`],
    ["in an address in lower case", encodeURIComponent(KEY).replaceAll(/%../g, (byte) => byte.toLowerCase())],
    ["in base64", base64(KEY)],
    ["in base64 for addresses", Buffer.from(KEY).toString("base64url")],
  ])("%s", (_what, text) => {
    expect(holds(text)).toBe(true);
  });

  test("in base64 for addresses, where that is written otherwise", () => {
    const key = "a-key-with-???-and->>>-in-it";
    const text = Buffer.from(key).toString("base64url");
    expect(text).not.toBe(base64(key).replace(/=+$/, ""));
    expect(searchFor(key)(text)).toBe(true);
  });

  test("in base64 behind anything and before anything", () => {
    for (const before of ["", "a", "ab", "abc", "user:"]) {
      for (const after of ["", "x", "xy", "xyz"]) expect(holds(`"${base64(before + KEY + after)}"`)).toBe(true);
    }
  });

  test("packed in texts of texts", () => {
    for (let times = 1; times <= 6; times += 1) {
      for (const text of [KEY, base64(KEY), encodeURIComponent(KEY)])
        expect(holds(packed({ a: text }, times))).toBe(true);
      const escaped = JSON.stringify(KEY).replaceAll("e", "\\u0065");
      expect(holds(times === 1 ? escaped : packed(escaped, times - 1))).toBe(true);
    }
  });

  test("where the backslash of an escape is an escape itself", () => {
    let text = JSON.stringify(KEY).replaceAll("e", "\\u0065");
    for (let times = 1; times <= 5; times += 1) {
      text = text.replaceAll("\\", "\\u005c");
      expect(holds(text)).toBe(true);
    }
  });

  test("where the key itself has a backslash", () => {
    const key = "key\\with\\three\\backslashes";
    const search = searchFor(key);
    for (let times = 1; times <= 4; times += 1) expect(search(packed([key], times))).toBe(true);
    expect(search(key)).toBe(true);
  });
});

test("a part of it, and another text, is not it", () => {
  for (const text of [KEY.slice(1), KEY.slice(0, -1), base64("something else of that length"), "\\", ""]) {
    expect(holds(text)).toBe(false);
  }
});

test("a key of fewer than 16 characters is not looked for", () => {
  expect(searchFor("fifteen-letters")("fifteen-letters")).toBe(false);
  expect(searchFor("sixteen--letters")("sixteen--letters")).toBe(true);
  expect(searchFor("")("")).toBe(false);
});

// A reading that is not linear would hold the one thread for minutes, so it runs in a process with an end.
test.each(["backslashes", "numbers", "pairs"])(
  "the longest answer of %s alone is read in a moment",
  async (kind) => {
    const probe = path.join(import.meta.dir, "..", "helpers", "held-key-probe.ts");
    const child = Bun.spawn([process.execPath, "--smol", probe, kind], { stdout: "pipe", timeout: 20_000 });
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const { found, ms } = JSON.parse(text) as { found: boolean; ms: number };
    expect(found).toBe(false);
    expect(ms).toBeLessThan(10_000);
  },
  30_000,
);
