/**
 * What the live check's servers are filled with, and the one request of the check's own the package never sends: the
 * activation of a cluster. Every other request goes through the package's own connection.
 */
import { lookup } from "node:dns";
import { Writer } from "../../src/codec";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { readerOf, type WholeAnswer } from "../../src/reads";
import { openSession, type Session } from "../../src/session";
import { createTransport, type Transport } from "../../src/transport";
import type { Server } from "./stack";

/** What a server with its own sign-in is delivered with. */
export const DELIVERED = { user: "ignite", password: "ignite" };
const EGRESS = { lookup: () => lookup };
const ACTIVATE = 5_001;

type SignIn = typeof DELIVERED;

function optionsOf({ port }: Pick<Server, "port">, signIn?: SignIn) {
  return readConnectionOptions({ connection: { host: "127.0.0.1", port, ...signIn } } as ConnectionInput);
}

export function sessionOf(server: Pick<Server, "port">, signIn?: SignIn): Promise<Session> {
  return openSession(optionsOf(server, signIn), EGRESS, AbortSignal.timeout(20_000));
}

export function ask(session: Session, sql: string): Promise<WholeAnswer> {
  return readerOf(session)(sql, 10_000);
}

/** A connection that is signed in, below the package's own statements, and the node behind it. */
export async function openTransport(
  server: Pick<Server, "port">,
  signIn?: SignIn,
): Promise<{ readonly transport: Transport; readonly node: string }> {
  const transport = createTransport(await dial(optionsOf(server).endpoint, EGRESS, AbortSignal.timeout(20_000)));
  const greeting = new Writer().u8(1).i16(1).i16(7).i16(0).u8(2).bytes(Buffer.alloc(1));
  if (signIn !== undefined) greeting.text(signIn.user).text(signIn.password);
  const welcome = await transport.greet(greeting.message());
  // One byte that says it is one, the server's features behind their code and their length, and the code of the node.
  welcome.skip(2);
  welcome.sized();
  welcome.skip(1);
  return { transport, node: welcome.uuid() };
}

/** Makes the cluster of a server with sign-in active, which is not until somebody asks for it. */
export async function activate(server: Server): Promise<void> {
  const { transport } = await openTransport(server, DELIVERED);
  const answer = await transport.ask((id) => new Writer().i16(ACTIVATE).i64(id).flags(true).message());
  if ("status" in answer) throw new Error(`the cluster was not activated: ${answer.message}`);
  transport.end(new Error("done") as never);
}

const TYPES =
  "ID INT PRIMARY KEY, B BOOLEAN, TI TINYINT, SI SMALLINT, BI BIGINT, DE DECIMAL(38, 10), DE2 DECIMAL, R REAL, D DOUBLE, C CHAR(5), V VARCHAR(20), V2 VARCHAR, DA DATE, TM TIME, TS TIMESTAMP, U UUID, BN BINARY(4), VB VARBINARY";

const EVERY_TYPE: readonly string[] = [
  `CREATE TABLE T_ALL (${TYPES})`,
  "INSERT INTO T_ALL VALUES (1, TRUE, 127, 32767, 9223372036854775807, 12345678901234567890.0123456789, 1.50, 0.1, 0.1, 'ab', 'x', 'çığ 𝄞', DATE '2026-02-28', TIME '23:59:59', TIMESTAMP '2026-02-28 23:59:59.123456789', '550e8400-e29b-41d4-a716-446655440000', X'0a0b0c0d', X'00ff')",
  "INSERT INTO T_ALL VALUES (2, FALSE, -128, -32768, -9223372036854775808, -0.0000000001, -123, -3.4E38, 1.7976931348623157E308, '', '', '', DATE '1000-01-01', TIME '00:00:00', TIMESTAMP '1900-01-01 00:00:00', '00000000-0000-0000-0000-000000000001', X'', X'')",
  "INSERT INTO T_ALL (ID, DE) VALUES (3, 0)",
  "INSERT INTO T_ALL (ID, BI, DE) VALUES (4, 9007199254740993, -1234567890123456789012345678.0123456789)",
];

/** The table with a value of every type, which needs nothing of the server's configuration. */
export async function seedTypes(session: Session): Promise<void> {
  for (const sql of EVERY_TYPE) {
    // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
    await ask(session, sql);
  }
}

