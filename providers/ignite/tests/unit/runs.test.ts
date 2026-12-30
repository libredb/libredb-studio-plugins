/** The register of runs: a cancel finds the run it names, and a name is free again once its run is over. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

const stopped = (): Promise<boolean> => Promise.resolve(true);

test("a cancel stops the run of its name alone, and a run without a name is stopped by none", async () => {
  const runs = createRuns();
  const asked: string[] = [];
  for (const name of ["a", "b", undefined]) {
    runs.start(name, () => {
      asked.push(String(name));
      return stopped();
    });
  }
  expect(await Promise.all([runs.cancel("b"), runs.cancel("c")])).toEqual([true, false]);
  expect(asked).toEqual(["b"]);
});

test("a name is taken while its run lasts, and free behind it", async () => {
  const runs = createRuns();
  const forget = runs.start("a", stopped);
  expect(() => runs.start("a", stopped)).toThrow("A run of this name is already running");
  forget();
  expect(await runs.cancel("a")).toBe(false);
  const again = runs.start("a", () => stopped());
  forget();
  expect(await runs.cancel("a")).toBe(true);
  again();
});
