/** What the server says of a failure: its kind, its sentence without the statement in it, its place and its codes. */
import { describe, expect, test } from "bun:test";
import { Metadata } from "@grpc/grpc-js";
import { SpannerError } from "../../src/errors";
import {
  CODE,
  isDefinite,
  placedIn,
  positionOf,
  readWords,
  refusalOf,
  SENTENCES,
  type Spoken,
} from "../../src/refusals";
import { createSecrets } from "../../src/secrets";
import { secretForms } from "../../src/server-text";
import { statusDetails } from "../../src/status-details";
import { ACCESS_TOKEN } from "../helpers/credentials";

const spoken = (own: readonly string[] = [], emulator = false): Spoken => ({
  emulator,
  instance: "test-instance",
  database: "shop",
  secrets: createSecrets(own),
});
const told = (code: number, details: string, of = spoken()) => refusalOf(code, details, {}, of);

/** The place a server's words name, counted out in the statement, and the character that stands there. */
function pointed(statement: string, details: string): { readonly position: number | undefined; readonly at: string } {
  const placed = placedIn(told(3, details), statement) as SpannerError;
  const { position } = placed.facts;
  return { position, at: position === undefined ? "" : statement.slice(position - 1, position + 3) };
}

describe("the place of a fault", () => {
  test.each([
    ["ASCII", "SELECT 'a', nope", "Unrecognized name: nope [at 1:13]\nSELECT 'a', nope\n            ^"],
    ["letters of two bytes", "SELECT '\u0131\u011f\u00fc\u015f', nope", "Unrecognized name: nope [at 1:16]\nSELECT"],
    ["a character outside the BMP", "SELECT '\u{1f600}', nope", "Unrecognized name: nope [at 1:13]\nSELECT"],
    ["a tab", "SELECT\t'a',\tnope", "Unrecognized name: nope [at 1:17]\nSELECT  'a',    nope"],
    ["a line that ends in both", "SELECT\r\n nope", "Unrecognized name: nope [at 2:2]\n nope\n ^"],
    ["a line that ends in a carriage return", "SELECT\r nope", "Unrecognized name: nope [at 2:2]\n nope\n ^"],
    ["a comment before it", "-- x\nSELECT nope", "Unrecognized name: nope [at 2:8]\nSELECT nope\n       ^"],
  ])("is counted out in the statement: %s", (_what, statement, details) => {
    expect(pointed(statement, details)).toEqual({ position: statement.indexOf("nope") + 1, at: "nope" });
    expect(told(3, details).message).toBe("Unrecognized name: nope.");
  });

  test("may be behind the last character", () => {
    expect(pointed("-- x", "Syntax error: Unexpected end of statement [at 1:5]\n-- x\n    ^").position).toBe(5);
    expect(pointed("", "Syntax error: Unexpected end of statement [at 1:1]\n\n^").position).toBe(1);
  });

  test("that the statement does not have is left out", () => {
    expect(positionOf("SELECT 1", { line: 2, column: 1 })).toBeUndefined();
    expect(positionOf("SELECT 1", { line: 1, column: 40 })).toBeUndefined();
    expect(positionOf("a\tb", { line: 1, column: 4 })).toBeUndefined();
    expect(positionOf("a\nb", { line: 1, column: 3 })).toBeUndefined();
  });

  test("of a change of the schema is read too, and what it repeats of the statement is left out", () => {
    const details =
      "Error parsing Spanner DDL statement: CREATE TABLE t (secret-text : Syntax error on line 1, column 27: Expecting ')'";
    expect(readWords(details)).toEqual({
      words: "Error parsing Spanner DDL statement: Syntax error on line 1, column 27: Expecting ')'",
      place: { line: 1, column: 27 },
    });
    expect(told(3, details).message).not.toContain("secret-text");
  });
});