/** The instants whose words are told apart by the calendar, the zone's old offsets and its changes of the clock. */
const TIMES: readonly string[] = [
  ...["0001-01-01 00:00:00", "1582-10-04 23:59:59.5", "1582-10-15 00:00:00", "1883-11-18 12:00:00"],
  ...["1899-12-31 23:59:59.999999999", "1900-01-01 00:00:00", "1969-12-31 23:59:59.999999", "1970-01-01 00:00:00"],
  ...["2026-03-29 03:30:00", "2026-07-01 12:00:00", "2026-10-25 02:30:00", "2026-12-29 01:02:03.04"],
  "9999-12-31 23:59:59.999999999",
];

/** Tables with every type and every kind of name, one of which both engines have a word of their own for. */
export async function seed(session: Session, hasViews: boolean): Promise<void> {
  const statements = [
    ...EVERY_TYPE,
    `CREATE TABLE CITY (ID INT, CODE VARCHAR(3), NAME VARCHAR(40) NOT NULL DEFAULT 'none', AREA DECIMAL(10,2), D DATE, T TIME, TS TIMESTAMP, U UUID, B BINARY(8), F BOOLEAN, R REAL, DO DOUBLE, S SMALLINT, TI TINYINT, C CHAR(4), VB VARBINARY, PRIMARY KEY (ID, CODE)) WITH "TEMPLATE=partitioned,BACKUPS=1,AFFINITY_KEY=ID,CACHE_NAME=city_cache,KEY_TYPE=CityKey,VALUE_TYPE=City"`,
    "CREATE INDEX CITY_NAME ON CITY (NAME ASC, AREA DESC)",
    "INSERT INTO CITY (ID, CODE, NAME, AREA) VALUES (1, 'A', 'Aa', 1)",
    `CREATE TABLE "odd ""t""" ("I d" INT PRIMARY KEY, "v'v" VARCHAR) WITH "ATOMICITY=TRANSACTIONAL,TEMPLATE=replicated"`,
    `CREATE TABLE "it's. small" ("a""b" INT PRIMARY KEY, "Ü" VARCHAR)`,
    "CREATE TABLE SHOP.ITEM (ID INT PRIMARY KEY, V INT)",
    `INSERT INTO "personCache".PERSON (_KEY, NAME, AGE) VALUES (1, 'Ada', 36)`,
    "CREATE TABLE TIMES (ID INT PRIMARY KEY, DA DATE, TM TIME, TS TIMESTAMP)",
    ...TIMES.map(
      (time, at) =>
        `INSERT INTO TIMES VALUES (${at}, DATE '${time.slice(0, 10)}', TIME '${time.slice(11, 19)}', TIMESTAMP '${time}')`,
    ),
    "CREATE TABLE NUMBERS (N BIGINT PRIMARY KEY, V INT)",
    ...(hasViews ? ["CREATE VIEW CITIES AS SELECT ID, NAME FROM CITY"] : []),
  ];
  // oxlint-disable-next-line no-await-in-loop -- each stands on the one before.
  for (const sql of statements) await ask(session, sql);
  for (let from = 0; from < 300; from += 100) {
    const rows = Array.from({ length: 100 }, (_, at) => `(${from + at}, ${(from + at) % 7})`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await ask(session, `INSERT INTO NUMBERS VALUES ${rows.join(", ")}`);
  }
}

/** The rows of the table the stops read, and how many small tables stand beside it. */
const BIG_ROWS = 100_000;
const MANY_TABLES = 1_000;

/** What the longer checks need: a table to work on for a while, and many small ones in one group of caches. */
export async function seedLarge(session: Session): Promise<void> {
  await ask(session, "CREATE TABLE BIG (A INT PRIMARY KEY, B INT, C VARCHAR)");
  await ask(session, "CREATE TABLE STOPPED (K BIGINT PRIMARY KEY, W INT)");
  /* oxlint-disable no-await-in-loop -- one statement after the other. */
  for (let from = 0; from < BIG_ROWS; from += 1_000) {
    const rows = Array.from({ length: 1_000 }, (_, at) => `(${from + at}, 0, 'row ${from + at}')`);
    await ask(session, `INSERT INTO BIG VALUES ${rows.join(", ")}`);
  }
  for (let at = 0; at < MANY_TABLES; at += 1) {
    const how = 'WITH "TEMPLATE=replicated,CACHE_GROUP=many"';
    await ask(session, `CREATE TABLE SHOP.T${String(at).padStart(4, "0")} (ID INT PRIMARY KEY, V INT) ${how}`);
  }
  /* oxlint-enable no-await-in-loop */
}
