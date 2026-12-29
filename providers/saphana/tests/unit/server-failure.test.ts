/** What the server says of a refusal, as the package's failure: its kind, its words and its place in the statement. */
import { describe, expect, test } from "bun:test";
import { type HanaError, PASSWORD_CHANGE_NEEDED, READ_ONLY_REFUSED } from "../../src/errors";
import {
  quoted,
  readServerError,
  SERVER_TEXT_MAX_CHARACTERS,
  SERVER_TEXT_READ_BYTES,
  serverFailure,
} from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { errorPart, type WireError } from "../helpers/wire";

const PASSWORD = "pass-of-alice";
const forms = secretForms([PASSWORD]);

function failure(error: WireError, statement?: string, readOnly = false): HanaError {
  return serverFailure(readServerError({ attributes: 0, ...errorPart(error) }), { forms, statement, readOnly });
}

describe("the kind", () => {
  test("follows the code, and every code without a kind of its own is the statement's fault", () => {
    const kinds = {
      414: "authentication",
      258: "permission",
      139: "cancelled",
      613: "timeout",
      129: "query",
      131: "query",
      301: "query",
    };
    for (const [code, kind] of Object.entries(kinds)) {
      expect([code, failure({ code: Number(code), message: "words" })]).toMatchObject([
        code,
        { kind, facts: { engineCode: code } },
      ]);
    }
    expect(failure({ code: 414, message: "x" }).message).toBe(PASSWORD_CHANGE_NEEDED);
  });

  test("is a right where a read-only connection was asked to write, by the server's words for it alone", () => {
    const message =
      "transaction rolled back by an internal error: cannot change current transaction's access mode from read-only to update transaction";
    expect(failure({ code: 129, message }, "x", true)).toMatchObject({
      kind: "permission",
      message: READ_ONLY_REFUSED,
    });
    expect(failure({ code: 129, message }, "x").kind).toBe("query");
    expect(failure({ code: 129, message: "another cause" }, "x", true).kind).toBe("query");
  });

  test("comes with the SQLSTATE where the server states one", () => {
    expect(failure({ code: 301, message: "x", sqlState: "23000" }).facts.sqlState).toBe("23000");
  });
});

describe("the place", () => {
  const statement = "SELECT NOPE FROM DUMMY";
  const at = (code: number, pos: number, stated = pos, text = statement) =>
    failure({ code, message: `sql: line 1 col ${pos} (at pos ${pos})`, position: stated }, text).facts.position;

  test("counts from 1: the server's from 0, but for a syntax error", () => {
    expect([at(260, 7), at(257, 8), at(260, 0)]).toEqual([8, 8, 1]);
  });

  test("is left out where the server's two numbers differ, where it is outside the text, and without a text", () => {
    expect([at(260, 7, 6), at(260, 22), at(257, 0), at(260, 5, 5, "")]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(failure({ code: 260, message: "x: line 1 col 8 (at pos 7)", position: 7 }).facts.position).toBeUndefined();
    expect(failure({ code: 301, message: "unique constraint", position: 7 }, statement).facts.position).toBeUndefined();
  });
});

describe("the words", () => {
  test("hold no password and no control character, are cut at 4,000 characters, and are never empty", () => {
    expect(failure({ code: 1, message: `for ${PASSWORD}` }).message).not.toContain(PASSWORD);
    expect(failure({ code: 1, message: "a\u0007b\u007f\nc" }).message).toBe("ab\nc");
    expect(failure({ code: 1, message: "x".repeat(5_000) }).message).toHaveLength(SERVER_TEXT_MAX_CHARACTERS + 3);
    expect(failure({ code: 7, message: "" }).message).toBe(
      "SAP HANA refused the statement with error 7 and gave no reason.",
    );
  });

  test("are left out where they are longer than is searched for the password, whatever they hold", () => {
    const message = `${"x".repeat(SERVER_TEXT_READ_BYTES)}${PASSWORD}`;
    expect(failure({ code: 257, message }).message).toBe(
      "SAP HANA refused the statement with error 257. Its message is longer than Studio reads.",
    );
    expect(quoted(message, forms)).toBe("(the server's text was left out because it is longer than 64 KiB)");
  });

  test("are read as CESU-8", () => {
    expect(failure({ code: 1, message: Buffer.from("eda0bdedb880", "hex") }).message).toBe("😀");
  });
});
