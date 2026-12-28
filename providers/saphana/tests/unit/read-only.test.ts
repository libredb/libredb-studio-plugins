/**
 * The read-only gate: what it sends is a query and nothing else. Each refusal is held in every place a word can stand,
 * with every blank and comment the server takes between two words, and its ordinary neighbours pass.
 */
import { describe, expect, test } from "bun:test";
import { refuseWrite } from "../../src/read-only";

const refused = (texts: readonly string[]): string[] => texts.filter((text) => refuseWrite(text) === undefined);
const passed = (texts: readonly string[]): (readonly [string, string | undefined])[] =>
  texts.map((text) => [text, refuseWrite(text)] as const).filter(([, refusal]) => refusal !== undefined);

/** What the server takes between two words. */
const BLANKS = [
  " ",
  "\n",
  "\r",
  "\t",
  "\f",
  "/**/",
  "/* ' */",
  '/*"*/',
  "/* + ' */",
  "/* /* */",
  "--\n",
  "--x\r",
  "-- ' \n",
];

describe("a query passes", () => {
  test("in every ordinary form", () => {
    const texts = [
      "SELECT 1 FROM DUMMY",
      "select * from dummy;",
      "SELECT 1 FROM DUMMY; -- the end\n/* and this */ ",
      "((SELECT 1 FROM DUMMY)) UNION (SELECT 2 FROM DUMMY)",
      "SELECT DISTINCT A, UPDATED_AT FROM T WHERE A IN (SELECT B FROM U) ORDER BY 1 LIMIT 10 OFFSET 5",
      "WITH X AS (SELECT 1 A FROM DUMMY) SELECT * FROM X",
      "WITH X (A) AS (SELECT 1 FROM DUMMY), Y AS (SELECT A FROM X) SELECT * FROM Y",
      "WITH X AS (SELECT 1 A FROM DUMMY) (SELECT * FROM X)",
      "SELECT 'nextval', 'it''s; DELETE FROM T', \"NEXTVAL\", \"a\"\"b\" FROM T",
      "SELECT SEQ.CURRVAL FROM DUMMY",
      "SELECT REPLACE(A, 'x', 'y'), A.\"INTO\" FROM T A",
      "SELECT * FROM T WITH HINT (NO_CS_JOIN)",
      "SELECT * FROM T FOR JSON",
      "SELECT * FROM T AS OF UTCTIMESTAMP '2024-01-01'",
      "SELECT AR[1], 1.5, .5, 1., 1e5, 1.5E-3, 0x1F, N'ü', X'00FF', A||B, A<>B, A!=B FROM T WHERE A = ? AND B = :1",
      "SELECT 'ü' \"ş\" /* ı */ FROM T -- ı",
      "SELECT * FROM F(A => 1)",
    ];
    expect(passed(texts)).toEqual([]);
  });

  test("with every blank and comment between its words", () => {
    const texts = BLANKS.flatMap((blank) => [
      `${blank}SELECT${blank}A${blank}FROM${blank}T${blank}`,
      `${blank}WITH${blank}X${blank}AS${blank}(${blank}SELECT 1 A FROM DUMMY)${blank}SELECT${blank}* FROM X`,
    ]);
    expect(passed(texts)).toEqual([]);
  });
});

