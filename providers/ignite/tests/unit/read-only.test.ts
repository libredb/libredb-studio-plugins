/** The read-only gate: what it sends, and that everything else stays here. */
import { describe, expect, test } from "bun:test";
import { type Engine, engineOf, namesOf } from "../../src/functions";
import { refuseWrite } from "../../src/read-only";
/** The names each engine knows a function by. */
import functions from "../fixtures/functions.json" with { type: "json" };

const gate = (text: string, version = "2.18.0", engine?: Engine): string | undefined =>
  refuseWrite(true, text, { version, engine });
const words = (text: string): string[] => text.trim().split(/\s+/);
const refused = (texts: readonly string[]): string[] => texts.filter((text) => gate(text) === undefined);
const sent = (texts: readonly string[]): (readonly (string | undefined)[])[] =>
  texts.map((text) => [text, gate(text)]).filter(([, why]) => why !== undefined);

test("a connection that writes is not looked at", () => {
  expect(refuseWrite(false, "DROP TABLE T", { version: "2.18.0" })).toBeUndefined();
});

/** Types and columns in a call that takes a type, as both servers' H2 engines read them. */
const TYPED_READS = [
  "SELECT CAST(A AS TIMESTAMP(3) WITH TIME ZONE), CONVERT(A, TIMESTAMP(3) WITH TIME ZONE) FROM T",
  "SELECT CAST(A AS TIMESTAMP WITH LOCAL TIME ZONE), CAST(A AS TIMESTAMP(3) WITH LOCAL TIME ZONE) FROM T",
  'SELECT CAST(Q.VALUES AS INT), CONVERT(Q.TABLE, INT) FROM (SELECT A AS "VALUES", B AS "TABLE" FROM T) Q',
  "SELECT CAST(FIRST AS INT), CAST(NEXT AS VARCHAR(5)), CAST(T.TOP AS DECIMAL(5, 2)) FROM T",
  "SELECT CAST((SELECT A AS OTHER FROM T) AS INT), CONVERT((SELECT OTHER FROM T), INT)",
];

