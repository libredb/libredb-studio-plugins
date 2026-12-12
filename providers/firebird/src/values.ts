/**
 * How a result of the driver reads as the contract's columns and cells.
 *
 * A column is named by its alias, the name the statement gave it (the driver's `alias`, which is the column's own name
 * where the statement gave none), and typed by Firebird's own spelling of the type the server described
 * (`columnTypeName`): an integer type with a scale or a NUMERIC or DECIMAL sub-type is that exact type, a BLOB of
 * sub-type 1 a text BLOB. The type carries no length or precision, which the description does not state for every
 * type, so a reader of it never takes a width the server did not report.
 *
 * Rows are read positionally, as the driver fetched them, so two columns of one name each keep their own cell, and
 * every value is answered exact (`cellsOf`):
 * - an exact numeric is its decimal text: the driver answers a BIGINT, an INT128 and their NUMERIC and DECIMAL as text
 *   already (`numericMode: "string"`), and a scaled SMALLINT or INTEGER as a number divided by its scale's power of
 *   ten, which is the double nearest the decimal and is written back as the decimal with its scale's digits;
 * - a DECFLOAT is its decimal text, as the driver answers a finite one (numerically the value stored, written without
 *   an exponent where the driver's codec writes none), and a special value, which the driver answers as a number, is
 *   Firebird's own word for it: `NaN`, `Infinity`, `-Infinity`. The driver reads a signed or signalling NaN as NaN,
 *   so `-NaN` and `sNaN` read as `NaN` (MEASURED 2026-12-12, node-firebird 2.27.0 against Firebird 5.0.4);
 * - a zoneless DATE, TIME or TIMESTAMP is the stored value as text, `YYYY-MM-DD`, `HH:MM:SS.ffff` and both with a
 *   space between, which the driver writes under `dateStrings` (./connection) with all four fractional digits, and a
 *   wall time in a daylight saving gap of the process's zone as stored (node-firebird#454, fixed in 2.22.0). Before
 *   2.22.0 the driver decoded one into a Date, dropping the fourth digit and moving a wall time in a gap to the hour
 *   after it; a Date for one now means the driver is not reading under `dateStrings`, and is refused;
 * - a TIMESTAMP WITH TIME ZONE is the instant the driver decodes, a Date; a TIME WITH TIME ZONE is its UTC time as text
 *   with `+00:00` written, since the driver decodes it as that time on 1970-01-01 in UTC and reads no zone of it;
 * - a BLOB is the text or the bytes ./driver read it into, and every other value the driver's own.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { FirebirdColumn } from "./driver";
import { QueryError } from "./errors";

/**
 * The driver's SQL type codes the package reads, each under the name the driver exports it by (`SQL_TYPES`;
 * tests/unit/values.test.ts holds every value equal to the driver's). The package keeps its own copy so this module,
 * which the session reads, loads no driver.
 */
export const SQL_TYPE_CODES = Object.freeze({
  SQL_TEXT: 452,
  SQL_VARYING: 448,
  SQL_SHORT: 500,
  SQL_LONG: 496,
  SQL_FLOAT: 482,
  SQL_DOUBLE: 480,
  SQL_D_FLOAT: 530,
  SQL_TIMESTAMP: 510,
  SQL_BLOB: 520,
  SQL_ARRAY: 540,
  SQL_TYPE_TIME: 560,
  SQL_TYPE_DATE: 570,
  SQL_INT64: 580,
  SQL_INT128: 32752,
  SQL_TIMESTAMP_TZ: 32754,
  SQL_TIMESTAMP_TZ_EX: 32748,
  SQL_TIME_TZ: 32756,
  SQL_TIME_TZ_EX: 32750,
  SQL_DEC16: 32760,
  SQL_DEC34: 32762,
  SQL_BOOLEAN: 32764,
  SQL_NULL: 32766,
});

const C = SQL_TYPE_CODES;

/** The integer types, each by its code, whose NUMERIC or DECIMAL sub-type makes it an exact numeric. */
const INTEGER_TYPES: ReadonlyMap<number, string> = new Map([
  [C.SQL_SHORT, "SMALLINT"],
  [C.SQL_LONG, "INTEGER"],
  [C.SQL_INT64, "BIGINT"],
  [C.SQL_INT128, "INT128"],
]);

/** Every other type the server describes, by its code, as Firebird spells it. */
const PLAIN_TYPES: ReadonlyMap<number, string> = new Map([
  [C.SQL_TEXT, "CHAR"],
  [C.SQL_VARYING, "VARCHAR"],
  [C.SQL_FLOAT, "FLOAT"],
  [C.SQL_DOUBLE, "DOUBLE PRECISION"],
  [C.SQL_D_FLOAT, "DOUBLE PRECISION"],
  [C.SQL_TIMESTAMP, "TIMESTAMP"],
  [C.SQL_TYPE_DATE, "DATE"],
  [C.SQL_TYPE_TIME, "TIME"],
  [C.SQL_ARRAY, "ARRAY"],
  [C.SQL_BOOLEAN, "BOOLEAN"],
  [C.SQL_DEC16, "DECFLOAT(16)"],
  [C.SQL_DEC34, "DECFLOAT(34)"],
  [C.SQL_TIMESTAMP_TZ, "TIMESTAMP WITH TIME ZONE"],
  [C.SQL_TIMESTAMP_TZ_EX, "TIMESTAMP WITH TIME ZONE"],
  [C.SQL_TIME_TZ, "TIME WITH TIME ZONE"],
  [C.SQL_TIME_TZ_EX, "TIME WITH TIME ZONE"],
  [C.SQL_NULL, "NULL"],
]);

