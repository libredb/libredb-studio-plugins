/**
 * The fixtures the tests replay: what each engine of each version answered to the statements of the package and to a few
 * of a user's, as the bytes behind the number and the flags of each answer, since a reading of them is what is tested.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writer } from "../../src/codec";
import type { IgniteError } from "../../src/errors";
import { MAX_EMPTY_PARTS } from "../../src/reads";
import type { Captured, CapturedTime } from "../helpers/captures";
import { ask, openTransport, seed, sessionOf } from "./seed";
import { type Server, startServer, VERSIONS } from "./stack";

const FIXTURES = join(import.meta.dir, "..", "fixtures");
const ZONES = ["Europe/Istanbul", "Europe/Dublin", "Asia/Kolkata", "America/New_York", "GMT+03:00"];

const columnsOf = (schema: string, table: string): string =>
  `SELECT COLUMN_NAME, TYPE, "PRECISION", "SCALE", NULLABLE, PK, DEFAULT_VALUE FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = '${schema}' AND TABLE_NAME = '${table}'`;
const viewColumnsOf = (schema: string, view: string): string =>
  `SELECT COLUMN_NAME, TYPE, "PRECISION", "SCALE", NULLABLE FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = '${schema}' AND VIEW_NAME = '${view}'`;
const indexesOf = (schema: string, table: string): string =>
  `SELECT INDEX_NAME, COLUMNS, IS_UNIQUE FROM SYS.INDEXES WHERE SCHEMA_NAME = '${schema}' AND TABLE_NAME = '${table}' ORDER BY INDEX_NAME`;

/** The statements of the package, with the words of the node where one names it. */
const OWN = (node: string): readonly string[] => [
  `SELECT VERSION FROM SYS.NODES WHERE NODE_ID = '${node}'`,
  "SELECT QUERY_ENGINE()",
  `SELECT "VALUE" FROM SYS.CONFIGURATION WHERE NAME = 'AuthenticationEnabled'`,
  `SELECT "VALUE" FROM SYS.NODE_ATTRIBUTES WHERE NODE_ID = '${node}' AND NAME = 'user.timezone'`,
  "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE SCHEMA_NAME = 'PUBLIC'",
  "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE SCHEMA_NAME = 'public'",
  "SELECT SCHEMA_NAME FROM SYS.SCHEMAS ORDER BY SCHEMA_NAME LIMIT 10001",
  "SELECT TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME = 'PUBLIC' ORDER BY TABLE_NAME LIMIT 10001",
  `SELECT NAME FROM SYS.VIEWS WHERE "SCHEMA" = 'PUBLIC' ORDER BY NAME LIMIT 10001`,
  `SELECT NAME FROM SYS.VIEWS WHERE "SCHEMA" = 'SYS' ORDER BY NAME LIMIT 10001`,
  columnsOf("PUBLIC", "CITY"),
  columnsOf("PUBLIC", 'odd "t"'),
  columnsOf("PUBLIC", "it''s. small"),
  columnsOf("PUBLIC", "NOWHERE"),
  columnsOf("personCache", "PERSON"),
  viewColumnsOf("PUBLIC", "CITIES"),
  viewColumnsOf("SYS", "NODES"),
  `SELECT * FROM "PUBLIC"."CITY" WHERE 1 = 0`,
  `SELECT * FROM "PUBLIC"."odd ""t""" WHERE 1 = 0`,
  `SELECT * FROM "PUBLIC"."it's. small" WHERE 1 = 0`,
  `SELECT * FROM "PUBLIC"."NOWHERE" WHERE 1 = 0`,
  `SELECT * FROM "PUBLIC"."CITIES" WHERE 1 = 0`,
  `SELECT * FROM "personCache"."PERSON" WHERE 1 = 0`,
  `SELECT * FROM "SYS"."NODES" WHERE 1 = 0`,
  indexesOf("PUBLIC", "CITY"),
  indexesOf("PUBLIC", 'odd "t"'),
  indexesOf("PUBLIC", "it''s. small"),
  indexesOf("personCache", "PERSON"),
  "SELECT * FROM SYS.TABLES WHERE SCHEMA_NAME = 'PUBLIC' AND TABLE_NAME = 'CITY'",
  "SELECT * FROM SYS.TABLES WHERE SCHEMA_NAME = 'PUBLIC' AND TABLE_NAME = 'NOWHERE'",
  "SELECT * FROM SYS.CACHES WHERE CACHE_NAME = 'city_cache'",
  `SELECT * FROM SYS.VIEWS WHERE "SCHEMA" = 'PUBLIC' AND NAME = 'CITIES'`,
  `SELECT * FROM SYS.VIEWS WHERE "SCHEMA" = 'SYS' AND NAME = 'NODES'`,
  `SELECT NAME, "VALUE" FROM SYS.METRICS WHERE NAME LIKE 'cacheGroups.%.TotalAllocatedSize' LIMIT 10000`,
  `SELECT NAME, "VALUE" FROM SYS.METRICS WHERE NAME LIKE 'io.dataregion.%.TotalAllocatedSize' LIMIT 10000`,
  `SELECT UPTIME, HEAP_MEMORY_USED, HEAP_MEMORY_MAX, CUR_CPU_LOAD FROM SYS.NODE_METRICS WHERE NODE_ID = '${node}'`,
  ...["TABLES", "INDEXES", "CLIENT_CONNECTIONS", "NODES WHERE IS_CLIENT = FALSE", "NODES WHERE IS_CLIENT = TRUE"].map(
    (from) => `SELECT COUNT(*) FROM SYS.${from}`,
  ),
  "SELECT QUERY_ID, CAST(SQL AS VARCHAR(2000)), START_TIME, DURATION, INITIATOR_ID FROM SYS.SQL_QUERIES ORDER BY START_TIME LIMIT 51",
];

