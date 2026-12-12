/**
 * A workspace package imports only what it declares, depends on no other provider package, and builds by running a
 * module it holds.
 *
 * Every module a package holds, outside `node_modules` (its source, its tests and the build modules its `build` script
 * runs), imports its own files, Node built-ins, the names its `package.json` declares and `@libredb/provider-sdk`; a
 * module of its tests may also import a `bun:` module such as `bun:test`. A module outside the package's `src/` and
 * `tests/` imports no `child_process`, so a build module starts no program by a specifier the rule reads. A built-in
 * is a name of Node.js's list as libredb-studio commits it (scripts/tests/helpers/node-builtins.ts), never what the
 * running runtime serves, so `bun`, `ws` and `undici`, which Bun serves as built-ins, are undeclared names. Nothing in
 * a package imports an `@/` path or climbs out of its directory, so a package never depends on another package's
 * internals, and moving it to a repository of its own changes no import. No package depends on another provider
 * package: the SDK alone, and the provider kit (`@libredb/provider-kit`) in a package's tests and `devDependencies`
 * only, every module a package holds read as the import rule reads it.
 *
 * A package's `build` script is `node <file>` for a JavaScript module it holds outside `src/` and `tests/`, named by a
 * path of letters, digits, `.`, `_`, `-` and `/` with no `..` segment and judged against the package's listing, and
 * the package has no `prebuild` or `postbuild` script, which `bun run build` runs around it, and no `bunfig.toml` in
 * any case of its letters, which can make that `node` run Bun. So the modules a build runs are judged by the rule
 * above like the package's source, by the specifiers the scanner reads: a computed `import()` or a `createRequire`
 * call is not read, and a build module may import the package's own `src/`, where `child_process` is allowed. Nothing
 * more is claimed.
 *
 * Specifiers are read with scripts/tests/helpers/module-specifiers.ts (the TypeScript compiler's `preProcessFile`), so
 * a path in a comment or a string is never one.
 * Ported from libredb-studio's tests/unit/package-imports.test.ts, its package half; its core half reads
 * libredb-studio's own tree.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { workspacePackageDirectories } from "../../workspace-packages.mjs";
import { isSourcePath, moduleSpecifiers } from "../helpers/module-specifiers";
import { isNodeBuiltin, NODE_BUILTIN_MODULES } from "../helpers/node-builtins";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot } from "../helpers/planted-root";

const SDK = "@libredb/provider-sdk";
/** The provider kit, which a package's tests may import. */
const KIT = "@libredb/provider-kit";

/** Every source file under `directory` of `root`, as sorted repository-relative POSIX paths; none when it is absent. */
function sourceFilesUnder(root: string, directory: string): string[] {
  return readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && isSourcePath(entry.name))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .filter((file) => !file.split("/").includes("node_modules"))
    .sort();
}

type Manifest = Record<string, unknown> & { readonly name?: unknown; readonly scripts?: unknown };

/** Every workspace package under `root` with its parsed package.json, in directory order. */
function workspacePackageManifests(root: string): { readonly directory: string; readonly manifest: Manifest }[] {
  return workspacePackageDirectories(root).map((directory: string) => ({
    directory,
    manifest: JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8")) as Manifest,
  }));
}

/** The names `manifest` declares in `field`, none when the field is absent. */
function declaredIn(manifest: Manifest, field: string): string[] {
  const members = manifest[field];
  return isRecord(members) ? Object.keys(members) : [];
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
}

/**
 * The built-in that starts another program. A build module outside a package's `src/` and `tests/` imports none, since
 * a program it started would be found on the workspace's `PATH`, which no import declares; a provider's own source may
 * (a driver run in a child process).
 */
const STARTS_A_PROGRAM: ReadonlySet<string> = new Set(["child_process", "node:child_process"]);

