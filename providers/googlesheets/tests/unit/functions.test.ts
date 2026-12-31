import { describe, expect, test } from "bun:test";
import { GOOGLE_SHEETS_FUNCTIONS } from "../../src/functions";
import { objectPath, readObjectPath } from "../../src/object-path";
import { readRequest, SOURCE_KINDS } from "../../src/request";
import { failure } from "../helpers/failure";

const { googleSheetsTableRequest: table, googleSheetsSelectRequest: select } = GOOGLE_SHEETS_FUNCTIONS.googlesheets;
const NAMES = [
  "Orders",
  "a:b",
  'say "hi"',
  "back\\slash",
  "two\nlines",
  "zero\u200bwidth",
  "turned\u202earound",
  "\u2028",
  "\u{1f600}",
  "\u{e0001}tag",
  "{}",
];
const UNSHOWN = /[^\n\P{Cc}]|[\p{Cf}\u2028\u2029]/u;

describe("the requests Studio writes", () => {
  test.each(SOURCE_KINDS.flatMap((kind) => NAMES.map((name) => [kind, name] as const)))(
    "for the %s %j are ones the package reads, with nothing hidden in them",
    (kind, name) => {
      const click = table(objectPath(kind, name));
      expect(readRequest(click)).toMatchObject({ kind, name });
      const columns = NAMES.map((column) => ({ name: column, type: "text" }));
      const generated = select(objectPath(kind, name), columns);
      expect(readRequest(generated)).toMatchObject({ kind, name, columns: NAMES });
      for (const text of [click, generated]) expect(text).not.toMatch(UNSHOWN);
    },
  );

  test("a click names the object alone, and Generate Query its columns, one below the other", () => {
    expect(table(["sheet:Orders"])).toBe('{"sheet": "Orders"}');
    expect(select(["sheet:Orders"])).toBe('{"sheet": "Orders"}');
    expect(
      select(
        ["table:Orders"],
        [
          { name: "Id", type: "number" },
          { name: "Total", type: "number" },
        ],
      ),
    ).toBe('{\n  "table": "Orders",\n  "columns": [\n    "Id",\n    "Total"\n  ]\n}');
  });

  test("at most 50 columns are named", () => {
    const columns = Array.from({ length: 80 }, (_, at) => ({ name: `c${at}`, type: "text" }));
    expect(readRequest(select(["sheet:a"], columns)).columns).toHaveLength(50);
  });
});

test.each([[[]], [["Orders"]], [["view:a"]], [["sheet:a", "b"]], [[":a"]]])("%j names no object", async (path) => {
  expect((await failure(() => readObjectPath(path))).kind).toBe("refused-before-send");
});
