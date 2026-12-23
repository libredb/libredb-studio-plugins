#!/usr/bin/env bun
/**
 * Packs the provider SDK, this package, into a tarball of built ES modules with declarations, which a developer outside
 * the repository installs with npm and builds a provider against under Node or Bun. Moved from libredb-studio's
 * scripts/sdk-pack.ts.
 *
 * The package's manifest points `types` and every `exports` entry at the SDK's TypeScript source, and every
 * in-repository consumer (the provider packages' builds and tests, the type check and Bun's tests and scripts)
 * resolves that source. The packed manifest must point at `dist/` instead. It is written here, at pack time, by one
 * rule over the package's manifest (`publishedManifest`), and the package's manifest never changes:
 * - Standard conditional exports (`types` and `default` targets under `dist/`) would make every one of those consumers
 *   read `dist/`, so the packages would build and test against a build output, failing when it is absent and passing
 *   silently when it is stale.
 * - A custom condition listed first selects the source only in a tool configured with it (`bun --conditions`,
 *   esbuild's `conditions`, TypeScript's `customConditions`); an unconfigured tool would read `dist/` without a word.
 * - `publishConfig.exports` and `publishConfig.types` are copied into the tarball verbatim by both packers, npm 11 and
 *   `bun pm pack`, so the tarball's `exports` would name source files it does not hold.
 *
 * The build and the staged package live in a temporary directory outside the repository, removed when the pack ends,
 * so nothing is written under sdk/: a package-local `dist/` would be linted and taken by the root type check.
 *
 * The build is tsdown's `build()`, run once for the modules and once for the declarations (`stageSdk` says why), with
 * every option stated, the build tsconfig named (tsconfig.build.json) and the SDK directory as its `cwd`. tsdown reads
 * the package.json of that directory: it keeps its `dependencies` and `peerDependencies` external, as the build also
 * states, and takes the output extension from its `type`. tsdown rather than tsup, because tsup does not support
 * TypeScript 7 and will not (egoist/tsup#1405); tsdown writes the declarations with TypeScript 7's own compiler.
 *
 * The packed package is the published form the repository's release script (scripts/release/publish.ts) publishes: the
 * manifest drops `private`, `scripts` and `devDependencies`, which describe the repository's package and not the
 * published one, and gains `repository`, the root package.json's url with `directory` set to `sdk`, which npm's
 * provenance checks against the repository that built it, then `homepage` and `bugs`, written by the provider
 * packages' rule (`packageLinks` in scripts/release/published-form.ts). Besides its entries the package carries three
 * fixtures of tests/fixtures/ under `./fixtures/`, which Studio's tests read from the installed SDK.
 *
 * Installing the tarball needs its dependency, ajv, from a registry or as a tarball beside it; the pack test
 * (tests/pack.test.ts) packs ajv's closure from the repository's install and installs offline.
 * Its optional peer, @grpc/grpc-js, is needed only by a consumer that imports the `/grpc` entry: the build keeps it
 * external, as it keeps the dependency, and the pack test installs one consumer with it and one without.
 *
 * Run, from this package's directory: bun run pack -- --out <dir>
 * `<dir>` is resolved against the working directory and created when absent. The tarball's absolute path is the only
 * line on standard output. A refusal is one `pack: <sentence>` line on standard error and exit 1, followed by what the
 * build logged when a published file is missing; a command line other than `--out <dir>` prints the usage line and exits
 * 2 before any build.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InlineConfig, Logger, Rolldown } from "tsdown";
import { packageLinks } from "../../scripts/release/published-form";

/** The SDK's directory, this package's root. */
export const SDK_DIRECTORY = path.resolve(import.meta.dir, "..");

/** The repository root, which holds the licence the tarball carries. */
const REPO_ROOT = path.resolve(SDK_DIRECTORY, "..");

/** The compiler options the build reads, named so no tool discovers them and the build inherits nothing else. */
export const SDK_BUILD_TSCONFIG = path.join(SDK_DIRECTORY, "tsconfig.build.json");

