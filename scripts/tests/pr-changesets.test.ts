/**
 * scripts/pr-changesets.ts holds a pull request that changes a package's shipped files to a changeset naming that
 * package (CONTRIBUTING.md): the CI job "Pull Request Changesets" (.github/workflows/ci.yml) feeds it the changed paths,
 * the checked-out tree, where it reads each package's package.json and each changed changeset, and the base tree, where
 * it reads a provider package's package.json before the change.
 * Each rule is proven on a planted tree, and the command line on its exit codes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { changesetPackages, changesetProblem, shippedPackageDirectories } from "../pr-changesets";
import { REPOSITORY_ROOT } from "./helpers/planted-root";

/** The changesets directory, spelled once so no path below reads as a cited document. */
const CHANGESETS = ".changeset";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A throwaway tree holding `files`, each path relative to it. */
function plantedTree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "pr-changesets-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

function packageJson(name: string, members: Readonly<Record<string, unknown>> = {}): string {
  const manifest = { name, version: "0.1.0", description: "A package.", license: "MIT", type: "module", ...members };
  return `${JSON.stringify(manifest)}\n`;
}

function changeset(...lines: string[]): string {
  return `---\n${lines.join("\n")}\n---\n\nWhat changed.\n`;
}

const PACKAGES = {
  "providers/postgres/package.json": packageJson("@libredb/provider-postgres"),
  "providers/redis/package.json": packageJson("@libredb/provider-redis"),
  "sdk/package.json": packageJson("@libredb/provider-sdk", {
    exports: {
      ".": "./src/index.ts",
      "./fixtures/minimal-manifest.json": "./tests/fixtures/minimal-manifest.json",
    },
  }),
};

describe("the packages whose shipped files a pull request changes", () => {
  test("are each package directory a shipped path lies under, once, in order", () => {
    const root = plantedTree(PACKAGES);
    expect(
      shippedPackageDirectories(
        root,
        [
          "providers/redis/src/session.ts",
          "providers/postgres/docs/postgres.md",
          "providers/redis/package.json",
          "sdk/README.md",
        ],
        plantedTree(PACKAGES),
      ),
    ).toEqual(["providers/redis", "providers/postgres", "sdk"]);
  });

  test("leave out a package's tests, its CHANGELOG.md, the root files and the repository's scripts", () => {
    const root = plantedTree(PACKAGES);
    expect(
      shippedPackageDirectories(
        root,
        [
          "providers/postgres/tests/unit/provider.test.ts",
          "providers/postgres/CHANGELOG.md",
          "sdk/tests/sql/entry.test.ts",
          "sdk/CHANGELOG.md",
          "bun.lock",
          "README.md",
          "scripts/pr-scope.ts",
          ".github/workflows/ci.yml",
          "providers-notes.md",
          "",
        ],
        plantedTree(PACKAGES),
      ),
    ).toEqual([]);
  });

  test("count a file under tests/ that the package's exports publish", () => {
    const root = plantedTree(PACKAGES);
    expect(
      shippedPackageDirectories(root, ["sdk/tests/fixtures/minimal-manifest.json"], plantedTree(PACKAGES)),
    ).toEqual(["sdk"]);
  });

  test("leave out a provider's package.json change that its published form drops, such as its dependencies", () => {
    const base = plantedTree(PACKAGES);
    const root = plantedTree({
      ...PACKAGES,
      "providers/postgres/package.json": packageJson("@libredb/provider-postgres", {
        private: true,
        scripts: { build: "node build.mjs" },
        exports: { ".": "./src/index.ts" },
        dependencies: { "@libredb/provider-sdk": "workspace:*", pg: "8.0.0" },
        devDependencies: { esbuild: "0.28.2" },
      }),
    });
    expect(shippedPackageDirectories(root, ["providers/postgres/package.json"], base)).toEqual([]);
  });

  test("count a provider's package.json change to a member its published form states, such as its version", () => {
    const base = plantedTree(PACKAGES);
    const root = plantedTree({
      ...PACKAGES,
      "providers/postgres/package.json": packageJson("@libredb/provider-postgres", { version: "0.2.0" }),
      "providers/redis/package.json": packageJson("@libredb/provider-redis", { description: "Changed." }),
    });
    expect(
      shippedPackageDirectories(root, ["providers/postgres/package.json", "providers/redis/package.json"], base),
    ).toEqual(["providers/postgres", "providers/redis"]);
  });

  test("count a provider package.json the base tree does not hold, and every change to the SDK's package.json", () => {
    const base = plantedTree({ "sdk/package.json": PACKAGES["sdk/package.json"] });
    const root = plantedTree({
      ...PACKAGES,
      "sdk/package.json": packageJson("@libredb/provider-sdk", { exports: { ".": "./src/main.ts" } }),
    });
    expect(shippedPackageDirectories(root, ["providers/postgres/package.json", "sdk/package.json"], base)).toEqual([
      "providers/postgres",
      "sdk",
    ]);
  });

  test("refuse a provider's package.json whose published form refuses it, naming the tree", () => {
    const base = plantedTree(PACKAGES);
    const root = plantedTree({
      ...PACKAGES,
      "providers/postgres/package.json": '{"name":"@libredb/provider-postgres"}',
    });
    expect(() => shippedPackageDirectories(root, ["providers/postgres/package.json"], base)).toThrow(
      'the published form of providers/postgres/package.json of the checked-out tree refuses it: providers/postgres/package.json has no string "version"',
    );
    const broken = plantedTree({ ...PACKAGES, "providers/postgres/package.json": "{" });
    expect(() => shippedPackageDirectories(plantedTree(PACKAGES), ["providers/postgres/package.json"], broken)).toThrow(
      "providers/postgres/package.json of the base tree is not JSON",
    );
  });

  test("leave out a package the pull request removes, whose package.json the tree no longer holds", () => {
    const root = plantedTree(PACKAGES);
    expect(shippedPackageDirectories(root, ["providers/retired/src/index.ts"], plantedTree(PACKAGES))).toEqual([]);
  });
});

