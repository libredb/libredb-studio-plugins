/** Runs over the scripted server: which rows are shown, which are asked for, and what is told of them. */
import { afterEach, describe, expect, test } from "bun:test";
import { fault, formula, gridRange, number, sheet, text } from "../helpers/cells";
import {
  type Cell,
  type FakeSheet,
  type FakeSpreadsheet,
  googleError,
  quotaError,
  spreadsheetOf,
} from "../helpers/fake-google-sheets";
import { pull, refusalOf } from "../helpers/served";
import { openSession, type Session } from "../helpers/session";

let session: Session | undefined;
afterEach(async () => {
  const last = session;
  session = undefined;
  await last?.close();
});
const on = async (...sheets: FakeSheet[]): Promise<Session> => (session = await openSession(spreadsheetOf(...sheets)));
const onFile = async (spreadsheet: FakeSpreadsheet) => (session = await openSession(spreadsheet));
/** The rectangles of the reads of cells, without the sheet's name. */
const asked = ({ google }: Session): string[][] =>
  google.reads
    .filter(({ ranges }) => ranges.length > 0)
    .map(({ ranges }) => ranges.map((range) => range.replace(/^.*!/, "")));

const ORDERS = [
  ["Id", "Customer", null, "Total"],
  [1, "Ada", null, 19.9],
  [2, "Bo", null, 5],
  [null, null, null, null],
  [4, "Cy", null, 7],
];
/** A sheet of numbers: column A holds its row. */
const LARGE = (rows: number, columns: number, more: Partial<FakeSheet> = {}): FakeSheet => ({
  id: 0,
  title: "Large",
  rows,
  columns,
  make: (row, column): Cell => (row === 0 ? text(`c${column + 1}`) : number(column === 0 ? row + 1 : column)),
  ...more,
});

describe("a sheet as a table", () => {
  test("has the names of its first row, nulls for what is empty, and nothing behind its last filled row", async () => {
    const { read } = await on(sheet(0, "Orders", ORDERS));
    expect(await read({ sheet: "Orders" })).toEqual({
      columns: ["Id", "Customer", "C", "Total"],
      rows: [
        [1, "Ada", null, 19.9],
        [2, "Bo", null, 5],
        [null, null, null, null],
        [4, "Cy", null, 7],
      ],
      warnings: [],
      rowCount: 4,
      bounded: false,
    });
  });

  test("of an ordinary size is one request of its header and all that is below", async () => {
    const it = await on(sheet(0, "It's a test!", ORDERS));
    await it.read({ sheet: "It's a test!" }, { page: { limit: 50, offset: 0 } });
    expect(asked(it)).toEqual([["A1:Z1", "A2:Z1000"]]);
    expect(it.google.reads.at(-1)?.ranges[0]).toBe("'It''s a test!'!A1:Z1");
  });

  test("shows a column behind the last header only where a value stands in it", async () => {
    const { read } = await on(sheet(0, "a", [["Id"], [1, null, null, "note"]]));
    expect(await read({ sheet: "a" })).toMatchObject({ columns: ["Id", "D"], rows: [[1, "note"]] });
  });

  test("without a value is a result without a column or a row", async () => {
    const { read } = await on(sheet(0, "Empty", []));
    expect(await read({ sheet: "Empty" })).toMatchObject({ columns: [], rows: [], rowCount: 0, warnings: [] });
  });

  test("of one row is its columns alone", async () => {
    const it = await on(sheet(0, "a", [["Id", "Name"]], { rows: 1 }));
    expect(await it.read({ sheet: "a" })).toMatchObject({ columns: ["Id", "Name"], rows: [], rowCount: 0 });
    expect(asked(it)).toEqual([["A1:Z1"]]);
  });

  test("shows its last grid row", async () => {
    const { read } = await on(sheet(0, "a", [["Id"], [1], [2]], { rows: 3, columns: 1 }));
    expect((await read({ sheet: "a" })).rows).toEqual([[1], [2]]);
  });

  test("may be hidden, and hidden is no reason to leave it out", async () => {
    const { read } = await on(sheet(0, "a", []), sheet(1, "Secret", [["Id"], [1]], { hidden: true }));
    expect((await read({ sheet: "Secret" })).rows).toEqual([[1]]);
  });
});