describe("a status", () => {
  test.each([
    [CODE.INVALID_ARGUMENT, '[ERROR] column "nope" does not exist', "query", 'column "nope" does not exist.'],
    [CODE.OUT_OF_RANGE, "division by zero: 1 / 0", "query", "division by zero: 1 / 0."],
    [CODE.ALREADY_EXISTS, "Row [1] in table T already exists", "query", "Row [1] in table T already exists."],
    [CODE.FAILED_PRECONDITION, "", "query", "Spanner gave no reason."],
    [CODE.NOT_FOUND, "Instance not found: projects/x/instances/y", "connection", SENTENCES.noInstance("test-instance")],
    [CODE.NOT_FOUND, "Database not found: projects/x", "connection", SENTENCES.noDatabase("shop")],
    [CODE.NOT_FOUND, "Session not found: projects/x", "connection", SENTENCES.noSession],
    [CODE.NOT_FOUND, "Table not found: T", "query", "Table not found: T."],
    [CODE.PERMISSION_DENIED, "Denied", "permission", "Denied."],
    [CODE.UNAUTHENTICATED, "Anything", "authentication", SENTENCES.token],
    [CODE.DEADLINE_EXCEEDED, "Deadline exceeded after 3s", "timeout", SENTENCES.time],
    [CODE.CANCELLED, "Cancelled on client", "cancelled", SENTENCES.ended],
    [CODE.RESOURCE_EXHAUSTED, "Received message larger than max (5 vs 4)", "byte-budget-refusal", SENTENCES.largePart],
    [CODE.RESOURCE_EXHAUSTED, "Bandwidth exhausted or memory limit exceeded", "connection", SENTENCES.pings],
    [CODE.RESOURCE_EXHAUSTED, "Quota exceeded", "query", "Quota exceeded."],
    [
      CODE.UNAVAILABLE,
      "No connection established. ECONNREFUSED 1.2.3.4:443",
      "connection",
      "Spanner could not be reached (ECONNREFUSED).",
    ],
    [CODE.UNAVAILABLE, "unable to verify the first certificate", "connection", SENTENCES.certificate],
    [CODE.UNAVAILABLE, "Connection dropped", "connection", "Spanner could not be reached."],
    [CODE.INTERNAL, "", "connection", SENTENCES.internal],
    [CODE.UNKNOWN, "odd", "connection", `${SENTENCES.internal} odd.`],
  ] as const)("%i %s is %s", (code, details, kind, message) => {
    const error = told(code, details);
    expect({ kind: error.kind, message: error.message, code: error.facts.code }).toEqual({ kind, message, code });
  });

  test("of an emulator that is not there names the emulator", () => {
    expect(told(14, "ENOTFOUND x", spoken([], true)).message).toBe("The emulator could not be reached (ENOTFOUND).");
  });

  test("tells a refusal of the server's from the end of a connection", () => {
    const definite = Object.entries(CODE).filter(([, code]) => isDefinite(told(code, "x")));
    expect(definite.map(([name]) => name)).toEqual([
      "INVALID_ARGUMENT",
      "NOT_FOUND",
      "ALREADY_EXISTS",
      "PERMISSION_DENIED",
      "FAILED_PRECONDITION",
      "ABORTED",
      "OUT_OF_RANGE",
      "UNAUTHENTICATED",
    ]);
    expect(isDefinite(new Error("x"))).toBe(false);
  });
});

describe("the server's words", () => {
  test("carry no form of a secret on, whatever the status", () => {
    const own = 'secret/of the "connection" 0123456789';
    const of = spoken([own]);
    of.secrets.add(ACCESS_TOKEN);
    for (const form of [...secretForms([own, ACCESS_TOKEN]), JSON.stringify(own).slice(1, -1)]) {
      for (const code of [3, 5, 7, 8, 9, 11, 13, 14]) {
        const { message } = refusalOf(code, `Bad int64 value: ${form} [at 1:2]\nSELECT ${form}`, {}, of);
        expect(message).not.toContain(form);
      }
    }
  });

  test("hold no name of a session", () => {
    const name = "projects/p/instances/i/databases/d/sessions/AbC_1-2.3";
    expect(told(9, `Bad state of ${name} now`).message).toBe("Bad state of the session now.");
  });

  test("of a megabyte are short", () => {
    const started = performance.now();
    expect(told(3, "x".repeat(1_048_576)).message.length).toBeLessThan(2_100);
    expect(told(3, "[at 1:1".repeat(150_000)).message.length).toBeLessThan(2_100);
    expect(
      told(3, `Error parsing Spanner DDL statement:${" : Syntax erro".repeat(80_000)}`).message.length,
    ).toBeLessThan(2_100);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

/** A message of protobuf's: each entry one field of bytes, text or a number. */
function message(...entries: readonly (readonly [number, Buffer | string | number])[]): Buffer {
  const varint = (value: number): number[] => (value < 128 ? [value] : [(value & 127) | 128, ...varint(value >>> 7)]);
  return Buffer.concat(
    entries.map(([field, value]) => {
      if (typeof value === "number") return Buffer.from([field << 3, ...varint(value)]);
      const bytes = Buffer.from(value);
      return Buffer.concat([Buffer.from([(field << 3) | 2, ...varint(bytes.length)]), bytes]);
    }),
  );
}
const trailers = (bytes: Buffer): Metadata => {
  const metadata = new Metadata();
  metadata.set("grpc-status-details-bin", bytes);
  return metadata;
};
const detail = (type: string, value: Buffer) => [3, message([1, `type.googleapis.com/${type}`], [2, value])] as const;

describe("the details of a status", () => {
  const info = (code: string) =>
    detail(
      "google.rpc.ErrorInfo",
      message(
        [1, "SQL_ERROR"],
        [2, "spanner.googleapis.com"],
        [3, message([1, "other"], [2, "x"])],
        [3, message([1, "pg_sqlerrcode"], [2, code])],
      ),
    );

  test("name PostgreSQL's code and the time to wait", () => {
    const retry = detail("google.rpc.RetryInfo", message([1, message([1, 2], [2, 5_000_001])]));
    expect(statusDetails(trailers(message([1, 3], [2, "words"], info("42703"), retry)))).toEqual({
      sqlState: "42703",
      retryAfterMs: 2_006,
    });
    expect(refusalOf(3, "x", { sqlState: "42703" }, spoken()).facts.sqlState).toBe("42703");
  });

  test("say nothing where they are absent, of another kind, cut, or too long", () => {
    const whole = message(info("42703"));
    expect(statusDetails(undefined)).toEqual({});
    expect(statusDetails(new Metadata())).toEqual({});
    expect(statusDetails(trailers(message(detail("google.rpc.Help", message([1, "x"])))))).toEqual({});
    expect(statusDetails(trailers(message(info("not a code"))))).toEqual({});
    expect(statusDetails(trailers(whole.subarray(0, -3)))).toEqual({});
    expect(statusDetails(trailers(Buffer.concat([message([2, "x".repeat(65_536)]), whole])))).toEqual({});
  });
});
