/**
 * What the live check fills a server with: a database with a table of every kind and index, a table with every type a
 * column can have, names that need quotes, views, a flow, and a million rows for the reads that take time.
 */
import { must, type Server } from "./stack";

/** A column of each type, with a row of values at a bound, a row of ordinary ones and a row of nulls. */
const TYPES: readonly (readonly [name: string, type: string, bound: string, ordinary: string])[] = [
  ["i8", "TINYINT", "-128", "1"],
  ["i64", "BIGINT", "-9223372036854775808", "9007199254740993"],
  ["i64s", "BIGINT", "9007199254740991", "-9007199254740991"],
  ["u64", "BIGINT UNSIGNED", "18446744073709551615", "7"],
  ["f32", "FLOAT", "1.5", "0.1"],
  ["f64", "DOUBLE", "1.7976931348623157e308", "-0.1"],
  ["small", "DOUBLE", "-5e-324", "5e-324"],
  ["dec", "DECIMAL(38, 10)", "1234567890123456789012345678.0123456789", "1.10"],
  ["b", "BOOLEAN", "true", "false"],
  ["s", "STRING", "''", "'vär \"q\" \\ \u{1f600}'"],
  ["bin", "VARBINARY", "X'00ff10'", "X''"],
  ["d", "DATE", "'9999-12-31'", "'2024-02-29'"],
  ["t0", "TIMESTAMP(0)", "'1969-12-31 23:59:59'", "'2024-02-29 12:34:56'"],
  ["t3", "TIMESTAMP(3)", "'1969-12-31 23:59:59.999'", "'2024-02-29 12:34:56.789'"],
  ["t6", "TIMESTAMP(6)", "'1969-12-31 23:59:59.999999'", "'2024-02-29 12:34:56.789012'"],
  ["t9", "TIMESTAMP(9)", "'1969-12-31 23:59:59.999999999'", "'2024-02-29 12:34:56.123456789'"],
  ["j", "JSON", '\'{"a": 9007199254740993, "b": [1.50]}\'', "'[]'"],
  ["v", "VECTOR(3)", "'[1.0, 2.0, 3.0]'", "'[0.5, 0.0, -1.0]'"],
];

const list = (pick: (each: (typeof TYPES)[number]) => string): string => TYPES.map(pick).join(", ");

/** Every kind of sign a name may hold here. */
const EMPTY_TABLES = ["my-table", "a.b", "a:b@c#d"];

const STATEMENTS: readonly string[] = [
  "CREATE DATABASE shop WITH (ttl='10000d')",
  'CREATE DATABASE "my-db"',
  "CREATE DATABASE empty_db",
  "CREATE TABLE shop.cpu (host STRING COMMENT 'the host', \"region\" STRING, \"usage\" DOUBLE DEFAULT 0.5, cores INT NOT NULL, note STRING FULLTEXT INDEX, trace_id STRING SKIPPING INDEX, ts TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, TIME INDEX (ts), PRIMARY KEY (host, \"region\")) PARTITION ON COLUMNS (host) (host < 'm', host >= 'm') WITH ('merge_mode'='last_non_null')",
  "CREATE TABLE shop.logs (\"level\" STRING INVERTED INDEX, msg STRING, ts TIMESTAMP(9) TIME INDEX) WITH ('append_mode'='true')",
  "CREATE TABLE shop.phy (ts TIMESTAMP TIME INDEX, val DOUBLE) ENGINE=metric WITH ('physical_metric_table'='')",
  "CREATE TABLE shop.http_requests (ts TIMESTAMP TIME INDEX, val DOUBLE, job STRING, instance STRING, PRIMARY KEY(job, instance)) ENGINE=metric WITH ('on_physical_table'='phy')",
  'CREATE TABLE shop."Select" ("Order" INT, "a b" STRING, ts TIMESTAMP TIME INDEX)',
  ...EMPTY_TABLES.map((name) => `CREATE TABLE shop."${name}" (n INT, ts TIMESTAMP TIME INDEX)`),
  `CREATE TABLE shop.types (k INT, ${list(([name, type]) => `"${name}" ${type}`)}, ts TIMESTAMP TIME INDEX)`,
  `INSERT INTO shop.types VALUES (1, ${list(([, , bound]) => bound)}, 1)`,
  `INSERT INTO shop.types VALUES (2, ${list(([, , , ordinary]) => ordinary)}, 2)`,
  `INSERT INTO shop.types VALUES (3, ${list(() => "NULL")}, 3)`,
  // In a row of its own: a function among the values has the server read the others in another way.
  "INSERT INTO shop.types (k, f64, ts) VALUES (4, arrow_cast('NaN', 'Float64'), 4)",
  "INSERT INTO shop.cpu (host, \"region\", \"usage\", cores, note, trace_id, ts) VALUES ('alpha', 'eu', 1.5, 4, 'slow disk', 't1', '2024-01-01 00:00:00'), ('zeta', 'us', NULL, 8, 'ok', 't2', '2024-01-01 00:00:10')",
  "INSERT INTO shop.logs VALUES ('info', 'hello', '2024-02-29 12:34:56.123456789')",
  "INSERT INTO shop.http_requests (ts, val, job, instance) VALUES ('2024-01-01 00:00:00', 1, 'api', 'a:1'), ('2024-01-01 00:00:15', 5, 'api', 'a:1')",
  'CREATE VIEW shop.busy AS SELECT host, "usage" FROM shop.cpu WHERE "usage" > 1',
  'CREATE VIEW shop.busy_named (h, u) AS SELECT host, "usage" FROM shop.cpu',
  "CREATE TABLE shop.gone (n INT, ts TIMESTAMP TIME INDEX)",
  "CREATE VIEW shop.broken AS SELECT n FROM shop.gone",
  "DROP TABLE shop.gone",
  "COMMENT ON TABLE shop.cpu IS 'load of each host'",
  "CREATE TABLE shop.plain (n INT, txt STRING, ts TIMESTAMP TIME INDEX)",
  "INSERT INTO shop.plain VALUES (1, 'one', 1), (2, '', 2), (3, NULL, 3)",
  "ADMIN flush_table('shop.cpu')",
  "CREATE TABLE public.big (n BIGINT, v DOUBLE, ts TIMESTAMP TIME INDEX) WITH ('append_mode'='true')",
  "INSERT INTO public.big SELECT value, value * 0.5, value::TIMESTAMP(3) FROM generate_series(1, 1000000)",
];

const FLOW =
  "CREATE FLOW cpu_avg SINK TO cpu_avg_sink EXPIRE AFTER '1h' COMMENT 'mean' AS SELECT avg(\"usage\") AS mean, date_bin('1 minutes'::INTERVAL, ts) AS w FROM cpu GROUP BY w";

export async function seed(server: Server): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each statement stands on the ones before it.
  for (const statement of STATEMENTS) await must(server, statement);
  await must(server, FLOW, "shop");
}
