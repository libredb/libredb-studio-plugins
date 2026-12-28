/** What asks before it runs: each write that can change or delete a document that is there, and nothing else. */
import { expect, test } from "bun:test";
import { confirmationConnection } from "@libredb/provider-sdk/calls";
import { couchdbConfirmation } from "../../src/confirmation";
import { CHANGES, MAKES, READS } from "../helpers/statements";

const told = (readOnly: boolean) =>
  confirmationConnection({ readOnly, fieldClasses: [], hostPathFields: [], values: {} });

test("a read, and a write that only makes documents, asks nothing", () => {
  for (const text of [...Object.values(READS), ...MAKES]) {
    expect(couchdbConfirmation(text)).toEqual({ kind: "operations", operations: [] });
  }
});

test("a write that names a revision or deletes asks by its operation", () => {
  for (const [operation, text] of CHANGES) {
    expect(couchdbConfirmation(text)).toEqual({ kind: "operations", operations: [operation] });
    expect(couchdbConfirmation(text, told(false))).toEqual({ kind: "operations", operations: [operation] });
  }
});

test("a read-only connection is told that no write runs", () => {
  for (const text of [...MAKES, ...CHANGES.map(([, each]) => each)]) {
    expect(couchdbConfirmation(text, told(true))).toEqual({
      kind: "refusal",
      sentence: expect.stringContaining("this connection is read-only"),
    });
  }
  for (const text of Object.values(READS)) {
    expect(couchdbConfirmation(text, told(true))).toEqual({ kind: "operations", operations: [] });
  }
});

test("a text the run refuses is refused in the same words", () => {
  expect(couchdbConfirmation("DROP")).toEqual({
    kind: "refusal",
    sentence: 'The editor takes one JSON request such as {"find": {"db": "shop", "selector": {}}}. Nothing was sent.',
  });
});
