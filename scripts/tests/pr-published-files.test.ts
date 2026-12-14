/**
 * scripts/pr-published-files.ts holds a pull request to a changeset for every provider package whose published files
 * it changes, however the change reaches them: the package's own files, the SDK it bundles, the root lockfile or the
 * toolchain (CONTRIBUTING.md, "Changesets"). The CI job "Pull Request Changesets" (.github/workflows/ci.yml) builds the
 * published files of every provider at the pull request's base and at its head with the script, then feeds it the two
 * built trees, the changed paths and the checked-out tree.
 * The build is proven on a planted tree with a stand-in build, the comparison and the rule on planted built trees,
 * and the command line on its exit codes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPublishedTree, changedPublishedPackages, publishedFilesProblem } from "../pr-published-files";
import { REPOSITORY_ROOT } from "./helpers/planted-root";

/** The changesets directory, spelled once so no path below reads as a cited document. */
const CHANGESETS = ".changeset";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = mkdtempSync(path.join(tmpdir(), "pr-published-files-"));
  roots.push(root);
  return root;
}

/** A throwaway tree holding `files`, each path relative to it. */
function plantedTree(files: Readonly<Record<string, string>>): string {
  const root = temporary();
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

/** Every file under `directory`, as sorted relative POSIX paths. */
function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

function changeset(...lines: string[]): string {
  return `---\n${lines.join("\n")}\n---\n\nWhat changed.\n`;
}

/** A published package.json as the built tree holds it. */
function published(name: string): string {
  return `${JSON.stringify({ name, version: "0.1.0" }, null, 2)}\n`;
}

/** A built tree of two providers, postgres and redis, each with its published package.json and bundle. */
function builtTree(overrides: Readonly<Record<string, string | null>> = {}): string {
  const files: Record<string, string> = {
    "providers/postgres/package.json": published("@libredb/provider-postgres"),
    "providers/postgres/dist/index.js": "export const engine = 'postgres';\n",
    "providers/redis/package.json": published("@libredb/provider-redis"),
    "providers/redis/dist/index.js": "export const engine = 'redis';\n",
  };
  for (const [file, content] of Object.entries(overrides)) {
    if (content === null) delete files[file];
    else files[file] = content;
  }
  return plantedTree(files);
}

describe("the providers whose published files differ", () => {
  test("are none between two identical built trees", () => {
    expect(changedPublishedPackages(builtTree(), builtTree())).toEqual([]);
  });

  test("are each provider with a file whose bytes differ, a file added or a file removed, in directory order", () => {
    const base = builtTree({ "providers/postgres/docs/postgres.md": "# Postgres\n" });
    const head = builtTree({
      "providers/redis/dist/index.js": "export const engine = 'redis!';\n",
      "providers/redis/dist/chunks/wire.js": "export {};\n",
    });
    expect(changedPublishedPackages(base, head)).toEqual([
      { directory: "providers/postgres", name: "@libredb/provider-postgres" },
      { directory: "providers/redis", name: "@libredb/provider-redis" },
    ]);
  });

  test("count a provider the head adds, and leave out one the head removes, which has no release to name", () => {
    const base = builtTree();
    const head = builtTree({
      "providers/redis/package.json": null,
      "providers/redis/dist/index.js": null,
      "providers/sqlite/package.json": published("@libredb/provider-sqlite"),
      "providers/sqlite/dist/index.js": "export {};\n",
    });
    expect(changedPublishedPackages(base, head)).toEqual([
      { directory: "providers/sqlite", name: "@libredb/provider-sqlite" },
    ]);
  });

  test("refuse a built provider whose published package.json states no name, naming the file", () => {
    const head = builtTree({ "providers/redis/package.json": "{}\n" });
    expect(() => changedPublishedPackages(builtTree(), head)).toThrow(
      'providers/redis/package.json of the built tree states no string "name"',
    );
  });
});

describe("the published files rule", () => {
  const SDK_CHANGE = ["sdk/src/manifest/compose.ts"];

  test("lets a pull request whose built trees are identical, whatever it changes", () => {
    const root = plantedTree({});
    expect(
      publishedFilesProblem(builtTree(), builtTree(), root, ["providers/redis/tests/unit/a.test.ts", "README.md"]),
    ).toBeUndefined();
  });

  test("refuses a pull request that changes two providers' published files with no changeset, naming both", () => {
    const root = plantedTree({});
    const head = builtTree({
      "providers/postgres/dist/index.js": "changed\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(publishedFilesProblem(builtTree(), head, root, SDK_CHANGE)).toBe(
      'This pull request changes the published files of 2 provider packages and adds no changeset naming them: @libredb/provider-postgres (providers/postgres), @libredb/provider-redis (providers/redis). A change to the SDK, the lockfile or the toolchain reaches every provider that bundles it, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
  });

  test("lets the pull request once the changesets it adds or changes name each provider", () => {
    const root = plantedTree({
      [`${CHANGESETS}/sdk-compose.md`]: changeset(
        '"@libredb/provider-sdk": patch',
        '"@libredb/provider-postgres": patch',
      ),
      [`${CHANGESETS}/redis.md`]: changeset('"@libredb/provider-redis": patch'),
    });
    const head = builtTree({
      "providers/postgres/dist/index.js": "changed\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(
      publishedFilesProblem(builtTree(), head, root, [
        ...SDK_CHANGE,
        `${CHANGESETS}/sdk-compose.md`,
        `${CHANGESETS}/redis.md`,
      ]),
    ).toBeUndefined();
  });

  /** A checked-out tree whose SDK and providers are as `providers` gives each provider package.json's members. */
  function checkedOutTree(
    providers: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
    files: Readonly<Record<string, string>> = {},
  ): string {
    const manifests = Object.fromEntries(
      Object.entries(providers).map(([name, members]) => [
        `providers/${name}/package.json`,
        `${JSON.stringify({ name: `@libredb/provider-${name}`, version: "0.1.0", ...members })}\n`,
      ]),
    );
    return plantedTree({
      "sdk/package.json": `${JSON.stringify({ name: "@libredb/provider-sdk", version: "0.4.0" })}\n`,
      ...manifests,
      ...files,
    });
  }

  const DECLARED = { dependencies: { "@libredb/provider-sdk": "workspace:*" } };

  test("lets a changeset releasing the SDK cover each provider that declares it, which Changesets releases with it", () => {
    const root = checkedOutTree(
      { postgres: DECLARED, redis: DECLARED },
      { [`${CHANGESETS}/sdk-compose.md`]: changeset('"@libredb/provider-sdk": minor') },
    );
    const head = builtTree({
      "providers/postgres/dist/index.js": "changed\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(publishedFilesProblem(builtTree(), head, root, [...SDK_CHANGE, `${CHANGESETS}/sdk-compose.md`])).toBe(
      undefined,
    );
  });

  test("refuses a provider that does not declare the SDK in dependencies at workspace:*, under an SDK changeset", () => {
    const root = checkedOutTree(
      {
        postgres: { devDependencies: { "@libredb/provider-sdk": "workspace:*" } },
        redis: { dependencies: { "@libredb/provider-sdk": "workspace:^" } },
      },
      { [`${CHANGESETS}/sdk-compose.md`]: changeset('"@libredb/provider-sdk": minor') },
    );
    const head = builtTree({
      "providers/postgres/dist/index.js": "changed\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(publishedFilesProblem(builtTree(), head, root, [...SDK_CHANGE, `${CHANGESETS}/sdk-compose.md`])).toBe(
      'This pull request changes the published files of 2 provider packages and adds no changeset naming them: @libredb/provider-postgres (providers/postgres), @libredb/provider-redis (providers/redis). A change to the SDK, the lockfile or the toolchain reaches every provider that bundles it, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
  });

  test("refuses a provider that declares the SDK when no changeset of the pull request releases the SDK", () => {
    const root = checkedOutTree(
      { postgres: DECLARED, redis: DECLARED },
      {
        [`${CHANGESETS}/postgres.md`]: changeset('"@libredb/provider-postgres": patch'),
        [`${CHANGESETS}/pending-on-main.md`]: changeset('"@libredb/provider-sdk": patch'),
      },
    );
    const head = builtTree({
      "providers/postgres/dist/index.js": "changed\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(publishedFilesProblem(builtTree(), head, root, ["bun.lock", `${CHANGESETS}/postgres.md`])).toBe(
      'This pull request changes the published files of 1 provider package and adds no changeset naming it: @libredb/provider-redis (providers/redis). A change to the SDK, the lockfile or the toolchain reaches every provider that bundles it, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
  });

  test("refuses a checked-out provider package.json that is not JSON, naming it", () => {
    const root = checkedOutTree(
      { postgres: DECLARED },
      {
        "providers/redis/package.json": "{",
        [`${CHANGESETS}/sdk-compose.md`]: changeset('"@libredb/provider-sdk": minor'),
      },
    );
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    expect(() => publishedFilesProblem(builtTree(), head, root, [`${CHANGESETS}/sdk-compose.md`])).toThrow(
      "providers/redis/package.json is not JSON",
    );
  });

  test("reads only the changesets the pull request adds or changes", () => {
    const root = plantedTree({ [`${CHANGESETS}/pending-on-main.md`]: changeset('"@libredb/provider-redis": patch') });
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    expect(publishedFilesProblem(builtTree(), head, root, SDK_CHANGE)).toBe(
      'This pull request changes the published files of 1 provider package and adds no changeset naming it: @libredb/provider-redis (providers/redis). A change to the SDK, the lockfile or the toolchain reaches every provider that bundles it, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
  });
});

describe("the build of a tree's published files", () => {
  /** A stand-in for a provider's build.mjs: writes a bundle holding `text`, and the notices, under --outdir. */
  function standInBuild(text: string): string {
    return [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'const outdir = process.argv[process.argv.indexOf("--outdir") + 1];',
      'mkdirSync(path.join(outdir, "dist"), { recursive: true });',
      `writeFileSync(path.join(outdir, "dist", "index.js"), ${JSON.stringify(text)});`,
      'writeFileSync(path.join(outdir, "THIRD_PARTY_NOTICES.txt"), "none\\n");',
      "",
    ].join("\n");
  }

  /** A tree with the repository's published-form module and one stand-in provider package, postgres. */
  function sourceTree(build: string): string {
    const root = plantedTree({
      "package.json": `${JSON.stringify({ repository: { url: "git+https://github.com/libredb/libredb-studio-plugins.git" } })}\n`,
      LICENSE: "MIT\n",
      "providers/postgres/package.json": `${JSON.stringify({ name: "@libredb/provider-postgres", version: "0.1.0", description: "Postgres.", license: "MIT", type: "module" })}\n`,
      "providers/postgres/libredb-provider.json": "{}\n",
      "providers/postgres/README.md": "# Postgres\n",
      "providers/postgres/build.mjs": build,
      "providers/postgres/tests/unit/a.test.ts": "\n",
    });
    mkdirSync(path.join(root, "scripts/release"), { recursive: true });
    copyFileSync(
      path.join(REPOSITORY_ROOT, "scripts/release/published-form.ts"),
      path.join(root, "scripts/release/published-form.ts"),
    );
    return root;
  }

  test("writes each provider's published directory, by the tree's own build and published form", async () => {
    const tree = sourceTree(standInBuild("export {};\n"));
    const out = path.join(temporary(), "built");
    await buildPublishedTree(tree, out);
    expect(filesUnder(out)).toEqual([
      "providers/postgres/LICENSE",
      "providers/postgres/README.md",
      "providers/postgres/THIRD_PARTY_NOTICES.txt",
      "providers/postgres/dist/index.js",
      "providers/postgres/libredb-provider.json",
      "providers/postgres/package.json",
    ]);
    expect(JSON.parse(readFileSync(path.join(out, "providers/postgres/package.json"), "utf8")).name).toBe(
      "@libredb/provider-postgres",
    );
  });

  test("refuses a provider whose build fails, naming it", async () => {
    const tree = sourceTree("process.exit(4);\n");
    await expect(buildPublishedTree(tree, path.join(temporary(), "built"))).rejects.toThrow(
      "the build of providers/postgres failed (exit 4)",
    );
  });

  test("refuses a tree whose published-form module writes no published package", async () => {
    const tree = sourceTree(standInBuild("export {};\n"));
    writeFileSync(path.join(tree, "scripts/release/published-form.ts"), "export const other = 1;\n");
    await expect(buildPublishedTree(tree, path.join(temporary(), "built"))).rejects.toThrow(
      `${path.join(tree, "scripts/release/published-form.ts")} exports no writePublishedPackage function`,
    );
  });
});

describe("the command line", () => {
  function run(args: string[], input = "") {
    return spawnSync("bun", [path.join(REPOSITORY_ROOT, "scripts/pr-published-files.ts"), ...args], {
      input,
      encoding: "utf8",
    });
  }

  test("check exits 0 when the built trees are identical", () => {
    const result = run(["check", builtTree(), builtTree(), plantedTree({})], "sdk/tests/a.test.ts\n");
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("check exits 1 with the providers a changeset is missing for", () => {
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    const result = run(["check", builtTree(), head, plantedTree({})], "sdk/src/index.ts\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("@libredb/provider-redis (providers/redis)");
  });

  test("check exits 3 with the reason when a changeset it reads is malformed", () => {
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    const root = plantedTree({ [`${CHANGESETS}/bad.md`]: "no front matter\n" });
    const result = run(["check", builtTree(), head, root], `${CHANGESETS}/bad.md\n`);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(`${CHANGESETS}/bad.md does not open with a front matter block`);
  });

  test("build exits 1 naming the provider whose build fails", () => {
    const tree = plantedTree({
      "package.json": `${JSON.stringify({ repository: { url: "git+https://github.com/libredb/libredb-studio-plugins.git" } })}\n`,
      "providers/postgres/package.json": "{}\n",
      "providers/postgres/build.mjs": "process.exit(4);\n",
      "scripts/release/published-form.ts": "export function writePublishedPackage() {}\n",
    });
    const result = run(["build", tree, path.join(temporary(), "built")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the build of providers/postgres failed (exit 4)");
  });

  test("exits 2 for any other command line", () => {
    expect(run([]).status).toBe(2);
    expect(run(["check", "a"]).status).toBe(2);
    expect(run(["build", "a"]).status).toBe(2);
    expect(run(["publish", "a", "b"]).status).toBe(2);
  });
});
