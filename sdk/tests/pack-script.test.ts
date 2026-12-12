/**
 * The pure half of `bun run pack` (scripts/pack.ts): its command line, the published manifest it writes at pack time,
 * the build plan it reads from the package's manifest, and the check of the staged package. Moved from
 * libredb-studio's tests/unit/provider-sdk/sdk-pack.test.ts.
 *
 * The build and the pack themselves run in tests/pack.test.ts, in a child process, which installs the tarball outside
 * the repository and imports and type-checks it there.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPlan,
  main,
  missingPublishedFiles,
  parsePackArguments,
  publishedManifest,
  SDK_BUILD_TSCONFIG,
  SDK_DIRECTORY,
  sdkRepository,
} from "../scripts/pack";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const SDK_MANIFEST = JSON.parse(readFileSync(path.join(SDK_DIRECTORY, "package.json"), "utf8")) as Record<
  string,
  unknown
>;

/** A small ES module manifest with one TypeScript entry, one nested entry and one JSON entry. */
function manifest(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "@libredb/planted",
    version: "1.0.0",
    private: true,
    type: "module",
    types: "./src/index.ts",
    exports: {
      ".": "./src/index.ts",
      "./calls": "./src/calls/index.ts",
      "./schema.json": "./src/manifest/schema.json",
    },
    dependencies: { ajv: "^8.17.1" },
    ...fields,
  };
}

/** The repository field a planted package is published with. */
const REPOSITORY = { type: "git", url: "git+https://example.test/planted.git", directory: "sdk" } as const;

describe("the published manifest", () => {
  test("publishedManifest points each TypeScript entry at its built module and declaration under dist/, and the JSON entry at its copy", () => {
    const published = publishedManifest(manifest(), REPOSITORY);

    expect(published.types).toBe("./dist/index.d.ts");
    expect(published.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./calls": { types: "./dist/calls/index.d.ts", default: "./dist/calls/index.js" },
      "./schema.json": "./dist/manifest/schema.json",
    });
    expect(Object.keys(published.exports as object)).toEqual([".", "./calls", "./schema.json"]);
  });

  test("publishedManifest drops private, scripts and devDependencies, adds the repository, the homepage and the bugs last, and leaves every other field as written", () => {
    const source = manifest({
      description: "d",
      license: "MIT",
      scripts: { pack: "bun scripts/pack.ts" },
      devDependencies: { typescript: "^6.0.3" },
    });
    const published = publishedManifest(source, REPOSITORY);

    const dropped = new Set(["private", "scripts", "devDependencies"]);
    expect(Object.keys(published)).toEqual([
      ...Object.keys(source).filter((field) => !dropped.has(field)),
      "repository",
      "homepage",
      "bugs",
    ]);
    const added = new Set(["exports", "types", "repository", "homepage", "bugs"]);
    const kept = (fields: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(fields).filter(([field]) => !added.has(field) && !dropped.has(field)));
    expect(kept(published)).toEqual(kept(source));
    expect(published.repository).toEqual(REPOSITORY);
    expect(published.homepage).toBe("https://example.test/planted/tree/main/sdk");
    expect(published.bugs).toBe("https://example.test/planted/issues");
    expect(source.private).toBe(true);
    expect(source.exports).toEqual(manifest().exports);
  });

  test("publishedManifest points a JSON entry under tests/fixtures/ at its copy under dist/fixtures/", () => {
    const published = publishedManifest(
      manifest({
        exports: {
          ".": "./src/index.ts",
          "./fixtures/a.json": "./tests/fixtures/a.json",
          "./fixtures/b/c.json": "./tests/fixtures/b/c.json",
        },
      }),
      REPOSITORY,
    );

    expect(published.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./fixtures/a.json": "./dist/fixtures/a.json",
      "./fixtures/b/c.json": "./dist/fixtures/b/c.json",
    });
  });

  test("the SDK is published from the repository's url, at directory sdk", () => {
    expect(sdkRepository()).toEqual({
      type: "git",
      url: "git+https://github.com/libredb/libredb-studio-plugins.git",
      directory: "sdk",
    });
  });

  test("publishedManifest refuses an entry that is not one TypeScript or JSON file under src/, naming it", () => {
    for (const target of [
      "./dist/index.js",
      { default: "./src/index.ts" },
      "./src/x.mjs",
      null,
      "src/index.ts",
      "./tests/x.json",
      "./tests/fixtures/x.ts",
      "./tests/fixtures/.json",
    ]) {
      expect(() =>
        publishedManifest(manifest({ exports: { ".": "./src/index.ts", "./x": target } }), REPOSITORY),
      ).toThrow(`exports "./x" is ${JSON.stringify(target)}`);
    }
    expect(() => publishedManifest(manifest({ types: "./dist/index.d.ts" }), REPOSITORY)).toThrow(
      'types is "./dist/index.d.ts"',
    );
    expect(() => publishedManifest(manifest({ types: "./src/schema.json" }), REPOSITORY)).toThrow(
      'types is "./src/schema.json"',
    );
  });

  test("publishedManifest refuses a package that is not an ES module, and one without an exports object", () => {
    expect(() => publishedManifest(manifest({ type: "commonjs" }), REPOSITORY)).toThrow(
      '"type" is "commonjs", not "module"',
    );
    expect(() => publishedManifest(manifest({ type: undefined }), REPOSITORY)).toThrow(
      '"type" is undefined, not "module"',
    );
    for (const exports of [undefined, "./src/index.ts", ["./src/index.ts"], null]) {
      expect(() => publishedManifest(manifest({ exports }), REPOSITORY)).toThrow("has no exports object");
    }
  });

  test("the repository's SDK manifest maps to a published one with no refusal", () => {
    const published = publishedManifest(SDK_MANIFEST, sdkRepository());

    expect(Object.keys(published.exports as object)).toEqual(Object.keys(SDK_MANIFEST.exports as object));
    expect(published.dependencies).toEqual({ ajv: expect.any(String) });
    expect(published.private).toBeUndefined();
    expect((published.exports as Record<string, unknown>)["./fixtures/minimal-manifest.json"]).toBe(
      "./dist/fixtures/minimal-manifest.json",
    );
    expect(published.type).toBe("module");
  });
});