/**
 * The SDK's two documents, the provider author's guide and the provider contract, copied to the package's root as they
 * are, so a developer who installs the tarball reads the rules the SDK was built with.
 */
const SDK_DOCUMENTS = ["README.md", "CONTRACT.md"] as const;

const USAGE = "Usage: bun run pack -- --out <dir>";

/** A package manifest, as JSON.parse answers it. */
type Manifest = Readonly<Record<string, unknown>>;

/** The one form of the command line, `--out <dir>`, or null for any other. */
export function parsePackArguments(argv: readonly string[]): { out: string } | null {
  const [flag, out, ...rest] = argv;
  if (flag !== "--out" || out === undefined || out.startsWith("--") || rest.length > 0) return null;
  return { out };
}

/** The manifest fields that describe the repository's package and are left out of the published one. */
const REPOSITORY_ONLY_FIELDS = new Set(["private", "scripts", "devDependencies"]);

/** The directory of the fixtures the package publishes, and where they are published under dist/. */
const FIXTURES_SOURCE = "./tests/fixtures/";
const FIXTURES_PUBLISHED = "fixtures/";

/** The `repository` field of a published package: where npm's provenance says the package was built from. */
export interface Repository {
  readonly type: "git";
  readonly url: string;
  readonly directory: string;
}

/**
 * The source of an export: `./src/<p>.ts` or `./src/<p>.json`, whose source path is `src/<p>` plus the extension and
 * whose published stem under dist/ is `<p>`; or `./tests/fixtures/<p>.json`, published at `fixtures/<p>`. Null for any
 * other value.
 */
function sourceTarget(target: unknown): { source: string; stem: string; extension: ".ts" | ".json" } | null {
  if (typeof target !== "string") return null;
  if (target.startsWith(FIXTURES_SOURCE)) {
    const rest = target.slice(FIXTURES_SOURCE.length);
    if (!rest.endsWith(".json") || rest.length === ".json".length) return null;
    const inner = rest.slice(0, -".json".length);
    return { source: `tests/fixtures/${inner}`, stem: `${FIXTURES_PUBLISHED}${inner}`, extension: ".json" };
  }
  if (!target.startsWith("./src/")) return null;
  for (const extension of [".ts", ".json"] as const) {
    if (target.endsWith(extension) && target.length > "./src/".length + extension.length) {
      const stem = target.slice("./src/".length, -extension.length);
      return { source: `src/${stem}`, stem, extension };
    }
  }
  return null;
}

/** The manifest's `exports` object; a manifest that is not an ES module or has no exports object is refused. */
function exportsOf(manifest: Manifest): Readonly<Record<string, unknown>> {
  if (manifest.type !== "module") {
    throw new Error(`the SDK's package.json "type" is ${JSON.stringify(manifest.type)}, not "module"`);
  }
  const exports = manifest.exports;
  if (exports === null || typeof exports !== "object" || Array.isArray(exports)) {
    throw new Error("the SDK's package.json has no exports object");
  }
  return exports as Readonly<Record<string, unknown>>;
}

/**
 * Each `exports` entry's subpath and source target; an entry that is not one TypeScript or JSON file under src/, or one
 * JSON file under tests/fixtures/, is refused.
 */
function sourceEntries(
  manifest: Manifest,
): { subpath: string; source: string; stem: string; extension: ".ts" | ".json" }[] {
  return Object.entries(exportsOf(manifest)).map(([subpath, target]) => {
    const source = sourceTarget(target);
    if (source === null) {
      throw new Error(
        `exports ${JSON.stringify(subpath)} is ${JSON.stringify(target)}, not one TypeScript or JSON file under ./src/ nor one JSON file under ${FIXTURES_SOURCE}`,
      );
    }
    return { subpath, ...source };
  });
}

/**
 * The manifest the tarball carries: the repository's, with `types` and each `exports` entry `./src/<p>.ts` pointed at
 * `./dist/<p>.d.ts` and `{ "types": "./dist/<p>.d.ts", "default": "./dist/<p>.js" }`, each entry `./src/<p>.json` at
 * `./dist/<p>.json` and each entry `./tests/fixtures/<p>.json` at `./dist/fixtures/<p>.json`; without `private`,
 * `scripts` and `devDependencies`; and with `repository` last. Every other field is copied as it is, in its order.
 */
