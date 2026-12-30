/** Where the server would cut a text short, and what is sent in place of such a text, or that it is refused. */
import { describe, expect, test } from "bun:test";
import { sentOf } from "../../src/sent";
import { growthOf, QUADRATIC } from "../helpers/growth";

const EVAL = "TQL EVAL (0, 0, '15s')";
const TQL_CUT = "GreptimeDB finds a TQL query by its line and column";
const FLOW_CUT = "GreptimeDB finds the query of a flow by its line and column";
const FLOW = "CREATE FLOW f SINK TO s AS SELECT max(n) AS n FROM t HAVING max(n) < 1500";

describe("a letter outside of ASCII", () => {
  test.each([
    `WITH a AS (${EVAL} up{a="\u00e9"} * 1500) SELECT * FROM a`,
    `with a as (${EVAL} up{a="\u{1f600}"} * 1500  ) SELECT * FROM a`,
    `WITH "\u00e9" AS ( ${EVAL} up * 1500) SELECT 1`,
    `WITH a AS (SELECT 1), b (x) AS (${EVAL} up\n+ up{a="\u00e9"}) SELECT 1`,
    `WITH a AS (${EVAL} up{a="\u00e9"}\n), b AS (${EVAL} up{a="\u00e9"}) SELECT 1`,
    `EXPLAIN WITH a AS (${EVAL} up{a="\u00e9"}) SELECT * FROM a`,
    `WITH a AS (${EVAL} up{a="\u00e9"} ), b AS (${EVAL} up * 1500) SELECT * FROM b`,
    `WITH a AS (${EVAL} up{a="\u00e9"} * 1500AS v\n) SELECT * FROM a`,
    `WITH a AS (${EVAL} up{a="\u00e9\u00e9"} * 1500 AS v\n) SELECT * FROM a`,
    `${EVAL} up{a="\u65e5"} * 1500 AS v`,
    `${EVAL} up{a="\u00e9\u00e9"} * 1500 as "v"`,
    `TQL EXPLAIN up{a="\u{1f600}"} * 1500 AS v`,
    `CREATE FLOW f SINK TO s AS ${EVAL} up{a="\u00e9\u00e9"} * 1500 AS v`,
    `CREATE OR REPLACE FLOW f SINK TO s AS WITH a AS (${EVAL} up{a="\u00e9"}) SELECT * FROM a`,
  ])("moves the end of a query in its line: %s", (text) => {
    expect(() => sentOf(text, false)).toThrow(TQL_CUT);
  });

  test.each([
    `WITH a AS (${EVAL} up{a="\u00e9"} * 1500\n) SELECT * FROM a`,
    `WITH a AS (${EVAL} up{a="\u65e5"} * 1500  ) SELECT * FROM a`,
    `WITH "\u00e9" AS (\n${EVAL} up * 1500) SELECT 1`,
    `WITH a AS (${EVAL} up * 1500) SELECT '\u00e9' FROM a -- \u00e9`,
    `-- \u00e9\nWITH a AS (${EVAL} up) SELECT 1`,
    `WITH a AS (SELECT '\u00e9') SELECT * FROM a`,
    `${EVAL} up{a="\u00e9"} * 1500`,
    `${EVAL} up{a="\u00e9"} * 1500 AS v`,
    `${EVAL} up{a="\u00e9\u00e9"} * 1500\nAS "\u00e9"`,
    `WITH a AS (${EVAL} up{a="\u00e9"} ), b AS (\n${EVAL} up * 1500) SELECT * FROM b`,
    "SELECT '\u00e9' AS tql",
    "SELECT '\u00e9', (tql) FROM t",
    "SELECT '\u00e9' AS tql, a AS b FROM t",
    "SELECT '\u00e9' AS a;",
  ])("moves nothing else: %s", (text) => {
    expect(sentOf(text, false).sql).toBe(text);
  });
});

