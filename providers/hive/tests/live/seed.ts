/** The database the live check reads: every type, a partitioned table, 10,000 rows, a view and a function. */
import { opened } from "../helpers/served";
import type { LiveServer, ProductName } from "./servers";

const JOIN =
  "SELECT count(*) FROM shop.nums a CROSS JOIN shop.nums b CROSS JOIN shop.nums c WHERE concat(a.label, b.label, c.label) = 'x'";

/**
 * A statement that runs for minutes. Spark marks a cancelled join as cancelled at once and goes on with its tasks, which
 * keeps every later statement of the check waiting, so there it is a count whose tasks look whether they were stopped.
 */
export const SLOW: Readonly<Record<ProductName, string>> = {
  hive: JOIN,
  impala: JOIN,
  kyuubi: "SELECT sum(id) FROM range(0, 1000000000000, 1, 8)",
};

const TYPED_ROW = `cast('12345678901234567890.123456789012345678' as decimal(38,18)), 'çöğ\\n"x"', cast('vc' as varchar(10)), cast('c' as char(5))`;
const SMALL_TYPES =
  "b BOOLEAN, ti TINYINT, si SMALLINT, i INT, bi BIGINT, f FLOAT, d DOUBLE, de DECIMAL(38,18), s STRING, vc VARCHAR(10), c CHAR(5), bin BINARY, dt DATE, ts TIMESTAMP";
const SMALL_VALUES = `true, cast(-128 as tinyint), cast(-32768 as smallint), cast(-2147483648 as int), 9223372036854775807, cast(1.1 as float), cast('NaN' as double), ${TYPED_ROW}`;
const ORDERS = "(1,'ann',10.50),(2,'bob',20.00)";

/** Two names of which one, read as a pattern, matches both. */
const NEIGHBOURS = ["CREATE TABLE shop.a_b (x1 INT)", "CREATE TABLE shop.axb (x2 INT)"];

const NULLS = "INSERT INTO shop.types (i) VALUES (2)";
/** Spark 3.5 cannot write the null it puts into a VARCHAR column by itself, so the nulls come from a query. */
const SPARK_NULLS = `INSERT INTO shop.types SELECT ${[
  ...["b", "ti", "si"].map((name) => `if(i < 0, null, ${name})`),
  "2",
  ...["bi", "f", "d", "de", "s", "vc", "c", "bin", "dt", "ts", "a", "m", "st"].map(
    (name) => `if(i < 0, null, ${name})`,
  ),
].join(", ")} FROM shop.types`;

