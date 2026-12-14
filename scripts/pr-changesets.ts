#!/usr/bin/env bun
/**
 * The changesets of a pull request: one that changes a package's shipped files adds a changeset naming that package,
 * so the change is released (CONTRIBUTING.md, "Changesets"). Without one the change merges and never reaches npm.
 * The CI job "Pull Request Changesets" (.github/workflows/ci.yml) runs it.
 *
 * A package is `sdk/` or a directory `providers/<name>/` (scripts/workspace-packages.mjs), named by its package.json.
 * Its shipped files are every file under its directory except its `tests/` and its `CHANGELOG.md`: the source, the
 * manifest, the README and `docs/`, which the published package carries, and package.json, the build scripts
 * (`build.mjs`, `build-steps.mjs`, `notices.mjs`), `native/`, `patches/` and the generators, which decide what the
 * build writes or the published package.json states. A file under `tests/` that the package's package.json `exports`
 * names is shipped too, since the SDK's pack publishes it (sdk/scripts/pack.ts). `CHANGELOG.md` is written by the
 * release from the changesets. Root files and the repository's own scripts belong to no package.
 * A package whose package.json the checked-out tree no longer holds is one the pull request removes, which has no
 * release to name.
 * A provider package's package.json is shipped only through what its published package.json states of it
 * (`publishedPackageJson`, scripts/release/published-form.ts), so a change to it counts only when that differs
 * between the base tree and the checked-out tree: a change to the members the published form leaves out, such as
 * `dependencies`, `devDependencies` or `scripts`, ships nothing by itself. What such a change does to the bundle, a
 * dependency bumped with the lockfile, reaches the published files, which scripts/pr-published-files.ts compares. A
 * provider package.json the base tree does not hold is shipped, and so is every change to the SDK's package.json,
 * whose published form (sdk/scripts/pack.ts) keeps its `dependencies`.
 *
 * A changeset is a `.changeset/<name>.md` file other than `README.md`; the packages it names are the keys of its front
 * matter. Only the changesets the pull request adds or changes count, read from the checked-out tree, so a changeset
 * already pending on the base branch names nothing for this pull request, and one the pull request deletes is gone.
 *
 * The Version Packages pull request, the changesets action's branch `changeset-release/main` of this repository,
 * consumes the changesets rather than adding them: the job's condition exempts it, and this script does not.
 *
 * Run: git diff --name-only <base>...<head> | bun scripts/pr-changesets.ts <checked-out tree> <base tree>
 * where the base tree is a checkout of the commit the checked-out tree merges the pull request onto.
 * It exits 0 when every package whose shipped files the pull request changes has a changeset, prints the packages
 * without one to the error stream and exits 1, exits 2 for any other command line, and prints the reason and exits 3
 * when a changeset or a package.json it reads is malformed, a provider package.json the published form refuses among
 * them.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { publishedPackageJson } from "./release/published-form";
import { PROVIDERS_DIRECTORY, packageDirectoryOf } from "./workspace-packages.mjs";

const CHANGESET = /^\.changeset\/[^/]+\.md$/;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)^---\r?$/m;
const RELEASE_LINE = /^(?:"([^"]+)"|'([^']+)'|([^\s"':]+))\s*:\s*(?:patch|minor|major)\s*$/;

/** A changeset or a package.json the rule reads that is malformed, by file; the command line exits 3 on one. */
export class MalformedFileError extends Error {
  override name = "MalformedFileError";
}

/**
 * The repository url the published form of a provider package.json is computed under. The published package.json
 * takes its `repository`, `homepage` and `bugs` from the repository's url, its `files` from the build and its
 * `optionalDependencies` from the manifest, none of them from the package.json, so the base and the checked-out forms
 * are computed under the same stand-ins and differ only where the package.json's published members do.
 */
const STAND_IN_REPOSITORY_URL = "git+https://example.invalid/repository.git";

/** A package's facts the rule reads, from its package.json. */
interface PackageFacts {
  readonly name: string;
  /** The package.json as JSON.parse read it. */
  readonly manifest: Readonly<Record<string, unknown>>;
  /** The package-relative paths under `tests/` its `exports` names, as `tests/...`. */
  readonly exportedTests: ReadonlySet<string>;
}

/** Every string in an `exports` value, however deep its conditions nest. */
function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(exportTargets);
  return [];
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/**
 * The package.json of the package at `directory` under `root`, or undefined when it is gone; `tree`, when given,
 * names the tree in a refusal.
 */
export function readManifest(
  root: string,
  directory: string,
  tree?: string,
): Readonly<Record<string, unknown>> | undefined {
  const file = path.join(root, directory, "package.json");
  if (!existsSync(file)) return undefined;
  const named = `${directory}/package.json${tree === undefined ? "" : ` of the ${tree}`}`;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new MalformedFileError(`${named} is not JSON`, { cause: error });
  }
  if (!isRecord(manifest)) throw new MalformedFileError(`${named} is not a JSON object`);
  return manifest;
}

