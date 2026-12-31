/**
 * How the rows of an answer arrive. Harper sends a list of objects, each with the attributes its record has, so the
 * columns are the members of all rows of the page. It leaves some empty attributes out and writes null for others, so
 * a missing one is shown as null.
 *
 * An object or a list takes many times its text once it is a value. So the answer stays the text it came as: each row
 * is parsed once for its columns and let go of, and again as it is asked for.
 */
import {
  BATCH_MAX_BYTES,
  type Column,
  readerSource,
  type ResultSource,
  type RowBatch,
  staysText,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { compactRecord } from "@libredb/provider-sdk/values";
import { areBytes, ExactNumber, isObject, jsonOf, type JsonObject, memberIn, partsOf } from "./answer";
import { HarperError, notHarper, unsettled } from "./errors";

export interface Shown {
  readonly columns: readonly Column[];
  /** The rows under them, whose values are made as they are asked for. */
  readonly source: ResultSource;
  readonly notices: readonly string[];
}

/** The most cells of a result, an empty one being a cell too. */
const MAX_CELLS = 5_000_000;
/** How much text the rows of one read take, but for a row that is larger by itself. */
const READ_LENGTH = BATCH_MAX_BYTES / 4;

const NO_TABLE = "Harper answered this SELECT in a form that is no table of rows.";
const NO_ATTRIBUTE = "No row holds an attribute of these names. Harper compares names by case.";
const tooWide = (rows: number, columns: number): string =>
  `The result is a table of ${rows.toLocaleString("en-US")} rows and ${columns.toLocaleString("en-US")} columns, more than ${MAX_CELLS.toLocaleString("en-US")} cells. Ask for fewer rows, or name the columns.`;

/** The text of an object or a list that is shown as that (`staysText`). */
class KeptText {
  constructor(readonly text: string) {}
}

/** A number a JavaScript number does not hold: an integer of 64 bits as one, and any other as its digits. */
function exactly({ digits }: ExactNumber): bigint | string {
  if (!/^-?\d{1,19}$/.test(digits)) return digits;
  const integer = BigInt(digits);
  return BigInt.asIntN(64, integer) === integer ? integer : digits;
}

const isByte = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;

/** The bytes of an object as Harper writes them, or undefined for any other object. */
function bytesIn(value: JsonObject): Uint8Array | undefined {
  const { type, data } = value;
  if (type !== "Buffer" || !Array.isArray(data) || Object.keys(value).length !== 2) return undefined;
  return data.every(isByte) ? Uint8Array.from(data) : undefined;
}

function cellOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof ExactNumber) return exactly(value);
  if (value instanceof KeptText) return value.text;
  if (Array.isArray(value)) return value.map(cellOf);
  if (!isObject(value)) return value;
  return bytesIn(value) ?? compactRecord(Object.entries(value).map(([name, held]) => [name, cellOf(held)] as const));
}