const SEEDS: Readonly<Record<ProductName, readonly string[]>> = {
  hive: [
    `CREATE TABLE shop.types (${SMALL_TYPES}, arr ARRAY<INT>, mp MAP<STRING,BIGINT>, st STRUCT<a:INT,b:STRING>) STORED AS ORC TBLPROPERTIES ('transactional'='false')`,
    `INSERT INTO shop.types SELECT ${SMALL_VALUES}, unhex('00FF80C3A7'), date '0001-01-01', timestamp '2024-01-02 03:04:05.123456789', array(1,2,null), map('k',9007199254740993), named_struct('a',1,'b','x"y')`,
    "CREATE TABLE shop.orders (id BIGINT COMMENT 'the key', customer STRING, amount DECIMAL(10,2)) PARTITIONED BY (day DATE COMMENT 'order day', region STRING) STORED AS ORC TBLPROPERTIES ('transactional'='false')",
    `INSERT INTO shop.orders PARTITION (day='2024-01-01', region='eu') VALUES ${ORDERS}`,
    "CREATE TABLE shop.acid (id INT, name STRING) STORED AS ORC TBLPROPERTIES ('transactional'='true')",
    "INSERT INTO shop.acid VALUES (1,'one'),(2,'two')",
    "CREATE MATERIALIZED VIEW shop.mv_acid AS SELECT name, count(*) c FROM shop.acid GROUP BY name",
    "CREATE FUNCTION shop.my_upper AS 'org.apache.hadoop.hive.ql.udf.generic.GenericUDFUpper'",
    "CREATE TABLE shop.nums AS SELECT pos AS n, concat('row-', pos) AS label FROM (SELECT posexplode(split(space(9999),' ')) AS (pos,x)) t",
  ],
  impala: [
    `CREATE TABLE shop.types (${SMALL_TYPES}) STORED AS PARQUET`,
    `INSERT INTO shop.types SELECT ${SMALL_VALUES}, cast(unhex('00FF80C3A7') as binary), date '0001-01-01', cast('2024-01-02 03:04:05.123456789' as timestamp)`,
    "CREATE TABLE shop.orders (id BIGINT COMMENT 'the key', customer STRING, amount DECIMAL(10,2)) PARTITIONED BY (day DATE COMMENT 'order day', region STRING) STORED AS PARQUET",
    `INSERT INTO shop.orders PARTITION (day='2024-01-01', region='eu') VALUES ${ORDERS.replaceAll(/(\d+\.\d+)/g, "cast($1 as decimal(10,2))")}`,
    "CREATE TABLE shop.nest (id INT, a ARRAY<INT>, m MAP<STRING,BIGINT>, st STRUCT<x:INT,y:STRING>) STORED AS PARQUET",
    "CREATE FUNCTION shop.my_md5(STRING) RETURNS STRING LOCATION '/user/hive/warehouse/hive-exec.jar' SYMBOL='org.apache.hadoop.hive.ql.udf.UDFMd5'",
    "CREATE TABLE shop.nums AS WITH d AS (SELECT 0 x UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9) SELECT cast(a.x*1000+b.x*100+c.x*10+e.x as int) AS n, concat('row-', cast(a.x*1000+b.x*100+c.x*10+e.x as string)) AS label FROM d a CROSS JOIN d b CROSS JOIN d c CROSS JOIN d e",
  ],
  kyuubi: [
    `CREATE TABLE shop.types (${SMALL_TYPES}, a ARRAY<INT>, m MAP<STRING,BIGINT>, st STRUCT<x:INT,y:STRING>) USING parquet`,
    `INSERT INTO shop.types SELECT ${SMALL_VALUES}, unhex('00FF80C3A7'), date '0001-01-01', timestamp '2024-01-02 03:04:05.123456', array(1,null), map('k',9223372036854775807), named_struct('x',1,'y','a"b')`,
    "CREATE TABLE shop.orders (id BIGINT COMMENT 'the key', customer STRING, amount DECIMAL(10,2), day DATE COMMENT 'order day', region STRING) USING parquet PARTITIONED BY (day, region)",
    "INSERT INTO shop.orders VALUES (1,'ann',10.50,date '2024-01-01','eu'),(2,'bob',20.00,date '2024-01-01','eu')",
    "CREATE FUNCTION shop.my_md5 AS 'org.apache.hadoop.hive.ql.udf.UDFMd5'",
    "CREATE TABLE shop.nums USING parquet AS SELECT cast(id as int) n, concat('row-', id) label FROM range(10000)",
  ],
};

export const engineOf = (product: ProductName): "hive" | "impala" => (product === "impala" ? "impala" : "hive");

async function run({ product, binaryPort }: LiveServer, statements: readonly string[]): Promise<void> {
  const connection = { user: "alice", password: "", ...(product === "impala" ? { thriftAuth: "none" } : {}) };
  const hive = await opened(binaryPort, { engine: engineOf(product), connection, deadlineMs: 180_000 });
  try {
    for (const statement of statements) {
      // oxlint-disable-next-line no-await-in-loop -- one statement reads what the last one made.
      await hive.execute(statement, { scope: "seed" }, { deadlineMs: 180_000 }).catch((error: unknown) => {
        throw new Error(`the seed ended at ${statement.slice(0, 80)}`, { cause: error });
      });
    }
  } finally {
    await hive.close();
  }
}

/** Fills a server that checks no password. */
export function seed(server: LiveServer): Promise<void> {
  return run(server, [
    "CREATE DATABASE shop COMMENT 'Probe data'",
    ...SEEDS[server.product],
    server.product === "kyuubi" ? SPARK_NULLS : NULLS,
    "CREATE VIEW shop.v_orders AS SELECT id, amount FROM shop.orders",
    ...NEIGHBOURS,
  ]);
}

/** Two tables of alice, of which bob may read one. */
export function seedGuarded(server: LiveServer): Promise<void> {
  return run(server, [
    "CREATE DATABASE shop",
    "CREATE TABLE shop.mine (a INT)",
    "CREATE TABLE shop.shared (a INT)",
    "INSERT INTO shop.shared VALUES (1)",
    "GRANT SELECT ON TABLE shop.shared TO USER bob",
  ]);
}
