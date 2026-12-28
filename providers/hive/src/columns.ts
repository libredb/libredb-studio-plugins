/**
 * The columns and the rows of a result: what `GetResultSetMetadata` names, and the values of a row set, which come
 * column by column with the nulls of each in a bit list.
 *
 * A whole number past 2^53 - 1 is answered as its decimal text, a DECIMAL always is, and a nested value stays the text
 * the server wrote, since the products do not all write JSON.
 */
import { binaryText } from "@libredb/provider-sdk/sql";
import { HiveError, MalformedError } from "./errors";
import { type ThriftList, ThriftStruct, type ThriftValue, TYPE } from "./thrift/codec";

/** The most columns a result may have. */
export const MAX_COLUMNS = 4_096;

export interface ResultColumn {
  readonly name: string;
  /** The type as the products spell it. */
  readonly type: string;
  /** `TTypeId`. */
  readonly typeId: number;
}

const FLOAT = 5;
const VOID = 16;
/** No `TTypeId`. */
const UNKNOWN = -1;

/** `TTypeId` by its number. */
const TYPE_NAMES: Readonly<Record<number, string>> = {
  0: "boolean",
  1: "tinyint",
  2: "smallint",
  3: "int",
  4: "bigint",
  5: "float",
  6: "double",
  7: "string",
  8: "timestamp",
  9: "binary",
  10: "array",
  11: "map",
  12: "struct",
  13: "uniontype",
  15: "decimal",
  16: "void",
  17: "date",
  18: "varchar",
  19: "char",
  20: "interval year to month",
  21: "interval day to second",
  22: "timestamp with local time zone",
};

/** The numbers a type is qualified with, by their names. */
function qualifiersOf(entry: ThriftStruct): ReadonlyMap<string, number> {
  const found = new Map<string, number>();
  for (const [name, value] of entry.struct(2)?.map(1)?.entries() ?? []) {
    if (!Buffer.isBuffer(name)) throw new MalformedError();
    const count = value instanceof ThriftStruct ? value.number(1) : undefined;
    if (count !== undefined) found.set(name.toString("utf8"), count);
  }
  return found;
}

function typeOf(entry: ThriftStruct | undefined): Pick<ResultColumn, "type" | "typeId"> {
  const typeId = entry?.number(1);
  // The service has ways to describe a nested type that the products do not use. The values are read by their own form.
  if (entry === undefined || typeId === undefined) return { typeId: UNKNOWN, type: "unknown" };
  const name = TYPE_NAMES[typeId] ?? `type ${typeId}`;
  const qualifiers = qualifiersOf(entry);
  const precision = qualifiers.get("precision");
  const scale = qualifiers.get("scale");
  if (precision !== undefined && scale !== undefined) return { typeId, type: `${name}(${precision},${scale})` };
  const length = qualifiers.get("characterMaximumLength");
  return { typeId, type: length === undefined ? name : `${name}(${length})` };
}

/** The columns `schema` names, in the order of the result. */
export function columnsOf(schema: ThriftStruct | undefined): readonly ResultColumn[] {
  const described = schema?.list(1);
  if (described === undefined) throw new MalformedError();
  if (described.count > MAX_COLUMNS) {
    throw new HiveError("query", `The result has more than ${MAX_COLUMNS} columns. Select fewer.`);
  }
  return Array.from(described.structs(), (column) => {
    const name = column.text(1);
    const [entry] = column.struct(2)?.list(1)?.structs() ?? [];
    if (name === undefined) throw new MalformedError();
    return { name, ...typeOf(entry?.struct(1)) };
  });
}

/** The shortest number that is the same value in 32 bits: Impala writes a FLOAT of 1.1 as 1.100000023841858. */
function shortestFloat(value: number): number {
  for (let digits = 1; digits < 9; digits++) {
    const shorter = Number(value.toPrecision(digits));
    if (Math.fround(shorter) === value) return shorter;
  }
  return value;
}

function cellOf(value: ThriftValue, typeId: number | undefined): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }
  if (typeof value === "number") {
    // The value codec has no number for these three, so each is its name.
    if (!Number.isFinite(value)) return String(value);
    return typeId === FLOAT ? shortestFloat(value) : value;
  }
  if (typeof value === "boolean") return value;
  throw new MalformedError();
}

/** The Thrift type of the values of each member of the `TColumn` union, by the member's field id. */
const VALUE_TYPES: Readonly<Record<number, number>> = {
  1: TYPE.bool,
  2: TYPE.byte,
  3: TYPE.i16,
  4: TYPE.i32,
  5: TYPE.i64,
  6: TYPE.double,
  7: TYPE.string,
  8: TYPE.string,
};
const BINARY_VALUES = 8;

/** One column of a row set: its values and the bits that say which are null. */
interface ColumnValues {
  readonly union: number;
  readonly values: ThriftList;
  readonly nulls: Buffer;
}

function columnValues(column: ThriftStruct): ColumnValues {
  const [union, held] = column.first() ?? [];
  if (union === undefined || held === undefined || !(held instanceof ThriftStruct)) throw new MalformedError();
  const values = held.list(1);
  if (values === undefined) throw new MalformedError();
  if (values.count > 0 && values.type !== VALUE_TYPES[union]) throw new MalformedError();
  return { union, values, nulls: held.bytes(2) ?? Buffer.alloc(0) };
}

/** Whether bit `row` is set, the lowest bit of the first byte first. The list may end before the rows do. */
function isNull(nulls: Buffer, row: number): boolean {
  return (((nulls[row >> 3] ?? 0) >> (row & 7)) & 1) === 1;
}

/**
 * The rows of a row set, at most the `asked` ones, each as wide as `columns`, or as the row set where the caller reads
 * a catalog's answer by its places and names no columns.
 */
export function rowsOf(
  rowSet: ThriftStruct | undefined,
  asked: number,
  columns?: readonly Pick<ResultColumn, "typeId">[],
): unknown[][] {
  const lists = rowSet?.list(3);
  if (lists === undefined || lists.count === 0) return [];
  if (lists.count > MAX_COLUMNS || (columns !== undefined && lists.count !== columns.length))
    throw new MalformedError();
  const read = Array.from(lists.structs(), columnValues);
  const count = read[0]?.values.count ?? 0;
  if (count > asked || read.some(({ values }) => values.count !== count)) throw new MalformedError();
  const rows = Array.from({ length: count }, () => new Array<unknown>(read.length).fill(null));
  for (const [at, { union, values, nulls }] of read.entries()) {
    const typeId = columns?.[at]?.typeId;
    if (typeId === VOID) continue;
    let index = 0;
    for (const value of values.values()) {
      const row = rows[index] as unknown[];
      if (!isNull(nulls, index)) {
        if (Buffer.isBuffer(value)) row[at] = union === BINARY_VALUES ? binaryText(value) : value.toString("utf8");
        else row[at] = cellOf(value, typeId);
      }
      index += 1;
    }
  }
  return rows;
}