describe("the packages a changeset names", () => {
  test("are the keys of its front matter, quoted or not", () => {
    expect(
      changesetPackages(
        changeset(
          '"@libredb/provider-postgres": patch',
          "@libredb/provider-redis: minor",
          "'@libredb/provider-sdk': major",
        ),
        `${CHANGESETS}/x.md`,
      ),
    ).toEqual(["@libredb/provider-postgres", "@libredb/provider-redis", "@libredb/provider-sdk"]);
  });

  test("are none for an empty changeset", () => {
    expect(changesetPackages("---\n---\n", `${CHANGESETS}/empty.md`)).toEqual([]);
  });

  test("refuse a file with no front matter, or a line that names no package and bump, naming the file", () => {
    expect(() => changesetPackages("What changed.\n", `${CHANGESETS}/x.md`)).toThrow(
      `${CHANGESETS}/x.md does not open with a front matter block`,
    );
    expect(() => changesetPackages('---\n"@libredb/provider-postgres": patch\n', `${CHANGESETS}/x.md`)).toThrow(
      `${CHANGESETS}/x.md does not open with a front matter block`,
    );
    expect(() => changesetPackages(changeset('"@libredb/provider-postgres": huge'), `${CHANGESETS}/x.md`)).toThrow(
      `${CHANGESETS}/x.md line 2 is not \`"<package name>": patch\`, \`minor\` or \`major\``,
    );
  });
});

