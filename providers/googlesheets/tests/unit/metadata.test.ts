import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import { findSource, MAX_SOURCES, readSpreadsheet, type Source, standsAs } from "../../src/metadata";
import { gridRange } from "../helpers/cells";
import { failure } from "../helpers/failure";

const sheet = (sheetId: number, title: string, more: object = {}, beside: object = {}): JsonObject => ({
  properties: {
    ...(sheetId === 0 ? {} : { sheetId }),
    title,
    index: sheetId,
    sheetType: "GRID",
    gridProperties: { rowCount: 100, columnCount: 10 },
    ...more,
  },
  ...beside,
});
const read = (sheets: unknown, more: object = {}) => readSpreadsheet({ sheets, ...more });

describe("a spreadsheet", () => {
  test("lists its sheets in their own order, and tables and named ranges by name", () => {
    const { sources, found } = read(
      [
        sheet(2, "Last"),
        sheet(
          0,
          "First",
          {},
          {
            tables: [
              { name: "Zeta", range: gridRange(0, 2, 1, 9, 4), rowsProperties: { footerColorStyle: {} } },
              { name: "Alpha", range: gridRange(0, 0, 0, 2, 2), rowsProperties: { headerColorStyle: {} } },
            ],
          },
        ),
        sheet(1, "Hidden", { hidden: true }),
      ],
      { namedRanges: [{ name: "Rates", range: { sheetId: 1, startColumnIndex: 2 } }] },
    );
    expect(sources.map(({ kind, name, hidden, footer }) => [kind, name, hidden, footer])).toEqual([
      ["sheet", "First", false, false],
      ["sheet", "Hidden", true, false],
      ["sheet", "Last", false, false],
      ["table", "Alpha", false, false],
      ["table", "Zeta", false, true],
      ["range", "Rates", true, false],
    ]);
    expect(found).toEqual({ sheet: 3, table: 2, range: 1 });
    // A range without an end runs to the end of the grid.
    expect(sources.at(-1)).toMatchObject({ title: "Hidden", sheetId: 1, top: 0, left: 2, bottom: 100, right: 10 });
    expect(sources[4]).toMatchObject({ title: "First", top: 2, left: 1, bottom: 9, right: 4 });
  });

  test("counts the sheets without a grid, and lists neither them nor what stands on them", () => {
    const chart = { sheetType: "OBJECT", gridProperties: undefined };
    const { sources, unreadSheets, hiddenSheets, gridCells } = read(
      [sheet(0, "Orders"), sheet(1, "Chart", chart), sheet(2, "Connected", { sheetType: "DATA_SOURCE" })],
      { namedRanges: [{ name: "OnChart", range: gridRange(1, 0, 0, 2, 2) }] },
    );
    expect(sources.map(({ name }) => name)).toEqual(["Orders"]);
    expect({ unreadSheets, hiddenSheets, gridCells }).toEqual({ unreadSheets: 2, hiddenSheets: 0, gridCells: 1_000 });
  });

  test("cuts a range to its grid, and leaves out one that is wholly outside", () => {
    const namedRanges = [
      { name: "Long", range: gridRange(0, 90, 0, 500, 50) },
      { name: "Outside", range: gridRange(0, 100, 0, 200, 2) },
    ];
    const { sources } = read([sheet(0, "Orders")], { namedRanges });
    expect(findSource({ sources } as never, "range", "Long")).toMatchObject({ top: 90, bottom: 100, right: 10 });
    expect(findSource({ sources } as never, "range", "Outside")).toBeUndefined();
  });

  test("tells a name of one kind from the same name of another", () => {
    const tables = [{ name: "Orders", range: gridRange(0, 5, 0, 9, 2) }];
    const spreadsheet = read([sheet(0, "Orders", {}, { tables })]);
    expect(findSource(spreadsheet, "table", "Orders")?.top).toBe(5);
    expect(findSource(spreadsheet, "sheet", "Orders")?.top).toBe(0);
    expect(findSource(spreadsheet, "range", "Orders")).toBeUndefined();
    expect(findSource(spreadsheet, "sheet", "orders")).toBeUndefined();
  });

  test("lists at most 20,000 objects and counts them all", () => {
    const namedRanges = Array.from({ length: MAX_SOURCES }, (_, at) => ({
      name: `r${at}`,
      range: gridRange(0, 0, 0, 1, 1),
    }));
    const { sources, found } = read([sheet(0, "Orders")], { namedRanges });
    expect(sources).toHaveLength(MAX_SOURCES);
    expect(found.range).toBe(MAX_SOURCES);
  });

  test("names its language and zone only where they have the form of one", () => {
    const of = (locale: string, timeZone: string) => {
      const { locale: language, timeZone: zone } = read([sheet(0, "a")], { properties: { locale, timeZone } });
      return [language, zone];
    };
    expect(of("tr_TR", "Europe/Istanbul")).toEqual(["tr_TR", "Europe/Istanbul"]);
    expect(of("a person", "somebody@example.org")).toEqual([undefined, undefined]);
  });

  test.each([
    ["sheets that are no list", {}],
    ["a sheet without properties", [{}]],
    ["a sheet without a title", [sheet(0, 5 as never)]],
    ["a sheet without a grid", [sheet(0, "a", { gridProperties: undefined })]],
    ["a grid without a row", [sheet(0, "a", { gridProperties: { columnCount: 5 } })]],
    ["two sheets of one id", [sheet(0, "a"), sheet(0, "b")]],
    ["a table without a range", [sheet(0, "a", {}, { tables: [{ name: "t" }] })]],
  ])("with %s is not Google's", async (_what, sheets) => {
    expect((await failure(() => read(sheets))).message).toContain("did not answer as");
  });
});

