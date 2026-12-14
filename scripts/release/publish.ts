#!/usr/bin/env bun
/**
 * Publishes every workspace package whose version the registry does not hold yet, with npm provenance. The release
 * workflow (.github/workflows/release.yml) runs it through the changesets action; CI runs it with `--dry-run --all` on
 * every pull request.
 *
 * Run: bun scripts/release/publish.ts [--dry-run [--all]]
 *
 * Two phases, so a refusal in any package publishes nothing:
 * 1. For each workspace package (`scripts/workspace-packages.mjs`), asks the registry for `<name>@<version>` with
 *    `npm view`; a version it holds is skipped, by name, except under `--all`, a dry run's option that prepares every
 *    package whatever the registry holds, so a change to a package whose version is already published is still packed
 *    and guarded. Each package not skipped is built and written as its published
 *    directory in a temporary directory: the SDK by its own pack staging (sdk/scripts/pack.ts, `stageSdk`), a provider
 *    package by `node build.mjs --outdir <dir>` and `writePublishedPackage` (published-form.ts). npm's own
 *    `npm pack --dry-run --json` then lists what the tarball would hold, which is printed with its size, and a provider
 *    package's list and package.json pass the two guards of published-form.ts.
 * 2. Without `--dry-run`, each prepared directory is published with `npm publish <dir> --provenance --access public`,
 *    in the order of phase 1. After each publish the script prints `New tag: <name>@<version>` and, where the
 *    changesets action set `CHANGESETS_OUTPUT`, appends the `git-tag` event that action reads to create the tag
 *    `<name>@<version>` and its GitHub release. With `--dry-run` it prints what it would publish instead, and with
 *    `--all` names each prepared package the registry already holds as one it would not publish.
 *
 * The script is idempotent: a run after a partial failure publishes only what the registry still lacks.
 *
 * It reads npm's JSON answers by the shapes of npm 11 and npm 12, chosen by the major `npm --version` names (`Npm`);
 * any other major, and any answer not of its major's shape, is refused by name. The release asks `npm --version` once,
 * after it has taken the credentials out, and hands the answer to the registry.
 *
 * The credentials reach `npm publish` alone: an npm token (`NODE_AUTH_TOKEN`, which the release workflow no longer
 * sets, since every package publishes through its trusted publisher), the GitHub token the changesets action passes
 * in (`GITHUB_TOKEN`), and the two variables with which
 * npm mints its OIDC token for trusted publishing and provenance (`ACTIONS_ID_TOKEN_REQUEST_TOKEN` and
 * `ACTIONS_ID_TOKEN_REQUEST_URL`, which the job's `id-token: write` puts in every step's environment). Every build and
 * every other npm call, `npm --version`, `npm view` and `npm pack`, runs without them, so no build dependency's code can
 * read a credential: the release takes all four out of its own environment before any npm call or build and puts them
 * back when it ends.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SDK_DIRECTORY, workspacePackageDirectories } from "../workspace-packages.mjs";
import { checkNoNativeFiles, checkOptionalDependencies, type Json, writePublishedPackage } from "./published-form";

const USAGE = "Usage: bun scripts/release/publish.ts [--dry-run [--all]]";

/** How long one npm call or one package build may take. */
const STEP_TIMEOUT_MS = 600_000;

/** Whether the registry holds a package at a version. */
export interface Registry {
  isPublished(name: string, version: string): boolean;
}

/** A finished child process, as the registry answer reads it. */
interface Finished {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The credentials only `npm publish` receives: the npm and GitHub tokens, and the OIDC token request variables. */
const CREDENTIALS = [
  "NODE_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
] as const;

/** The credentials this process holds, by name. */
export type Credentials = Readonly<Partial<Record<(typeof CREDENTIALS)[number], string>>>;

/**
 * Removes the credentials from this process's environment, which every child and every in-process build inherits,
 * and answers them, for `npm publish` alone.
 */
function takeCredentials(): Credentials {
  const taken: Partial<Record<(typeof CREDENTIALS)[number], string>> = {};
  for (const key of CREDENTIALS) {
    const value = process.env[key];
    if (value !== undefined) taken[key] = value;
    delete process.env[key];
  }
  return taken;
}

/** Puts the credentials back into this process's environment as they were. */
function restoreCredentials(credentials: Credentials): void {
  for (const key of CREDENTIALS) {
    const value = credentials[key];
    if (value !== undefined) process.env[key] = value;
  }
}

/** The last lines of a child's standard error, for a refusal. */
function tail(text: string): string {
  return text.trim().split("\n").slice(-5).join("\n");
}

/**
 * The npm that answers: its version, and its major, which names the shape of each JSON answer the release reads. npm
 * 12 changed two of them: `npm view <spec> <field> --json` answers an array of the field's values where npm 11 answers
 * the value, and `npm pack --json` answers an object keyed by package name where npm 11 answers an array.
 */
export interface Npm {
  readonly version: string;
  readonly major: 11 | 12;
}

/** Reads `npm --version`; a version whose major is not 11 or 12 is refused, since its answers' shapes are unknown. */
export function npmOfVersion(answer: string): Npm {
  const version = answer.trim();
  const match = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version);
  if (match === null) throw new Error(`npm --version answered ${JSON.stringify(version)}`);
  const major = Number(match[1]);
  if (major !== 11 && major !== 12) {
    throw new Error(`npm ${version} is not a version the release reads; it reads the answers of npm 11 and npm 12`);
  }
  return { version, major };
}