describe("a read", () => {
  test("is sent in its everyday forms", () => {
    expect(
      sent([
        "SELECT * FROM T WHERE V = 'DELETE FROM T' ORDER BY 1 LIMIT 5",
        "select count(*), max(a) from t group by b having count(*) > 1",
        "((SELECT 1)) UNION (SELECT 2)",
        "EXPLAIN SELECT 1",
        "EXPLAIN ANALYZE SELECT 1",
        "EXPLAIN PLAN FOR SELECT 1",
        "VALUES (1, 'a'), (2, 'b')",
        "WITH a AS (SELECT 1 AS x) SELECT * FROM a",
        "WITH a AS (SELECT COUNT(*) FROM T WHERE (A > 1) OR B IN (1)) SELECT * FROM a",
        "WITH RECURSIVE a(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM a WHERE x < 3) SELECT * FROM a",
        'WITH a(x) AS (SELECT 1), "b" (y, z) AS ((SELECT 2, 3)) SELECT x, y FROM a, b',
        "SELECT x FROM (VALUES (1), (2)) AS t(x)",
        // The server compares a word in capitals, and those of this letter are an S.
        "ſELECT 1",
        "SELECT * FROM (SELECT 1) x WHERE EXISTS (SELECT 1) AND 1 IN (1, 2) OR NOT (1 = 2)",
        "SELECT CASE WHEN (1 = 1) THEN (2) ELSE (3) END",
        "SELECT CAST(1 AS VARCHAR(5)), CAST(1 AS DECIMAL(5, 2)), CONVERT(1, VARCHAR), 1::VARCHAR",
        "SELECT ROW_NUMBER, COUNT(*) OVER (PARTITION BY A) FROM T",
        "SELECT EXTRACT(YEAR FROM D), {fn NOW()}, {ts '2026-01-01 00:00:00'} FROM T",
        "SELECT * FROM TABLE(SYSTEM_RANGE(1, 5))",
        "SELECT /*+ QUERY_ENGINE('calcite') */ 1",
        'SELECT "UPDATE", "a(b" FROM "odd.Na me"."T"',
        "SELECT OTHER, OBJECT FROM T",
        ...TYPED_READS,
        "SELECT TOP 5 A, B AS C FROM T WHERE A IN (1, 2) AND (B = 1) OR (B BETWEEN (1) AND (2))",
        "SELECT LIMIT 0 10 A FROM T WHERE A NOT IN (1) AND B NOT BETWEEN (1) AND 2 AND A = ANY (SELECT 1)",
        "SELECT * FROM T U JOIN (SELECT 1 AS A) V USING (A) LEFT JOIN W ON (1 = 1) LIMIT (5) OFFSET (1)",
        "SELECT CASE A WHEN (1) THEN 2 WHEN (3) THEN NULL ELSE (4) END FROM T GROUP BY (A) ORDER BY (A)",
        "SELECT * FROM T USE INDEX (A_IDX) WHERE A = 1",
        "SELECT A FROM (VALUES (1, 2)) T (A, B)",
        "SELECT CAST(A AS CHARACTER VARYING(5)), CAST(A AS FLOAT(3)), CAST((1) AS INT) FROM T",
        "SELECT * FROM SYSTEM_RANGE(1, 5) JOIN SYSTEM_RANGE(1, 2) ON 1 = 1",
        "SELECT * FROM SYSTEM_RANGE(1, 5) A, T, SYSTEM_RANGE(1, 2) B WHERE A.X IS DISTINCT FROM B.X",
        "SELECT {d '2026-01-01'}, {fn UCASE('a')} FROM T WHERE A LIKE 'b' OR A IS NULL AND (1 = 1)",
        "SELECT SUM(A) FILTER (WHERE A > 1) FROM T",
        "EXPLAIN SELECT 1",
        "EXPLAIN PLAN FOR SELECT 1",
        "EXPLAIN PLAN FOR WITH a AS (SELECT 1) SELECT * FROM a",
      ]),
    ).toEqual([]);
  });

  test("is one by every name of a function its version has", () => {
    for (const version of ["2.16.0", "2.18.0"]) {
      for (const [engine, least] of [
        ["h2", 140],
        ["calcite", 185],
      ] as const) {
        const names = [...namesOf(version, engine)].filter((name) => name !== "EXTRACT");
        expect(names.length).toBeGreaterThan(least);
        expect(names.filter((name) => gate(`SELECT ${name}(1)`, version, engine) !== undefined)).toEqual([]);
      }
    }
    expect(gate("SELECT COTH(1)", "2.18.0", "calcite")).toBeUndefined();
    expect(gate("SELECT COTH(1)", "2.16.0", "calcite")).toContain("calls COTH");
    expect(refuseWrite(true, "SELECT COTH(1)", { engine: "calcite" })).toContain("calls COTH");
    expect(gate("SELECT COTH(1)", "3.18.0", "calcite")).toContain("calls COTH");
    const names = [...namesOf("8.9.41", undefined)].filter((name) => name !== "EXTRACT");
    expect(names.length).toBeGreaterThan(140);
    expect(names.filter((name) => gate(`SELECT ${name}(1)`, "8.9.41") !== undefined)).toEqual([]);
  });

  test("a server that is not Apache Ignite 2 is asked for the names it has itself", () => {
    const own = ["SELECT GETDATE()", "SELECT CHARINDEX('a', 'b')"];
    const calcite = [
      "SELECT /*+ QUERY_ENGINE('calcite') */ TYPEOF(1)",
      "SELECT /*+ QUERY_ENGINE('calcite') */ COUNT(*) FROM T GROUP BY ROLLUP(A)",
    ];
    for (const version of ["8.9.41", "9.1.0", "24.1.0", undefined]) {
      for (const engine of [undefined, "h2", "calcite"] as const) {
        for (const text of [...own, ...calcite]) {
          expect([version, engine, text, refuseWrite(true, text, { version, engine })]).toEqual([
            version,
            engine,
            text,
            expect.stringContaining("calls "),
          ]);
        }
      }
    }
    for (const text of own) expect([text, gate(text, "2.18.0", "h2")]).toEqual([text, undefined]);
    for (const text of calcite) expect([text, gate(text, "2.18.0", "h2")]).toEqual([text, undefined]);
  });

  const NEWER = [
    "SELECT TOP 1 PERCENT OR('x')",
    "SELECT TOP 1 WITH TIES AND('x') FROM T ORDER BY A",
    "SELECT A FROM T QUALIFY AND('x') = '1'",
    "SELECT SUM(A) OVER (ORDER BY A ROWS OR('x') PRECEDING) FROM T",
    "SELECT SUM(A) OVER (ORDER BY A RANGE WHEN('x') PRECEDING) FROM T",
    "SELECT SUM(A) OVER (ORDER BY A GROUPS USING('x') PRECEDING) FROM T",
    "SELECT INTERVAL THEN('x') DAY",
  ];
  const DISTINCT_ON = ["SELECT DISTINCT ON (1) USING('x')", "SELECT DISTINCT ON (1) F(A) FROM T"];

  test("a word that begins an expression in the newer H2 engine is no operator behind it", () => {
    for (const version of ["8.9.41", "9.1.0", "24.1.0", undefined]) {
      for (const text of NEWER) {
        const why = refuseWrite(true, text, { version });
        expect([version, text, why]).toEqual([version, text, expect.stringContaining("calls ")]);
      }
      for (const text of DISTINCT_ON) {
        const why = refuseWrite(true, text, { version });
        expect([version, text, why]).toEqual([version, text, expect.stringContaining("This text holds DISTINCT ON,")]);
      }
    }
  });

  test("a type behind the number of TOP or LIMIT and a query without brackets in a call that takes a type are refused", () => {
    const forms = [
      ["SELECT TOP 1::INT A FROM T", "holds TOP with a type behind its number"],
      ["SELECT TOP 1::INT OR('x')", "holds TOP with a type behind its number"],
      ["SELECT DISTINCT TOP 1::DECIMAL(5) A FROM T", "holds TOP with a type behind its number"],
      ["SELECT LIMIT 1 2::VARCHAR(5) F(A) FROM T", "holds LIMIT with a type behind its number"],
      ["SELECT CAST(SELECT 1 AS X WHERE F('y') = '1' AS INT)", "holds a query without brackets of its own in CAST"],
      ["SELECT CAST(FROM T AS X SELECT F(A) AS INT)", "holds a query without brackets of its own in CAST"],
      ["SELECT CAST(WITH X AS (SELECT 1) SELECT F(1) AS INT)", "holds a query without brackets of its own in CAST"],
      ["SELECT CONVERT(VALUES (1), VARCHAR(5))", "holds a query without brackets of its own in CONVERT"],
      ["SELECT * FROM TABLE(X INT = SELECT 1)", "holds a query without brackets of its own in TABLE"],
    ] as const;
    for (const version of ["2.16.0", "2.18.0", "8.9.41", undefined]) {
      for (const engine of ["h2", "calcite", undefined] as const) {
        for (const [text, what] of forms) {
          const why = refuseWrite(true, text, { version, engine });
          expect([version, engine, text, why]).toEqual([
            version,
            engine,
            text,
            expect.stringContaining(`This text ${what}, which`),
          ]);
        }
      }
    }
  });

  test("what the newer H2 engine reads stays a read there", () => {
    for (const text of [
      "SELECT TOP 1 PERCENT A FROM T",
      "SELECT TOP 5 PERCENT WITH TIES A + 1 FROM T ORDER BY A",
      "SELECT A FROM T QUALIFY A = 1 AND (A > 1)",
      "SELECT SUM(A) OVER (ORDER BY A ROWS BETWEEN 1 PRECEDING AND (1) FOLLOWING) FROM T",
      "SELECT INTERVAL '1' DAY AS X FROM T WHERE A = 1 AND (B = 2)",
      'SELECT A FROM T WHERE "RANGE" IN (1, 2) OR T.PERCENT IN (3, 4)',
      "SELECT CAST((SELECT 1) AS VARCHAR(5)), CAST(A IS DISTINCT FROM 1 AS VARCHAR(5)), CAST(A AS VARCHAR(5)) FROM T",
      "SELECT CAST(TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' AS VARCHAR(30))",
      "SELECT * FROM TABLE(X INT = (1, 2), Y VARCHAR(5) = ('a', 'b'))",
      ...TYPED_READS,
    ]) {
      expect([text, gate(text, "8.9.41")]).toEqual([text, undefined]);
    }
  });

  test("Apache Ignite 2 is asked what its engines read", () => {
    for (const version of ["2.16.0", "2.18.0"]) {
      for (const engine of ["h2", "calcite"] as const) {
        for (const text of NEWER)
          expect([version, text, gate(text, version, engine)]).toEqual([version, text, undefined]);
        for (const text of [
          "SELECT A FROM T WHERE RANGE IN (1, 2) AND PERCENT IN (3, 4)",
          "SELECT TOP 1 A::INT FROM T",
          "SELECT LIMIT 0 1 A::VARCHAR(5) FROM T",
          "SELECT CAST((SELECT 1) AS INT), CONVERT((SELECT 1), INT), CAST(A IS DISTINCT FROM 1 AS VARCHAR(5)) FROM T",
          "SELECT CAST(TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' AS VARCHAR(30))",
          "SELECT CAST(EXTRACT(YEAR FROM D) AS VARCHAR(5)), CAST(TRIM(LEADING 'a' FROM B) AS VARCHAR(5)) FROM T",
          "SELECT * FROM TABLE(SYSTEM_RANGE(1, 3))",
          "SELECT * FROM TABLE(X INT = (1, 2), Y VARCHAR(5) = ('a', 'b'))",
        ]) {
          expect([version, engine, text, gate(text, version, engine)]).toEqual([version, engine, text, undefined]);
        }
      }
    }
  });

  test("is one by a name one engine alone has only where that engine reads it", () => {
    const hinted = (engine: string): string => `SELECT /*+ QUERY_ENGINE('${engine}') */ INITCAP(NAME) FROM T`;
    expect([gate("SELECT INITCAP(NAME) FROM T", "2.18.0", "calcite"), gate(hinted("calcite"))]).toEqual([
      undefined,
      undefined,
    ]);
    for (const why of [gate("SELECT INITCAP(NAME) FROM T", "2.18.0", "h2"), gate("SELECT INITCAP(NAME) FROM T")]) {
      expect(why).toContain("calls INITCAP");
    }
    expect(gate(hinted("h2"), "2.18.0", "calcite")).toContain("calls INITCAP");
  });

  test("groups by sets where the engine has words for them, and only in the list of what it groups by", () => {
    const calcite = (rest: string): string | undefined => gate(`SELECT COUNT(*) FROM T ${rest}`, "2.16.0", "calcite");
    const lists = [
      "ROLLUP(A, B)",
      "CUBE(A)",
      "GROUPING SETS((A), ())",
      "A, ROLLUP(B)",
      "(A), GROUPING SETS(A), CUBE(B)",
    ];
    for (const list of lists) {
      expect([list, calcite(`GROUP BY ${list} HAVING COUNT(*) > 1`)]).toEqual([list, undefined]);
      // The other engine has no such words, so a cache's function can have the name.
      expect(gate(`SELECT COUNT(*) FROM T GROUP BY ${list}`, "2.18.0", "h2")).toMatch(/calls (ROLLUP|CUBE|SETS)/);
      expect(gate(`SELECT COUNT(*) FROM T GROUP BY ${list}`)).toMatch(/calls (ROLLUP|CUBE|SETS)/);
    }
    const elsewhere = [
      ...["GROUP BY A + ROLLUP(B)", "GROUP BY (ROLLUP(B))", "GROUP BY A ORDER BY A, ROLLUP(B)", "ORDER BY ROLLUP(B)"],
      ...[
        "GROUP BY A HAVING ROLLUP(A)",
        "WHERE A IN (1, CUBE(1))",
        "GROUP BY A UNION SELECT 1, CUBE(1)",
        "GROUP BY SETS(A)",
      ],
      ...[
        "GROUP BY A, SETS(A)",
        "GROUP BY A SETS(A)",
        "GROUP BY GROUPING(A)",
        'GROUP BY "ROLLUP"(A)',
        "GROUP BY PUBLIC.ROLLUP(A)",
      ],
      ...["GROUP BY A, GROUPING SETS(A, ROLLUP(B))", "GROUP BY ROLLUP(CUBE(B))", "GROUP BY ROLLUP(NOFUNC(B))"],
      "WINDOW W AS (PARTITION BY ROLLUP(A))",
    ];
    for (const rest of elsewhere) expect([rest, calcite(rest)]).toEqual([rest, expect.stringContaining("calls ")]);
  });
});

