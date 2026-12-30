/**
 * The gate: that a read-only connection runs what begins as a read and nothing else, and no table function that reaches
 * outside of the server, however its name is written.
 */
import { describe, expect, test } from "bun:test";
import { TimeplusError } from "../../src/errors";
import { REACHES_OUTSIDE, READS_HERE, readsStreamFunctions, refuseWrite } from "../../src/read-only";
import { readStatement, settingsOf } from "../../src/statement";
import { TABLE_FUNCTIONS } from "../live/captures";
import { captured, VERSIONS } from "../helpers/captures";

function gate(text: string, readOnly = true): string | undefined {
  try {
    refuseWrite(readOnly, readStatement(text));
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(TimeplusError);
    expect((error as TimeplusError).kind).toBe("refused-before-send");
    return (error as TimeplusError).message;
  }
}

const RUNS = [
  "SELECT 1",
  "WITH a AS (SELECT 1) SELECT * FROM a",
  "(SELECT 1)",
  "/* INSERT */ select count() from devices",
  "SHOW STREAMS",
  "SHOW CREATE STREAM devices",
  "DESCRIBE devices",
  "DESC devices",
  "EXISTS STREAM devices",
  "EXPLAIN SELECT 1",
  "SELECT * FROM table(devices), numbers(3), tumble(devices, 1s)",
  "SELECT file, url FROM devices",
  "SELECT 'file(1)' -- url(1)",
];

const REFUSED = [
  ..."INSERT CREATE ALTER DROP DELETE UPDATE TRUNCATE RENAME ATTACH DETACH OPTIMIZE GRANT REVOKE SYSTEM KILL SET USE".split(
    " ",
  ),
  ..."BACKUP RESTORE MOVE EXCHANGE UNDROP SUBSCRIBE UNSUBSCRIBE RECOVER CHECK WATCH BEGIN CALL PAUSE".split(" "),
].flatMap((word) => [`${word} devices`, `-- SELECT\n${word.toLowerCase()} devices`, `(${word} devices)`]);

describe("the first word", () => {
  test.each(RUNS)("runs %j", (text) => {
    expect(gate(text)).toBeUndefined();
  });

  test.each([...REFUSED, "", "'SELECT'", "`SELECT` 1", "SELECTED 1", "EXPLAINS SELECT 1"])("refuses %j", (text) => {
    expect(gate(text)).toBe(
      "This connection is read-only and runs SELECT, WITH, SHOW, DESCRIBE, EXISTS and EXPLAIN. Nothing was sent.",
    );
    expect(gate(text, false)).toBeUndefined();
  });
});

describe("the table functions", () => {
  const names = (version: string): string[] =>
    (JSON.parse(captured(version, TABLE_FUNCTIONS).text) as { data: string[][] }).data.map(([name = ""]) =>
      name.toLowerCase(),
    );

  test.each(VERSIONS)("of Proton %s stand each on one side, and none on both", (version) => {
    const listed = names(version);
    expect(listed.length).toBeGreaterThan(25);
    expect(listed.filter((name) => READS_HERE.has(name) === REACHES_OUTSIDE.has(name))).toEqual([]);
  });

  test("the ones only some builds of the server have are refused as well", () => {
    const listed = new Set(VERSIONS.flatMap((version) => names(version)));
    expect([...REACHES_OUTSIDE].filter((name) => !listed.has(name))).toEqual(["cosn", "iceberg", "s3", "s3cluster"]);
  });

  test.each([...REACHES_OUTSIDE])("%s() is refused in every form of its name", (name) => {
    const forms = [
      name,
      name.toUpperCase(),
      `\`${name}\``,
      `"${name}"`,
      `${name} `,
      `${name}\n`,
      `${name}/* a */`,
      `${name} -- a\n`,
    ];
    for (const form of forms) {
      for (const text of [
        `SELECT * FROM ${form}('x')`,
        `EXPLAIN SELECT * FROM ${form}('x')`,
        `WITH a AS (SELECT * FROM ${form}(1)) SELECT * FROM a`,
      ]) {
        expect(gate(text)).toBe(
          `This connection is read-only, and ${name}() reaches a file, another server or a program. Nothing was sent.`,
        );
        expect(gate(text, false)).toBeUndefined();
      }
    }
  });

  test.each([...READS_HERE])("%s() runs", (name) => {
    expect(gate(`SELECT * FROM ${name}(devices)`)).toBeUndefined();
  });
});