describe("everything else is refused", () => {
  test("when its first word is no query's", () => {
    const words =
      "INSERT UPDATE DELETE UPSERT REPLACE MERGE TRUNCATE CREATE DROP ALTER RENAME COMMENT GRANT REVOKE CALL DO EXPLAIN SET UNSET COMMIT ROLLBACK SAVEPOINT RELEASE LOCK CONNECT VALIDATE IMPORT EXPORT LOAD UNLOAD REFRESH ANNOTATE BACKUP RECOVER EXEC EXECUTE BEGIN DECLARE VALUES TABLE SHOW DESCRIBE SELECTX ASELECT X";
    const texts = words
      .split(" ")
      .flatMap((word) => [
        word,
        `${word} SELECT 1 FROM DUMMY`,
        `(${word} (SELECT 1 FROM DUMMY))`,
        `/* SELECT */ ${word.toLowerCase()} T`,
        `--SELECT\r${word} T`,
      ]);
    expect(refused(texts)).toEqual([]);
    expect(
      refused(["", " ", "()", "((", ";", "-- SELECT 1", "'SELECT'", '"SELECT" 1', "1 SELECT", "{call P}", "?"]),
    ).toEqual([]);
  });

  test("when something but a query follows a WITH", () => {
    const cte = "WITH X AS (SELECT 1 A FROM DUMMY)";
    const texts = [
      ...["INSERT", "DELETE FROM T", "UPDATE T SET A = 1", "UPSERT T", "CALL P()", "X", "'x'", "1", '"SELECT" 1', "."],
      ...["", ";", ", Y AS (SELECT 1 A FROM DUMMY) DELETE FROM T", "(DELETE FROM T", "AS DELETE FROM T"],
    ].map((rest) => `${cte} ${rest}`);
    expect(refused([`${cte} DELETE FROM T WHERE A IN (1) SELECT 1 FROM DUMMY`, `${cte} X (A) SELECT 1`])).toEqual([]);
    // The query in parentheses is the server's to read: its first word is seen as any other.
    expect(refused(texts)).toEqual([`${cte} (DELETE FROM T`]);
    expect(refused(["WITH", "WITH X", "WITH X AS", "(WITH X AS (SELECT 1 A FROM DUMMY))"])).toEqual([]);
  });

  test("when it draws from a sequence, stores or locks, with every blank between the words", () => {
    const texts = BLANKS.flatMap((blank) => [
      `SELECT S${blank}.${blank}NEXTVAL${blank}FROM DUMMY`,
      `SELECT S.nextval${blank}FROM DUMMY`,
      `SELECT A${blank}INTO${blank}X FROM T`,
      `SELECT * FROM T FOR${blank}UPDATE`,
      `SELECT * FROM T for${blank}update${blank}OF A NOWAIT`,
      `SELECT * FROM T FOR${blank}SHARE${blank}LOCK`,
      `SELECT EVALUATE_EXPRESSION${blank}(1, '1') FROM DUMMY`,
    ]);
    const places = ["NEXTVAL", "S.NEXTVAL+1", "(S.NEXTVAL)", "1,S.NEXTVAL", "'x'NEXTVAL", '"x"NEXTVAL'].flatMap(
      (drawn) => [
        `SELECT ${drawn} FROM DUMMY`,
        `SELECT 1 FROM DUMMY WHERE 1 = ${drawn}`,
        `WITH X AS (SELECT ${drawn} A FROM DUMMY) SELECT * FROM X`,
        `SELECT 1 FROM DUMMY UNION ALL SELECT ${drawn} FROM DUMMY`,
      ],
    );
    expect(refused([...texts, ...places])).toEqual([]);
  });

  test("when code follows a semicolon, and a second one is code", () => {
    const rests = [
      "DELETE FROM T",
      "SELECT 1 FROM DUMMY",
      ";",
      "x",
      "'x'",
      "/* c */ DELETE FROM T",
      "-- c\rDELETE FROM T",
    ];
    expect(refused(rests.map((rest) => `SELECT 1 FROM DUMMY;${rest}`))).toEqual([]);
  });

  test("when a quote or a comment is left open, or a character is not one of a query's", () => {
    const open = ["'", "'it''s", '"', '"a""', "/*", "/* a", "/*/"].map((rest) => `SELECT 1 ${rest}`);
    const signs = [..."{}@$\\`^~&\0\u0001\u000b\u001f\u007f\u00a0\u2028\u3000\uff1bıſİ\u{1f600}\ufeff"].flatMap(
      (sign) => [
        `SELECT 1 ${sign} FROM DUMMY`,
        `${sign}SELECT 1 FROM DUMMY`,
        `SELECT 1 FROM DUMMY${sign}`,
        `SELECT 1 FROM DUMMY;${sign}`,
      ],
    );
    // A dollar sign is a part of the name in front of it.
    expect(refused([...open, ...signs])).toEqual(["SELECT 1 FROM DUMMY$"]);
  });

  test("when a comment starts with /*+, wherever it is and whatever is in it", () => {
    const comments = [
      "/*+ */",
      "/*+*/",
      "/*+++ x +++*/",
      "/*+ NO_CS_JOIN */",
      "/*+ ' */",
      '/*+ " */',
      "/*+ -- */",
      "/*+ /* */ */",
      "--\n/*+ x */",
      "/**//*+ x */",
      "/*+",
    ];
    const texts = comments.flatMap((comment) => [
      `${comment} SELECT 1 FROM DUMMY`,
      `SELECT ${comment} 1 FROM DUMMY`,
      `SELECT${comment}1 FROM DUMMY`,
      `(SELECT DISTINCT ${comment} 1 FROM DUMMY)`,
      `SELECT 1 FROM DUMMY ${comment}`,
      `SELECT 1 FROM DUMMY;${comment}`,
      `WITH X AS (SELECT ${comment} 1 A FROM DUMMY) SELECT A FROM X`,
      `SELECT 1 FROM DUMMY UNION SELECT ${comment} 1 FROM DUMMY`,
    ]);
    const quoted = [
      `SELECT /*+ ' */ ' */ SQ.NEXTVAL A, 'x' FROM DUMMY --'`,
      `SELECT /*+ " */ " */ SQ.NEXTVAL A, 'x' "y" FROM DUMMY --"`,
      `SELECT /*+ -- */ '\n*/ SQ.NEXTVAL A, 'x' FROM DUMMY --'`,
    ];
    expect(refused([...texts, ...quoted])).toEqual([]);
    // In quotes and in another comment it opens nothing.
    expect(passed(["SELECT '/*+', \"/*+\" /* /*+ */ FROM DUMMY -- /*+"])).toEqual([]);
  });

  test("when a letter stands directly behind a number", () => {
    expect(
      refused(["1NEXTVAL", "1.5FROM", "1e5x", "0x1FG", "1_", "1e", "0x"].map((each) => `SELECT ${each} FROM T`)),
    ).toEqual([]);
  });
});