/** The npm on PATH, asked in `cwd`. */
function installedNpm(cwd: string): Npm {
  const finished = runNpm(["--version"], cwd);
  if (finished.exitCode !== 0)
    throw new Error(`npm --version failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  return npmOfVersion(finished.stdout);
}

/** A refusal's view of an answer: the answer as a JSON string, cut to its first 2000 characters when longer. */
function excerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 2000) return JSON.stringify(trimmed);
  return `${JSON.stringify(trimmed.slice(0, 2000))} (the first 2000 of ${trimmed.length} characters)`;
}

/** Parses an npm JSON answer; text that is not JSON is undefined, for the caller's refusal. */
function parsedAnswer(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

/**
 * Reads `npm view <name>@<version> version --json`: the version itself means published, as npm 11 answers it (the
 * string) or as npm 12 does (an array of that one string); an E404 error (no such package, or no such version of it),
 * which both majors answer alike, means not published; every other answer is refused, never read as either.
 */
export function registryAnswer(npm: Npm, name: string, version: string, finished: Finished): boolean {
  const command = `npm view ${name}@${version}`;
  const answer = parsedAnswer(finished.stdout);
  if (finished.exitCode !== 0) {
    if ((answer as { error?: { code?: unknown } } | undefined)?.error?.code === "E404") return false;
    throw new Error(`${command} failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  }
  const published =
    npm.major === 11 ? answer === version : Array.isArray(answer) && answer.length === 1 && answer[0] === version;
  if (!published) throw new Error(`npm ${npm.version} answered ${command} with ${excerpt(finished.stdout)}`);
  return true;
}

function runNpm(args: readonly string[], cwd: string): Finished {
  const finished = spawnSync("npm", args, {
    cwd,
    encoding: "utf8",
    timeout: STEP_TIMEOUT_MS,
  });
  if (finished.error !== undefined) throw new Error(`npm ${args.join(" ")} did not run: ${finished.error.message}`);
  return { exitCode: finished.status ?? 1, stdout: finished.stdout, stderr: finished.stderr };
}

/** The public npm registry, asked with `npm view` by the npm on PATH, whose version the release has read. */
export function npmRegistry(npm: Npm, cwd: string): Registry {
  return {
    isPublished: (name, version) =>
      registryAnswer(npm, name, version, runNpm(["view", `${name}@${version}`, "version", "--json"], cwd)),
  };
}

/** What npm would pack from a directory. */
interface PackReport {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly size: number;
  readonly unpackedSize: number;
}

/** Whether a value is a JSON object, not an array or null. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A check a pack report fails: npm's form of the one report, the report's name, its sizes, or its files. */
type PackReportFault = "shape" | "name" | "size" | "files";

/** The first check `value` fails as the pack report of package `name`, or null when it passes every one. */
function packReportFault(value: unknown, name: string): PackReportFault | null {
  if (!isObject(value)) return "shape";
  if (value.name !== name) return "name";
  if (typeof value.size !== "number" || typeof value.unpackedSize !== "number") return "size";
  if (
    !Array.isArray(value.files) ||
    !value.files.every((file) => isObject(file) && typeof file.path === "string" && typeof file.size === "number")
  ) {
    return "files";
  }
  return null;
}

/** Throws `refuse`'s error, naming the first check `value` fails, unless it is the pack report of package `name`. */
function assertPackReport(
  value: unknown,
  name: string,
  refuse: (fault: PackReportFault) => Error,
): asserts value is PackReport {
  const fault = packReportFault(value, name);
  if (fault !== null) throw refuse(fault);
}

