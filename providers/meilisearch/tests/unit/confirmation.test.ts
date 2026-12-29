/** What the editor asks before a write runs. */
import { describe, expect, test } from "bun:test";
import { meilisearchConfirmation } from "../../src/confirmation";

const ask = (request: object, readOnly?: boolean) =>
  meilisearchConfirmation(JSON.stringify(request), readOnly === undefined ? undefined : ({ readOnly } as never));

test("a read asks nothing, and a write a click", () => {
  for (const read of [{ search: { index: "a" } }, { documents: { index: "a" } }, { tasks: {} }]) {
    expect(ask(read)).toEqual({ kind: "operations", operations: [] });
    expect(ask(read, true)).toEqual({ kind: "operations", operations: [] });
  }
  for (const operation of ["add", "update"]) {
    expect(ask({ [operation]: { index: "a", documents: [{ id: 1 }] } })).toEqual({
      kind: "operations",
      operations: [operation],
    });
  }
  expect(ask({ delete: { index: "a", ids: ["1"] } })).toEqual({ kind: "operations", operations: ["delete"] });
});

test("a refusal is the run's own, a write on a read-only connection included", () => {
  expect(meilisearchConfirmation("x")).toMatchObject({ kind: "refusal" });
  expect(ask({ delete: { index: "a", ids: ["1"] } }, true)).toEqual({
    kind: "refusal",
    sentence: "This connection is read-only, and delete writes. Nothing was sent.",
  });
});

describe("a delete by filter", () => {
  const line = (filter: unknown) => {
    const reading = ask({ delete: { index: "movies", filter } }) as {
      readonly typed: { readonly type: string; readonly targets: readonly string[] };
    };
    expect(reading.typed.type).toBe("connection-name");
    expect(reading.typed.targets).toHaveLength(1);
    return reading.typed.targets[0] as string;
  };

  test("asks for the connection's name and shows the filter", () => {
    expect(line("year = 0")).toBe('index "movies": every document that matches "year = 0", for good');
    expect(line(["a = 1", ["b = 2"]])).toContain('["a = 1",["b = 2"]]');
    expect(line("a = \u202eb\n")).toContain('"a = \\u202eb\\n"');
  });

  test("names a long filter by its length, and never passes what the dialog takes", () => {
    expect(line("x".repeat(2_000))).toBe(
      'index "movies": every document that matches a filter of 2,002 characters, too long to show, for good',
    );
    expect(line("\u202e".repeat(1_000)).length).toBeLessThan(4_096);
  });
});
