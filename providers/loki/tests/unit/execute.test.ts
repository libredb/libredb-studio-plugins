/** One run of the editor's text by its form, and that a run lets go of its name. */
import { describe, expect, test } from "bun:test";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { logStore } from "../helpers/log-store";
import { scripted } from "../helpers/scripted";

const input = (statement: string) => {
  const runs = createRuns();
  return {
    runs,
    of: {
      statement,
      positions: createPositions(),
      entryLimit: { most: 5_000 },
      asksTwice: false,
      run: runs.start("run"),
      page: { unlimited: true },
    },
  } as const;
};

test("a query of lines holds its run until its result is closed", async () => {
  const { runs, of } = input('{app="shop"}');
  const { results, warnings, pageApplied } = await runStatement({ ...of, send: logStore([]).send });
  expect([results.length, warnings?.length, pageApplied]).toEqual([1, 1, false]);
  expect(runs.cancel("run")).toBeTrue();
  await results[0]?.close();
  expect(runs.cancel("run")).toBeFalse();
});

test("a metric query is over with its answer", async () => {
  const { runs, of } = input("vector(1)");
  const data = { resultType: "vector", result: [] };
  const { results } = await runStatement({ ...of, send: scripted({ query: data }).send });
  expect(results[0]?.rowCount).toBe(0);
  expect(runs.cancel("run")).toBeFalse();
});

describe("a text that is refused, and a request that fails, let go of the run", () => {
  test("before anything is sent", async () => {
    const { runs, of } = input("# since=x\n{}");
    const { send, requests } = scripted({});
    await expect(runStatement({ ...of, send })).rejects.toMatchObject({ kind: "refused-before-send" });
    expect(requests).toEqual([]);
    expect(runs.cancel("run")).toBeFalse();
  });

  test("and after", async () => {
    const { runs, of } = input('{app="shop"}');
    await expect(runStatement({ ...of, send: scripted({}).send })).rejects.toThrow("does not serve query_range");
    expect(runs.cancel("run")).toBeFalse();
  });
});
