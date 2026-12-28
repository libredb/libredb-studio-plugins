/** What each refusal of the server becomes, over the words Chroma 1.0.0 and 1.5.9 answered. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import { type ChromaRequest, collectionIdOf } from "../../src/routes";
import { capturedRefusal, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { ID } from "../helpers/fake-server";

const database = "d";
const id = collectionIdOf(ID);
const GET: ChromaRequest = { route: "get", database, id };
const ADD: ChromaRequest = { route: "add", database, id };
const LOCATE: ChromaRequest = { route: "collection", database, collection: "docs" };
const secretForms = [PASSWORD, BASIC];
const MAY_HAVE_RUN = "The write may have been carried out. Read the records before you send it again.";
const NOT_CHROMA = (status: number) =>
  `The server answered HTTP ${status} without a word of Chroma. Check Host and Port.`;

const said = (status: number, body: unknown, request: ChromaRequest = GET, forms: readonly string[] = secretForms) => {
  const { kind, message, status: kept } = refusalOf(status, body, { request, secretForms: forms });
  expect(kept).toBe(status);
  return [kind as string, message];
};
const words = (message: string) => ({ error: "ChromaError", message });

test("401 is the sign-in, by whether the connection has one, also from a gateway without a word", () => {
  for (const body of [words("x"), undefined]) {
    expect(said(401, body)).toEqual(["authentication", "The server refused the API key or the password."]);
    expect(said(401, body, GET, [])).toEqual(["authentication", "The server asks for an API key or a password."]);
  }
});

test("403 is a missing right, named by what the route does", () => {
  expect(said(403, words("Forbidden"))).toEqual([
    "permission",
    "This sign-in may not read this collection: Forbidden.",
  ]);
  expect(said(403, undefined, ADD)).toEqual(["permission", "This sign-in may not write to this collection."]);
  expect(said(403, undefined, { route: "databases" })[1]).toBe(
    "This sign-in may not list the databases of this tenant.",
  );
});

test("404 names what is not there, and an empty one is another server", () => {
  const body = words("Collection [docs] does not exist");
  expect(said(404, body, LOCATE)).toEqual(["query", 'The database "d" has no collection named "docs".']);
  expect(said(404, body, { route: "database", database })).toEqual(["query", 'This tenant has no database named "d".']);
  const gone = "The collection was removed, or made again under its name, while this ran. Run it again.";
  expect(said(404, body)).toEqual(["query", gone]);
  // The write reached no collection, so nothing was written.
  expect(said(404, body, ADD)).toEqual(["query", gone]);
  for (const request of [LOCATE, GET, ADD, { route: "database", database } as const]) {
    for (const none of [undefined, {}, words(""), "text"]) {
      expect(said(404, none, request)).toEqual(["connection", NOT_CHROMA(404)]);
    }
  }
  expect(said(405, undefined)).toEqual(["connection", NOT_CHROMA(405)]);
});

test("what is wrong with a request is told in the server's words", () => {
  for (const status of [400, 409, 422, 501]) {
    expect(said(status, words("Invalid where clause"), ADD)).toEqual(["query", "Invalid where clause."]);
  }
  expect(said(413, undefined)).toEqual(["query", "The request is larger than this server takes."]);
});

test("a busy server was asked too much, and a write it turned away was not carried out", () => {
  const busy = "The server takes no more requests at the moment. Run it again later.";
  expect(said(429, undefined)).toEqual(["database", busy]);
  expect(said(429, undefined, ADD)).toEqual(["database", `${busy} Nothing was written.`]);
});

test("a server that failed leaves a write unsure", () => {
  expect(said(500, words("broken"))).toEqual(["database", "broken."]);
  expect(said(500, words("broken"), ADD)).toEqual(["database", `broken. ${MAY_HAVE_RUN}`]);
  expect(said(503, "<html>")).toEqual(["database", "The server failed without a word."]);
  expect(said(206, {}, ADD)).toEqual(["connection", `${NOT_CHROMA(206)} ${MAY_HAVE_RUN}`]);
});

test("a server's words cross no credential, in any status and route", () => {
  for (const status of [400, 401, 403, 404, 409, 413, 422, 429, 500, 501, 503]) {
    for (const secret of [PASSWORD, BASIC]) {
      for (const request of [GET, ADD, LOCATE, { route: "databases" } as const]) {
        const body = { error: `e ${secret}`, message: `m ${secret}` };
        expect(refusalOf(status, body, { request, secretForms }).message).not.toContain(secret);
      }
    }
  }
  expect(said(400, words(PASSWORD))[1]).toContain("withheld");
  // The name of a class of the server's is not shown.
  expect(said(400, words("m"))[1]).toBe("m.");
});

test("a text over 64 KiB is not quoted, a long one is cut, and a password at the cut is found before it", () => {
  expect(said(400, words("x".repeat(65_537)))[1]).toBe("(the server's text is longer than 64 KiB and is not shown).");
  expect(said(400, words("x".repeat(10_000)))[1]).toHaveLength(2_001);
  expect(said(400, words(`${"x".repeat(1_995)}${PASSWORD}`))[1]).toContain("withheld");
});

describe.each(VERSIONS)("what Chroma %s was captured to refuse", (version) => {
  test.each<readonly [string, ChromaRequest, string, string]>([
    ["no such database", { route: "database", database: "nope" }, "query", 'This tenant has no database named "nope".'],
    [
      "no such collection",
      { ...LOCATE, collection: "nope" },
      "query",
      'The database "d" has no collection named "nope".',
    ],
    ["a collection that is gone", { route: "count", database, id }, "query", "The collection was removed, or made"],
    ["an empty where", GET, "query", ""],
    ["a where of two keys", GET, "query", ""],
    ["another dimension", { route: "query", database, id }, "query", "dimension"],
    ["another dimension in an add", ADD, "query", "dimension"],
    ["an operator that is none", GET, "query", "Invalid where clause."],
    ["another where_document", GET, "query", "Invalid where document clause."],
    ["ids that are no texts", ADD, "query", "invalid type"],
    ["an object in metadata", ADD, "query", "metadatas[0].a"],
    ["a text that is no JSON", GET, "query", "Failed to parse the request body as JSON"],
    ["a delete that names nothing", { route: "delete", database, id }, "query", "Either ids or where"],
    ["no such path", { route: "version" }, "connection", NOT_CHROMA(404)],
  ])("%s", (what, request, kind, sentence) => {
    const { status = 0, body } = capturedRefusal(version, what).answer;
    const text = String(body);
    const [refused, message] = said(status, text === "" ? undefined : JSON.parse(text), request);
    expect([refused, message]).toEqual([kind, expect.stringContaining(sentence)]);
    expect(message).toMatch(/[.!?)]$/);
  });
});
