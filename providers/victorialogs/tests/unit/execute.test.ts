/** One run of the editor's text by its form, and that a run lets go of its name. */
import { describe, expect, test } from "bun:test";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { logStore } from "../helpers/log-store";
import { refused, scripted } from "../helpers/scripted";

const input = (statement: string) => {
  const runs = createRuns();
  return {
    runs,
    of: {
      statement,
      positions: createPositions(),
      sortsByStream: false,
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

test("rows and a table over time are over with their answer", async () => {
  const replies = { query: [], steps: { status: "success", data: { resultType: "matrix", result: [] } } };
  for (const [text, route] of [
    ["* | stats count()", "query"],
    ["# step=5m\n* | stats count()", "steps"],
  ] as const) {
    const { runs, of } = input(text);
    const { send, requests } = scripted(replies);
    // oxlint-disable-next-line no-await-in-loop -- one form at a time, so a failure names it.
    const { results } = await runStatement({ ...of, send });
    expect([results[0]?.rowCount, requests[0]?.route, runs.cancel("run")]).toEqual([0, route, false]);
  }
});

describe("a text that is refused, and a request that fails, let go of the run", () => {
  test("before anything is sent", async () => {
    const { runs, of } = input("# since=x\n*");
    const { send, requests } = scripted({});
    await expect(runStatement({ ...of, send })).rejects.toMatchObject({ kind: "refused-before-send" });
    expect(requests).toEqual([]);
    expect(runs.cancel("run")).toBeFalse();
  });

  test.each(['{app="shop"}', "_time:1h"])("and after, with %s", async (text) => {
    const { runs, of } = input(text);
    const send = scripted({ query: refused(403, "query"), timeRange: refused(403, "timeRange") }).send;
    await expect(runStatement({ ...of, send })).rejects.toMatchObject({ kind: "permission" });
    expect(runs.cancel("run")).toBeFalse();
  });
});