describe("line ends of two signs", () => {
  test.each([
    `WITH a AS (\r\n    ${EVAL}\r\n    up\r\n    * 1500) SELECT * FROM a`,
    `WITH a AS (\r\n    ${EVAL}\r\n    up * 1500\r\n) SELECT * FROM a`,
    `${EVAL}\r\n  up\r\n  * 1500 AS v`,
    `${EVAL}\r\n  up * 1500AS v`,
    `${EVAL}\r\n  up\r\n  * 1500\r\nAS v`,
    `WITH a AS (${EVAL} /* it's\r\n */ up -- "\r\n * 1500) SELECT 1`,
    `${EVAL}\r\n  up -- it's\r\n  * 1500 /* "\r\n */ AS v`,
    `WITH a AS (\r\n\n${EVAL}\r\n\r up\n\r * 1500) SELECT * FROM a`,
    `WITH a AS (${EVAL}\r\n up{a="\u00e9"}\r\n * 1500) SELECT '#' FROM a`,
    `${FLOW.replaceAll(" SELECT", " SELECT\r\n").replace(" HAVING", "\r\nHAVING")};`,
  ])("are sent as a space and a line feed where they would move an end: %j", (text) => {
    const { sql, pieces } = sentOf(text, false);
    expect(sql).toBe(text.replaceAll("\r\n", " \n"));
    expect(pieces.text).toBe(sql);
    expect(sentOf(sql, false).sql).toBe(sql);
  });

  test.each([
    [`WITH a AS (${EVAL}\r\n up{a=\`x\r\ny\`}\r\n * 1500) SELECT 1`, 1],
    [`WITH b AS (SELECT 'x\r\ny'), a AS ( ${EVAL}\r\n up\r\n * 1500 ) SELECT 1`, 0],
    [`WITH b AS (SELECT $a$x\r\ny$a$), a AS ( ${EVAL}\r\n up\r\n * 1500 ) SELECT 1`, 0],
    [`${EVAL}\r\n up{a=\`x\r\ny\`}\r\n * 1500 AS v`, 0],
    [`${EVAL}\r\n up{a='x\r\ny'}\r\n * 1500AS v`, 1],
  ])("inside of quotes are kept, and refused where they still move an end: %j", (text, isRefused) => {
    if (isRefused === 1) expect(() => sentOf(text, false)).toThrow(TQL_CUT);
    else expect(sentOf(text, false).sql).toBe(text.replaceAll("\r\n", " \n").replace("x \ny", "x\r\ny"));
  });

  test.each([
    `WITH a AS (${EVAL}\r\n up{a="\\"\`", b=\`x\r\ny\`, c="\`\\""}\r\n * 1500) SELECT 1`,
    `WITH a AS (${EVAL} up # \`\n{a=\`x\r\ny\`} # \`\r\n * 1500) SELECT 1`,
  ])("are refused where PromQL and SQL may read the quotes in two ways: %j", (text) => {
    expect(() => sentOf(text, false)).toThrow(TQL_CUT);
  });

  test("leave the place of an error where it was typed", () => {
    const text = `WITH a AS (\r\n  ${EVAL}\r\n  up\r\n  * 1500) SELECT\r\n  nosuch FROM a`;
    for (const isPlan of [false, true]) {
      expect(sentOf(text, isPlan).positionOf([5, 3])).toBe(text.indexOf("nosuch") + 1);
    }
  });

  test.each([
    `WITH a AS (${EVAL}\r\n up * 1500\r\n) SELECT * FROM a`,
    `WITH a AS (${EVAL} up * 1500)\r\nSELECT *\r\nFROM a`,
    `${EVAL}\r\n  up\r\n  * 1500`,
    `${EVAL}\r\n  up * 1500\r\nAS v`,
    `${EVAL}\r\r\r up * 1500AS v`,
    "SELECT 1 AS a,\r\n 2 AS b\r\nFROM t;",
  ])("move nothing else: %j", (text) => {
    expect(sentOf(text, false).sql).toBe(text);
  });
});