/** Why `specifier` in package file `file` breaks the package import rule, or null when it keeps it. */
function packageSpecifierFailure(
  file: string,
  specifier: string,
  directory: string,
  declared: ReadonlySet<string>,
): string | null {
  const isTest = file.startsWith(`${directory}/tests/`);
  if (!isTest && !file.startsWith(`${directory}/src/`) && STARTS_A_PROGRAM.has(specifier)) {
    return `${file} imports "${specifier}", which starts a program, outside the package's src/ and tests/: a build module starts no program`;
  }
  if (specifier.startsWith("/")) return `${file} imports "${specifier}", a path out of ${directory}`;
  if (specifier.startsWith(".")) {
    const target = path.posix.join(path.posix.dirname(file), specifier);
    return target.startsWith(`${directory}/`) ? null : `${file} imports "${specifier}", a path out of ${directory}`;
  }
  if (specifier.startsWith("@/")) return `${file} imports "${specifier}", an alias no package resolves`;
  if (specifier.startsWith("bun:")) {
    return isTest ? null : `${file} imports "${specifier}", a Bun runtime module, outside the package's tests`;
  }
  // Node.js's list as libredb-studio commits it, never this runtime's own check: Bun also serves `bun`, `ws` and `undici`.
  if (isNodeBuiltin(specifier)) return null;
  const name = packageNameOf(specifier);
  if (name === SDK || declared.has(name)) return null;
  return `${file} imports "${specifier}", which ${directory}/package.json does not declare`;
}

/**
 * Every breach of the package import rule under `root`, sorted. Every module of a package's directory is read, outside
 * `node_modules`: its source, its tests and the build modules its `build` script runs, a module under `tests/` judged
 * as a test and every other as source.
 */
function packageImportFailures(root: string): string[] {
  const failures: string[] = [];
  for (const { directory, manifest } of workspacePackageManifests(root)) {
    const declared = new Set(
      ["dependencies", "peerDependencies", "devDependencies"].flatMap((field) => declaredIn(manifest, field)),
    );
    for (const file of sourceFilesUnder(root, directory)) {
      for (const specifier of moduleSpecifiers(readFileSync(path.join(root, file), "utf8"))) {
        const failure = packageSpecifierFailure(file, specifier, directory, declared);
        if (failure !== null) failures.push(failure);
      }
    }
  }
  return failures.sort();
}

/**
 * The breaches of the import rule this repository holds today, each by its exact sentence with its reason: a closed
 * list that only shrinks, since a test below fails on an entry that no longer names a breach.
 */
const KNOWN_BREACHES: Readonly<Record<string, string>> = {
  'sdk/scripts/pack.ts imports "../../scripts/release/published-form", a path out of sdk':
    "the SDK's pack staging reads its homepage and bugs links from the release script's packageLinks, so the SDK's tooling depends on the repository's scripts; moving packageLinks into sdk/scripts, which the release script may import, ends it",
};

const PROVIDER_PACKAGE_PREFIX = "@libredb/provider-";
const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"];

/**
 * Every way a workspace package under `root` depends on another provider package, sorted:
 * a name starting `@libredb/provider-` that a module of the package imports, or that its `package.json`
 * declares, other than the SDK and its own name. The modules read are those of {@link packageImportFailures}, every
 * module outside `node_modules`, a module under `tests/` as a test and every other, a build module among them, as
 * source. The kit is admitted in a package's tests and in its `devDependencies` only. The kit's own package is outside
 * the rule, and its rule is the kit's.
 */
function providerDependenceFailures(root: string): string[] {
  const failures: string[] = [];
  for (const { directory, manifest } of workspacePackageManifests(root)) {
    if (manifest.name === KIT) continue;
    const foreign = (name: string): boolean =>
      name.startsWith(PROVIDER_PACKAGE_PREFIX) && name !== SDK && name !== manifest.name;
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of declaredIn(manifest, field).filter(foreign)) {
        if (name !== KIT)
          failures.push(`${directory}/package.json declares "${name}" in ${field}, another provider package`);
        else if (field !== "devDependencies") {
          failures.push(
            `${directory}/package.json declares "${name}" in ${field}, and the kit belongs in devDependencies only`,
          );
        }
      }
    }
    for (const file of sourceFilesUnder(root, directory)) {
      const isTest = file.startsWith(`${directory}/tests/`);
      for (const specifier of moduleSpecifiers(readFileSync(path.join(root, file), "utf8"))) {
        const name = packageNameOf(specifier);
        if (!foreign(name)) continue;
        if (name !== KIT) failures.push(`${file} imports "${specifier}", another provider package`);
        else if (!isTest) failures.push(`${file} imports "${specifier}", the kit, which only a package's tests import`);
      }
    }
  }
  return failures.sort();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The one form of a `build` script: `node` and one path, the pack step's own arguments appended after it. */
