/** What the live check's server is filled with: every type, each kind of table, names of every sort, and users. */
import { must, type Server } from "./stack";

const ONE = "clustered into 1 shards with (number_of_replicas = 0)";

const TYPES = `create table ty (
  id bigint primary key, d object(dynamic) as (a int, n object as (x text), email text), ig object(ignored),
  arr array(object(dynamic) as (q int)), g geo_shape, gp geo_point, fv float_vector(3), b bit(4), c character(3),
  ts timestamp with time zone, gen generated always as date_trunc('day', ts), num numeric(20, 5), ip ip,
  ck int default 7 check (ck > 0), tz timestamp without time zone, nn text not null, r real, dp double precision,
  sm smallint, bo boolean, li array(bigint), tl array(timestamp with time zone)
) ${ONE}`;

const ODD = [`odd."q'uote"`, 'odd."漢字"', 'odd."a%b"', 'odd."-dash"', 'odd."select"'];

/** Each statement, in the order it has to run in. */
const STATEMENTS: readonly string[] = [
  TYPES,
  `insert into ty (id, d, ig, arr, g, gp, fv, b, c, ts, num, ip, ck, tz, nn, r, dp, sm, bo, li, tl) values
    (9007199254740993, {a = 1, n = {x = 'y'}, email = 'ann@example.test', big = 9007199254740993}, {zz = 'free'},
     [{q = 1}, {q = 2}], 'POINT(1 2)', [1.5, 2.5], [1, 2, 3], B'1010', 'ab', '2024-02-29T12:34:56.789Z', 12345.67890,
     '10.0.0.1', 1, '2024-02-29T12:34:56', 'it''s "x"', 1.1, 0.1, 3, true, [1, 9007199254740993], ['2024-02-29'])`,
  "insert into ty (id, nn, ts, r, dp) values (2, '', '0001-01-01', 'NaN', 'Infinity')",
  `create table edits (id bigint primary key, v text, n bigint, ts timestamp with time zone, d object as (x int)) ${ONE}`,
  "insert into edits (id, v, n, d) values (9007199254740992, 'a', 1, {x = 1}), (9007199254740993, 'b', 2, {x = 2}), (9007199254740994, 'c', 3, {x = 3})",
  `create table pair (a int, b text, v text, primary key (a, b)) ${ONE}`,
  "insert into pair values (1, 'x', 'one'), (1, 'y', 'two'), (2, 'x', 'three')",
  "create table parted (d text, k int, v text, primary key (d, k)) partitioned by (d) clustered by (k) into 2 shards with (number_of_replicas = 0)",
  "insert into parted values ('a', 1, 'x'), ('b', 2, 'y'), ('c', 3, 'z')",
  "create view vw as select d, count(*) as n from parted group by d",
  `create table gone (a int) ${ONE}`,
  "create view orphan as select * from gone",
  "drop table gone",
  `create table shut (a int) ${ONE}`,
  "alter table shut close",
  "create blob table pics clustered into 1 shards with (number_of_replicas = 0)",
  "create server elsewhere foreign data wrapper jdbc options (url 'jdbc:postgresql://127.0.0.1:1/')",
  "create foreign table ft (a int, b text) server elsewhere options (table_name 'x', schema_name 'public')",
  `create table "MySchema"."UPPER" ("Col Umn" int primary key, "select" text, "a""b" int, "é漢" int) ${ONE}`,
  `insert into "MySchema"."UPPER" values (1, 'one', 2, 3), (2, 'two', 4, 5)`,
  // The server takes no blank and no double quote in the name of a table, and both in that of a column.
  ...ODD.flatMap((name) => [`create table ${name} (id int) ${ONE}`, `insert into ${name} values (1), (2), (3)`]),
  "create user reader with (password = 'reader-of-the-live-check')",
  "grant dql to reader",
  "create user single with (password = 'single-of-the-live-check')",
  "grant dql on table doc.parted to single",
];

/** The tables a statement reads right behind the seed. */
const REFRESHED = ["ty", "edits", "pair", "parted", '"MySchema"."UPPER"', ...ODD];

export async function seed(server: Server): Promise<void> {
  const users = [`create user ${server.user} with (password = '${server.password}')`, `grant all to ${server.user}`];
  for (const statement of [...STATEMENTS, ...users, ...REFRESHED.map((table) => `refresh table ${table}`)]) {
    // oxlint-disable-next-line no-await-in-loop -- each may need the one before it.
    await must(server, statement);
  }
}

/** The tables of two nodes, whose shards are on both. */
export async function seedPair(server: Server): Promise<void> {
  for (const table of ["s", "u", "d"]) {
    // oxlint-disable no-await-in-loop -- each needs the one before it.
    await must(
      server,
      `create table ${table} (id int primary key, v text) clustered into 4 shards with (number_of_replicas = 0)`,
    );
    await must(server, `insert into ${table} select g, 'v' from generate_series(1, 200) as t(g)`);
  }
  await must(
    server,
    "create table pt (d int, v int) partitioned by (d) clustered into 2 shards with (number_of_replicas = 0)",
  );
  await must(server, "insert into pt select g % 3, g from generate_series(1, 300) as t(g)");
  for (const table of ["s", "u", "d", "pt"]) await must(server, `refresh table ${table}`);
  // oxlint-enable no-await-in-loop
}
