/** The cells of a result, and what is said of its dates. */
import { describe, expect, test } from "bun:test";
import { ExactNumber } from "../../src/answer";
import { shownRows } from "../../src/rows";

const cells = (values: readonly unknown[]) =>
  shownRows({ columns: values.map((_, at) => `c${at}`), types: values.map(() => ""), values: [values] }).rows[0];

test("a cell keeps its value and its digits, and a blob its bytes", () => {
  expect(cells([null, true, "x", 1.5, [], [0, 255]])).toEqual([
    ...[null, true, "x", 1.5],
    ...[new Uint8Array(), Uint8Array.of(0, 255)],
  ]);
  const digits = ["9007199254740993", "-9223372036854775808", "9223372036854775808", "0.12345678901234567890"];
  expect(cells(digits.map((each) => new ExactNumber(each)))).toEqual([
    ...[BigInt("9007199254740993"), BigInt("-9223372036854775808")],
    ...["9223372036854775808", "0.12345678901234567890"],
  ]);
});

test.each([[[256]], [[-1]], [[4_294_967_296]], [[1.5]], [["a"]], [[[]]], [{}]])(
  "a cell that rqlite does not write is refused: %j",
  (cell) => {
    expect(() => cells([cell])).toThrow("not one of rqlite");
  },
);

test("a column has its declared type where it has one, and a name of its own", () => {
  const { columns } = shownRows({ columns: ["a", "a"], types: ["text", ""], values: [] });
  expect(columns[0]).toEqual({ name: "a", type: "text" });
  expect(columns[1]).not.toHaveProperty("type");
  expect(columns[1]?.name).not.toBe("a");
});

describe("the notice of dates", () => {
  const FORM = "in a form of its own. CAST(column AS TEXT) shows what is stored.";
  const noticeOf = (columns: readonly string[], types: readonly string[], ...values: readonly unknown[][]) =>
    shownRows({ columns, types, values }).notices;

  test("names the columns of each type the server rewrites", () => {
    const types = ["date", "datetime", "timestamp", "text", "integer", ""];
    expect(
      noticeOf(
        ["a", "b", "c", "d", "e", "f"],
        types,
        types.map(() => null),
      ),
    ).toEqual([`rqlite sends the dates of a, b, c ${FORM}`]);
    expect(noticeOf(["a"], ["text"], ["0001-01-01T00:00:00Z"])).toEqual([]);
    expect(noticeOf(["a"], ["date"])).toEqual([]);
  });

  test("says that a text may stand behind one value, only where it is there", () => {
    expect(noticeOf(["a", "b"], ["date", "text"], ["2026-12-29T00:00:00Z", "0001-01-01T00:00:00Z"])).toEqual([
      `rqlite sends the dates of a ${FORM}`,
    ]);
    expect(noticeOf(["a"], ["date"], [null], ["0001-01-01T00:00:00Z"])).toEqual([
      `rqlite sends the dates of a ${FORM} 0001-01-01T00:00:00Z may stand for a text that is no date.`,
    ]);
  });

  test("stays short, and shows no control character of a name", () => {
    const [notice = ""] = noticeOf(
      ["x".repeat(500), "a\nb", "c", "d", "e"],
      Array(5).fill("date"),
      Array(5).fill(null),
    );
    expect(notice).toContain(`${"x".repeat(60)}..., `);
    expect(notice).toContain("c and 2 more in a form");
    expect(notice).not.toContain("\n");
  });
});
