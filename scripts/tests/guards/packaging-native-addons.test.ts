/**
 * The native files of the provider packages, end to end on the running platform: every package whose manifest declares
 * `runtime.native` is built (`node build.mjs --outdir <dir>`, as scripts/build-packages.mjs runs it) into a scratch
 * providers directory at `<name>/<version>/`, beside its manifest; the build output holds no `.node` file the manifest
 * does not declare as a target's `file`; and the load probe (scripts/lib/probe-native-addons.mjs), stating the host's
 * target, finds each declared file and library of that target and loads each addon in a child of its own. So a package
 * that declares its platform's target builds an addon that loads there.
 *
 * Ported from libredb-studio's tests/integration/packaging-native-addons.test.ts at 5422b92b1, whose packer was Studio's
 * pack step and whose keep and require rules were Studio's bundled step's; here the build is the packer, and the
 * probe's stated target is the require rule. The packages are selected by the manifest fact alone, so a new package
 * with a native addon is covered without an edit here. It needs the native packages of the running platform installed,
 * which `bun install --frozen-lockfile` gives. The probe runs as `node` on PATH, with each load in a child of its own;
 * its standard output is split on CRLF or LF, since Windows ends a child's lines with CRLF. No addon is loaded in this
 * process. The probe's vocabulary and path forms are held equal to the manifest schema's, and each refusal is proven
 * on a planted providers directory.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hostTarget, NATIVE_PATH_PATTERNS, TARGET_VOCABULARY, targetName } from "../../lib/probe-native-addons.mjs";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const PROBE = path.join(REPOSITORY_ROOT, "scripts", "lib", "probe-native-addons.mjs");
const MANIFEST_FILE_NAME = "libredb-provider.json";
/** The bound of one package's build, far above the half second each took on 2026-12-12. */
const BUILD_TIMEOUT_MS = 120_000;
/** The bound of one probe run: three packages' loads, each bounded by the probe's own 60 seconds. */
const PROBE_TIMEOUT_MS = 300_000;

const scratch = mkdtempSync(path.join(tmpdir(), "packaging-native-addons-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A declared native target as a manifest states it. */
interface DeclaredTarget {
  readonly os: string;
  readonly cpu: string;
  readonly libc?: string;
  readonly file: string;
  readonly libraries?: readonly string[];
}

/** The native targets a manifest declares, in its order; empty where it declares none. */
function declaredTargets(manifest: unknown): readonly DeclaredTarget[] {
  const native = (
    manifest as { readonly runtime?: { readonly native?: readonly { readonly targets: DeclaredTarget[] }[] } }
  ).runtime?.native;
  return (native ?? []).flatMap((entry) => entry.targets);
}

/** The manifest of the package at the absolute `directory`. */
function manifestOf(directory: string): unknown {
  return JSON.parse(readFileSync(path.join(directory, MANIFEST_FILE_NAME), "utf8"));
}

/** Every `.node` file under the build output `directory`, package-relative, that no target of `manifest` declares. */
function undeclaredNativeFiles(directory: string, manifest: unknown): string[] {
  const declared = new Set(declaredTargets(manifest).map((target) => target.file));
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".node"))
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .filter((file) => !declared.has(file))
    .sort();
}

/** The probe's exit code and its two streams, each split into its non-empty lines. */
function probe(
  directory: string,
  targets: readonly string[],
): { status: number | null; stdout: string[]; stderr: string[] } {
  const run = spawnSync("node", [PROBE, directory, ...targets.flatMap((target) => ["--native-target", target])], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (run.error !== undefined) throw run.error;
  const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line !== "");
  return { status: run.status, stdout: lines(run.stdout), stderr: lines(run.stderr) };
}

/** Every provider package whose manifest declares `runtime.native`, as an absolute directory. */
const NATIVE_PACKAGES = (providerPackageDirectories(REPOSITORY_ROOT) as string[])
  .map((directory) => path.join(REPOSITORY_ROOT, ...directory.split("/")))
  .filter((directory) => declaredTargets(manifestOf(directory)).length > 0);