/** The check of a pack report that failed, as a refusal names it. */
function packReportCheck(npm: Npm, check: PackReportFault, name: string): string {
  switch (check) {
    case "shape":
      return npm.major === 11
        ? "the shape check (npm 11 answers an array of one report)"
        : "the shape check (npm 12 answers an object of one report, keyed by the package's name)";
    case "name":
      return `the name check (the report is not of ${name})`;
    case "size":
      return "the size check (size and unpackedSize are not both numbers)";
    case "files":
      return "the files check (files is not a list of paths with their sizes)";
  }
}

/**
 * Reads `npm pack <directory> --dry-run --json` of the one package `name`: npm 11 answers an array of its one report,
 * npm 12 an object whose one key is its name. Every other answer is refused, naming the npm version, the first check
 * it fails (its shape, the report's name, its sizes or its files) and the answer.
 */
export function packReportAnswer(npm: Npm, directory: string, name: string, stdout: string): PackReport {
  const refuse = (fault: PackReportFault): Error =>
    new Error(
      `npm ${npm.version} answered npm pack --dry-run of ${directory} with an answer that fails ${packReportCheck(npm, fault, name)}: ${excerpt(stdout)}`,
    );
  const answer = parsedAnswer(stdout);
  let report: unknown;
  if (npm.major === 11) {
    if (Array.isArray(answer) && answer.length === 1) report = answer[0];
  } else if (isObject(answer)) {
    const keys = Object.keys(answer);
    if (keys.length === 1) {
      if (keys[0] !== name) throw refuse("name");
      report = answer[name];
    }
  }
  assertPackReport(report, name, refuse);
  return report;
}

