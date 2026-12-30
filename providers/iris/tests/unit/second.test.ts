/** The text of the second read, letter by letter, and which reads get none. */
import { describe, expect, test } from "bun:test";
import { columnsRead, secondRead, wrappable } from "../../src/second";
import { readStatement } from "../../src/statement";

const INTEGER = [{ name: "id", type: "INTEGER" }];
const around = (inner: string, bound = "", list = ""): string =>
  `WITH ${list}studio_rows (c1) AS (${inner}\n) SELECT c1 || '' AS c1 FROM studio_rows${bound}`;

function read(text: string): string | undefined {
  const parts = wrappable(readStatement(text));
  return parts === undefined ? undefined : secondRead(parts, INTEGER);
}

describe("where the text stays as it is", () => {
  test.each([
    "SELECT id FROM T.Types",
    "SELECT id FROM T.Types -- all of them",
    "SELECT TOP 2 id FROM T.Types ORDER BY id DESC",
    "SELECT DISTINCT TOP 2 id FROM T.Types ORDER BY id",
    "SELECT %NOFPLAN TOP 2 id FROM T.Types ORDER BY id",
    "SELECT id FROM T.Types UNION ALL SELECT n FROM T.Log",
    "SELECT id FROM T.Types LIMIT 2",
    "SELECT id FROM (SELECT TOP 5 id FROM T.Types ORDER BY id)",
    "SELECT ROW_NUMBER() OVER (ORDER BY id) FROM T.Types",
  ])("%s", (text) => {
    expect(read(text)).toBe(around(text));
  });

  test("the closing semicolon is taken off first", () => {
    expect(read("SELECT id FROM t;")).toBe(around("SELECT id FROM t"));
  });
});

describe("where it is changed", () => {
  test.each([
    ["SELECT id FROM t ORDER BY id", "SELECT TOP ALL id FROM t ORDER BY id"],
    ["select distinct id FROM t order by id", "select distinct TOP ALL id FROM t order by id"],
    ["SELECT ALL id FROM t ORDER BY id", "SELECT ALL TOP ALL id FROM t ORDER BY id"],
    [
      "SELECT DISTINCT BY (UPPER(a)) id FROM t ORDER BY id",
      "SELECT DISTINCT BY (UPPER(a)) TOP ALL id FROM t ORDER BY id",
    ],
    ["SELECT %NOLOCK DISTINCT id FROM t ORDER BY id", "SELECT %NOLOCK DISTINCT TOP ALL id FROM t ORDER BY id"],
    ...["%NORUNTIME", "%PROFILE", "%PROFILE_ALL"].map((hint) => [
      `SELECT ${hint} id FROM t ORDER BY id`,
      `SELECT ${hint} TOP ALL id FROM t ORDER BY id`,
    ]),
    ["SELECT/* a */id FROM t ORDER BY limit", "SELECT TOP ALL/* a */id FROM t ORDER BY limit"],
  ])("an order needs a TOP: %s", (text, inner) => {
    expect(read(text)).toBe(around(inner));
  });

  test.each(["LIMIT 5", "LIMIT 5 OFFSET 2 -- a", "OFFSET 2 ROWS FETCH NEXT 5 ROWS ONLY"])(
    "%s behind an order moves out",
    (bound) => {
      expect(read(`SELECT id FROM t ORDER BY id ${bound}`)).toBe(
        around("SELECT TOP ALL id FROM t ORDER BY id ", `\n${bound}`),
      );
    },
  );

  test("a WITH list moves in front", () => {
    const list = "a (x) AS (SELECT 1), b AS (SELECT x FROM a -- c\n)";
    expect(read(`WITH ${list} SELECT x FROM b ORDER BY x`)).toBe(
      around("SELECT TOP ALL x FROM b ORDER BY x", "", `${list}\n, `),
    );
  });
});

test.each([
  "SELECT id FROM t UNION SELECT n FROM u ORDER BY 1",
  "(SELECT id FROM t)",
  "WITH a AS (SELECT 1 AS x) (SELECT x FROM a)",
  "SELECT id FROM studio_rows",
  'SELECT id FROM "Studio_Rows"',
  "EXPLAIN SELECT 1",
  "WITH a SELECT 1",
])("no SELECT goes around %s", (text) => {
  expect(read(text)).toBeUndefined();
});

test("each type is asked for in its own form, which is the one of the first answer", () => {
  const types = [
    "INTEGER",
    "NUMERIC(18,4)",
    "DOUBLE",
    "BIT",
    "GUID",
    "VARCHAR(50)",
    "LONGVARCHAR",
    "LONGVARBINARY",
    "DATE",
    "TIME",
    "TIMESTAMP",
    "VARBINARY(50)",
    "UNKNOWN",
  ];
  const parts = wrappable(readStatement("SELECT * FROM t"));
  const text =
    parts &&
    secondRead(
      parts,
      types.map((type) => ({ name: "x", type })),
    );
  expect(
    text
      ?.split(") SELECT ")[1]
      ?.split(" FROM ")[0]
      ?.split(/ AS c\d+(?:, |$)/),
  ).toEqual([
    "c1 || ''",
    "c2 || ''",
    "c3 || ''",
    "c4 || ''",
    "c5 || ''",
    "CHAR(2) || c6",
    "CHAR(2) || SUBSTRING(c7, 1, 65536)",
    "CHAR(2) || SUBSTRING(c8, 1, 65536)",
    "%ODBCOUT(c9)",
    "%ODBCOUT(c10)",
    "%ODBCOUT(c11)",
    "CHAR(2) || c12",
    "CHAR(2) || c13",
    "",
  ]);
  expect(text).toStartWith("WITH studio_rows (c1, c2, c3, c4,");
});

test("a text of an answer the API could not write is asked for written out", () => {
  const parts = wrappable(readStatement("SELECT v FROM t"));
  expect(parts && secondRead(parts, [{ name: "v", type: "VARCHAR(9)" }], true)).toContain(
    "SELECT CHAR(2) || %ODBCOUT(c1) AS c1 FROM studio_rows",
  );
});

test("the columns alone are asked for by a read without a row", () => {
  const parts = wrappable(readStatement("SELECT v FROM t"));
  expect(parts && columnsRead(parts)).toBe(
    "WITH studio_rows AS (SELECT v FROM t\n) SELECT * FROM studio_rows WHERE 1 = 0",
  );
});
