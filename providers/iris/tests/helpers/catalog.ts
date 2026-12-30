/** The catalog of a small namespace that never was, as rows of INFORMATION_SCHEMA, and the questions it answers. */
import type { Recorded, Table } from "./fake-server";
import type { Stored } from "./forms";

type Row = readonly Stored[];

const TABLES: readonly Row[] = [
  ["Shop", "Item", "BASE TABLE"],
  ["Shop", "Line", "BASE TABLE"],
  ["Shop", "odd name", "BASE TABLE"],
  ["Shop", "Open", "VIEW"],
  ["%Dictionary", "ClassDefinition", "SYSTEM TABLE"],
  ["INFORMATION_SCHEMA", "TABLES", "SYSTEM VIEW"],
];
const ROUTINES: readonly Row[] = [
  ["Shop", "Item_Extent", "PROCEDURE", " SELECT ID FROM Shop.Item"],
  ["Shop", "Line_Extent", "PROCEDURE", " SELECT ID FROM Shop.Line"],
  ["Shop", "Old_Extent", "PROCEDURE", ""],
  ["Shop", "Total", "FUNCTION", '\r\n\tquit {"a":1.50}.a '],
  ["Shop", "oddname_Extent", "PROCEDURE", ' SELECT ID FROM Shop."odd name"'],
  ["Tools", "Clean", "FUNCTION", "x".repeat(8_192)],
];
const TRIGGERS: readonly Row[] = [
  ["Shop", "Item", "Log", "\tNew x\r\n\tQuit"],
  ["Shop", "Line", "Log", ""],
];
const VIEWS: readonly Row[] = [
  ["Shop", "Open", '("a b",x)\r\n SELECT id, n FROM Shop.Line /*#OPTIONS {"own":1} */'],
  ["Shop", "Closed", ""],
];
// Schema, table, column, type, length, precision, scale, nullable, primary, default.
const COLUMNS: readonly Row[] = [
  ["Shop", "Item", "id", "integer", null, "10", "0", "NO", "YES", null],
  ["Shop", "Item", "name", "varchar", "50", null, null, "YES", "NO", "'none'"],
  ["Shop", "Item", "price", "numeric", null, "18", "2", "YES", "NO", "0"],
  ["Shop", "Item", "extra", "varchar", "50", null, null, "YES", "NO", '{"a": 1.50}'],
  ["Shop", "Line", "item", "integer", null, "10", "0", "YES", "NO", null],
  ["Shop", "Line", "code", "integer", null, "10", "0", "YES", "NO", null],
  ["Shop", "Open", "a b", "integer", null, "10", "0", "YES", "NO", null],
];
// Schema, table, index, column, not unique, primary.
const INDEXES: readonly Row[] = [
  ["Shop", "Item", "ITEMPKEY1", "id", "0", "1"],
  ["Shop", "Item", "byName", "name", "1", "0"],
  ["Shop", "Item", "byName", "price", "1", "0"],
  ["Shop", "Gone", "x", "x", "1", "0"],
];
// Schema, table, column, and the schema, table and column it refers to.
const KEYS: readonly Row[] = [
  ["Shop", "Line", "item", "Shop", "Item", "id"],
  ["Shop", "Line", "code", "Tools", "Codes", "code"],
];

const text = (name: string): string => `${name} VARCHAR(128)`;
const of = (columns: readonly string[], rows: readonly Row[]): Table => ({ columns, rows });
const is = (value: Stored | undefined, wanted: unknown): boolean =>
  value?.toUpperCase() === String(wanted).toUpperCase();
/** The rows whose first cells are the parameters. */
const where = (rows: readonly Row[], parameters: readonly unknown[]): readonly Row[] =>
  rows.filter((row) => parameters.every((wanted, at) => is(row[at], wanted)));

/** A cell the package asks for behind a character of its own. */
const guarded = (value: Stored | undefined): Stored => (value == null ? null : `\u0002${value}`);

