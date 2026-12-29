/** The check of a read-only connection: what passes, what is refused and in which words, and how long it may take. */
import { describe, expect, test } from "bun:test";
import { wordsReadByPlace } from "../../src/bracket-words";
import type { Dialect } from "../../src/connection-options";
import { OTHER_FUNCTIONS, READ_FUNCTIONS, READ_HINTS } from "../../src/read-functions";
import { refuseWrite, writeReason } from "../../src/read-only";
import { readStatement } from "../../src/statement-kind";
import documented from "../fixtures/documented-statements.json" with { type: "json" };
import { inChild } from "../helpers/child";

const reasonOf = (dialect: Dialect, text: string): string | undefined => {
  try {
    return writeReason(readStatement(text, dialect));
  } catch (error) {
    return (error as Error).message;
  }
};

describe("a read passes", () => {
  test.each<[Dialect, string]>([
    ["g", "SELECT 1"],
    ["g", "SELECT * FROM Singers@{FORCE_INDEX=x} WHERE Name = 'DELETE; DROP'"],
    ["g", "(SELECT 1) UNION ALL (SELECT 2);"],
    ["g", "WITH a AS (SELECT 1 x) SELECT UPPER (Name), SAFE.SUBSTR(Name,1,2) FROM a -- INSERT\r, b"],
    ["g", "GRAPH G MATCH (n:Singers)-[e]->(m) WHERE n.id IN (1,2) RETURN n.Name LIMIT 1"],
    ["g", "FROM Singers |> WHERE Name LIKE 'a%' |> SELECT Name"],
    ["g", "SELECT s.`update`, s.delete FROM t s"],
    ["g", 'SELECT r\'a\\\'b\', """x"y"""'],
    ["g", "SELECT SNIPPET(a, 'x', max_snippets => 2, content_type => 'text/html')"],
    ["g", "SELECT * FROM t TABLESAMPLE RESERVOIR (10 ROWS)"],
    ["p", "SELECT count(*) FROM t WHERE a = $$x;y$$"],
    ["p", "WITH a(x) AS (SELECT 1), b(y) AS (SELECT 2) SELECT * FROM a, b AS c(z)"],
    ["p", "TABLE singers;"],
    ["p", "/*@ FORCE_JOIN_ORDER=TRUE */ SELECT pg_catalog.upper(name) FROM singers"],
    ["p", "SELECT E'a\\'b', 'a\\' FROM t"],
    ["p", "SELECT 'a'\n'b'"],
    ["p", "SELECT * FROM t TABLESAMPLE spanner.reservoir (10)"],
  ])("in %s: %s", (dialect, text) => {
    expect(reasonOf(dialect, text)).toBeUndefined();
  });

  test.each(["spanner", "spannerpg"] as const)("each documented one of %s", (engine) => {
    const dialect = engine === "spanner" ? "g" : "p";
    const { read, refused } = documented[engine];
    expect(read.length).toBeGreaterThan(40);
    expect(read.map((text) => [text, reasonOf(dialect, text)]).filter(([, reason]) => reason !== undefined)).toEqual(
      [],
    );
    expect(refused.map(([text]) => [text, reasonOf(dialect, text as string)] as unknown)).toEqual(refused);
  });
});

