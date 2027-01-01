/** The figures of the first line: which are taken, and what each is asked for with. */
import { expect, test } from "bun:test";
import { FUNCTIONS, readFigure } from "../../src/figures";

test("count stands alone or with a field, and every other with one", () => {
  expect(readFigure("count")).toEqual({ text: "count", type: "count" });
  for (const type of FUNCTIONS) {
    const text = type === "percentile" ? "percentile:took_ms:95" : `${type}:took_ms`;
    expect(readFigure(text)).toMatchObject({ text, type, field: "took_ms" });
    if (type !== "count") expect(readFigure(type)).toBeUndefined();
  }
  expect(FUNCTIONS).toHaveLength(11);
});

test.each([
  ["0", 0],
  ["100", 100],
  ["99.9", 99.9],
  ["5", 5],
])("a percentile takes %s", (written, percentile) => {
  expect(readFigure(`percentile:a:${written}`)).toMatchObject({ percentile });
});

test.each([
  "",
  "median:a",
  "constructor:a",
  "avg",
  "avg:",
  "avg:a:5",
  "avg:a b",
  "avg:a=b",
  `avg:${"a".repeat(201)}`,
  "percentile:a",
  "percentile:a:",
  "percentile:a:101",
  "percentile:a:100.5",
  "percentile:a:-1",
  "percentile:a:1e1",
  "percentile:a:5:5",
  "Count",
])("%j is none", (text) => {
  expect(readFigure(text)).toBeUndefined();
});
