/** What the live check's server is filled with: a table for each way of storing one, every type, and every view. */
import { ask, must, pause, type Server } from "./stack";

const LONG256 = "0x7ee65ec7b6e3bc3a422a8855e9d7bfd29199af5c2aa91ba39c022fa261bdede7";

const STATEMENTS: readonly string[] = [
  "CREATE TABLE trades (symbol SYMBOL CAPACITY 256 CACHE INDEX, side SYMBOL, price DOUBLE, amount DOUBLE, timestamp TIMESTAMP) TIMESTAMP(timestamp) PARTITION BY DAY WAL DEDUP UPSERT KEYS(timestamp, symbol)",
  "INSERT INTO trades SELECT rnd_symbol('BTC-USD','ETH-USD','SOL-USD'), rnd_symbol('buy','sell'), rnd_double()*100, rnd_double(), timestamp_sequence('2026-12-20', 60000000L) FROM long_sequence(10000)",
  "CREATE TABLE quotes (symbol SYMBOL, bid DOUBLE, ask DOUBLE, ts TIMESTAMP_NS) TIMESTAMP(ts) PARTITION BY HOUR TTL 12 WEEKS WAL",
  "INSERT INTO quotes VALUES ('BTC-USD', 1.5, 1.6, '2026-12-20T00:00:00.123456789Z')",
  "CREATE TABLE plain (id INT, name VARCHAR)",
  "INSERT INTO plain VALUES (1, 'one'), (2, ''), (3, null)",
  "CREATE TABLE nowal (id INT, ts TIMESTAMP) TIMESTAMP(ts) PARTITION BY MONTH BYPASS WAL",
  'CREATE TABLE "we ird.name" ("a b" INT, "select" INT, ts TIMESTAMP) TIMESTAMP(ts) PARTITION BY YEAR WAL',
  'CREATE TABLE "tüblo" (ş INT)',
  "CREATE TABLE types (b BOOLEAN, by BYTE, sh SHORT, ch CHAR, i INT, l LONG, l256 LONG256, f FLOAT, d DOUBLE, s STRING, v VARCHAR, sy SYMBOL, dt DATE, ts TIMESTAMP, tn TIMESTAMP_NS, u UUID, ip IPv4, bin BINARY, g5 GEOHASH(5c), g3 GEOHASH(7b), dec1 DECIMAL(38,10), dec2 DECIMAL(5,2), arr DOUBLE[], arr2 DOUBLE[][])",
  `INSERT INTO types VALUES (true, 127, 32767, 'x', 2147483647, 9007199254740993, ${LONG256}, 1.1, 0.1, 'text', 'vär "q" \\ ', 'sym', '2026-12-20T00:00:00.123Z', '2026-12-20T00:00:00.123456Z', '2026-12-20T00:00:00.123456789Z'::timestamp_ns, '11111111-2222-3333-4444-555555555555', '192.168.1.1', null, #u33dr, ##1010101, '1234567890123456789012345678.0123456789'::decimal(38,10), 1.10m, ARRAY[1.0, 2.5, null], ARRAY[[1.0,2.0],[3.0,4.0]])`,
  "INSERT INTO types (b) VALUES (null)",
  "INSERT INTO types (l, d, f, s, v, sy) VALUES (-9223372036854775807, 1.7976931348623157e308, 3.4e38, '', '', '')",
  "INSERT INTO types (l, d) VALUES (9007199254740991, 5e-324)",
  "CREATE VIEW btc AS (SELECT * FROM trades WHERE symbol = 'BTC-USD')",
  "CREATE MATERIALIZED VIEW trades_1h AS (SELECT timestamp, symbol, avg(price) avg_price FROM trades SAMPLE BY 1h) PARTITION BY WEEK",
  "CREATE TABLE gone (a INT)",
  "CREATE VIEW broken AS (SELECT a FROM gone)",
  "DROP TABLE gone",
];
const LIVE_VIEW =
  "CREATE LIVE VIEW lv FLUSH EVERY 1s START FROM BEGINNING AS (SELECT timestamp, symbol, price, row_number() OVER w rn FROM trades WINDOW w AS (PARTITION BY symbol ORDER BY timestamp ANCHOR EXPRESSION timestamp_floor('1d', timestamp)))";

/** The first cell of an answer, as a number. */
const figure = (text: string): number => Number((JSON.parse(text) as { dataset: unknown[][] }).dataset[0]?.[0]);

/** Runs one statement, again where the server still holds the table for the statement before. */
async function put(server: Server, statement: string, tries = 20): Promise<void> {
  const { status, text } = await ask(server, statement);
  if (status === 200) return;
  if (!text.includes("could not lock") || tries === 0) throw new Error(`${statement} answered ${status}: ${text}`);
  await pause(200);
  await put(server, statement, tries - 1);
}

/** Fills the server, and answers once every write of a WAL table shows. */
export async function seed(server: Server): Promise<{ readonly liveViews: boolean }> {
  for (const statement of STATEMENTS) {
    // oxlint-disable-next-line no-await-in-loop -- each builds on the one before.
    await put(server, statement);
  }
  const liveViews = Number(server.version.split(".")[0]) >= 10;
  if (liveViews) await must(server, LIVE_VIEW);
  const waiting = "SELECT count() FROM wal_tables() WHERE writerTxn != sequencerTxn";
  const hours = "SELECT count() FROM trades_1h";
  for (let look = 0; look < 100; look += 1) {
    // oxlint-disable no-await-in-loop -- looked at again only after a wait.
    const [behind, filled, live] = [
      figure(await must(server, waiting)),
      figure(await must(server, hours)),
      liveViews ? figure((await ask(server, "SELECT count() FROM lv")).text) : 1,
    ];
    if (behind === 0 && filled > 0 && live > 0) return { liveViews };
    await pause(200);
    // oxlint-enable no-await-in-loop
  }
  throw new Error("the seed did not settle in 20 seconds");
}