export function publishedManifest(manifest: Manifest, repository: Repository): Record<string, unknown> {
  const exports = Object.fromEntries(
    sourceEntries(manifest).map(({ subpath, stem, extension }) => [
      subpath,
      extension === ".json" ? `./dist/${stem}.json` : { types: `./dist/${stem}.d.ts`, default: `./dist/${stem}.js` },
    ]),
  );
  const types = sourceTarget(manifest.types);
  if (types === null || types.extension !== ".ts") {
    throw new Error(`types is ${JSON.stringify(manifest.types)}, not one TypeScript file under ./src/`);
  }
  const published: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(manifest)) {
    if (REPOSITORY_ONLY_FIELDS.has(field)) continue;
    if (field === "exports") published[field] = exports;
    else if (field === "types") published[field] = `./dist/${types.stem}.d.ts`;
    else published[field] = value;
  }
  published.repository = repository;
  Object.assign(published, packageLinks(repository.url, repository.directory));
  return published;
}

/**
 * The SDK's `repository`: the url of the root package.json's `repository`, the one statement of where this repository
 * lives, with `directory` set to the SDK's directory. A root manifest without a string url is refused.
 */
export function sdkRepository(): Repository {
  const root = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as Manifest;
  const url = (root.repository as { url?: unknown } | undefined)?.url;
  if (typeof url !== "string") throw new Error("the root package.json has no repository url");
  return { type: "git", url, directory: path.relative(REPO_ROOT, SDK_DIRECTORY).split(path.sep).join("/") };
}

/** What the build makes: the tsdown entries, keyed by their path under dist/, and the files copied as they are. */
export interface BuildPlan {
  readonly entries: Readonly<Record<string, string>>;
  readonly copies: readonly { readonly from: string; readonly to: string }[];
}

/** The build entry of each TypeScript entry and the copy of each JSON entry, as absolute paths under `sdkDirectory`. */
export function buildPlan(manifest: Manifest, sdkDirectory: string): BuildPlan {
  const entries: Record<string, string> = {};
  const copies: { from: string; to: string }[] = [];
  for (const { source, stem, extension } of sourceEntries(manifest)) {
    const from = path.join(sdkDirectory, ...`${source}${extension}`.split("/"));
    if (extension === ".ts") entries[stem] = from;
    else copies.push({ from, to: path.join("dist", ...`${stem}${extension}`.split("/")) });
  }
  return { entries, copies };
}

/** Every published target, as `<field> <target>`, that the staged package at `stagedDirectory` does not hold. */
export function missingPublishedFiles(published: Manifest, stagedDirectory: string): string[] {
  const targets: { label: string; target: string }[] = [{ label: "types", target: published.types as string }];
  for (const [subpath, target] of Object.entries(published.exports as Record<string, unknown>)) {
    const label = `exports[${JSON.stringify(subpath)}]`;
    if (typeof target === "string") targets.push({ label, target });
    else {
      for (const [condition, leaf] of Object.entries(target as Record<string, string>)) {
        targets.push({ label: `${label}.${condition}`, target: leaf });
      }
    }
  }
  return targets
    .filter(({ target }) => !existsSync(path.join(stagedDirectory, ...target.split("/"))))
    .map(({ label, target }) => `${label} ${target}`);
}

/** A tsdown logger that prints nothing and adds each message to `log` as one `<level>: <message>` line. */
function recordingLogger(log: string[]): Logger {
  const record =
    (level: string) =>
    (...messages: unknown[]) => {
      log.push(`${level}: ${messages.filter((message) => message !== undefined && message !== false).join(" ")}`);
    };
  return {
    level: "info",
    info: record("info"),
    warn: record("warn"),
    warnOnce: record("warn"),
    error: record("error"),
    success: record("info"),
    clearScreen: () => {},
  };
}

