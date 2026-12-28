/** What a written document may hold beside its own fields. */
import { describe, expect, test } from "bun:test";
import { refusesDocument } from "../../src/documents";
import { readRequest } from "../../src/request";

const STUB = { content_type: "text/plain", revpos: 1, digest: "md5-x", length: 5, stub: true };
/** The document of a JSON text, as a request holds it. */
const refused = (doc: string, operation: "put" | "bulk_docs" = "put"): string | undefined =>
  refusesDocument(JSON.parse(doc), operation);

test("fields of any name are written, and the members a read answers", () => {
  for (const doc of [
    "{}",
    '{"":1,"a_b":2,"__proto":3}'.replace("__proto", "constructor"),
    '{"_id":"a","_rev":"1-a"}',
  ]) {
    expect(refused(doc)).toBeUndefined();
  }
  expect(refusesDocument({ _attachments: { "a.txt": STUB } }, "put")).toBeUndefined();
  expect(refused('{"_id":"a","_rev":"1-a","_deleted":true}', "bulk_docs")).toBeUndefined();
});

describe("an id", () => {
  test.each(["_design/x", "_local/x", "\\u005fdesign/x", "\\u005Flocal/x", "_"])(
    "that starts with an underscore is not written: %s",
    (id) => {
      const said = "A document's id must not start with _: design documents and local documents are not written here.";
      expect(refused(`{"_id":"${id}"}`)).toBe(said);
      expect(refused(`{"_id":"${id}"}`, "bulk_docs")).toBe(said);
      // Nor by any of the three operations, a member's name written with an escape included.
      for (const text of [
        `{"put":{"db":"shop","doc":{"_id":"${id}"}}}`,
        `{"put":{"db":"shop","doc":{"\\u005fid":"${id}"}}}`,
        `{"delete":{"db":"shop","id":"${id}","rev":"1-a"}}`,
        `{"bulk_docs":{"db":"shop","docs":[{},{"_id":"${id}"}]}}`,
      ]) {
        expect(readRequest(text)).toEqual({ refusal: expect.stringContaining(said) });
      }
    },
  );

  test.each(['""', "5", "null", "9007199254740993"])("is a text: %s", (id) => {
    expect(refused(`{"_id":${id}}`)).toBe("_id is a text of at least one character.");
  });
});

test.each(["_conflicts", "_revisions", "_revs_info", "_local_seq", "_foo", "__proto__"])(
  "%s is no member of a written document",
  (name) => {
    expect(refused(`{"a":1,"${name}":[]}`)).toBe(`"${name}" is not a member a document is written with: take it out.`);
  },
);

test("a revision and a deletion have one form", () => {
  expect(refused('{"_rev":1}')).toBe("_rev is a text, the revision a read answered.");
  expect(refused('{"_deleted":true}')).toBe("Use delete to delete a document.");
  expect(refused('{"_deleted":false}', "bulk_docs")).toBe("_deleted is true, or is left out.");
});

test.each([
  ["data", { "a.txt": { content_type: "text/plain", data: "aGVsbG8=" } }],
  ["a stub with data", { "a.txt": { ...STUB, data: "aGVsbG8=" } }],
  ["a part that follows", { "a.txt": { follows: true, length: 5 } }],
  ["a stub with a part that follows", { "a.txt": { ...STUB, follows: true } }],
  ["one that says nothing", { "a.txt": {} }],
  ["none", null],
  ["a list", [STUB]],
])("an attachment is written as the stub a read answered: %s", (_what, _attachments) => {
  expect(refusesDocument({ _attachments }, "put")).toBe(
    "_attachments takes the stubs a read answered: attachments are not uploaded here.",
  );
});

test.each(["null", "[]", "5", '"a"', "9007199254740993"])("%s is no document", (doc) => {
  const read = readRequest(`{"put":{"db":"shop","doc":${doc}}}`);
  expect(read).toEqual({ refusal: "A document is a JSON object. Nothing was sent." });
});