describe("a read that a user who may write is let run as one who may not", () => {
  const reads = (text: string) => readsStreamFunctions(readStatement(text));

  test.each([
    "SELECT * FROM table(devices)",
    "SELECT * FROM a JOIN tumble(devices, 1s) AS b USING (x)",
    "WITH c AS (SELECT * FROM table(devices)) SELECT f(1), g(2) FROM c",
    "DESCRIBE table(devices)",
  ])("calls only known names in the place of a table, in %j", (text) => {
    expect(reads(text)).toBe(true);
  });

  test.each([
    "SELECT * FROM devices",
    "SELECT f(1), table(2) FROM devices",
    "SELECT * FROM a_view(low = 1)",
    "SELECT * FROM table(devices), a_view(low = 1)",
    "SELECT * FROM a_view(low = 1) JOIN table(devices) AS b USING (x)",
    "SELECT * FROM table(devices) WHERE x IN (SELECT y FROM a_view(low = 1))",
    "SELECT * FROM shop.table(devices)",
  ])("and nothing else is, in %j", (text) => {
    expect(reads(text)).toBe(false);
  });
});

describe("what cannot be told is refused", () => {
  test.each([
    String.raw`SELECT * FROM "ur\x6c"('x')`,
    String.raw`DESCRIBE "ur\Nl"('x')`,
    "SELECT * FROM `\\x75rl`('x')",
    String.raw`SELECT "\x66ile"('x')`,
  ])("a called name with a backslash, in %j", (text) => {
    expect(gate(text)).toContain("written with a backslash");
    expect(gate(text, false)).toBeUndefined();
  });

  test("a long text of calls in calls is read in one go", () => {
    const began = performance.now();
    expect(gate(`SELECT ${"v(a = (SELECT 1 FROM ".repeat(40_000)}`)).toBeUndefined();
    expect(performance.now() - began).toBeLessThan(3_000);
  });

  test("a text whose quotes and comments are not read to its end", () => {
    const names = Array.from({ length: 1_002 }, (_, at) => `1 AS $a${at}`).join(", ");
    expect(gate(`SELECT ${names} FROM "url"('x')`)).toContain("too many quotes");
    expect(gate(`SELECT ${names} FROM "url"('x')`, false)).toBeUndefined();
  });

  test.each([
    "SELECT * FROM mysql('a', 'b')",
    "SELECT * FROM a, kafka('x')",
    "SELECT * FROM a JOIN b ON f(a.x) = g(b.x), kafka('x')",
    "SELECT * FROM a LEFT JOIN kafka ('x') AS b USING (x)",
    "SELECT * FROM (a, kafka('x'))",
    "SELECT 1 WHERE 1 IN (SELECT 1 FROM kafka('x'))",
    "SELECT * FROM view(SELECT * FROM kafka('x'))",
    "SELECT * FROM kafka(a, b = 1)",
    "SELECT * FROM kafka(a = 1, 'x')",
    "SELECT * FROM kafka()",
    "DESCRIBE kafka('x')",
    "DESC TABLE kafka('x')",
    "EXPLAIN SELECT * FROM kafka('x')",
    "EXPLAIN TABLE OVERRIDE kafka('x')",
    // A word of the language may be a table's name or alias.
    "SELECT * FROM a AS limit, kafka('x')",
    "SELECT * FROM a AS where, kafka('x')",
    "SELECT * FROM a select, kafka('x')",
    "SELECT * FROM all select, kafka('x')",
    "SELECT * FROM having, kafka('x')",
    "SELECT * FROM a.order, kafka('x')",
    "SELECT * FROM a AS array JOIN kafka('x') AS b USING (x)",
    "SELECT 1 AS as FROM kafka('x')",
    "SELECT * FROM a SAMPLE 1/2 OFFSET 1/2, kafka('x')",
    "SELECT * FROM a FINAL, kafka('x')",
    "SELECT * FROM (SELECT 1 AS a) AS s, kafka('x')",
    "SELECT * FROM a GLOBAL ANY LEFT JOIN kafka('x') AS b USING (x)",
    "SELECT * FROM a ASOF JOIN kafka('x') AS b ON a.x = b.x",
    "SELECT * FROM a JOIN b ON (a.x = b.x), kafka('x')",
    "SELECT * FROM a JOIN b USING (x), kafka('x')",
    "SELECT * FROM a ARRAY JOIN f(b) AS c JOIN kafka('x') AS d ON c = d.x",
    "SELECT * FROM ((a, kafka('x')))",
    "SELECT f((SELECT max(x) FROM kafka('x')))",
    "WITH c AS (SELECT * FROM kafka('x')) SELECT * FROM c",
    "SELECT * FROM shop.kafka('x')",
  ])("a name of neither list in the place of a table, in %j", (text) => {
    expect(gate(text)).toMatch(/does not know what (?:kafka|mysql)\(\) reads/);
  });

  test.each([
    "SELECT * FROM a_view(low = 1, high = to_int(2, [3, 4]))",
    "SELECT extract(year FROM to_date('2024-01-01')), trim(BOTH ' ' FROM concat('a', lower('b'))) FROM devices",
    "SELECT f(1), g(2) FROM devices WHERE h(1) IN (i(1), j(2)) GROUP BY k(1), l(2) ORDER BY m(1), n(2)",
    "SELECT * FROM a JOIN b ON f(a.x) = g(b.x) WHERE h(1)",
    "SELECT * FROM (SELECT f(1), g(2)) AS a",
    "WITH f(1) AS x, g(2) AS y SELECT x, y",
    "SELECT * FROM devices, table(prices), numbers(3)",
    "SELECT n, m FROM a ARRAY JOIN range(3) AS n, array_map(x -> x, [f(1), g(2)]) AS m WHERE n > 1",
    "SELECT * FROM a LEFT ARRAY JOIN f(b) AS c",
    "SELECT * FROM a JOIN b ON a.x = (to_uint64(b.x) + 0) AND a.y IN (1, f(2)) AND a.z = [1, g(3)]",
    "SELECT * FROM a UNION ALL SELECT f(1), g(2)",
    "SELECT * FROM a EXCEPT SELECT 1, g(2) INTERSECT (SELECT f(1), g(2))",
    "SELECT count() FROM a PARTITION BY f(b), g(c)",
    "SELECT 1 FROM a LIMIT 1 BY f(b), g(c)",
    "SELECT 1 FROM a GROUP BY f(b), (g(c), h(d)) HAVING (f(b), g(c)) = (1, 2) ORDER BY f(b), (g(c)) SETTINGS max_threads = 1",
    "SELECT 1 FROM a WHERE x IN tuple(1, 2) AND EXISTS(SELECT f(1), g(2))",
  ])("and nothing else is, in %j", (text) => {
    expect(gate(text)).toBeUndefined();
  });
});

