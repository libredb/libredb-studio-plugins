/** The one gate in front of every write. */
import { expect, test } from "bun:test";
import { EDITOR_OPERATIONS } from "../../src/operations";
import type { EditorRequest } from "../../src/request";
import { refuseWrite } from "../../src/write-policy";

test("on a read-only connection each operation that writes is refused, and no other", () => {
  for (const [operation, { writes }] of Object.entries(EDITOR_OPERATIONS)) {
    const request = { operation, writes } as unknown as EditorRequest;
    expect(refuseWrite(request, true)).toBe(
      writes ? `This connection is read-only, and ${operation} writes. Nothing was sent.` : undefined,
    );
    expect(refuseWrite(request, false)).toBeUndefined();
  }
});
