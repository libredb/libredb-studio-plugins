/** What each status and error of a statement is told as, and that no text with a secret in it is. */
import { describe, expect, test } from "bun:test";
import { egressLookupSource } from "../../src/egress";
import { SurrealdbError } from "../../src/errors";
import { callFailure, quotedText, statementFailure, Unsent } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { refusingEgress } from "../helpers/egress";

const SECRET = "s3cret-Pass";
const BASIC = Buffer.from(`reader:${SECRET}`).toString("base64");
const FORMS = secretForms([SECRET, BASIC]);

const status = (code: number, details: string) => Object.assign(new Error(details), { code, details });
const failure = (error: unknown, over: Partial<Parameters<typeof callFailure>[1]> = {}) =>
  callFailure(error, { ended: undefined, closed: false, token: false, secretForms: FORMS, ...over }) as SurrealdbError;

describe("a status", () => {
  test.each<[string, number, string, string, string]>([
    [
      "a wrong sign-in",
      16,
      "Received HTTP status code 401",
      "authentication",
      "Check that Sign-in names the level the user is defined at.",
    ],
    [
      "no sign-in",
      7,
      "Anonymous access not allowed: Not enough permissions",
      "authentication",
      "The server asks for a user name and a password.",
    ],
    ["a missing permission", 7, "Method not allowed", "permission", "Method not allowed."],
    ["another service", 12, "Received HTTP status code 404", "connection", "The package needs SurrealDB 3.3 or later"],
    [
      "a text too long",
      11,
      "Error, decoded message length too large: found 5000000 bytes",
      "query",
      "longer than the server takes",
    ],
    ["another range", 11, "out of it", "database", "out of it."],
    [
      "a message past the cap",
      8,
      "Received message larger than max (40000000 vs 33554432)",
      "query",
      "larger than 32 MiB",
    ],
    ["a limit of the server", 8, "too many sessions", "query", "too many sessions."],
    ["its own time", 4, "Deadline exceeded", "timeout", "took longer than its time"],
    ["a lost connection", 14, "Connection dropped", "connection", "The connection was lost."],
    ["a server that is not ready", 14, "starting", "connection", "The server is not available: starting."],
    [
      "no resolution",
      14,
      "Name resolution failed for target dns:db1",
      "connection",
      "The host name could not be resolved. Check Host. Nothing was sent.",
    ],
    [
      "no listener",
      14,
      "No connection established. Last error: connect ECONNREFUSED 127.0.0.1:1",
      "connection",
      "refused the connection. Check Host and Port.",
    ],
    [
      "a name nobody answers",
      14,
      "No connection established. Last error: getaddrinfo ENOTFOUND db1",
      "connection",
      "could not be resolved",
    ],
    [
      "an unknown authority",
      14,
      "No connection established. Last error: Error: self-signed certificate; if",
      "connection",
      "Paste the CA that signed it",
    ],
    [
      "another name",
      14,
      "No connection established. Last error: ERR_TLS_CERT_ALTNAME_INVALID",
      "connection",
      "is for another name",
    ],
    [
      "an old certificate",
      14,
      "No connection established. Last error: certificate has expired",
      "connection",
      "not valid today",
    ],
    [
      "a client's certificate",
      14,
      "No connection established. Last error: alert certificate required",
      "connection",
      "client certificate",
    ],
    [
      "plain text",
      14,
      "No connection established. Last error: wrong version number",
      "connection",
      "answered without TLS",
    ],
    [
      "another TLS failure",
      14,
      "No connection established. Last error: SSL routines: x",
      "connection",
      "The TLS handshake failed",
    ],
    [
      "no route",
      14,
      "No connection established. Last error: Failed to connect",
      "connection",
      "whether the server expects TLS there. Nothing was sent.",
    ],
    ["any other", 13, "inner", "database", "inner."],
    ["one without words", 13, "", "database", "The server answered gRPC status 13."],
  ])("of %s", (_, code, details, kind, words) => {
    const told = failure(status(code, details));
    expect(told).toBeInstanceOf(SurrealdbError);
    expect(told.kind).toBe(kind as "query");
    expect(told.message).toContain(words);
  });

  test("of a refused token says so", () => {
    expect(failure(status(16, "x"), { token: true }).message).toBe(
      "The server refused the token. It may have expired.",
    );
  });

  test("says of a request that may have arrived that its end is not known", () => {
    expect(failure(status(14, "Connection dropped")).facts.unsettled).toBe(true);
    expect(failure(status(14, "No connection established. Last error: x")).facts.unsettled).toBeUndefined();
  });

  test("of a parse error has its place, and none of the text the server repeats", () => {
    const told = failure(
      status(3, "Parse error: Unexpected token `x`\n --> [2:12]\n  |\n2 | RETURN 'a' x\n  |            ^"),
    );
    expect(told).toMatchObject({
      kind: "query",
      message: "Parse error: Unexpected token `x`.",
      facts: { answered: true, at: { line: 2, column: 12 } },
    });
  });
});

