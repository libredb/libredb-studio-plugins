/** What is never sent, whatever the connection's mode is. */
import { expect, test } from "bun:test";
import { HanaError } from "../../src/errors";
import { checkStatement, STATEMENT_MAX_BYTES } from "../../src/statement";

const refusal = (statement: string): string | undefined => {
  try {
    checkStatement(statement);
    return undefined;
  } catch (error) {
    if (error instanceof HanaError && error.kind === "refused-before-send") return error.message;
    throw error;
  }
};

test("a text that is too long, holds a NUL or no statement, or signs in as somebody else is refused", () => {
  expect(refusal(`SELECT '${"é".repeat(STATEMENT_MAX_BYTES / 2)}'`)).toBe(
    "The statement is longer than 4 MiB. Nothing was sent.",
  );
  expect(refusal("SELECT 1 FROM DUMMY\0 DELETE FROM T")).toStartWith("The statement holds a NUL character");
  for (const text of ["", " \n", "-- only this", "/* and this */ ", ";", " ; "]) {
    expect([text, refusal(text)]).toEqual([text, "There is no statement in this text. Nothing was sent."]);
  }
  for (const text of ["CONNECT A PASSWORD b", "/**/connect A", "--x\rCONNECT A"]) {
    expect([text, refusal(text)?.startsWith("CONNECT signs in")]).toEqual([text, true]);
  }
});

test("every other text is the server's to read", () => {
  for (const text of [
    "SELECT 1 FROM DUMMY",
    "CREATE TABLE CONNECT (A INTEGER)",
    "DO BEGIN END;",
    "nonsense '",
    "/* open",
  ]) {
    expect([text, refusal(text)]).toEqual([text, undefined]);
  }
});
