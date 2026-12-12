/**
 * Which files the test runner runs, and which of them are measured for coverage.
 *
 * One rule, in one place: every `*.test.ts` / `*.test.tsx` file under each workspace package's `tests/`
 * (`sdk/tests/` and `providers/<name>/tests/`) and under `scripts/tests/`, the tests of the repository's own scripts,
 * except a `live/` directory directly under one, whose files drive
 * real engines and are started by hand (`bun providers/<name>/tests/live/<file>.ts`). Which directories are packages
 * is `scripts/workspace-packages.mjs`'s rule. The rule is deliberately a rule and not a hand-written list, so a new
 * test file runs without anybody registering it.
 *
 * A symbolic link or junction under a test root is refused by name rather than followed: following one can run files
 * from outside the repository, loop on a link to a parent and list one file twice under two names, while skipping it
 * drops its tests silently.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { isPackageTestPath, workspacePackageDirectories } from "../workspace-packages.mjs";

const TESTS_DIRECTORY = "tests";
/** The tests of the repository's own scripts, which no workspace package holds. */
const SCRIPTS_TESTS_DIRECTORY = "scripts/tests";
const TEST_FILE = /\.test\.tsx?$/;
const PACKAGE_DIRECTORY = /^(sdk|providers\/[^/]+)$/;

/** Directories directly under a test root that the runner never collects, with the reason. */
const EXCLUDED = new Map([["live", "drives real engines, started by hand"]]);

/**
 * Files that run WITHOUT coverage collection: none today.
 *
 * bun's lcov is per-function, so a process that only LOADS a module emits a coarse zero-hit block for it, and
 * `scripts/merge-lcov.mjs` picks the record with the most executed lines as the authority for which lines are
 * coverable. A test file that imports a whole module chain without exercising it, and is the only one that loads some
 * file, would report that file's lines as uncovered; such a test file is listed here, with that reason.
 */
export const COVERAGE_EXEMPT_FILES: readonly string[] = [];

/**
 * Every entry is classified with lstat rather than by its Dirent type. A Dirent for
 * a link is neither a directory nor a file (measured on bun 1.4.2), which is how a
 * linked test used to be skipped without a word, and what bun's Dirent reports for a
 * Windows junction could not be measured; lstat reports a junction as a symbolic
 * link, as it does on POSIX. The extra lstat per entry is cheap: measured on Linux
 * over the 543 files the tree held then, `discoverTestFiles` went from 0.43 ms to
 * 1.1 ms a call.
 */
function collect(root: string, testRoot: string, directory: string): string[] {
  return readdirSync(path.join(root, directory)).flatMap((name) => {
    const child = `${directory}/${name}`;
    const stats = lstatSync(path.join(root, child));
    if (stats.isSymbolicLink()) {
      throw new Error(
        `${child} is a symbolic link or junction: the test runner does not follow links, so a test behind one would never run. Replace it with the real file or directory.`,
      );
    }
    if (stats.isDirectory()) {
      return directory === testRoot && EXCLUDED.has(name) ? [] : collect(root, testRoot, child);
    }
    return stats.isFile() && TEST_FILE.test(name) ? [child] : [];
  });
}

/**
 * The directories test files are collected from: the `tests/` of every workspace package that has one, and
 * `scripts/tests/`. A package without `tests/` contributes no file; its source then has no record, which is the
 * coverage gate's to refuse (`scripts/check-coverage.mjs`). The scripts are no package, so the coverage merge keeps
 * no record of theirs.
 */
function testRoots(root: string): string[] {
  return [
    ...workspacePackageDirectories(root).map((directory) => `${directory}/${TESTS_DIRECTORY}`),
    SCRIPTS_TESTS_DIRECTORY,
  ].filter((directory) => existsSync(path.join(root, directory)));
}

/** Every test file the runner runs, as repository-relative POSIX paths, sorted. */
function discoverTestFiles(root: string): string[] {
  return testRoots(root)
    .flatMap((testRoot) => collect(root, testRoot, testRoot))
    .sort();
}

/** Whether a selector, reduced to a repository-relative path, is a package or inside a directory tests are collected from. */
function isUnderTestRoot(target: string): boolean {
  return (
    isPackageTestPath(`${target}/`) ||
    PACKAGE_DIRECTORY.test(target) ||
    `${target}/`.startsWith(`${SCRIPTS_TESTS_DIRECTORY}/`)
  );
}

/**
 * A selector as the user typed it, reduced to a repository-relative POSIX path.
 *
 * A relative selector is resolved against the working directory, not against the
 * repository root, because that is what the person typing it meant: from
 * `sdk/tests`, `bun ../../scripts/run-tests.ts sql/entry.test.ts` names the file beside them.
 * Resolving against the root instead answered "is not under tests/", which is a true
 * sentence about a path they never wrote.
 */
function normalizeSelector(root: string, selector: string): string {
  // Both sides in real-path space, because one directory can have two spellings and
  // path.relative compares spellings. Measured on windows-latest: os.tmpdir() is the
  // 8.3 short form (C:\Users\RUNNER~1\...) and import.meta.dir the long one, so a
  // runner started from a temp directory called a correct selector "not under
  // tests/". A junction or a symlinked checkout does the same anywhere. The two
  // realpaths that carry it are the root's and the resolved selector's: the resolved
  // path is realpathed when it exists, which covers a link inside a relative selector
  // (`u/x.test.ts` with u -> tests/unit) and, on Windows, a wrong-case or 8.3 segment.
  // The working directory itself is not realpathed again: measured on bun 1.4.2, after
  // chdir into a link `process.cwd()` already answers the real path, so the call could
  // only ever have changed which message a selector that does not EXIST is refused
  // with, and an unfalsifiable line is worse than the message it might improve.
  // The realpath is of the resolved path, never of the raw selector: bun's existsSync
  // follows a link before a "..", its realpath collapses the ".." as text first, so
  // for `u/../unit/x.test.ts` the two disagree and realpath threw a raw ENOENT
  // (measured on 1.4.2). A selector that does not exist keeps its spelling, and
  // matches no file either way.
  const resolved = path.resolve(process.cwd(), selector);
  const absolute = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
  return path.relative(realpathSync.native(root), absolute).split(path.sep).join("/").replace(/\/+$/, "");
}

/**
 * The files named by the command line, or all of them when nothing is named.
 *
 * A selector that matches nothing raises: an empty run that exits 0 is the one
 * outcome a test runner must never produce.
 */
export function selectTestFiles(root: string, selectors: string[]): string[] {
  const all = discoverTestFiles(root);
  if (selectors.length === 0) return all;

  const selected = new Set<string>();
  for (const selector of selectors) {
    const target = normalizeSelector(root, selector);
    if (!isUnderTestRoot(target)) {
      throw new Error(
        `"${selector}" is not a package or under sdk/tests/, providers/<name>/tests/ or ${SCRIPTS_TESTS_DIRECTORY}/: name a package, a test file or a directory under one of them.`,
      );
    }

    const matches = all.filter((file) => file === target || file.startsWith(`${target}/`));
    if (matches.length === 0) {
      throw new Error(
        `"${selector}" matched no test files. Run "bun scripts/run-tests.ts --list" to see what the runner runs.`,
      );
    }
    for (const file of matches) selected.add(file);
  }

  return [...selected].sort();
}