describe("a call the package ended", () => {
  test("is told by why, whatever the status says", () => {
    expect(failure(status(1, "Cancelled on client"), { ended: "cancelled" })).toMatchObject({
      kind: "cancelled",
      message: "The statement was cancelled.",
      facts: { unsettled: true },
    });
    expect(failure(status(1, "x"), { ended: "timeout" }).message).toBe(
      "The statement took longer than its time and was ended.",
    );
    expect(failure(status(1, "x"), { closed: true })).toMatchObject({ kind: "cancelled", facts: { unsettled: true } });
  });

  test("before anything left is told as never sent", () => {
    expect(failure(new Unsent(), { ended: "cancelled" })).toMatchObject({
      message: "The statement was cancelled before it was sent.",
      facts: {},
    });
    expect(failure(new Unsent(), { ended: "timeout" }).message).toContain("Nothing was sent.");
  });
});

test("a failure that is the package's own, the host's or a defect stays what it is", async () => {
  const own = new SurrealdbError("query", "x");
  expect(failure(own, { ended: "cancelled" })).toBe(own);
  const defect = new TypeError("x");
  expect(failure(defect)).toBe(defect as never);
  const refusal = new Error("refused by the host");
  const lookup = egressLookupSource(refusingEgress(refusal, "resolved"))("db1");
  const raised = await new Promise((resolve) => lookup("db1", {}, resolve));
  expect(failure(raised, { ended: "timeout" })).toBe(refusal as never);
});

describe("an error of a statement", () => {
  test.each<[object, string, string]>([
    [{ kind: "ERROR_KIND_NOT_ALLOWED", message: "IAM error: Not enough" }, "permission", "IAM error: Not enough."],
    [{ message: "stopped", details: { kind: "TimedOut" } }, "timeout", "stopped."],
    [
      { message: "A single record encodes to 5 bytes. Raise it!" },
      "query",
      "A single record encodes to 5 bytes. Raise it!",
    ],
    [{}, "query", "The server refused the statement without a word."],
  ])("%j", (error, kind, message) => {
    expect(statementFailure(error, FORMS)).toMatchObject({ kind, message, facts: { answered: true } });
  });

  test.each(["NotExecuted", "Cancelled"])("that is %s follows another one", (kind) => {
    expect(statementFailure({ message: "x", details: { kind } }, FORMS).facts.follows).toBe(true);
  });
});

test("a text that repeats the secret in any form is not quoted", () => {
  for (const form of [SECRET, BASIC, encodeURIComponent(SECRET), ...FORMS]) {
    for (const told of [
      statementFailure({ message: `no ${form} here` }, FORMS),
      failure(status(13, `no ${form} here`)),
    ]) {
      expect(told.message).not.toContain(form);
      expect(told.message).toContain("withheld");
    }
  }
});

test("a long text is cut, on one line", () => {
  const quoted = quotedText(`a\nb ${"x".repeat(5_000)}`, []);
  expect(quoted.startsWith("a b xxx")).toBe(true);
  expect(quoted).toHaveLength(2_003);
  expect(quotedText("x".repeat(65_537), [])).toContain("longer than 64 KiB");
});
