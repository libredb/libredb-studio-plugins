/** What the server's words become: a kind by the number in them, and a sentence without what they repeat. */
import { describe, expect, test } from "bun:test";
import { isRefusal, IrisError, toThrown } from "../../src/errors";
import { failureOf, quotedText, refusalOf } from "../../src/refusals";
import errors from "../fixtures/errors.json" with { type: "json" };
import { PASSWORD } from "../helpers/credentials";

const SECRETS = [PASSWORD];
const sql = (code: number, message: string) =>
  failureOf({ words: `ERROR #5540: SQLCODE: ${code} Message:  ${message}`, number: 5_540 }, SECRETS);

describe("an error of a statement", () => {
  test("keeps the server's sentence and its number", () => {
    const error = sql(-30, "Table 'T.X' not found. ");
    expect(error).toMatchObject({ kind: "query", facts: { code: -30 } });
    expect(error.message).toBe("Table 'T.X' not found (SQLCODE -30).");
    expect(isRefusal(error)).toBe(true);
  });

  test.each(errors)("$code is a failure of the kind $kind, in the words of the server", ({ code, kind, words }) => {
    const number = Number(/#(\d+)/.exec(words)?.[1]);
    const error = failureOf({ words, number }, SECRETS);
    expect(error).toMatchObject({ kind, facts: { code } });
    expect(error.message).toContain(words.slice(words.indexOf(": ") + 2).replace(/^SQLCODE: -\d+ Message: {2}/, ""));
    expect(error.message).not.toContain("ERROR #");
  });

  test("a database that may not be written says so first", () => {
    expect(sql(-105, "failed <PROTECT>x+1^y")).toMatchObject({
      kind: "permission",
      message: "The account has no right to write in this database. failed <PROTECT>x+1^y (SQLCODE -105).",
    });
  });

  test("a statement that was ended is one in each of the server's forms", () => {
    const ended = { kind: "cancelled", facts: { interrupted: true } };
    expect(sql(-456, "Cancelled")).toMatchObject(ended);
    for (const code of [-400, -415]) expect(sql(code, "Fatal <EXTERNAL INTERRUPT>x")).toMatchObject(ended);
    // Here it was ended while its answer was written, so it may be told as carried out.
    expect(failureOf({ words: "ERROR #5002: <EXTERNAL INTERRUPT>x", number: 5_002 }, SECRETS)).toMatchObject({
      kind: "cancelled",
      facts: { interrupted: true, answering: true },
    });
    for (const code of [-400, -415]) expect(sql(code, "Fatal error").kind).toBe("query");
  });

  test("one of the API's own has its number, and one it cannot write is told", () => {
    const own = (words: string) => failureOf({ words, number: 5_002 }, SECRETS);
    expect(own("ERROR #5002: something")).toMatchObject({
      message: "something.",
      facts: { code: 5_002, answering: true },
    });
    for (const at of ["VECTOR", "ILLEGAL VALUE"]) {
      expect(own(`ERROR #5002: ObjectScript error: <${at}>x`).facts).toMatchObject({
        unwritable: true,
        answering: true,
      });
    }
    expect(failureOf({ words: "", number: undefined }, SECRETS)).toMatchObject({
      message: "The server refused the statement without a word.",
      facts: { code: 0 },
    });
  });
});

describe("an error that quotes a value", () => {
  const field = (name: string, value: string) => `Field '${name}' (value '${value}') failed`;
  const inRow = (fields: string) => `Constraint 'C', Field(s) ${fields}; failed`;

  test.each([-104, -105])("%d names the column without it", (code) => {
    const shown = (words: string) => sql(code, words).message;
    for (const value of ["9999", "", "o'hara", "a') failed", "two\nlines", 'say "x"', "z".repeat(40_000)]) {
      expect(shown(field("T.X.a", value))).toBe(`Field 'T.X.a' failed (SQLCODE ${code}).`);
    }
    expect(shown(`${field("T.X.a", "1")}\r\n${field("T.X.b", "two words")}`)).toBe(
      `Field 'T.X.a' failed\r\nField 'T.X.b' failed (SQLCODE ${code}).`,
    );
    // Where one of the values ends cannot be told here, so all between the first and the last is left out.
    expect(shown(`${field("T.X.a", "o'hara")}\r\n${field("T.X.b", "2")}`)).toBe(
      `Field 'T.X.a' failed (SQLCODE ${code}).`,
    );
  });

  test.each([-119, -120])("%d names the columns without them", (code) => {
    const shown = (fields: string) => sql(code, inRow(fields)).message;
    const told = (names: string) => `Constraint 'C', Field(s) ${names}; failed (SQLCODE ${code}).`;
    for (const value of ["1", "-1.5", "", '"o\'hara"', '"say ""x"""', '"a"", n=5; failed"', '"two\nlines"']) {
      expect(shown(`mail=${value}`)).toBe(told("mail"));
      expect(shown(`mail=${value},n=7`)).toBe(told("mail, n"));
    }
    // A name with the sign of a value in it, and a value in no known form: what is behind the first sign goes.
    for (const fields of ['a=b="p=q"', "a=$lb(1,2)", 'a="open']) expect(shown(fields)).toBe(told("a"));
    expect(shown(`mail="${"z".repeat(40_000)}"`)).toBe(told("mail"));
    // Such a value may hold the words that stand behind the last one.
    expect(shown('a=b="x; failed y"')).toBe(told("a"));
  });

  test("the place of a row that could not be written is named without its key", () => {
    const shown = (place: string) => sql(-415, `x <PROTECT>y+1^Z.1 ^Z.D${place},/db/`).message;
    for (const place of ["(1)", '("a key")', '("a ("" b)",2)']) {
      expect(shown(place)).toBe(
        "The account has no right to write in this database. x <PROTECT>y+1^Z.1 ^Z.D,/db/ (SQLCODE -415).",
      );
    }
    expect(shown('("open')).toEndWith("^Z.D (SQLCODE -415).");
    expect(shown("")).toContain("^Z.D,/db/");
  });

  test.each([-104, -119, -415])("%d is not looked through where it is too long to be quoted", (code) => {
    const { message } = sql(code, `Field(s) a=${'"'.repeat(2_000_000)}`);
    expect(message).toStartWith("(the server's text is longer than 64 KiB");
  });

  test("keeps the words of any other error, and of one of these without a value", () => {
    expect(sql(-1, field("a", "1")).message).toContain("(value '1')");
    for (const code of [-104, -119]) expect(sql(code, "No field").message).toBe(`No field (SQLCODE ${code}).`);
  });
});

test("the mark of a run is taken out of a sentence that quotes it, and no other comment", () => {
  const mark = "studio-0123456789abcdef-1";
  expect(sql(-1, `x ^ SELECT 1 + /*#TAG  ${mark}  */ /*#OPTIONS {} */`).message).toBe(
    "x ^ SELECT 1 +  /*#OPTIONS {} */ (SQLCODE -1).",
  );
  expect(sql(-3, `x ^SELECT 'a\n/*#TAG ${mark} */`).message).toBe("x ^SELECT 'a (SQLCODE -3).");
  expect(sql(-1, "x ^ /*#TAG mine */ SELECT").message).toContain("/*#TAG mine */");
});

describe("a text of the server", () => {
  test("is withheld where it holds the password, and not shown where it is too long to look through", () => {
    expect(sql(-1, `near ${PASSWORD}`).message).not.toContain(PASSWORD);
    expect(sql(-1, `near ${PASSWORD}`).message).toStartWith("(the server's text was withheld");
    expect(sql(-1, `near ${PASSWORD}`).message).toEndWith("(SQLCODE -1).");
    expect(quotedText("a".repeat(65_537), SECRETS)).toContain("longer than 64 KiB");
    expect(quotedText("a".repeat(65_536), SECRETS)).toHaveLength(2_000);
  });

  test("cannot hide a part of the password at the end of what is quoted", () => {
    const text = quotedText(`${"a".repeat(1_995)}${PASSWORD}`, SECRETS);
    expect(text).not.toContain(PASSWORD.slice(0, 5));
  });
});

test("an answer with a status is told by it, and by the API's own words before it", () => {
  const at = (status: number, words?: string) =>
    refusalOf({ status, errors: words === undefined ? undefined : [{ words, number: 1 }], atRoot: false }, SECRETS);
  expect(at(500, "ERROR #1: x")).toMatchObject({ kind: "query", message: "x." });
  expect(at(401, "ERROR #1: x").kind).toBe("authentication");
  expect(at(504).facts).toEqual({ unsettled: true, waitedOut: true });
  expect(at(503).facts).toEqual({ unsettled: true });
  // A success that is no answer, and a wait for the request that ended, say nothing of a statement that was sent.
  for (const status of [202, 204, 408])
    expect(at(status)).toMatchObject({ kind: "connection", facts: { unsettled: true } });
  for (const status of [400, 413, 418]) expect(at(status).facts.unsettled).not.toBe(true);
});

test("a failure leaves as the SDK's error of its kind, and another error as itself", () => {
  const own = new IrisError("refused-before-send", "No.");
  const thrown = toThrown(own) as Error;
  expect(thrown).not.toBe(own);
  expect(thrown.message).toBe("No.");
  expect(thrown.cause).toBe(own);
  const other = new TypeError("x");
  expect(toThrown(other)).toBe(other);
});
