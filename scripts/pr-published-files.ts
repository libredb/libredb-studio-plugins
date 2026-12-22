#!/usr/bin/env bun
/**
 * The changesets of a pull request: one that changes what a package would publish adds a changeset naming that
 * package, so the change is released (CONTRIBUTING.md, "Changesets"). Without one the change merges and never reaches
 * npm. What a package would publish is measured, not inferred from paths: this builds the published files of the SDK
 * and of every provider at the pull request's base and at its head and compares them byte for byte, with each file's
 * executable bits, which npm packs with it, so a change
 * reaches the rule by whatever route it takes, the package's own files, the SDK a provider bundles, the root lockfile
 * or the toolchain, and a change that reaches no published file, such as a provider's source layout and comments,
 * which its minified bundle drops, needs no changeset. The build reproduces what the release publishes, so a
 * difference is a change npm would receive. The CI job "Pull Request Changesets" (.github/workflows/ci.yml) runs it.
 *
 * The build of a tree writes, for each provider package `providers/<name>` of it (scripts/workspace-packages.mjs), the
 * directory the release publishes, as scripts/release/publish.ts prepares it: the package's own `node build.mjs
 * --outdir <dir>`, then the `writePublishedPackage` of the tree's own scripts/release/published-form.ts, under
 * `<out>/providers/<name>/`, the published package.json among its files. It then stages the SDK under `<out>/sdk/` with
 * the `stageSdk` of the tree's own sdk/scripts/pack.ts, the directory the release publishes for the SDK. So each tree
 * is built by its own builds, its own published form, its own SDK staging and its own install, and a change to any of
 * them shows.
 *
 * A package differs when a file of its published directory is added, removed or changed between the base and the
 * head, a change of its executable bits among them. One the head adds differs; one the head removes has no release to name. Each differing package is named by its
 * published package.json's `name`, which a changeset the pull request adds or changes must name, unless such a
 * changeset releases the SDK and the package is a provider whose package.json in the checked-out tree declares the SDK
 * in `dependencies` at `workspace:*`: Changesets then releases the provider with the SDK, rebuilt on it, as every
 * provider package's declaration provides (scripts/tests/guards/provider-sdk-dependency.test.ts).
 *
 * A changeset is a `.changeset/<name>.md` file other than `README.md`; the packages it names are the keys of its front
 * matter. Only the changesets the pull request adds or changes count, read from the checked-out tree, so a changeset
 * already pending on the base branch names nothing for this pull request, and one the pull request deletes is gone.
 *
 * A changeset pending on the base describes a merged change that is not released yet, so a pull request that deletes
 * it, or removes a package from it, is refused by package name, unless a changeset the pull request adds, or a package
 * it adds to one, names that package again. This compares the changesets of the base's tree with those of the
 * checked-out tree, whatever the published files do. A package the head no longer holds has no release left to name.
 *
 * The Version Packages pull request, the changesets action's branch `changeset-release/main` of this repository,
 * changes every version it releases and consumes the changesets: the job's condition exempts it, and this script
 * does not.
 *
 * Run:
 *   bun scripts/pr-published-files.ts build <tree> <out>
 *   git diff --name-only <base>...<head> | bun scripts/pr-published-files.ts check <base out> <head out> <base tree>
 *     <checked-out tree>
 * `build` exits 0 once the SDK and every provider are written, and prints the reason and exits 1 when a build, the
 * published form or the SDK staging refuses. `check` exits 0 when every package whose published files differ has a
 * changeset and no pending release is withdrawn, prints the packages of each refusal to the error stream and exits 1,
 * and prints the reason and exits 3 when a changeset or a package.json it reads is malformed. Any other command line
 * exits 2.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PROVIDERS_DIRECTORY, providerPackageDirectories, SDK_DIRECTORY } from "./workspace-packages.mjs";

/** The directory the changesets are in. */
const CHANGESETS_DIRECTORY = ".changeset";
const CHANGESET = /^\.changeset\/[^/]+\.md$/;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)^---\r?$/m;
const RELEASE_LINE = /^(?:"([^"]+)"|'([^']+)'|([^\s"':]+))\s*:\s*(?:patch|minor|major)\s*$/;

