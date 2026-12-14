#!/usr/bin/env bun
/**
 * The published files of a pull request: one that changes what a provider package would publish adds a changeset
 * naming that package, so the change is released (CONTRIBUTING.md, "Changesets"). scripts/pr-changesets.ts reads the
 * package's own files; this reads what reaches its bundle from outside them, the SDK it bundles, the root lockfile and
 * the toolchain, by building the published files of every provider at the pull request's base and at its head and
 * comparing them byte for byte. The build reproduces the registry's tarballs, so a difference is a change npm would
 * receive. The CI job "Pull Request Changesets" (.github/workflows/ci.yml) runs it, after scripts/pr-changesets.ts.
 *
 * The build of a tree writes, for each provider package `providers/<name>` of it (scripts/workspace-packages.mjs), the
 * directory the release publishes, as scripts/release/publish.ts prepares it: the package's own `node build.mjs
 * --outdir <dir>`, then the `writePublishedPackage` of the tree's own scripts/release/published-form.ts, under
 * `<out>/providers/<name>/`. So each tree is built by its own build, its own published form and its own install, and
 * a change to any of them shows. The SDK is not built: its published files are its own, which the changeset rule reads.
 *
 * A provider differs when a file of its published directory is added, removed or changed between the base and the
 * head, the published package.json among them. One the head adds differs; one the head removes has no release to
 * name. Each differing provider is named by its published package.json's `name`, which a changeset the pull request
 * adds or changes must name, read as scripts/pr-changesets.ts reads them (`namedPackages`), unless such a changeset
 * releases the SDK and the provider's package.json in the checked-out tree declares the SDK in `dependencies` at
 * `workspace:*`: Changesets then releases the provider with the SDK, rebuilt on it, as every provider package's
 * declaration provides (scripts/tests/guards/provider-sdk-dependency.test.ts).
 *
 * The Version Packages pull request, the changesets action's branch `changeset-release/main` of this repository,
 * changes every version it releases and consumes the changesets: the job's condition exempts it, and this script
 * does not.
 *
 * Run:
 *   bun scripts/pr-published-files.ts build <tree> <out>
 *   git diff --name-only <base>...<head> | bun scripts/pr-published-files.ts check <base out> <head out> <checked-out tree>
 * `build` exits 0 once every provider is written, and prints the reason and exits 1 when a build or the published form
 * refuses. `check` exits 0 when every provider whose published files differ has a changeset, prints the providers
 * without one to the error stream and exits 1, and prints the reason and exits 3 when a changeset or a built
 * package.json it reads is malformed. Any other command line exits 2.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MalformedFileError, namedPackages, readManifest } from "./pr-changesets";
import { PROVIDERS_DIRECTORY, providerPackageDirectories, SDK_DIRECTORY } from "./workspace-packages.mjs";

/** How long one provider's build may take, as in scripts/release/publish.ts. */
const STEP_TIMEOUT_MS = 600_000;

/**
 * The range at which a provider package declares the SDK in `dependencies` so that every SDK release releases it
 * (scripts/tests/guards/provider-sdk-dependency.test.ts).
 */
const SDK_RANGE = "workspace:*";

/** The published-form module of a tree, relative to it. */
const PUBLISHED_FORM = "scripts/release/published-form.ts";

/** A provider package whose published files differ, by repository-relative directory and package name. */
export interface ChangedPackage {
  readonly directory: string;
  readonly name: string;
}

/** The url of a tree's root package.json `repository`, which the published package.json states. */
function repositoryUrl(tree: string): string {
  const manifest: unknown = JSON.parse(readFileSync(path.join(tree, "package.json"), "utf8"));
  const repository = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "repository") : null;
  const url = typeof repository === "object" && repository !== null ? Reflect.get(repository, "url") : undefined;
  if (typeof url !== "string") throw new Error(`${path.join(tree, "package.json")} has no repository url`);
  return url;
}

/**
 * Writes the published directory of every provider package of `tree` under `out`, which must not exist, at
 * `<out>/providers/<name>/`; see the module's docblock.
 */
export async function buildPublishedTree(tree: string, out: string): Promise<void> {
  if (existsSync(out)) throw new Error(`${out} already exists`);
  const formFile = path.join(tree, PUBLISHED_FORM);
  const form: typeof import("./release/published-form") = await import(formFile);
  if (typeof form.writePublishedPackage !== "function") {
    throw new Error(`${formFile} exports no writePublishedPackage function`);
  }
  const url = repositoryUrl(tree);
  const builds = mkdtempSync(path.join(realpathSync(tmpdir()), "libredb-published-files-"));
  try {
    for (const directory of providerPackageDirectories(tree)) {
      const built = path.join(builds, directory);
      const finished = spawnSync("node", ["build.mjs", "--outdir", built], {
        cwd: path.join(tree, directory),
        encoding: "utf8",
        timeout: STEP_TIMEOUT_MS,
      });
      if (finished.status !== 0) {
        const reason = finished.error?.message ?? `exit ${finished.status}`;
        throw new Error(`the build of ${directory} failed (${reason}): ${finished.stderr.trim()}`);
      }
      form.writePublishedPackage({
        packageDirectory: path.join(tree, directory),
        buildDirectory: built,
        licenseFile: path.join(tree, "LICENSE"),
        out: path.join(out, directory),
        directory,
        repositoryUrl: url,
      });
    }
  } finally {
    rmSync(builds, { recursive: true, force: true });
  }
}

