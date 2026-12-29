/**
 * Writes the answers the package's tests replay: what a server sent to the package's own statements, as it came over
 * the wire. The numbers that name a connection, a cursor or a large object are zeroed, and so is the server's word on
 * its own load; nothing else is changed. Beside a refusal stand the server's words, so that a reader sees them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { decodeAnswer, PART, partOf } from "../../src/codec";
import { CursorReader, resultSets } from "../../src/result";
import { readServerError } from "../../src/server-failure";
import { LongValue } from "../../src/values";
import { opened } from "../helpers/served";
import type { LiveServer } from "./server";

const DIRECTORY = join(import.meta.dir, "..", "fixtures");
const STATEMENT_CONTEXT = 39;

/** One row with a value of each kind, and one with the NULL of each. */
const VALUES =
  "SELECT CAST(255 AS TINYINT) A, CAST('9223372036854775807' AS BIGINT) B, CAST('-1.50' AS DECIMAL(10,2)) C, TO_DECIMAL('1.5') D, TO_REAL('0.1') E, TO_BOOLEAN(1) F, DATE '1582-10-04' G, TIME '23:59:59' H, TO_TIMESTAMP('2024-02-29 01:02:03.1234567') I, 'é😀' J, X'00FF' K, TO_ALPHANUM('0012') L, TO_NCLOB('é😀') M FROM DUMMY";
const NULLS =
  "SELECT CAST(NULL AS TINYINT) A, CAST(NULL AS BIGINT) B, CAST(NULL AS DECIMAL(10,2)) C, CAST(NULL AS DECIMAL) D, CAST(NULL AS REAL) E, CAST(NULL AS BOOLEAN) F, CAST(NULL AS DATE) G, CAST(NULL AS TIME) H, CAST(NULL AS TIMESTAMP) I, CAST(NULL AS NVARCHAR(5)) J, CAST(NULL AS VARBINARY(5)) K, CAST(NULL AS ALPHANUM(4)) L, CAST(NULL AS NCLOB) M FROM DUMMY";

const ANSWERED: Readonly<Record<string, string>> = {
  "a value of each type": VALUES,
  "a NULL of each type": NULLS,
  "two results of one block": "DO BEGIN SELECT 1 A FROM DUMMY; SELECT 2 B, 3 C FROM DUMMY; END",
  "a statement without a result": "CREATE LOCAL TEMPORARY TABLE #CAPTURED (A INTEGER PRIMARY KEY)",
  "an insert of two rows": "INSERT INTO #CAPTURED SELECT ELEMENT_NUMBER FROM SERIES_GENERATE_INTEGER(1, 0, 2)",
};

const REFUSED: Readonly<Record<string, string>> = {
  "a syntax error": "SELECT 1\nFROM DUMMY)",
  "a syntax error at the first word": "SELEC 1 FROM DUMMY",
  "no such table": "SELECT * FROM NOPE",
  "no such column": "SELECT 1,\n  NOPE FROM DUMMY",
  "no such function": "SELECT NOPE(1) FROM DUMMY",
  "no such procedure": "CALL NOPE()",
  "no such schema": "SET SCHEMA NOPE",
  "a table that is there": "CREATE LOCAL TEMPORARY TABLE #CAPTURED (A INTEGER)",
  "a key that is there": "INSERT INTO #CAPTURED VALUES (1)",
  "a division by zero": "SELECT 1 / 0 FROM DUMMY",
  "a text that is no number": "SELECT TO_INTEGER('é😀') FROM DUMMY",
  "a number that is too large": "SELECT CAST(300 AS TINYINT) FROM DUMMY",
  "a NULL in a key": "INSERT INTO #CAPTURED VALUES (NULL)",
  "more values than columns": "INSERT INTO #CAPTURED VALUES (1, 2)",
  "a column named twice": "CREATE LOCAL TEMPORARY TABLE #TWICE (A INTEGER, A INTEGER)",
  "a column of two tables": "SELECT DUMMY FROM DUMMY A, DUMMY B",
  "a column outside GROUP BY": "SELECT DUMMY, COUNT(*) FROM DUMMY",
  "a sum in WHERE": "SELECT 1 FROM DUMMY WHERE SUM(1) = 1",
  "a subquery of two rows": "SELECT (SELECT A FROM #CAPTURED) FROM DUMMY",
  "a day that is none": "SELECT TO_DATE('2024-02-30') FROM DUMMY",
  "a union of two widths": "SELECT 1 FROM DUMMY UNION ALL SELECT 1, 2 FROM DUMMY",
  "no such sequence": "SELECT NOPE.NEXTVAL FROM DUMMY",
  "no such user": "DROP USER NOPE",
  "a grant to oneself": "GRANT NOPE TO SYSTEM",
  "a date in a sum": "SELECT DATE '2024-02-29' + X'00' FROM DUMMY",
  "a procedure cut at its first END IF": "DO BEGIN DECLARE X INTEGER; IF 1 = 1 THEN X = 1; END IF",
};