describe("anything else is refused", () => {
  test.each<[Dialect, string, string]>([
    ["g", "INSERT INTO t (id) VALUES (1)", "does not begin as a read"],
    ["g", "CREATE TABLE t (id INT64) PRIMARY KEY (id)", "does not begin as a read"],
    ["g", "CALL cancel_query('1')", "does not begin as a read"],
    ["g", "EXPORT DATA OPTIONS (uri='x') AS SELECT 1", "does not begin as a read"],
    ["g", "SELECT * FROM ML.PREDICT(MODEL m, (SELECT 1 x))", "calls ML.PREDICT, which asks a model"],
    ["g", "SELECT * FROM `ML`.`PREDICT`(MODEL m, (SELECT 1 x))", "calls ML.PREDICT"],
    ["g", "SELECT * FROM `ml.predict` /* x */ (MODEL m, (SELECT 1 x))", "calls ML.PREDICT"],
    ["g", "SELECT SAFE.AI.IF('x')", "calls AI.IF"],
    ["g", "SELECT NET.SAFE.HOST('x')", "calls NET.SAFE.HOST"],
    ["g", "SELECT sales.Twice(1)", "calls SALES.TWICE, which is not one of the functions"],
    ["g", "SELECT sales . `Twice`\n--x\n(1)", "calls SALES.TWICE"],
    ["g", "SELECT (t).f(1)", "calls a function of a value"],
    ["g", "SELECT * FROM READ_AllChanges(NULL)", "calls READ_ALLCHANGES"],
    ["g", "SELECT * FROM RECEIVE_Q()", "calls RECEIVE_Q"],
    ["g", "GRAPH G CALL PageRank(x=>1) YIELD node RETURN node", "holds the word CALL"],
    ["g", "SELECT SEARCH(t, 'x', enhance_query=>TRUE)", "holds the word ENHANCE_QUERY"],
    ["g", "SELECT SEARCH(t, 'x', `enhance_query`=>TRUE)", "holds the word ENHANCE_QUERY"],
    ["g", "SELECT SEARCH(t, 'x', TRUE)", "gives a search function a third argument without its name"],
    ["g", "@{LOCK_SCANNED_RANGES=exclusive} SELECT 1", "holds the hint LOCK_SCANNED_RANGES"],
    ["g", "@{FORCE_INDEX='x'} SELECT 1", "holds a hint this check cannot read"],
    ["g", "@ {LOCK_SCANNED_RANGES=exclusive} SELECT 1", "does not begin as a read"],
    ["g", "SELECT * FROM t @ {LOCK_SCANNED_RANGES=exclusive}", "holds a hint this check cannot read"],
    ["g", "SELECT GET_NEXT_SEQUENCE_VALUE(SEQUENCE s)", "moves a sequence"],
    ["g", "SELECT * FROM t FOR UPDATE", "holds the word UPDATE"],
    ["g", "SELECT 1.INTO x", "holds the word INTO"],
    ["g", "SELECT /* /* */ sales.F(1) /* */ */", "calls SALES.F"],
    ["g", "SELECT `\\x55PPER`('a')", "holds a name in quotes with a backslash"],
    ["g", "SELECT 1\u00a0", "holds a character outside plain ASCII"],
    ["g", "SELECT '\\'", "holds a quote that is not closed"],
    ["g", "SELECT 1 /* x", "holds a comment that is not closed"],
    ["g", "FROM t |> INSERT INTO u", "holds the word INSERT"],
    ["g", "FROM t |> DROP a", "Write |> SELECT with the columns to keep"],
    ["g", "SELECT $a$ x $a$", "holds a character this check does not know"],
    ["p", "SELECT nextval('s')", "calls nextval, which moves a sequence"],
    ["p", "SELECT spanner.ml_predict_row('x','{}')", "asks a model"],
    ["p", "SELECT \"spanner\".\"ml_predict_row\"('x','{}')", "asks a model"],
    ["p", 'SELECT "spanner.ml_predict_row"(1)', "calls a name with a dot in its quotes"],
    ["p", 'SELECT "UPPER"(1)', "calls UPPER, which is not one"],
    ["p", "SELECT 'a\\', nextval('s')", "calls nextval"],
    ["p", "SELECT /* /* */ */ nextval('s')", "calls nextval"],
    ["p", "SELECT $a$ $b$ $a$, sales.f(1)", "calls sales.f"],
    ["p", "SELECT U&\"\\006eextval\"('s')", "holds a name written as U&"],
    ["p", "SELECT E'a'\n'b\\'', nextval('s') --'", "behind one that begins with E"],
    ["p", "/*@ LOCK_SCANNED_RANGES=exclusive */ SELECT 1", "holds the hint LOCK_SCANNED_RANGES"],
    ["p", "SELECT * INTO x FROM t", "holds the word INTO"],
    ["p", "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a", "holds the word DELETE"],
    ["p", "SELECT 1 FROM t, sales.f(1) AS g(x)", "calls sales.f"],
    ["p", "WITH a AS (SELECT 1), nextval('s') AS (SELECT 1) SELECT 1", "calls nextval"],
    ["p", "WITH a AS (SELECT 1) SELECT 1, nextval('s') AS x", "calls nextval"],
    ["p", "WITH a AS (SELECT 1) SELECT 1, nextval(x) AS y FROM a", "calls nextval"],
    ["p", "SELECT 1 AS a, sales.f(x) AS b FROM t", "calls sales.f"],
    ["p", "SELECT * FROM t, f(a) AS (x bigint)", "calls f"],
    ["p", "VALUES (1)", "does not begin as a read"],
    ["p", "SELECT * FROM t FOR UPDATE", "holds the word UPDATE"],
    ["p", "SELECT `x`(1)", "holds a character this check does not know"],
    ["p", "SELECT @{x=1}", "holds a hint this check cannot read"],
  ])("in %s: %s", (dialect, text, reason) => {
    expect(reasonOf(dialect, text)).toContain(reason);
    const statement = readStatement(text, dialect);
    expect(() => refuseWrite(statement)).toThrow(
      /^This connection is read-only, and the statement .*Nothing was sent\.$/,
    );
  });

  test("each word of a write, in any case, but not as a member of a table", () => {
    const words =
      "INSERT UPDATE DELETE MERGE INTO CREATE ALTER DROP TRUNCATE CALL EXPORT GRANT REVOKE EXECUTE ANALYZE BATCH";
    for (const word of words.split(" ")) {
      for (const dialect of ["g", "p"] as const) {
        for (const written of [word, word.toLowerCase(), `${word[0]}${word.slice(1).toLowerCase()}`]) {
          expect(reasonOf(dialect, `SELECT 1 ${written} x`)).toContain(`holds the word ${word}`);
          expect(reasonOf(dialect, `SELECT t.${written} FROM t`)).toBeUndefined();
        }
      }
    }
  });
});

