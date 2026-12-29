/** What the live check fills a server with: synthetic rows of every type, and an object of every kind of both trees. */
import { IotdbError } from "../../src/errors";
import { spellPath } from "../../src/names";
import type { Session } from "../../src/session";
import { DELIVERED, hasTables, makePassword, must, type Server, sessionTo, type SignIn } from "./stack";

const TYPES = "BOOLEAN INT32 INT64 FLOAT DOUBLE TEXT STRING BLOB DATE TIMESTAMP".split(" ");
const FIELDS = TYPES.map((type) => `s_${type.toLowerCase()}`);

const FULL = "true, 2147483647, 9223372036854775807, 3.4028235e38, 1.7976931348623157e308";
const EMPTY = "false, -2147483648, -9223372036854775808, 0.1, -0.5";

const TREE: readonly string[] = [
  "create database root.plant",
  `create aligned timeseries root.plant.types(${TYPES.map((type, at) => `${FIELDS[at]} ${type}`).join(", ")})`,
  `insert into root.plant.types(time, ${FIELDS.join(", ")}) aligned values (1, ${FULL}, 'é 𝄞 日本', 'a"b\\c', X'00ff10', '2026-02-28', 1798562843570)`,
  `insert into root.plant.types(time, ${FIELDS.join(", ")}) aligned values (2, ${EMPTY}, '', '', X'', '1000-01-01', -1)`,
  "insert into root.plant.types(time, s_int64) aligned values (3, 9007199254740993)",
  "insert into root.plant.types(time, s_double) aligned values (4, NaN)",
  "create timeseries root.plant.line1.pump1.temperature(temp) DOUBLE tags(unit='C', 'x y'='a''b') attributes(note='north')",
  "create timeseries root.plant.line1.pump1.running BOOLEAN",
  "insert into root.plant.line1.pump1(time, temperature, running) values (1, 20.5, true), (2, 21.5, false), (3, 22.5, true)",
  "insert into root.plant.line1.pump1.motor(time, rpm) values (1, 1400)",
  "insert into root.plant.line1.pump2(time, temperature) values (1, 19.5)",
  "create database root.odd",
];

/** Nodes that a statement or a path could be cut by; the server lets none be called time, and
 * lists no device beside one that is called root. */
const ODD_NODES: readonly string[] = [
  ...'a.b|it\'s|say "x"|b`q|ü|温度|a b|*|**|select|a\\b|-- x|/* x */|1|1.5|2e3|${x}|1a|A|a|#|;'.split("|"),
];

const TABLE: readonly string[] = [
  "create database plant",
  `create table plant.types (time timestamp time, region string tag, model string attribute, ${TYPES.map((type, at) => `${FIELDS[at]} ${type} field`).join(", ")})`,
  `insert into plant.types (time, region, model, ${FIELDS.join(", ")}) values (1, 'eu', 'm1', ${FULL}, 'é 𝄞 日本', 'a"b\\c', X'00ff10', '2026-02-28', 1798562843570), (2, null, null, ${EMPTY}, '', '', X'', '1000-01-01', -1)`,
  "create table plant.pumps (time timestamp time, line string tag, pump string tag, vendor string attribute, temperature double field comment 'in C') comment 'the pumps' with (ttl=36500000000000)",
  "insert into plant.pumps (time, line, pump, vendor, temperature) values (1, 'l1', 'p1', 'v', 20.5), (2, 'l1', 'p1', 'v', 21.5), (1, 'l1', 'p2', 'w', 19.5)",
  "create view plant.pumps_of_tree (line tag, pump tag, temperature double field) as root.plant.**",
  "create database odd",
];

/** Names of tables, in the small letters the server keeps. */
const ODD_TABLES: readonly string[] = [
  ..."t a.b|it's|q\"q|ü|select|root|1a|x/y|a`b|a\\b|-- x|/* x */|;|温度|a%b_c".split("|"),
];

export interface Seeded {
  readonly oddNodes: readonly string[];
  readonly oddTables: readonly string[];
  readonly users: Readonly<Record<"reader" | "blind", SignIn>>;
}

async function inTurn(session: Session, statements: readonly string[]): Promise<void> {
  for (const statement of statements) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, since each needs the one before.
    await must(session, statement);
  }
}