/** A changeset or a package.json the rule reads that is malformed, by file; the command line exits 3 on one. */
export class MalformedFileError extends Error {
  override name = "MalformedFileError";
}

/** How long one provider's build may take, as in scripts/release/publish.ts. */
const STEP_TIMEOUT_MS = 600_000;

/**
 * The range at which a provider package declares the SDK in `dependencies` so that every SDK release releases it
 * (scripts/tests/guards/provider-sdk-dependency.test.ts).
 */
const SDK_RANGE = "workspace:*";

/** The published-form module of a tree, relative to it. */
const PUBLISHED_FORM = "scripts/release/published-form.ts";

/** The SDK's pack module of a tree, relative to it, whose `stageSdk` writes the directory the release publishes. */
const SDK_PACK = "sdk/scripts/pack.ts";

/** A package whose published files differ, by repository-relative directory and package name. */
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
 * `<out>/providers/<name>/`, and the SDK's staged directory at `<out>/sdk/`; see the module's docblock.
 */
export async function buildPublishedTree(tree: string, out: string): Promise<void> {
  if (existsSync(out)) throw new Error(`${out} already exists`);
  const formFile = path.join(tree, PUBLISHED_FORM);
  const form: typeof import("./release/published-form") = await import(formFile);
  if (typeof form.writePublishedPackage !== "function") {
    throw new Error(`${formFile} exports no writePublishedPackage function`);
  }
  const packFile = path.join(tree, SDK_PACK);
  const pack: typeof import("../sdk/scripts/pack") = await import(packFile);
  if (typeof pack.stageSdk !== "function") throw new Error(`${packFile} exports no stageSdk function`);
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
  await pack.stageSdk(path.join(out, SDK_DIRECTORY));
}

/** Every file under `directory`, as sorted relative POSIX paths; none when it does not exist. */
function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

/** The executable bits of a file's mode, which npm packs into the tarball with it. */
function executableBits(file: string): number {
  return statSync(file).mode & 0o111;
}

/** Whether the directories `base` and `head` hold the same files with the same bytes and the same executable bits. */
function sameFiles(base: string, head: string): boolean {
  const files = filesUnder(head);
  if (files.join("\n") !== filesUnder(base).join("\n")) return false;
  return files.every((file) => {
    const [before, after] = [path.join(base, file), path.join(head, file)];
    return readFileSync(before).equals(readFileSync(after)) && executableBits(before) === executableBits(after);
  });
}

/** The name a built package's published package.json states. */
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

/** The package directories of the built tree `out`, the providers in name order and then the SDK. */
function builtDirectories(out: string): string[] {
  const providers = path.join(out, PROVIDERS_DIRECTORY);
  const directories = existsSync(providers)
    ? readdirSync(providers)
        .sort()
        .map((name) => `${PROVIDERS_DIRECTORY}/${name}`)
    : [];
  if (existsSync(path.join(out, SDK_DIRECTORY))) directories.push(SDK_DIRECTORY);
  return directories;
}

