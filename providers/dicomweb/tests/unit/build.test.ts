/**
 * The package's build, `node build.mjs`: one ES module that holds the package and the SDK, imports nothing but Node's
 * built-ins and reaches the network through the SDK's transport alone; the refusal of a bundle that would carry a
 * dependency, held on planted metafiles so a check that stops refusing fails a test; the notices; and the refusal of
 * arguments the build does not take.
 *
 * The bundle is built once, by the function the CLI runs, and each test that waits on it carries its own bound.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage, refuseDependencies, requireGuardModules, USAGE } from "../../build-steps.mjs";
import { isSdkInput, renderNotices } from "../../notices.mjs";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const BUILTINS = new Set(builtinModules);
const BUILD_BOUND_MS = 120_000;

let scratch = "";
let bundle = "";
let inputs: string[] = [];
/** The bundle's static imports, as esbuild recorded them: a minified bundle puts no import on a line of its own. */
let imported: string[] = [];
let notices = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dicomweb-build-"));
  const metafile = path.join(scratch, "meta.json");
  await buildPackage({ outdir: path.join(scratch, "out"), metafile });
  bundle = readFileSync(path.join(scratch, "out", "dist", "index.mjs"), "utf8");
  const written = JSON.parse(readFileSync(metafile, "utf8")) as {
    inputs: Record<string, unknown>;
    outputs: Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
  };
  inputs = Object.keys(written.inputs);
  imported = Object.values(written.outputs).flatMap((output) =>
    output.imports
      .filter((edge) => edge.external === true && edge.kind === "import-statement")
      .map((edge) => edge.path),
  );
  notices = readFileSync(path.join(scratch, "out", "THIRD_PARTY_NOTICES.txt"), "utf8");
}, BUILD_BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Every file under `directory`, as POSIX paths relative to it. */
function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