describe("what a request narrows", () => {
  test('"headerRow" names another row, and 0 none', async () => {
    const it = await on(sheet(0, "a", [["a report"], [], ["Id", "Name"], [1, "Ada"]]));
    expect(await it.read({ sheet: "a", headerRow: 3 })).toMatchObject({ columns: ["Id", "Name"], rows: [[1, "Ada"]] });
    expect(await it.read({ sheet: "a", headerRow: 0 })).toMatchObject({
      columns: ["A", "B"],
      rows: [
        ["a report", null],
        [null, null],
        ["Id", "Name"],
        [1, "Ada"],
      ],
    });
  });

  test('"cells" names a rectangle, whose names still come from the header row', async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    expect(await it.read({ sheet: "Orders", cells: "B3:D5" })).toMatchObject({
      columns: ["Customer", "C", "Total"],
      rows: [
        ["Bo", null, 5],
        [null, null, null],
        ["Cy", null, 7],
      ],
    });
    expect(await it.read({ sheet: "Orders", cells: "A:B", headerRow: 0 })).toMatchObject({ columns: ["A", "B"] });
    expect(asked(it)).toEqual([["B1:D1", "B3:D5"], ["A1:B1000"]]);
  });

  test("a rectangle is cut to the grid, and one that is outside is refused with the sheet's size", async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    expect((await it.read({ sheet: "Orders", cells: "A5:ZZ9999" })).rows).toEqual([[4, "Cy", null, 7]]);
    for (const cells of ["A1001:B1002", "AA1:AB5"]) {
      const { kind, message } = await refusalOf(it.execute({ sheet: "Orders", cells }));
      expect(kind).toBe("query");
      expect(message).toBe('"cells" is outside the sheet. The sheet has 1,000 rows and 26 columns.');
    }
    expect((await refusalOf(it.execute({ sheet: "Orders", cells: "A1:B1" }))).message).toContain(
      "below the header row",
    );
    expect((await refusalOf(it.execute({ sheet: "Orders", headerRow: 1_001 }))).message).toContain("below the sheet");
  });

  test('"columns" reads from the first to the last of them, in the order wanted', async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    expect(await it.read({ sheet: "Orders", columns: ["Total", "Customer"] })).toMatchObject({
      columns: ["Total", "Customer"],
      rows: [
        [19.9, "Ada"],
        [5, "Bo"],
        [null, null],
        [7, "Cy"],
      ],
    });
    expect(asked(it)).toEqual([["A1:Z1"], ["B1:D1", "B2:D1000"]]);
  });

  test("a row whose wanted columns are empty at the end is left out, whatever the others hold", async () => {
    const it = await on(
      sheet(0, "a", [
        ["Id", "Note", "Name"],
        [1, "x", "Ada"],
        [2, "y"],
      ]),
    );
    expect((await it.read({ sheet: "a", columns: ["Name"] })).rows).toEqual([["Ada"]]);
  });

  test("columns of a sheet without a header row are its letters, and cost no request of their own", async () => {
    const it = await on(sheet(0, "a", [[1, 2, 3]]));
    expect((await it.read({ sheet: "a", headerRow: 0, columns: ["C"] })).rows).toEqual([[3]]);
    expect(asked(it)).toEqual([["C1:C1000"]]);
    expect((await refusalOf(it.execute({ sheet: "a", headerRow: 0, columns: ["Name"] }))).message).toContain("letters");
  });

  test("a column that is not there is refused with the row that was read, and is not repeated", async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    const { message } = await refusalOf(it.execute({ sheet: "Orders", columns: ["MARKED"] }));
    expect(message).toBe(
      'The header row has no column with one of the names in "columns". Row 1 is read as the header; "headerRow" names another.',
    );
  });

  test('"show" answers the formulas, or each text as Google shows it', async () => {
    const it = await on(
      sheet(0, "a", [["Sum"], [formula("=1+2", number(3))], [formula("=1/0", fault("DIVIDE_BY_ZERO"))]]),
    );
    expect(await it.read({ sheet: "a", show: "formulas" })).toMatchObject({ rows: [["=1+2"], ["=1/0"]], warnings: [] });
    expect((await it.read({ sheet: "a", show: "text" })).rows).toEqual([["shown 3"], ["#ERROR"]]);
    expect((await it.read({ sheet: "a" })).rows).toEqual([[3], ["#DIV/0!"]]);
  });

  test("a sheet of more than 2,000 columns is read by its columns or a rectangle alone", async () => {
    const it = await on(LARGE(3, 2_001));
    expect((await refusalOf(it.execute({ sheet: "Large" }))).message).toStartWith("This sheet has 2,001 columns");
    expect(await it.read({ sheet: "Large", columns: ["c2001"] })).toMatchObject({
      columns: ["c2001"],
      rows: [[2_000], [2_000]],
    });
    expect((await it.read({ sheet: "Large", cells: "A2:B2" })).rows).toEqual([[2, 1]]);
  });
});