/** The texts of the rows in a SELECT's answer. */
export function rowsIn(answer: unknown): readonly string[] {
  const text = String(answer);
  const rows = /^\s*\[/.test(text) ? partsOf(text) : undefined;
  if (rows !== undefined) return rows;
  if (jsonOf(text) === undefined) throw notHarper();
  throw unsettled("database", NO_TABLE);
}

/** The record of a large row whose objects and lists stay text, or undefined for one that is parsed whole. */
function keptAsText(row: string): JsonObject | undefined {
  const isNested = (text: string): boolean => /^[[{]/.test(text) && !areBytes(text);
  const members = partsOf(row)?.map(memberIn) ?? [];
  if (!staysText(members.map(([, text]) => text).filter(isNested))) return undefined;
  return compactRecord(
    members.map(([name, text]) => {
      const value = isNested(text) ? new KeptText(text) : jsonOf(text);
      if (typeof name !== "string" || value === undefined) throw notHarper();
      return [name, value] as const;
    }),
  );
}

/** What `row`, the text of one, holds. */
function recordOf(row: string): JsonObject {
  // A character takes three bytes at most, so a shorter row is not large.
  const kept = row.length * 3 < BATCH_MAX_BYTES ? undefined : keptAsText(row);
  const record = kept ?? jsonOf(row);
  if (record === undefined) throw notHarper();
  if (!isObject(record)) throw unsettled("database", NO_TABLE);
  return record;
}

const NUMBERS = ["Long", "Float", "BigInt"];

/** The type of Harper's that a value is of. `Text` is what this package calls one that says no more. */
function typeOf(value: unknown): string {
  if (typeof value === "string") return "Text";
  if (typeof value === "boolean") return "Boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "Long" : "Float";
  if (value instanceof ExactNumber) return typeof exactly(value) === "bigint" ? "BigInt" : "Float";
  return isObject(value) && bytesIn(value) !== undefined ? "Bytes" : "Any";
}

/**
 * The type of a column by the types of its values on the page, or undefined for texts. A cell of the grid is written by
 * it (cell-edit.ts), and the manifest names those whose cells are not: `Any` with an object or a list, `Bytes`, and
 * `Mixed` with values of more than one kind.
 */
function typeOfColumn(found: ReadonlySet<string>): string | undefined {
  if (found.has("Any")) return "Any";
  const [first, second] = found;
  if (second === undefined) return first === "Text" ? undefined : first;
  if (![...found].every((type) => NUMBERS.includes(type))) return "Mixed";
  return found.has("Float") ? "Float" : "BigInt";
}

/** The source of `rows` under the columns `names`. */
function sourceOf(rows: readonly string[], columns: readonly Column[]): ResultSource {
  let at = 0;
  /** Whether the size of the row at `at` was said. */
  let announced = false;
  const read = async (): Promise<RowBatch> => {
    const cells: (readonly unknown[])[] = [];
    for (let length = 0; at < rows.length; at += 1) {
      const row = rows[at] as string;
      const nextRowBytes = row.length * 3 < BATCH_MAX_BYTES ? 0 : Buffer.byteLength(row);
      if (nextRowBytes >= BATCH_MAX_BYTES && !announced) {
        announced = true;
        return { rows: cells, done: false, nextRowBytes };
      }
      length += row.length;
      if (cells.length > 0 && length > READ_LENGTH) break;
      const record = recordOf(row);
      cells.push(columns.map(({ name }) => (Object.hasOwn(record, name) ? cellOf(record[name]) : null)));
      announced = false;
    }
    return { rows: cells, done: at === rows.length };
  };
  const source = readerSource(
    columns,
    { read, close: async () => undefined },
    { rowCount: rows.length, runsWhole: true },
  );
  // The answer was here before the first row was asked for, so its end has nothing to add.
  return { ...source, close: async () => void (await source.close()) };
}

/** The rows of one page, each the text of one, as a table. */
export function shownRows(
  rows: readonly string[],
): Shown & { readonly hasEmptyColumn: boolean; readonly hasNull: boolean } {
  const types = new Map<string, Set<string>>();
  const texts = new Set<string>();
  let values = 0;
  for (const row of rows) {
    for (const [name, value] of Object.entries(recordOf(row))) {
      const found = types.get(name) ?? new Set();
      types.set(name, found);
      if (value !== null) {
        found.add(typeOf(value));
        values += 1;
      }
      if (value instanceof KeptText) texts.add(name);
    }
  }
  if (rows.length * types.size > MAX_CELLS) {
    throw new HarperError("byte-budget-refusal", tooWide(rows.length, types.size));
  }
  const columns = [...types].map(([name, found]) => {
    const type = typeOfColumn(found);
    return type === undefined ? { name } : { name, type };
  });
  return {
    columns,
    source: sourceOf(rows, columns),
    hasEmptyColumn: [...types.values()].some((found) => found.size === 0),
    // A member that a row does not have is shown as null.
    hasNull: values < rows.length * types.size,
    notices: [
      ...(rows.length > 0 && types.size === 0 ? [NO_ATTRIBUTE] : []),
      ...(texts.size > 0 ? [staysTextWarning([...texts]).message] : []),
    ],
  };
}