/** `npm pack <directory> --dry-run --json`: the tarball's files and sizes, with nothing written. */
function packReport(npm: Npm, directory: string, name: string, cwd: string): PackReport {
  const finished = runNpm(["pack", directory, "--dry-run", "--json", "--ignore-scripts"], cwd);
  if (finished.exitCode !== 0) {
    throw new Error(`npm pack --dry-run of ${directory} failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  }
  return packReportAnswer(npm, directory, name, finished.stdout);
}

/** Publishes a directory with provenance, the one call that leaves this machine. */
function npmPublish(directory: string, cwd: string, credentials: Credentials): void {
  const finished = spawnSync("npm", ["publish", directory, "--provenance", "--access", "public"], {
    cwd,
    env: { ...process.env, ...credentials },
    stdio: "inherit",
    timeout: STEP_TIMEOUT_MS,
  });
  if (finished.status !== 0) {
    throw new Error(`npm publish failed (${finished.error?.message ?? `exit ${finished.status}`})`);
  }
}

/** Builds a provider package into `outdir` with its own build.mjs, as scripts/build-packages.mjs does. */
function buildProvider(root: string, directory: string, outdir: string): void {
  const finished = spawnSync("node", ["build.mjs", "--outdir", outdir], {
    cwd: path.join(root, directory),
    encoding: "utf8",
    timeout: STEP_TIMEOUT_MS,
  });
  if (finished.status !== 0) {
    throw new Error(
      `the build of ${directory} failed (${finished.error?.message ?? `exit ${finished.status}`}): ${tail(finished.stderr ?? "")}`,
    );
  }
}

/** The url of the root package.json's `repository`, the one statement of where this repository lives. */
function repositoryUrl(root: string): string {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Json;
  const url = (manifest.repository as { url?: unknown } | undefined)?.url;
  if (typeof url !== "string") throw new Error("the root package.json has no repository url");
  return url;
}

export interface ReleaseOptions {
  /** The repository root. */
  readonly root: string;
  /** Run everything but the publish. */
  readonly dryRun: boolean;
  /** Only with `dryRun`: prepare, pack and guard every package, the versions the registry holds too. */
  readonly all?: boolean;
  /** The registry, given the npm the release reads once its credentials are out of the environment. */
  readonly registry: (npm: Npm) => Registry;
  /** Publishes one prepared directory. */
  readonly publish: (directory: string, credentials: Credentials) => void;
  /** Stages the SDK's published form into a directory that does not exist yet. */
  readonly stageSdk?: (directory: string) => Promise<void>;
  /** One line of the run's report. */
  readonly log: (line: string) => void;
  /** The changesets action's event file, where it set one. */
  readonly changesetsOutput?: string;
}

interface Prepared {
  readonly name: string;
  readonly version: string;
  readonly directory: string;
  /** Whether the registry holds this version, which only a dry run with `all` prepares. */
  readonly onRegistry: boolean;
}

/** Prepares one package's published directory under `temp`, packs it with --dry-run, prints the report and guards it. */
async function prepare(
  options: ReleaseOptions,
  npm: Npm,
  temp: string,
  directory: string,
  source: Json,
  onRegistry: boolean,
): Promise<Prepared> {
  const name = String(source.name);
  const version = String(source.version);
  const staged = path.join(temp, directory.split("/").join("__"), "package");
  if (directory === SDK_DIRECTORY) {
    if (options.stageSdk === undefined) throw new Error("the release was given no SDK staging");
    await options.stageSdk(staged);
  } else {
    const built = path.join(temp, directory.split("/").join("__"), "build");
    buildProvider(options.root, directory, built);
    writePublishedPackage({
      packageDirectory: path.join(options.root, directory),
      buildDirectory: built,
      licenseFile: path.join(options.root, "LICENSE"),
      out: staged,
      directory,
      repositoryUrl: repositoryUrl(options.root),
    });
  }
  const report = packReport(npm, staged, name, temp);
  const files = [...report.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  options.log(
    `${name}@${version}: ${files.length} files, ${report.size} bytes packed, ${report.unpackedSize} bytes unpacked`,
  );
  for (const file of files) options.log(`  ${file.path} ${file.size}`);
  if (directory !== SDK_DIRECTORY) {
    const providerManifest = JSON.parse(
      readFileSync(path.join(options.root, directory, "libredb-provider.json"), "utf8"),
    ) as Json;
    const published = JSON.parse(readFileSync(path.join(staged, "package.json"), "utf8")) as Json;
    checkOptionalDependencies(published, providerManifest);
    checkNoNativeFiles(
      name,
      files.map((file) => file.path),
      providerManifest,
    );
  }
  return { name, version, directory: staged, onRegistry };
}

/** Runs the release over every workspace package of `options.root`; see the module's docblock. */
export async function release(options: ReleaseOptions): Promise<void> {
  if (options.all === true && !options.dryRun) throw new Error("all is only a dry run's option");
  const credentials = takeCredentials();
  const temp = mkdtempSync(path.join(realpathSync(tmpdir()), "libredb-release-"));
  try {
    const npm = installedNpm(temp);
    const registry = options.registry(npm);
    const prepared: Prepared[] = [];
    for (const directory of workspacePackageDirectories(options.root)) {
      const source = JSON.parse(readFileSync(path.join(options.root, directory, "package.json"), "utf8")) as Json;
      const onRegistry = registry.isPublished(String(source.name), String(source.version));
      if (onRegistry && options.all !== true) {
        options.log(`skip ${String(source.name)}@${String(source.version)}: the registry holds it`);
        continue;
      }
      prepared.push(await prepare(options, npm, temp, directory, source, onRegistry));
    }
    if (prepared.length === 0) {
      options.log("release: every package's version is on the registry; nothing to publish");
      return;
    }
    for (const { name, version, directory, onRegistry } of prepared) {
      if (options.dryRun) {
        options.log(
          onRegistry
            ? `dry run: ${name}@${version} is on the registry, so it would not be published`
            : `dry run: ${name}@${version} would be published`,
        );
        continue;
      }
      try {
        options.publish(directory, credentials);
      } catch (error) {
        throw new Error(`the publish of ${name}@${version} from ${directory} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
      options.log(`New tag: ${name}@${version}`);
      if (options.changesetsOutput !== undefined) {
        appendFileSync(
          options.changesetsOutput,
          `${JSON.stringify({ type: "git-tag", tag: `${name}@${version}`, packageName: name })}\n`,
        );
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
    restoreCredentials(credentials);
  }
}

/** The forms of the command line: nothing, `--dry-run`, or `--dry-run` with `--all` in either order; null for any other. */
export function parseReleaseArguments(argv: readonly string[]): { dryRun: boolean; all: boolean } | null {
  if (argv.length === 0) return { dryRun: false, all: false };
  if (argv.length === 1 && argv[0] === "--dry-run") return { dryRun: true, all: false };
  if (argv.length === 2 && argv.includes("--dry-run") && argv.includes("--all")) return { dryRun: true, all: true };
  return null;
}

/** Runs the command line over `root`, the repository this script lives in unless a test plants another. */
export async function main(
  argv: readonly string[],
  root: string = path.resolve(import.meta.dir, "..", ".."),
): Promise<number> {
  const parsed = parseReleaseArguments(argv);
  if (parsed === null) {
    console.error(USAGE);
    return 2;
  }
  const { stageSdk } = await import("../../sdk/scripts/pack");
  try {
    await release({
      root,
      dryRun: parsed.dryRun,
      all: parsed.all,
      registry: (npm) => npmRegistry(npm, root),
      publish: (directory, credentials) => npmPublish(directory, path.dirname(directory), credentials),
      stageSdk,
      log: (line) => console.log(line),
      changesetsOutput: process.env.CHANGESETS_OUTPUT || undefined,
    });
    return 0;
  } catch (error) {
    console.error(`release: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
