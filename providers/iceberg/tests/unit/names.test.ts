import { expect, test } from "bun:test";
import { compareNames, isName, MAX_NAME, MAX_PARTS, partsOf, spelled } from "../../src/names";

test("a part is bare where it is plain and quoted where it is not", () => {
  expect(spelled(["shop", "orders-2026_1"])).toBe("shop.orders-2026_1");
  expect(spelled(["a.b", 'c"d', "e f", "Straße"])).toBe('"a.b"."c""d"."e f"."Straße"');
});

test("both spellings of a part are read", () => {
  expect(partsOf('"shop".orders')).toEqual(["shop", "orders"]);
  expect(partsOf('shop."orders"')).toEqual(["shop", "orders"]);
});

test.each([
  "",
  ".",
  "a.",
  ".a",
  "a..b",
  "a b",
  '"a',
  'a"b"',
  '"a"b',
  '""',
  "ä",
  "a\u001fb",
  '"a\u001fb"',
  "\ud800",
  '"\ud800"',
])("%j is no name", (text) => {
  expect(partsOf(text)).toBeUndefined();
});

test("the parts and their length are bounded", () => {
  expect(partsOf(Array(MAX_PARTS).fill("a").join("."))).toHaveLength(MAX_PARTS);
  expect(
    partsOf(
      Array(MAX_PARTS + 1)
        .fill("a")
        .join("."),
    ),
  ).toBeUndefined();
  expect(partsOf("a".repeat(MAX_NAME))).toHaveLength(1);
  expect(partsOf("a".repeat(MAX_NAME + 1))).toBeUndefined();
  expect(isName("a".repeat(MAX_NAME + 1))).toBe(false);
  expect(partsOf(`"${"a".repeat(MAX_NAME + 1)}"`)).toBeUndefined();
});

test.each(["", "a\tb", "\u007f", "\u0085", "\ud800"])("%j cannot be shown", (name) => {
  expect(isName(name)).toBe(false);
});

test("10,000 names of any characters are read back as they were", () => {
  let seed = 553;
  const next = (below: number): number => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const alphabet = [...`ab_-."' /%+#?\\:\u00e9\u4e2d\u{1f600}`];
  for (let round = 0; round < 10_000; round += 1) {
    const parts = Array.from({ length: 1 + next(4) }, () =>
      Array.from({ length: 1 + next(6) }, () => alphabet[next(alphabet.length)]).join(""),
    );
    expect(partsOf(spelled(parts))).toEqual(parts);
  }
});

test("names stand in the order of their bytes", () => {
  expect(["\u{1f600}", "\uffee", "b", "B", "a"].sort(compareNames)).toEqual(["B", "a", "b", "\uffee", "\u{1f600}"]);
});
