/**
 * The published form of a provider package, and the two guards every tarball passes before any publish.
 *
 * A provider package is published as the directory `writePublishedPackage` writes, from the package's build output
 * (`node build.mjs --outdir <dir>`) and its committed files:
 * - everything the build wrote, as it wrote it, minus every file a `runtime.native` target declares (its `file` and its
 *   `libraries`): those arrive from the native package the manifest names, installed beside the provider as one of its
 *   `optionalDependencies`, and a build or a host copies them to the declared paths by base name. That is `dist/` and
 *   `THIRD_PARTY_NOTICES.txt` for every package, which are required, and each built-in sample's `asset` an engine of
 *   the manifest declares, also required, with what the build writes beside it (the sqlite package's sample carries the
 *   ATTRIBUTION.md its licence asks for), so the installed package holds the tree Studio's pack step placed;
 * - `libredb-provider.json`, the committed bytes, `LICENSE`, the repository's licence, and the package's `README.md`
 *   and `docs/` where it has them;
 * - `package.json` in its published form (`publishedPackageJson`).
 * A build that wrote one of those committed or written names is refused, as is a TypeScript file or a symbolic link
 * anywhere in the output, each by name.
 *
 * The guards read what npm would pack, so they hold for the bytes the registry receives: `checkOptionalDependencies`
 * holds the published package.json's dependency keys to the manifest's native set, and `checkNoNativeFiles` holds the
 * tarball's file list free of every declared native file.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A JSON object, as JSON.parse answers one. */
export type Json = Readonly<Record<string, unknown>>;

/** What every build writes at its output directory's root. */
const BUILD_OUTPUT = ["THIRD_PARTY_NOTICES.txt", "dist"] as const;

/** The root names the published directory takes from the package or writes itself, which no build may write. */
const NOT_BUILT = new Set(["package.json", "libredb-provider.json", "LICENSE", "README.md", "docs"]);

/** The package.json fields copied from the repository's package, in the published order. */
const COPIED_FIELDS = ["name", "version", "description", "license", "type"] as const;

/** Every package.json key that declares a dependency other than `optionalDependencies`. */
const OTHER_DEPENDENCY_KEYS = [
  "dependencies",
  "peerDependencies",
  "devDependencies",
  "bundleDependencies",
  "bundledDependencies",
] as const;

/** Files npm packs whatever `files` says, so `files` does not name them. */
const ALWAYS_PACKED = new Set(["package.json", "README.md", "LICENSE"]);

const TYPESCRIPT_FILE = /\.(?:ts|mts|cts)$/;

interface NativeTarget {
  readonly file: string;
  readonly libraries?: readonly string[];
}

interface NativePackage {
  readonly package: string;
  readonly version: string;
  readonly targets: readonly NativeTarget[];
}

/** The manifest's `runtime.native`, or an empty list where it declares none. */
function nativePackages(providerManifest: Json): readonly NativePackage[] {
  const runtime = providerManifest.runtime as { native?: readonly NativePackage[] } | undefined;
  return runtime?.native ?? [];
}

/** Every built-in sample's `asset` the manifest's engines declare, as package-relative paths. */
function declaredSampleAssets(providerManifest: Json): string[] {
  const engines = (providerManifest.engines as readonly { sample?: { asset?: string } }[] | undefined) ?? [];
  return engines.flatMap((engine) => (engine.sample?.asset === undefined ? [] : [engine.sample.asset]));
}

/** Every package-relative path a `runtime.native` target declares: each target's `file`, then its `libraries`. */
export function declaredNativeFiles(providerManifest: Json): string[] {
  return nativePackages(providerManifest).flatMap((native) =>
    native.targets.flatMap((target) => [target.file, ...(target.libraries ?? [])]),
  );
}

/** Each `runtime.native` package at its exact version, in the manifest's order. */
function nativeDependencies(providerManifest: Json): Record<string, string> {
  return Object.fromEntries(nativePackages(providerManifest).map((native) => [native.package, native.version]));
}

/** A repository url as the root package.json states it: `git+https://<host>/<path>.git`. */
const REPOSITORY_URL = /^git\+(https:\/\/[^/]+\/.+)\.git$/;

/**
 * The `homepage` and `bugs` of a published package, from the repository's url and the package's repository-relative
 * directory: the package's directory on the main branch, and the repository's issues. Every published package, the
 * SDK and each provider package, carries both, so its registry page links to its own source and to where its defects
 * are reported. A url of any other form than `git+https://<host>/<path>.git` is refused by name.
 */
export function packageLinks(repositoryUrl: string, directory: string): { homepage: string; bugs: string } {
  const web = REPOSITORY_URL.exec(repositoryUrl)?.[1];
  if (web === undefined) {
    throw new Error(`the repository url ${JSON.stringify(repositoryUrl)} is not git+https://<host>/<path>.git`);
  }
  return { homepage: `${web}/tree/main/${directory}`, bugs: `${web}/issues` };
}

/**
 * The published package.json: `name`, `version`, `description`, `license` and `type` from the repository's, then
 * `repository` (the repository's url, with `directory` the package's repository-relative directory), `homepage` and
 * `bugs` (`packageLinks`), `files`, and for a package declaring `runtime.native` its `optionalDependencies`. Every other field of the repository's package.json
 * (`private`, `scripts`, `dependencies`, `devDependencies`, the source `exports` and `types`) is left out.
 */