describe("a table and a named range", () => {
  const cells = [
    [null, null, null, null],
    [null, "Id", "Total", "beside"],
    [null, 1, 10, "beside"],
    [null, 2, 20, "beside"],
    [null, null, 30, "beside"],
  ];
  const file = (footer: boolean): FakeSpreadsheet => ({
    ...spreadsheetOf(
      sheet(5, "Sheet", cells, {
        tables: [
          {
            tableId: "t",
            name: "Invoices",
            range: gridRange(5, 1, 1, 5, 3),
            ...(footer ? { rowsProperties: { footerColorStyle: { rgbColor: {} } } } : {}),
          },
        ],
      }),
    ),
    namedRanges: [{ namedRangeId: "r", name: "Rates", range: gridRange(5, 2, 1, 4, 3) }],
  });

  test("a table has its own header row, and its footer is left out and told", async () => {
    const it = await onFile(file(true));
    expect(await it.read({ table: "Invoices" })).toEqual({
      columns: ["Id", "Total"],
      rows: [
        [1, 10],
        [2, 20],
      ],
      warnings: ["The table's footer row is not shown."],
      rowCount: 2,
      bounded: false,
    });
    expect(asked(it)).toEqual([["B2:C2", "B3:C4"]]);
  });

  test("a table without a footer shows its last row", async () => {
    const { read } = await onFile(file(false));
    expect(await read({ table: "Invoices" })).toMatchObject({
      rows: [
        [1, 10],
        [2, 20],
        [null, 30],
      ],
      warnings: [],
    });
  });

  test("a named range goes by letters, and by the names of a row that is named", async () => {
    const { read } = await onFile(file(false));
    expect(await read({ range: "Rates" })).toMatchObject({
      columns: ["B", "C"],
      rows: [
        [1, 10],
        [2, 20],
      ],
    });
    expect(await read({ range: "Rates", headerRow: 2 })).toMatchObject({
      columns: ["Id", "Total"],
      rows: [
        [1, 10],
        [2, 20],
      ],
    });
  });

  test("a name that is not there is looked for in a fresh answer first", async () => {
    const it = await onFile(file(false));
    expect((await refusalOf(it.execute({ table: "Rates" }))).message).toBe(
      "The spreadsheet has no table of this name. Refresh the tree.",
    );
    expect(it.google.reads).toHaveLength(2);
    it.google.spreadsheet.sheets.push(sheet(9, "New", [["Id"], [1]]));
    expect((await it.read({ sheet: "New" })).rows).toEqual([[1]]);
  });
});

describe("pages", () => {
  test("follow each other without a row left out or shown twice, and need nothing held", async () => {
    const it = await on(LARGE(60_000, 3));
    const pages = [0, 500, 59_500].map((offset) => ({ limit: 500, offset }));
    const read = await Promise.all(pages.map((page) => it.read({ sheet: "Large" }, { page })));
    expect(read.map(({ rows }) => [rows.length, rows[0]?.[0], rows.at(-1)?.[0]])).toEqual([
      [500, 2, 501],
      [500, 502, 1_001],
      [499, 59_502, 60_000],
    ]);
    expect(read.map(({ rowCount }) => rowCount)).toEqual([undefined, undefined, undefined]);
  });

  test("an offset past the end answers no rows, with the columns there are", async () => {
    const { read } = await on(sheet(0, "Orders", ORDERS));
    for (const offset of [999, 5_000]) {
      expect(await read({ sheet: "Orders" }, { page: { limit: 50, offset } })).toMatchObject({
        rows: [],
        warnings: [],
      });
    }
    expect((await read({ sheet: "Orders" }, { page: { limit: 50, offset: 999 } })).columns).toEqual([
      "Id",
      "Customer",
      "C",
      "Total",
    ]);
    expect(await read({ sheet: "Orders", headerRow: 0 }, { page: { limit: 50, offset: 5_000 } })).toMatchObject({
      rows: [],
    });
  });

  test("an offset behind the last filled row of the grid answers no rows", async () => {
    const { read } = await on(sheet(0, "Orders", ORDERS));
    expect((await read({ sheet: "Orders" }, { page: { limit: 50, offset: 100 } })).rows).toEqual([]);
  });

  test("a page of rows without a value shows them where a filled one follows, over the edge of a block too", async () => {
    const gap = LARGE(100_000, 1, {
      make: (row): Cell | null => (row === 0 ? text("n") : row < 48 || row > 60 ? number(row + 1) : null),
    });
    const it = await on(gap);
    const first = await it.read({ sheet: "Large" }, { page: { limit: 50, offset: 0 } });
    expect(first.rows.map(([value]) => value)).toEqual([
      ...Array.from({ length: 47 }, (_, at) => at + 2),
      null,
      null,
      null,
    ]);
    const second = await it.read({ sheet: "Large" }, { page: { limit: 50, offset: 50 } });
    expect(second.rows.map(([value]) => value).slice(0, 12)).toEqual([...Array(10).fill(null), 62, 63]);
    expect(second.rows).toHaveLength(50);
  });

  test("a page never holds more rows than were asked for", async () => {
    const { execute } = await on(sheet(0, "Orders", ORDERS));
    for (const limit of [1, 2, 3, 4]) {
      const [result] = (await execute({ sheet: "Orders" }, { page: { limit, offset: 0 } })).results;
      const { rows, done } = await pull(result!);
      expect([rows.length, done]).toEqual([limit, true]);
      await result!.close();
    }
  });
});

