import { afterEach, describe, expect, test } from "bun:test";
import { countObjects, describeAll, listObjects } from "../../src/objects";
import { gridRange, number, sheet } from "../helpers/cells";
import { type FakeSpreadsheet, googleError, spreadsheetOf } from "../helpers/fake-google-sheets";
import { failure } from "../helpers/failure";
import { refusalOf } from "../helpers/served";
import { openSession, type Session } from "../helpers/session";

let session: Session | undefined;
afterEach(async () => {
  const last = session;
  session = undefined;
  await last?.close();
});
const on = async (file: FakeSpreadsheet): Promise<Session> => (session = await openSession(file));

const table = (name: string, range: object) => ({ tableId: name, name, range });
/** One name in all three kinds, a title with a colon, a hidden sheet, a chart and a connected sheet. */
const FILE = (): FakeSpreadsheet => ({
  ...spreadsheetOf(
    sheet(
      0,
      "Orders",
      [
        ["Id", "Total"],
        [1, 2.5],
      ],
      { tables: [table("Orders", gridRange(0, 0, 0, 2, 2))] },
    ),
    sheet(4, "a: b", [["Name"], ["Ada"]], { hidden: true }),
    { id: 5, title: "Chart", rows: 0, columns: 0, type: "OBJECT" },
    { id: 6, title: "Connected", rows: 0, columns: 0, type: "DATA_SOURCE" },
  ),
  namedRanges: [
    { namedRangeId: "1", name: "Orders", range: gridRange(0, 1, 0, 2, 2) },
    { namedRangeId: "2", name: "Behind", range: gridRange(4, 0, 0, 2, 1) },
  ],
});
const root = { container: [] };

describe("the tree", () => {
  test("counts and lists each kind, and says what is hidden", async () => {
    const { tree } = await on(FILE());
    expect(await tree<object>({ action: "count", ...root })).toEqual({
      counts: { sheet: { count: 2 }, table: { count: 1 }, range: { count: 2 } },
    });
    expect(await tree<object>({ action: "list", ...root, kind: "sheet" })).toEqual({
      objects: [
        { path: ["sheet:Orders"], name: "Orders", kind: "sheet" },
        { path: ["sheet:a: b"], name: "a: b", kind: "sheet", status: "hidden" },
      ],
    });
    expect(await tree<object>({ action: "list", ...root, kind: "table" })).toEqual({
      objects: [{ path: ["table:Orders"], name: "Orders", kind: "table" }],
    });
    expect(await tree<object>({ action: "list", ...root, kind: "range" })).toEqual({
      objects: [
        { path: ["range:Behind"], name: "Behind", kind: "range", status: "on a hidden sheet" },
        { path: ["range:Orders"], name: "Orders", kind: "range" },
      ],
    });
  });

  test("describes one object of three of one name by its kind", async () => {
    const { tree } = await on(FILE());
    const columns = async (path: string) => {
      const { detail } = await tree<{ detail: { path: string[]; columns: { name: string; type: string }[] } }>({
        action: "describe",
        path: [path],
        kind: path.split(":")[0],
      });
      expect(detail.path).toEqual([path]);
      return detail.columns.map(({ name, type }) => `${name} ${type}`);
    };
    expect(await columns("sheet:Orders")).toEqual(["Id number", "Total number"]);
    expect(await columns("table:Orders")).toEqual(["Id number", "Total number"]);
    expect(await columns("range:Orders")).toEqual(["A number", "B number"]);
    expect(await columns("sheet:a: b")).toEqual(["Name text"]);
  });

  test("says how many objects two requests had no room for, and one of them reads its own", async () => {
    const wide = Array.from({ length: 300 }, (_, at) => sheet(at, `S${at}`, [["Id"], [1]]));
    const it = await on(spreadsheetOf(...wide));
    const { details, truncated } = await it.tree<{ details: unknown[]; truncated: { limit: number; reason: string } }>({
      action: "describeMany",
      ...root,
      kind: "sheet",
    });
    expect(it.google.reads).toHaveLength(3);
    expect(truncated).toEqual({
      limit: details.length,
      reason: `Columns were read for ${details.length} of 300 objects, to spare Google's reads per minute. Opening an object reads its own.`,
    });
    expect(details.length).toBeLessThan(300);
    await it.tree({ action: "describe", path: ["sheet:S299"], kind: "sheet" });
    expect(it.google.reads.at(-1)?.ranges).toEqual(["'S299'!A1:Z21"]);
  });

  test("describes no more objects than are asked for, and says so", async () => {
    const { tree } = await on(FILE());
    const answer = await tree<{ details: { path: string[] }[]; truncated?: { limit: number } }>({
      action: "describeMany",
      ...root,
      kind: "sheet",
      limit: 1,
    });
    expect(answer.details.map(({ path }) => path[0])).toEqual(["sheet:Orders"]);
    expect(answer.truncated?.limit).toBe(1);
  });

  test("lists 20,000 objects of 20,001 and says so", async () => {
    const file = spreadsheetOf(sheet(0, "a", []));
    file.namedRanges = Array.from({ length: 20_000 }, (_, at) => ({ name: `r${at}`, range: gridRange(0, 0, 0, 1, 1) }));
    const { tree } = await on(file);
    expect(await tree<object>({ action: "count", ...root })).toMatchObject({
      counts: { range: { count: 19_999, sampledFrom: "the first 19,999 of 20,000" } },
    });
  });

  test("finds the columns of a sheet that was renamed since, once, and gives up behind that", async () => {
    const it = await on(FILE());
    it.google.spreadsheet.sheets[1]!.title = "Renamed";
    const { details } = await it.tree<{ details: { path: string[] }[] }>({
      action: "describeMany",
      ...root,
      kind: "sheet",
    });
    expect(details.map(({ path }) => path[0])).toEqual(["sheet:Orders", "sheet:Renamed"]);
    expect((await refusalOf(it.tree({ action: "describe", path: ["sheet:a: b"], kind: "sheet" }))).message).toBe(
      "The spreadsheet has no object of this name any more. Refresh the tree.",
    );
    it.google.spreadsheet.sheets[1]!.title = "Again";
    it.google.instead = ({ ranges }) => (ranges.length > 0 ? googleError(400, "INVALID_ARGUMENT") : undefined);
    const fresh = await openSession(FILE());
    fresh.google.instead = it.google.instead;
    expect((await refusalOf(fresh.tree({ action: "describeMany", ...root, kind: "sheet" }))).message).toContain(
      "no longer there",
    );
    await fresh.close();
  });

  test("a level nobody has, an unknown kind and a path of another form are refused, and nothing is asked", async () => {
    const it = await on(spreadsheetOf(sheet(0, "a", [[number(1)]])));
    const { kind, message } = await refusalOf(it.tree({ action: "describe", path: ["a"], kind: "sheet" }));
    expect(kind).toBe("refused-before-send");
    expect(message).toEndWith("Nothing was sent.");
    // Studio's host refuses these before the package is asked, so the package's own refusal is called for here.
    const asks = () => {
      throw new Error("something was asked");
    };
    const spreadsheets = { get: asks, held: asks, forget: asks, close: asks };
    const scope = { spreadsheets, send: asks, signal: new AbortController().signal };
    for (const work of [
      () => countObjects(scope, ["x"]),
      () => listObjects(scope, ["x"], "sheet"),
      () => describeAll(scope, ["x"], "sheet"),
      () => listObjects(scope, [], "view"),
      () => describeAll(scope, [], "view"),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal after the other.
      expect((await failure(async () => work())).kind).toBe("refused-before-send");
    }
    expect(it.google.reads).toHaveLength(1);
  });
});
