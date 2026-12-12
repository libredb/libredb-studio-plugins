/**
 * Drift guard for the patched dependencies.
 *
 * `patchedDependencies` in the root package.json names a patch per exact `name@version`, and `bun install` applies it.
 * When the installed version stops matching the key, as after a version bump, Bun 1.4.4 only warns
 * ("patches/<file> no longer applies (<name> is now <version>)"), installs the package unpatched and drops the entry
 * from bun.lock, with exit code 0, `--frozen-lockfile` included (measured by libredb-studio on 2026-11-21). So this
 * file fails instead: every entry's package must be installed at the key's version with every hunk of its patch
 * applied, and bun.lock must record the entry.
 *
 * Here a patch lives with the provider package that ships the patched driver, under `providers/<name>/patches/`, and
 * the root entry names that file directly, so the root install and the package's build read one file. So every entry's
 * patch lies under the `patches/` of a provider package whose package.json declares the patched dependency, and every
 * file under a provider package's `patches/` is named by an entry; a patch nothing applies, or one applied for a
 * package that does not ship the driver, is refused by name.
 * Ported from libredb-studio's tests/unit/patched-dependencies.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot } from "../helpers/planted-root";

/** The dependency fields a provider package can declare a patched driver in. */
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"] as const;

/** A patch path the rule admits: `providers/<name>/patches/<file>.patch`. */
const PACKAGE_PATCH = /^providers\/([^/]+)\/patches\/[^/]+\.patch$/;

/** `ioredis@5.11.1` -> ["ioredis", "5.11.1"]; a scoped `@scope/name@1.0.0` keeps its leading `@`. */
function splitKey(key: string): [string, string] {
  const at = key.lastIndexOf("@");
  return [key.slice(0, at), key.slice(at + 1)];
}

interface Hunk {
  readonly file: string;
  /** The hunk's lines as the patched file holds them: its context and added lines, in order. */
  readonly after: string;
}

/** Each hunk of a git-style unified diff, read from the `+++ b/<file>` header that precedes it. */
function hunks(patch: string): Hunk[] {
  const found: Hunk[] = [];
  let file = "";
  let lines: string[] | null = null;
  const close = () => {
    if (lines !== null) found.push({ file, after: lines.join("\n") });
    lines = null;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) close();
    else if (line.startsWith("+++ b/")) file = line.slice("+++ b/".length);
    else if (line.startsWith("@@")) {
      close();
      lines = [];
    } else if (lines !== null && (line.startsWith(" ") || line.startsWith("+"))) lines.push(line.slice(1));
  }
  close();
  return found;
}

type Json = Record<string, unknown>;

function readJson(root: string, file: string): Json {
  return JSON.parse(readFileSync(path.join(root, ...file.split("/")), "utf8")) as Json;
}

/** Every finding of the rule under `root`, one sentence each, in entry order and then patch file order. */
function patchedDependencyFindings(root: string): string[] {
  const entries = Object.entries((readJson(root, "package.json").patchedDependencies ?? {}) as Record<string, string>);
  const lock = readFileSync(path.join(root, "bun.lock"), "utf8");
  const findings: string[] = [];
  for (const [key, patchFile] of entries) {
    const [name, version] = splitKey(key);
    const owner = PACKAGE_PATCH.exec(patchFile)?.[1];
    if (owner === undefined) {
      findings.push(`${key}: its patch ${patchFile} does not lie under providers/<name>/patches/`);
    } else {
      const manifest = existsSync(path.join(root, "providers", owner, "package.json"))
        ? readJson(root, `providers/${owner}/package.json`)
        : {};
      const declares = DEPENDENCY_FIELDS.some((field) => Object.hasOwn((manifest[field] ?? {}) as Json, name));
      if (!declares) {
        findings.push(`${key}: its patch lies in providers/${owner}, whose package.json declares no ${name}`);
      }
    }
    if (!existsSync(path.join(root, ...patchFile.split("/")))) {
      findings.push(`${key}: its patch ${patchFile} is missing`);
      continue;
    }
    const installedManifest = path.join(root, "node_modules", ...name.split("/"), "package.json");
    const installed = existsSync(installedManifest)
      ? (JSON.parse(readFileSync(installedManifest, "utf8")) as Json).version
      : undefined;
    if (installed !== version) {
      findings.push(`${key}: node_modules holds ${name}@${String(installed)}, so bun installed it unpatched`);
      continue;
    }
    const patchHunks = hunks(readFileSync(path.join(root, ...patchFile.split("/")), "utf8"));
    if (patchHunks.length === 0) findings.push(`${key}: its patch ${patchFile} holds no hunk`);
    for (const { file, after } of patchHunks) {
      const target = path.join(root, "node_modules", ...name.split("/"), ...file.split("/"));
      if (!existsSync(target) || !readFileSync(target, "utf8").includes(after)) {
        findings.push(`${key}: the installed ${name}/${file} does not hold a hunk of ${patchFile}`);
      }
    }
    if (!lock.includes(`"${key}": "${patchFile}",`)) findings.push(`${key}: bun.lock records no entry for it`);
  }
  const named = new Set(entries.map(([, patchFile]) => patchFile));
  for (const directory of providerPackageDirectories(root)) {
    const patches = path.join(root, directory, "patches");
    if (!existsSync(patches)) continue;
    for (const file of readdirSync(patches).sort()) {
      const relative = `${directory}/patches/${file}`;
      if (!named.has(relative)) findings.push(`${relative}: no entry of patchedDependencies names it`);
    }
  }
  return findings;
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) removePlantedRoot(root);
});

