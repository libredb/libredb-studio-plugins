/**
 * The fixtures the tests replay: what each version answered to the statements of the package and to a few of a user's,
 * each message whole as its bytes in base64, since the reading of those is what the tests test.
 */
import { lookup } from "node:dns";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Dialect, readConnectionOptions } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { decodeReply, encodeCall, type Field, TYPE } from "../../src/thrift";
import { openTransport } from "../../src/transport";
import type { Captured } from "../helpers/captures";
import { hasTables, type Server } from "./stack";

/** The statements of the package and of a user, by the model. */
const STATEMENTS: Readonly<Record<Dialect, readonly string[]>> = {
  tree: [
    "SHOW VERSION",
    "SHOW VARIABLES",
    "SHOW QUERIES",
    "SHOW CLUSTER",
    "SHOW FUNCTIONS",
    "SHOW DEVICES root.**",
    "SHOW DEVICES root.plant.**",
    "SHOW DEVICES root.plant",
    "SHOW DEVICES root.plant.* LIMIT 10000",
    "SHOW DEVICES root.plant LIMIT 10000",
    "SHOW DEVICES root.plant.line1.* LIMIT 10000",
    "SHOW DEVICES root.odd.* LIMIT 10000",
    "SHOW DEVICES root.plant.line1.pump1",
    "SHOW DEVICES root.plant.types",
    "SHOW DEVICES root.plant.nowhere",
    "SHOW DEVICES root.odd.`a.b`",
    "SHOW TIMESERIES root.plant.line1.pump1.* LIMIT 5001",
    "SHOW TIMESERIES root.plant.types.* LIMIT 5001",
    "SHOW TIMESERIES root.plant.nowhere.* LIMIT 5001",
    "SHOW TIMESERIES root.odd.`a.b`.* LIMIT 5001",
    "COUNT DEVICES root.plant.*",
    "COUNT DEVICES root.plant.line1.*",
    "COUNT DEVICES root.**",
    "COUNT DATABASES root.**",
    "COUNT TIMESERIES root.**",
    "SHOW DATA REGIONS",
    "select * from root.plant.types",
    "select temperature, temperature, running from root.plant.line1.pump1",
    "select * from root.plant.** align by device",
    "select count(temperature) from root.plant.line1.pump1",
    "select last temperature from root.plant.line1.pump1",
    "select * from root.nothing.**",
    "select nowhere from root.plant.types",
    "EXPLAIN select temperature from root.plant.line1.pump1",
    "select temperature frm root.plant.line1.pump1",
    "select nofunc(temperature) from root.plant.line1.pump1",
    "create database root.plant",
    "create timeseries root.plant.types.s_int32 INT32",
    "insert into root.plant.types(time, s_int32) aligned values (8, 'x')",
    "kill query '20260101_000000_00001_1'",
    "delete database root.nowhere",
  ],
  table: [
    "SHOW VERSION",
    "SHOW QUERIES",
    "SHOW CLUSTER",
    "SHOW FUNCTIONS",
    "SHOW DATABASES",
    ...["plant", "odd", "information_schema", "nowhere"].map(
      (name) =>
        `SELECT table_name, table_type, status FROM information_schema.tables WHERE database = '${name}' ORDER BY table_name LIMIT 10001`,
    ),
    'DESCRIBE "plant"."pumps" DETAILS',
    'DESCRIBE "plant"."types" DETAILS',
    'DESCRIBE "plant"."pumps_of_tree" DETAILS',
    'DESCRIBE "plant"."nowhere" DETAILS',
    'DESCRIBE "information_schema"."queries" DETAILS',
    'SHOW CREATE TABLE "plant"."pumps"',
    'SHOW CREATE VIEW "plant"."pumps_of_tree"',
    'SHOW CREATE VIEW "information_schema"."queries"',
    'SHOW CREATE TABLE "plant"."nowhere"',
    'SHOW DEVICES FROM "plant"."pumps" LIMIT 1001',
    "SELECT count(*) FROM information_schema.tables WHERE table_type <> 'SYSTEM VIEW'",
    "SELECT count(*) FROM information_schema.databases",
    "SELECT count(*) FROM information_schema.connections",
    "SELECT database, tsfile_size_bytes FROM information_schema.regions WHERE type = 'DataRegion' LIMIT 10000",
    "select * from plant.types order by time",
    "select time, s_int64 as a, s_double as a, cast('NaN' as double) as n from plant.types order by time",
    "select 1.10, null, 'x', x'00ff'",
    "select * from plant.types where false",
    "select * from hop(data => table(plant.pumps), timecol => 'time', slide => 1ms, size => 2ms)",
    "EXPLAIN select temperature from plant.pumps",
    "select temperature frm plant.pumps",
    "select * from pumps",
    "select nowhere from plant.pumps",
    "select nofunc(temperature) from plant.pumps",
    "create database plant",
    "create table plant.pumps (a int32 field)",
    "drop table plant.nowhere",
    "kill query '20260101_000000_00001_1'",
  ],
};

