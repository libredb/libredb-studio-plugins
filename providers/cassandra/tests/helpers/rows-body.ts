/** The body of a RESULT of kind Rows as a node writes it, for the tests that decide how long a response is. */
import { cqlString, int } from "./fake-peer";

/** A column's type as the protocol writes it: its code, and what follows it. */
export const TYPE = {
  varchar: Buffer.from([0x00, 0x0d]),
  int: Buffer.from([0x00, 0x09]),
  uuid: Buffer.from([0x00, 0x0c]),
  /** list<int> */
  ints: Buffer.from([0x00, 0x20, 0x00, 0x09]),
  /** list<list<int>> */
  lists: Buffer.from([0x00, 0x20, 0x00, 0x20, 0x00, 0x09]),
  /** list<double> */
  doubles: Buffer.from([0x00, 0x20, 0x00, 0x07]),
  /** vector<boolean, 250001> */
  flags: Buffer.concat([
    Buffer.from([0x00, 0x00]),
    cqlString("org.apache.cassandra.db.marshal.VectorType(org.apache.cassandra.db.marshal.BooleanType , 250001)"),
  ]),
} as const;

export interface RowsBody {
  readonly columns: readonly (readonly [name: string, type: Buffer])[];
  readonly rows: readonly (readonly (Buffer | string | null)[])[];
  /** Where the next page begins; undefined on the last. */
  readonly pageState?: Buffer | undefined;
  /** Each column under a keyspace and a table of its own, where false; one for all of them otherwise. */
  readonly globalTable?: boolean;
}

/** A value with its length before it; a null is the length -1. */
function bytes(value: Buffer | string | null): Buffer {
  if (value === null) return int(-1);
  const content = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([int(content.length), content]);
}

/** The head of the result: everything before its first row. */
export function headOf({ columns, rows, pageState, globalTable = true }: RowsBody): Buffer {
  const table = Buffer.concat([cqlString("app"), cqlString("t")]);
  return Buffer.concat([
    int(2),
    int((globalTable ? 0x01 : 0) | (pageState === undefined ? 0 : 0x02)),
    int(columns.length),
    ...(pageState === undefined ? [] : [bytes(pageState)]),
    ...(globalTable ? [table] : []),
    ...columns.flatMap(([name, type]) => [...(globalTable ? [] : [table]), cqlString(name), type]),
    int(rows.length),
  ]);
}

export function rowsBody(result: RowsBody): Buffer {
  return Buffer.concat([headOf(result), ...result.rows.flatMap((row) => row.map(bytes))]);
}