test("the reason is said, and the text is not repeated", () => {
  expect(refuseWrite("DELETE FROM SECRET")).toBe("Only SELECT is sent while read-only mode holds.");
  expect(refuseWrite("SELECT S.NEXTVAL FROM SECRET")).toBe("NEXTVAL draws from a sequence, which changes it.");
  expect(refuseWrite("SELECT 'SECRET")).toBe(
    "The statement holds a quote that is not closed, so Studio cannot tell that it only reads.",
  );
  expect(refuseWrite("SELECT /*+ SECRET */ 1 FROM DUMMY")).toBe(
    "The statement holds a comment that starts with /*+, so Studio cannot tell that it only reads. Write WITH HINT (...) at its end instead.",
  );
});

test("a statement of 4 MiB is read in linear time, whatever it is made of", () => {
  const size = 4 * 1024 * 1024;
  for (const part of [
    " ",
    "(",
    "a ",
    "'' ",
    "'",
    '"',
    "''",
    "/**/",
    "/*",
    "--\n",
    "-",
    "1",
    "1.",
    "a",
    "(SELECT ",
    "X AS (",
    ");",
  ]) {
    const text = `SELECT ${part.repeat(size / part.length)}`;
    const started = performance.now();
    refuseWrite(text);
    expect([part, performance.now() - started < 3_000]).toEqual([part, true]);
  }
}, 60_000);
