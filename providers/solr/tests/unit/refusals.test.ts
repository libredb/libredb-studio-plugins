/** What each refusal of a server becomes. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import type { SolrRequest } from "../../src/routes";
import { PASSWORD } from "../helpers/credentials";
import { errorAnswer } from "../helpers/fake-server";

const SELECT: SolrRequest = { route: "select", name: "products" };
const UPDATE: SolrRequest = { route: "update", name: "products" };
const MAY_HAVE_RUN = "The write may have been carried out. Read the documents before you send it again.";

interface Case {
  readonly status: number;
  readonly body?: unknown;
  readonly request?: SolrRequest;
  readonly signedIn?: boolean;
}
const refused = ({ status, body, request = SELECT, signedIn = true }: Case) =>
  refusalOf(status, body, { request, basePath: "/solr", secretForms: signedIn ? [PASSWORD] : [] });
const said = (msg: string, status = 400) => errorAnswer(status, msg).body;

test.each<[string, Case, string, string]>([
  [
    "a wrong password",
    { status: 401 },
    "authentication",
    "The server refused the sign-in. Check User and Password; this connection offers Basic sign-in alone.",
  ],
  ["no sign-in", { status: 401, signedIn: false }, "authentication", "The server asks for a user name and a password."],
  ["a page of 403", { status: 403 }, "permission", "This user may not search this collection."],
  [
    "a page of 403 to a listing",
    { status: 403, request: { route: "collections" } },
    "permission",
    "This user may not list collections.",
  ],
  ["a 403 with words", { status: 403, body: said("not on the list", 403) }, "permission", "not on the list"],
  [
    "an unknown collection",
    { status: 404 },
    "query",
    "This server has no collection, alias or core named products, or it does not serve /select.",
  ],
  [
    "an unknown path",
    { status: 404, request: { route: "system" } },
    "connection",
    "Solr does not answer under /solr. Check Path prefix.",
  ],
  ["a mistake", { status: 400, body: said("undefined field x") }, "query", "undefined field x."],
  [
    "a conflict",
    { status: 409, body: said("version conflict for 2") },
    "query",
    "The document was changed or is not there: version conflict for 2",
  ],
  ["a fault", { status: 500, body: said("null", 500) }, "database", "null"],
  ["a fault without a word", { status: 503 }, "database", "The server failed without a word."],
  [
    "a fault under a write",
    { status: 503, request: UPDATE },
    "database",
    `The server failed without a word. ${MAY_HAVE_RUN}`,
  ],
  ["a status without a word", { status: 418 }, "connection", "The server answered HTTP 418."],
])("%s", (_what, given, kind, message) => {
  const error = refused(given);
  expect({ kind: error.kind as string, message: error.message, status: error.status }).toEqual({
    kind,
    message,
    status: given.status,
  });
});

test("the refused documents of an update are named", () => {
  const details = [{ add: {}, errorMessages: ["unknown field a\n"] }, { errorMessages: ["unknown field b\n"] }];
  expect(refused({ status: 400, body: { error: { details } } }).message).toBe("unknown field a\n unknown field b.");
});

describe("a message", () => {
  test("is never the trace or the names of classes", () => {
    const body = { error: { trace: "at org.apache.Secret", metadata: ["error-class", "org.apache.X"], code: 400 } };
    expect(refused({ status: 400, body }).message).toBe("The server answered HTTP 400.");
  });

  test.each([
    [
      "org.apache.solr.search.SyntaxError: Cannot parse 'a:(': Encountered \"<EOF>\" at line 1, column 3.\nWas expecting one of:\n    <NOT> ...\n    ",
      "Cannot parse 'a:(': Encountered \"<EOF>\" at line 1, column 3.",
    ],
    ["java.io.IOException: org.noggit.JSONParser$ParseException: Premature EOF", "Premature EOF."],
    ["ERROR: [doc=x] For input string: java.lang.Error: x", "ERROR: [doc=x] For input string: java.lang.Error: x."],
  ])("is without the class in front of it and the parser's list behind it: %s", (msg, sentence) => {
    expect(refused({ status: 400, body: said(msg) }).message).toBe(sentence);
  });

  test.each([
    "class org.apache.solr.common.util.SimpleOrderedMap cannot be cast to class java.lang.Number (org.apache.solr.common.util.SimpleOrderedMap is in unnamed module of loader 'app')",
    'java.lang.NullPointerException: Cannot invoke "org.apache.solr.schema.SchemaField.getType()" because "field" is null',
    'Cannot read field "size" because "<local4>" is null',
    'Cannot invoke "java.util.List.size()" because the return value of "a.B.c()" is null',
    "Error from server at null: class a.B cannot be cast to class c.D",
  ])("that Java wrote about the server's own code is the package's sentence: %s", (msg) => {
    const sentence = "The server failed inside its own code on this request, and gave no reason to act on.";
    expect(refused({ status: 500, body: said(msg, 500) }).message).toBe(sentence);
    expect(refused({ status: 400, body: said(msg) }).message).toBe(sentence);
    expect(refused({ status: 500, body: said(msg, 500), request: UPDATE }).message).toBe(`${sentence} ${MAY_HAVE_RUN}`);
  });

  test.each([
    "Cannot parse 'org.apache.Foo:(': Encountered \"<EOF>\" at line 1, column 16.",
    "Error loading class 'solr.Nothing'.",
    "Cannot read a field because its name is empty.",
  ])("that names a class for the user stays: %s", (msg) => {
    expect(refused({ status: 400, body: said(msg) }).message).toBe(msg);
  });

  test("longer than 65,536 characters is left out before anything reads it, and a shorter one is not", () => {
    const left = "(the server's text was left out because it is longer than 65,536 characters)";
    for (const signedIn of [true, false]) {
      expect(refused({ status: 400, body: said("x".repeat(65_537)), signedIn }).message).toBe(left);
      expect(refused({ status: 400, body: said("x".repeat(65_536)), signedIn }).message).toStartWith("xxx");
    }
    const details = Array.from({ length: 40 }, () => ({ errorMessages: ["y".repeat(2_000)] }));
    expect(refused({ status: 400, body: { error: { details } } }).message).toBe(left);
    // The password stands past what a sentence quotes.
    expect(refused({ status: 400, body: said(`${"x".repeat(3_000)}${PASSWORD}`) }).message).not.toContain("xxx");
    expect(refused({ status: 400, body: said(`a\nWas expecting one of: ${PASSWORD}`) }).message).toContain("withheld");
  });

  test("is withheld where it repeats the password, and cut where it is long", () => {
    expect(refused({ status: 400, body: said(`Basic ${PASSWORD}`) }).message).not.toContain(PASSWORD);
    expect(refused({ status: 400, body: said("x".repeat(9_000)) }).message.length).toBeLessThanOrEqual(2_001);
  });
});
