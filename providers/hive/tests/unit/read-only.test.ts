/** What read-only mode sends: only what the reader can tell is a read, whatever the server's lexer. */
import { describe, expect, test } from "bun:test";
import { leavesSessionAsItWas, refuseWrite } from "../../src/read-only";
import { READS, REFUSED } from "../helpers/read-only-forms";

describe("the read-only gate", () => {
  test.each(READS.map((statement) => ({ statement })))("lets $statement through", ({ statement }) => {
    expect(refuseWrite(statement)).toBeUndefined();
  });

  test.each(REFUSED.map(([why, statement]) => ({ why, statement })))("refuses $why: $statement", ({ statement }) => {
    expect(refuseWrite(statement)).toBe("This statement is not one Studio can tell is a read.");
    expect(leavesSessionAsItWas(statement)).toBe(false);
  });

  test("a write word is refused in every place of a statement, and never in a string, a name or a comment", () => {
    for (const word of ["INSERT", "INTO", "UPSERT", "UPDATE", "DELETE", "MERGE", "OVERWRITE", "DIRECTORY"]) {
      for (const written of [word, word.toLowerCase()]) {
        for (const place of [
          `FROM t ${written} x`,
          `SELECT 1.${written} x`,
          `SELECT 'a'${written} x`,
          `SELECT (${written})`,
        ]) {
          expect({ place, refused: refuseWrite(place) !== undefined }).toEqual({ place, refused: true });
        }
        for (const place of [`SELECT '${written}'`, `SELECT \`${written}\``, `SELECT 1 /* ${written} */`]) {
          expect({ place, refused: refuseWrite(place) !== undefined }).toEqual({ place, refused: false });
        }
      }
    }
  });

  test("a second semicolon is a second statement, however empty", () => {
    expect(refuseWrite("SELECT 1;;")).toBeDefined();
  });

  test("USE is a read that changes its session, so the session is not used again", () => {
    expect(leavesSessionAsItWas("USE shop")).toBe(false);
    expect(leavesSessionAsItWas("SELECT 1")).toBe(true);
  });

  test("a text of 1 MiB is read in one pass, whatever it is made of", () => {
    const parts = ["(", "a ", "'a' ", "/* a */ ", "-- a\n", "1.5 ", "/*+ a */ ", "`a` ", "/", "* ", "-- + a\n"];
    const started = performance.now();
    for (const part of parts) refuseWrite(`SELECT ${part.repeat(Math.floor(1_048_576 / part.length))}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
