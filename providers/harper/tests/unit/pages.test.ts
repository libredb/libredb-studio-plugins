/** What is sent for a page of a SELECT. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { pagedStatement, wantsKey } from "../../src/pages";
import { readText } from "../../src/texts";

function sent(text: string, offset: number, limit: number | undefined, key?: string): string {
  const reading = readText(text);
  return pagedStatement(reading, verdictOf(reading), { offset, limit }, key);
}

describe("a SELECT of plain columns of one table", () => {
  test.each([
    ["SELECT * FROM shop.dog", "SELECT * FROM shop.dog ORDER BY `id` LIMIT 51"],
    ["select id, `a b` from `my db`.t -- x", "SELECT id, `a b` from `my db`.t ORDER BY `id` LIMIT 51"],
    ["SELECT * FROM shop.dog LIMIT 5", "SELECT * FROM shop.dog ORDER BY `id` LIMIT 5"],
  ])("is ordered by the key: %s", (text, statement) => {
    expect(sent(text, 0, 51, "id")).toBe(statement);
  });

  test("without a key that can be written it is sent as it is", () => {
    expect(sent("SELECT * FROM shop.dog", 0, 51)).toBe("SELECT * FROM shop.dog LIMIT 51");
    expect(sent("SELECT * FROM shop.dog", 0, 51, "a'b")).toBe("SELECT * FROM shop.dog LIMIT 51");
    expect(sent("SELECT * FROM shop.dog LIMIT 5", 0, 51, "")).toBe("SELECT * FROM shop.dog LIMIT 5");
  });

  test("the key is asked for where the table is written with its database", () => {
    const plain = (text: string) => verdictOf(readText(text)).plain;
    expect(wantsKey(plain("SELECT * FROM shop.dog"))).toBe(true);
    expect(wantsKey(plain("SELECT * FROM dog"))).toBe(false);
    expect(wantsKey(plain("SELECT 1"))).toBe(false);
  });
});

test.each([
  "SELECT 1",
  "SELECT id AS x FROM shop.dog",
  "SELECT shop.id FROM shop.dog",
  "SELECT COUNT(*) FROM shop.dog",
  "SELECT * FROM shop.dog AS d",
  "SELECT * FROM shop.dog WHERE a = 1",
  "SELECT * FROM shop.dog ORDER BY a",
  "SELECT * FROM shop.dog JOIN shop.cat ON dog.a = cat.b",
])("any other SELECT is not ordered: %s", (text) => {
  expect(sent(text, 0, 51, "id")).toBe(`${text} LIMIT 51`);
});

describe("the page", () => {
  test("is asked for with the rows in front of it, and never with an OFFSET", () => {
    expect(sent("SELECT 1", 100, 51)).toBe("SELECT 1 LIMIT 151");
    expect(sent("SELECT * FROM shop.dog", 100, 51, "id")).toBe("SELECT * FROM shop.dog ORDER BY `id` LIMIT 151");
  });

  test("of no rows is asked for as one row", () => {
    expect(sent("SELECT 1", 0, 0)).toBe("SELECT 1 LIMIT 1");
  });

  test("of all rows has no LIMIT", () => {
    expect(sent("SELECT 1", 0, undefined)).toBe("SELECT 1");
    expect(sent("SELECT * FROM shop.dog", 0, undefined, "id")).toBe("SELECT * FROM shop.dog ORDER BY `id`");
  });

  test.each([
    "SELECT TOP 5 id FROM shop.dog",
    "SELECT ALL TOP (5) id FROM shop.dog",
    "SELECT a FROM t WHERE b = 1 LIMIT 5 OFFSET 2",
    "SELECT a FROM t ORDER BY a OFFSET 1 ROWS FETCH NEXT 5 ROWS ONLY",
  ])("a statement with a bound of its own keeps it: %s", (text) => {
    expect(sent(text, 10, 51, "id")).toBe(text);
  });
});