/** What the catalog answers a question, or undefined for another statement. */
export function catalogAnswer({ sql = "", parameters = [] }: Recorded): Table | undefined {
  const isView = (row: Row): boolean => row[2]?.endsWith("VIEW") === true;
  const from = /FROM INFORMATION_SCHEMA\.(\w+)/.exec(sql)?.[1];
  const rowsOf = (rows: readonly Row[]): readonly Row[] => where(rows, parameters);
  if (sql.startsWith("SELECT DISTINCT %EXACT(")) {
    const all = from === "TABLES" ? TABLES : ROUTINES;
    return of(
      [text("s")],
      [...new Set(all.map(([schema = null]) => schema))].map((schema) => [schema]),
    );
  }
  switch (from) {
    case "TABLES": {
      const rows = rowsOf(TABLES);
      if (sql.includes("GROUP BY")) {
        const counted = sql.includes("NOT IN ('SYSTEM TABLE'")
          ? rows.filter((row) => !row[2]?.startsWith("SYSTEM"))
          : rows;
        const types = Map.groupBy(counted, (row) => row[2] ?? null);
        return of(
          ["TABLE_TYPE VARCHAR(16)", "n BIGINT"],
          [...types].map(([type, { length }]) => [type, String(length)]),
        );
      }
      const wanted = sql.includes("NOT IN")
        ? rows.filter((row) => !isView(row))
        : sql.includes(" IN ")
          ? rows.filter(isView)
          : rows;
      return of(
        [text("TABLE_NAME")],
        wanted.map((row) => [row[1] ?? null]),
      );
    }
    case "ROUTINES":
      if (sql.includes("ROUTINE_DEFINITION")) {
        const kind = /ROUTINE_TYPE = '(\w+)'/.exec(sql)?.[1];
        return of(
          [text("d")],
          rowsOf(ROUTINES)
            .filter((row) => row[2] === kind)
            .map((row) => [guarded(row[3])]),
        );
      }
      return of(
        [text("ROUTINE_NAME"), text("ROUTINE_TYPE")],
        rowsOf(ROUTINES).map((row) => row.slice(1, 3)),
      );
    case "TRIGGERS":
      if (sql.includes("COUNT(*)")) return of(["n BIGINT"], [[String(rowsOf(TRIGGERS).length)]]);
      if (sql.includes("ACTION_STATEMENT"))
        return of(
          [text("d")],
          rowsOf(TRIGGERS).map((row) => [guarded(row[3])]),
        );
      return of(
        [text("TRIGGER_NAME"), text("TABLE_NAME")],
        rowsOf(TRIGGERS).map((row) => [row[2] ?? null, row[1] ?? null]),
      );
    case "VIEWS":
      return of(
        [text("d")],
        rowsOf(VIEWS).map((row) => [guarded(row[2])]),
      );
    case "COLUMNS":
      return of(
        ["t", "c", "y", "l", "p", "s", "u", "k", "d"].map(text),
        rowsOf(COLUMNS).map((row) => row.slice(1, 9).concat(guarded(row[9]))),
      );
    case "INDEXES":
      return of(
        [...["t", "i", "c"].map(text), "NON_UNIQUE SMALLINT", "PRIMARY_KEY SMALLINT"],
        rowsOf(INDEXES).map((row) => row.slice(1)),
      );
    case "KEY_COLUMN_USAGE":
      return of(
        ["t", "c", "s", "r", "o"].map(text),
        rowsOf(KEYS).map((row) => row.slice(1)),
      );
    case "CURRENT_STATEMENTS":
      return of(["p", "u", "s", "d", "q"].map(text), [
        ["101", "clerk", "Executing", "12.345678", "%sqlcq.USER.cls1"],
        ["102", "clerk", "Fetching", ".001599", null],
      ]);
    default:
      return undefined;
  }
}
