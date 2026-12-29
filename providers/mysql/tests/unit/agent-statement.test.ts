/**
 * Which statements an agent's read-only call sends: those whose first word reads, whatever comments stand before it.
 */
import { describe, expect, test } from "bun:test";
import { assertAgentStatementReads } from "../../src/agent-statement";
import { RefusedBeforeSendError } from "../../src/errors";

const REFUSED = /^An agent's statement begins with SELECT, WITH, /;

describe("an agent's statement is sent", () => {
  test.each([
    "SELECT 1",
    "select 1",
    "SELECT/**/1",
    " \t\r\n\v\fSELECT 1",
    "(SELECT 1) UNION (SELECT 2)",
    "( (SELECT 1))",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "VALUES ROW(1)",
    "TABLE app.t",
    "SHOW TABLES",
    "DESCRIBE app.t",
    "DESC app.t",
    "EXPLAIN SELECT 1",
    "ANALYZE FORMAT=JSON SELECT 1",
    "-- a note\nSELECT 1",
    "--\nSELECT 1",
    "# a note\r\nSELECT 1",
    "#> a note\nSELECT 1",
    "/* a note */ /* and /* another */ SELECT 1",
    "SELECT /*!80000 SQL_NO_CACHE */ 1",
    "SELECT 'SET PASSWORD' AS note",
  ])("%j", (sql) => {
    expect(() => assertAgentStatementReads(sql)).not.toThrow();
  });
});

describe("an agent's statement is refused before it is sent", () => {
  test.each([
    // The account's own password, in the forms MySQL 8.4, MariaDB 11.8 and GreatSQL 8.4 take.
    "SET PASSWORD = 'x'",
    "set/**/password='x'",
    "SET PASSWORD FOR CURRENT_USER() = 'x'",
    "SET PASSWORD = PASSWORD('x')",
    "SET PASSWORD TO RANDOM",
    "ALTER USER USER() IDENTIFIED BY 'x'",
    "ALTER USER IF EXISTS CURRENT_USER IDENTIFIED BY RANDOM PASSWORD",
    "SET DEFAULT ROLE NONE",
    "-- a note\nSET PASSWORD = 'x'",
    "# a note\nSET PASSWORD = 'x'",
    "/* SELECT */ SET PASSWORD = 'x'",
    // A statement that carries another.
    "EXECUTE IMMEDIATE 'SELECT 1'",
    "PREPARE s FROM 'SELECT 1'",
    "BEGIN NOT ATOMIC SELECT 1; END",
    "IF 1 THEN SELECT 1; END IF",
    "SET STATEMENT max_statement_time = 1 FOR SELECT 1",
    // A comment that one server runs and another reads over, before the first word.
    "/*!SET PASSWORD = 'x' */",
    "/*! SELECT */ 1",
    "/*!999999 SELECT */ 1",
    "/*M!100000 SELECT */ 1",
    "/* a note */ /*M! SELECT */ 1",
    // As plain comments these end before a word that reads.
    "/*!SET PASSWORD = 'x' -- */ SELECT 1\n*/",
    "/*M!SET PASSWORD = 'x' -- */ SELECT 1\n*/",
    // A line comment ends at a line feed alone.
    "# a\rSELECT 1\nSET PASSWORD = 'x'",
    // No first word, or none that is known.
    "",
    "  ",
    "-- SELECT 1",
    "/* SELECT 1",
    "; SELECT 1",
    "'SELECT' 1",
    "`SELECT` 1",
    "SELECTED",
    "SELECT_1",
    "INSERT INTO t VALUES (1)",
    "DO 1",
    "\u00a0SELECT 1",
  ])("%j", (sql) => {
    expect(() => assertAgentStatementReads(sql)).toThrow(REFUSED);
    expect(() => assertAgentStatementReads(sql)).toThrow(RefusedBeforeSendError);
  });

  test.each([" ", "\n", "/**/", "-- \n", "#\n", "/*", "("])("a long text of %j is read at once", (unit) => {
    const started = performance.now();
    for (const kib of [64, 256]) {
      expect(() => assertAgentStatementReads(`${unit.repeat((kib * 1024) / unit.length)}SET`)).not.toThrow(TypeError);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
