/** What the editor asks before a write runs. */
import { describe, expect, test } from "bun:test";
import { solrConfirmation } from "../../src/confirmation";

const ask = (request: object, readOnly?: boolean) =>
  solrConfirmation(JSON.stringify(request), readOnly === undefined ? undefined : ({ readOnly } as never));
const byQuery = (query: string) => ask({ delete: { collection: "products", query } });

test("a query and a commit ask nothing, and a write a click", () => {
  expect(ask({ query: { collection: "a" } })).toEqual({ kind: "operations", operations: [] });
  expect(ask({ commit: { collection: "a" } })).toEqual({ kind: "operations", operations: [] });
  expect(ask({ add: { collection: "a", docs: [{ id: "1" }] } })).toEqual({ kind: "operations", operations: ["add"] });
  expect(ask({ delete: { collection: "a", ids: ["1"] } })).toEqual({ kind: "operations", operations: ["delete"] });
});

test("a refusal is the run's own, a write on a read-only connection included", () => {
  expect(solrConfirmation("x")).toMatchObject({ kind: "refusal" });
  expect(ask({ commit: { collection: "a" } }, true)).toMatchObject({
    kind: "refusal",
    sentence: expect.stringContaining("commit writes, and this connection is read-only"),
  });
  expect(ask({ query: { collection: "a" } }, true)).toEqual({ kind: "operations", operations: [] });
});

describe("a delete by query", () => {
  const line = (query: string) => {
    const reading = byQuery(query) as {
      readonly typed: { readonly type: string; readonly targets: readonly string[] };
    };
    expect(reading.typed.type).toBe("connection-name");
    expect(reading.typed.targets).toHaveLength(1);
    return reading.typed.targets[0] as string;
  };

  test("asks for the connection's name and shows the query", () => {
    expect(line("price:0")).toBe('collection "products": every document that matches "price:0", for good');
    expect(line("a\u202eb\n")).toBe('collection "products": every document that matches "a\\u202eb\\n", for good');
  });

  test("names a long query by its length, and never passes what the dialog takes", () => {
    expect(line("x".repeat(2_000))).toBe(
      'collection "products": every document that matches a query of 2,000 characters, too long to show, for good',
    );
    expect(line("\u202e".repeat(1_000)).length).toBeLessThan(4_096);
    expect(line("x".repeat(990))).toContain("xxx");
  });
});