/** The packages of the head's built tree whose published files differ from the base's, in directory order. */
export function changedPublishedPackages(baseOut: string, headOut: string): ChangedPackage[] {
  return builtDirectories(headOut)
    .filter((directory) => !sameFiles(path.join(baseOut, directory), path.join(headOut, directory)))
    .map((directory) => ({ directory, name: publishedName(headOut, directory) }));
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** The package.json of the package at `directory` under `root`, or undefined when it is gone. */
function readManifest(root: string, directory: string): Readonly<Record<string, unknown>> | undefined {
  const file = path.join(root, directory, "package.json");
  if (!existsSync(file)) return undefined;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new MalformedFileError(`${directory}/package.json is not JSON`, { cause: error });
  }
  if (!isRecord(manifest)) throw new MalformedFileError(`${directory}/package.json is not a JSON object`);
  return manifest;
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

/** Whether the repository-relative POSIX path `file` is a changeset's. */
function isChangeset(file: string): boolean {
  return CHANGESET.test(file) && path.posix.basename(file) !== "README.md";
}

/** The packages the changesets the pull request adds or changes name. */
function namedPackages(root: string, changed: readonly string[]): Set<string> {
  const named = new Set<string>();
  for (const file of changed) {
    if (!isChangeset(file)) continue;
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    for (const name of changesetPackages(readFileSync(full, "utf8"), file)) named.add(name);
  }
  return named;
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
 * Why the pull request needs a changeset it lacks, or undefined when every differing package has one or is a provider
 * released with the SDK a changeset of it releases.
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
  return `This pull request changes the published files of ${missing.length} ${one ? "package" : "packages"} and adds no changeset naming ${one ? "it" : "them"}: ${list}. What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with \`bunx changeset\` (CONTRIBUTING.md, "Changesets").`;
}

/** The text of each changeset of `tree`, by repository-relative path in name order. */
function changesetTexts(tree: string): Map<string, string> {
  const directory = path.join(tree, CHANGESETS_DIRECTORY);
  const files = existsSync(directory) ? readdirSync(directory).sort() : [];
  return new Map(
    files
      .map((file) => `${CHANGESETS_DIRECTORY}/${file}`)
      .filter(isChangeset)
      .map((file) => [file, readFileSync(path.join(tree, file), "utf8")]),
  );
}

/**
 * Why the pull request withdraws a release pending on its base, or undefined when every package a changeset of the
 * base's tree `baseTree` names is still named by that changeset in the checked-out tree `root`, or is named by a
 * changeset there that did not name it at the base, or is gone from the head's built tree `headOut`.
 */
export function withdrawnReleasesProblem(headOut: string, baseTree: string, root: string): string | undefined {
  const [before, after] = [changesetTexts(baseTree), changesetTexts(root)];
  const named = new Set<string>();
  const dropped = new Map<string, string[]>();
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const [baseText, headText] = [before.get(file), after.get(file)];
    if (baseText === headText) continue;
    const atBase = baseText === undefined ? [] : changesetPackages(baseText, `${file} of the base`);
    const atHead = headText === undefined ? [] : changesetPackages(headText, file);
    for (const name of atHead) if (!atBase.includes(name)) named.add(name);
    for (const name of atBase) if (!atHead.includes(name)) dropped.set(name, [...(dropped.get(name) ?? []), file]);
  }
  if (dropped.size === 0) return undefined;
  const held = new Set(builtDirectories(headOut).map((directory) => publishedName(headOut, directory)));
  const withdrawn = [...dropped.keys()].filter((name) => held.has(name) && !named.has(name)).sort();
  if (withdrawn.length === 0) return undefined;
  const list = withdrawn.map((name) => `${name} (${dropped.get(name)?.join(", ")})`).join(", ");
  return `This pull request deletes or narrows a changeset pending on its base and adds no changeset naming the ${withdrawn.length === 1 ? "package" : `${withdrawn.length} packages`} it no longer releases: ${list}. The change the changeset describes would never be released, so restore it or name each package in another changeset (CONTRIBUTING.md, "Changesets").`;
}

const USAGE = [
  "Usage: bun scripts/pr-published-files.ts build <tree> <out>",
  "       git diff --name-only <base>...<head> | bun scripts/pr-published-files.ts check <base out> <head out> <base tree> <checked-out tree>",
].join("\n");

async function main(args: readonly string[]): Promise<number> {
  const [command, first, second, third, fourth, ...rest] = args;
  if (command === "build" && first !== undefined && second !== undefined && third === undefined) {
    try {
      await buildPublishedTree(path.resolve(first), path.resolve(second));
    } catch (error) {
      console.error(`build: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    return 0;
  }
  if (
    command === "check" &&
    first !== undefined &&
    second !== undefined &&
    third !== undefined &&
    fourth !== undefined &&
    rest.length === 0
  ) {
    const [baseOut, headOut] = [path.resolve(first), path.resolve(second)];
    const [baseTree, root] = [path.resolve(third), path.resolve(fourth)];
    const changed = (await Bun.stdin.text()).split("\n").filter((line) => line !== "");
    let problems: (string | undefined)[];
    try {
      problems = [
        publishedFilesProblem(baseOut, headOut, root, changed),
        withdrawnReleasesProblem(headOut, baseTree, root),
      ];
    } catch (error) {
      if (!(error instanceof MalformedFileError)) throw error;
      console.error(error.message);
      return 3;
    }
    const refusals = problems.filter((problem) => problem !== undefined);
    for (const refusal of refusals) console.error(refusal);
    return refusals.length === 0 ? 0 : 1;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
