/** What the server says of a refusal, as the package's failure: its kind, its words and its place in the statement. */
import { describe, expect, test } from "bun:test";
import { charsetOf } from "../../src/charset";
import type { CubridError } from "../../src/errors";
import { quoted, SERVER_TEXT_MAX_CHARACTERS, SERVER_TEXT_READ_BYTES, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import FAULTS_11_2 from "../fixtures/faults-11.2.json";
import FAULTS_11_4 from "../fixtures/faults-11.4.json";

const PASSWORD = "pass-of-alice";
const forms = secretForms([PASSWORD]);
const failure = (
  code: number,
  words: string | Buffer,
  positionIn?: (words: string) => number | undefined,
): CubridError =>
  serverFailure({ code, words: Buffer.from(words as string) }, { forms, charset: charsetOf("utf-8"), positionIn });

describe("the kind", () => {
  test("is a right where the server says so, by its code or by its words", () => {
    const refused = "Semantic: before ' '\nSELECT is not authorized on class.";
    expect([failure(-494, refused), failure(-493, refused), failure(-581, "x")].map(({ kind }) => kind)).toEqual([
      "permission",
      "permission",
      "permission",
    ]);
    // The same words in another error are a value of the user's.
    expect(failure(-670, "Operation would have caused a unique violation: 'not authorized'").kind).toBe("query");
  });

  test("is an interruption, or the statement's own fault with the server's code", () => {
    expect(failure(-4, "Has been interrupted.")).toMatchObject({ kind: "cancelled", facts: { engineCode: "-4" } });
    expect(failure(-72, "aborted")).toMatchObject({ kind: "query", message: "aborted", facts: { engineCode: "-72" } });
  });
});

test("each refusal of a real server is shown in the server's own words, with its code and its kind", () => {
  for (const { code, words, kind } of [...FAULTS_11_4, ...FAULTS_11_2]) {
    expect(failure(code, words)).toMatchObject({ kind, message: words, facts: { engineCode: String(code) } });
  }
  const refused = FAULTS_11_4.filter(({ kind }) => kind === "permission").map(({ statement }) => statement);
  expect(refused).toEqual([
    "SELECT * FROM shop.orders",
    "DELETE FROM shop.customer",
    "DROP TABLE shop.customer",
    "CREATE USER another",
  ]);
});

test("the place is what the words come to, and is left out where they place nothing", () => {
  expect(failure(-493, "here", () => 7).facts.position).toBe(7);
  expect(failure(-493, "here", () => undefined).facts).toEqual({ engineCode: "-493" });
});

describe("the words", () => {
  test("hold no password and no control character, are cut at 4,000 characters, and are never empty", () => {
    expect(failure(-1, `for ${PASSWORD}`).message).not.toContain(PASSWORD);
    expect(failure(-1, "a\u0007b\u007f\nc").message).toBe("ab\nc");
    expect(failure(-1, "x".repeat(5_000)).message).toHaveLength(SERVER_TEXT_MAX_CHARACTERS + 3);
    expect(failure(-7, "").message).toBe("CUBRID refused this with error -7 and gave no reason.");
  });

  test("are left out where they are longer than is searched for the password, whatever they hold", () => {
    const words = `${"x".repeat(SERVER_TEXT_READ_BYTES)}${PASSWORD}`;
    const leftOut = "(the server's text was left out because it is longer than 64 KiB)";
    expect(failure(-493, words).message).toBe(leftOut);
    expect(quoted(words, forms)).toBe(leftOut);
  });

  test("are read in the encoding of the connection", () => {
    const words = Buffer.from([0xe9]);
    expect(serverFailure({ code: -1, words }, { forms, charset: charsetOf("iso-8859-1") }).message).toBe("é");
  });
});