describe("a large sheet", () => {
  test("is read block by block to its end, each row once", async () => {
    const it = await on(LARGE(5_000, 25));
    const { rows, rowCount, warnings, bounded } = await it.read({ sheet: "Large" });
    expect(rows.map(([row]) => row)).toEqual(Array.from({ length: 4_999 }, (_, at) => at + 2));
    expect({ rowCount, warnings, bounded }).toEqual({ rowCount: 4_999, warnings: [], bounded: false });
    expect(asked(it)).toEqual([
      ["A1:Y1", "A2:Y2000"],
      ["A1:Y1", "A2001:Y3999"],
      ["A1:Y1", "A4000:Y5000"],
    ]);
  });

  test("adds a column with the first row that has a value in it", async () => {
    const it = await on(
      LARGE(5_000, 25, {
        make: (row, column): Cell | null => {
          if (row === 0) return column < 2 ? text(`c${column + 1}`) : null;
          if (column < 2) return number(row);
          return (column === 9 && row >= 3_000) || (column === 4 && row >= 4_500) ? text("late") : null;
        },
      }),
    );
    const { columns, rows } = await it.read({ sheet: "Large" });
    expect(columns).toEqual(["c1", "c2", "J", "E"]);
    expect([rows[0], rows[2_999], rows.at(-1)]).toEqual([
      [1, 1],
      [3_000, 3_000, "late"],
      [4_999, 4_999, "late", "late"],
    ]);
  });

  test("whose rows end early is looked at for three blocks more, and says which rows hold nothing", async () => {
    const it = await on(LARGE(100_000, 25, { make: (row): Cell | null => (row < 3 ? number(row) : null) }));
    const { rows, warnings, bounded, rowCount } = await it.read({ sheet: "Large", headerRow: 0 });
    expect(rows).toHaveLength(3);
    expect({ bounded, rowCount }).toEqual({ bounded: true, rowCount: undefined });
    expect(warnings).toEqual([
      'No value stands in rows 4 to 8000. Rows further down were not read; "cells" can name them.',
    ]);
    expect(asked(it)).toHaveLength(4);
  });

  test("shows the empty rows between two filled ones that stand in different blocks", async () => {
    const it = await on(
      LARGE(5_000, 25, { make: (row): Cell | null => (row < 3 || row === 4_500 ? number(row) : null) }),
    );
    const { rows, warnings, rowCount } = await it.read({ sheet: "Large", headerRow: 0 });
    expect(asked(it).length).toBeGreaterThan(2);
    expect(rows).toHaveLength(4_501);
    expect([rows[2]?.[0], rows[3]?.[0], rows[4_499]?.[0], rows[4_500]?.[0]]).toEqual([2, null, null, 4_500]);
    expect({ warnings, rowCount }).toEqual({ warnings: [], rowCount: 4_501 });
  });

  test("is read on behind each filled row, however many blocks without one were met before", async () => {
    const it = await on(LARGE(14_000, 25, { make: (row): Cell | null => (row % 4_000 === 100 ? number(row) : null) }));
    const { rows, warnings, bounded } = await it.read({ sheet: "Large", headerRow: 0 });
    expect({ rows: rows.length, warnings, bounded }).toEqual({ rows: 12_101, warnings: [], bounded: false });
  });

  test("counts a merged area among empty rows once a later block shows them", async () => {
    const make = (row: number): Cell | null => (row < 3 || row === 4_500 ? number(row) : null);
    const it = await on(LARGE(5_000, 25, { make, merges: [gridRange(0, 1_000, 0, 1_002, 1)] }));
    expect((await it.read({ sheet: "Large", headerRow: 0 })).warnings).toEqual([
      "1 merged area touches these rows: the value stands in its first cell.",
    ]);
  });

  test("has the time of a statement for its first rows, and that of each call for the others", async () => {
    session = await openSession(spreadsheetOf(LARGE(5_000, 25)), { statementTimeoutMs: 700 });
    const [result] = (await session.execute({ sheet: "Large" })).results;
    await pull(result!);
    await Bun.sleep(800);
    expect((await pull(result!)).rows.length).toBeGreaterThan(0);
    await result!.close();
  });

  test("ends at the 40th request and names the rectangle that is left", async () => {
    const it = await on(LARGE(100_000, 25));
    const { rows, warnings, bounded, rowCount } = await it.read({ sheet: "Large" });
    expect(asked(it)).toHaveLength(40);
    expect(rows).toHaveLength(40 * 1_999);
    expect({ bounded, rowCount }).toEqual({ bounded: true, rowCount: undefined });
    expect(warnings).toEqual([
      'Reading stopped after 40 requests, at row 79961 of 100000, to leave some of Google\'s reads per minute to others. Go on with "cells": "A79962:Y100000".',
    ]);
    const rest = await it.read({ sheet: "Large", cells: "A79962:Y100000" });
    expect([rest.rows[0]?.[0], rest.rows.at(-1)?.[0]]).toEqual([79_962, 100_000]);
    expect(rest.columns).toHaveLength(25);
  }, 30_000);

  test("whose answer is too large is asked for with an eighth of the rows, and goes on with those", async () => {
    const it = await on(LARGE(1_000, 26));
    const large = { status: 200, body: { spreadsheetId: "x".repeat(33 * 1_048_576) } };
    it.google.instead = ({ ranges }) => {
      const [, first, last] = /!A(\d+):Z(\d+)$/.exec(ranges.at(-1) ?? "") ?? [];
      return Number(last) - Number(first) > 100 ? large : undefined;
    };
    const { rows } = await it.read({ sheet: "Large" }, { page: { limit: 200, offset: 0 } });
    expect(rows.map(([row]) => row)).toEqual(Array.from({ length: 200 }, (_, at) => at + 2));
    // 999 rows, then an eighth of them, then an eighth of those, with which the 200 rows of the page are read.
    const blocks = Array.from({ length: Math.ceil(200 / 15) }, (_, at) => `A${2 + 15 * at}:Z${16 + 15 * at}`);
    expect(asked(it).map(([, rectangle]) => rectangle)).toEqual(["A2:Z1000", "A2:Z125", ...blocks]);
    it.google.instead = ({ ranges }) => (ranges.length > 0 ? large : undefined);
    const { kind, message } = await refusalOf(it.execute({ sheet: "Large" }));
    expect(kind).toBe("byte-budget-refusal");
    expect(message).toStartWith("One row of this sheet is larger than 32 MiB");
  }, 30_000);
});

