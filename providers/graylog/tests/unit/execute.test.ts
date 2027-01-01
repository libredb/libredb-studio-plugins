/** One run of the editor's text by its form, and that a run lets go of its name. */
import { describe, expect, test } from "bun:test";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { messageStore } from "../helpers/message-store";
import { leaf, pivot, tableOf } from "../helpers/pivots";
import { scripted } from "../helpers/scripted";

const input = (statement: string) => {
  const runs = createRuns();
  return {
    runs,
    of: { statement, positions: createPositions(), run: runs.start("run"), page: { unlimited: true } },
  } as const;
};

test("a query of messages holds its run until its result is closed", async () => {
  const { runs, of } = input("app:shop");
  const { results, warnings, pageApplied } = await runStatement({ ...of, send: messageStore([]).send });
  expect([results.length, warnings?.length, pageApplied]).toEqual([1, 1, false]);
  expect(runs.cancel("run")).toBeTrue();
  await results[0]?.close();
  expect(runs.cancel("run")).toBeFalse();
});

test.each([
  ["groups", "# since=1h groups=app\n*", [leaf(["a"], { "#": 2 })], ["app", "count"]],
  ["steps", "# since=1h step=5m\n*", [leaf(["2026-12-31T22:00:00.000Z"], { "#": 2 })], ["time", "count"]],
])("a query of %s is over with its answer", async (_form, statement, rows, columns) => {
  const { runs, of } = input(statement);
  const { results, warnings } = await runStatement({ ...of, send: scripted({ search: pivot(rows) }).send });
  expect([results[0]?.rowCount, warnings]).toEqual([1, []]);
  expect(runs.cancel("run")).toBeFalse();
  expect((await tableOf(results[0] as NonNullable<(typeof results)[0]>)).columns).toEqual(columns);
});

describe("a text that is refused, and a request that fails, let go of the run", () => {
  test("before anything is sent", async () => {
    const { runs, of } = input("# since=x\n*");
    const { send, requests } = scripted({});
    await expect(runStatement({ ...of, send })).rejects.toMatchObject({ kind: "refused-before-send" });
    expect(requests).toEqual([]);
    expect(runs.cancel("run")).toBeFalse();
  });

  test("and after", async () => {
    const { runs, of } = input("app:shop");
    await expect(runStatement({ ...of, send: scripted({}).send })).rejects.toThrow("does not serve views/search/sync");
    expect(runs.cancel("run")).toBeFalse();
  });
});