/** Every reply to `statements`, the answers to each request for a further part among them. */
async function repliesOf(server: Server, dialect: Dialect): Promise<readonly Captured[]> {
  const engine = dialect === "tree" ? "iotdb" : "iotdbtable";
  const connection = { host: "127.0.0.1", port: server.port, ...server.admin };
  const { endpoint, user, password } = readConnectionOptions({ engine, connection });
  const socket = await dial(endpoint, { lookup: () => lookup }, AbortSignal.timeout(60_000));
  const cut = (): Error => new Error("the capture was cut");
  const transport = openTransport(socket, {
    maxFrameBytes: 1 << 26,
    failures: { foreign: cut, tooLarge: cut, unreadable: cut, lost: cut },
  });
  const ask = async (name: string, fields: readonly Field[]) => {
    const body = await transport.request(encodeCall(name, 1, fields));
    return { body, answer: decodeReply(body, name, 1) };
  };
  const opened = await ask("openSession", [
    [
      1,
      TYPE.struct,
      [
        [1, TYPE.i32, 2],
        [2, TYPE.string, "UTC"],
        [3, TYPE.string, user],
        [4, TYPE.string, password],
        [5, TYPE.map, { version: "V_1_0", sql_dialect: dialect }],
      ],
    ],
  ]);
  const session = opened.answer.struct(0)?.bigint(3);
  const id = (await ask("requestStatementId", [[1, TYPE.i64, session]])).answer.bigint(0);
  const captured: Captured[] = [];
  /* oxlint-disable no-await-in-loop -- one session, so one request after the other. */
  for (const sql of STATEMENTS[dialect]) {
    const first = await ask("executeStatementV2", [
      [
        1,
        TYPE.struct,
        [
          [1, TYPE.i64, session],
          [2, TYPE.string, sql],
          [3, TYPE.i64, id],
          [4, TYPE.i32, 2],
          [5, TYPE.i64, BigInt(60_000)],
        ],
      ],
    ]);
    const replies = [first.body];
    const query = first.answer.struct(0)?.bigint(2);
    for (let more = first.answer.struct(0)?.boolean(14); more === true;) {
      const next = await ask("fetchResultsV2", [
        [
          1,
          TYPE.struct,
          [
            [1, TYPE.i64, session],
            [2, TYPE.string, sql],
            [3, TYPE.i32, 2],
            [4, TYPE.i64, query],
            [5, TYPE.bool, true],
            [6, TYPE.i64, BigInt(60_000)],
            [7, TYPE.i64, id],
          ],
        ],
      ]);
      replies.push(next.body);
      more = next.answer.struct(0)?.boolean(7);
    }
    captured.push({ dialect, sql, replies: replies.map((body) => body.toString("base64")), texts: textsOf(replies) });
  }
  /* oxlint-enable no-await-in-loop */
  transport.end(cut());
  return captured;
}

/** The runs of readable text in the replies, for who reads the fixture and for what searches the texts of servers. */
const textsOf = (replies: readonly Buffer[]): string[] => [
  ...new Set(replies.flatMap((body) => String(body).match(/[\x20-\x7e]{4,}/g) ?? [])),
];

export async function capture(server: Server): Promise<void> {
  const captured = [...(await repliesOf(server, "tree"))];
  if (hasTables(server.version)) captured.push(...(await repliesOf(server, "table")));
  const directory = join(import.meta.dir, "..", "fixtures", `iotdb-${server.version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(captured, null, 2)}\n`);
}