describe("the build plan and the staged package", () => {
  test("buildPlan names one build entry per TypeScript entry and one copy per JSON entry, under the SDK directory", () => {
    const plan = buildPlan(manifest(), "/sdk");

    expect(plan.entries).toEqual({
      index: path.join("/sdk", "src", "index.ts"),
      "calls/index": path.join("/sdk", "src", "calls", "index.ts"),
    });
    expect(plan.copies).toEqual([
      { from: path.join("/sdk", "src", "manifest", "schema.json"), to: path.join("dist", "manifest", "schema.json") },
    ]);
  });

  test("buildPlan builds the repository SDK's twenty-two TypeScript entries and copies its schema, its smallest manifest and the three fixtures Studio's tests read", () => {
    const plan = buildPlan(SDK_MANIFEST, SDK_DIRECTORY);

    expect(Object.keys(plan.entries)).toEqual([
      "index",
      "manifest/index",
      "manifest/absent-readings",
      "manifest/compose",
      "manifest/digests",
      "manifest/manifest-schema.generated",
      "values/index",
      "errors/index",
      "calls/index",
      "sql/index",
      "agent/index",
      "rows/index",
      "console/index",
      "vector/index",
      "objects/index",
      "net/index",
      "xml/index",
      "tokenizer/index",
      "completion/index",
      "plan/index",
      "grpc/index",
      "testing/index",
    ]);
    expect(plan.copies.map((copy) => path.relative(SDK_DIRECTORY, copy.from).split(path.sep).join("/"))).toEqual([
      "src/manifest/manifest.schema.json",
      "src/manifest/smallest-manifest.json",
      "tests/fixtures/minimal-manifest.json",
      "tests/fixtures/tokenizer/command-words.json",
      "tests/fixtures/sql-writing-facts.json",
    ]);
    expect(plan.copies.slice(2).map((copy) => copy.to.split(path.sep).join("/"))).toEqual([
      "dist/fixtures/minimal-manifest.json",
      "dist/fixtures/tokenizer/command-words.json",
      "dist/fixtures/sql-writing-facts.json",
    ]);
    expect(path.dirname(SDK_BUILD_TSCONFIG)).toBe(SDK_DIRECTORY);
  });

  test("missingPublishedFiles names every published target the staged package lacks", () => {
    const staged = mkdtempSync(path.join(tmpdir(), "sdk-pack-staged-"));
    try {
      const published = publishedManifest(manifest(), REPOSITORY);
      expect(missingPublishedFiles(published, staged)).toEqual([
        "types ./dist/index.d.ts",
        'exports["."].types ./dist/index.d.ts',
        'exports["."].default ./dist/index.js',
        'exports["./calls"].types ./dist/calls/index.d.ts',
        'exports["./calls"].default ./dist/calls/index.js',
        'exports["./schema.json"] ./dist/manifest/schema.json',
      ]);

      mkdirSync(path.join(staged, "dist", "calls"), { recursive: true });
      for (const file of ["index.d.ts", "index.js", "calls/index.d.ts"]) {
        writeFileSync(path.join(staged, "dist", file), "");
      }
      expect(missingPublishedFiles(published, staged)).toEqual([
        'exports["./calls"].default ./dist/calls/index.js',
        'exports["./schema.json"] ./dist/manifest/schema.json',
      ]);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  });
});

describe("the command line", () => {
  test("parsePackArguments takes --out and one directory", () => {
    expect(parsePackArguments(["--out", "a"])).toEqual({ out: "a" });
    for (const argv of [[], ["--out"], ["--out", "--x"], ["--out", "a", "b"], ["--outdir", "a"]]) {
      expect(parsePackArguments(argv)).toBeNull();
    }
  });

  test("the command line is --out and one directory; anything else exits 2 with the usage line and builds nothing", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    try {
      const refused = [[], ["--out"], ["--out", "--x"], ["--out", "a", "b"], ["--outdir", "a"]];
      expect(await Promise.all(refused.map((argv) => main(argv)))).toEqual([2, 2, 2, 2, 2]);
    } finally {
      console.error = original;
    }
    expect(errors).toEqual(Array(5).fill("Usage: bun run pack -- --out <dir>"));
  });

  test("the package's package.json runs the pack as pack", () => {
    const scripts = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).scripts as Record<
      string,
      string
    >;

    expect(scripts.pack).toBe("bun scripts/pack.ts");
  });
});