test("each hint of the list passes, in any case, and one beside it does not", () => {
  for (const key of READ_HINTS) {
    expect(reasonOf("g", `SELECT 1 FROM t@{${key.toLowerCase()} = x}`)).toBeUndefined();
    expect(reasonOf("p", `/*@ ${key} = 1 */ SELECT 1`)).toBeUndefined();
    expect(reasonOf("g", `SELECT 1 FROM t@{${key}=x, REQUIRE_ENHANCE_QUERY=TRUE}`)).toContain("REQUIRE_ENHANCE_QUERY");
  }
});

test("each function of the lists passes, and none is on both", () => {
  for (const dialect of ["g", "p"] as const) {
    for (const name of READ_FUNCTIONS[dialect]) {
      expect([name, reasonOf(dialect, `SELECT ${name}(a)`)]).toEqual([name, undefined]);
      expect(OTHER_FUNCTIONS[dialect].has(name)).toBe(false);
    }
    for (const name of OTHER_FUNCTIONS[dialect].keys()) {
      expect(reasonOf(dialect, `SELECT ${name}(a)`)).toContain(`calls ${name}, which `);
    }
  }
  expect([...READ_FUNCTIONS.g].filter((name) => /^(?:ML|AI)\./.test(name))).toEqual([]);
});