/** The BLOB sub-type that holds text. */
const TEXT_BLOB = 1;

/**
 * Firebird's spelling of the type `column` was described with.
 *
 * @throws {QueryError} For a type code the package does not know, naming the code.
 */
export function columnTypeName(column: FirebirdColumn): string {
  const integer = INTEGER_TYPES.get(column.type);
  if (integer !== undefined) {
    if (column.subType === 1) return "NUMERIC";
    if (column.subType === 2) return "DECIMAL";
    return column.scale < 0 ? "NUMERIC" : integer;
  }
  if (column.type === C.SQL_BLOB) return column.subType === TEXT_BLOB ? "BLOB SUB_TYPE TEXT" : "BLOB";
  const plain = PLAIN_TYPES.get(column.type);
  if (plain === undefined) {
    throw new QueryError(`Firebird described a column of type code ${column.type}, which this provider does not read.`);
  }
  return plain;
}

/**
 * The name a result column is answered under: its alias, which the server sets to the column's own name or to the
 * name it gives an expression where the statement gave none.
 *
 * @throws {QueryError} For a column the server described with no alias, naming its position.
 */
function columnName(column: FirebirdColumn, index: number): string {
  if (column.alias === undefined || column.alias === "") {
    throw new QueryError(`Firebird described column ${index + 1} of this result with no name.`);
  }
  return column.alias;
}

/** A prepared statement's output as the contract's columns, each with its Firebird type. */
export function columnsOf(output: readonly FirebirdColumn[]): Column[] {
  return output.map((column, index) => ({ name: columnName(column, index), type: columnTypeName(column) }));
}

/** `value` written with at least `width` digits. */
function digits(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** The UTC time of `value`, `HH:MM:SS.mmm`. */
function utcTime(value: Date): string {
  return `${digits(value.getUTCHours())}:${digits(value.getUTCMinutes())}:${digits(value.getUTCSeconds())}.${digits(value.getUTCMilliseconds(), 3)}`;
}

/** The integer types whose scaled value the driver answers as a number. */
const NUMBER_SCALED = new Set<number>([C.SQL_SHORT, C.SQL_LONG]);

/** The DECFLOAT types, whose special values the driver answers as numbers. */
const DECFLOAT_TYPES = new Set<number>([C.SQL_DEC16, C.SQL_DEC34]);

/** The zoneless temporal types, which the driver answers as their stored text under `dateStrings`. */
const ZONELESS_TYPES = new Set<number>([C.SQL_TYPE_DATE, C.SQL_TYPE_TIME, C.SQL_TIMESTAMP]);

/** The name of `column` in a refusal: its alias, else its position. */
function nameOf(column: FirebirdColumn, index: number): string {
  return column.alias === undefined || column.alias === "" ? `${index + 1}` : column.alias;
}

/**
 * A DECFLOAT the driver answered as a number: Firebird's word for its special value.
 *
 * @throws {QueryError} For a finite number, which the driver answers as decimal text, naming the column.
 */
function decfloatSpecial(cell: number, column: FirebirdColumn, index: number): string {
  if (Number.isNaN(cell)) return "NaN";
  if (cell === Number.POSITIVE_INFINITY) return "Infinity";
  if (cell === Number.NEGATIVE_INFINITY) return "-Infinity";
  throw new QueryError(
    `node-firebird answered the DECFLOAT in column ${nameOf(column, index)} as the number ${cell}, not as its decimal text.`,
  );
}

/** One cell of `column`, the `index`th, as the contract's value: see the module's docblock for each type. */
function cellOf(cell: unknown, column: FirebirdColumn | undefined, index: number): unknown {
  if (cell === null || column === undefined) return cell;
  if (typeof cell === "number" && NUMBER_SCALED.has(column.type) && column.scale < 0) {
    return cell.toFixed(-column.scale);
  }
  if (typeof cell === "number" && DECFLOAT_TYPES.has(column.type)) return decfloatSpecial(cell, column, index);
  if (!(cell instanceof Date)) return cell;
  if (ZONELESS_TYPES.has(column.type)) {
    throw new QueryError(
      `node-firebird answered the ${columnTypeName(column)} in column ${nameOf(column, index)} as a Date, not as its stored text: the driver is not reading zoneless values under dateStrings.`,
    );
  }
  switch (column.type) {
    case C.SQL_TIME_TZ:
    case C.SQL_TIME_TZ_EX:
      return `${utcTime(cell)} +00:00`;
    default:
      return cell;
  }
}

/** One fetched row, its BLOBs read, as the contract's cells under the statement's `output`, each exact. */
export function cellsOf(row: readonly unknown[], output: readonly FirebirdColumn[]): unknown[] {
  return row.map((cell, index) => cellOf(cell, output[index], index));
}