describe("the build", () => {
  test(
    "the build writes one ES module with no createRequire, no file read by URL and no import but Node's built-ins",
    () => {
      expect(filesUnder(path.join(scratch, "out"))).toEqual(["THIRD_PARTY_NOTICES.txt", "dist/index.mjs"]);
      expect(bundle).not.toContain("createRequire");
      expect(bundle).not.toContain("import.meta.url");
      expect(bundle).not.toContain("typeof require");
      // No module name computed at run time: every require() and import() the bundle calls names a string.
      expect(bundle.match(/\brequire\(\s*[^"'`\s)]/g)).toBeNull();
      expect(bundle.match(/\bimport\(\s*[^"'`\s)]/g)).toBeNull();
      expect(imported.length).toBeGreaterThan(0);
      expect(imported.filter((name) => !BUILTINS.has(name.replace(/^node:/, "")))).toEqual([]);
    },
    BUILD_BOUND_MS,
  );

  test(
    "the bundle carries nothing from under node_modules, and dials with the SDK's text transport",
    () => {
      expect(inputs.filter((input) => input.includes("node_modules/") && !isSdkInput(input))).toEqual([]);
      // The SDK's module from the workspace, or its published entry in a build outside the repository.
      expect(
        inputs.some(
          (input) =>
            input === "../../sdk/src/net/text-transport.ts" ||
            input.endsWith("node_modules/@libredb/provider-sdk/dist/net/index.js"),
        ),
      ).toBe(true);
    },
    BUILD_BOUND_MS,
  );

  test(
    "the bundle never reaches for fetch or the global agent, so no proxy variable can carry a request",
    () => {
      expect(bundle).not.toMatch(/\bfetch\(/);
      expect(bundle).not.toContain("globalAgent");
    },
    BUILD_BOUND_MS,
  );

  test(
    "the build reads the package's own compile settings, never a tsconfig.json above it",
    () => {
      // DicomwebError declares its members as parameter properties: class fields under the package's own setting
      // (useDefineForClassFields), which a parent tsconfig.json's ES2017 target would leave out.
      // Minified with names kept, the class body ends with its field declarations and then the block keepNames
      // writes, `static{<helper>(this,"<Name>")}`; without the package's setting the declarations are absent.
      expect(bundle).toMatch(/\}kind;answered;static\{[\w$]+\(this,"DicomwebError"\)\}/);
    },
    BUILD_BOUND_MS,
  );

  test(
    "THIRD_PARTY_NOTICES.txt names the package and the SDK as LibreDB's, and pydicom with its licence alone beside them",
    () => {
      expect(notices).toStartWith("Third-party notices for @libredb/provider-dicomweb\n");
      expect(notices).toContain("@libredb/provider-sdk");
      expect(notices.split("-".repeat(80))).toHaveLength(2);
      expect(notices).toContain("\npydicom 3.0.2 (MIT)\n");
      expect(notices).toContain(readFileSync(path.join(PACKAGE, "src/elements.LICENSE"), "utf8").trimEnd());
    },
    BUILD_BOUND_MS,
  );
});

/** A planted metafile's inputs, each with esbuild's empty input record. */
function planted(...inputs: string[]): { inputs: Record<string, object> } {
  return { inputs: Object.fromEntries(inputs.map((input) => [input, {}])) };
}

/** The inputs a bundle of the package carries, the SDK's text transport among them, as the workspace links it. */
const BUNDLE = ["src/index.ts", "src/provider.ts", "../provider-sdk/src/net/text-transport.ts"];

describe("the build's checks", () => {
  test("a bundle carrying a dependency other than the SDK fails the build, naming it", () => {
    expect(() => refuseDependencies(planted(...BUNDLE))).not.toThrow();
    // The SDK reached through an installed copy is the SDK still.
    expect(() =>
      refuseDependencies(planted(...BUNDLE, "../../node_modules/@libredb/provider-sdk/src/calls/index.ts")),
    ).not.toThrow();
    expect(() => refuseDependencies(planted(...BUNDLE, "../../node_modules/undici/index.js"))).toThrow(
      "The bundle would carry a dependency, which this package has none of: ../../node_modules/undici/index.js. A dependency is a reviewed change to build-steps.mjs and notices.mjs.",
    );
    // A scoped package is named by its own path, as is every one of several.
    expect(() =>
      refuseDependencies(
        planted(...BUNDLE, "../../node_modules/@scope/codec/index.js", "../../node_modules/ws/index.js"),
      ),
    ).toThrow(
      "which this package has none of: ../../node_modules/@scope/codec/index.js, ../../node_modules/ws/index.js.",
    );
  });

  test("a bundle without the route table or the client fails the build, naming it", () => {
    const modules = ["src/routes.ts", "src/client.ts"];
    expect(() => requireGuardModules(planted("src/index.ts", ...modules))).not.toThrow();
    for (const missing of modules) {
      const rest = modules.filter((module) => module !== missing);
      expect(() => requireGuardModules(planted("src/index.ts", ...rest))).toThrow(
        `The bundle would not carry ${missing},`,
      );
    }
    expect(() => requireGuardModules(planted("src/index.ts"))).toThrow(modules.join(" and "));
  });

  test("the notices of a bundle without the table of words name the package and the SDK as LibreDB's and list nothing else", () => {
    const notices = renderNotices(planted(...BUNDLE), PACKAGE, {
      name: "@libredb/provider-dicomweb",
      license: "MIT",
    });
    expect(notices).toStartWith("Third-party notices for @libredb/provider-dicomweb\n");
    expect(notices).toContain(
      "The code of @libredb/provider-dicomweb and of @libredb/provider-sdk, which its bundle includes, is LibreDB's, under the MIT licence.",
    );
    // No entry follows the header: the SDK is LibreDB's own, and the bundle carries no other package.
    expect(notices).not.toContain("-".repeat(80));
  });

  test.each([
    ["no argument", []],
    ["a relative --outdir", ["--outdir", "out"]],
    ["a relative --metafile", ["--outdir", path.join(tmpdir(), "dicomweb-build-unused"), "--metafile", "meta.json"]],
    [
      "an argument outside --outdir and --metafile",
      ["--outdir", path.join(tmpdir(), "dicomweb-build-unused"), "--minify"],
    ],
  ])(
    "an argument outside --outdir and --metafile, or a relative directory, prints the usage and exits 2: %s",
    (_label, args) => {
      const node = Bun.which("node");
      if (node === null) throw new Error("node is not on PATH: the package's build runs under Node.js");
      const run = Bun.spawnSync([node, "build.mjs", ...args], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString().trim()).toBe(USAGE);
      expect(run.stdout.toString()).toBe("");
    },
    30_000,
  );
});
