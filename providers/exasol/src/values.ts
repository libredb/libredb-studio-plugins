/**
 * The types of the server: what each is called in the editor and what a cell of it becomes. A type this table does not
 * hold is shown under the server's word with its text as it came, and with a notice.
 */
import type { HeadColumn } from "./answers";
import type { CellReader } from "./cells";
import type { Formats } from "./session";

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "BOOLEAN",
  "CHAR",
  "DATE",
  "DECIMAL",
  "DOUBLE",
  "GEOMETRY",
  "HASHTYPE",
  "INTERVAL DAY TO SECOND",
  "INTERVAL YEAR TO MONTH",
  "TIMESTAMP",
  "TIMESTAMP WITH LOCAL TIME ZONE",
  "VARCHAR",
]);
const TIMESTAMP = "TIMESTAMP";

function isKnown({ type }: HeadColumn): boolean {
  return KNOWN_TYPES.has(type);
}

/** The type of a column as the editor shows it. */
export function typeWord({ type, precision, scale, size, srid }: HeadColumn): string {
  if (type === "DECIMAL" && precision !== undefined && scale !== undefined) return `${type}(${precision},${scale})`;
  if ((type === "CHAR" || type === "VARCHAR") && size !== undefined) return `${type}(${size})`;
  if (type === "GEOMETRY" && srid !== undefined && srid !== 0) return `${type}(${srid})`;
  if (type.startsWith(TIMESTAMP) && precision !== undefined)
    return type.replace(TIMESTAMP, `${TIMESTAMP}(${precision})`);
  return type;
}

/** A number as a number where it is a whole one exactly, and as its digits otherwise. */
const exact: CellReader = (text, isNumber) => {
  if (!isNumber || !/^-?\d+$/.test(text)) return text;
  const number = Number(text);
  // A JSON number has no negative zero.
  return Number.isSafeInteger(number) ? number + 0 : text;
};

const double: CellReader = (text, isNumber) => (isNumber && Number.isFinite(Number(text)) ? Number(text) : text);

/** One reader of cells for each column, by the session's formats: a decimal text always has a point in it. */
export function readersOf(
  columns: readonly HeadColumn[],
  { numericCharacters }: Pick<Formats, "numericCharacters">,
): readonly CellReader[] {
  const [sign = "."] = numericCharacters;
  const decimal: CellReader =
    sign === "." ? exact : (text, isNumber) => (isNumber ? exact(text, true) : text.replace(sign, "."));
  return columns.map(({ type }) => (type === "DOUBLE" ? double : type === "DECIMAL" ? decimal : exact));
}

/** The digits of a second a format writes, or undefined where the session states no format. */
function secondDigits(datetimeFormat: string): number | undefined {
  if (datetimeFormat === "") return undefined;
  return Number(/FF(\d)/i.exec(datetimeFormat)?.[1] ?? 0);
}

/** What a user should know of a column whose cells do not hold all the server has, or nothing. */
export function noticeOf(column: HeadColumn, name: string, { datetimeFormat }: Formats): string | undefined {
  if (!isKnown(column)) {
    return `${name} is of the type ${column.type}, which this package does not know, so it shows the server's text.`;
  }
  const digits = secondDigits(datetimeFormat);
  const { type, precision = 0 } = column;
  if (!type.startsWith(TIMESTAMP) || digits === undefined || precision <= digits) return undefined;
  return `${name} keeps ${precision} digits of a second and the session's format shows ${digits}. Use TO_CHAR(${name}, 'YYYY-MM-DD HH24:MI:SS.FF9') to see all.`;
}