export function publishedPackageJson(options: {
  source: Json;
  providerManifest: Json;
  directory: string;
  repositoryUrl: string;
  files: readonly string[];
}): Record<string, unknown> {
  const published: Record<string, unknown> = {};
  for (const field of COPIED_FIELDS) {
    const value = options.source[field];
    if (typeof value !== "string") throw new Error(`${options.directory}/package.json has no string "${field}"`);
    published[field] = value;
  }
  published.repository = { type: "git", url: options.repositoryUrl, directory: options.directory };
  Object.assign(published, packageLinks(options.repositoryUrl, options.directory));
  published.files = [...options.files];
  if (nativePackages(options.providerManifest).length > 0) {
    published.optionalDependencies = nativeDependencies(options.providerManifest);
  }
  return published;
}

/**
 * Copies `relative`, a regular file or a directory of them under `from`, to the same path under `to`, skipping the
 * paths in `skipped` and refusing a symbolic link, any other kind of file and a TypeScript file by name.
 */
function copyTree(from: string, to: string, relative: string, skipped: ReadonlySet<string>): void {
  const stats = lstatSync(path.join(from, relative));
  if (stats.isSymbolicLink()) throw new Error(`${relative} is a symbolic link: a published file is a regular file`);
  if (stats.isDirectory()) {
    for (const name of readdirSync(path.join(from, relative)).sort()) {
      copyTree(from, to, `${relative}/${name}`, skipped);
    }
    return;
  }
  if (!stats.isFile()) throw new Error(`${relative} is not a regular file`);
  if (TYPESCRIPT_FILE.test(relative)) {
    throw new Error(`${relative} is a TypeScript file, which no published package holds`);
  }
  if (skipped.has(relative)) return;
  mkdirSync(path.dirname(path.join(to, relative)), { recursive: true });
  copyFileSync(path.join(from, relative), path.join(to, relative));
}

/**
 * Writes the published directory of the provider package at `packageDirectory` to `out`, which must not exist, from
 * its build output at `buildDirectory`. `directory` is the package's repository-relative directory, `providers/<name>`.
 */
export function writePublishedPackage(options: {
  packageDirectory: string;
  buildDirectory: string;
  licenseFile: string;
  out: string;
  directory: string;
  repositoryUrl: string;
}): void {
  const { packageDirectory, buildDirectory, out, directory } = options;
  const source = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8")) as Json;
  const providerManifest = JSON.parse(
    readFileSync(path.join(packageDirectory, "libredb-provider.json"), "utf8"),
  ) as Json;
  const built = readdirSync(buildDirectory).sort();
  for (const name of built) {
    if (NOT_BUILT.has(name)) {
      throw new Error(`the build of ${directory} wrote ${name}, which the published directory takes from the package`);
    }
  }
  for (const name of [...BUILD_OUTPUT, ...declaredSampleAssets(providerManifest)]) {
    if (!existsSync(path.join(buildDirectory, name))) throw new Error(`the build of ${directory} wrote no ${name}`);
  }
  if (existsSync(out)) throw new Error(`${out} already exists`);

  mkdirSync(out, { recursive: true });
  const native = new Set(declaredNativeFiles(providerManifest));
  for (const name of built) copyTree(buildDirectory, out, name, native);
  if (existsSync(path.join(packageDirectory, "docs"))) copyTree(packageDirectory, out, "docs", new Set());
  copyFileSync(path.join(packageDirectory, "libredb-provider.json"), path.join(out, "libredb-provider.json"));
  copyFileSync(options.licenseFile, path.join(out, "LICENSE"));
  if (existsSync(path.join(packageDirectory, "README.md"))) {
    copyFileSync(path.join(packageDirectory, "README.md"), path.join(out, "README.md"));
  }
  const files = readdirSync(out)
    .filter((name) => !ALWAYS_PACKED.has(name))
    .sort();
  const published = publishedPackageJson({
    source,
    providerManifest,
    directory,
    repositoryUrl: options.repositoryUrl,
    files,
  });
  writeFileSync(path.join(out, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
}

/**
 * Refuses a published package.json whose `optionalDependencies` are not exactly the manifest's `runtime.native`
 * packages at their versions (absent for a package declaring none), or which has any other dependency key.
 */
export function checkOptionalDependencies(published: Json, providerManifest: Json): void {
  const name = String(published.name);
  for (const key of OTHER_DEPENDENCY_KEYS) {
    if (key in published)
      throw new Error(`${name}: the published package.json has ${key}, and it may hold only optionalDependencies`);
  }
  const expected = nativeDependencies(providerManifest);
  const actual = published.optionalDependencies as Record<string, unknown> | undefined;
  if (Object.keys(expected).length === 0) {
    if (actual !== undefined) {
      throw new Error(`${name}: optionalDependencies must be absent for a package without runtime.native`);
    }
    return;
  }
  const problems: string[] = [];
  for (const [dependency, version] of Object.entries(expected)) {
    const stated = actual?.[dependency];
    if (stated === undefined) problems.push(`${JSON.stringify(dependency)} is missing (expected ${version})`);
    else if (stated !== version)
      problems.push(`${JSON.stringify(dependency)} is ${String(stated)}, expected ${version}`);
  }
  for (const dependency of Object.keys(actual ?? {})) {
    if (!(dependency in expected)) problems.push(`${JSON.stringify(dependency)} is not a declared native package`);
  }
  if (problems.length > 0) {
    throw new Error(`${name}: optionalDependencies must equal runtime.native: ${problems.join("; ")}`);
  }
}

/** Refuses a tarball file list (paths relative to the package root) that holds any file a native target declares. */
export function checkNoNativeFiles(name: string, files: readonly string[], providerManifest: Json): void {
  const declared = new Set(declaredNativeFiles(providerManifest));
  const present = files.filter((file) => declared.has(file));
  if (present.length > 0) throw new Error(`${name}: the tarball holds declared native files: ${present.join(", ")}`);
}