test("the engine of a text is the one its hint names, the node's own without one, and unknown where it is not plain", () => {
  expect(engineOf("SELECT 1", "h2", "2.18.0")).toBe("h2");
  expect(engineOf("SELECT 1", undefined, "2.18.0")).toBeUndefined();
  expect(engineOf("(select/*+query_engine('CALCITE')*/ 1)", "h2", "2.18.0")).toBe("calcite");
  expect(engineOf("EXPLAIN PLAN FOR SELECT /*+ QUERY_ENGINE('h2') */ 1", "calcite", "2.18.0")).toBe("h2");
  // GridGain passes over the hint.
  expect(engineOf("SELECT /*+ QUERY_ENGINE('calcite') */ 1", undefined, "8.9.41")).toBeUndefined();
  for (const text of [
    "SELECT '/*+ QUERY_ENGINE(''calcite'') */'",
    "SELECT 1 AS A /*+ QUERY_ENGINE('calcite') */",
    "SELECT /*+ QUERY_ENGINE('calcite') */ 1 AS QUERY_ENGINE",
    "SELECT /*+ QUERY_ENGINE('other') */ 1",
  ]) {
    expect([text, engineOf(text, "h2", "2.18.0")]).toEqual([text, undefined]);
  }
});

/** Every statement that changes something or that nobody needs to look at data. */
const WRITES = [
  "INSERT INTO T VALUES (1)",
  "UPDATE T SET A = 1",
  "DELETE FROM T",
  "MERGE INTO T (A) VALUES (1)",
  "CREATE TABLE X (A INT PRIMARY KEY)",
  "DROP TABLE T",
  "ALTER TABLE T ADD COLUMN B INT",
  "TRUNCATE TABLE T",
  "KILL QUERY 'x'",
  "KILL CLIENT 1",
  "GRANT SELECT ON T TO U",
  "REVOKE SELECT ON T FROM U",
  "ANALYZE T",
  "REFRESH STATISTICS T",
  "SET X 1",
  "CALL F(1)",
  "CALL ABS(1)",
  "SHUTDOWN",
  "SCRIPT",
  "RUNSCRIPT FROM 'x'",
  "BACKUP TO 'x'",
  "HELP",
  "SHOW TABLES",
  "DESCRIBE T",
  "TABLE T",
  "FROM T",
  "EXECUTE X",
  "USE X",
  "?= CALL F(1)",
];

