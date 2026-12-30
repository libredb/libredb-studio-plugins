/**
 * What the live check reads: streams of every mode, views that end and views that do not, views on views, a dictionary,
 * functions, an external stream, and rows whose values are easy to lose. The JavaScript function is made and dropped,
 * and never called.
 */
import { must, pause, type Server } from "./stack";

const LIVE = "SETTINGS query_mode='streaming'";

const OBJECTS = [
  "CREATE STREAM devices (device string, temperature float32, site low_cardinality(nullable(string)) DEFAULT 'x', at datetime64(3) DEFAULT now64(3)) COMMENT 'sensors'",
  "CREATE STREAM prices (sku string, price decimal(18,4), n int64) PRIMARY KEY sku SETTINGS mode='versioned_kv'",
  "CREATE STREAM changes (id int32, v string) PRIMARY KEY id SETTINGS mode='changelog_kv'",
  "CREATE STREAM clog (id int32, v string) SETTINGS mode='changelog'",
  "CREATE RANDOM STREAM rnd (id int64 DEFAULT rand64(), t float32 DEFAULT rand()%100) SETTINGS eps=5",
  'CREATE STREAM `we ird."name` (`a"b` int32, `ü` string)',
  "CREATE STREAM per_site (site string, c uint64)",
  "CREATE VIEW v_hot AS SELECT device, temperature FROM devices WHERE temperature > 30",
  "CREATE VIEW v_hist AS SELECT device, max(temperature) AS m FROM table(devices) GROUP BY device",
  `CREATE VIEW v_live AS SELECT device, temperature FROM devices ${LIVE}`,
  "CREATE VIEW v_two AS SELECT device FROM v_live",
  "CREATE VIEW v_three AS SELECT device FROM v_two",
  `CREATE VIEW v_window AS SELECT window_start, count() AS c FROM tumble(devices, 1s) GROUP BY window_start ${LIVE}`,
  `CREATE VIEW v_rnd AS SELECT id FROM rnd ${LIVE}`,
  "CREATE VIEW v_swap AS SELECT device FROM devices",
  "CREATE MATERIALIZED VIEW mv_site INTO per_site AS SELECT coalesce(site,'-') AS site, count() AS c FROM devices GROUP BY site",
  "CREATE MATERIALIZED VIEW mv_own AS SELECT device, max(temperature) AS m FROM devices GROUP BY device",
  "CREATE DICTIONARY d_sites (id uint64, name string DEFAULT '') PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
  "CREATE DICTIONARY d_web (id uint64, name string DEFAULT '') PRIMARY KEY id SOURCE(HTTP(URL 'http://someone:seed-secret-1@127.0.0.1:9/x' FORMAT 'CSV' CREDENTIALS(USER 'u' PASSWORD 'seed-secret-2'))) LAYOUT(FLAT()) LIFETIME(0)",
  "CREATE OR REPLACE FUNCTION twice(x float32) RETURNS float32 LANGUAGE JAVASCRIPT AS $$ function twice(xs){ return xs.map(x=>2*x) } $$",
  "CREATE FUNCTION plus_one AS (x) -> x + 1",
  "CREATE DATABASE shop",
  "CREATE STREAM shop.orders (id int64, total decimal(38,6), tags array(string)) ORDER BY id",
  "CREATE EXTERNAL STREAM ext_log (raw string) SETTINGS type='log', log_files='proton-server.log', log_dir='/var/log/proton-server', timestamp_regex='^(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+)', row_delimiter='(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+) \\\\[ \\\\d+ \\\\] \\\\{'",
  `CREATE VIEW v_ext AS SELECT raw FROM ext_log ${LIVE}`,
  "CREATE USER someone IDENTIFIED BY 'seed-secret-3'",
  "GRANT SELECT ON *.* TO someone",
  "CREATE EXTERNAL STREAM ext_far (device string) SETTINGS type='timeplus', hosts='127.0.0.1:8463', stream='devices', user='someone', password='seed-secret-3'",
  `CREATE VIEW v_far AS SELECT device FROM ext_far ${LIVE}`,
  "CREATE STREAM emp (id int64, name nullable(string), dept nullable(int64), pay nullable(float64), hired nullable(date))",
  "CREATE STREAM dept (did int64, dname string, country nullable(string))",
];

const ROWS = [
  "INSERT INTO devices (device, temperature, site) VALUES ('a', 21.5, 'x'), ('b', 35.25, 'y'), ('c', 40, NULL)",
  "INSERT INTO prices (sku, price, n) VALUES ('p1', 1.10, 9007199254740993), ('p2', 2.5, -1)",
  "INSERT INTO prices (sku, price, n) VALUES ('p1', 1.20, 9007199254740993)",
  "INSERT INTO changes (id, v, _tp_delta) VALUES (1,'one',1),(2,'two',1)",
  "INSERT INTO shop.orders (id, total, tags) VALUES (1, 123456789012345678901234567890.123456, ['a','b'])",
  "INSERT INTO emp (id,name,dept,pay,hired) VALUES (1,'Ann',10,5000.5,'2024-01-05'),(2,'Bob',20,4000,'2023-03-01'),(3,'Cem',10,NULL,NULL),(4,'Dee',NULL,7000.25,'2024-06-30'),(5,'eve',30,4000,'2022-12-31'),(6,NULL,20,3500,'2024-01-05'),(7,'Bob',40,-10,'2021-01-01'),(8,'',10,0,NULL)",
  "INSERT INTO dept (did,dname,country) VALUES (10,'Sales','TR'),(20,'Tech',NULL),(30,'Ops','DE'),(50,'Empty','US')",
];

/** Rows of a stream that is read whole, and of the one a slow read is made of. */
export const MANY_ROWS = 5_000_000;
const MANY = [
  "CREATE STREAM big (n int64, s string)",
  `INSERT INTO big (n, s) SELECT number, concat('row ', to_string(number)) FROM numbers(${MANY_ROWS})`,
];

async function waitForRows(server: Server, from: string, count: number): Promise<void> {
  for (const end = Date.now() + 60_000; Date.now() < end;) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after the rows were not there.
    const text = await must(server, `SELECT count() >= ${count} FROM ${from}`);
    if (/\[\s*\[\s*(?:true|1)\s*\]/.test(text)) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(200);
  }
  throw new Error(`the rows of ${from} never came`);
}

export async function seed(server: Server): Promise<void> {
  /* oxlint-disable no-await-in-loop -- each statement may need the one before it. */
  for (const statement of [...OBJECTS, ...ROWS, ...MANY]) await must(server, statement);
  /* oxlint-enable no-await-in-loop */
  await waitForRows(server, "table(emp)", 8);
  await waitForRows(server, "table(dept)", 4);
  await waitForRows(server, "table(shop.orders)", 1);
  await waitForRows(server, "table(devices)", 3);
  await waitForRows(server, "table(big)", MANY_ROWS);
  // The parts of a stream stand in the server's list only once its rows were moved out of the log they arrive in.
  await waitForRows(server, "system.parts WHERE database = 'shop'", 1);
}