/**
 * Builds the SDK's published form into `staged`, a directory that must not exist yet: the built entries, the copied JSON
 * files, the licence, the two documents and the published package.json. The release script publishes this directory.
 * A build that ends without a published file is refused with the file's name and everything the build logged. `plugins`
 * run beside the build's own; only the build's test gives any.
 */
export async function stageSdk(staged: string, plugins: readonly Rolldown.Plugin[] = []): Promise<void> {
  const manifest = JSON.parse(readFileSync(path.join(SDK_DIRECTORY, "package.json"), "utf8")) as Manifest;
  const published = publishedManifest(manifest, sdkRepository());
  const plan = buildPlan(manifest, SDK_DIRECTORY);
  if (existsSync(staged)) throw new Error(`${staged} already exists`);
  const { build } = await import("tsdown");
  const log: string[] = [];
  const options: InlineConfig = {
    config: false,
    cwd: SDK_DIRECTORY,
    entry: { ...plan.entries },
    outDir: path.join(staged, "dist"),
    clean: false,
    format: ["esm"],
    platform: "node",
    target: "node24",
    sourcemap: false,
    minify: false,
    nodeProtocol: false,
    deps: {
      neverBundle: [
        ...Object.keys((manifest.dependencies ?? {}) as Record<string, string>),
        ...Object.keys((manifest.peerDependencies ?? {}) as Record<string, string>),
      ],
    },
    outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
    tsconfig: SDK_BUILD_TSCONFIG,
    publint: false,
    exports: false,
    report: false,
    // tsdown's global logger, which `customLogger` does not replace, prints on standard output.
    logLevel: "silent",
    customLogger: recordingLogger(log),
    // The bundler's own logs do not go through tsdown's logger, and its default handler prints them.
    inputOptions: {
      onLog: (level, entry) => {
        log.push(`${level}: ${entry.message}`);
      },
    },
    plugins: [...plugins],
  };
  // Two builds, the modules and then the declarations. In one build with both, rolldown-plugin-dts 0.31.0 writes an
  // entry's declaration only if the bundler already knows the module as an entry when it transforms it. rolldown 1.5.0
  // resolves its entries while it loads modules, so an entry that src/index.ts imports could be transformed first, and
  // its declaration was left out without a word (https://github.com/sxzz/rolldown-plugin-dts/issues/419). With
  // `dtsOnly` the declarations are the bundler's entries, so the order does not matter.
  await build({ ...options, dts: false });
  await build({ ...options, dts: { dtsOnly: true } });
  for (const copy of plan.copies) {
    mkdirSync(path.dirname(path.join(staged, copy.to)), { recursive: true });
    copyFileSync(copy.from, path.join(staged, copy.to));
  }
  copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(staged, "LICENSE"));
  for (const document of SDK_DOCUMENTS) {
    copyFileSync(path.join(SDK_DIRECTORY, document), path.join(staged, document));
  }
  writeFileSync(path.join(staged, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
  const missing = missingPublishedFiles(published, staged);
  if (missing.length > 0) {
    throw new Error(`the built package lacks ${missing.join(", ")}\nThe build logged:\n${log.join("\n")}`);
  }
}

/** Builds the SDK into a staged package outside the repository, packs it into `out` and answers the tarball's path. */
export async function packSdk(out: string): Promise<string> {
  const temp = mkdtempSync(path.join(realpathSync(tmpdir()), "libredb-sdk-pack-"));
  try {
    const staged = path.join(temp, "package");
    await stageSdk(staged);
    mkdirSync(out, { recursive: true });
    const pack = Bun.spawnSync([process.execPath, "pm", "pack", "--quiet", "--ignore-scripts", "--destination", out], {
      cwd: staged,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (pack.exitCode !== 0) {
      throw new Error(`bun pm pack exited ${pack.exitCode}: ${pack.stderr.toString().trim()}`);
    }
    return pack.stdout.toString().trim();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parsePackArguments(argv);
  if (parsed === null) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(await packSdk(path.resolve(parsed.out)));
    return 0;
  } catch (error) {
    console.error(`pack: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
