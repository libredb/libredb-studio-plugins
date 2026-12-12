/**
 * The workspace package layout, in one place.
 *
 * A workspace package is `sdk/`, the provider SDK, or a directory `providers/<name>/`, a provider package, each
 * holding a `package.json`, as the root package.json's `workspaces` names them. A package's source is under its
 * `src/` and its tests under its `tests/`. A directory under `providers/` without a `package.json` is refused by
 * name, because a gate that skipped it would leave its tests unrun and its source unmeasured without a word.
 *
 * The test runner's discovery (`scripts/runner/discover.ts`), the coverage merge (`scripts/merge-lcov.mjs`), the
 * coverage gate (`scripts/check-coverage.mjs`) and the build (`scripts/build-packages.mjs`) read the layout from here.
 */
import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

/** The provider SDK's directory. */
export const SDK_DIRECTORY = "sdk";

/** The directory every provider package lives under. */
export const PROVIDERS_DIRECTORY = "providers";

const PACKAGE_ROOT = /^(sdk|providers\/[^/]+)\//;
const PACKAGE_SOURCE = /^(sdk|providers\/[^/]+)\/src\//;
const PACKAGE_TESTS = /^(sdk|providers\/[^/]+)\/tests\//;

/** Whether a repository-relative POSIX path is a workspace package's source: `sdk/src/...` or `providers/<name>/src/...`. */
export function isPackageSourcePath(file) {
  return PACKAGE_SOURCE.test(file);
}

/** Whether a repository-relative POSIX path is under a workspace package's tests: `sdk/tests/...` or `providers/<name>/tests/...`. */
export function isPackageTestPath(file) {
  return PACKAGE_TESTS.test(file);
}

/** The package directory a repository-relative POSIX path is inside, `sdk` or `providers/<name>`, or null. */
export function packageDirectoryOf(file) {
  return PACKAGE_ROOT.exec(file)?.[1] ?? null;
}

function refuseLink(root, directory) {
  if (lstatSync(path.join(root, directory)).isSymbolicLink()) {
    throw new Error(
      `${directory} is a symbolic link or junction: a workspace package is a real directory, so replace the link with the directory itself.`,
    );
  }
}

/**
 * Every workspace package under `root`, as sorted repository-relative paths: `providers/<name>` for every provider
 * package, then `sdk`. Throws, naming the entry, on a directory under `providers/` without a `package.json`, on an
 * `sdk/` without one, and on a symbolic link or junction, which is refused rather than followed because following
 * one can reach code outside the repository or list one package twice.
 */
export function workspacePackageDirectories(root) {
  const directories = [];
  const providersPath = path.join(root, PROVIDERS_DIRECTORY);
  if (existsSync(providersPath)) {
    for (const name of readdirSync(providersPath)) {
      const directory = `${PROVIDERS_DIRECTORY}/${name}`;
      refuseLink(root, directory);
      if (!lstatSync(path.join(root, directory)).isDirectory()) continue;
      if (!existsSync(path.join(root, directory, "package.json"))) {
        throw new Error(
          `${directory} has no package.json, so it is not a workspace package and no gate would read it. Add its package.json or move it out of ${PROVIDERS_DIRECTORY}/.`,
        );
      }
      directories.push(directory);
    }
  }
  if (existsSync(path.join(root, SDK_DIRECTORY))) {
    refuseLink(root, SDK_DIRECTORY);
    if (!existsSync(path.join(root, SDK_DIRECTORY, "package.json"))) {
      throw new Error(
        `${SDK_DIRECTORY} has no package.json, so it is not a workspace package and no gate would read it.`,
      );
    }
    directories.push(SDK_DIRECTORY);
  }
  return directories.sort();
}

/** Every provider package under `root`: the `providers/<name>` entries of {@link workspacePackageDirectories}, sorted. */
export function providerPackageDirectories(root) {
  return workspacePackageDirectories(root).filter((directory) => directory.startsWith(`${PROVIDERS_DIRECTORY}/`));
}