describe("a sheet that is edited while it is read", () => {
  const cellReads = (count: number, change: () => void) => {
    let seen = 0;
    return ({ ranges }: { ranges: readonly string[] }) => {
      if (ranges.length > 0 && (seen += 1) === count) change();
      return undefined;
    };
  };

  test("with a row more between two blocks says so and goes on to the new end", async () => {
    const it = await on(LARGE(5_000, 25));
    const [large] = it.google.spreadsheet.sheets;
    it.google.instead = cellReads(2, () => (large!.rows = 5_001));
    const { rows, warnings } = await it.read({ sheet: "Large" });
    expect(rows.at(-1)?.[0]).toBe(5_001);
    expect(warnings).toEqual([
      "The number of rows changed while this result was read. Rows may be missing or appear twice.",
    ]);
  });

  test("with fewer rows than the next block asks for ends where the sheet does", async () => {
    const it = await on(LARGE(5_000, 25));
    const [large] = it.google.spreadsheet.sheets;
    it.google.instead = cellReads(3, () => (large!.rows = 4_500));
    const { rows, warnings } = await it.read({ sheet: "Large" });
    expect(rows.at(-1)?.[0]).toBe(4_500);
    expect(warnings).toHaveLength(1);
  });

  test("with a row more between two pages says so on the later one, and only there", async () => {
    const it = await on(LARGE(60_000, 3));
    const page = (offset: number) => it.read({ sheet: "Large" }, { page: { limit: 500, offset } });
    expect((await page(0)).warnings).toEqual([]);
    expect((await page(500)).warnings).toEqual([]);
    it.google.spreadsheet.sheets[0]!.rows = 60_001;
    expect((await page(1_000)).warnings).toEqual([
      "The number of rows changed while this result was read. Rows may be missing or appear twice.",
    ]);
    // Every later page of that result is as doubtful.
    expect((await page(1_500)).warnings).toHaveLength(1);
    expect((await page(0)).warnings).toEqual([]);
    expect((await page(500)).warnings).toEqual([]);
  });

  test("is held against the first page of its own request alone", async () => {
    const it = await on(LARGE(2_000, 3));
    const page = (request: object, offset: number) => it.read(request, { page: { limit: 500, offset } });
    const [names, letters] = [{ sheet: "Large" }, { sheet: "Large", headerRow: 0 }];
    await page(names, 0);
    it.google.spreadsheet.sheets[0]!.rows = 2_001;
    await page(letters, 0);
    expect((await page(letters, 500)).warnings).toEqual([]);
    expect((await page(names, 500)).warnings).toHaveLength(1);
  });

  test("whose header changed between two blocks ends as a failure", async () => {
    const it = await on(LARGE(5_000, 25));
    const [large] = it.google.spreadsheet.sheets;
    const make = large!.make!;
    it.google.instead = cellReads(
      2,
      () => (large!.make = (row, column) => (row === 0 ? text("other") : make(row, column))),
    );
    expect((await refusalOf(it.read({ sheet: "Large" }))).message).toBe(
      "The header row changed while this result was read. Run the request again.",
    );
  });

  test("that was renamed is not there under its old name, and is found under the new one", async () => {
    const it = await on(sheet(0, "Orders", ORDERS), sheet(1, "Other", []));
    it.google.spreadsheet.sheets[0]!.title = "Renamed";
    expect((await refusalOf(it.execute({ sheet: "Orders" }))).message).toBe(
      "The spreadsheet has no sheet of this name. Refresh the tree.",
    );
    expect((await it.read({ sheet: "Renamed" })).rows).toHaveLength(4);
  });

  test("whose title another sheet has taken is never read in its place unnoticed", async () => {
    const it = await on(sheet(0, "Orders", ORDERS), sheet(1, "Archive", [["Year"], [2_025]]));
    const [orders, archive] = it.google.spreadsheet.sheets;
    [orders!.title, archive!.title] = ["Archive", "Orders"];
    expect(await it.read({ sheet: "Orders" })).toMatchObject({ columns: ["Year"], rows: [[2_025]] });
    expect(it.google.reads.map(({ ranges }) => ranges.length)).toEqual([0, 2, 0, 2]);
  });

  test("that is renamed again and again ends after the second try", async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    it.google.instead = ({ ranges }) => (ranges.length > 0 ? googleError(400, "INVALID_ARGUMENT") : undefined);
    const { kind, message } = await refusalOf(it.execute({ sheet: "Orders" }));
    expect({ kind, message }).toEqual({
      kind: "query",
      message: "The sheet is no longer there under this name. Refresh the tree.",
    });
    expect(asked(it)).toHaveLength(2);
  });

  test("whose next block is refused although the sheet is as it was ends as a failure, at once", async () => {
    const it = await on(LARGE(5_000, 25));
    let blocks = 0;
    it.google.instead = ({ ranges }) =>
      ranges.length > 0 && (blocks += 1) > 1 ? googleError(400, "INVALID_ARGUMENT") : undefined;
    expect(await refusalOf(it.read({ sheet: "Large" }))).toMatchObject({
      kind: "query",
      message: "The sheet changed while this result was read. Run the request again.",
    });
    expect(asked(it)).toHaveLength(2);
  });

  test("whose title a smaller sheet has taken between two blocks ends as a failure, and mixes no rows", async () => {
    const it = await on(LARGE(5_000, 25), LARGE(4_000, 25, { id: 1, title: "Other" }));
    const [large, other] = it.google.spreadsheet.sheets;
    it.google.instead = cellReads(2, () => ([large!.title, other!.title] = ["Other", "Large"]));
    expect((await refusalOf(it.read({ sheet: "Large" }))).message).toBe(
      "The sheet changed while this result was read. Run the request again.",
    );
  });

  test("renamed between two blocks ends as a failure", async () => {
    const it = await on(LARGE(5_000, 25));
    it.google.instead = cellReads(2, () => (it.google.spreadsheet.sheets[0]!.title = "Renamed"));
    expect((await refusalOf(it.read({ sheet: "Large" }))).kind).toBe("query");
  });

  test("a wanted column that moved since it was looked up is found again", async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    await it.tree({ action: "describeMany", container: [], kind: "sheet" });
    for (const row of it.google.spreadsheet.sheets[0]!.cells as (Cell | null)[][]) row.unshift(null);
    expect((await it.read({ sheet: "Orders", columns: ["Total", "Id"] })).rows[0]).toEqual([19.9, 1]);
  });

  test("a wanted column that was added since the columns were read is found", async () => {
    const it = await on(sheet(0, "Orders", ORDERS));
    await it.tree({ action: "describeMany", container: [], kind: "sheet" });
    const [head, first] = it.google.spreadsheet.sheets[0]!.cells as (Cell | null)[][];
    [head![2], first![2]] = [text("Town"), text("Ankara")];
    expect((await it.read({ sheet: "Orders", columns: ["Town", "Id"] })).rows[0]).toEqual(["Ankara", 1]);
  });

  test("a table that moved down is found again", async () => {
    const tables = [{ name: "T", range: gridRange(0, 0, 0, 3, 1) }];
    const it = await on(sheet(0, "a", [["Id"], [1], [2]], { tables }));
    const [only] = it.google.spreadsheet.sheets;
    (only!.cells as unknown[]).unshift([]);
    only!.rows = 1_001;
    only!.tables = [{ name: "T", range: gridRange(0, 1, 0, 4, 1) }];
    expect(await it.read({ table: "T" })).toMatchObject({ columns: ["Id"], rows: [[1], [2]], warnings: [] });
  });

  const COLUMNS_CHANGED =
    "The number of columns changed while this result was read. Values may stand under the name of another column.";
  const PLACE_MOVED =
    "The table or the named range was moved or changed its size while this result was read. Rows may be missing or appear twice.";
  /** Puts a column in before column A of a sheet that is made. */
  const widen = (changed: FakeSheet) => {
    const make = changed.make!;
    changed.columns += 1;
    changed.make = (row, column) => (column === 0 ? text("NEW") : make(row, column - 1));
  };

  test("with a column more between two blocks says so", async () => {
    const it = await on(LARGE(5_000, 25));
    it.google.instead = cellReads(2, () => widen(it.google.spreadsheet.sheets[0]!));
    const { rows, warnings } = await it.read({ sheet: "Large", headerRow: 0 });
    expect([rows[1]?.[0], rows.at(-1)?.[0]]).toEqual([2, "NEW"]);
    expect(warnings).toEqual([COLUMNS_CHANGED]);
  });

  test.each([{ sheet: "Large", headerRow: 0 }, { range: "R" }])(
    "with a column more between two pages says so on the later one, and only there: %j",
    async (request) => {
      const it = await onFile({
        ...spreadsheetOf(LARGE(2_000, 3)),
        namedRanges: [{ name: "R", range: gridRange(0, 0, 0, 2_000, 3) }],
      });
      const page = (offset: number) => it.read(request, { page: { limit: 500, offset } });
      expect((await page(0)).warnings).toEqual([]);
      widen(it.google.spreadsheet.sheets[0]!);
      expect((await page(500)).warnings).toEqual([COLUMNS_CHANGED]);
      expect((await page(0)).warnings).toEqual([]);
      expect((await page(500)).warnings).toEqual([]);
    },
  );

  test("with a column more at each look says so", async () => {
    const it = await on(LARGE(10, 3));
    it.google.instead = ({ ranges }) => {
      if (ranges.length > 0) widen(it.google.spreadsheet.sheets[0]!);
      return undefined;
    };
    expect((await it.read({ sheet: "Large", headerRow: 0 })).warnings).toEqual([COLUMNS_CHANGED]);
  });

  const GROWING = [["Id"], [1], [2], [3], [4]];
  const tableTo = (bottom: number, top = 0) => [{ name: "T", range: gridRange(0, top, 0, bottom, 1) }];

  test("a table that a row was typed below shows it at once, in a sheet of the same size", async () => {
    const it = await on(sheet(0, "a", GROWING, { tables: tableTo(4) }));
    expect((await it.read({ table: "T" })).rows).toEqual([[1], [2], [3]]);
    it.google.spreadsheet.sheets[0]!.tables = tableTo(5);
    expect(await it.read({ table: "T" })).toMatchObject({ rows: [[1], [2], [3], [4]], warnings: [] });
  });

  test("a table that cells were put in above is found again, in a sheet of the same size", async () => {
    const it = await on(sheet(0, "a", GROWING, { tables: tableTo(5) }));
    const [only] = it.google.spreadsheet.sheets;
    only!.cells = [[text("Title")], ...(only!.cells as Cell[][])];
    only!.tables = tableTo(6, 1);
    expect(await it.read({ table: "T" })).toMatchObject({ columns: ["Id"], rows: [[1], [2], [3], [4]], warnings: [] });
  });

  test("a table that got a footer row leaves it out at once", async () => {
    const it = await on(sheet(0, "a", GROWING, { tables: tableTo(5) }));
    it.google.spreadsheet.sheets[0]!.tables = [{ ...tableTo(5)[0]!, rowsProperties: { footerColorStyle: {} } }];
    expect((await it.read({ table: "T" })).rows).toEqual([[1], [2], [3]]);
  });

  test("a named range that was set to other cells is read where it is now", async () => {
    const range = (top: number, bottom: number) => [{ name: "R", range: gridRange(0, top, 0, bottom, 1) }];
    const it = await onFile({ ...spreadsheetOf(sheet(0, "a", GROWING)), namedRanges: range(1, 3) });
    it.google.spreadsheet.namedRanges = range(2, 5);
    expect(await it.read({ range: "R" })).toMatchObject({ columns: ["A"], rows: [[2], [3], [4]], warnings: [] });
  });

  test("a table that is moved again and again ends after the second try", async () => {
    const it = await on(sheet(0, "a", GROWING, { tables: tableTo(3) }));
    let bottom = 3;
    it.google.instead = ({ ranges }) => {
      if (ranges.length > 0) it.google.spreadsheet.sheets[0]!.tables = tableTo((bottom += 1));
      return undefined;
    };
    expect((await refusalOf(it.read({ table: "T" }))).message).toBe(
      "The sheet changed while this result was read. Run the request again.",
    );
    expect(asked(it)).toHaveLength(2);
  });

  test("a table whose place no answer with cells states is read where a fresh answer has it", async () => {
    const it = await on(sheet(0, "a", GROWING, { tables: tableTo(4) }));
    const { spreadsheet } = it.google;
    it.google.instead = ({ ranges }) => {
      spreadsheet.sheets[0]!.tables = ranges.length > 0 ? [] : tableTo(5);
      return undefined;
    };
    expect(await it.read({ table: "T" })).toMatchObject({ rows: [[1], [2], [3], [4]], warnings: [] });
    expect(it.google.reads.map(({ ranges }) => ranges.length > 0)).toEqual([false, true, false, true]);
  });

  test("a table that grew between two pages, or between two blocks, says so", async () => {
    const it = await on(LARGE(6_000, 25, { tables: [{ name: "T", range: gridRange(0, 0, 0, 5_000, 25) }] }));
    const grow = (bottom: number) => {
      it.google.spreadsheet.sheets[0]!.tables = [{ name: "T", range: gridRange(0, 0, 0, bottom, 25) }];
    };
    const page = (offset: number) => it.read({ table: "T" }, { page: { limit: 500, offset } });
    expect((await page(0)).warnings).toEqual([]);
    grow(5_001);
    expect((await page(500)).warnings).toEqual([PLACE_MOVED]);
    it.google.instead = cellReads(2, () => grow(5_002));
    expect((await it.read({ table: "T" })).warnings).toEqual([PLACE_MOVED]);
  });
});

