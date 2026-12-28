/** A write as one request, and what the server's answer of each document becomes. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";
import { writeDocuments } from "../../src/writes";
import { PASSWORD } from "../helpers/credentials";
import { refused, scripted, Status } from "../helpers/scripted";

const PUT = '{"put": {"db": "shop", "doc": {"_id": "a", "n": 1.10}}}';
const DELETE = '{"delete": {"db": "shop", "id": "a", "rev": "1-a"}}';
const BULK = '{"bulk_docs": {"db": "shop", "docs": [{"_id": "a"}, {"_id": "b"}, {"_id": "c"}]}}';
const OK = { ok: true, id: "a", rev: "1-x" };
const CONFLICT = { id: "b", error: "conflict", reason: "Document update conflict." };

async function written(text: string, answer: unknown) {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  const { send, requests } = scripted({ write: answer });
  const { result, notices } = await writeDocuments(send, request, [PASSWORD]);
  const { rows } = await result.next({ maxRows: 100, maxBytes: 1_000_000, measure: () => 1 });
  return { columns: result.columns.map(({ name }) => name), rows, notices, requests };
}
const ended = (text: string, answer: unknown) => written(text, answer).catch((error: unknown) => error);

test("a put and a delete are one request, and answer the new revision", async () => {
  const { requests, ...put } = await written(PUT, new Status(201, [OK]));
  expect(put).toEqual({ columns: ["id", "rev", "error", "reason"], rows: [["a", "1-x", null, null]], notices: [] });
  expect(requests).toEqual([{ route: "write", db: "shop", body: '{"docs":[{"_id":"a","n":1.10}]}' }]);
  const deleted = await written(DELETE, new Status(201, [OK]));
  expect(deleted.requests[0]?.body).toBe('{"docs":[{"_id":"a","_rev":"1-a","_deleted":true}]}');
});

test("a list shows each of its documents, those that were not written among them", async () => {
  const odd = { id: "c", error: "forbidden", reason: `sent ${PASSWORD}` };
  const { rows, notices } = await written(BULK, new Status(201, [OK, CONFLICT, odd]));
  expect(rows).toEqual([
    ["a", "1-x", null, null],
    ["b", null, "conflict", "Document update conflict."],
    ["c", null, "forbidden", expect.stringContaining("withheld")],
  ]);
  expect(notices).toEqual(["Not written: 2 of 3 documents. See error and reason."]);
});

test("a write kept by fewer nodes says so", async () => {
  const said =
    "The write was kept by fewer nodes than this database asks for. The server copies it when the others are back.";
  expect((await written(PUT, new Status(202, [OK]))).notices).toEqual([said]);
  expect((await written(PUT, new Status(201, [{ ...OK, accepted: true }]))).notices).toEqual([said]);
});

describe("a write of one document that was not written is a failure", () => {
  test.each<[string, object, string, string]>([
    ["a conflict", CONFLICT, "query", "The document was not written: it is there already, or it was changed since"],
    [
      "a refusal of the database's own",
      { id: "a", error: "forbidden", reason: "not here" },
      "permission",
      "The database refused the document: not here.",
    ],
    [
      "a user the database does not know",
      { id: "a", error: "unauthorized", reason: "who" },
      "permission",
      "The database refused the document: who.",
    ],
    [
      "a stub that is not there, on 3.5.4",
      { id: "a", error: "missing_stub", reason: "id:a, name:a.txt" },
      "query",
      "The document was not written: missing_stub: id:a, name:a.txt.",
    ],
    ["no reason", { id: "a", error: null }, "query", "The document was not written: the server gave no reason."],
  ])("%s", async (_what, row, kind, message) => {
    for (const text of [PUT, DELETE]) {
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      const error = await ended(text, new Status(201, [row]));
      expect(error).toMatchObject({ kind, message: expect.stringContaining(message) });
    }
  });

  test("a stub that is not there, on 3.4.3, which refuses the request", async () => {
    const answer = refused(412, "missing_stub", "Invalid attachment stub in a for a.txt", {
      route: "write",
      db: "shop",
    });
    expect(await ended(PUT, answer)).toMatchObject({
      kind: "query",
      message: "missing_stub: Invalid attachment stub in a for a.txt.",
    });
  });
});

test.each([[{}], [[]], [[null]], [[OK, OK]], [["ok"]]])(
  "an answer of another form leaves the write unsure: %j",
  async (answer) => {
    expect(await ended(PUT, answer)).toMatchObject({
      kind: "connection",
      message:
        "The answer is not one of CouchDB. Check Host and Port. The write may have been carried out. Read the documents before you send it again.",
    });
  },
);

test("a revision of another form is an empty cell", async () => {
  expect((await written(PUT, '[{"id":9007199254740993,"rev":{"a":1}}]')).rows).toEqual([[null, null, null, null]]);
});
