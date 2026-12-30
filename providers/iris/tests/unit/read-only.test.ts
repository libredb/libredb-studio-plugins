/** The gate: that a read-only connection sends what is known to read, and that a doubt is a refusal. */
import { describe, expect, test } from "bun:test";
import { IrisError } from "../../src/errors";
import { ESCAPED_FUNCTIONS, READING_FUNCTIONS } from "../../src/functions";
import { refuseWrite, whyNoRead } from "../../src/read-only";
import { readStatement } from "../../src/statement";
import statements from "../fixtures/statements.json" with { type: "json" };

function gate(text: string, readOnly = true): string | undefined {
  try {
    refuseWrite(readStatement(text), { readOnly });
    return undefined;
  } catch (error) {
    if (!(error instanceof IrisError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    expect(error.message).toEndWith(" Nothing was sent.");
    return error.message;
  }
}

describe("reads", () => {
  test.each(statements.reads)("%s", (text) => {
    expect(gate(text)).toBeUndefined();
  });

  test("every function of the list, in any case and with a space", () => {
    for (const name of READING_FUNCTIONS) expect(gate(`SELECT ${name.toLowerCase()} (a) FROM t`)).toBeUndefined();
  });
});

describe("statements that are no reads", () => {
  test.each(
    `INSERT UPDATE DELETE MERGE TRUNCATE CREATE ALTER DROP GRANT REVOKE CALL LOAD TUNE BUILD PURGE FREEZE UNFREEZE TRAIN
VALIDATE CANCEL COLLECT CHECKPOINT BEGIN END DO EXEC EXECUTE PREPARE SHOW VALUES TABLE HELP DESCRIBE COPY IMPORT GET
SELECTS "SELECT" 'SELECT' 1 * + $$f`.split(/\s+/),
  )("%s", (word) => {
    expect(gate(`${word} t`)).toBeDefined();
    expect(gate(`EXPLAIN ${word} t`)).toBeDefined();
    expect(gate(`(${word} t)`)).toBeDefined();
  });

  test.each(statements.otherStatements)("%s", (text) => {
    expect(gate(text)).toContain("only SELECT, WITH in front of a SELECT");
  });

  test.each(statements.wordsThatWrite)("%s", (text) => {
    expect(gate(text)).toContain("a word that writes");
  });

  test("EXPLAIN with STAT runs the statement", () => {
    expect(gate("EXPLAIN STAT SELECT 1")).toContain("STAT runs the statement");
    expect(gate("explain alt stat select 1")).toContain("STAT runs the statement");
  });
});

describe("calls", () => {
  test.each(statements.calls)("%s", (text) => {
    expect(gate(text)).toContain("does not know as one that only reads");
  });

  test.each(statements.storedQueries)("a query somebody stored may have any name behind FROM: %s", (text) => {
    expect(gate(text)).toContain("does not know as one that only reads");
  });

  test("a function that is the server's own only within {fn ...} passes there alone", () => {
    for (const name of ESCAPED_FUNCTIONS) {
      expect(gate(`SELECT {fn ${name}(a)}, { FN ${name.toLowerCase()} (a) } FROM t`)).toBeUndefined();
      for (const text of [
        `SELECT ${name}(a) FROM t`,
        `SELECT {fn UCASE(${name}(a))}`,
        `SELECT fn ${name} (a)`,
        `SELECT {d ${name}(a)}`,
      ]) {
        expect(gate(text)).toContain(`Write {fn ${name}(...)}, which is always the server's own.`);
      }
    }
    expect(gate("SELECT {fn Sample.LOG(a)} FROM t")).toContain("does not know as one that only reads");
  });

  test("$$ runs code of the server", () => {
    expect(gate("SELECT $$f^r(1)")).toContain("$$ runs code");
    expect(gate("SELECT $$x$$")).toContain("$$ runs code");
  });
});

test("a letter outside ASCII outside quotes is a doubt", () => {
  expect(gate("SELECT über FROM t")).toContain("in double quotes");
  expect(gate("SELECT \"über\" FROM t WHERE a = 'ü' -- ü")).toBeUndefined();
});

test("a connection that may write sends each of them, and still knows which are reads", () => {
  for (const text of ["DELETE FROM t", "SELECT Sample.Write(1)", "EXPLAIN STAT SELECT 1"]) {
    expect(gate(text, false)).toBeUndefined();
    expect(whyNoRead(readStatement(text))).toBeDefined();
  }
});

test("a text of many brackets is looked through once", () => {
  const many = `SELECT ${"SUM(a) OVER (ORDER BY b), ".repeat(30_000)}1 FROM t`;
  const tables = `SELECT * FROM ${"(a JOIN ".repeat(30_000)}b${" ON ABS(1) = 1)".repeat(30_000)}`;
  const nested = `SELECT * FROM ${"JSON_TABLE(".repeat(60_000)}1${")".repeat(60_000)}`;
  const started = performance.now();
  expect(gate(many)).toBeUndefined();
  expect(gate(tables)).toBeUndefined();
  expect(gate(nested)).toBeDefined();
  expect(performance.now() - started).toBeLessThan(5_000);
});