describe("what is told", () => {
  test("counts the errors of formulas, and the first by its place", async () => {
    const { read } = await on(
      sheet(0, "a", [
        ["Id", "Rate"],
        [1, fault("N_A")],
        [2, fault("REF")],
        [3, fault("LOADING")],
      ]),
    );
    expect(await read({ sheet: "a" })).toMatchObject({
      rows: [
        [1, "#N/A"],
        [2, "#REF!"],
        [3, "Loading..."],
      ],
      warnings: [
        "2 cells hold an error of a formula, the first at B2.",
        "1 cell was still being computed by Google. Run the request again.",
      ],
    });
  });

  test("counts the merged areas that touch the rows shown, in the columns shown", async () => {
    const merges = [
      gridRange(0, 1, 0, 3, 1),
      gridRange(0, 0, 0, 1, 2),
      gridRange(0, 1, 5, 3, 6),
      gridRange(0, 900, 0, 902, 1),
    ];
    const { read } = await on(
      sheet(
        0,
        "a",
        [
          ["Id", "b"],
          [1, 1],
          [null, 2],
        ],
        { merges },
      ),
    );
    expect((await read({ sheet: "a" })).warnings).toEqual([
      "1 merged area touches these rows: the value stands in its first cell.",
    ]);
    expect((await read({ sheet: "a", columns: ["b"] })).warnings).toEqual([]);
  });

  test("names the place of an error in the sheet, where a rectangle begins further right", async () => {
    const { read } = await on(
      sheet(0, "a", [
        ["Id", "Name", "Rate"],
        [1, "Ada", fault("REF")],
      ]),
    );
    expect((await read({ sheet: "a", cells: "B1:C2" })).warnings).toEqual(["1 cell holds an error of a formula: C2."]);
  });

  test("counts the merged areas of a page in whatever order Google sends them", async () => {
    const merges = [gridRange(0, 50, 0, 52, 1), gridRange(0, 1, 0, 3, 1)];
    const { read } = await on(sheet(0, "a", [["Id"], [1], [null], [3]], { merges }));
    expect((await read({ sheet: "a" })).warnings).toEqual([
      "1 merged area touches these rows: the value stands in its first cell.",
    ]);
  });

  test("speaks of the rows of the page alone", async () => {
    const { read } = await on(sheet(0, "a", [["Id"], [1], [fault("REF")]], { merges: [gridRange(0, 2, 0, 4, 1)] }));
    expect((await read({ sheet: "a" }, { page: { limit: 1, offset: 0 } })).warnings).toEqual([]);
    expect((await read({ sheet: "a" }, { page: { limit: 1, offset: 1 } })).warnings).toHaveLength(2);
  });
});

