/**
 * How a cell arrives, and what of the first answer its form leaves open.
 *
 * The API writes the inner form of each value. A null number is written as 0, a null BIT as false, and a stream as its
 * address, so for these the same read is asked for a second time as text (second.ts), where a null is an empty text.
 * Both forms of a value come to the same here: a whole number becomes a number where that keeps its digits, a decimal
 * stays a text, and a date is turned from the server's count of days into its usual form.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { type Cell, type HeadColumn, Nested, Numeral, type ResultSet } from "./answer";
import { shownSentence } from "./shown";

/** What a type is, by the first word of its name. */
export type Family =
  | "integer"
  | "decimal"
  | "double"
  | "bit"
  | "text"
  | "stream"
  | "date"
  | "time"
  | "timestamp"
  | "bytes"
  | "byteStream"
  | "guid";

const FAMILIES: Readonly<Record<string, Family>> = Object.freeze({
  BIGINT: "integer",
  INTEGER: "integer",
  SMALLINT: "integer",
  TINYINT: "integer",
  NUMERIC: "decimal",
  DECIMAL: "decimal",
  DOUBLE: "double",
  FLOAT: "double",
  REAL: "double",
  BIT: "bit",
  LONGVARCHAR: "stream",
  LONGVARBINARY: "byteStream",
  VARBINARY: "bytes",
  BINARY: "bytes",
  DATE: "date",
  TIME: "time",
  TIMESTAMP: "timestamp",
  GUID: "guid",
});

export function familyOf({ type }: HeadColumn): Family {
  const name = /^\w*/.exec(type)?.[0].toUpperCase() ?? "";
  return Object.hasOwn(FAMILIES, name) ? (FAMILIES[name] as Family) : "text";
}

/** What stands in front of a text and of bytes in the second answer, so what reads as an object or a list stays as it is. */
export const FRONT = "\u0002";
/** The most characters of a stream the second read asks for. */
export const STREAM_LIMIT = 65_536;
/** What a cell shows that holds bytes this API wrote as characters no byte has. */
export const NOT_BYTES = "(binary, not shown)";
const STREAM_UNREAD = "(stream, not shown)";

const two = (value: number): string => String(value).padStart(2, "0");
const DAY_MS = 86_400_000;
/** Midnight of the day the server counts from, in milliseconds since 1970. */
const FIRST_DAY_MS = Date.UTC(1840, 11, 31);

function isoDay(ms: number): string | undefined {
  const day = new Date(ms);
  const text = Number.isNaN(day.getTime()) ? "" : day.toISOString().slice(0, 10);
  return /^\d{4}-/.test(text) ? text : undefined;
}

function dateOf(text: string): string {
  return (/^-?\d{1,7}$/.test(text) ? isoDay(FIRST_DAY_MS + Number(text) * DAY_MS) : undefined) ?? text;
}

/** A time of either form, without the zeros the second one writes to the length of the column's fraction. */
function timeOf(text: string): string {
  const written = /^(\d\d:\d\d:\d\d)\.(\d*[1-9])?0*$/.exec(text);
  if (written !== null) return written[2] === undefined ? `${written[1]}` : `${written[1]}.${written[2]}`;
  const match = /^(\d{1,5})(\.\d+)?$/.exec(text);
  const seconds = Number(match?.[1]);
  if (match === null || seconds >= 86_400) return text;
  return `${two(Math.floor(seconds / 3_600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}${match[2] ?? ""}`;
}

/** What the server adds to the microseconds since 1970, from 1970 on and before it. */
const FROM_1970 = BigInt("1152921504606846976");
const BEFORE_1970 = BigInt("-6917529027641081856");
const ZERO = BigInt(0);
const PER_MS = BigInt(1_000);

function timestampOf(text: string): string {
  if (!/^-?\d{15,19}$/.test(text)) return text;
  const value = BigInt(text);
  if (value >= ZERO && value < FROM_1970) return text;
  const micros = value - (value < ZERO ? BEFORE_1970 : FROM_1970);
  const within = ((micros % PER_MS) + PER_MS) % PER_MS;
  const ms = Number((micros - within) / PER_MS);
  const day = isoDay(ms);
  if (day === undefined) return text;
  const clock = new Date(ms).toISOString().slice(11, 23);
  // The server writes a fraction without the zeros at its end, and none where it is 0.
  const fraction = `${clock.slice(9)}${String(within).padStart(3, "0")}`.replace(/0+$/, "");
  return `${day} ${clock.slice(0, 8)}${fraction === "" ? "" : `.${fraction}`}`;
}

/** The bytes of a text whose every character is one, or a word for a text with another. */
function bytesOf(text: string): Uint8Array | string {
  return /[^\x00-\xff]/.test(text) ? NOT_BYTES : new Uint8Array(Buffer.from(text, "latin1"));
}

/** A numeral with a digit in front of its point, as the server leaves the 0 out in a text. */
const withDigit = (text: string): string => text.replace(/^(-?)\./, "$10.");

const DOUBLES: Readonly<Record<string, number>> = { NAN: Number.NaN, INF: Infinity, "-INF": -Infinity };

function doubleOf(text: string): unknown {
  const word = text.toUpperCase();
  if (Object.hasOwn(DOUBLES, word)) return DOUBLES[word];
  const number = Number(text);
  return Number.isNaN(number) ? text : number;
}

