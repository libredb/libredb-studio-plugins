/**
 * The fixtures the tests replay: what each version answered to the statements of the package and to a few of a user's,
 * the head as its text and each block as its bytes in base64, since a reading of either is what the tests test.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookup } from "node:dns";
import { readConnectionOptions } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { TdengineError } from "../../src/errors";
import { openWebSocket } from "../../src/websocket";
import type { Captured } from "../helpers/captures";
import type { Server } from "./stack";

const inTables = "FROM information_schema.ins_tables WHERE";
const SUBTABLES = "type IN ('CHILD_TABLE', 'VIRTUAL_CHILD_TABLE')";

/** Statements every version refuses, each for a mistake of its own. */
const REFUSED: readonly string[] = [
  "select nofunc(1)",
  "select nowhere from power.meters",
  "select * from meters",
  "select * from power.nowhere",
  "select * from nowhere.meters",
  "create database power",
  "create table power.plain (ts timestamp, v int)",
  "create table power.wrong (v int)",
  "drop database nowhere",
  "drop table power.nowhere",
  "alter table power.plain drop column nowhere",
  "insert into power.plain values ('x', 'y')",
  "insert into power.d1001 (nowhere) values (1)",
  "select sum(k) from power.plain",
  "select ts from power.meters group by voltage",
  "select count(*) from power.meters interval(1x)",
  "kill query 'x'",
];

/** Statements whose answers hold no time of the capture and no number that differs from one start to the next. */
const STATEMENTS: readonly string[] = [
  "SELECT server_version()",
  "SELECT timezone()",
  "SELECT name FROM information_schema.ins_databases ORDER BY name LIMIT 10001",
  "SELECT stable_name, isvirtual FROM information_schema.ins_stables WHERE db_name = 'power' ORDER BY stable_name LIMIT 10001",
  `SELECT count(*) ${inTables} db_name = 'power' AND ${SUBTABLES}`,
  `SELECT count(*) ${inTables} db_name = 'power' AND ${SUBTABLES} AND stable_name = 'meters'`,
  `SELECT table_name, type ${inTables} db_name = 'power' AND ${SUBTABLES} ORDER BY table_name LIMIT 10000`,
  `SELECT table_name, type ${inTables} db_name = 'power' AND type NOT IN ('CHILD_TABLE', 'VIRTUAL_CHILD_TABLE') ORDER BY table_name LIMIT 10001`,
  `SELECT table_name, type ${inTables} db_name = 'virt' AND type NOT IN ('CHILD_TABLE', 'VIRTUAL_CHILD_TABLE') ORDER BY table_name LIMIT 10001`,
  "SELECT topic_name FROM information_schema.ins_topics WHERE db_name = 'power' ORDER BY topic_name LIMIT 10001",
  "DESCRIBE `power`.`meters`",
  "DESCRIBE `power`.`d1001`",
  "DESCRIBE `power`.`plain`",
  "DESCRIBE `power`.`nowhere`",
  "SELECT index_name, column_name, index_type FROM information_schema.ins_indexes WHERE db_name = 'power' AND table_name = 'meters' LIMIT 1001",
  "SHOW CREATE TABLE `power`.`meters`",
  "SHOW CREATE TABLE `power`.`d1001`",
  "SHOW CREATE TABLE `information_schema`.`ins_tables`",
  "SELECT TAGS tbname, `groupid`, `location` FROM `power`.`meters` LIMIT 1001",
  "SELECT tag_name, tag_type, tag_value FROM information_schema.ins_tags WHERE db_name = 'power' AND table_name = 'd1001'",
  "SELECT sql FROM information_schema.ins_streams WHERE db_name = 'power' AND stream_name = 's1'",
  "SELECT sql FROM information_schema.ins_topics WHERE db_name = 'power' AND topic_name = 'tp1'",
  "select * from nano.types order by ts",
  "select * from nano.blobs order by ts",
  "select * from micro.t",
  "select v, info from power.jt",
  "select ts, k, v, note from power.plain order by ts, k",
  "select sqrt(-1), 1.5, 'x', null",
  "select * from power.meters where ts > '2030-01-01'",
  "EXPLAIN select * from power.meters",
  "DESCRIBE `information_schema`.`ins_databases`",
  "selec 1",
  "insert into power.nowhere values (now, 1)",
  ...REFUSED,
];

/** The bytes of a block request, as the package forms them. */
function blockRequest(id: number): Buffer {
  const body = Buffer.alloc(26);
  for (const [value, at] of [
    [1, 0],
    [id, 8],
    [7, 16],
  ] as const) {
    body.writeBigUInt64LE(BigInt(value), at);
  }
  body.writeUInt16LE(1, 24);
  return body;
}

export async function capture(server: Server): Promise<void> {
  const connection = { host: "127.0.0.1", port: server.port, ...server.admin };
  const { endpoint, user, password } = readConnectionOptions({ connection: connection as never });
  const socket = await dial(endpoint, { lookup: () => lookup }, AbortSignal.timeout(60_000));
  const failure = (): Error => new TdengineError("connection", "the capture was cut");
  const session = openWebSocket(socket, {
    request: { host: endpoint.display, path: "/ws", userAgent: "capture" },
    bounds: { headBytes: 16_384, headTimeoutMs: 8_000, textBytes: 1 << 24, binaryBytes: 1 << 26 },
    failures: { refused: failure, silent: failure, unreadable: failure, tooLarge: failure, lost: failure },
  });
  await session.ready;
  const asked = async (action: string, args: object): Promise<string> => {
    session.text(JSON.stringify({ action, args: { req_id: 1, ...args } }));
    const message = await session.next();
    if (!("text" in message)) throw new Error("expected a text");
    return message.text;
  };
  await asked("conn", { user, password, tz: "UTC" });
  const captured: Captured[] = [];
  /* oxlint-disable no-await-in-loop -- one session, so one request after the other. */
  for (const sql of STATEMENTS) {
    const answer = JSON.parse(await asked("query", { sql })) as Record<string, unknown>;
    const { timing: _, id, ...head } = answer;
    const blocks: string[] = [];
    while (answer.code === 0 && answer.is_update === false) {
      session.binary(blockRequest(id as number));
      const message = await session.next();
      if (!("binary" in message)) throw new Error("expected bytes");
      const rest = 42 + message.binary.readUInt32LE(38);
      if (message.binary[rest + 8] !== 0) break;
      blocks.push(message.binary.toString("base64", rest + 13));
    }
    captured.push({ sql, head, blocks });
  }
  /* oxlint-enable no-await-in-loop */
  session.end(failure());
  const directory = join(import.meta.dir, "..", "fixtures", `tdengine-${server.version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(captured, null, 2)}\n`);
}