test("a megabyte of each awkward piece is read in a moment", async () => {
  const pieces = [
    ["g", "F("],
    ["g", "/*"],
    ["g", "a.`b`."],
    ["g", "'"],
    ["g", "@{"],
    ["g", '"""'],
    ["g", "SEARCH(a,b,"],
    ["p", "/*"],
    ["p", "$a$ "],
    ["p", "WITH a(x),"],
    ["p", ",f(a"],
    ["p", '"'],
    ["p", "$$a"],
    ["p", "''"],
  ];
  const body = `
    let slowest = 0;
    for (const [dialect, piece] of ${JSON.stringify(pieces)}) {
      const text = "SELECT " + piece.repeat(Math.floor(999000 / piece.length));
      const from = performance.now();
      try { writeReason(readStatement(text, dialect)); } catch {}
      slowest = Math.max(slowest, performance.now() - from);
    }
    console.log(slowest < 2000 ? "in time" : slowest);`;
  const imports = 'import { writeReason } from "./read-only"; import { readStatement } from "./statement-kind";';
  expect(await inChild(imports, body)).toBe("in time");
}, 40_000);

describe("a word that no dialect reserves", () => {
  /** Every place an expression can begin in. */
  const CALLS: Readonly<Record<Dialect, readonly string[]>> = {
    g: [
      "SELECT W(1)",
      "SELECT ALL W(1)",
      "SELECT DISTINCT W(1)",
      "SELECT 1, W (1)",
      "SELECT @{BATCH_MODE=x} W(1)",
      "SELECT -W(1), 1 + /* MATCH */ W(1)",
      "SELECT [W(1)], STRUCT(W(1)), ARRAY<INT64>[W(1)]",
      "SELECT CASE W(1) WHEN W(1) THEN W(1) ELSE W(1) END",
      "SELECT 1 FROM t WHERE W(1) AND NOT W(1) OR a = W(1)",
      "SELECT 1 FROM t WHERE match = W(1)",
      "SELECT 1 FROM t WHERE a BETWEEN W(1) AND W(2)",
      "SELECT 1 FROM t WHERE a < W(1) OR a > W(1) OR a | W(1) > W(1)",
      "SELECT 1 FROM t GROUP BY W(1) HAVING W(1) ORDER BY W(1)",
      "SELECT 1 FROM t JOIN u ON W(1)",
      "SELECT 1 FROM t WHERE a NOT BETWEEN W(1) AND 2 OR a NOT LIKE W(1)",
      "SELECT ANY_VALUE(a HAVING MAX W(1)), SUM(a HAVING MIN W(1)) FROM t",
      "SELECT WITH(a AS W(1), b AS W(1) + 1, a)",
      "SELECT AS `a.B` W(1) AS c",
      "SELECT AS a.B W(1) AS c",
      "SELECT AS NEXT W(1) AS c",
      "SELECT * FROM W(1)",
      "GRAPH G MATCH (a) RETURN W(1)",
      "GRAPH G MATCH (a) RETURN ALL W(1)",
      "GRAPH G MATCH (a) RETURN a, b = W(1)",
      "GRAPH G MATCH (a) LET x = W(1) RETURN x",
      "GRAPH G MATCH (a WHERE W(1)) RETURN a",
      "FROM t |> WHERE W(1)",
      "FROM t |> EXTEND W(1) AS x",
      "FROM t |> AGGREGATE W(1)",
    ],
    p: [
      "SELECT W(1)",
      "SELECT ALL W(1)",
      "SELECT DISTINCT W(1)",
      "SELECT DISTINCT ON (a) W(1) FROM t",
      "SELECT DISTINCT ON (a, (b)) W(1) FROM t",
      "SELECT 1, W (1)",
      "SELECT NOT W(1)",
      "SELECT ARRAY[W(1)], a[1:W(1)]",
      "SELECT CASE W(1) WHEN W(1) THEN W(1) ELSE W(1) END",
      "SELECT 1 FROM t WHERE W(1) AND NOT W(1) OR a = W(1)",
      "SELECT 1 FROM t WHERE a BETWEEN W(1) AND W(2)",
      "SELECT 1 FROM t GROUP BY W(1) HAVING W(1) ORDER BY W(1)",
      "SELECT 1 FROM t JOIN u ON W(1)",
      "SELECT 1 FROM t WHERE a IS DISTINCT FROM W(1)",
      "SELECT 1 FROM t WHERE a SIMILAR TO W(1)",
      "SELECT 1 FROM t WHERE a NOT BETWEEN W(1) AND 2 OR a NOT LIKE W(1) OR a NOT ILIKE W(1)",
      "SELECT W(values) FROM (SELECT 1 AS values) t",
      "SELECT sum(a) OVER (ROWS W(1) PRECEDING) FROM t",
      "SELECT * FROM W(1)",
      "SELECT * FROM LATERAL W(1)",
    ],
  };

  test.each(["g", "p"] as const)("calls a function in %s wherever an expression can begin", (dialect) => {
    const names = [
      ...wordsReadByPlace(dialect),
      ...(dialect === "g" ? ["BYTES", "GROUPING", "LET", "NEXT", "NUMERIC", "OPTIONAL"] : ["IS"]),
    ].filter((word) => !READ_FUNCTIONS[dialect].has(dialect === "g" ? word : word.toLowerCase()));
    expect(names.length).toBeGreaterThan(8);
    const passed: string[] = [];
    for (const word of names) {
      for (const text of CALLS[dialect]) {
        // Each place by itself, the others filled with a number.
        const around = text.split(/\bW\b/);
        for (let at = 1; at < around.length; at += 1) {
          const written = around.reduce(
            (sum, part, index) => `${sum}${index === at ? word.toLowerCase() : "abs"}${part}`,
          );
          if (reasonOf(dialect, written) === undefined) passed.push(written);
        }
      }
      expect(reasonOf(dialect, `SELECT ${word}(1)`)).toContain("not one of the functions");
    }
    expect(passed).toEqual([]);
  });

  test.each<[Dialect, string]>([
    ["g", "GRAPH G MATCH (a) RETURN (a.x)"],
    ["g", "GRAPH s.G MATCH (a) RETURN a.x NEXT MATCH (b) RETURN b.x"],
    ["g", "GRAPH G MATCH (a) OPTIONAL MATCH (b) FILTER (a.x > 1) RETURN a.x"],
    ["g", "GRAPH G MATCH ANY SHORTEST (a)-[e]->{1,3}(b) RETURN a.x"],
    ["g", "GRAPH G MATCH p = TRAIL (a)-[e]->{1,3}(b) RETURN (a.x)"],
    ["g", "GRAPH G MATCH ALL ACYCLIC PATH (a)-[e]->(b), (c) RETURN a.x"],
    ["g", "GRAPH G MATCH WALK (a)-[e]->(b) WHERE EXISTS { MATCH (a) } RETURN a.x"],
    ["g", "SELECT * FROM GRAPH_TABLE(G MATCH (a) RETURN a.x)"],
    ["g", "SELECT a[OFFSET(0)], a[SAFE_ORDINAL(1)] FROM t LIMIT 1 OFFSET (0)"],
    ["g", "FROM t |> AGGREGATE (COUNT(*)) AS n |> EXTEND (n + 1) AS m"],
    ["p", "SELECT count(*) FILTER (WHERE a > 1), sum(a) OVER (PARTITION BY (b) ORDER BY (c)) FROM t"],
    ["p", "SELECT 1 FROM t WHERE name LIKE ('a%') OR t.name NOT ILIKE ('b%') OR upper(name) LIKE ('c')"],
    ["p", "WITH a AS MATERIALIZED (SELECT 1), b AS NOT MATERIALIZED (SELECT 2) SELECT * FROM a"],
    ["p", "SELECT a::timestamptz(3), CAST(a AS timestamptz(3)), a::character varying(10) FROM t"],
    ["p", "SELECT * FROM t LEFT JOIN (u JOIN v ON true) ON true JOIN (SELECT 1) x ON true GROUP BY (a)"],
  ])("is syntax where the words before it make it so, in %s: %s", (dialect, text) => {
    expect(reasonOf(dialect, text)).toBeUndefined();
  });
});
