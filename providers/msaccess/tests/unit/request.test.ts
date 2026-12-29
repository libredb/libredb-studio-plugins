/** The editor's text: what is taken, and that whatever is not is refused without a word of it. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";

const names = (count: number) => Array.from({ length: count }, (_, at) => `c${at}`);
const all = (count: number, value: unknown) => Object.fromEntries(names(count).map((name) => [name, value]));

describe("a request that is taken", () => {
  test("reads a table, with or without columns and conditions", () => {
    expect(readRequest('{"read": "Orders"}')).toEqual({ kind: "read", table: "Orders", columns: null, where: [] });
    const text =
      '{"where": {"City": "Ankara", "Q": {"gte": 5, "lt": 10.5}, "N": null}, "columns": ["Id"], "read": "O"}';
    expect(readRequest(text)).toEqual({
      kind: "read",
      table: "O",
      columns: ["Id"],
      where: [
        { column: "City", operator: "eq", value: "Ankara" },
        { column: "Q", operator: "gte", value: 5 },
        { column: "Q", operator: "lt", value: 10.5 },
        { column: "N", operator: "eq", value: null },
      ],
    });
  });

  test("counts a table", () => {
    expect(readRequest('{"count": "O", "where": {"Paid": {"ne": true}}}')).toEqual({
      kind: "count",
      table: "O",
      where: [{ column: "Paid", operator: "ne", value: true }],
    });
  });

  test("may be as large as the limits say", () => {
    expect(readRequest(JSON.stringify({ read: "O", columns: names(255), where: all(20, 1) })).where).toHaveLength(20);
    const text = `{"read": "O"}`;
    expect(readRequest(text.padEnd(256 * 1024)).table).toBe("O");
  });

  test("may name a column __proto__, which is a name like any other", () => {
    expect(readRequest('{"read": "O", "where": {"__proto__": 5}}').where).toEqual([
      { column: "__proto__", operator: "eq", value: 5 },
    ]);
  });
});

describe("a request that is refused", () => {
  const ONE_OF_TWO = 'A request has either "read" or "count"';
  const WHERE = '"where" is an object of 1 to 20 columns';
  test.each([
    ["no JSON", "SELECT * FROM Secret", "A request is one JSON object"],
    ["a list", '["Secret"]', "A request is one JSON object"],
    ["null", "null", "A request is one JSON object"],
    ["nothing", "", "A request is one JSON object"],
    ["neither read nor count", '{"table": "Secret"}', ONE_OF_TWO],
    ["both", '{"read": "Secret", "count": "Secret"}', ONE_OF_TWO],
    ["a table that is no text", '{"read": 5}', ONE_OF_TWO],
    ["a table that is null", '{"read": null}', ONE_OF_TWO],
    ["an unknown member", '{"read": "O", "Secret": 1}', '"read" takes columns and where'],
    ["a member named __proto__", '{"read": "O", "__proto__": {"Secret": 1}}', '"read" takes columns and where'],
    ["columns of a count", '{"count": "O", "columns": ["Secret"]}', '"count" takes where'],
    ["a member twice", '{"read": "O", "where": {"Secret": 1, "Secret": 2}}', "is written twice"],
    ["columns that are a text", '{"read": "O", "columns": "Secret"}', '"columns" is a list of 1 to 255'],
    ["no column", '{"read": "O", "columns": []}', '"columns" is a list'],
    ["a column twice", '{"read": "O", "columns": ["Secret", "Secret"]}', '"columns" is a list'],
    ["a column that is a number", '{"read": "O", "columns": [5]}', '"columns" is a list'],
    ["too many columns", JSON.stringify({ read: "O", columns: names(256) }), '"columns" is a list'],
    ["conditions that are a list", '{"read": "O", "where": ["Secret"]}', WHERE],
    ["no condition", '{"read": "O", "where": {}}', WHERE],
    ["conditions that are null", '{"read": "O", "where": null}', WHERE],
    ["too many conditions", JSON.stringify({ read: "O", where: all(21, 1) }), WHERE],
    ["an unknown operator", '{"read": "O", "where": {"a": {"Secret": 1}}}', "A condition has 1 to 4 of eq, ne"],
    ["no operator", '{"read": "O", "where": {"a": {}}}', "A condition has 1 to 4"],
    [
      "too many operators",
      '{"read": "O", "where": {"a": {"eq": 1, "ne": 1, "lt": 1, "gt": 1, "gte": 1}}}',
      "A condition has 1 to 4",
    ],
    ["a value that is a list", '{"read": "O", "where": {"a": ["Secret"]}}', "A condition is compared with"],
    [
      "a value that is an object",
      '{"read": "O", "where": {"a": {"eq": {"Secret": 1}}}}',
      "A condition is compared with",
    ],
    ["an order against null", '{"read": "O", "where": {"a": {"lt": null}}}', "null is for eq and ne"],
    ["a number past 2^53", '{"read": "O", "where": {"a": 9007199254740993}}', "Write this number between quotes"],
    ["a number of too many digits", '{"read": "O", "where": {"a": 0.12345678901234567891}}', "between quotes"],
    ["a text that is too long", `{"read": "Secret"}${" ".repeat(256 * 1024)}`, "A request is at most 256 KiB."],
  ])("%s", (_, text, words) => {
    let told: unknown;
    try {
      readRequest(text);
    } catch (error) {
      told = error;
    }
    expect(told).toMatchObject({ kind: "refused-before-send", message: expect.stringContaining(words) });
    expect((told as Error).message).toEndWith(" Nothing was read.");
    expect((told as Error).message).not.toContain("Secret");
  });
});