describe("everything else stays here", () => {
  test("bare, in brackets, behind each EXPLAIN and behind WITH", () => {
    const forms = (text: string): string[] => [
      text,
      text.toLowerCase(),
      `/* SELECT */ ${text}`,
      `(${text})`,
      `((${text}))`,
      `EXPLAIN ${text}`,
      `EXPLAIN ANALYZE ${text}`,
      `EXPLAIN PLAN FOR ${text}`,
      `EXPLAIN PLAN FOR (${text})`,
      `(EXPLAIN ${text})`,
      `EXPLAIN EXPLAIN ${text}`,
      `WITH a AS (SELECT 1) ${text}`,
      `WITH a AS (SELECT 1), b AS (SELECT 2) (${text})`,
      `EXPLAIN WITH a AS (SELECT 1) ${text}`,
    ];
    expect(refused(WRITES.flatMap(forms))).toEqual([]);
  });

  test("with a write inside of a read", () => {
    expect(
      refused([
        "SELECT * FROM (DELETE FROM T)",
        "SELECT * FROM (delete from t)",
        "SELECT * FROM (MERGE INTO T (A) VALUES (1))",
        "SELECT * FROM (MERGE T (A) VALUES (1))",
        "SELECT * FROM (/* c */ insert INTO T VALUES (1))",
        "WITH a AS (UPDATE T SET A = 1) SELECT * FROM a",
        "WITH a AS (SELECT (1) SELECT FROM T) DELETE FROM T",
      ]),
    ).toEqual([]);
  });

  test("with a lock, a new table or a sequence in what begins as a read", () => {
    expect(
      refused([
        "SELECT * FROM T FOR UPDATE",
        "SELECT * FROM T FOR /* c */ update",
        "EXPLAIN PLAN FOR SELECT * FROM T FOR UPDATE",
        "SELECT A INTO B FROM T",
        "SELECT NEXT VALUE FOR S",
      ]),
    ).toEqual([]);
    expect(gate("SELECT * FROM T FOR UPDATE")).toBe(
      "This text holds FOR UPDATE, which this package does not know as a read, and this connection is read-only. Nothing was sent.",
    );
  });

  test("with a function nobody knows, however it is called", () => {
    expect(
      refused([
        "SELECT NOFUNCTION(1)",
        "SELECT CSVREAD ('x')",
        "SELECT FILE_READ/* c */('x')",
        "SELECT LINK_SCHEMA -- c\n ('x')",
        'SELECT "ABS"(1)',
        'SELECT "cache".ABS(1)',
        "SELECT CACHE.ABS(1)",
        "SELECT CACHE . ABS (1)",
        "SELECT `ABS`(1)",
        "SELECT * FROM TABLE(NOFUNCTION(1))",
        "SELECT ÄBS(1)",
        "SELECT\u00a0CSVREAD('x')",
        "SELECT CSVREAD\u00a0('x')",
        "SELECT EXTRACT(A, B) FROM T",
        "SELECT NEXTVAL('a')",
        "SELECT CSVREAD(NAME) AS X FROM T",
        "SELECT 1, CSVREAD(NAME) AS (X) FROM T",
        "SELECT TOP (1) CSVREAD(NAME) FROM T",
        "SELECT 1 AS CSVREAD(LOWER(NAME)) FROM T",
        "WITH a(CSVREAD('x')) AS (SELECT 1) SELECT 1",
        "SELECT CSVREAD() AS (SELECT 1)",
      ]),
    ).toEqual([]);
  });

  test("with a function that looks like a query of WITH where none is listed", () => {
    for (const version of ["2.16.0", "2.18.0", "8.9.41", undefined]) {
      for (const text of [
        "SELECT * FROM F(NULL) AS (SELECT 1)",
        "SELECT * FROM F(A, B) AS (VALUES (1, 2))",
        'SELECT * FROM "F"(NULL) AS ((SELECT 1))',
        "SELECT * FROM T, F(NULL) AS (SELECT 1)",
        "SELECT * FROM T JOIN F(NULL) AS (SELECT 1) ON 1 = 1",
        "SELECT * FROM (F(NULL) AS (SELECT 1))",
        "SELECT F(NULL) AS (SELECT 1)",
        "VALUES (1), F(NULL) AS (SELECT 1)",
        "WITH a (x) AS (SELECT 1) SELECT * FROM F(NULL) AS (SELECT 1)",
        "WITH a (x) AS (SELECT * FROM F(NULL) AS (SELECT 1)) SELECT * FROM a",
        "WITH a (x) AS (SELECT 1) (SELECT * FROM F(NULL) AS (SELECT 1))",
        "SELECT TOP 1 WITH TIES A FROM F(NULL) AS (SELECT 1)",
        "SELECT * FROM T JOIN U ON A = TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' JOIN F(NULL) AS (SELECT 1)",
        "WITH ANALYZE AS (SELECT 1) SELECT * FROM ANALYZE WITH, F(NULL) AS (SELECT 1)",
        "WITH START AS (SELECT 1) SELECT * FROM START WITH JOIN F(NULL) AS (SELECT 1)",
      ]) {
        const why = refuseWrite(true, text, { version });
        expect([version, text, why]).toEqual([version, text, expect.stringContaining("This text calls F,")]);
      }
    }
    expect(
      sent([
        "WITH a (x) AS (SELECT 1), b (y, z) AS ((VALUES (2, 3))) SELECT * FROM a, b",
        "SELECT * FROM (WITH RECURSIVE a (x) AS (SELECT 1) SELECT * FROM a)",
        "SELECT 1 UNION WITH a (x) AS (SELECT 2) SELECT * FROM a",
        "EXPLAIN ANALYZE WITH a (x) AS (SELECT 2) SELECT * FROM a",
        "EXPLAIN PLAN FOR WITH a (x) AS (SELECT 2) SELECT * FROM a",
      ]),
    ).toEqual([]);
  });

  test("with a word of the grammar that stands where a function would", () => {
    const WORDS = words(`
      IN AND OR BY USING WHEN THEN ELSE BETWEEN AS ANY OVER FILTER INDEX SYSTEM_RANGE UNNEST ARRAY LATERAL VARCHAR
      DECIMAL NUMERIC BINARY VARBINARY TIMESTAMP`);
    const places = [
      ...["SELECT @(1)", "SELECT DISTINCT @(1)", "SELECT ALL @(1)", "SELECT 1, @(1)", "SELECT (@(1))", "SELECT -@(1)"],
      ...[
        "SELECT TOP 1 @(1)",
        "SELECT TOP 1.5 @(1)",
        "SELECT TOP 1E1 @(1)",
        "SELECT LIMIT 0 1 @(1)",
        "SELECT NOT @(1)",
      ],
      ...["SELECT 1 FROM T WHERE @(1)", "SELECT 1 FROM T WHERE A = 1 AND @(1)", "SELECT 1 FROM T ORDER BY @(1)"],
      ...["SELECT 1 FROM T WHERE A LIKE @(1)", "SELECT 1 FROM T WHERE A ILIKE @(1)", "SELECT 1 FROM T WHERE A IS @(1)"],
      ...["SELECT 1 FROM T WHERE A LIKE B ESCAPE @(1)", "SELECT 1 FROM T WHERE A REGEXP @(1)", "SELECT ABS(@(1))"],
      ...["SELECT CASE @(1) END", "SELECT CASE WHEN @(1) THEN 1 END", "SELECT CASE WHEN A THEN @(1) END"],
      ...["SELECT SUBSTRING(A FROM @(1))", "SELECT SUBSTRING(A FROM 1 FOR @(1))", "SELECT TRIM(BOTH @(1) FROM A)"],
      ...["SELECT EXTRACT(YEAR FROM @(1))", "SELECT GROUP_CONCAT(A SEPARATOR @(1)) FROM T", "SELECT {fn @(1)}"],
      ...["SELECT 1 FROM T LIMIT 1 SAMPLE_SIZE @(1)", "SELECT S.NEXTVAL @(1)", "SELECT CAST(A * AS - @(1))"],
      ...["SELECT * FROM TABLE(A INT = @(1))", "VALUES (@(1))", "SELECT 1 UNION SELECT @(1)"],
      ...["SELECT 1 IS DISTINCT FROM @(1)", "SELECT 1 IS NOT DISTINCT FROM @(1)"],
      ...["SELECT 1 IS DISTINCT FROM 2, @(1)", "SELECT 1 FROM T WHERE A IS DISTINCT FROM @(1)"],
      ...["SELECT 1 FROM T GROUP BY A, @(1)", "SELECT 1 FROM T ORDER BY 1, @(1)", "SELECT 1 FROM T LIMIT 1, @(1)"],
      ...[
        "SELECT 1 FROM T UNION SELECT 1, @(1)",
        "SELECT 1 FROM (SELECT 1, @(1))",
        "SELECT 1 FROM VALUES 1, @(1)",
        "SELECT @(A) AS VALUES FROM T",
        "SELECT * FROM TABLE(A INT = NOT @(1))",
        "SELECT * FROM TABLE(A INT = CASE WHEN @(1) THEN 1 END)",
        "SELECT EXTRACT(YEAR FROM A, @(1))",
      ],
    ];
    const passed = WORDS.flatMap((word) => places.map((place) => place.replace("@", word))).filter(
      // Behind the TABLE of a function the word is a type, and a CASE has its WHEN.
      (text) => gate(text, "2.18.0", "h2") === undefined && text !== "SELECT CASE WHEN(1) END",
    );
    expect(passed).toEqual([]);
    expect(refused(["SELECT TOP (1) A FROM T", "SELECT TOP A AND (1)", "SELECT LIMIT 0 (1) CSVREAD(A)"])).toEqual([]);
    expect(refused(["SELECT ROW(1, 2)", "SELECT INTERVAL(1)"])).toEqual([]);
    expect(gate("SELECT ROW(1, 2)", "2.18.0", "calcite")).toBeUndefined();
  });

  test("with a call that an escape stands in", () => {
    expect(
      refused([
        "SELECT {fn CSVREAD} ('x')",
        "SELECT {FN CSVREAD } ('x')",
        "SELECT CSVREAD {fn ('x')}",
        "SELECT CSVREAD {d ('x')}",
        "SELECT {CSVREAD} ('x')",
        "SELECT {fnCSVREAD('x')}",
        "SELECT {TAN(1)}",
        "SELECT {call CSVREAD('x')}",
        "SELECT * FROM T FOR {d UPDATE}",
        "SELECT CAST(X'00' AS {d OTHER})",
        "SELECT * FROM ({fn DELETE FROM T})",
      ]),
    ).toEqual([]);
  });

  test("with a number that one engine reads into the word behind it", () => {
    expect(
      refused([
        "SELECT * FROM T WHERE A = 1LFOR UPDATE",
        "SELECT A, 0xINTO B FROM T",
        "SELECT TOP 1LEAST(1)",
        "SELECT * FROM T WHERE A=1.5e+3FOR UPDATE",
        "SELECT 1e+5INTO B FROM T",
        "SELECT 1.INTO B FROM T",
      ]),
    ).toEqual([]);
    expect(sent(["SELECT 1.5AS A,.5e1AS B FROM T WHERE A=1AND(B=2)OR A IN(1)"])).toEqual([]);
  });

  test("with a function of either engine that does more than to compute from its arguments", () => {
    const unread = (engine: keyof typeof functions, version: string): string[] =>
      functions[engine].filter(
        (name) =>
          name !== "EXTRACT" && gate(`SELECT ${name}(1)`, version, engine === "h2" ? "h2" : "calcite") !== undefined,
      );
    const H2 = `
      AUTOCOMMIT CANCEL_SESSION COMPRESS CURRENT_USER CURRVAL DATABASE DATABASE_PATH DECRYPT DISK_SPACE_USED ENCRYPT
      EXPAND H2VERSION HASH IDENTITY IDENTITY_VAL_LOCAL INSERT LASTVAL LAST_INSERT_ID LINK_SCHEMA LOCK_MODE LOCK_TIMEOUT
      MEMORY_FREE MEMORY_USED NEXTVAL READONLY ROUNDMAGIC ROW_NUMBER SCHEMA SCOPE_IDENTITY SECURE_RAND SESSION_ID SIGNAL
      SYSTIME SYS_GUID TABLE_DISTINCT TO_TIMESTAMP_TZ TRANSACTION_ID TRUNCATE_VALUE USER XMLATTR XMLCDATA XMLCOMMENT
      XMLNODE XMLSTARTDOC XMLTEXT ZERO`;
    const CALCITE = `
      AND BETWEEN COMPRESS DEFAULT ELEMENT EXISTSNODE EXTRACTVALUE FILTER ITEM OR QUERY_ENGINE
      REINTERPRET SINGLE_VALUE SLICE SUM0 XMLTRANSFORM`;
    expect(functions.h2.length).toBe(181);
    for (const version of ["2.16.0", "2.18.0"]) expect(unread("h2", version)).toEqual(words(H2));
    expect(unread("calcite 2.16.0", "2.16.0")).toEqual(words(CALCITE));
    expect(unread("calcite 2.18.0", "2.18.0").filter((name) => name !== "LITERAL_AGG")).toEqual(words(CALCITE));
  });

  test("with a value made an object of the server's", () => {
    expect(
      refused([
        "SELECT CAST(X'00' AS OTHER)",
        "SELECT CAST(X'00' AS OBJECT)",
        "SELECT cast((X'00') as java_object)",
        "SELECT CONVERT(X'00', OTHER)",
        "SELECT X'00'::OTHER",
        "SELECT * FROM TABLE(A OTHER = X'00')",
        "SELECT CAST(X'00' AS \"OTHER\")",
        "SELECT CAST(NULL AS MAP<VARCHAR, OTHER>)",
        "SELECT CAST(NULL AS ROW(F INT, G OTHER))",
      ]),
    ).toEqual([]);
  });

  test("with a value made an object of the server's, whatever the word in front of its AS", () => {
    const columns = words(`
      SELECT DISTINCT ALL TOP LIMIT OFFSET FROM ON WHERE HAVING BY AND OR NOT IN BETWEEN LIKE REGEXP ESCAPE IS ILIKE CASE
      WHEN THEN ELSE AS USING VALUES UNION EXCEPT MINUS INTERSECT JOIN SEPARATOR FN BOTH LEADING TRAILING FOR FIRST NEXT
      ANY SOME EXISTS TO SAMPLE_SIZE NEXTVAL CURRVAL QUALIFY ROWS RANGE GROUPS PERCENT TIES INTERVAL A OTHER`);
    for (const version of ["2.16.0", "2.18.0", "8.9.41", undefined]) {
      for (const column of columns) {
        for (const text of [
          `SELECT CAST(${column} AS OTHER) FROM T`,
          `SELECT CAST(T.${column} AS OBJECT) FROM T`,
          `SELECT CAST(${column} AS "JAVA_OBJECT") FROM T`,
          `SELECT CAST(${column} AS ROW(F INT, G OTHER)) FROM T`,
          `SELECT CONVERT(${column}, OTHER) FROM T`,
        ]) {
          expect([version, text, refuseWrite(true, text, { version }) !== undefined]).toEqual([version, text, true]);
        }
      }
    }
  });

  test("with a sign or a quote that cannot be placed", () => {
    expect(
      refused([
        "SELECT 1 # 2",
        "SELECT ?",
        "SELECT @a",
        "SELECT a[1]",
        "SELECT $a",
        "SELECT 'a",
        "SELECT 1 /* a",
        'SELECT "a',
        "SELECT 1L",
        "SELECT 0x1F",
        "SELECT /*+ A('b*/') */ 1",
      ]),
    ).toEqual([]);
  });
});

test("a refusal names what it is about, in one line and cut", () => {
  expect(gate("DELETE FROM T")).toBe(
    "DELETE is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.",
  );
  expect(gate("WITH a AS (SELECT 1) DELETE FROM T")).toStartWith("WITH with DELETE is not a read");
  expect(gate("WITH a AS (SELECT 1)")).toStartWith("WITH of this text is not a read");
  expect(gate('SELECT "a\nb"(1)')).toBe(
    "This text calls a\\u000ab, which this package does not know as a read, and this connection is read-only. Nothing was sent.",
  );
  expect(gate(`SELECT ${"F".repeat(5_000)}(1)`)!.length).toBeLessThan(250);
  expect(gate("")).toBe("The editor holds no statement. Nothing was sent.");
});
