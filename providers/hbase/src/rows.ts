/** The columns of each command's result, and a cell of HBase as a row of the grid. */
import type { Cell } from "./answers";
import { plainText, shownBytes, shownValue } from "./bytes";
import type { Held, Row } from "./pages";

export const CELL_COLUMNS = Object.freeze(["row", "column", "timestamp", "value", "escaped"]);
export const WRITE_COLUMNS = Object.freeze(["row", "column", "status"]);

const AS_BASE64 = "A value of more than 64 KiB that is no text is shown as base64.";
/** What a row takes beside its texts. */
const ROW_WEIGHT = 300;
/** The base64 of a value that may be shown as base64. */
const LARGE = 87_380;

export const columnOf = ({ family, qualifier }: Pick<Cell, "family" | "qualifier">): Buffer =>
  Buffer.concat([family, Buffer.from(":"), qualifier]);

const bytesOf = ({ value }: Cell): Buffer => Buffer.from(value, "base64");

function cellRow(cell: Cell): Row {
  const column = columnOf(cell);
  const value = shownValue(bytesOf(cell));
  const escaped = [
    ...(plainText(cell.row) === undefined ? ["row"] : []),
    ...(plainText(column) === undefined ? ["column"] : []),
    ...(value.form === "text" ? [] : [value.form === "base64" ? "value as base64" : "value"]),
  ];
  return [
    shownBytes(cell.row),
    shownBytes(column),
    cell.timestamp,
    value.text,
    escaped.length === 0 ? null : escaped.join(", "),
  ];
}

export function heldCell(cell: Cell): Held {
  const { row, family, qualifier, value } = cell;
  return {
    // A byte takes at most four characters, and four characters of base64 are three bytes.
    weight: 4 * (row.length + family.length + qualifier.length) + 3 * value.length + ROW_WEIGHT,
    make: () => cellRow(cell),
    ...(value.length > LARGE && shownValue(bytesOf(cell)).form === "base64" ? { notice: AS_BASE64 } : {}),
  };
}

/** A row that is made already. */
export const heldRow = (row: Row): Held => ({
  weight: row.reduce<number>((sum, cell) => sum + (typeof cell === "string" ? cell.length : 0), ROW_WEIGHT),
  make: () => row,
});

/** A family of a write and its qualifier, or the family alone. */
export const writtenColumn = (family: Buffer, qualifier: Buffer | undefined): Buffer =>
  qualifier === undefined ? family : columnOf({ family, qualifier });