describe("a request that is cut off is a failure, whatever was shown before it", () => {
  test.each([
    ["a used up quota", quotaError(), "query", "are used up for this minute"],
    ["a lost answer", "lose", "connection", "could not be made or was lost"],
    ["a server that is not available", googleError(503, "UNAVAILABLE"), "connection", "is not available"],
  ] as const)("%s in the middle", async (_what, instead, kind, words) => {
    const it = await on(LARGE(5_000, 25));
    let blocks = 0;
    it.google.instead = ({ ranges }) => (ranges.length > 0 && (blocks += 1) === 2 ? instead : undefined);
    const [result] = (await it.execute({ sheet: "Large" })).results;
    const first = await pull(result!);
    expect([first.rows.length, first.done]).toEqual([1_999, false]);
    const refused = await refusalOf(pull(result!));
    expect(refused.kind).toBe(kind);
    expect(refused.message).toContain(words);
    expect((await result!.close())?.rowCount).toBeUndefined();
  });

  test("a time that ran out before the first rows", async () => {
    session = await openSession(spreadsheetOf(LARGE(5_000, 25)), { statementTimeoutMs: 300 });
    session.google.instead = ({ ranges }) => (ranges.length > 0 ? "hang" : undefined);
    expect((await refusalOf(session.execute({ sheet: "Large" }))).kind).toBe("timeout");
  });
});
