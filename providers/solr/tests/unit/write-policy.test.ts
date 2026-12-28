/** The gate every write passes. */
import { expect, test } from "bun:test";
import { EDITOR_OPERATIONS } from "../../src/operations";
import { type EditorRequest, readRequest } from "../../src/request";
import { refuseWrite } from "../../src/write-policy";

const TEXTS: Readonly<Record<string, object>> = {
  query: { collection: "a" },
  add: { collection: "a", docs: [{ id: "1" }] },
  delete: { collection: "a", ids: ["1"] },
  commit: { collection: "a" },
};

test.each(Object.entries(EDITOR_OPERATIONS))("%s", (operation, { writes }) => {
  const request = readRequest(JSON.stringify({ [operation]: TEXTS[operation] })) as EditorRequest;
  expect(request.writes).toBe(writes);
  expect(refuseWrite(request, false)).toBeUndefined();
  expect(refuseWrite(request, true)).toBe(
    writes
      ? `${operation} writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.`
      : undefined,
  );
});

test("a query alone does not write", () => {
  expect(Object.entries(EDITOR_OPERATIONS).flatMap(([name, { writes }]) => (writes ? [] : [name]))).toEqual(["query"]);
});
