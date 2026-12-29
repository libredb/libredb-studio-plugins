/** What each refusal of the server becomes. */
import { expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import type { MeilisearchRequest } from "../../src/routes";
import { KEY } from "../helpers/credentials";

const READ: MeilisearchRequest = { route: "fetch", index: "movies" };
const ADD: MeilisearchRequest = { route: "add", index: "movies" };
const MAY_HAVE_RUN = "The write may have been carried out. Look at the tasks before you send it again.";
const words = (code: string, message: string) => ({ message, code, type: "x", link: "https://docs/x" });
const said = (status: number, body: unknown, request: MeilisearchRequest = READ) => {
  const { kind, message, status: kept } = refusalOf(status, body, { request, secretForms: [KEY] });
  expect(kept).toBe(status);
  return [kind as string, message];
};

test("401 is a server that asks for a key", () => {
  for (const body of [words("missing_authorization_header", "x"), undefined]) {
    expect(said(401, body)).toEqual(["authentication", "The server asks for an API key."]);
  }
});

test("403 is what the key may not do, and keeps the server's words apart", () => {
  const body = words("invalid_api_key", "The provided API key is invalid.");
  expect(said(403, body)).toEqual(["permission", "This key may not read documents of this index, or it has expired."]);
  expect(said(403, body, { route: "tasks" })[1]).toBe("This key may not list tasks, or it has expired.");
  expect(refusalOf(403, body, { request: READ, secretForms: [] }).words).toBe("The provided API key is invalid.");
});

test("an index that is not there is named as the request names it", () => {
  expect(said(404, words("index_not_found", "Index `other` not found."))).toEqual([
    "query",
    'The index "movies" does not exist.',
  ]);
  expect(said(404, words("task_not_found", "Task `7` not found."), { route: "task", task: 7 })).toEqual([
    "query",
    "Task `7` not found.",
  ]);
});

test("an address the server does not have says that it is older, or another", () => {
  for (const [status, body] of [
    [404, undefined],
    [404, {}],
    [405, undefined],
    [405, words("x", "x")],
  ] as const) {
    expect(said(status, body)).toEqual([
      "connection",
      "The server does not know this request. It may be older than 1.35, or not Meilisearch.",
    ]);
  }
});

test("a server with too many searches says to come again", () => {
  expect(said(503, words("too_many_search_requests", "Too many search requests."))).toEqual([
    "database",
    "The server has too many searches waiting. Run it again later.",
  ]);
});

test("what is wrong with a request is told in the server's words", () => {
  expect(said(400, words("invalid_document_filter", "Attribute `x` is not filterable"))).toEqual([
    "query",
    "Attribute `x` is not filterable.",
  ]);
  expect(said(413, words("payload_too_large", "Too large."), ADD)).toEqual(["query", "Too large."]);
});

test("a fault of the server leaves a write open, and a read alone", () => {
  expect(said(500, words("internal", "broken"))).toEqual(["database", "broken."]);
  expect(said(500, words("internal", "broken"), ADD)).toEqual(["database", `broken. ${MAY_HAVE_RUN}`]);
  expect(said(502, undefined)).toEqual(["database", "The server failed without a word."]);
});

test("another answer is none of Meilisearch, and one that is no refusal leaves a write open", () => {
  const sentence = (status: number) =>
    `The server answered HTTP ${status} without a word of Meilisearch. Check Host and Port.`;
  expect(said(400, "text")).toEqual(["connection", sentence(400)]);
  expect(said(204, undefined)).toEqual(["connection", sentence(204)]);
  expect(said(200, { taskUid: 1 }, ADD)).toEqual(["connection", `${sentence(200)} ${MAY_HAVE_RUN}`]);
});

test("a text that holds the key is withheld, and a long one is cut", () => {
  expect(said(400, words("x", `you sent ${KEY}`))[1]).not.toContain(KEY);
  expect(said(400, words("x", "a".repeat(5_000)))[1]?.length).toBe(2_001);
});
