/**
 * The columns of a result: their names and types as the server describes them, and a cell's text as the value Studio
 * shows. Every value comes as text.
 *
 * A type is known by its number, which AWS's JDBC driver lists. A cell that does not fit its type stays the text it is:
 * one odd value never fails a read. A number that a double does not hold stays its digits, and so do the values of
 * SUPER, whose numbers a JSON parse would change.
 */
import { MalformedError } from "./errors";
import { Content } from "./wire";

/** The most columns the server's results have. */
export const MAX_COLUMNS = 1_664;

export interface ResultColumn {
  readonly name: string;
  readonly type: string;
  readonly cell: (text: string) => unknown;
}

const asText = (text: string): unknown => text;

function asNumber(text: string): unknown {
  const value = Number(text);
  // An empty text and one of blanks would read as 0.
  return text.trim() === "" || !Number.isFinite(value) ? text : value;
}

function asInteger(text: string): unknown {
  const value = asNumber(text);
  return Number.isSafeInteger(value) ? value : text;
}

const asBoolean = (text: string): unknown => (text === "t" ? true : text === "f" ? false : text);

/** The word behind a type's name: its length, or its digits. */
type Suffix = (modifier: number) => string;

const none: Suffix = () => "";
const length: Suffix = (modifier) => (modifier < 5 ? "" : `(${modifier - 4})`);
const digits: Suffix = (modifier) =>
  modifier < 4 ? "" : `(${((modifier - 4) >> 16) & 0xffff},${(modifier - 4) & 0xffff})`;

interface Type {
  readonly name: string;
  readonly suffix: Suffix;
  readonly cell: (text: string) => unknown;
}

const type = (name: string, cell = asText, suffix = none): Type => ({ name, cell, suffix });

const TYPES: ReadonlyMap<number, Type> = new Map([
  [16, type("boolean", asBoolean)],
  [18, type('"char"')],
  [19, type("name")],
  [20, type("bigint", asInteger)],
  [21, type("smallint", asInteger)],
  [23, type("integer", asInteger)],
  [25, type("text")],
  [26, type("oid", asInteger)],
  [700, type("real", asNumber)],
  [701, type("double precision", asNumber)],
  [1042, type("char", asText, length)],
  [1043, type("varchar", asText, length)],
  [1082, type("date")],
  [1083, type("time")],
  [1114, type("timestamp")],
  [1184, type("timestamptz")],
  [1188, type("interval year to month")],
  [1190, type("interval day to second")],
  [1266, type("timetz")],
  [1700, type("numeric", asText, digits)],
  [2935, type("hllsketch")],
  [3000, type("geometry")],
  [3001, type("geography")],
  [3999, type("geometry")],
  [4000, type("super")],
  [6551, type("varbyte")],
]);

/** The columns a description names. @throws {MalformedError} Where it is not one. */
export function readColumns(content: Buffer): readonly ResultColumn[] {
  const reader = new Content(content);
  const count = reader.int16();
  if (count < 0 || count > MAX_COLUMNS) throw new MalformedError();
  const columns = Array.from({ length: count }, (): ResultColumn => {
    const name = reader.text().toString("utf8");
    // The table and the column it comes from.
    reader.take(6);
    const oid = reader.int32() >>> 0;
    // The size of the type.
    reader.take(2);
    const modifier = reader.int32();
    // The format, which is text for every column.
    if (reader.int16() !== 0) throw new MalformedError();
    const known = TYPES.get(oid);
    if (known === undefined) return { name, type: `oid ${oid}`, cell: asText };
    return { name, type: `${known.name}${known.suffix(modifier)}`, cell: known.cell };
  });
  reader.end();
  return columns;
}

/** The cells of a row. @throws {MalformedError} Where it has another number of them than `columns`. */
export function readRow(content: Buffer, columns: readonly ResultColumn[]): unknown[] {
  const reader = new Content(content);
  if (reader.int16() !== columns.length) throw new MalformedError();
  const cells = columns.map(({ cell }) => {
    const size = reader.int32();
    if (size === -1) return null;
    return cell(reader.take(size).toString("utf8"));
  });
  reader.end();
  return cells;
}