describe("the changeset rule", () => {
  test("lets a pull request that adds a changeset naming each package it changes", () => {
    const root = plantedTree({
      ...PACKAGES,
      [`${CHANGESETS}/postgres-fix.md`]: changeset('"@libredb/provider-postgres": patch'),
      [`${CHANGESETS}/sdk-entry.md`]: changeset('"@libredb/provider-sdk": minor', '"@libredb/provider-redis": patch'),
    });
    expect(
      changesetProblem(
        root,
        [
          "providers/postgres/src/provider.ts",
          "providers/redis/src/session.ts",
          "sdk/src/index.ts",
          `${CHANGESETS}/postgres-fix.md`,
          `${CHANGESETS}/sdk-entry.md`,
        ],
        plantedTree(PACKAGES),
      ),
    ).toBeUndefined();
  });

  test("lets a pull request that changes only tests, changelogs, root files and scripts", () => {
    const root = plantedTree(PACKAGES);
    expect(
      changesetProblem(
        root,
        ["providers/postgres/tests/unit/a.test.ts", "bun.lock", "scripts/pr-scope.ts"],
        plantedTree(PACKAGES),
      ),
    ).toBeUndefined();
  });

  test("refuses a pull request that changes two packages with no changeset, naming both", () => {
    const root = plantedTree(PACKAGES);
    expect(
      changesetProblem(root, ["providers/postgres/src/provider.ts", "sdk/package.json"], plantedTree(PACKAGES)),
    ).toBe(
      'This pull request changes the shipped files of 2 packages and adds no changeset naming them: @libredb/provider-postgres (providers/postgres), @libredb/provider-sdk (sdk). Add one with `bunx changeset` for each (CONTRIBUTING.md, "Changesets").',
    );
  });

  test("refuses the package a changeset leaves out, and reads only the changesets the pull request changes", () => {
    const root = plantedTree({
      ...PACKAGES,
      [`${CHANGESETS}/postgres-fix.md`]: changeset('"@libredb/provider-postgres": patch'),
      [`${CHANGESETS}/pending-on-main.md`]: changeset('"@libredb/provider-redis": patch'),
    });
    expect(
      changesetProblem(
        root,
        ["providers/postgres/src/provider.ts", "providers/redis/src/session.ts", `${CHANGESETS}/postgres-fix.md`],
        plantedTree(PACKAGES),
      ),
    ).toBe(
      'This pull request changes the shipped files of 1 package and adds no changeset naming it: @libredb/provider-redis (providers/redis). Add one with `bunx changeset` for each (CONTRIBUTING.md, "Changesets").',
    );
  });

  test("does not count a changeset the pull request deletes, or a file under .changeset/ that is no changeset", () => {
    const root = plantedTree({
      ...PACKAGES,
      [`${CHANGESETS}/README.md`]: "# Changesets\n",
      [`${CHANGESETS}/config.json`]: "{}\n",
    });
    expect(
      changesetProblem(
        root,
        [
          "providers/postgres/src/provider.ts",
          `${CHANGESETS}/consumed.md`,
          `${CHANGESETS}/README.md`,
          `${CHANGESETS}/config.json`,
        ],
        plantedTree(PACKAGES),
      ),
    ).toBeString();
  });

  test("refuses a changed package whose package.json states no name, naming the file", () => {
    const root = plantedTree({ ...PACKAGES, "providers/postgres/package.json": "{}\n" });
    expect(() => changesetProblem(root, ["providers/postgres/src/provider.ts"], plantedTree(PACKAGES))).toThrow(
      'providers/postgres/package.json states no string "name"',
    );
    const broken = plantedTree({ ...PACKAGES, "providers/postgres/package.json": "{" });
    expect(() => changesetProblem(broken, ["providers/postgres/src/provider.ts"], plantedTree(PACKAGES))).toThrow(
      "providers/postgres/package.json is not JSON",
    );
  });
});

describe("the command line", () => {
  function run(args: string[], input: string) {
    return spawnSync("bun", [path.join(REPOSITORY_ROOT, "scripts/pr-changesets.ts"), ...args], {
      input,
      encoding: "utf8",
    });
  }

  test("exits 0 when every changed package has its changeset", () => {
    const root = plantedTree({
      ...PACKAGES,
      [`${CHANGESETS}/fix.md`]: changeset('"@libredb/provider-postgres": patch'),
    });
    const result = run([root, plantedTree(PACKAGES)], `providers/postgres/src/provider.ts\n${CHANGESETS}/fix.md\n`);
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("exits 0 when the pull request only declares a dependency in providers' package.json", () => {
    const declared = { dependencies: { "@libredb/provider-sdk": "workspace:*" } };
    const root = plantedTree({
      ...PACKAGES,
      "providers/postgres/package.json": packageJson("@libredb/provider-postgres", declared),
      "providers/redis/package.json": packageJson("@libredb/provider-redis", declared),
    });
    const result = run(
      [root, plantedTree(PACKAGES)],
      "providers/postgres/package.json\nproviders/redis/package.json\n",
    );
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("exits 1 with the packages a changeset is missing for", () => {
    const root = plantedTree(PACKAGES);
    const result = run(
      [root, plantedTree(PACKAGES)],
      "providers/postgres/src/provider.ts\nproviders/redis/README.md\n",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("@libredb/provider-postgres (providers/postgres), @libredb/provider-redis");
  });

  test("exits 2 for any other command line", () => {
    expect(run([], "").status).toBe(2);
    expect(run([plantedTree(PACKAGES)], "").status).toBe(2);
  });

  test("exits 3 with the reason when a changeset it reads is malformed", () => {
    const root = plantedTree({ ...PACKAGES, [`${CHANGESETS}/bad.md`]: "no front matter\n" });
    const result = run([root, plantedTree(PACKAGES)], `providers/postgres/src/provider.ts\n${CHANGESETS}/bad.md\n`);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(`${CHANGESETS}/bad.md does not open with a front matter block`);
  });
});
