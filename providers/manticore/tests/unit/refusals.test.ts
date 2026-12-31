/** What an answer that is an error becomes, and that the password is in none of them. */
import { describe, expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { quotedText, refusalOf } from "../../src/refusals";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";

const { secretForms } = readConnectionOptions({ connection: { host: "127.0.0.1", ...SIGN_IN } as never });
const told = (error: string, status = 500, forms = secretForms) => refusalOf({ status, error }, forms);

test.each([
  [401, "Access denied for user 'x'", "authentication", "The server refused this user or password."],
  [
    403,
    "Permission denied for user 'x'",
    "permission",
    "Permission denied for user 'x'. The right it needs is given with GRANT.",
  ],
  [400, "The plain HTTP request was sent to HTTPS port", "config", "This port takes TLS only. Choose an SSL mode."],
  [501, "/sql - unsupported endpoint", "connection", "This port does not answer as Manticore's HTTP port."],
  [413, "length out of bounds 1(2)", "query", "length out of bounds 1(2)."],
  [500, "no such table 'x'", "query", "no such table 'x'."],
  [
    500,
    "connection is read-only",
    "query",
    "connection is read-only. This port is opened for reading alone, in the server's configuration.",
  ],
  [
    500,
    "table t: attribute 'x' can not be updated (full-text field)",
    "query",
    "table t: attribute 'x' can not be updated (full-text field). Write the whole row with REPLACE INTO.",
  ],
  [
    200,
    "table t: unsupported filter type 'string' on attribute 'id'",
    "query",
    "table t: unsupported filter type 'string' on attribute 'id'. Write a number without quotes.",
  ],
  [
    500,
    "table big: no sort order defined",
    "query",
    "table big: no sort order defined. Manticore needs ASC or DESC behind each column of ORDER BY.",
  ],
  [
    500,
    "offset out of bounds (offset=5000, max_matches=1000)",
    "query",
    "offset out of bounds (offset=5000, max_matches=1000). Raise it with OPTION max_matches.",
  ],
] as const)("%i %s", (status, error, kind, message) => {
  expect(told(error, status)).toMatchObject({ kind, message, facts: { status, unsettled: false } });
});

test("a server that asks for a sign-in where none was given says so", () => {
  expect(told("Authorization header field missed", 401, []).message).toBe(
    "This server asks for a user and a password. Fill in User and Password.",
  );
});

test("a copy that failed in one of its parts leaves the parts before it", () => {
  expect(told("Chunk insert failed: x").facts.unsettled).toBe(true);
});

describe("a text of the server's", () => {
  test("holds no form of the password", () => {
    for (const form of [PASSWORD, encodeURIComponent(PASSWORD), BASIC, JSON.stringify(PASSWORD).slice(1, -1)]) {
      const { message } = told(`near '${form}' and ${form}`);
      expect(message).not.toContain(form);
      expect(message).not.toContain("Kq7+vN2");
    }
  });

  test("is cut where it is long, and not shown where it is longer than is looked through", () => {
    expect(quotedText("x".repeat(65_536), secretForms)).toHaveLength(2_000);
    expect(quotedText("x".repeat(65_537), secretForms)).toBe(
      "(the server's text is longer than 64 KiB and is not shown)",
    );
    const started = performance.now();
    for (const sign of ["\\", "%", "&", "a", "'", "+", "é"]) told(sign.repeat(65_536));
    expect(performance.now() - started).toBeLessThan(900);
  });
});