export async function seed(server: Server): Promise<Server & Seeded> {
  const tree = await sessionTo(server, "tree");
  const users = {
    reader: { user: "reader", password: makePassword() },
    blind: { user: "blind", password: makePassword() },
  };
  await inTurn(tree, [
    ...TREE,
    ...ODD_NODES.map((node) => `create timeseries ${spellPath(["root", "odd", node, "s1"])} INT32`),
    ...ODD_NODES.map((node) => `create timeseries ${spellPath(["root", "odd", "names", node])} INT32`),
    `create user reader '${users.reader.password}'`,
    `create user blind '${users.blind.password}'`,
    "grant read on root.** to user reader",
  ]);
  if (hasTables(server.version)) {
    const table = await sessionTo(server, "table");
    await inTurn(table, [
      ...TABLE,
      ...ODD_TABLES.map(
        (name) => `create table odd."${name.replaceAll('"', '""')}" ("Tag A" string tag, "f.1" int64 field)`,
      ),
      "grant select on database plant to user reader",
    ]);
    table.end(new IotdbError("cancelled", "seeded"));
  }
  const admin = { user: DELIVERED.user, password: makePassword() };
  await must(tree, `alter user root set password '${admin.password}'`);
  tree.end(new IotdbError("cancelled", "seeded"));
  return {
    ...server,
    admin,
    users,
    oddNodes: ODD_NODES,
    oddTables: hasTables(server.version) ? ODD_TABLES : [],
  };
}

const BIG_ROWS = 1_500_000;
const HUGE_DEVICES = 100_000;
const LANES = 8;

/** Runs the statements `next` answers on several sessions until it answers none. */
async function inLanes(server: Server, next: () => string | undefined): Promise<void> {
  const lane = async (): Promise<void> => {
    const session = await sessionTo(server, "tree");
    for (let statement = next(); statement !== undefined; statement = next()) {
      // oxlint-disable-next-line no-await-in-loop -- one session carries one statement at a time.
      await must(session, statement);
    }
    session.end(new IotdbError("cancelled", "filled"));
  };
  await Promise.all(Array.from({ length: LANES }, lane));
}

/** Fills `root.big` with 1,500,000 rows, `root.wide` with rows of 1 MB and `root.huge` with 100,000 devices. */
export async function fillLarge(server: Server): Promise<void> {
  const tree = await sessionTo(server, "tree");
  await inTurn(tree, [
    "create database root.big",
    "create aligned timeseries root.big.d1(i INT64, f DOUBLE, t TEXT, b BOOLEAN)",
    "create database root.wide",
    "create timeseries root.wide.d.t TEXT",
    "create database root.huge",
    `create device template ten aligned (${Array.from({ length: 10 }, (_, at) => `s${at} DOUBLE`).join(", ")})`,
    "set device template ten to root.huge.g",
  ]);
  let row = 0;
  await inLanes(server, () => {
    if (row === BIG_ROWS) return undefined;
    const values = Array.from({ length: 10_000 }, (_, at) => {
      const each = row + at;
      return `(${each},${each},${each / 7},'text of row ${each}',${each % 2 === 0})`;
    });
    row += values.length;
    return `insert into root.big.d1(time, i, f, t, b) aligned values ${values.join(",")}`;
  });
  let wide = 0;
  const text = "x".repeat(1_000_000);
  await inLanes(server, () =>
    wide < 60 ? `insert into root.wide.d(time, t) values (${(wide += 1)}, '${text}')` : undefined,
  );
  let device = 0;
  await inLanes(server, () =>
    device < HUGE_DEVICES ? `create timeseries using device template on root.huge.g.d${(device += 1)}` : undefined,
  );
  tree.end(new IotdbError("cancelled", "filled"));
  if (!hasTables(server.version)) return;
  const table = await sessionTo(server, "table");
  const rows = Array.from({ length: 3_000 }, (_, at) => `(${at},'t${at % 3}',${at},'text of row ${at}')`);
  await inTurn(table, [
    "create database big",
    "create table big.n (time timestamp time, tag string tag, i int64 field, s string field)",
    `insert into big.n (time, tag, i, s) values ${rows.join(",")}`,
  ]);
  table.end(new IotdbError("cancelled", "filled"));
}