const BUILD_FORM = /^node (\S+)$/;
/**
 * The characters a build path may hold: letters, digits, `.`, `_`, `-` and `/`. The pack step runs the script through
 * Bun's shell, which would read any other, such as `;`, `|`, `&`, `$`, a quote or a bracket, as shell syntax.
 */
const BUILD_PATH = /^[A-Za-z0-9._/-]+$/;
/** The extensions of a JavaScript module node runs without a loader. */
const BUILD_MODULE = /\.(mjs|js|cjs)$/;

/**
 * Why `script`, the `build` script of the package at `directory`, does not run a build module the package holds, or
 * null when it does. The path holds only the characters of {@link BUILD_PATH}, does not start with `/` and has no `..`
 * segment, so the shell reads it as one plain path. The module is judged against the package's listing (`files`, its
 * repository-relative source files), never by opening its path, so a link, a directory or a missing path are alike no
 * file of the package on every platform.
 */
function buildScriptFailure(directory: string, script: unknown, files: readonly string[]): string | null {
  const where = `${directory}/package.json scripts.build`;
  const match = typeof script === "string" ? BUILD_FORM.exec(script) : null;
  if (match === null) return `${where} is ${JSON.stringify(script)}, not node <file>: run a module the package holds`;
  const written = match[1] as string;
  if (!BUILD_PATH.test(written)) {
    return `${where} runs ${written}, which holds a character other than a letter, a digit, '.', '_', '-' or '/'`;
  }
  const file = path.posix.normalize(written);
  if (file === ".." || file.startsWith("../") || file.startsWith("/")) {
    return `${where} runs ${file}, a path out of ${directory}`;
  }
  if (written.split("/").includes("..")) return `${where} runs ${written}, which holds a '..' segment`;
  if (file.startsWith("src/") || file.startsWith("tests/")) {
    return `${where} runs ${file}, which lies in the package's src/ or tests/: run a build module outside them`;
  }
  if (!BUILD_MODULE.test(file)) return `${where} runs ${file}, which is not a JavaScript module (.mjs, .js or .cjs)`;
  return files.includes(`${directory}/${file}`)
    ? null
    : `${where} runs ${file}, which is no regular file of ${directory}`;
}

/**
 * Every workspace package under `root` whose build breaks the build rule, sorted: a `build` script that is not
 * `node <file>` for a JavaScript module the package holds outside `src/` and `tests/`, by a path {@link BUILD_PATH}
 * admits; a `prebuild` or `postbuild` script, which `bun run build` runs around the build (measured with Bun 1.4.4,
 * 2026-11-27); a `scripts` that is not an object; and a `bunfig.toml` in the package's directory, which `bun run`
 * reads there and which can make the script's `node` run Bun, whose globals are tools no import shows. The name is
 * compared in any case, since the file systems of macOS and Windows find `bunfig.toml` under any case of its letters.
 * A package with no `build` script has nothing to judge but those.
 */
function buildScriptFailures(root: string): string[] {
  const failures: string[] = [];
  for (const { directory, manifest } of workspacePackageManifests(root)) {
    for (const name of readdirSync(path.join(root, directory)).filter((n) => n.toLowerCase() === "bunfig.toml")) {
      failures.push(
        `${directory} holds ${name}, which bun run build reads in the package's directory: Bun is configured at the repository's root only`,
      );
    }
    const scripts: unknown = manifest.scripts;
    if (scripts === undefined) continue;
    if (!isRecord(scripts)) {
      failures.push(`${directory}/package.json scripts is not an object of named scripts`);
      continue;
    }
    for (const [hook, when] of [
      ["prebuild", "before"],
      ["postbuild", "after"],
    ] as const) {
      if (hook in scripts) {
        failures.push(`${directory}/package.json declares scripts.${hook}, which bun run build runs ${when} the build`);
      }
    }
    if (!("build" in scripts)) continue;
    const failure = buildScriptFailure(directory, scripts.build, sourceFilesUnder(root, directory));
    if (failure !== null) failures.push(failure);
  }
  return failures.sort();
}

