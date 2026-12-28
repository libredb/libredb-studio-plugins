/**
 * scripts/check-bun-version.ts holds the running Bun to package.json's `packageManager` pin: each oven-sh/setup-bun
 * step of the workflows is followed by it, because the action installs the latest Bun, with only a warning, when it
 * cannot read the file its `bun-version-file` names, and `bun run gate` runs it first.
 * The decision is proven on planted input, and the command line on its exit codes against a planted package.json.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bunVersionProblem, pinnedBunVersion } from "../check-bun-version";
import { REPOSITORY_ROOT } from "./helpers/planted-root";

describe("the pinned Bun version", () => {
  test("is the version of a bun@<major>.<minor>.<patch> packageManager", () => {
    expect(pinnedBunVersion("bun@1.5.0")).toEqual({ version: "1.5.0" });
    expect(pinnedBunVersion("bun@10.20.30")).toEqual({ version: "10.20.30" });
  });

  test("is refused when packageManager is missing, not a string, a range, a tag, suffixed or another manager", () => {
    for (const packageManager of [
      undefined,
      null,
      150,
      "",
      "bun",
      "bun@",
      "bun@^1.5.0",
      "bun@~1.5.0",
      "bun@1.5",
      "bun@latest",
      "bun@1.5.0-canary.1",
      "bun@1.5.0+sha512.abc",
      " bun@1.5.0",
      "bun@1.5.0 ",
      "npm@11.0.0",
      "pnpm@1.5.0",
    ]) {
      expect(pinnedBunVersion(packageManager)).toEqual({
        problem: `package.json packageManager is ${JSON.stringify(packageManager)}, not bun@<major>.<minor>.<patch>`,
      });
    }
  });
});

describe("the running Bun against the pin", () => {
  test("is no problem when the two are equal", () => {
    expect(bunVersionProblem("1.5.0", "1.5.0")).toBeUndefined();
  });

  test("is no problem when the running version line ends in a carriage return, as bun.exe's does under Git Bash", () => {
    expect(bunVersionProblem("1.5.0\r", "1.5.0")).toBeUndefined();
  });

  test("names both versions when the running Bun is one patch past the pin, as the latest Bun would be", () => {
    expect(bunVersionProblem("1.5.1", "1.5.0")).toBe(
      "The running Bun is 1.5.1; package.json packageManager pins 1.5.0.",
    );
  });

  test("names both versions when the running Bun is older or another minor", () => {
    expect(bunVersionProblem("1.4.5", "1.5.0")).toBe(
      "The running Bun is 1.4.5; package.json packageManager pins 1.5.0.",
    );
    expect(bunVersionProblem("1.6.0", "1.5.0")).toBe(
      "The running Bun is 1.6.0; package.json packageManager pins 1.5.0.",
    );
  });

  test("is a problem for a version that only starts or ends like the pin", () => {
    expect(bunVersionProblem("1.5.00", "1.5.0")).toBeString();
    expect(bunVersionProblem("11.5.0", "1.5.0")).toBeString();
    expect(bunVersionProblem("1.5.0\r\r", "1.5.0")).toBeString();
    expect(bunVersionProblem(" 1.5.0", "1.5.0")).toBeString();
  });
});

const scratch: string[] = [];
afterAll(() => {
  for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

/** Runs a copy of the script beside a planted package.json holding `manifest`, as `bun scripts/check-bun-version.ts`. */
function runAgainst(manifest: string | undefined, args: readonly string[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "check-bun-version-"));
  scratch.push(root);
  mkdirSync(path.join(root, "scripts"));
  copyFileSync(
    path.join(REPOSITORY_ROOT, "scripts/check-bun-version.ts"),
    path.join(root, "scripts/check-bun-version.ts"),
  );
  if (manifest !== undefined) writeFileSync(path.join(root, "package.json"), manifest);
  // The working directory is elsewhere on purpose: the script reads the package.json beside its own scripts/ folder.
  const run = Bun.spawnSync([process.execPath, path.join(root, "scripts/check-bun-version.ts"), ...args], {
    cwd: tmpdir(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

describe("the command line", () => {
  test("prints the version and exits 0 when the running Bun is the pinned one", () => {
    expect(runAgainst(JSON.stringify({ packageManager: `bun@${Bun.version}` }))).toEqual({
      exitCode: 0,
      stdout: `Bun ${Bun.version}\n`,
      stderr: "",
    });
  });

  test("reads a package.json written with CRLF line endings, as a Windows checkout may hold it", () => {
    const manifest = JSON.stringify({ packageManager: `bun@${Bun.version}` }, null, 2).replaceAll("\n", "\r\n");
    expect(runAgainst(`${manifest}\r\n`).exitCode).toBe(0);
  });

  test("exits 1 naming both versions when the running Bun is not the pinned one", () => {
    expect(runAgainst(JSON.stringify({ packageManager: "bun@0.0.1" }))).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `The running Bun is ${Bun.version}; package.json packageManager pins 0.0.1.\n`,
    });
  });

  test("exits 2 when package.json pins no Bun version", () => {
    expect(runAgainst(JSON.stringify({ packageManager: "npm@11.0.0" }))).toEqual({
      exitCode: 2,
      stdout: "",
      stderr: 'package.json packageManager is "npm@11.0.0", not bun@<major>.<minor>.<patch>\n',
    });
  });

  test("exits 2 with a usage line when it is given an argument", () => {
    expect(runAgainst(JSON.stringify({ packageManager: `bun@${Bun.version}` }), ["."])).toEqual({
      exitCode: 2,
      stdout: "",
      stderr: "Usage: bun scripts/check-bun-version.ts\n",
    });
  });

  test("exits 1 through the uncaught error when there is no package.json to read", () => {
    const run = runAgainst(undefined);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("package.json");
  });

  test("exits 1 through the uncaught error when package.json is not JSON", () => {
    const run = runAgainst("{ not json");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("JSON Parse error");
  });
});