describe("the native files of the provider packages", () => {
  test(
    "every package that declares runtime.native builds, holds no undeclared addon, holds the host's target, and each of its addons loads",
    () => {
      expect(NATIVE_PACKAGES.length).toBeGreaterThan(1);
      const host = hostTarget();
      const out = path.join(scratch, "providers");
      const expected: string[] = [];
      for (const directory of NATIVE_PACKAGES) {
        const { name, version } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as {
          readonly name: string;
          readonly version: string;
        };
        const label = `${name} ${version}`;
        const built = path.join(out, ...name.split("/"), version);
        mkdirSync(built, { recursive: true });
        const build = spawnSync(process.execPath, ["build.mjs", "--outdir", built], {
          cwd: directory,
          encoding: "utf8",
          timeout: BUILD_TIMEOUT_MS,
        });
        if (build.error !== undefined) throw build.error;
        expect({ label, status: build.status, stderr: build.stderr }).toEqual({ label, status: 0, stderr: "" });
        copyFileSync(path.join(directory, MANIFEST_FILE_NAME), path.join(built, MANIFEST_FILE_NAME));
        const manifest = manifestOf(directory);
        expect({ label, undeclared: undeclaredNativeFiles(built, manifest) }).toEqual({ label, undeclared: [] });
        for (const target of declaredTargets(manifest)) {
          if (targetName(target) !== host) continue;
          expected.push(`loaded ${label} ${target.file}`);
          for (const library of target.libraries ?? []) expected.push(`present ${label} ${library}`);
        }
      }
      // At least one package declares the running platform, so the probe has an addon to load.
      expect(expected.some((line) => line.startsWith("loaded "))).toBe(true);
      const run = probe(out, [host]);
      expect(run.stderr).toEqual([]);
      expect(run.status).toBe(0);
      // A package's other targets' files the build wrote are reported present; the host's must load.
      expect(run.stdout.filter((line) => expected.includes(line)).sort()).toEqual([...expected].sort());
      expect(run.stdout.filter((line) => line.startsWith("loaded ")).sort()).toEqual(
        expected.filter((line) => line.startsWith("loaded ")).sort(),
      );
    },
    { timeout: NATIVE_PACKAGES.length * BUILD_TIMEOUT_MS + PROBE_TIMEOUT_MS },
  );

  test("the probe's target vocabulary and path forms are the manifest schema's", () => {
    const definitions = (
      JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "sdk/src/manifest/manifest.schema.json"), "utf8")) as {
        readonly $defs: Record<string, { readonly enum?: string[]; readonly properties?: Record<string, unknown> }>;
      }
    ).$defs;
    expect(TARGET_VOCABULARY as unknown).toEqual({
      os: definitions.targetOs?.enum,
      cpu: definitions.targetCpu?.enum,
      libc: definitions.targetLibc?.enum,
    });
    const target = definitions.nativeTarget?.properties as {
      readonly file: { readonly pattern: string };
      readonly libraries: { readonly items: { readonly pattern: string } };
    };
    expect(NATIVE_PATH_PATTERNS).toEqual({ file: target.file.pattern, library: target.libraries.items.pattern });
  });
});

describe("a planted providers directory", () => {
  const host = hostTarget();
  const [os, cpu, libc] = host.split("-") as [string, string, string | undefined];

  /** A providers directory holding one package whose manifest declares the host's target, with the given files. */
  function planted(label: string, files: Readonly<Record<string, string>>): string {
    const root = path.join(scratch, "planted", label);
    const directory = path.join(root, "@acme", "provider-planted", "1.0.0");
    const manifest = {
      runtime: {
        native: [
          {
            package: "acme-native",
            version: "1.0.0",
            targets: [
              {
                os,
                cpu,
                ...(libc === undefined ? {} : { libc }),
                file: "dist/addon.node",
                libraries: ["dist/libaddon.so"],
              },
            ],
          },
        ],
      },
    };
    mkdirSync(path.join(directory, "dist"), { recursive: true });
    writeFileSync(path.join(directory, MANIFEST_FILE_NAME), JSON.stringify(manifest));
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(directory, file), text);
    return root;
  }

  test("a declared addon and library the build left out fail for the stated target, naming each", () => {
    const run = probe(planted("left-out", {}), [host]);
    expect(run.status).toBe(1);
    expect(run.stderr).toEqual([
      `probe-native-addons: @acme/provider-planted 1.0.0: dist/addon.node, which its manifest declares for the stated target ${host}, is not in the directory`,
      `probe-native-addons: @acme/provider-planted 1.0.0: dist/libaddon.so, which its manifest declares for the stated target ${host}, is not in the directory`,
    ]);
  });

  test("a declared addon that does not load fails, naming it", () => {
    const run = probe(planted("unloadable", { "dist/addon.node": "not an addon", "dist/libaddon.so": "" }), [host]);
    expect(run.status).toBe(1);
    expect(run.stdout).toEqual(["present @acme/provider-planted 1.0.0 dist/libaddon.so"]);
    expect(run.stderr).toHaveLength(1);
    expect(run.stderr[0]).toStartWith(
      `probe-native-addons: @acme/provider-planted 1.0.0: dist/addon.node does not load on ${host}: `,
    );
  });

  test("a native file the manifest does not declare is found by its path", () => {
    const root = planted("undeclared", { "dist/addon.node": "", "dist/stray.node": "" });
    const directory = path.join(root, "@acme", "provider-planted", "1.0.0");
    expect(undeclaredNativeFiles(directory, manifestOf(directory))).toEqual(["dist/stray.node"]);
  });

  test("a command line that is not the usage exits 2", () => {
    expect(probe(scratch, ["linux-sparc"]).status).toBe(2);
  });
});
