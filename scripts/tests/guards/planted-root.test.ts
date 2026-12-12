/**
 * The throwaway root the repository guards plant packages in (scripts/tests/helpers/planted-root.ts) removes itself
 * when planting fails, so a failed case leaves nothing under the system's temporary directory.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { plantedRoot, removePlantedRoot } from "../helpers/planted-root";

describe("plantedRoot", () => {
  test("a root whose planting fails is removed, and the error names it with the failure as its cause", () => {
    let error: unknown;
    try {
      removePlantedRoot(
        plantedRoot({ copy: ["no-such-file.json"], workspaces: false, files: {}, linkNodeModules: false }),
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    const root = /^planting (\S+) failed, so it was removed$/.exec(message)?.[1];
    expect(root).toBeDefined();
    expect(existsSync(root as string)).toBe(false);
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe("ENOENT");
  });

  test("a root that plants is kept until removePlantedRoot", () => {
    const root = plantedRoot({ copy: [], workspaces: false, files: { "a/b.txt": "x\n" }, linkNodeModules: false });
    expect(existsSync(`${root}/a/b.txt`)).toBe(true);
    removePlantedRoot(root);
    expect(existsSync(root)).toBe(false);
  });
});