/** Statements of a user's, whose answers hold every type and every form of an answer. */
const USERS: readonly string[] = [
  "SELECT * FROM T_ALL ORDER BY ID",
  "SELECT * FROM T_ALL WHERE 1 = 0",
  "SELECT DA, TM, TS, CAST(DA AS VARCHAR), CAST(TM AS VARCHAR), CAST(TS AS VARCHAR) FROM TIMES ORDER BY ID",
  "SELECT _KEY, _VAL, ID FROM CITY",
  `SELECT _KEY, _VAL, P.* FROM "personCache".PERSON P`,
  "SELECT NULL",
  "SELECT 1 AS UPDATED",
  "SELECT CAST('NaN' AS DOUBLE), CAST(1 AS DOUBLE)",
  "SELECT (1, 'a')",
  "SELECT ARRAY[1, 2]",
  "SELECT INTERVAL '3' DAY",
  "SELECT TYPE FROM SYS.TABLE_COLUMNS WHERE TABLE_NAME = 'ITEM' AND COLUMN_NAME = 'V'",
  "SELECT N FROM NUMBERS ORDER BY N",
  "EXPLAIN PLAN FOR SELECT * FROM CITY",
  "UPDATE CITY SET AREA = 1.5 WHERE ID = 1",
  "CREATE TABLE MADE (ID INT PRIMARY KEY, V INT)",
];

/** Statements that are refused, each for a mistake of its own; the words in quotes are what no sentence repeats. */
const REFUSED: readonly string[] = [
  "SELEC 'secret-word'",
  "SELECT 'secret-word' FROM NOWHERE",
  "SELECT NOWHERE, 'secret-word' FROM CITY",
  "SELECT NOFUNCTION('secret-word')",
  "SELECT * FROM NOSCHEMA.CITY WHERE NAME = 'secret-word'",
  "SELECT NEXT VALUE FOR NOSEQUENCE",
  "SELECT 'secret-word' + 1",
  "SELECT CAST('secret-word' AS INT)",
  "SELECT CAST('secret-word' AS TIMESTAMP)",
  "SELECT 1/0, 'secret-word'",
  "SELECT 'secret-word",
  "SELECT 'secret-word' # 1",
  "SELECT 'secret-word' FROM CITY GROUP BY",
  "SELECT NAME, COUNT(*) FROM CITY WHERE NAME = 'secret-word' GROUP BY ID",
  "SELECT /*+ QUERY_ENGINE('secret-word') */ 1",
  "SELECT * FROM CITY WHERE NAME = 'secret-word' FOR UPDATE",
  "SELECT ? , 'secret-word'",
  "SELECT 'secret-word' UNION SELECT 1, 2",
  "INSERT INTO CITY (ID, CODE, NAME) VALUES (1, 'A', 'secret-word')",
  "INSERT INTO CITY (ID, CODE, NAME) VALUES (2, 'B', NULL)",
  "INSERT INTO CITY (ID, CODE, NAME) VALUES (3, 'secret-word', 'x')",
  "INSERT INTO CITY (ID, NOWHERE) VALUES (3, 'secret-word')",
  "INSERT INTO CITY (ID, CODE) VALUES (3, 'x', 'secret-word')",
  "UPDATE CITY SET ID = 7 WHERE NAME = 'secret-word'",
  "UPDATE NOWHERE SET V = 'secret-word'",
  "CREATE TABLE CITY (ID INT PRIMARY KEY, V VARCHAR)",
  "CREATE TABLE NOKEY (A INT, B VARCHAR DEFAULT 'secret-word')",
  "CREATE INDEX CITY_NAME ON CITY (NAME)",
  "CREATE INDEX NEWONE ON CITY (NOWHERE)",
  "DROP TABLE NOWHERE",
  "DROP INDEX NOWHERE",
  "ALTER TABLE CITY ADD COLUMN NAME VARCHAR",
  "ALTER TABLE CITY DROP COLUMN NOWHERE",
  "ALTER TABLE NOWHERE ADD COLUMN V INT",
  "CREATE SEQUENCE NOSEQUENCE",
  "TRUNCATE TABLE CITY",
  "CALL ABS(-1)",
  "CREATE USER reader WITH PASSWORD 'secret-word'",
  "KILL QUERY 'secret-word'",
  "KILL QUERY '00000000-0000-0000-0000-000000000001_1'",
  "GRANT SELECT ON CITY TO reader",
];