describe("the package import rule", () => {
  test("the repository's packages import only what they declare", () => {
    expect(workspacePackageManifests(REPOSITORY_ROOT).length).toBeGreaterThan(0);
    expect(packageImportFailures(REPOSITORY_ROOT).filter((failure) => !Object.hasOwn(KNOWN_BREACHES, failure))).toEqual(
      [],
    );
  });

  test("every known breach is still a breach", () => {
    const failures = packageImportFailures(REPOSITORY_ROOT);
    expect(Object.keys(KNOWN_BREACHES).filter((breach) => !failures.includes(breach))).toEqual([]);
  });

  test("the scan reads the SDK's source and tests", () => {
    const files = [...sourceFilesUnder(REPOSITORY_ROOT, "sdk/src"), ...sourceFilesUnder(REPOSITORY_ROOT, "sdk/tests")];

    expect(files).toContain("sdk/src/manifest/validate.ts");
    expect(files).toContain("sdk/tests/manifest/validate.test.ts");
  });

  test("the committed built-in list is Node.js's at the engines floor", () => {
    const floor = /^>=(\d+)\./.exec(
      (JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as { engines: { node: string } })
        .engines.node,
    )?.[1];
    if (floor === undefined) throw new Error("the root package.json's engines.node is not >=<major>.<minor>.<patch>");
    const child = spawnSync(
      "node",
      ["-p", 'JSON.stringify([process.versions.node, require("node:module").builtinModules])'],
      { encoding: "utf8" },
    );
    const [version, names] = JSON.parse(child.stdout) as [string, string[]];
    expect(version.split(".")[0]).toBe(floor);
    expect([...names].sort()).toEqual([...NODE_BUILTIN_MODULES]);
    expect([isNodeBuiltin("node:fs"), isNodeBuiltin("fs"), isNodeBuiltin("node:test"), isNodeBuiltin("test")]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  test("a planted package fails by file and specifier fail by file and specifier", () => {
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/planted/package.json": JSON.stringify({
          name: "@libredb/provider-planted",
          dependencies: { ajv: "^8.17.1" },
          devDependencies: { typescript: "^6.0.3" },
        }),
        "providers/planted/src/index.ts": [
          'import "./local";',
          'import "../../../sdk/src/manifest/validate";',
          'import "@/lib/types";',
          'import "left-pad";',
          'import Ajv from "ajv/dist/2020";',
          'import "node:fs";',
          'import "path";',
          'import "bun:sqlite";',
          'import "ws";',
          'import "undici";',
          'import "bun";',
          'import "node:nosuch";',
          `import "${SDK}/manifest";`,
          '// import "@/lib/in-a-comment";',
          "export const value = Ajv;",
        ].join("\n"),
        "providers/planted/src/local.ts": "export {};\n",
        "providers/planted/tests/a.test.ts": [
          'import "bun:test";',
          'import "../src/index";',
          'import "typescript";',
          'import "/opt/elsewhere/module.js";',
        ].join("\n"),
      },
    });
    try {
      expect(packageImportFailures(root)).toEqual([
        'providers/planted/src/index.ts imports "../../../sdk/src/manifest/validate", a path out of providers/planted',
        'providers/planted/src/index.ts imports "@/lib/types", an alias no package resolves',
        'providers/planted/src/index.ts imports "bun", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "bun:sqlite", a Bun runtime module, outside the package\'s tests',
        'providers/planted/src/index.ts imports "left-pad", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "node:nosuch", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "undici", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "ws", which providers/planted/package.json does not declare',
        'providers/planted/tests/a.test.ts imports "/opt/elsewhere/module.js", a path out of providers/planted',
      ]);
    } finally {
      removePlantedRoot(root);
    }
  });

  test("no workspace package imports or declares another provider package", () => {
    expect(providerDependenceFailures(REPOSITORY_ROOT)).toEqual([]);
  });

  test("a planted package that imports or declares another provider package fails by file and name, the kit admitted in its tests only", () => {
    const B = "@libredb/provider-b";
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/a/package.json": JSON.stringify({
          name: "@libredb/provider-a",
          dependencies: { [SDK]: "*", [B]: "*", [KIT]: "*" },
          peerDependencies: { [B]: "*" },
          optionalDependencies: { [B]: "*" },
          devDependencies: { [KIT]: "*", [B]: "*" },
        }),
        "providers/a/src/index.ts": [
          `import { b } from "${B}";`,
          `import type { T } from "${B}/types";`,
          `export const later = () => import("${B}/later");`,
          `export const required = () => require("${B}/required");`,
          `import { check } from "${KIT}";`,
          `import { defineProvider } from "${SDK}/calls";`,
          'import "@libredb/provider-a/self";',
          `// import "${B}/in-a-comment";`,
          "export const value = [b, check, defineProvider];",
          "export type U = T;",
        ].join("\n"),
        "providers/a/tests/a.test.ts": [`import { check } from "${KIT}/cases";`, `import "${B}/in-tests";`].join("\n"),
        "providers/kit/package.json": JSON.stringify({
          name: KIT,
          dependencies: { "@libredb/provider-a": "*" },
        }),
        "providers/kit/src/index.ts": 'import "@libredb/provider-a";\n',
      },
    });
    try {
      expect(providerDependenceFailures(root)).toEqual([
        `providers/a/package.json declares "${B}" in dependencies, another provider package`,
        `providers/a/package.json declares "${B}" in devDependencies, another provider package`,
        `providers/a/package.json declares "${B}" in optionalDependencies, another provider package`,
        `providers/a/package.json declares "${B}" in peerDependencies, another provider package`,
        `providers/a/package.json declares "${KIT}" in dependencies, and the kit belongs in devDependencies only`,
        `providers/a/src/index.ts imports "${B}", another provider package`,
        `providers/a/src/index.ts imports "${B}/later", another provider package`,
        `providers/a/src/index.ts imports "${B}/required", another provider package`,
        `providers/a/src/index.ts imports "${B}/types", another provider package`,
        `providers/a/src/index.ts imports "${KIT}", the kit, which only a package's tests import`,
        `providers/a/tests/a.test.ts imports "${B}/in-tests", another provider package`,
      ]);
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a package source import of a name only Bun treats as a built-in fails as undeclared", () => {
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/planted/package.json": JSON.stringify({ name: "@libredb/provider-planted" }),
        "providers/planted/src/index.ts": [
          'import "ws";',
          'import "undici";',
          'import "bun";',
          'import "node:nosuch";',
          'import "node:fs";',
          'import "fs";',
          'import "node:test";',
        ].join("\n"),
        "providers/planted/tests/a.test.ts": ['import "bun:test";', 'import "ws";'].join("\n"),
      },
    });
    try {
      expect(packageImportFailures(root)).toEqual([
        'providers/planted/src/index.ts imports "bun", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "node:nosuch", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "undici", which providers/planted/package.json does not declare',
        'providers/planted/src/index.ts imports "ws", which providers/planted/package.json does not declare',
        'providers/planted/tests/a.test.ts imports "ws", which providers/planted/package.json does not declare',
      ]);
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a provider package's build files import only what the package declares", () => {
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/alpha/package.json": JSON.stringify({
          name: "@libredb/provider-alpha",
          scripts: { build: "node build/run.mjs" },
          devDependencies: { "alpha-bundler": "*" },
        }),
        "providers/alpha/build/run.mjs": [
          'import "alpha-bundler";',
          'import "beta-bundler";',
          'import "./helper.mjs";',
          'import "node:fs";',
          'import "bun:sqlite";',
          'import "node:child_process";',
        ].join("\n"),
        "providers/alpha/build/helper.mjs": [
          'import "gamma-tool";',
          'import "../../outside.mjs";',
          'export const run = () => require("child_process");',
        ].join("\n"),
        "providers/alpha/alpha.config.mjs": 'import "delta-tool";\n',
        "providers/alpha/src/index.ts": [`import "${SDK}";`, 'import "node:child_process";'].join("\n"),
        "providers/alpha/tests/a.test.ts": ['import "bun:test";', 'import "child_process";'].join("\n"),
      },
    });
    const undeclared = (file: string, specifier: string): string =>
      `providers/alpha/${file} imports "${specifier}", which providers/alpha/package.json does not declare`;
    const startsAProgram = (file: string, specifier: string): string =>
      `providers/alpha/${file} imports "${specifier}", which starts a program, outside the package's src/ and tests/: a build module starts no program`;
    try {
      expect(packageImportFailures(root)).toEqual(
        [
          undeclared("alpha.config.mjs", "delta-tool"),
          undeclared("build/helper.mjs", "gamma-tool"),
          'providers/alpha/build/helper.mjs imports "../../outside.mjs", a path out of providers/alpha',
          startsAProgram("build/helper.mjs", "child_process"),
          undeclared("build/run.mjs", "beta-bundler"),
          'providers/alpha/build/run.mjs imports "bun:sqlite", a Bun runtime module, outside the package\'s tests',
          startsAProgram("build/run.mjs", "node:child_process"),
        ].sort(),
      );
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a provider package's build script runs a file the package holds", () => {
    const pkg = (name: string, scripts: unknown, files: Record<string, string> = {}): Record<string, string> => ({
      [`providers/${name}/package.json`]: JSON.stringify(scripts === undefined ? { name } : { name, scripts }),
      ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`providers/${name}/${file}`, text])),
    });
    const held = { "build.mjs": "export {};\n" };
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        ...pkg("out-relative", { build: "node ../outside.mjs" }),
        ...pkg("out-absolute", { build: "node /opt/x.mjs" }),
        ...pkg("out-parent", { build: "node .." }),
        ...pkg("not-node", { build: "bundler src/index.ts --bundle" }),
        ...pkg("two-commands", { build: "node build.mjs && node more.mjs" }, held),
        ...pkg("missing", { build: "node build/missing.mjs" }),
        // A directory named like a module: its listing's Dirent.isFile() is false on Linux, macOS and Windows alike,
        // and no path is opened, so Windows' EISDIR never arises.
        ...pkg("directory", { build: "node tools.mjs" }, { "tools.mjs/inner.mjs": "export {};\n" }),
        ...pkg("typescript-entry", { build: "node build.ts" }, { "build.ts": "export {};\n" }),
        ...pkg("in-source", { build: "node src/build.mjs" }, { "src/build.mjs": "export {};\n" }),
        ...pkg("in-tests", { build: "node tests/build.mjs" }, { "tests/build.mjs": "export {};\n" }),
        ...pkg("numeric", { build: 7 }),
        ...pkg("scripts-string", "node build.mjs", held),
        ...pkg("pre", { prebuild: "echo pre", build: "node build.mjs" }, held),
        ...pkg("post", { build: "node build.mjs", postbuild: "echo post" }, held),
        ...pkg("bunfig", { build: "node build.mjs" }, { ...held, "bunfig.toml": "[run]\nbun = true\n" }),
        ...pkg("nested-ok", { build: "node build/run.mjs" }, { "build/run.mjs": "export {};\n" }),
        ...pkg("dot-ok", { build: "node ./build.mjs" }, held),
        ...pkg("cjs-ok", { build: "node build.cjs" }, { "build.cjs": "module.exports = {};\n" }),
        ...pkg("no-scripts", undefined),
        ...pkg("no-build", { test: "bun test" }),
      },
    });
    const form = (name: string, script: string): string =>
      `providers/${name}/package.json scripts.build is ${script}, not node <file>: run a module the package holds`;
    try {
      expect(buildScriptFailures(root)).toEqual(
        [
          "providers/out-relative/package.json scripts.build runs ../outside.mjs, a path out of providers/out-relative",
          "providers/out-absolute/package.json scripts.build runs /opt/x.mjs, a path out of providers/out-absolute",
          "providers/out-parent/package.json scripts.build runs .., a path out of providers/out-parent",
          form("not-node", '"bundler src/index.ts --bundle"'),
          form("two-commands", '"node build.mjs && node more.mjs"'),
          form("numeric", "7"),
          "providers/missing/package.json scripts.build runs build/missing.mjs, which is no regular file of providers/missing",
          "providers/directory/package.json scripts.build runs tools.mjs, which is no regular file of providers/directory",
          "providers/typescript-entry/package.json scripts.build runs build.ts, which is not a JavaScript module (.mjs, .js or .cjs)",
          "providers/in-source/package.json scripts.build runs src/build.mjs, which lies in the package's src/ or tests/: run a build module outside them",
          "providers/in-tests/package.json scripts.build runs tests/build.mjs, which lies in the package's src/ or tests/: run a build module outside them",
          "providers/scripts-string/package.json scripts is not an object of named scripts",
          "providers/pre/package.json declares scripts.prebuild, which bun run build runs before the build",
          "providers/post/package.json declares scripts.postbuild, which bun run build runs after the build",
          "providers/bunfig holds bunfig.toml, which bun run build reads in the package's directory: Bun is configured at the repository's root only",
        ].sort(),
      );
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a provider package's build path holds only letters, digits, '.', '_', '-' and '/', with no '..' segment", () => {
    const pkg = (name: string, build: string, files: Record<string, string> = {}): Record<string, string> => ({
      [`providers/${name}/package.json`]: JSON.stringify({ name, scripts: { build } }),
      ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`providers/${name}/${file}`, text])),
    });
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        // A file named `a;b.mjs` is held, so only the path's characters refuse it: Linux, macOS and Windows all allow
        // `;` in a file name, while the pack step's shell would run `node a` and then `b.mjs`.
        ...pkg("semicolon", "node a;b.mjs", { "a;b.mjs": "export {};\n" }),
        // No file is planted with a quote in its name, which Windows refuses; the path is refused before the listing.
        ...pkg("quote", 'node "build.mjs"', { "build.mjs": "export {};\n" }),
        ...pkg("dollar", "node $BUILD.mjs"),
        ...pkg("inner-parent", "node build/../build.mjs", { "build.mjs": "export {};\n" }),
        ...pkg("chars-ok", "node build_1/run-2.v3.mjs", { "build_1/run-2.v3.mjs": "export {};\n" }),
      },
    });
    const characters = (name: string, file: string): string =>
      `providers/${name}/package.json scripts.build runs ${file}, which holds a character other than a letter, a digit, '.', '_', '-' or '/'`;
    try {
      expect(buildScriptFailures(root)).toEqual(
        [
          characters("semicolon", "a;b.mjs"),
          characters("quote", '"build.mjs"'),
          characters("dollar", "$BUILD.mjs"),
          "providers/inner-parent/package.json scripts.build runs build/../build.mjs, which holds a '..' segment",
        ].sort(),
      );
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a package-root bunfig.toml is refused in any case, since macOS and Windows read file names regardless of case", () => {
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/mixed/package.json": JSON.stringify({ name: "mixed" }),
        "providers/mixed/Bunfig.toml": "[run]\nbun = true\n",
        "providers/upper/package.json": JSON.stringify({ name: "upper" }),
        "providers/upper/BUNFIG.TOML": "[run]\nbun = true\n",
        "providers/nested/package.json": JSON.stringify({ name: "nested" }),
        "providers/nested/config/bunfig.toml": "[run]\nbun = true\n",
      },
    });
    try {
      expect(buildScriptFailures(root)).toEqual([
        "providers/mixed holds Bunfig.toml, which bun run build reads in the package's directory: Bun is configured at the repository's root only",
        "providers/upper holds BUNFIG.TOML, which bun run build reads in the package's directory: Bun is configured at the repository's root only",
      ]);
    } finally {
      removePlantedRoot(root);
    }
  });

  test("a provider package's build modules import no other provider package, and not the kit", () => {
    const B = "@libredb/provider-b";
    const root = plantedRoot({
      copy: [],
      workspaces: true,
      linkNodeModules: false,
      files: {
        "providers/a/package.json": JSON.stringify({
          name: "@libredb/provider-a",
          scripts: { build: "node build/run.mjs" },
          devDependencies: { [KIT]: "*" },
        }),
        "providers/a/build/run.mjs": `import "${KIT}";\nimport "${SDK}";\n`,
        "providers/a/a.config.mjs": `export const b = () => import("${B}");\n`,
        "providers/a/tests/a.test.ts": `import "${KIT}";\n`,
      },
    });
    try {
      expect(providerDependenceFailures(root)).toEqual([
        `providers/a/a.config.mjs imports "${B}", another provider package`,
        `providers/a/build/run.mjs imports "${KIT}", the kit, which only a package's tests import`,
      ]);
    } finally {
      removePlantedRoot(root);
    }
  });

  test("the repository's packages' build scripts each run a file the package holds", () => {
    expect(workspacePackageManifests(REPOSITORY_ROOT).length).toBeGreaterThan(0);
    expect(buildScriptFailures(REPOSITORY_ROOT)).toEqual([]);
  });
});
