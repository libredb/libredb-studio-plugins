#!/usr/bin/env bun
/**
 * Publishes every workspace package whose version the registry does not hold yet, with npm provenance. The release
 * workflow (.github/workflows/release.yml) runs it through the changesets action; CI runs it with `--dry-run --all` on
 * every pull request.
 *
 * Run: bun scripts/release/publish.ts [--dry-run [--all]]
 *
 * Two phases, so a refusal in any package, or in the catalog, publishes nothing:
 * 1. For each workspace package (`scripts/workspace-packages.mjs`), asks the registry for `<name>@<version>` with
 *    `npm view`; a version it holds is skipped, by name, except under `--all`, a dry run's option that prepares every
 *    package whatever the registry holds, so a change to a package whose version is already published is still packed
 *    and guarded. Each package not skipped is built and written as its published
 *    directory in a temporary directory: the SDK by its own pack staging (sdk/scripts/pack.ts, `stageSdk`), a provider
 *    package by `node build.mjs --outdir <dir>` and `writePublishedPackage` (published-form.ts). npm's own
 *    `npm pack --json` then writes the tarball beside it and lists what it holds, which is printed with its size; the
 *    tarball's sha512 must be the integrity npm reports, a provider package's manifest must be the commit's, byte for
 *    byte, and its list and package.json pass the two guards of published-form.ts.
 *    Then the provider catalog (catalog.ts) is built: the registry's latest catalog, or `catalog/seed.json` before the
 *    first, with a row for each provider version this run publishes, read from its manifest and its tarball, and the
 *    withdrawals of `catalog/withdrawals.json`. A provider version the registry holds that no catalog row names, which
 *    a run that published it and failed before its catalog leaves, is rebuilt and packed, and its row added only when
 *    its tarball's integrity is the registry's. When the catalog changes, its published directory is written and
 *    packed like a package's, at the version `1.<sequence>.0`, which the registry must not hold yet. Beside the catalog
 *    it holds `products.json` (products.ts), the engines and compatible products of every package at a version the
 *    catalog holds and does not withdraw, read from the manifest that version was published with, and `needs.json`
 *    (needs.ts), which says what each added version needs of a Studio and is a next catalog by itself when it changes.
 *    The package's files are signed (statement.ts) as `catalog.sigstore.json` before it is packed, and the tarball is
 *    held to what was signed. A need that cannot be worked out and a signature that cannot be made or does not verify
 *    thus publish nothing, and a run after one that failed later signs its catalog again. Under `--all` the
 *    directory is written and packed when the catalog does not change too, and every manifest is the repository's.
 * 2. Without `--dry-run`, each prepared tarball is published with `npm publish <tarball> --provenance --access public`,
 *    in the order of phase 1, so the registry receives the bytes the catalog's rows name. After each publish the
 *    script prints `New tag: <name>@<version>` and, where the
 *    changesets action set `CHANGESETS_OUTPUT`, appends the `git-tag` event that action reads to create the tag
 *    `<name>@<version>` and its GitHub release. The catalog is published last, after every provider version its rows
 *    name, so it never names a version the registry lacks; its version is no repository version, so it gets no tag.
 *    With `--dry-run` it prints what it would publish instead, having signed nothing, and with
 *    `--all` names each prepared package the registry already holds as one it would not publish.
 *
 * The script is idempotent: a run after a partial failure publishes only what the registry still lacks, and the
 * catalog it publishes then names every provider version the failed run published.
 *
 * It reads npm's JSON answers by the shapes of npm 11 and npm 12, chosen by the major `npm --version` names (`Npm`);
 * any other major, and any answer not of its major's shape, is refused by name. The release asks `npm --version` once,
 * after it has taken the credentials out, and hands the answer to the registry.
 *
 * The credentials are an npm token (`NODE_AUTH_TOKEN`, which the release workflow no longer sets, since every package
 * publishes through its trusted publisher), the GitHub token the changesets action passes in (`GITHUB_TOKEN`), and the
 * two variables that mint the workflow's identity token (`ACTIONS_ID_TOKEN_REQUEST_TOKEN` and
 * `ACTIONS_ID_TOKEN_REQUEST_URL`, which the job's `id-token: write` puts in every step's environment), with which npm
 * publishes and makes its provenance. `npm publish` receives all four. The child that signs the catalog
 * (sign-statement.mjs) receives the two of the identity and neither token. Every build, every released SDK's
 * validator and every other npm call, `npm --version`, `npm view` and `npm pack`, is started without them in its
 * environment: the release takes all four out of its own environment before any npm call or build and puts them back
 * when it ends. Code that runs in the release job, a build dependency's too, is trusted all the same: it could read them
 * from the release's own process, or change a file of the release.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SDK_DIRECTORY, workspacePackageDirectories } from "../workspace-packages.mjs";
import {
  type AddedRow,
  CATALOG_DIRECTORY,
  CATALOG_NAME,
  CATALOG_PLACEHOLDER_VERSION,
  type Catalog,
  catalogRow,
  catalogVersion,
  compareVersions,
  fileInTarball,
  filesInTarball,
  holdsRow,
  isExactVersion,
  nextCatalog,
  readCatalog,
  readWithdrawals,
  SEED_FILE,
  sequenceOfCatalogVersion,
  versionsWithoutRow,
  WITHDRAWALS_FILE,
  writePublishedCatalog,
} from "./catalog";
import { readLogos } from "./logos";
import {
  NEEDS_FILE,
  type NeedsInput,
  needsText,
  nextNeeds,
  readNeeds,
  type StudioRelease,
  type WorkedOutNeeds,
  workOutNeeds,
} from "./needs";
import {
  listedProviders,
  PRODUCT_FACTS_FILE,
  type ProductManifest,
  productRows,
  productsText,
  publishedRows,
  readProductFacts,
  workspaceProviders,
} from "./products";
import { checkNoNativeFiles, checkOptionalDependencies, type Json, writePublishedPackage } from "./published-form";
import { catalogStatement, checkSignedFiles, SIGNATURE_FILE, signStatement } from "./statement";

/** The provider SDK's name. */
const SDK_NAME = "@libredb/provider-sdk";