const write = (name: string, value: unknown): void =>
  writeFileSync(join(FIXTURES, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);

/** The body of an answer: what stands behind its number and its flags, and behind the change of a cluster it may tell. */
const bodyOf = ({ bytes, at }: { readonly bytes: Buffer; readonly at: number }): string => bytes.toString("base64", at);

async function captureAnswers(server: Server): Promise<void> {
  const session = await sessionOf(server);
  await seed(session, server.version !== "2.16.0");
  const { node, transport } = await openTransport(server);
  const answers: Captured[] = [];
  /* oxlint-disable no-await-in-loop -- one connection, and each statement stands on the ones before. */
  for (const sql of [...OWN(node), ...USERS, ...REFUSED]) {
    const partRows = sql.startsWith("SELECT N ") ? 128 : 1_024;
    const answer = await transport.ask((id) =>
      new Writer()
        .i16(2_004)
        .i64(id)
        .i32(0)
        .u8(0)
        .text(undefined)
        .i32(partRows)
        .i32(-1)
        .text(sql)
        .i32(0)
        .u8(0)
        .flags(false, false, false, false, false, true)
        .i64(BigInt(0))
        .flags(true)
        .message(),
    );
    if ("status" in answer) {
      answers.push({ sql, status: answer.status, message: answer.message });
      continue;
    }
    const body = bodyOf(answer);
    const cursor = answer.i64();
    const parts: string[] = [];
    let last = answer.bytes.at(-1);
    while (last === 1 && parts.length < MAX_EMPTY_PARTS) {
      const next = await transport.ask((id) => new Writer().i16(2_005).i64(id).i64(cursor).message());
      if ("status" in next) throw new Error(next.message);
      parts.push(bodyOf(next));
      last = next.bytes.at(-1);
    }
    answers.push({ sql, body, ...(parts.length === 0 ? {} : { parts }) });
  }
  /* oxlint-enable no-await-in-loop */
  for (const each of [session, transport]) each.end(new Error("done") as IgniteError);
  write(`${server.version}-${server.form}`, { node, answers });
}

/** The same instants as the server prints them in other zones. */
async function captureTimes(): Promise<void> {
  const times: CapturedTime[] = [];
  /* oxlint-disable no-await-in-loop -- one server at a time. */
  for (const zone of ZONES) {
    const { server } = await startServer("2.18.0", "h2", zone);
    const session = await sessionOf(server);
    await seed(session, false);
    const named = await ask(session, `SELECT "VALUE" FROM SYS.NODE_ATTRIBUTES WHERE NAME = 'user.timezone'`);
    const { rows } = await ask(
      session,
      "SELECT DA, TM, TS, CAST(DA AS VARCHAR), CAST(TM AS VARCHAR), CAST(TS AS VARCHAR) FROM TIMES ORDER BY ID",
    );
    session.end(new Error("done") as IgniteError);
    times.push({
      zone: String(named.rows[0]?.[0]),
      times: rows.flatMap((row) =>
        [0, 1, 2].map((at) => {
          const { form, ms, nanos } = row[at] as { form: "DATE" | "TIME" | "TIMESTAMP"; ms: number; nanos: number };
          return { form, ms, nanos, words: String(row[at + 3]) };
        }),
      ),
    });
  }
  /* oxlint-enable no-await-in-loop */
  write("times", times);
}

export async function capture(): Promise<void> {
  mkdirSync(FIXTURES, { recursive: true });
  /* oxlint-disable no-await-in-loop -- one server at a time. */
  for (const version of VERSIONS) {
    for (const form of ["h2", "calcite"] as const) {
      await captureAnswers((await startServer(version, form, "Europe/Rome")).server);
    }
  }
  /* oxlint-enable no-await-in-loop */
  await captureTimes();
}
