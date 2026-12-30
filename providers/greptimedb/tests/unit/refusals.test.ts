/** What each refusal of the server, and of a proxy in front of it, is told as. */
import { expect, test } from "bun:test";
import { quotedText, refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { BASIC, PASSWORD } from "../helpers/credentials";

const FORMS = secretForms([PASSWORD, BASIC]);
const NOT_GREPTIMEDB = "The answer is not one of GreptimeDB. Check Host and Port.";

const refused = (status: number, code?: number, error = "It failed", forms: readonly string[] = FORMS) =>
  refusalOf({ status, body: code === undefined ? undefined : { code, error, execution_time_ms: 0 } }, forms);

test.each([
  [401, 7002, "authentication", "The server refused the user name or the password."],
  [401, undefined, "authentication", "The server refused the user name or the password."],
  [401, 1004, "authentication", "The server refused the user name or the password."],
  [400, 7000, "authentication", "The server refused the user name or the password."],
  [403, 7006, "permission", "The server does not allow this for the user of the connection: It failed."],
  [400, 7005, "permission", "The server does not allow this for the user of the connection: It failed."],
  [403, undefined, "permission", "The server does not allow this for the user of the connection."],
  [
    400,
    4004,
    "query",
    "The server has no database of this name. A name with a hyphen is written with its catalog, greptime-my-db.",
  ],
  [400, 4001, "query", "It failed."],
  [400, 3000, "query", "It failed."],
  [408, undefined, "timeout", "The server ended the statement at its own time limit."],
  [504, undefined, "timeout", "The server ended the statement at its own time limit."],
  [500, 1008, "timeout", "The server ended the statement at its own time limit."],
  [413, undefined, "query", "The server takes no request of this size."],
  [429, 6001, "database", "The server has no room for this statement now: It failed."],
  [400, 6001, "database", "The server has no room for this statement now: It failed."],
  [503, 1003, "database", "A part of the server does not answer: It failed."],
  [500, 4009, "database", "A part of the server does not answer: It failed."],
  [500, 1003, "database", "It failed."],
  [502, undefined, "database", "The server failed without a word."],
  [404, undefined, "connection", NOT_GREPTIMEDB],
  [404, 4001, "query", "It failed."],
  [418, undefined, "connection", "The server answered HTTP 418. Check Host and Port."],
] as const)("status %p and code %p", (status, code, kind, message) => {
  expect(refused(status, code)).toMatchObject({ kind, message });
});

test("a server that asks for a sign-in is told apart from one that refuses it", () => {
  expect(refused(401, 7003, "blank username", []).message).toBe("The server asks for a user name and a password.");
});

test("a failure without a reason names what ends that way", () => {
  expect(refused(500, 1003, "Internal error: 1003")).toMatchObject({
    kind: "query",
    message:
      "The server failed and gives no reason. A result with an INTERVAL of days or months ends this way: cast it to STRING.",
  });
  expect(refused(500, 1003, " ").message).toBe("The server failed without a word.");
});

test("the server's words hold no form of the password and are shown up to a bound", () => {
  for (const form of [PASSWORD, BASIC]) {
    const { message } = refused(400, 1004, `Wrong near ${form} here`);
    expect(message).not.toContain(form);
    expect(message).toBe("(the server's text was withheld because it contained the configured credential).");
  }
  expect(refused(400, 1004, "a ".repeat(5_000)).message.length).toBeLessThan(2_010);
  expect(quotedText("a".repeat(70_000), FORMS)).toBe("(the server's text is longer than 64 KiB and is not shown)");
});

test("the place of a fault is read from the words", () => {
  expect(refused(400, 2000, "sql parser error: Expected: end, found: x at Line: 3, Column: 14").facts.place).toEqual([
    3, 14,
  ]);
  expect(refused(400, 2000, "sql parser error at Line 3").facts.place).toBeUndefined();
});