const USAGE = "Usage: bun scripts/release/publish.ts [--dry-run [--all]]";

/** How long one npm call or one package build may take. */
const STEP_TIMEOUT_MS = 600_000;

/** The catalog the registry's latest `@libredb/provider-catalog` holds. */
export interface PublishedCatalog {
  readonly version: string;
  /** Its catalog.json. */
  readonly text: string;
  /** Its needs.json, or null for a catalog published before that file existed. */
  readonly needs: string | null;
}

/** What the release asks the registry. */
export interface Registry {
  /** Whether the registry holds a package at a version. */
  isPublished(name: string, version: string): boolean;
  /** The integrity of the tarball the registry holds for a package at a version. */
  integrity(name: string, version: string): string;
  /** The bytes of the tarball the registry holds for a package at a version. */
  tarball(name: string, version: string): Uint8Array;
  /** The catalog of the registry's latest catalog version, or null while it holds none. */
  latestCatalog(): PublishedCatalog | null;
  /** Every version of the provider SDK the registry holds. */
  sdkVersions(): readonly string[];
  /** Every Studio release that states an exact provider SDK, in order, with that SDK. */
  studioReleases(): readonly StudioRelease[];
}

/** A finished child process, as the registry answer reads it. */
interface Finished {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The credentials the release holds: the npm and GitHub tokens, and the OIDC token request variables. */
const CREDENTIALS = [
  "NODE_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
] as const;

/** The credentials this process holds, by name. */
export type Credentials = Readonly<Partial<Record<(typeof CREDENTIALS)[number], string>>>;

/** The credentials that mint the workflow's identity token, the two the child that signs the catalog receives. */
export type Identity = Pick<Credentials, "ACTIONS_ID_TOKEN_REQUEST_TOKEN" | "ACTIONS_ID_TOKEN_REQUEST_URL">;

/**
 * Removes the credentials from this process's environment, which every child and every in-process build inherits,
 * and answers them, for `npm publish` and, the two of the identity, for the child that signs the catalog.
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

/**
 * Reads `npm view <spec> <field> --json` of one field of one version: npm 11 answers the value, npm 12 an array of
 * the one value. An E404 error is `undefined`, for the caller; every other failure, and an answer of neither shape or
 * not a string, is refused.
 */
function fieldAnswer(npm: Npm, command: string, finished: Finished): string | undefined {
  const answer = parsedAnswer(finished.stdout);
  if (finished.exitCode !== 0) {
    if ((answer as { error?: { code?: unknown } } | undefined)?.error?.code === "E404") return undefined;
    throw new Error(`${command} failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  }
  const value = npm.major === 11 ? answer : Array.isArray(answer) && answer.length === 1 ? answer[0] : undefined;
  if (typeof value !== "string")
    throw new Error(`npm ${npm.version} answered ${command} with ${excerpt(finished.stdout)}`);
  return value;
}

/**
 * Reads `npm view <name>@<version> dist.integrity --json`: the integrity of a version the registry holds. An E404 is
 * refused like any other failure, since the release asks only of a version it found on the registry.
 */
export function integrityAnswer(npm: Npm, name: string, version: string, finished: Finished): string {
  const command = `npm view ${name}@${version} dist.integrity`;
  const integrity = fieldAnswer(npm, command, finished);
  if (integrity === undefined) throw new Error(`${command} answered E404 for a version the registry holds`);
  return integrity;
}

/**
 * Reads `npm view @libredb/provider-catalog dist-tags.latest --json`: null while the registry holds no catalog, the
 * name unknown to it (E404) or its latest version the placeholder that created the name; the version otherwise, which
 * must be a catalog version, `1.<sequence>.0`, or is refused by name.
 */
export function latestCatalogAnswer(npm: Npm, finished: Finished): string | null {
  const command = `npm view ${CATALOG_NAME} dist-tags.latest`;
  const version = fieldAnswer(npm, command, finished);
  if (version === undefined || version === CATALOG_PLACEHOLDER_VERSION) return null;
  if (sequenceOfCatalogVersion(version) === null) {
    throw new Error(
      `the registry's latest ${CATALOG_NAME} is ${version}, neither the placeholder ${CATALOG_PLACEHOLDER_VERSION} nor a catalog version 1.<sequence>.0`,
    );
  }
  return version;
}

/**
 * Reads the list an `npm view <spec> <fields> --json` answers, which npm 11 and npm 12 answer alike where it has more
 * than one entry; `isEntry` is the form of one. A failure, an E404 too, and every other answer are refused.
 */
function listAnswer<T>(npm: Npm, command: string, finished: Finished, isEntry: (value: unknown) => value is T): T[] {
  if (finished.exitCode !== 0) {
    throw new Error(`${command} failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  }
  const answer = parsedAnswer(finished.stdout);
  if (!Array.isArray(answer) || answer.length === 0 || !answer.every(isEntry)) {
    throw new Error(`npm ${npm.version} answered ${command} with ${excerpt(finished.stdout)}`);
  }
  return answer;
}

/** Whether a value is a version npm would publish. */
function isVersion(value: unknown): value is string {
  return typeof value === "string" && isExactVersion(value);
}

/** Reads `npm view @libredb/provider-sdk versions --json`: every version of the SDK the registry holds. */
export function sdkVersionsAnswer(npm: Npm, finished: Finished): string[] {
  return listAnswer(npm, `npm view ${SDK_NAME} versions`, finished, isVersion);
}

/**
 * The Studio releases that state an exact provider SDK: 2.1.0 is the first. The range is written without `>`, which the
 * shell of Windows takes for itself in an argument of npm.
 */
const STUDIO_RELEASES = "@libredb/studio@2.1.0 - 99999";

/**
 * Reads `npm view '@libredb/studio@2.1.0 - 99999' version dependencies --json`: each Studio release with the provider
 * SDK it depends on, in order. A release that states a range, or no SDK, is refused, since a need is held against the
 * one SDK a Studio runs.
 */
export function studioReleasesAnswer(npm: Npm, finished: Finished): StudioRelease[] {
  const isRelease = (value: unknown): value is { version: string; dependencies?: Record<string, unknown> } =>
    isObject(value) && isVersion(value.version) && (value.dependencies === undefined || isObject(value.dependencies));
  return listAnswer(npm, `npm view ${STUDIO_RELEASES} version dependencies`, finished, isRelease)
    .map(({ version, dependencies }) => {
      const sdk = dependencies?.[SDK_NAME];
      if (!isVersion(sdk)) {
        throw new Error(
          `@libredb/studio@${version} states ${SDK_NAME} as ${JSON.stringify(sdk)}, not as an exact version`,
        );
      }
      return { version, sdk };
    })
    .sort((a, b) => compareVersions(a.version, b.version));
}

/**
 * The public npm registry, asked with `npm view` by the npm on PATH, whose version the release has read. A tarball is
 * fetched with `npm pack <name>@<version>`, which checks it against the registry's integrity, into a directory under
 * `temp`, and the latest catalog is read from its tarball's `package/catalog.json`.
 */
export function npmRegistry(npm: Npm, cwd: string, temp: string): Registry {
  const tarball = (name: string, version: string): Uint8Array => {
    const destination = mkdtempSync(path.join(temp, "registry-tarball-"));
    const report = packReport(npm, `${name}@${version}`, name, destination);
    return readFileSync(path.join(destination, report.filename));
  };
  return {
    tarball,
    isPublished: (name, version) =>
      registryAnswer(npm, name, version, runNpm(["view", `${name}@${version}`, "version", "--json"], cwd)),
    integrity: (name, version) =>
      integrityAnswer(npm, name, version, runNpm(["view", `${name}@${version}`, "dist.integrity", "--json"], cwd)),
    latestCatalog: () => {
      const version = latestCatalogAnswer(npm, runNpm(["view", CATALOG_NAME, "dist-tags.latest", "--json"], cwd));
      if (version === null) return null;
      const files = filesInTarball(tarball(CATALOG_NAME, version));
      const text = (file: string): string | null => {
        const bytes = files.get(file);
        return bytes === undefined ? null : Buffer.from(bytes).toString("utf8");
      };
      const catalog = text("catalog.json");
      if (catalog === null) throw new Error(`${CATALOG_NAME}@${version} holds no catalog.json`);
      return { version, text: catalog, needs: text(NEEDS_FILE) };
    },
    sdkVersions: () => sdkVersionsAnswer(npm, runNpm(["view", SDK_NAME, "versions", "--json"], cwd)),
    studioReleases: () =>
      studioReleasesAnswer(npm, runNpm(["view", STUDIO_RELEASES, "version", "dependencies", "--json"], cwd)),
  };
}

/** What npm packed: the tarball's files, its sizes, its integrity and its file name in the pack destination. */
interface PackReport {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly size: number;
  readonly unpackedSize: number;
  readonly integrity: string;
  readonly filename: string;
}

/** Whether a value is a JSON object, not an array or null. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A check a pack report fails: npm's form of the one report, the report's name, its sizes, its files or its tarball. */
type PackReportFault = "shape" | "name" | "size" | "files" | "tarball";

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
  if (
    typeof value.integrity !== "string" ||
    typeof value.filename !== "string" ||
    value.filename === "" ||
    /[/\\]/.test(value.filename)
  ) {
    return "tarball";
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
    case "tarball":
      return "the tarball check (integrity is not a string, or filename is not a file name)";
  }
}

/**
 * Reads `npm pack <spec> --pack-destination <directory> --json` of the one package `name`, `spec` a directory or a
 * registry spec: npm 11 answers an array of its one report, npm 12 an object whose one key is its name. Every other
 * answer is refused, naming the npm version, the first check it fails (its shape, the report's name, its sizes, its
 * files or its tarball) and the answer.
 */
export function packReportAnswer(npm: Npm, spec: string, name: string, stdout: string): PackReport {
  const refuse = (fault: PackReportFault): Error =>
    new Error(
      `npm ${npm.version} answered npm pack of ${spec} with an answer that fails ${packReportCheck(npm, fault, name)}: ${excerpt(stdout)}`,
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

/** `npm pack <spec> --pack-destination <destination> --json`: the tarball written into `destination`, and its report. */
function packReport(npm: Npm, spec: string, name: string, destination: string): PackReport {
  const finished = runNpm(["pack", spec, "--pack-destination", destination, "--json", "--ignore-scripts"], destination);
  if (finished.exitCode !== 0) {
    throw new Error(`npm pack of ${spec} failed (exit ${finished.exitCode}): ${tail(finished.stderr)}`);
  }
  return packReportAnswer(npm, spec, name, finished.stdout);
}

/** A tarball packed from a published directory, read back: its report and its path. */
interface Packed {
  readonly report: PackReport;
  readonly tarball: string;
}

/** The integrity npm states of a tarball's bytes. */
function integrityOf(tarball: Uint8Array): string {
  return `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
}

/**
 * Packs the published directory `staged` of package `name` into a tarball beside it, refusing a tarball whose sha512
 * is not the integrity npm reports, so the integrity a catalog row states is that of the bytes the release publishes.
 */
function packStaged(npm: Npm, staged: string, name: string): Packed {
  const report = packReport(npm, staged, name, path.dirname(staged));
  const tarball = path.join(path.dirname(staged), report.filename);
  const integrity = integrityOf(readFileSync(tarball));
  if (integrity !== report.integrity) {
    throw new Error(
      `npm pack of ${staged} reported the integrity ${report.integrity}, and its tarball's is ${integrity}`,
    );
  }
  return { report, tarball };
}

/** Prints a pack report: the package, its file count and sizes, then each file and its size in path order. */
function logReport(options: ReleaseOptions, name: string, version: string, report: PackReport): void {
  const files = [...report.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  options.log(
    `${name}@${version}: ${files.length} files, ${report.size} bytes packed, ${report.unpackedSize} bytes unpacked`,
  );
  for (const file of files) options.log(`  ${file.path} ${file.size}`);
}

/** Publishes a tarball with provenance, the one call that leaves this machine. */
function npmPublish(tarball: string, cwd: string, credentials: Credentials): void {
  const finished = spawnSync("npm", ["publish", tarball, "--provenance", "--access", "public"], {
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
  /**
   * The registry, given the npm the release reads once its credentials are out of the environment and the run's
   * temporary directory.
   */
  readonly registry: (npm: Npm, temp: string) => Registry;
  /** Publishes one prepared tarball. */
  readonly publish: (tarball: string, credentials: Credentials) => void;
  /** Signs the catalog's statement (statement.ts) and answers the signature's file. A dry run never calls it. */
  readonly sign: (statement: string, identity: Identity) => string;
  /** Works out what each version needs of a Studio (needs.ts). */
  readonly workOutNeeds: (input: NeedsInput) => WorkedOutNeeds;
  /** Stages the SDK's published form into a directory that does not exist yet. */
  readonly stageSdk?: (directory: string) => Promise<void>;
  /** One line of the run's report. */
  readonly log: (line: string) => void;
  /** The changesets action's event file, where it set one. */
  readonly changesetsOutput?: string;
}

interface Prepared {
  /** The package's repository-relative directory. */
  readonly directory: string;
  readonly name: string;
  readonly version: string;
  /** The tarball the release publishes. */
  readonly tarball: string;
  /** What npm reported of the tarball. */
  readonly report: PackReport;
  /** A provider package's manifest; null for the SDK. */
  readonly providerManifest: Json | null;
  /** Whether the registry holds this version, which only a dry run with `all` or the catalog's recovery prepares. */
  readonly onRegistry: boolean;
}

/** A provider package the registry holds at its version, which the run skipped. */
interface Held {
  readonly directory: string;
  readonly source: Json;
}

/**
 * Refuses a provider package whose tarball holds another manifest than the commit the release runs on. The manifest
 * says what the package may do, and a reviewer read the commit's: neither a build nor a step before the release may
 * change what is published of it.
 */
function checkCommittedManifest(root: string, directory: string, version: string, tarball: string): void {
  const object = `HEAD:./${directory}/libredb-provider.json`;
  const finished = spawnSync("git", ["show", object], { cwd: root, timeout: STEP_TIMEOUT_MS });
  if (finished.status !== 0) {
    throw new Error(
      `git show ${object} failed (${finished.error?.message ?? `exit ${finished.status}`}): ${tail(String(finished.stderr))}`,
    );
  }
  if (!finished.stdout.equals(fileInTarball(readFileSync(tarball), "package/libredb-provider.json"))) {
    throw new Error(`the tarball of ${version} holds another libredb-provider.json than the commit`);
  }
}

/** Prepares one package's published directory under `temp`, packs it, prints the report and guards it. */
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
  const { report, tarball } = packStaged(npm, staged, name);
  logReport(options, name, version, report);
  if (directory === SDK_DIRECTORY) {
    return { directory, name, version, tarball, report, providerManifest: null, onRegistry };
  }
  checkCommittedManifest(options.root, directory, `${name}@${version}`, tarball);
  const providerManifest = JSON.parse(
    readFileSync(path.join(options.root, directory, "libredb-provider.json"), "utf8"),
  ) as Json;
  const published = JSON.parse(readFileSync(path.join(staged, "package.json"), "utf8")) as Json;
  checkOptionalDependencies(published, providerManifest);
  checkNoNativeFiles(
    name,
    report.files.map((file) => file.path),
    providerManifest,
  );
  return { directory, name, version, tarball, report, providerManifest, onRegistry };
}

/** The files the catalog's tarball holds beside the logos, and nothing else. */
const CATALOG_FILES = [
  "LICENSE",
  "README.md",
  "catalog.json",
  SIGNATURE_FILE,
  "logo-sources.json",
  NEEDS_FILE,
  "package.json",
  "products.json",
];

/** The catalog a release publishes, its version and its tarball, or null; and the rows it or the registry's states. */
interface CatalogStep {
  readonly publish: { readonly version: string; readonly tarball: string } | null;
  readonly rows: Catalog;
}

/**
 * The row of a provider version the registry holds and no catalog row names, from its rebuilt tarball, added only when
 * the registry's integrity of it is the rebuilt tarball's.
 */
function recoveredRow(options: ReleaseOptions, registry: Registry, prepared: Prepared): AddedRow {
  const { name, version } = prepared;
  const row = catalogRow(`${name}@${version}`, prepared.providerManifest as Json, prepared.report);
  const integrity = registry.integrity(name, version);
  if (integrity !== row.integrity) {
    throw new Error(
      `${name}@${version} is on the registry and in no catalog row, and its rebuilt tarball's integrity ${row.integrity} is not the registry's ${integrity}: the release cannot state its row, so release a new version of the package`,
    );
  }
  options.log(
    `catalog: ${name}@${version} is on the registry and in no catalog row; its rebuilt tarball's integrity is the registry's, so its row is added`,
  );
  return { name, version, row };
}

/** What `step` answers, its failure told with what it means for the run: it comes before the first publish. */
function beforePublishing<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    throw new Error(`${(error as Error).message}: nothing was published, and the release can be run again`, {
      cause: error,
    });
  }
}

/**
 * The manifest of a version the registry holds, from its tarball, whose integrity must be its catalog row's. It is read
 * before anything is published.
 */
function registryManifest(registry: Registry, catalog: Catalog, name: string, version: string): ProductManifest {
  const tarball = beforePublishing(() => registry.tarball(name, version));
  const integrity = integrityOf(tarball);
  const stated = catalog.packages[name]?.[version]?.integrity;
  if (integrity !== stated) {
    throw new Error(
      `the registry's tarball of ${name}@${version} has the integrity ${integrity}, and its catalog row ${stated}`,
    );
  }
  const manifest = Buffer.from(fileInTarball(tarball, "package/libredb-provider.json")).toString("utf8");
  return JSON.parse(manifest) as ProductManifest;
}

/**
 * The text of the `products.json` published beside `catalog` (products.ts), and the logo files it may name. A package
 * this run prepared is listed by the manifest it packed, any other by the manifest of its published tarball: a row
 * states what the version it names does, also where the repository's manifest has changed since that version. The
 * hand-written facts are held to the repository's manifests, so a product the repository has renamed or removed since
 * has no row until its package's next version, and never stops the release of another package.
 */
function catalogProducts(
  options: ReleaseOptions,
  registry: Registry,
  catalog: Catalog,
  prepared: readonly Prepared[],
): { readonly text: string; readonly logos: readonly string[] } {
  const providers = workspaceProviders(options.root);
  const facts = readProductFacts(readFileSync(path.join(options.root, PRODUCT_FACTS_FILE), "utf8"), providers);
  const { listed, left } = listedProviders(catalog, providers);
  const leaveOut = (reason: string): void => options.log(`products: no row, since ${reason}`);
  left.forEach(leaveOut);
  const published = listed.map((provider) =>
    prepared.some(({ name }) => name === provider.package)
      ? provider
      : { ...provider, manifest: registryManifest(registry, catalog, provider.package, provider.version) },
  );
  const repository = productRows(providers, facts);
  const rows = publishedRows(published, repository, leaveOut);
  const logos = readLogos(options.root, repository);
  options.log(`products: ${rows.length} rows, ${logos.size} logos`);
  return { text: productsText(rows, catalogVersion(catalog.sequence), logos), logos: [...logos.values()] };
}

/**
 * The text of the `needs.json` published beside the next catalog (needs.ts): the published one's rows, the need of each
 * provider version of `added`, and the Studio releases npm holds now. Each need worked out is printed with its reason,
 * and after them each member newer than the baseline with the number of packages it holds back.
 * A dry run with `all` works out every prepared package's, so a manifest no SDK admits is found before its release; a
 * version that is not added gets no row.
 */
function catalogNeeds(
  options: ReleaseOptions,
  registry: Registry,
  temp: string,
  latest: PublishedCatalog | null,
  prepared: readonly Prepared[],
  added: readonly Prepared[],
): string {
  const published =
    latest === null || latest.needs === null
      ? null
      : readNeeds(latest.needs, `${CATALOG_NAME}@${latest.version} ${NEEDS_FILE}`);
  const sdk = prepared.find(({ directory }) => directory === SDK_DIRECTORY);
  const asked = options.all === true ? prepared.filter(({ providerManifest }) => providerManifest !== null) : added;
  const { needs, members, releasedSdk } = options.workOutNeeds({
    root: options.root,
    temp,
    registry,
    own: sdk === undefined ? null : { version: sdk.version, tarball: readFileSync(sdk.tarball) },
    added: asked.map(({ directory, name, version, providerManifest }) => ({
      directory,
      name,
      version,
      manifest: providerManifest,
    })),
  });
  for (const { name, version, sdk: needed, reason } of needs) {
    options.log(`needs: ${name}@${version} needs the SDK ${needed}: ${reason}`);
  }
  for (const { member, sdk: brought, packages } of members) {
    options.log(`needs: ${member}, new in the SDK ${brought}, holds back ${packages} of ${needs.length} packages`);
  }
  if (releasedSdk !== null) {
    options.log(
      `needs: npm holds the SDK ${releasedSdk} already, so a member this commit adds to it is judged once the SDK has its next version`,
    );
  }
  const rows = needs.filter((need) =>
    added.some(({ name, version }) => need.name === name && need.version === version),
  );
  return needsText(nextNeeds({ published, studio: registry.studioReleases(), added: rows }));
}

/**
 * Builds the next catalog (catalog.ts) from the registry's latest one, the seed, a row for each provider version
 * `prepared` holds that the registry lacks, the rows `held` and `prepared` versions the registry holds need, and the
 * withdrawals, and its needs; signs it, writes and packs its published directory, with the products beside it, under `temp` when it changes, and
 * answers it, with no publish when the registry's latest catalog already states it. A dry run with `all` packs that
 * latest catalog then, so a change to the package's other files is still packed and guarded.
 */
async function prepareCatalog(
  options: ReleaseOptions,
  npm: Npm,
  registry: Registry,
  temp: string,
  prepared: readonly Prepared[],
  held: readonly Held[],
  identity: Identity,
): Promise<CatalogStep> {
  const seed = readCatalog(readFileSync(path.join(options.root, SEED_FILE), "utf8"), SEED_FILE);
  const withdrawals = readWithdrawals(
    readFileSync(path.join(options.root, WITHDRAWALS_FILE), "utf8"),
    WITHDRAWALS_FILE,
  );
  const latest = registry.latestCatalog();
  let published: Catalog | null = null;
  if (latest !== null) {
    published = readCatalog(latest.text, `${CATALOG_NAME}@${latest.version}`);
    if (catalogVersion(published.sequence) !== latest.version) {
      throw new Error(`${CATALOG_NAME}@${latest.version} holds the sequence ${published.sequence}, not its version's`);
    }
  }
  const known = published ?? seed;
  const added: AddedRow[] = [];
  const addedVersions: Prepared[] = [];
  for (const one of prepared) {
    if (one.providerManifest === null) continue;
    if (!one.onRegistry) {
      addedVersions.push(one);
      added.push({
        name: one.name,
        version: one.version,
        row: catalogRow(`${one.name}@${one.version}`, one.providerManifest, one.report),
      });
    } else if (!holdsRow(known, one.name, one.version)) {
      addedVersions.push(one);
      added.push(recoveredRow(options, registry, one));
    }
  }
  for (const { directory, source } of held) {
    if (holdsRow(known, String(source.name), String(source.version))) continue;
    const one = await prepare(options, npm, temp, directory, source, true);
    addedVersions.push(one);
    added.push(recoveredRow(options, registry, one));
  }
  const needs = beforePublishing(() => catalogNeeds(options, registry, temp, latest, prepared, addedVersions));
  const next = nextCatalog({ published, seed, added, withdrawals, needsChanged: needs !== latest?.needs });
  const pack = (catalog: Catalog): string =>
    packCatalog(options, npm, registry, temp, prepared, catalog, needs, identity);
  if (next === null) {
    if (options.all === true) pack(known);
    options.log(`catalog: ${CATALOG_NAME}@${latest?.version} states every row, withdrawal and need; no new catalog`);
    return { publish: null, rows: known };
  }
  const version = catalogVersion(next.sequence);
  if (registry.isPublished(CATALOG_NAME, version)) {
    throw new Error(`${CATALOG_NAME}@${version} is on the registry, and it is not the registry's latest catalog`);
  }
  const tarball = pack(next);
  const rows = Object.values(next.packages).reduce((total, versions) => total + Object.keys(versions).length, 0);
  options.log(`catalog: ${CATALOG_NAME}@${version}, sequence ${next.sequence}, ${rows} rows, ${added.length} added`);
  return { publish: { version, tarball }, rows: next };
}

/**
 * Writes the published directory of `catalog`, its products and its needs under `temp`, signs it and packs it; answers
 * its tarball. A dry run has no identity to sign with and packs a stand-in in the signature's place.
 */
function packCatalog(
  options: ReleaseOptions,
  npm: Npm,
  registry: Registry,
  temp: string,
  prepared: readonly Prepared[],
  catalog: Catalog,
  needs: string,
  identity: Identity,
): string {
  const version = catalogVersion(catalog.sequence);
  const products = catalogProducts(options, registry, catalog, prepared);
  const staged = path.join(temp, CATALOG_DIRECTORY, "package");
  writePublishedCatalog({
    sourceDirectory: path.join(options.root, CATALOG_DIRECTORY),
    licenseFile: path.join(options.root, "LICENSE"),
    out: staged,
    repositoryUrl: repositoryUrl(options.root),
    catalog,
    products: products.text,
    needs,
  });
  const statement = catalogStatement(staged, catalog.sequence);
  const named = products.logos.length + CATALOG_FILES.length - 1;
  if (options.dryRun) {
    options.log(`dry run: ${CATALOG_NAME}@${version} is not signed; its statement names ${named} files`);
  }
  const signature = options.dryRun
    ? '{"unsigned":"dry run"}'
    : beforePublishing(() => options.sign(statement, identity));
  writeFileSync(path.join(staged, SIGNATURE_FILE), signature);
  const { report, tarball } = packStaged(npm, staged, CATALOG_NAME);
  logReport(options, CATALOG_NAME, version, report);
  const files = report.files.map((file) => file.path).sort();
  const expected = [...CATALOG_FILES, ...products.logos.map((file) => `logos/${file}`)].sort();
  if (files.join("\n") !== expected.join("\n")) {
    throw new Error(`${CATALOG_NAME}@${version}: the tarball holds ${files.join(", ")}, not ${expected.join(", ")}`);
  }
  checkSignedFiles(readFileSync(tarball), statement);
  return tarball;
}

/** Runs the release over every workspace package of `options.root`; see the module's docblock. */
export async function release(options: ReleaseOptions): Promise<void> {
  if (options.all === true && !options.dryRun) throw new Error("all is only a dry run's option");
  const credentials = takeCredentials();
  const temp = mkdtempSync(path.join(realpathSync(tmpdir()), "libredb-release-"));
  try {
    const npm = installedNpm(temp);
    const registry = options.registry(npm, temp);
    const prepared: Prepared[] = [];
    const held: Held[] = [];
    for (const directory of workspacePackageDirectories(options.root)) {
      const source = JSON.parse(readFileSync(path.join(options.root, directory, "package.json"), "utf8")) as Json;
      const onRegistry = registry.isPublished(String(source.name), String(source.version));
      if (onRegistry && options.all !== true) {
        options.log(`skip ${String(source.name)}@${String(source.version)}: the registry holds it`);
        if (directory !== SDK_DIRECTORY) held.push({ directory, source });
        continue;
      }
      prepared.push(await prepare(options, npm, temp, directory, source, onRegistry));
    }
    const { ACTIONS_ID_TOKEN_REQUEST_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL } = credentials;
    const identity = { ACTIONS_ID_TOKEN_REQUEST_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL };
    const step = await prepareCatalog(options, npm, registry, temp, prepared, held, identity);
    const withoutRow = versionsWithoutRow(
      step.rows,
      prepared
        .filter((one) => one.providerManifest !== null && !one.onRegistry)
        .map((one) => ({ name: one.name, version: one.version, integrity: one.report.integrity })),
    );
    if (withoutRow.length > 0) {
      throw new Error(`the catalog names no row of ${withoutRow.join(", ")} with its tarball's integrity`);
    }
    const catalog = step.publish;
    if (prepared.length === 0 && catalog === null) {
      options.log("release: every package's version is on the registry; nothing to publish");
      return;
    }
    for (const { name, version, tarball, onRegistry } of prepared) {
      if (options.dryRun) {
        options.log(
          onRegistry
            ? `dry run: ${name}@${version} is on the registry, so it would not be published`
            : `dry run: ${name}@${version} would be published`,
        );
        continue;
      }
      try {
        options.publish(tarball, credentials);
      } catch (error) {
        throw new Error(`the publish of ${name}@${version} from ${tarball} failed: ${(error as Error).message}`, {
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
    if (catalog === null) return;
    if (options.dryRun) {
      options.log(`dry run: ${CATALOG_NAME}@${catalog.version} would be published, last`);
      return;
    }
    try {
      options.publish(catalog.tarball, credentials);
    } catch (error) {
      throw new Error(
        `the publish of ${CATALOG_NAME}@${catalog.version} from ${catalog.tarball} failed: ${(error as Error).message}`,
        { cause: error },
      );
    }
    options.log(`Published the catalog: ${CATALOG_NAME}@${catalog.version}`);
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
      registry: (npm, temp) => npmRegistry(npm, root, temp),
      publish: (tarball, credentials) => npmPublish(tarball, path.dirname(tarball), credentials),
      // HOME is where the package that signs keeps the public Sigstore's trust root.
      sign: (statement, identity) =>
        signStatement(statement, { PATH: process.env.PATH, HOME: process.env.HOME, ...identity }),
      workOutNeeds,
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
