/**
 * The package's build, `node build.mjs`: what Studio imports, without the library, and the reader beside it, with the
 * library and its patch, whole in one file and with a closed list of imports. Each check of the build is held on planted
 * metafiles and texts too, so one that stops refusing fails a test.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPackage,
  LIBRARY_VERSION,
  parsePatch,
  PATCH_FILE,
  READER_BUILTINS,
  READER_PACKAGES,
  readPatch,
  refuseDependencies,
  refuseLibraryInEntry,
  refuseReaderImports,
  refuseRuntimeLoads,
  requirePatchedText,
  USAGE,
} from "../../build-steps.mjs";
import { isSdkInput } from "../../notices.mjs";
import owner from "../../package.json" with { type: "json" };

const PACKAGE = path.resolve(import.meta.dir, "../..");
const BOUND_MS = 60_000;

type Output = { entryPoint?: string; inputs: Record<string, object>; imports: { path: string; kind: string }[] };
type Metafile = { inputs: Record<string, object>; outputs: Record<string, Output> };

let scratch = "";
let metafile: Metafile;
const written = (name: string): string => readFileSync(path.join(scratch, "out", name), "utf8");
const outputOf = (entry: string): Output =>
  Object.values(metafile.outputs).find(({ entryPoint }) => entryPoint === entry) as Output;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "msaccess-build-"));
  const file = path.join(scratch, "meta.json");
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: file });
  metafile = JSON.parse(readFileSync(file, "utf8")) as Metafile;
}, BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the build", () => {
  test("writes two programs and the notices, and nothing else", () => {
    const files = readdirSync(path.join(scratch, "out"), { recursive: true }).map(String).sort();
    expect(files.map((name) => name.split(path.sep).join("/"))).toEqual([
      "THIRD_PARTY_NOTICES.txt",
      "dist",
      "dist/index.mjs",
      "dist/reader.mjs",
    ]);
  });

  test("puts no byte of a package but the SDK into what Studio imports", () => {
    const { inputs, imports } = outputOf("src/index.ts");
    expect(Object.keys(inputs).filter((input) => input.includes("node_modules/") && !isSdkInput(input))).toEqual([]);
    expect(imports.filter(({ path: name }) => !name.startsWith("node:"))).toEqual([]);
    expect(written("dist/index.mjs")).not.toContain("MSysObjects");
  });

  test("gives the reader built-ins of the closed list alone, by static imports", () => {
    const { imports } = outputOf("src/reader/main.ts");
    expect(imports.filter(({ kind }) => kind !== "import-statement")).toEqual([]);
    expect(READER_BUILTINS).toEqual(["node:crypto", "node:fs", "node:zlib"]);
    // Read from the text too: what it imports, and what a runtime could load by a name.
    const text = written("dist/reader.mjs");
    const named = [...text.matchAll(/\bimport\s*[\w$*{},\s]*?\bfrom\s*["']([^"']+)["']/g)].map(([, name]) =>
      name!.replace(/^(?!node:)/, "node:"),
    );
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !READER_BUILTINS.includes(name))).toEqual([]);
    for (const load of [
      /\bimport\s*\(/,
      /\brequire\s*\(/,
      /getBuiltinModule/,
      /process\.binding/,
      /\bfetch\s*\(/,
      /WebSocket/,
    ]) {
      expect(text).not.toMatch(load);
    }
  });

  test("carries the patched library", () => {
    expect(written("dist/reader.mjs")).toContain("*records(");
  });

  test("names every package with its licence in the notices", () => {
    const titles = [...written("THIRD_PARTY_NOTICES.txt").matchAll(/^(\S+)@\d\S* \((\S+)\)$/gm)];
    expect(titles.map(([, name]) => name!).sort()).toEqual([...READER_PACKAGES].sort());
    expect(new Set(titles.map(([, , licence]) => licence))).toEqual(new Set(["MIT"]));
  });

  test("keeps the package's own compile settings, never a tsconfig.json above it", () => {
    expect(written("dist/index.mjs")).toMatch(/\}kind;static\{[\w$]+\(this,"MsaccessError"\)\}/);
  });
});

describe("the patch", () => {
  const LIBRARY = path.dirname(Bun.resolveSync("mdb-reader/package.json", PACKAGE));

  test("is of the version the package declares, and is installed", () => {
    expect(owner.dependencies["mdb-reader"]).toBe(LIBRARY_VERSION);
    expect(PATCH_FILE).toBe(`patches/mdb-reader@${LIBRARY_VERSION}.patch`);
    const patch = readPatch();
    expect(patch.map(({ file }) => file)).toEqual([
      "lib/Table.d.ts",
      "lib/Table.js",
      "lib/column.d.ts",
      "lib/data/memo.js",
    ]);
    for (const entry of patch) {
      const text = readFileSync(path.join(LIBRARY, entry.file), "utf8");
      expect(() => requirePatchedText(text, entry, entry.file)).not.toThrow();
      for (const { op, text: line } of entry.hunks.flatMap(({ lines }) => lines)) {
        if (op !== "+") continue;
        const without = text.split("\n").filter((each) => each !== line);
        expect(() => requirePatchedText(without.join("\n"), entry, entry.file)).toThrow(JSON.stringify(line));
      }
    }
  });

  test("is refused where it cannot be read, or where a removed line is still there", () => {
    expect(() => parsePatch("@@ -1 +1 @@")).toThrow("a hunk before any file");
    expect(() => parsePatch("diff --git a/x b/x\n@@ -1 +1 @@\n*x")).toThrow("is no line of a hunk");
    const [entry] = parsePatch("diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new");
    expect(() => requirePatchedText("old\nnew", entry!, "x")).toThrow('the line "old"');
  });
});

describe("the build's checks", () => {
  const packages = READER_PACKAGES.map((name) => `../../node_modules/${name}/index.js`);
  const planted = (entry: string[], reader: string[], imports: string[] = []) => {
    const record = (inputs: string[]) => Object.fromEntries(inputs.map((input) => [input, {}]));
    return {
      inputs: record([...entry, ...reader]),
      outputs: {
        "a.mjs": { entryPoint: "src/index.ts", inputs: record(entry), imports: [] },
        "b.mjs": {
          entryPoint: "src/reader/main.ts",
          inputs: record(reader),
          imports: imports.map((name) => ({ path: name, kind: "import-statement", external: true })),
        },
      },
    };
  };

  test("refuse the library, or a module of the reader, in what Studio imports", () => {
    expect(() =>
      refuseLibraryInEntry(planted(["src/index.ts", "../../sdk/src/calls/index.ts"], packages)),
    ).not.toThrow();
    for (const input of ["../../node_modules/mdb-reader/lib/node.js", "src/reader/rows.ts"]) {
      expect(() => refuseLibraryInEntry(planted(["src/index.ts", input], packages))).toThrow(input);
    }
    expect(() => refuseLibraryInEntry({ inputs: {}, outputs: {} })).toThrow("no output for src/index.ts");
  });

  test("refuse a package that was not reviewed, and a reviewed one that is gone", () => {
    expect(() => refuseDependencies(planted([], packages))).not.toThrow();
    expect(() => refuseDependencies(planted([], [...packages, "../../node_modules/@a/b/index.js"]))).toThrow(
      "is made of @a/b",
    );
    expect(() => refuseDependencies(planted([], packages.slice(1)))).toThrow(`is not made of ${READER_PACKAGES[0]}`);
  });

  test("refuse every built-in that reaches a network, a process or a thread, and any name that is no built-in", () => {
    expect(() => refuseReaderImports(planted([], [], ["node:fs", "crypto"]))).not.toThrow();
    const closed = [
      "net",
      "tls",
      "http",
      "https",
      "http2",
      "dgram",
      "dns",
      "dns/promises",
      "child_process",
      "worker_threads",
    ];
    for (const name of [...closed, "cluster", "inspector", "module", "undici", "./chunk.mjs"]) {
      expect(() => refuseReaderImports(planted([], [], [`node:${name}`]))).toThrow(name);
      expect(() => refuseReaderImports(planted([], [], [name]))).toThrow(name);
    }
  });

  test("refuse a load by a name that is not written", () => {
    const working = path.join(scratch, "loads");
    for (const [text, form] of [
      ["const a = await import(name);", "calls import()"],
      ["const a = require(name);", "calls require()"],
      ["const a = { b: require };", "reads require"],
      ['import { createRequire } from "node:module";', "names createRequire"],
      ['a["require"]("b");', "a member named require"],
    ] as const) {
      writeFileSync(working, text);
      expect(() => refuseRuntimeLoads({ outputs: { loads: {} } }, scratch)).toThrow(form);
    }
    writeFileSync(working, 'const a = { require: 1 }; a.require; export { a as require }; await import("node:fs");');
    expect(() => refuseRuntimeLoads({ outputs: { loads: {} } }, scratch)).not.toThrow();
  });
});

test("an argument the build does not take prints the usage and exits 2", () => {
  const out = path.join(tmpdir(), "msaccess-build-unused");
  for (const args of [
    [],
    ["--outdir", "out"],
    ["--outdir", out, "--metafile", "m.json"],
    ["--outdir", out, "--minify"],
  ]) {
    const run = Bun.spawnSync(["node", "build.mjs", ...args], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });
    expect({ code: run.exitCode, out: run.stdout.toString() }).toEqual({ code: 2, out: "" });
    expect(run.stderr.toString().trim()).toBe(USAGE);
  }
});