/** Every file under `directory`, as sorted relative POSIX paths; none when it does not exist. */
function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

/** Whether the directories `base` and `head` hold the same files with the same bytes. */
function sameFiles(base: string, head: string): boolean {
  const files = filesUnder(head);
  if (files.join("\n") !== filesUnder(base).join("\n")) return false;
  return files.every((file) => readFileSync(path.join(base, file)).equals(readFileSync(path.join(head, file))));
}

/** The name a built provider's published package.json states. */
function publishedName(out: string, directory: string): string {
  const file = path.join(out, directory, "package.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new MalformedFileError(`${directory}/package.json of the built tree is not JSON`, { cause: error });
  }
  const name = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "name") : undefined;
  if (typeof name !== "string") {
    throw new MalformedFileError(`${directory}/package.json of the built tree states no string "name"`);
  }
  return name;
}

/** The providers of the head's built tree whose published files differ from the base's, in directory order. */
export function changedPublishedPackages(baseOut: string, headOut: string): ChangedPackage[] {
  const providers = path.join(headOut, PROVIDERS_DIRECTORY);
  if (!existsSync(providers)) return [];
  return readdirSync(providers)
    .sort()
    .map((name) => `${PROVIDERS_DIRECTORY}/${name}`)
    .filter((directory) => !sameFiles(path.join(baseOut, directory), path.join(headOut, directory)))
    .map((directory) => ({ directory, name: publishedName(headOut, directory) }));
}

/**
 * Whether the provider package at `directory` of the checked-out tree `root` declares the SDK `sdk` in its
 * `dependencies` at the range under which Changesets releases it with every SDK release.
 */
function declaresSdk(root: string, directory: string, sdk: string): boolean {
  const dependencies = readManifest(root, directory)?.dependencies;
  return typeof dependencies === "object" && dependencies !== null && Reflect.get(dependencies, sdk) === SDK_RANGE;
}

/**
 * Why the pull request needs a changeset it lacks, or undefined when every differing provider has one or is released
 * with the SDK a changeset of it releases.
 */
export function publishedFilesProblem(
  baseOut: string,
  headOut: string,
  root: string,
  changed: readonly string[],
): string | undefined {
  const named = namedPackages(root, changed);
  const sdk = readManifest(root, SDK_DIRECTORY)?.name;
  const releasesSdk = typeof sdk === "string" && named.has(sdk);
  const missing = changedPublishedPackages(baseOut, headOut).filter(
    ({ directory, name }) => !named.has(name) && !(releasesSdk && declaresSdk(root, directory, sdk)),
  );
  if (missing.length === 0) return undefined;
  const one = missing.length === 1;
  const list = missing.map(({ directory, name }) => `${name} (${directory})`).join(", ");
  return `This pull request changes the published files of ${missing.length} provider ${one ? "package" : "packages"} and adds no changeset naming ${one ? "it" : "them"}: ${list}. A change to the SDK, the lockfile or the toolchain reaches every provider that bundles it, so add a changeset naming each with \`bunx changeset\` (CONTRIBUTING.md, "Changesets").`;
}

const USAGE = [
  "Usage: bun scripts/pr-published-files.ts build <tree> <out>",
  "       git diff --name-only <base>...<head> | bun scripts/pr-published-files.ts check <base out> <head out> <checked-out tree>",
].join("\n");

async function main(args: readonly string[]): Promise<number> {
  const [command, first, second, third, ...rest] = args;
  if (command === "build" && first !== undefined && second !== undefined && third === undefined) {
    try {
      await buildPublishedTree(path.resolve(first), path.resolve(second));
    } catch (error) {
      console.error(`build: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    return 0;
  }
  if (command === "check" && first !== undefined && second !== undefined && third !== undefined && rest.length === 0) {
    const changed = (await Bun.stdin.text()).split("\n").filter((line) => line !== "");
    let problem: string | undefined;
    try {
      problem = publishedFilesProblem(path.resolve(first), path.resolve(second), path.resolve(third), changed);
    } catch (error) {
      if (!(error instanceof MalformedFileError)) throw error;
      console.error(error.message);
      return 3;
    }
    if (problem === undefined) return 0;
    console.error(problem);
    return 1;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
