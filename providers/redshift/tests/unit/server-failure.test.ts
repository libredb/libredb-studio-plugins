/** What the server's refusals become: their kind, their words and the place of the fault. */
import { describe, expect, test } from "bun:test";
import { MalformedError } from "../../src/errors";
import { positionIn, quoted, readReport, serverFailure, wordsOf } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { failure } from "../helpers/messages";

const forms = secretForms(["pass-of-alice"]);

function read(code: string, text: string, more: Record<string, string> = {}, statement = "SELECT x", asked = false) {
  const { kind, message, facts } = serverFailure(readReport(failure(code, text, more).subarray(5)), {
    forms,
    statement,
    asked,
  });
  return { kind, message, ...facts };
}

describe("a refused statement", () => {
  test("carries the server's words, its detail, its hint, its code and its place", () => {
    expect(read("42703", 'column "x" does not exist', { D: "There is none.", H: "Try y.", P: "8" })).toEqual({
      kind: "query",
      message: 'column "x" does not exist\nThere is none.\nTry y.',
      sqlState: "42703",
      position: 8,
    });
  });

  test.each([
    ["42501", "permission denied for relation t", "permission"],
    ["57P01", "terminating connection due to administrator command", "connection"],
    ["08006", "connection failure", "connection"],
    ["53300", "too many connections", "connection"],
    ["25006", "transaction is read-only", "query"],
    ["XX000", "Assert", "query"],
    ["", "no code", "query"],
  ])("with the code %p and the words %p is of the kind %s", (code, text, kind) => {
    expect(read(code, text)).toMatchObject({ kind, message: text });
  });

  test("that was stopped is cancelled where Studio asked for it, and a time limit of the server's where not", () => {
    for (const [code, text] of [
      ["57014", "canceling statement due to statement timeout"],
      ["XX000", "Query (168) cancelled on user's request"],
      ["XX000", "Query (168) canceled on user's request"],
    ] as const) {
      expect(read(code, text, {}, "x", true)).toMatchObject({ kind: "cancelled" });
      expect(read(code, text)).toMatchObject({ kind: "timeout" });
    }
  });

  test("without a word of the server says so", () => {
    expect(read("42601", "").message).toBe("The server refused the statement and gave no reason.");
  });
});

test("a place counts characters, and one past the text is none", () => {
  expect(positionIn("SELECT '\u{1f600}', x", 13)).toBe(14);
  expect(positionIn("SELECT x", 8)).toBe(8);
  expect(positionIn("SELECT x", 9)).toBe(9);
  expect(positionIn("SELECT x", 10)).toBeUndefined();
  expect(read("42601", "x", { P: "-1" })).not.toHaveProperty("position");
  expect(read("42601", "x", { P: "99999999999999" })).not.toHaveProperty("position");
});

test("the server's words are bounded, cleaned of controls, and withheld where they hold the password", () => {
  expect(quoted("a\u0007b\r\nc\td", forms)).toBe("ab\nc\td");
  expect(quoted("x".repeat(5_000), forms)).toBe(`${"x".repeat(4_000)}...`);
  expect(quoted("x".repeat(70_000), forms)).toContain("longer than 64 KiB");
  expect(read("42601", `bad pass-of-alice`).message).toContain("withheld");
  const long = readReport(failure("42601", "x".repeat(70_000), { H: "short" }).subarray(5));
  expect(wordsOf(long, forms)).toEndWith("\nshort");
});

test("a report whose fields do not end is not the protocol", () => {
  const whole = failure("42601", "x").subarray(5);
  expect(() => readReport(whole.subarray(0, -1))).toThrow(MalformedError);
  expect(() => readReport(whole.subarray(0, -2))).toThrow(MalformedError);
  expect(() => readReport(Buffer.concat([whole, Buffer.of(1)]))).toThrow(MalformedError);
  expect(() => readReport(Buffer.alloc(0))).toThrow(MalformedError);
});
