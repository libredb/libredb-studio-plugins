/** What each answer with a code is told as, and what of the server's words a sentence repeats. */
import { describe, expect, test } from "bun:test";
import { ConnectionLostError, ExasolError, isAnswer, toThrown, withSentence } from "../../src/errors";
import { readFailureOf, refusalOf, signInRefusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import errors from "../fixtures/errors.json" with { type: "json" };
import { PASSWORD } from "../helpers/credentials";

const FORMS = secretForms([PASSWORD]);
const told = (text: string, code = "42000") => refusalOf({ code, text }, FORMS).message;
/** The server's own words in a sentence. */
const words = (text: string) => /The server said: ([\s\S]*) \(code 42000\)$/.exec(told(text))?.[1];

test.each(errors.codes)("the code $code is a failure of the kind $kind", ({ code, kind, lead }) => {
  expect(refusalOf({ code, text: "words (Session: 123)" }, FORMS)).toMatchObject({
    kind,
    code,
    message: `${lead} The server said: words (code ${code})`,
  });
});

describe("the server's words", () => {
  test.each(errors.texts)("$text is repeated without the statement's values", ({ text, shown }) => {
    expect(words(text)).toBe(shown);
  });

  test("are withheld where they hold the password", () => {
    for (const form of [PASSWORD, JSON.stringify(PASSWORD), btoa(`sys:${PASSWORD}`)]) {
      expect(words(`near ${form}`)).toStartWith("(the server's text was withheld");
      expect(words(`Value: '${form}'`)).toStartWith("(the server's text was withheld");
    }
  });

  test("are bounded and on one line", () => {
    expect(words("x".repeat(5_000))).toHaveLength(2_000);
    expect(words(`${"x".repeat(1_995)}${PASSWORD}`)).toStartWith("(the server's text was withheld");
    expect(words("x".repeat(65_537))).toBe("(the server's text is longer than 64 KiB and is not shown)");
    expect(words("a\nb\u202ec")).toBe("a\\u000ab\\u202ec");
    expect(told("")).toBe("The statement cannot be read, or it names something that is not there. (code 42000)");
  });

  test.each(["'", "Value: ", "value 1", " (Session: 1", "''", "\\", '"', 'object "', "an't "])(
    "of 64 KiB of %j are read within a second",
    (part) => {
      const started = performance.now();
      told(part.repeat(Math.floor(65_536 / part.length)));
      expect(performance.now() - started).toBeLessThan(1_000);
    },
  );
});

describe("a sign-in that is refused", () => {
  const refusal = (text: string, code = "08004", schema: string | undefined = undefined) =>
    signInRefusalOf({ code, text }, { schema, secretForms: FORMS });

  test("is told by its reason", () => {
    expect(refusal("Connection exception - authentication failed.")).toMatchObject({
      kind: "authentication",
      message: "The server refused the user name or the password.",
    });
    expect(refusal("Connection exception - schema NOPE not found.", "08004", "Nope")).toMatchObject({
      kind: "config",
      message: "The schema Nope does not exist, or this user may not see it.",
    });
    expect(refusal("Connection exception - schema A not found.")).toMatchObject({ kind: "connection" });
    expect(refusal("Only TLS connections are allowed.")).toMatchObject({
      kind: "connection",
      message: "The server refused the sign-in. The server said: Only TLS connections are allowed. (code 08004)",
    });
  });

  test("with another code is none of a statement", () => {
    expect(refusal("insufficient privileges: CREATE SESSION", "42500").kind).toBe("permission");
    expect(refusal("too many sessions", "99999").kind).toBe("connection");
  });
});

test("a result that ends before its last row says so, and one that was ended says that", () => {
  expect(readFailureOf({ code: "40004", text: "words" }, FORMS)).toMatchObject({
    kind: "connection",
    message:
      "The server could not read the result to its end, so the rows shown are not all. The server said: words (code 40004)",
  });
  expect(readFailureOf({ code: "R0003", text: "" }, FORMS).kind).toBe("cancelled");
  expect(readFailureOf({ code: "R0001", text: "" }, FORMS).kind).toBe("timeout");
  expect(readFailureOf({ code: "34000", text: "" }, FORMS).message).toStartWith("The server closed this result.");
});

describe("a failure as it leaves", () => {
  const POSITION = Symbol.for("libredb.provider-error-position");
  const positionOf = (text: string, statement: string | undefined): unknown =>
    Object.getOwnPropertyDescriptor(toThrown(refusalOf({ code: "42000", text }, []), statement) as object, POSITION)
      ?.value;

  test("names the place in the statement, counted from its start", () => {
    expect(positionOf("no [line 1, column 8]", "select x")).toBe(8);
    expect(positionOf("no [line 3, column 2]", "a\r\nbc\ndef")).toBe(8);
    expect(positionOf("no [line 4, column 1]", "a\nb")).toBeUndefined();
    expect(positionOf("no [line 1, column 80]", "a")).toBeUndefined();
    expect(positionOf("no [line 0, column 0]", "a")).toBeUndefined();
    expect(positionOf("no", "a")).toBeUndefined();
    expect(positionOf("no [line 1, column 1]", undefined)).toBeUndefined();
  });

  test("counts a sign of two units as the one character it is to the server", () => {
    const smile = "\u{1F600}";
    expect(positionOf("no [line 1, column 6]", `'${smile}${smile}' x`)).toBe(8);
    expect(positionOf("no [line 2, column 4]", `${smile}\n${smile}, x`)).toBe(8);
    expect(positionOf("no [line 1, column 2]", smile)).toBe(3);
    expect(positionOf("no [line 1, column 3]", smile)).toBeUndefined();
    expect(positionOf("no [line 1, column 5]", "ab\ncdef")).toBeUndefined();
  });

  test("names no place where the server counted in the text of a script", () => {
    const text = '"object NOPE not found [line 1, column 3]" caught in script "S"."A" at line 1';
    expect(refusalOf({ code: "43000", text }, []).place).toBeUndefined();
  });

  test("keeps what it is with a sentence more", () => {
    const more = withSentence(new ExasolError("query", "One.", "22012", { line: 1, column: 2 }), "Two.");
    expect(more).toMatchObject({ kind: "query", message: "One. Two.", code: "22012", place: { line: 1, column: 2 } });
  });

  test("is itself where it is not the package's", () => {
    const defect = new TypeError("a defect");
    expect(toThrown(defect)).toBe(defect);
  });
});

test("only the server's word on a statement leaves its session open", () => {
  expect(isAnswer(new ExasolError("query", "a", "42000"))).toBe(true);
  expect(isAnswer(new ExasolError("connection", "a", "R0004"))).toBe(false);
  expect(isAnswer(new ConnectionLostError())).toBe(false);
  expect(isAnswer(new Error("a"))).toBe(false);
});
