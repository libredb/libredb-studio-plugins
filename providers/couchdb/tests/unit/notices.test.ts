/** What a run says beside its rows: when, and that a server's words are quoted without a secret. */
import { expect, test } from "bun:test";
import { noticesOfRequest, warningsOf } from "../../src/notices";
import type { EditorRequest } from "../../src/request";
import { captured, VERSIONS } from "../helpers/captures";

const request = (body: EditorRequest["body"]) => ({ body }) as EditorRequest;
const NO_INDEX = "No matching index found, create an index to optimize query time.";

test("an index that was not brought up to date is said, whatever the text states but true", () => {
  for (const update of [false, "lazy"]) expect(noticesOfRequest(request({ update }))).toHaveLength(1);
  for (const body of [{}, { update: true }]) expect(noticesOfRequest(request(body))).toEqual([]);
});

test.each(VERSIONS)("CouchDB %s's word on a missing index is shown where an index would help", (version) => {
  const answer = (selector: object) =>
    captured(version, "POST /shop/_find", JSON.stringify({ selector, limit: 500 })).body;
  const totals = answer({ total: 5 });
  expect(warningsOf(totals, request({ selector: { total: 5 } }), [])).toEqual([NO_INDEX]);
  for (const selector of [{}, { _id: { $gt: "a" } }]) expect(warningsOf(totals, request({ selector }), [])).toEqual([]);
});

test("each line is a warning of its own, a few of them, and a secret in one is withheld", () => {
  const warning = `one\n\n two\n${"x\n".repeat(50)}`;
  expect(warningsOf({ warning }, request({}), []).slice(0, 2)).toEqual(["one", "two"]);
  expect(warningsOf({ warning }, request({}), []).length).toBeLessThanOrEqual(10);
  expect(warningsOf({ warning: "sent s3cret-word" }, request({}), ["s3cret-word"]).join()).not.toContain("s3cret-word");
  for (const answer of [{}, { warning: 1 }, null]) expect(warningsOf(answer, request({}), [])).toEqual([]);
});
