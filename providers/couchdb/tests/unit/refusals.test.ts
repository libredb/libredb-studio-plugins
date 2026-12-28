/** What each refusal of the server becomes, over the words CouchDB 3.4.3 and 3.5.4 answered. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import type { CouchRequest } from "../../src/routes";
import { capturedRefusal, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";

const FIND: CouchRequest = { route: "find", db: "shop" };
const WRITE: CouchRequest = { route: "write", db: "shop" };
const VIEW: CouchRequest = { route: "view", db: "shop", design: "main", view: "none" };
const secretForms = [PASSWORD, BASIC];

const said = (status: number, body: unknown, request: CouchRequest = FIND, forms: readonly string[] = secretForms) => {
  const { kind, message, status: kept } = refusalOf(status, body, { request, secretForms: forms });
  expect(kept).toBe(status);
  return [kind as string, message];
};

describe("401", () => {
  test("is the sign-in where the server says so", () => {
    const wrong = { error: "unauthorized", reason: "Name or password is incorrect." };
    const refused = ["authentication", "The server refused the user name or the password."];
    expect(said(401, wrong)).toEqual(refused);
    expect(said(401, { error: "unauthorized", reason: "Another." }, { route: "session" })).toEqual(refused);
    // An answer of something in front of the server.
    expect(said(401, undefined)).toEqual(refused);
    const asked = ["authentication", "The server asks for a user name and a password."];
    expect(said(401, { error: "unauthorized", reason: "Authentication required." })).toEqual(asked);
    expect(said(401, wrong, { route: "session" }, [])).toEqual(asked);
  });

  test("is a missing right everywhere else", () => {
    const body = { error: "unauthorized", reason: "You are not a server admin." };
    expect(said(401, body, { route: "databases" })).toEqual([
      "permission",
      "This user may not list databases: You are not a server admin.",
    ]);
    const metrics = { error: "unauthorized", reason: "You are not a server admin or read-only metrics user" };
    expect(said(401, metrics, { route: "system" })[0]).toBe("permission");
  });
});

test("403 is a missing right, but for a user who is locked out, on any route", () => {
  const body = { error: "forbidden", reason: "You are not allowed to access this db." };
  expect(said(403, body)).toEqual([
    "permission",
    "This user may not read this database: You are not allowed to access this db.",
  ]);
  expect(said(403, undefined, WRITE)).toEqual(["permission", "This user may not write to this database."]);
  const locked = {
    error: "forbidden",
    reason: "Account is temporarily locked due to multiple authentication failures",
  };
  for (const request of [{ route: "session" }, { route: "databases" }, FIND, WRITE] as const) {
    const [kind, message] = said(403, locked, request);
    expect([kind, message]).toEqual(["authentication", expect.stringContaining("locked this user for a while")]);
  }
  expect(said(403, { error: "forbidden", reason: "This text is locked." })[0]).toBe("permission");
});

test("404 names what is not there", () => {
  const database = { error: "not_found", reason: "Database does not exist." };
  expect(said(404, database)).toEqual(["query", 'This server has no database named "shop".']);
  expect(said(404, database, VIEW)[1]).toBe('This server has no database named "shop".');
  expect(said(404, { error: "not_found", reason: "missing_named_view" }, VIEW)).toEqual([
    "query",
    'This database has no design document "main", or it has no view "none".',
  ]);
  expect(said(404, { error: "not_found", reason: "missing" })).toEqual(["query", "not_found: missing."]);
});

test("a refused request is told in the server's words", () => {
  const body = { error: "invalid_key", reason: "Invalid key limt for this request." };
  expect(said(400, body)).toEqual(["query", "invalid_key: Invalid key limt for this request."]);
  expect(said(400, { error: "bad_request" })).toEqual(["query", "bad_request."]);
  expect(said(412, { reason: "Precondition" })).toEqual(["query", "Precondition."]);
  expect(said(400, undefined)).toEqual(["connection", "The server answered HTTP 400."]);
});

test("a write that is refused did not happen, and one whose server failed may have", () => {
  expect(said(409, { error: "conflict", reason: "Document update conflict." }, WRITE)[1]).toStartWith(
    "The document was not written: it is there already",
  );
  expect(said(413, { error: "document_too_large", reason: "x" }, WRITE)).toEqual([
    "query",
    "The document is larger than this server takes.",
  ]);
  expect(said(500, { error: "error", reason: "timeout" }, WRITE)).toEqual([
    "database",
    "error: timeout. The write may have been carried out. Read the documents before you send it again.",
  ]);
  expect(said(503, "<html>", FIND)).toEqual(["database", "The server failed without a word."]);
});

test("a server's words cross no credential, in any status", () => {
  for (const status of [400, 401, 403, 404, 409, 412, 413, 500, 503]) {
    for (const secret of [PASSWORD, BASIC]) {
      for (const request of [FIND, WRITE, VIEW, { route: "session" } as const]) {
        const { message } = refusalOf(
          status,
          { error: `e ${secret}`, reason: `r ${secret}` },
          { request, secretForms },
        );
        expect(message).not.toContain(secret);
      }
    }
  }
  expect(said(400, { error: "bad", reason: PASSWORD })[1]).toContain("withheld");
});

test("a text of the server over 64 KiB is not quoted, and a password at the place of the cut is found before it", () => {
  const long = "(the server's text is longer than 64 KiB and is not shown)";
  expect(said(400, { reason: "x".repeat(65_537) })[1]).toBe(long);
  expect(said(400, { error: "bad", reason: "x".repeat(65_537) })[1]).toBe(`bad: ${long}`);
  const [, message] = said(400, { reason: `${"x".repeat(1_995)}${PASSWORD}` });
  expect(message).toContain("withheld");
});

test("a long text of the server is cut", () => {
  expect(said(400, { reason: "x".repeat(10_000) })[1]).toHaveLength(2_001);
});

describe.each(VERSIONS)("what CouchDB %s was captured to refuse", (version) => {
  const view = (design: string, name: string): CouchRequest => ({ route: "view", db: "shop", design, view: name });
  test.each<readonly [string, CouchRequest, string, string]>([
    ["a wrong password", { route: "session" }, "authentication", "The server refused the user name or the password."],
    ["a list of the databases for a user", { route: "databases" }, "permission", "This user may not list databases: "],
    [
      "the sizes for a user",
      { route: "databaseInfos" },
      "permission",
      "This user may not read the sizes of databases: ",
    ],
    ["the node's figures for a user", { route: "system" }, "permission", "This user may not read the figures of this "],
    [
      "the nodes for a user",
      { route: "membership" },
      "permission",
      "This user may not read the nodes of the cluster: ",
    ],
    ["the tasks for a user", { route: "tasks" }, "permission", "This user may not read the running tasks: "],
    ["a list of the databases for nobody", { route: "databases" }, "permission", "This user may not list databases: "],
    ["a database for a stranger", { route: "database", db: "shop" }, "permission", "This user may not read this data"],
    ["a query for a stranger", FIND, "permission", "This user may not read this database: "],
    ["a query for nobody", FIND, "permission", "This user may not read this database: "],
    ["a write for a stranger", WRITE, "permission", "This user may not write to this database: "],
    ["no such database", { route: "find", db: "nope" }, "query", 'This server has no database named "nope".'],
    [
      "no such design",
      view("nope", "v"),
      "query",
      'This database has no design document "nope", or it has no view "v".',
    ],
    ["no such view", view("main", "nope"), "query", 'This database has no design document "main", or it has no view '],
    ["a sort without an index", FIND, "query", "no_usable_index: No index exists for this sort"],
    ["an operator that is none", FIND, "query", "invalid_operator: Invalid operator: $foo"],
    ["no index and no fallback", FIND, "query", ""],
    [
      "documents beside a reduce",
      view("main", "count"),
      "query",
      "query_parse_error: `include_docs` is invalid for reduce",
    ],
    [
      "a partition in a database without",
      { ...FIND, partition: "p" },
      "query",
      "bad_request: database is not partition",
    ],
  ])("%s", (what, request, kind, sentence) => {
    const { status = 0, body } = capturedRefusal(version, what).answer;
    const [refused, message] = said(status, JSON.parse(String(body)), request);
    expect([refused, message]).toEqual([kind, expect.stringContaining(sentence)]);
    expect(message).toMatch(/[.!?)]$/);
  });
});
