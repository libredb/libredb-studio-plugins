/** What the live check fills a server with: synthetic rows of every type, and an object of every kind of the tree. */
import { DELIVERED, makePassword, must, type Server, type SignIn } from "./stack";

const STATEMENTS = [
  "create database power precision 'ms' vgroups 2 buffer 16 keep 36500",
  "create database micro precision 'us' vgroups 1 buffer 16 keep 36500",
  "create database nano precision 'ns' vgroups 1 buffer 16 keep 36500",
  "create stable power.meters (ts timestamp, current float, voltage int, phase float) tags (groupid int, location binary(24))",
  "create table power.d1001 using power.meters tags (2, 'North.First')",
  "create table power.d1002 using power.meters tags (3, 'North.Second')",
  "create table power.`d 1003 x` using power.meters tags (4, 'Zürich')",
  "insert into power.d1001 values ('2024-01-01 00:00:00.123', 10.3, 219, 0.31) ('2024-01-01 00:00:01.000', 12.6, 218, 0.33) ('2024-01-01 00:00:02.000', null, null, null)",
  "insert into power.d1002 values ('2024-01-01 00:00:00.500', 1.5, 220, 0.1)",
  "create table power.plain (ts timestamp, k varchar(20) primary key, v bigint, note nchar(50))",
  "insert into power.plain values ('2024-01-01 00:00:00', 'a', 9007199254740993, 'x') ('2024-01-01 00:00:00', 'b', -9223372036854775807, '') ('2024-01-01 00:00:00', 'c', null, null)",
  "create table nano.types (ts timestamp, b bool, i1 tinyint, i2 smallint, i4 int, i8 bigint, u1 tinyint unsigned, u2 smallint unsigned, u4 int unsigned, u8 bigint unsigned, f float, d double, bin binary(40), nch nchar(40), vb varbinary(40), g geometry(100), dc decimal(38,10), ds decimal(10,2), t2 timestamp)",
  "insert into nano.types values ('2024-01-01 00:00:00.123456789', true, -127, -32767, -2147483647, -9223372036854775807, 254, 65534, 4294967294, 18446744073709551614, 3.4e38, 1.7976931348623157e308, 'a\"b\\\\c', '日本 é 𝄞', '\\x00ff10', 'POINT(1 2)', '1234567890123456789012345678.0123456789', '1.10', '1969-12-31 23:59:59.999999999')",
  "insert into nano.types (ts, bin, nch, vb) values ('2024-01-01 00:00:01', '', '', '')",
  "insert into nano.types (ts) values ('2024-01-01 00:00:02')",
  "insert into nano.types (ts, f, d, dc, ds) values ('2024-01-01 00:00:03', 0.1, 2.5e-308, '0.0000000001', '-0.05')",
  "insert into nano.types (ts, d, i8) values ('2024-01-01 00:00:04', 1e21, 9007199254740991)",
  "create table nano.blobs (ts timestamp, b blob)",
  "insert into nano.blobs values ('2024-01-01 00:00:01', '\\x00ff10') ('2024-01-01 00:00:02', null)",
  "create table micro.t (ts timestamp, v int)",
  "insert into micro.t values ('2024-01-01 00:00:00.123456', 1)",
  "create stable power.jt (ts timestamp, v int) tags (info json)",
  `create table power.j1 using power.jt tags ('{"a":1,"b":"x","c":null,"d":1.5}')`,
  "insert into power.j1 values ('2024-01-01', 1)",
  "create database virt vgroups 1 buffer 16",
  "create vtable virt.vt (ts timestamp, cur float from power.d1001.current, vol int from power.d1002.voltage)",
  "create topic tp1 as select ts, voltage from power.meters",
  "create snode on dnode 1",
  "create stream power.s1 interval(10s) sliding(10s) from power.meters into power.s1out as select _twstart, avg(voltage) av from power.meters",
  "create index idx1 on power.meters (location)",
];

/** Names that a statement or a path could be cut by. */
const ODD_NAMES: readonly string[] = [
  ...["it's", 'say "x"', "back\\slash", "tick`ed", "a%b_c", "a/b", "line\nbreak", " space", "größe", "日本", "select"],
];

export interface Seeded {
  readonly oddNames: readonly string[];
  readonly admin: SignIn;
  readonly users: Readonly<Record<"plain" | "blind", SignIn>>;
}

export async function seed(server: Server): Promise<Server & Seeded> {
  for (const statement of STATEMENTS) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, since each needs the one before.
    await must(server, statement);
  }
  await must(server, "create database odd vgroups 1 buffer 16");
  await must(server, "create stable odd.s (ts timestamp, v int) tags (g int)");
  for (const [at, name] of ODD_NAMES.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await must(server, `create table odd.\`${name.replaceAll("`", "``")}\` using odd.s tags (${at})`);
  }
  const users = {
    plain: { user: "plainuser", password: makePassword() },
    blind: { user: "blinduser", password: makePassword() },
  };
  const admin = { user: DELIVERED.user, password: makePassword() };
  await must(server, `create user ${users.plain.user} pass '${users.plain.password}'`);
  await must(server, `create user ${users.blind.user} pass '${users.blind.password}' sysinfo 0`);
  await must(server, `alter user ${admin.user} pass '${admin.password}'`);
  return { ...server, admin, users, oddNames: ODD_NAMES };
}