test("a FROM or a JOIN that no table follows is a name, and hides none", () => {
  for (const text of [
    "SELECT min(a) AS from, max(a) AS to FROM t",
    "SELECT (SELECT f(1) AS from), g(a) AS join, h(1) FROM t",
  ]) {
    expect(gate(text)).toBeUndefined();
  }
  for (const text of [
    "SELECT 1 FROM from, kafka('x')",
    "SELECT 1 AS from, 2 FROM kafka('x')",
    "SELECT 1 FROM a JOIN join, kafka('x')",
    "SELECT 1 FROM (SELECT 1 FROM from), kafka('x')",
  ]) {
    expect(gate(text)).toContain("does not know what kafka() reads");
  }
});

describe("the settings of a text", () => {
  test.each([
    "SELECT a FROM table(t) SETTINGS additional_result_filter = 'a > 1'",
    "SELECT a FROM t SETTINGS max_threads = 1, additional_result_filter='a > 1'",
    "SELECT a FROM t SETTINGS max_threads = -1.5e-3, additional_result_filter='a > 1'",
    "SELECT a FROM t SETTINGS join_use_nulls, additional_result_filter='a > 1'",
    'SELECT a FROM t settings /* a */ "additional_result_filter" = $a$a > 1$a$',
    "EXPLAIN SELECT a FROM table(t) SETTINGS additional_table_filters = {'t': 'a > 1'}",
    "SELECT * FROM (SELECT a FROM t SETTINGS exec_mode='subscribe')",
    "SELECT a FROM t SETTINGS query_mode='streaming', exec_mode='subscribe', checkpoint_interval=1",
    "SELECT a FROM t FORMAT Protobuf SETTINGS output_format_schema='a'",
    "SELECT a FROM t SETTINGS kafka_schema_registry_url='http://127.0.0.1:1'",
    "SELECT 1 AS settings, a FROM t SETTINGS profile = 'default'",
    "SELECT a FROM t SETTINGS exec_mode = {m:string}",
    "SELECT a FROM t SETTINGS seek_to = ['a'], exec_mode = 'subscribe'",
    "SELECT a FROM t SETTINGS param_x = a.b, exec_mode = 'subscribe'",
    "SELECT a FROM t SETTINGS seek_to = 'a' . b, exec_mode = 'subscribe'",
    "SELECT a FROM t SETTINGS disk = disk(type = local), exec_mode = 'subscribe'",
    // A word is a text too, but for those that stand for a number.
    "SELECT a FROM t SETTINGS param_x = kafka",
    "SELECT a FROM t SETTINGS exec_mode = subscribe",
    "SELECT a FROM t SETTINGS exec_mode = default",
    "SELECT a FROM t SETTINGS max_threads = 1, log_comment = DEFAULT",
    "SELECT a FROM t SETTINGS join_use_nulls = truely",
    "SELECT a FROM t SETTINGS join_use_nulls = 1a",
    'SELECT a FROM t SETTINGS join_use_nulls = "true"',
    "SELECT count(DISTINCT a) FROM t SETTINGS count_distinct_implementation = 'f'",
    "SELECT a FROM t SETTINGS exec_mode == 'subscribe'",
    "SELECT a FROM t SETTINGS exec_mode =",
  ])("one that takes a text the package does not know is refused, in %j", (text) => {
    expect(gate(text)).toMatch(/does not know what the setting \w+ does with its value/);
    expect(gate(text, false)).toBeUndefined();
  });

  test("each is read once, also where the word stands in its own list", () => {
    expect(settingsOf(readStatement(`SELECT 1 SETTINGS ${"settings, ".repeat(2_000)}a = 1`))).toHaveLength(2_001);
    const last = settingsOf(readStatement("SELECT 1 AS settings a, b = 1, settings SETTINGS c = 'x'")).at(-1);
    expect(last).toEqual({ name: "c", escaped: false, value: "text" });
  });

  test("and so is one whose name has a backslash", () => {
    expect(gate(String.raw`SELECT a FROM t SETTINGS "exec_mod\x65"='subscribe'`)).toContain(
      "takes no setting whose name",
    );
  });

  test.each([
    "SELECT a FROM t SETTINGS max_threads=1, join_use_nulls = true, max_block_size=1e3, query_mode='streaming'",
    "SELECT a FROM t SETTINGS seek_to='earliest', default_hash_table = 'hybrid', join_algorithm='hash'",
    "SELECT a FROM t SETTINGS query_mode == 'streaming', max_threads == 1",
    "SELECT a FROM t SETTINGS \"query_mode\" = 'streaming', seek_to = '-1h', max_threads = 1 EMIT ON UPDATE",
    "SELECT a FROM t SETTINGS replay_speed=1.5, replay_time_column='at', replay_start_time='2024-01-01', replay_end_time='2024-01-02'",
    "SELECT a FROM t SETTINGS a=+1, b=.5, c=1., d=1.e3, e=1E-3, f=0x1F, g=1_000, h=-inf, i=NaN, j=FALSE, k=NULL, l",
    "SELECT * FROM (SELECT a FROM t SETTINGS max_threads=1), (SELECT 1) WHERE url = 'a'",
    "SELECT a FROM t SETTINGS max_threads=1 UNION ALL SELECT 1, kind = 'a'",
    "SELECT settings, kind = 'a' FROM t WHERE settings = 'a'",
    "SELECT settings AS s, kind = 'a' FROM t",
    "SELECT 'SETTINGS exec_mode = 1', a = 'b' -- SETTINGS a = 'b'",
  ])("nothing else is, in %j", (text) => {
    expect(gate(text)).toBeUndefined();
  });
});
