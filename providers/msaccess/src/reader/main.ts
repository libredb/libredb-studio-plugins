/**
 * The reader's entry: requests in on stdin, answers out on stdout, the file at descriptor 3. It ends itself when stdin
 * closes, which it sees between two requests, and past its time or its memory, which it asks before each page it reads.
 * So it does not go on for long where Studio's process was ended in the middle of a request.
 */
import type MDBReader from "mdb-reader";
import { encodeValue } from "@libredb/provider-sdk/values";
import {
  type Answered,
  type Asked,
  type Failure,
  type Operation,
  OUT_OF_MEMORY_CODE,
  OUT_OF_TIME_CODE,
  type Preamble,
  type Rows,
} from "../messages";
import { describeTable, describeTables, linkOf, linksOf, listTables, tableNames, tableOf } from "./catalog";
import { failureOf, openDatabase } from "./database";
import { ReaderFailure } from "./failure";
import { countRows, readRows, type RowBatch, type TableRead } from "./rows";
import { FileSource } from "./source";

const FILE_DESCRIPTOR = 3;
/** Studio's process ends the reader first where it still runs. */
const GRACE_MS = 250;
/**
 * The least time between two looks at the memory. A look before every page made the count of a large table half as slow
 * again, and what makes a large value takes longer than this, so the page after it is behind a look.
 */
const LOOK_MS = 1;

type Any = { [Op in Operation]: Asked<Op> }[Operation];

let source: FileSource | undefined;
let reader: MDBReader | undefined;
let reading: TableRead | undefined;

const encoded = ({ rows, ...batch }: RowBatch): Rows => ({ ...batch, rows: encodeValue(rows) });

function open({ withinMs, residentMiB, password }: Preamble): { file: FileSource; database: MDBReader } {
  if (source === undefined || reader === undefined) {
    const end = performance.now() + withinMs + GRACE_MS;
    const most = residentMiB * 1024 * 1024;
    let looked = Number.NEGATIVE_INFINITY;
    source = new FileSource(FILE_DESCRIPTOR, () => {
      const now = performance.now();
      if (now > end) process.exit(OUT_OF_TIME_CODE);
      if (now - looked < LOOK_MS) return;
      looked = now;
      if (process.memoryUsage.rss() > most) process.exit(OUT_OF_MEMORY_CODE);
    });
    reader = openDatabase(source, password);
  }
  return { file: source, database: reader };
}

function answer(request: Any & Preamble): Answered<Operation> {
  const { file, database } = open(request);
  const is97 = file[0x14] === 0;
  switch (request.op) {
    case "open":
      return { tables: tableNames(database).length, linked: linksOf(database).length };
    case "tables":
      return listTables(database);
    case "describe":
      return "table" in request
        ? describeTable(database, request.table, is97)
        : describeTables(database, request.most, is97);
    case "linked":
      return linkOf(database, request.name);
    case "count":
      // Counted without a condition too: the number a definition holds can be older than the last write.
      return countRows(tableOf(database, request.table), request.where);
    case "read": {
      reading = readRows(tableOf(database, request.table), request, is97);
      const { columns, leftOut } = reading;
      return { columns, leftOut, ...encoded(reading.next()) };
    }
    case "next":
      return encoded(reading!.next());
  }
}

/** Whether the file is the one that was opened: what looks like damage in a file that was written to is that write. */
function isUnchanged(): boolean {
  try {
    source?.assertUnchanged();
    return true;
  } catch {
    return false;
  }
}

/** The answer of one request, or the code of what went wrong. */
function answered(line: string): Answered<Operation> | Failure {
  try {
    const said = answer(JSON.parse(line) as Any & Preamble);
    source?.assertUnchanged();
    return said;
  } catch (error) {
    const { code, takes } = failureOf(isUnchanged() ? error : new ReaderFailure("changed"));
    return takes === undefined ? { error: code } : { error: code, takes };
  }
}

let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  const lines = (text + chunk).split("\n");
  text = lines.pop()!;
  for (const line of lines) process.stdout.write(`${JSON.stringify(answered(line))}\n`);
});
process.stdin.on("end", () => process.exit(0));