const READS: Readonly<Record<Family, (text: string) => unknown>> = Object.freeze({
  integer: (text) => (Number.isSafeInteger(Number(text)) ? Number(text) : text),
  decimal: withDigit,
  double: doubleOf,
  bit: (text) => (text === "1" ? true : text === "0" ? false : text),
  text: (text) => text,
  stream: (text) => text,
  guid: (text) => text,
  date: dateOf,
  time: timeOf,
  timestamp: timestampOf,
  bytes: bytesOf,
  byteStream: bytesOf,
});

/** A cell of either answer: an empty text is null, and one character of code 0 is an empty text. */
function valueOf(cell: Cell, family: Family): unknown {
  if (cell === null || cell === "") return null;
  if (typeof cell === "boolean") return cell;
  if (cell === "\0") return "";
  return READS[family](typeof cell === "string" ? cell : cell.text);
}

/** The rows of the first answer, a stream in them named and not shown, since what came is its address. */
export function firstValues({ columns, rows }: ResultSet): readonly (readonly unknown[])[] {
  const families = columns.map(familyOf);
  return rows.map((row) =>
    row.map((cell, at) => {
      const family = families[at] as Family;
      const isStream = family === "stream" || family === "byteStream";
      return isStream && cell !== "" && cell !== null ? STREAM_UNREAD : valueOf(cell, family);
    }),
  );
}

const HAS_FRONT: ReadonlySet<Family> = new Set(["text", "stream", "bytes", "byteStream"]);

/** The rows of the second answer, by the types of the first. */
export function secondValues(rows: ResultSet["rows"], columns: readonly HeadColumn[]): readonly (readonly unknown[])[] {
  const families = columns.map(familyOf);
  return rows.map((row) =>
    row.map((cell, at) => {
      const family = families[at] as Family;
      if (HAS_FRONT.has(family) && typeof cell === "string" && cell.startsWith(FRONT)) {
        const text = cell.slice(FRONT.length);
        return text === "" || text === "\0" ? "" : READS[family](text);
      }
      return valueOf(cell, family);
    }),
  );
}

const isZero = (cell: Cell): boolean => cell instanceof Numeral && /^-?0*(?:\.0*)?$/.test(cell.text);

/** The places of the columns with a cell of the first answer that may mean something else than it says. */
export function openColumns({ columns, rows }: ResultSet): readonly number[] {
  const open: number[] = [];
  for (const [at, column] of columns.entries()) {
    const family = familyOf(column);
    const isStream = family === "stream" || family === "byteStream";
    const isOpen = (cell: Cell): boolean =>
      isZero(cell) || cell === false || cell instanceof Nested || (isStream && cell !== "" && cell !== null);
    if (rows.some((row) => isOpen(row[at] as Cell))) open.push(at);
  }
  return open;
}

export function columnsOf(columns: readonly HeadColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map(({ type }, at) => ({ name: names[at] as string, type }));
}

/** The most columns a notice names, and the most characters of all their names. */
const MAX_NAMED = 5;
const MAX_NAMED_CHARACTERS = 300;

/** The columns at `places` as a notice names them. */
function namedOf(columns: readonly HeadColumn[], places: readonly number[]): string {
  const names = places.map((at) => columns[at]?.name ?? "");
  let length = 0;
  const past = names.findIndex((name, at) => at === MAX_NAMED || (length += name.length) > MAX_NAMED_CHARACTERS);
  const shown = past === -1 ? names : names.slice(0, past);
  const more = names.length - shown.length;
  if (shown.length === 0) return `${more} columns`;
  return `${shown.length === 1 ? "column" : "columns"} ${shown.join(", ")}${more === 0 ? "" : ` and ${more} more`}`;
}

/** What to say of the open cells of a first answer that is shown, since the read was not asked for again. */
export function openNotices(set: ResultSet, open: readonly number[]): readonly string[] {
  const families = set.columns.map(familyOf);
  const ofFamily = (...those: readonly Family[]) => open.filter((at) => those.includes(families[at] as Family));
  const notices: string[] = [];
  const say = (places: readonly number[], words: (named: string) => string): void => {
    if (places.length > 0) notices.push(shownSentence(words(namedOf(set.columns, places))));
  };
  say(
    ofFamily("integer", "decimal", "double"),
    (named) =>
      `This API answers a null number as 0, so 0 in ${named} may be null. Write X || '' for a column X to see the difference.`,
  );
  say(
    ofFamily("bit"),
    (named) =>
      `This API answers a null BIT as false, so false in ${named} may be null. Write X || '' for a column X to see the difference.`,
  );
  say(
    ofFamily("text"),
    (named) => `The server sent the text in ${named} as JSON, so its spaces and repeated names may be lost.`,
  );
  say(ofFamily("bytes"), (named) => `The server sent the bytes in ${named} as JSON, so some of them may be lost.`);
  say(
    ofFamily("stream", "byteStream"),
    (named) => `This answer does not hold the streams in ${named}. Read one with SUBSTRING(X, 1, 65536).`,
  );
  return notices;
}

/** What to say of the streams of a second answer that were cut, or undefined where none was. */
export function cutNotice(columns: readonly HeadColumn[], rows: ResultSet["rows"]): string | undefined {
  const cut = columns.flatMap((column, at) => {
    const family = familyOf(column);
    if (family !== "stream" && family !== "byteStream") return [];
    const isCut = (cell: Cell | undefined) => typeof cell === "string" && cell.length - FRONT.length >= STREAM_LIMIT;
    return rows.some((row) => isCut(row[at])) ? [at] : [];
  });
  if (cut.length === 0) return undefined;
  return shownSentence(
    `Only the first 65,536 characters of a stream are read, and there may be more in ${namedOf(columns, cut)}. Read on with SUBSTRING(X, 65537, 65536).`,
  );
}