export interface CapturedAnswer {
  readonly statement: string;
  /** The words of a refusal. */
  readonly message?: string;
  /** The packet in hexadecimal digits. */
  readonly answer: string;
}

/** Passes one connection after another on to `port`, and keeps the server's packets. */
function recorder(port: number, packets: Buffer[]) {
  return createServer((client: Socket) => {
    const server = connect(port, "127.0.0.1");
    let held = Buffer.alloc(0);
    let greeted = false;
    server.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      if (!greeted && held.length >= 8) {
        held = held.subarray(8);
        greeted = true;
      }
      if (!greeted) return void client.write(chunk);
      while (held.length >= 32 && held.length >= 32 + held.readUInt32LE(12)) {
        const length = 32 + held.readUInt32LE(12);
        packets.push(Buffer.from(held.subarray(0, length)));
        held = held.subarray(length);
      }
      client.write(chunk);
    });
    client.pipe(server);
    for (const [one, other] of [
      [client, server],
      [server, client],
    ] as const) {
      one.on("error", () => {});
      one.on("close", () => other.destroy());
    }
  });
}

/** `packet` without the numbers that name something of the server. */
function withoutNames(packet: Buffer): Buffer {
  packet.fill(0, 0, 12);
  const { parts } = decodeAnswer(packet);
  // The parts are views of the packet, so what is cleared in them is cleared in it.
  const session = { shown: String } as never;
  const reading = { commits: true, mostRows: Number.POSITIVE_INFINITY, mostCharacters: 0 };
  for (const set of resultSets({ parts } as never)) {
    const cursor = new CursorReader(session, set, reading, new AbortController().signal);
    cursor.start();
    for (const value of (cursor as unknown as { rows: unknown[][] }).rows.flat()) {
      if (!(value instanceof LongValue)) continue;
      const at = packet.indexOf(value.locator);
      if (at !== -1) packet.fill(0, at, at + value.locator.length);
    }
  }
  for (const { kind, body } of parts) if (kind === PART.cursor || kind === STATEMENT_CONTEXT) body.fill(0);
  return packet;
}

export async function capture({ port, password }: Pick<LiveServer, "port" | "password">): Promise<void> {
  const packets: Buffer[] = [];
  const proxy = recorder(port, packets);
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const on = await opened((proxy.address() as AddressInfo).port, { connection: { user: "SYSTEM", password } });
  const scope = { scope: "capture" };
  await on.rows("SELECT 1 FROM DUMMY", scope);
  const answers: Record<string, CapturedAnswer> = {};
  try {
    for (const [name, statement] of Object.entries({ ...ANSWERED, ...REFUSED })) {
      packets.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      const { results } = await on.execute(statement, scope).catch(() => ({ results: [] }));
      const [packet] = packets;
      if (packet === undefined) throw new Error(`the server answered nothing to ${statement}`);
      const part = partOf(decodeAnswer(packet), PART.error);
      const message = part === undefined ? undefined : readServerError(part).message;
      if ((message !== undefined) !== Object.hasOwn(REFUSED, name))
        throw new Error(`${name}: ${message ?? "was not refused"}`);
      const answer = withoutNames(packet).toString("hex");
      answers[name] = { statement, ...(message === undefined ? {} : { message }), answer };
      // oxlint-disable-next-line no-await-in-loop -- one result follows another.
      for (const source of results) await source.close();
    }
  } finally {
    await on.close();
    proxy.close();
  }
  mkdirSync(DIRECTORY, { recursive: true });
  writeFileSync(join(DIRECTORY, "answers.json"), `${JSON.stringify(answers, undefined, 2)}\n`);
}
