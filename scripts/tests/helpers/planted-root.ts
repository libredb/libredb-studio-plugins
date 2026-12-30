/**
 * A throwaway root that mirrors this repository's layout around planted packages, so a guard can prove it sees a
 * violation by watching it fail on one planted under the system's temporary directory, never under the repository's
 * own `providers/` or `sdk/`, which every other guard reads.
 *
 * The root holds copies of the named repository files (.oxlintrc.json, tsconfig.json, ...), a root package.json
 * whose `workspaces` is the repository's own value or absent, a `.gitignore` of node_modules, the planted files, of
 * which a `.gitignore` replaces that one, and a git repository, because `git ls-files` reads the tree through git. With `linkNodeModules`, its node_modules
 * is a link to the repository's (a junction on Windows, which needs no privilege), so a type-aware lint resolves the
 * type packages tsconfig.json names from the repository's install; with a copied tsconfig.json and no link, `bun lint
 * --type-aware` reports no type-aware finding at all. A command of Bun itself runs under the Bun that runs the test, so
 * no `.bin` shim and no shell is involved.
 * Ported from libredb-studio's tests/helpers/planted-package.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../../..");

/** The repository's own root package.json `workspaces` value. */
function repositoryWorkspaces(): unknown {
  return JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")).workspaces;
}

export interface PlantedRootOptions {
  /** Repository-root files copied in unchanged. */
  readonly copy: readonly string[];
  /** Whether the root package.json carries the repository's `workspaces`. */
  readonly workspaces: boolean;
  /** Files written relative to the root, the planted packages among them. */
  readonly files: Readonly<Record<string, string>>;
  /** Whether node_modules links to the repository's install. */
  readonly linkNodeModules: boolean;
  /** Members merged into the root package.json, after `name`, `private` and `workspaces`. */
  readonly manifest?: Readonly<Record<string, unknown>>;
}

export interface ToolRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  /** stdout and stderr together, for a tool that reports on either. */
  readonly output: string;
}

/**
 * Creates the root and returns its path; the caller removes it with removePlantedRoot.
 *
 * @throws {Error} Naming the root, with the failure as its cause, when a step after the directory's creation fails;
 *   the root is removed first, so a failed case leaves nothing behind.
 */
export function plantedRoot(options: PlantedRootOptions): string {
  const root = mkdtempSync(path.join(tmpdir(), "planted-root-"));
  try {
    for (const file of options.copy) copyFileSync(path.join(REPOSITORY_ROOT, file), path.join(root, file));
    const manifest: Record<string, unknown> = { name: "planted-root", private: true };
    if (options.workspaces) manifest.workspaces = repositoryWorkspaces();
    Object.assign(manifest, options.manifest ?? {});
    writeFileSync(path.join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
    for (const [file, content] of Object.entries(options.files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), content);
    }
    if (options.linkNodeModules) {
      symlinkSync(path.join(REPOSITORY_ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
    }
    execFileSync("git", ["init", "-q"], { cwd: root });
  } catch (error) {
    removePlantedRoot(root);
    throw new Error(`planting ${root} failed, so it was removed`, { cause: error });
  }
  return root;
}

/** Removes a root plantedRoot made, without following its node_modules link. */
export function removePlantedRoot(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export interface ToolRunOptions {
  /** How long the tool may run, in milliseconds, before the run fails naming it. */
  readonly timeoutMs: number;
}

/**
 * Runs a command of Bun itself (`bun lint` and its kind) in the root with the Bun that runs the test,
 * `process.execPath`, so the command under test is that Bun's and not whichever `bun` a PATH lookup finds, and returns
 * its exit code, its stdout, and its stdout and stderr together.
 *
 * The run is bounded by `timeoutMs`: a blocking spawn cannot be pre-empted by bun's own per-test timeout, so without a
 * bound a command that hangs would hang the test file. A run that outlives the bound is killed and throws, naming the
 * command and the bound, with the spawn error as its cause; any other spawn error is thrown as it is.
 */
export function runBun(root: string, args: readonly string[], options: ToolRunOptions): ToolRun {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    timeout: options.timeoutMs,
    // `bun lint --list-files` prints every path in full: in a checkout with a long path that is more than 1 MiB.
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`bun ${args[0]} did not finish within ${options.timeoutMs} ms`, { cause: result.error });
    }
    throw result.error;
  }
  return { exitCode: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
}