describe("the place where a query begins", () => {
  test.each([
    `-- a\r\n${EVAL} up`,
    `-- a\r\n-- b\r\n${EVAL} -- minus 5\r\n-up`,
    `TQL EVAL (0,\r\n 0, ('15s')) up`,
    `TQL ANALYZE VERBOSE FORMAT JSON\r\n(0, 0, '15s') up`,
    `WITH a AS (TQL EVAL (0,\r\n 0, '15s') up) SELECT 1`,
    `WITH a AS (\r\n-- a\r\n/**/${EVAL}\n up) SELECT 1`,
    `CREATE FLOW f\r\nSINK TO s\r\nAS\r\nSELECT max(n) AS n FROM t`,
    `CREATE FLOW f\r\nSINK TO s AS\r\n${EVAL} up`,
    `${EVAL}, -- a\r\n-- minus 5\r\n-up`,
    `${EVAL}\r\n,\r\n,-- minus 5\r\n-up`,
    `TQL EVAL (0,\r\n0,\r\n'15s'\r\n),\r\nup`,
    `WITH a AS (${EVAL}, -- a\r\n-- minus 5\r\n-up\n) SELECT 1`,
    "TQL EVAL -- a -\r\n-- b -\r\nverbose   + 1",
    "TQL EVAL -- a -\r\n-- b -\r\nformat json",
  ])("is not moved by a line end of two signs: %j", (text) => {
    expect(sentOf(text, false).sql).toBe(text.replaceAll("\r\n", " \n"));
  });

  test.each([
    [`/* \u00e9 */ ${EVAL} up`, TQL_CUT],
    [`TQL EXPLAIN /* \u00e9 */ up`, TQL_CUT],
    [`WITH "\u00e9" AS (${EVAL} up\n) SELECT 1`, TQL_CUT],
    [`WITH a AS ( TQL EVAL (0, /* \u00e9 */ 0, '15s') up\n\n) SELECT 1`, TQL_CUT],
    ["CREATE FLOW f SINK TO s COMMENT '\u65e5' AS SELECT max(n) AS n FROM t", FLOW_CUT],
    [`CREATE FLOW f SINK TO s COMMENT '\u00e9' AS ${EVAL} up`, TQL_CUT],
    [`${EVAL}, /* \u00e9 */ -up`, TQL_CUT],
  ])("is moved by a letter in its line: %s", (text, sentence) => {
    expect(() => sentOf(text, false)).toThrow(sentence);
  });

  test.each([
    `/* \u00e9 */ ${EVAL}\n up`,
    `/* \u00e9 */ ${EVAL}   up`,
    `/* \u00e9as */ ${EVAL}   up`,
    `TQL EXPLAIN\r\n up`,
    `WITH "\u00e9" AS (  ${EVAL} up AS v  ) SELECT 1`,
    "CREATE FLOW f SINK TO s COMMENT '\u00e9' AS SELECT max(n) AS n FROM t",
    `${EVAL}up`,
    "TQL EVAL (0, 0\r\n",
    "TQL EVAL",
  ])("is left alone where nothing or white space is taken with it: %j", (text) => {
    expect(sentOf(text, false).sql).toBe(text);
  });
});

test("a flow is kept up to its `;`, so what moves that is refused, and is not without one", () => {
  const written = [
    FLOW.replace("max(n) AS n", "'\u65e5' AS x"),
    FLOW.replace("CREATE", "create or replace").replace("AS", "COMMENT '\u00e9\u00e9' AS  "),
  ];
  for (const text of written) {
    expect(() => sentOf(`${text};`, false)).toThrow(FLOW_CUT);
    for (const passing of [text, `${text}\r\n ;`]) expect(sentOf(passing, false).sql).toBe(passing);
  }
  for (const passing of [
    `${FLOW};`,
    `${FLOW.replace("max(n) AS n", "'\u00e9' AS x")};`,
    "CREATE VIEW v AS SELECT '\u65e5';",
  ]) {
    expect(sentOf(passing, false).sql).toBe(passing);
  }
});

test.each([
  ["queries in one line", (size: number) => `WITH ${"a AS (TQL), ".repeat(size)}`],
  ["queries behind lines of two signs", (size: number) => `WITH ${"a AS (TQL\r\n\r\n\r\n), ".repeat(size)}`],
  ["lines of two signs", (size: number) => `${EVAL}${"\r\n'' up".repeat(size)} AS v`],
  ["words in front of a letter", (size: number) => `${"TQL EVAL up as ".repeat(size)}\u00e9`],
])("a long text of %s is read once", (_name, textOf) => {
  const growth = growthOf((size) => {
    const text = textOf(size);
    try {
      sentOf(text, false);
    } catch (error) {
      expect((error as Error).message).toStartWith(TQL_CUT);
    }
  }, 12_000);
  expect(growth).toBeLessThan(QUADRATIC);
});