/** The package at `directory` under `root`, or undefined when its package.json is gone. */
function readPackage(root: string, directory: string): PackageFacts | undefined {
  const manifest = readManifest(root, directory);
  if (manifest === undefined) return undefined;
  const name = Reflect.get(manifest, "name");
  if (typeof name !== "string") throw new MalformedFileError(`${directory}/package.json states no string "name"`);
  const exportedTests = exportTargets(Reflect.get(manifest, "exports"))
    .filter((target) => target.startsWith("./tests/"))
    .map((target) => target.slice("./".length));
  return { name, manifest, exportedTests: new Set(exportedTests) };
}

/** The published form of the provider package.json `manifest` at `directory`, as JSON; `named` names it in a refusal. */
function publishedForm(manifest: Readonly<Record<string, unknown>>, directory: string, named: string): string {
  try {
    const published = publishedPackageJson({
      source: manifest,
      providerManifest: {},
      directory,
      repositoryUrl: STAND_IN_REPOSITORY_URL,
      files: [],
    });
    return JSON.stringify(published);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MalformedFileError(`the published form of ${named} refuses it: ${reason}`, { cause: error });
  }
}

/** Whether the provider package at `directory` publishes a package.json the base tree's would not. */
function publishedPackageJsonChanged(base: string, directory: string, facts: PackageFacts): boolean {
  const before = readManifest(base, directory, "base tree");
  if (before === undefined) return true;
  const after = publishedForm(facts.manifest, directory, `${directory}/package.json of the checked-out tree`);
  return publishedForm(before, directory, `${directory}/package.json of the base tree`) !== after;
}

/** Whether `relative`, a path inside the package at `directory`, is one of the package's shipped files. */
function isShipped(relative: string, directory: string, facts: PackageFacts, base: string): boolean {
  if (relative === "CHANGELOG.md") return false;
  if (relative === "package.json" && directory.startsWith(`${PROVIDERS_DIRECTORY}/`)) {
    return publishedPackageJsonChanged(base, directory, facts);
  }
  return !relative.startsWith("tests/") || facts.exportedTests.has(relative);
}

/** The packages a changed path is a shipped file of, by directory and name, each once, in the order first met. */
function shippedPackages(root: string, changed: readonly string[], base: string): Map<string, string> {
  const facts = new Map<string, PackageFacts | undefined>();
  const shipped = new Map<string, string>();
  for (const file of changed) {
    const directory: string | null = packageDirectoryOf(file);
    if (directory === null) continue;
    if (!facts.has(directory)) facts.set(directory, readPackage(root, directory));
    const found = facts.get(directory);
    if (found === undefined) continue;
    if (isShipped(file.slice(directory.length + 1), directory, found, base)) shipped.set(directory, found.name);
  }
  return shipped;
}

/** The package directories a changed path is a shipped file of, each once, in the order first met. */
export function shippedPackageDirectories(root: string, changed: readonly string[], base: string): string[] {
  return [...shippedPackages(root, changed, base).keys()];
}

/** The package names a changeset's front matter releases; `file` names it in a refusal. */
export function changesetPackages(text: string, file: string): string[] {
  const block = FRONT_MATTER.exec(text);
  if (block === null || block.index !== 0)
    throw new MalformedFileError(`${file} does not open with a front matter block`);
  const names: string[] = [];
  const lines = (block[1] ?? "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const release = RELEASE_LINE.exec(line.trim());
    const name = release?.[1] ?? release?.[2] ?? release?.[3];
    if (name === undefined) {
      throw new MalformedFileError(
        `${file} line ${index + 2} is not \`"<package name>": patch\`, \`minor\` or \`major\``,
      );
    }
    names.push(name);
  }
  return names;
}

/** The packages the changesets the pull request adds or changes name. */
export function namedPackages(root: string, changed: readonly string[]): Set<string> {
  const named = new Set<string>();
  for (const file of changed) {
    if (!CHANGESET.test(file) || path.posix.basename(file) === "README.md") continue;
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    for (const name of changesetPackages(readFileSync(full, "utf8"), file)) named.add(name);
  }
  return named;
}

/** Why the pull request needs a changeset it lacks, or undefined when every changed package has one. */
export function changesetProblem(root: string, changed: readonly string[], base: string): string | undefined {
  const named = namedPackages(root, changed);
  const missing = [...shippedPackages(root, changed, base)].filter(([, name]) => !named.has(name));
  if (missing.length === 0) return undefined;
  const one = missing.length === 1;
  const list = missing.map(([directory, name]) => `${name} (${directory})`).join(", ");
  return `This pull request changes the shipped files of ${missing.length} ${one ? "package" : "packages"} and adds no changeset naming ${one ? "it" : "them"}: ${list}. Add one with \`bunx changeset\` for each (CONTRIBUTING.md, "Changesets").`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [root, base] = args;
  if (args.length !== 2 || root === undefined || base === undefined) {
    console.error(
      "Usage: git diff --name-only <base>...<head> | bun scripts/pr-changesets.ts <checked-out tree> <base tree>",
    );
    process.exit(2);
  }
  const changed = (await Bun.stdin.text()).split("\n").filter((line) => line !== "");
  let problem: string | undefined;
  try {
    problem = changesetProblem(path.resolve(root), changed, path.resolve(base));
  } catch (error) {
    if (!(error instanceof MalformedFileError)) throw error;
    console.error(error.message);
    process.exit(3);
  }
  if (problem !== undefined) {
    console.error(problem);
    process.exit(1);
  }
}
