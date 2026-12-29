/** What each answer with a code is told as, and what of the server's words a sentence repeats. */
import { describe, expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { secretForms } from "../../src/server-text";
import { TdengineError, toThrown, unsettled } from "../../src/errors";
import { readFailureOf, refusalOf } from "../../src/refusals";
import { captured, refusals, VERSIONS } from "../helpers/captures";
import { PASSWORD, SIGN_IN } from "../helpers/credentials";
import { refusalOf as thrownAs } from "../helpers/served";

const FORMS = secretForms([PASSWORD]);

test.each([
  [557, "cancelled", "Somebody ended the statement on the server."],
  [537, "query", "This statement is longer than the server takes."],
  [771, "permission", "words (code 771)"],
  [9796, "permission", "This user may not read it, or it does not exist."],
  [9953, "permission", "words (code 9953)"],
  [9750, "query", "No database is chosen. Write database.table, or set Database in the connection."],
  [65_533, "permission", "The server's settings refuse this statement (rejectQuerySqlRegex)."],
  [855, "authentication", "The server refused the user name or the password."],
  [1, "query", "words (code 1)"],
])("the code %i is a failure of the kind %s", (code, kind, message) => {
  expect(refusalOf({ code, message: "words" }, FORMS)).toMatchObject({ kind, message, code });
});

test.each(VERSIONS)("TDengine %s's word on a wrong statement is shown as it is", (version) => {
  const { code, message } = captured(version, "selec 1").head as { code: number; message: string };
  expect(refusalOf({ code, message }, FORMS).message).toBe('syntax error near "selec 1" (code 9728)');
});

test.each(VERSIONS)(
  "every refusal captured of TDengine %s is a failure of the statement in words of one line",
  (version) => {
    const answers = refusals(version);
    expect(answers.length).toBeGreaterThan(15);
    for (const answer of answers) {
      const { kind, message } = refusalOf(answer, FORMS);
      expect(["query", "permission"]).toContain(kind);
      expect(message).not.toMatch(/withheld|without a word|\n/);
      // One the package has no words for keeps the server's, with the code to look it up by.
      if (!message.endsWith(".")) expect(message).toEndWith(` (code ${answer.code})`);
    }
  },
);

describe("a text of the server", () => {
  const words = (message: string): string => refusalOf({ code: 1, message }, FORMS).message;

  test("that holds the password is withheld", () => {
    for (const form of [PASSWORD, JSON.stringify(PASSWORD), btoa(`root:${PASSWORD}`)]) {
      expect(words(`near ${form}`)).toStartWith("(the server's text was withheld");
    }
  });

  test("is bounded and is one line", () => {
    expect(words("x".repeat(5_000))).toBe(`${"x".repeat(2_000)} (code 1)`);
    // The password behind the bound is not let through by the cut.
    expect(words(`${"x".repeat(1_995)}${PASSWORD}`)).toStartWith("(the server's text was withheld");
    expect(words("x".repeat(65_537))).toBe("(the server's text is longer than 64 KiB and is not shown) (code 1)");
    expect(words("a\nb\u202ec")).toBe("a\\u000ab\\u202ec (code 1)");
    expect(words("")).toBe("The server refused it without a word (code 1)");
  });

  test.each(["\\", '"', "\\u005c", "\0", "e", "\n"])("of 64 KiB of %j is read within a second", (part) => {
    const started = performance.now();
    words(part.repeat(Math.floor(65_536 / part.length)));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

test("a result that ends before its last row says so, and one that was ended says that", () => {
  expect(readFailureOf({ code: 1, message: "words" }, FORMS)).toMatchObject({
    kind: "connection",
    message: "The server could not read the result to its end, so the rows shown are not all: words (code 1)",
  });
  expect(readFailureOf({ code: 557, message: "Query killed" }, FORMS).kind).toBe("cancelled");
});

test("a failure leaves as the contract's own, and what is not the package's as itself", async () => {
  const own = new TdengineError("query", "words", 9728);
  expect(await thrownAs(Promise.reject(toThrown(own) as Error))).toEqual({ kind: "query", message: "words" });
  expect((toThrown(own) as Error).cause).toBe(own);
  const unsent = toThrown(new TdengineError("refused-before-send", "no")) as Error;
  expect(await thrownAs(Promise.reject(unsent))).toEqual({
    kind: "refused-before-send",
    outcome: "not-sent",
    message: "no",
  });
  const other = new RangeError("a defect");
  expect(toThrown(other)).toBe(other);
  expect(unsettled(own).message).toStartWith("words The statement may have been carried out.");
});

test("Test Connection warns of the delivered password and of a version nobody tested", () => {
  const ids = (user: string, password: string, version?: string) =>
    cautionsOf({ user, password }, version).map(({ id }) => id);
  const { user, password } = SIGN_IN;
  expect(ids("root", "taosdata", "3.4.4.2")).toEqual(["default-password"]);
  expect(ids("root", password, "3.4.4.2")).toEqual([]);
  expect(ids(user, "taosdata", "3.3.8.8")).toEqual([]);
  for (const version of ["3.3.8.8", "3.3.9.0", "3.4.0.0"]) expect(ids(user, password, version)).toEqual([]);
  for (const version of [undefined, "2.6.0.0", "3.3.8.7", "3.0.0.0", "3.5.0.0", "4.0.0.0"]) {
    expect(ids(user, password, version)).toEqual(["version-not-tested"]);
  }
});