test("of two named ranges with one name the first is read", () => {
  const { sources, found } = readSpreadsheet({
    sheets: [{ properties: { title: "a", gridProperties: { rowCount: 10, columnCount: 5 } } }],
    namedRanges: [
      { name: "Twice", range: { startRowIndex: 1, endRowIndex: 2 } },
      { name: "Twice", range: { startRowIndex: 7, endRowIndex: 9 } },
    ],
  });
  expect(found.range).toBe(1);
  expect(sources.find(({ kind }) => kind === "range")).toMatchObject({ name: "Twice", top: 1, bottom: 2 });
});

describe("where an answer with cells has a table or a named range", () => {
  const FOOTER = { rowsProperties: { footerColorStyle: {} } };
  const place = (top: number, left: number, bottom: number, right: number) => ({
    name: "Same",
    range: gridRange(0, top, left, bottom, right),
  });
  const spreadsheet = read([sheet(0, "First", {}, { tables: [{ ...place(1, 1, 9, 4), ...FOOTER }] })], {
    namedRanges: [place(2, 2, 5, 5)],
  });
  const [table, range] = (["table", "range"] as const).map((kind) => findSource(spreadsheet, kind, "Same")) as [
    Source,
    Source,
  ];

  test("each side of it and a table's footer are held against what is known", () => {
    const stands = (tables: object) => standsAs(table, {}, { tables: [tables] });
    expect(stands({ ...place(1, 1, 9, 4), ...FOOTER })).toBe(true);
    for (const [top, left, bottom, right] of [
      [0, 1, 9, 4],
      [1, 0, 9, 4],
      [1, 1, 10, 4],
      [1, 1, 9, 5],
    ] as const) {
      expect(stands({ ...place(top, left, bottom, right), ...FOOTER })).toBe(false);
    }
    expect(stands(place(1, 1, 9, 4))).toBe(false);
  });

  test("a table is looked for among the tables, and a named range among the named ranges", () => {
    const body = { namedRanges: [place(2, 2, 5, 5)] };
    const tables = [{ ...place(1, 1, 9, 4), ...FOOTER }];
    expect([standsAs(table, body, { tables }), standsAs(range, body, { tables })]).toEqual([true, true]);
    expect([standsAs(table, body, {}), standsAs(range, {}, { tables })]).toEqual([undefined, undefined]);
    // It names cells of another sheet by now.
    expect(standsAs(range, { namedRanges: [{ name: "Same", range: gridRange(7, 2, 2, 5, 5) }] }, {})).toBe(false);
  });
});