const PATCH = [
  "diff --git a/lib/index.js b/lib/index.js",
  "--- a/lib/index.js",
  "+++ b/lib/index.js",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
  "",
].join("\n");

interface Plant {
  readonly entries?: Record<string, string>;
  readonly installedVersion?: string;
  readonly installedText?: string;
  readonly lock?: string;
  readonly declares?: boolean;
  readonly extra?: Record<string, string>;
}

/** A root whose `acme` driver, shipped by `providers/acme`, is patched by `providers/acme/patches/acme@1.0.0.patch`. */
function planted(plant: Plant = {}): string {
  const entries = plant.entries ?? { "acme@1.0.0": "providers/acme/patches/acme@1.0.0.patch" };
  const root = plantedRoot({
    copy: [],
    workspaces: false,
    linkNodeModules: false,
    manifest: { patchedDependencies: entries },
    files: {
      "providers/acme/package.json": `${JSON.stringify({
        name: "@libredb/provider-acme",
        private: true,
        dependencies: plant.declares === false ? {} : { acme: "1.0.0" },
      })}\n`,
      "providers/acme/patches/acme@1.0.0.patch": PATCH,
      "node_modules/acme/package.json": `${JSON.stringify({ name: "acme", version: plant.installedVersion ?? "1.0.0" })}\n`,
      "node_modules/acme/lib/index.js": plant.installedText ?? "keep\nnew\n",
      "bun.lock":
        plant.lock ??
        `{\n  "patchedDependencies": {\n    "acme@1.0.0": "providers/acme/patches/acme@1.0.0.patch",\n  },\n}\n`,
      ...plant.extra,
    },
  });
  roots.push(root);
  return root;
}

describe("patched dependencies", () => {
  test("the hunk reader reads a two-file patch", () => {
    const patch = [
      "diff --git a/one.js b/one.js",
      "--- a/one.js",
      "+++ b/one.js",
      "@@ -1,2 +1,2 @@",
      " keep",
      "-old",
      "+new",
      "diff --git a/two.js b/two.js",
      "--- a/two.js",
      "+++ b/two.js",
      "@@ -1 +1,2 @@",
      " a",
      "+b",
      "",
    ].join("\n");
    expect(hunks(patch)).toEqual([
      { file: "one.js", after: "keep\nnew" },
      { file: "two.js", after: "a\nb" },
    ]);
  });

  test("every entry of the repository is installed at its version with its patch applied, in its package, and locked", () => {
    expect(Object.keys(readJson(REPOSITORY_ROOT, "package.json").patchedDependencies as Json).length).toBeGreaterThan(
      0,
    );
    expect(patchedDependencyFindings(REPOSITORY_ROOT)).toEqual([]);
  });

  test("a planted root that keeps every rule passes", () => {
    expect(patchedDependencyFindings(planted())).toEqual([]);
  });

  test("an entry whose package is installed at another version is refused", () => {
    expect(patchedDependencyFindings(planted({ installedVersion: "1.0.1" }))).toEqual([
      "acme@1.0.0: node_modules holds acme@1.0.1, so bun installed it unpatched",
    ]);
  });

  test("an entry whose installed file lacks a hunk of its patch is refused", () => {
    expect(patchedDependencyFindings(planted({ installedText: "keep\nold\n" }))).toEqual([
      "acme@1.0.0: the installed acme/lib/index.js does not hold a hunk of providers/acme/patches/acme@1.0.0.patch",
    ]);
  });

  test("an entry bun.lock does not record is refused", () => {
    expect(patchedDependencyFindings(planted({ lock: "{}\n" }))).toEqual([
      "acme@1.0.0: bun.lock records no entry for it",
    ]);
  });

  test("a patch in a package that does not declare the driver, or outside a provider package, is refused", () => {
    expect(patchedDependencyFindings(planted({ declares: false }))).toEqual([
      "acme@1.0.0: its patch lies in providers/acme, whose package.json declares no acme",
    ]);
    const outside = planted({
      entries: { "acme@1.0.0": "patches/acme@1.0.0.patch" },
      lock: '"acme@1.0.0": "patches/acme@1.0.0.patch",\n',
      extra: { "patches/acme@1.0.0.patch": PATCH },
    });
    expect(patchedDependencyFindings(outside)).toEqual([
      "acme@1.0.0: its patch patches/acme@1.0.0.patch does not lie under providers/<name>/patches/",
      "providers/acme/patches/acme@1.0.0.patch: no entry of patchedDependencies names it",
    ]);
  });

  test("an entry whose patch file is missing is refused", () => {
    const root = planted({
      entries: { "acme@1.0.0": "providers/acme/patches/acme@1.0.1.patch" },
      lock: '"acme@1.0.0": "providers/acme/patches/acme@1.0.1.patch",\n',
    });
    expect(patchedDependencyFindings(root)).toEqual([
      "acme@1.0.0: its patch providers/acme/patches/acme@1.0.1.patch is missing",
      "providers/acme/patches/acme@1.0.0.patch: no entry of patchedDependencies names it",
    ]);
  });

  test("an entry whose patch holds no hunk is refused", () => {
    const root = planted({ extra: { "providers/acme/patches/acme@1.0.0.patch": "diff --git a/x b/x\n" } });
    expect(patchedDependencyFindings(root)).toEqual([
      "acme@1.0.0: its patch providers/acme/patches/acme@1.0.0.patch holds no hunk",
    ]);
  });

  test("a patch file no entry names is refused", () => {
    const root = planted({ extra: { "providers/acme/patches/acme@0.9.0.patch": PATCH } });
    expect(patchedDependencyFindings(root)).toEqual([
      "providers/acme/patches/acme@0.9.0.patch: no entry of patchedDependencies names it",
    ]);
  });
});
