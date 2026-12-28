/**
 * scripts/pr-published-files.ts holds a pull request that changes what a package would publish to a changeset naming
 * that package (CONTRIBUTING.md, "Changesets"), however the change reaches the published files: the package's own
 * files, the SDK a provider bundles, the root lockfile or the toolchain. The CI job "Pull Request Changesets"
 * (.github/workflows/ci.yml) builds the published files of the SDK and of every provider at the pull request's base and
 * at its head with the script, then feeds it the two built trees, the changed paths, the base's tree and the
 * checked-out tree. A pull request that withdraws the release of a changeset pending on its base is refused too,
 * except the Version Packages pull request, which the job's condition leaves out.
 * The build is proven on a planted tree with stand-in builds, the comparison and the rule on planted built trees, the
 * whole rule on planted trees built by esbuild and the repository's own SDK staging, and the command line on its exit
 * codes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPublishedTree,
  changedPublishedPackages,
  changesetPackages,
  publishedFilesProblem,
  withdrawnReleasesProblem,
} from "../pr-published-files";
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

/**
 * A built tree of the SDK and two providers, postgres and redis, each with its published package.json and its built
 * files.
 */
function builtTree(overrides: Readonly<Record<string, string | null>> = {}): string {
  const files: Record<string, string> = {
    "sdk/package.json": published("@libredb/provider-sdk"),
    "sdk/dist/index.d.ts": "/** The engine. */\nexport declare const engine: string;\n",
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

describe("the packages whose published files differ", () => {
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

  // Windows has no executable bit: chmod there sets only the read-only flag, so the mode planted here never reaches
  // the stat the rule reads (measured on windows-latest). The rule runs in the CI job "Pull Request Changesets" on
  // ubuntu-latest, where npm packs the mode.
  test.skipIf(process.platform === "win32")(
    "are each provider with a file whose executable bits differ, which npm packs with its mode (not on Windows: it has no executable bit)",
    () => {
      const head = builtTree();
      chmodSync(path.join(head, "providers/redis/dist/index.js"), 0o755);
      expect(changedPublishedPackages(builtTree(), head)).toEqual([
        { directory: "providers/redis", name: "@libredb/provider-redis" },
      ]);
    },
  );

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

  test("are the SDK too when its staged files differ, named by its published package.json, after the providers", () => {
    const head = builtTree({
      "sdk/dist/index.d.ts": "/** The engine's name. */\nexport declare const engine: string;\n",
      "providers/redis/dist/index.js": "changed\n",
    });
    expect(changedPublishedPackages(builtTree(), head)).toEqual([
      { directory: "providers/redis", name: "@libredb/provider-redis" },
      { directory: "sdk", name: "@libredb/provider-sdk" },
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
      'This pull request changes the published files of 2 packages and adds no changeset naming them: @libredb/provider-postgres (providers/postgres), @libredb/provider-redis (providers/redis). What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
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
      'This pull request changes the published files of 2 packages and adds no changeset naming them: @libredb/provider-postgres (providers/postgres), @libredb/provider-redis (providers/redis). What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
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
      'This pull request changes the published files of 1 package and adds no changeset naming it: @libredb/provider-redis (providers/redis). What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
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

  test("refuses a pull request that changes the SDK's staged files with no changeset, naming the SDK", () => {
    const head = builtTree({
      "sdk/dist/index.d.ts": "/** The engine's name. */\nexport declare const engine: string;\n",
    });
    expect(publishedFilesProblem(builtTree(), head, plantedTree({}), ["sdk/src/index.ts"])).toBe(
      'This pull request changes the published files of 1 package and adds no changeset naming it: @libredb/provider-sdk (sdk). What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
    const root = plantedTree({ [`${CHANGESETS}/sdk-docs.md`]: changeset('"@libredb/provider-sdk": patch') });
    expect(publishedFilesProblem(builtTree(), head, root, ["sdk/src/index.ts", `${CHANGESETS}/sdk-docs.md`])).toBe(
      undefined,
    );
  });

  test("does not count a file under .changeset/ that is no changeset", () => {
    const root = plantedTree({
      [`${CHANGESETS}/README.md`]: "# Changesets\n",
      [`${CHANGESETS}/config.json`]: "{}\n",
    });
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    expect(
      publishedFilesProblem(builtTree(), head, root, [`${CHANGESETS}/README.md`, `${CHANGESETS}/config.json`]),
    ).toBeString();
  });

  test("reads only the changesets the pull request adds or changes", () => {
    const root = plantedTree({ [`${CHANGESETS}/pending-on-main.md`]: changeset('"@libredb/provider-redis": patch') });
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    expect(publishedFilesProblem(builtTree(), head, root, SDK_CHANGE)).toBe(
      'This pull request changes the published files of 1 package and adds no changeset naming it: @libredb/provider-redis (providers/redis). What a package publishes changes with its own files, the SDK it bundles, the lockfile and the toolchain, so add a changeset naming each with `bunx changeset` (CONTRIBUTING.md, "Changesets").',
    );
  });
});

describe("the pending releases rule", () => {
  const REDIS = '"@libredb/provider-redis": patch';
  const POSTGRES = '"@libredb/provider-postgres": patch';

  /** The refusal of a head whose changesets are `head` over a base whose changesets are `base`, each by file name. */
  function problem(
    base: Readonly<Record<string, string>>,
    head: Readonly<Record<string, string>>,
    headOut = builtTree(),
  ): string | undefined {
    const tree = (changesets: Readonly<Record<string, string>>) =>
      plantedTree(
        Object.fromEntries(Object.entries(changesets).map(([file, text]) => [`${CHANGESETS}/${file}`, text])),
      );
    return withdrawnReleasesProblem(headOut, tree(base), tree(head));
  }

  test("refuses a changeset the pull request deletes, naming each package it released", () => {
    expect(problem({ "pending.md": changeset(REDIS, POSTGRES) }, {})).toBe(
      `This pull request deletes or narrows a changeset pending on its base and adds no changeset naming the 2 packages it no longer releases: @libredb/provider-postgres (${CHANGESETS}/pending.md), @libredb/provider-redis (${CHANGESETS}/pending.md). The change the changeset describes would never be released, so restore it or name each package in another changeset (CONTRIBUTING.md, "Changesets").`,
    );
  });

  test("refuses a changeset the pull request removes a package from, naming that package alone", () => {
    expect(problem({ "pending.md": changeset(REDIS, POSTGRES) }, { "pending.md": changeset(POSTGRES) })).toBe(
      `This pull request deletes or narrows a changeset pending on its base and adds no changeset naming the package it no longer releases: @libredb/provider-redis (${CHANGESETS}/pending.md). The change the changeset describes would never be released, so restore it or name each package in another changeset (CONTRIBUTING.md, "Changesets").`,
    );
  });

  test("lets the pull request when a changeset it adds, or a package it adds to one, names the package again", () => {
    expect(problem({ "pending.md": changeset(REDIS) }, { "renamed.md": changeset(REDIS) })).toBeUndefined();
    expect(
      problem(
        { "pending.md": changeset(REDIS), "other.md": changeset(POSTGRES) },
        { "other.md": changeset(POSTGRES, REDIS) },
      ),
    ).toBeUndefined();
  });

  test("does not take another changeset pending on the base, reworded or not, as naming the package again", () => {
    const base = { "first.md": changeset(REDIS), "second.md": changeset(REDIS) };
    expect(problem(base, { "second.md": changeset(REDIS) })).toContain(
      `@libredb/provider-redis (${CHANGESETS}/first.md)`,
    );
    expect(problem(base, { "second.md": `${changeset(REDIS)}Reworded.\n` })).toContain(
      `@libredb/provider-redis (${CHANGESETS}/first.md)`,
    );
  });

  test("names every changeset a package is dropped from", () => {
    expect(problem({ "first.md": changeset(REDIS), "second.md": changeset(REDIS) }, {})).toContain(
      `@libredb/provider-redis (${CHANGESETS}/first.md, ${CHANGESETS}/second.md)`,
    );
  });

  test("lets a changeset the pull request leaves, rewords or gives another bump, a lower one included", () => {
    const base = { "pending.md": changeset(REDIS) };
    expect(problem(base, base)).toBeUndefined();
    expect(problem(base, { "pending.md": `${changeset(REDIS)}Reworded.\n` })).toBeUndefined();
    expect(problem(base, { "pending.md": changeset('"@libredb/provider-redis": minor') })).toBeUndefined();
    expect(
      problem({ "pending.md": changeset('"@libredb/provider-redis": major') }, { "pending.md": changeset(REDIS) }),
    ).toBeUndefined();
  });

  test("lets a pull request that removes a package drop it from the pending changesets, which cannot name it", () => {
    const head = builtTree({ "providers/redis/package.json": null, "providers/redis/dist/index.js": null });
    expect(problem({ "pending.md": changeset(REDIS) }, {}, head)).toBeUndefined();
  });

  test("reads no file under .changeset/ that is no changeset, and no changeset the pull request leaves", () => {
    const left = { "malformed.md": "no front matter\n" };
    expect(problem({ ...left, "README.md": "# Changesets\n", "config.json": "{}\n" }, left)).toBeUndefined();
  });

  test("refuses a malformed changeset of the base that the pull request deletes, naming the file and the base", () => {
    expect(() => problem({ "pending.md": "no front matter\n" }, {})).toThrow(
      `${CHANGESETS}/pending.md of the base does not open with a front matter block`,
    );
  });
});

describe('the CI job "Pull Request Changesets"', () => {
  interface Job {
    readonly if: string;
    readonly steps: readonly { readonly run?: string }[];
  }

  function job(): Job {
    const workflow = Bun.YAML.parse(readFileSync(path.join(REPOSITORY_ROOT, ".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, Job | undefined>;
    };
    const found = workflow.jobs["pr-changesets"];
    if (found === undefined) throw new Error("ci.yml has no job pr-changesets");
    return found;
  }

  /**
   * Whether the job runs for a pull request from the branch `ref` of `repository`. The condition uses only property
   * reads, `==`, `&&`, `!`, parentheses and single-quoted strings, which mean the same in JavaScript, so it is
   * evaluated as it is written in the workflow.
   */
  function runsFor(ref: string, repository: string): unknown {
    const github = {
      event_name: "pull_request",
      repository: "libredb/libredb-studio-plugins",
      event: { pull_request: { head: { ref, repo: { full_name: repository } } } },
    };
    return new Function("github", `return (${job().if});`)(github);
  }

  test("is skipped for the Version Packages branch of this repository, which consumes the changesets, and no other", () => {
    expect(runsFor("changeset-release/main", "libredb/libredb-studio-plugins")).toBe(false);
    expect(runsFor("fix/redis", "libredb/libredb-studio-plugins")).toBe(true);
    expect(runsFor("changeset-release/main", "someone/libredb-studio-plugins")).toBe(true);
  });

  test("gives the check the worktree of the merge commit's first parent, the base, then the checked-out head", () => {
    const runs = job().steps.map((step) => step.run ?? "");
    expect(
      runs.filter(
        (run) =>
          run.includes("base=$(git rev-parse --verify HEAD^1)") &&
          run.includes('git worktree add --detach "$RUNNER_TEMP/base" "$base"'),
      ),
    ).toHaveLength(1);
    expect(
      runs.filter((run) =>
        run
          .trimEnd()
          .endsWith('check "$RUNNER_TEMP/published/base" "$RUNNER_TEMP/published/head" "$RUNNER_TEMP/base" .'),
      ),
    ).toHaveLength(1);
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

  /** A stand-in for the SDK's pack module: its `stageSdk` writes a declaration and the published package.json. */
  const STAND_IN_PACK = [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    "export async function stageSdk(staged: string): Promise<void> {",
    '  mkdirSync(path.join(staged, "dist"), { recursive: true });',
    '  writeFileSync(path.join(staged, "dist", "index.d.ts"), "export {};\\n");',
    '  writeFileSync(path.join(staged, "package.json"), `${JSON.stringify({ name: "@libredb/provider-sdk" })}\\n`);',
    "}",
    "",
  ].join("\n");

  /**
   * A tree with the repository's published-form module, a stand-in SDK pack module and one stand-in provider package,
   * postgres.
   */
  function sourceTree(build: string): string {
    const root = plantedTree({
      "package.json": `${JSON.stringify({ repository: { url: "git+https://github.com/libredb/libredb-studio-plugins.git" } })}\n`,
      LICENSE: "MIT\n",
      "providers/postgres/package.json": `${JSON.stringify({ name: "@libredb/provider-postgres", version: "0.1.0", description: "Postgres.", license: "MIT", type: "module" })}\n`,
      "providers/postgres/libredb-provider.json": "{}\n",
      "providers/postgres/README.md": "# Postgres\n",
      "providers/postgres/build.mjs": build,
      "providers/postgres/tests/unit/a.test.ts": "\n",
      "sdk/package.json": `${JSON.stringify({ name: "@libredb/provider-sdk", version: "0.1.0" })}\n`,
      "sdk/scripts/pack.ts": STAND_IN_PACK,
    });
    mkdirSync(path.join(root, "scripts/release"), { recursive: true });
    copyFileSync(
      path.join(REPOSITORY_ROOT, "scripts/release/published-form.ts"),
      path.join(root, "scripts/release/published-form.ts"),
    );
    return root;
  }

  test("writes each provider's published directory and the SDK's staged one, by the tree's own builds", async () => {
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
      "sdk/dist/index.d.ts",
      "sdk/package.json",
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

  test("refuses a tree whose SDK pack module stages no SDK", async () => {
    const tree = sourceTree(standInBuild("export {};\n"));
    writeFileSync(path.join(tree, "sdk/scripts/pack.ts"), "export const other = 1;\n");
    await expect(buildPublishedTree(tree, path.join(temporary(), "built"))).rejects.toThrow(
      `${path.join(tree, "sdk/scripts/pack.ts")} exports no stageSdk function`,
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

describe("the rule over real builds", () => {
  /** How long one tree's build may take: an esbuild bundle and a tsdown build with declarations. */
  const BUILD_TIMEOUT_MS = 120_000;

  /** A provider's build as the real ones build: esbuild bundles and minifies its source, then the notices. */
  const ESBUILD_BUILD = [
    'import { writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'import { build } from "esbuild";',
    'const outdir = process.argv[process.argv.indexOf("--outdir") + 1];',
    "await build({",
    '  entryPoints: [path.join(import.meta.dirname, "src", "index.ts")],',
    '  outfile: path.join(outdir, "dist", "index.js"),',
    "  bundle: true,",
    "  minify: true,",
    '  format: "esm",',
    '  platform: "node",',
    '  logLevel: "silent",',
    "});",
    'writeFileSync(path.join(outdir, "THIRD_PARTY_NOTICES.txt"), "none\\n");',
    "",
  ].join("\n");

  const PROVIDER_SOURCE = "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n";
  const SDK_SOURCE =
    "/** The number one above `value`. */\nexport function next(value: number): number {\n  return value + 1;\n}\n";

  /**
   * A tree holding a provider package, postgres, built by esbuild, and an SDK staged by the repository's own pack
   * module, with its node_modules linked to the repository's install; `files` replaces or adds files.
   */
  function realTree(files: Readonly<Record<string, string>> = {}): string {
    const root = plantedTree({
      "package.json": `${JSON.stringify({ repository: { url: "git+https://github.com/libredb/libredb-studio-plugins.git" } })}\n`,
      LICENSE: "MIT\n",
      "providers/postgres/package.json": `${JSON.stringify({ name: "@libredb/provider-postgres", version: "0.1.0", description: "Postgres.", license: "MIT", type: "module" })}\n`,
      "providers/postgres/libredb-provider.json": "{}\n",
      "providers/postgres/README.md": "# Postgres\n",
      "providers/postgres/build.mjs": ESBUILD_BUILD,
      "providers/postgres/src/index.ts": PROVIDER_SOURCE,
      "sdk/package.json": `${JSON.stringify({ name: "@libredb/provider-sdk", version: "0.1.0", license: "MIT", type: "module", types: "./src/index.ts", exports: { ".": "./src/index.ts" } })}\n`,
      "sdk/README.md": "# SDK\n",
      "sdk/CONTRACT.md": "# Contract\n",
      "sdk/src/index.ts": SDK_SOURCE,
      ...files,
    });
    for (const file of ["scripts/release/published-form.ts", "sdk/scripts/pack.ts", "sdk/tsconfig.build.json"]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      copyFileSync(path.join(REPOSITORY_ROOT, file), path.join(root, file));
    }
    symlinkSync(path.join(REPOSITORY_ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
    return root;
  }

  /**
   * The built tree of `tree`, by the command line in a child process bounded by BUILD_TIMEOUT_MS, under `parent`.
   */
  function built(tree: string, parent = temporary()): string {
    const out = path.join(parent, "built");
    const result = spawnSync("bun", [path.join(REPOSITORY_ROOT, "scripts/pr-published-files.ts"), "build", tree, out], {
      encoding: "utf8",
      timeout: BUILD_TIMEOUT_MS,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`the build of ${tree} exited ${result.status}: ${result.stderr}`);
    return out;
  }

  /**
   * The check of the head tree `head` against the base build, by the command line, for the changed paths; neither tree
   * holds a changeset, so the head stands for the base's tree too.
   */
  function check(baseOut: string, head: string, changed: readonly string[]) {
    const result = spawnSync(
      "bun",
      [path.join(REPOSITORY_ROOT, "scripts/pr-published-files.ts"), "check", baseOut, built(head), head, head],
      { input: changed.join("\n"), encoding: "utf8", timeout: BUILD_TIMEOUT_MS },
    );
    return { status: result.status, stderr: result.stderr };
  }

  /** The base's built tree, shared by the cases and removed after them, since afterEach removes each case's own. */
  const baseParent = mkdtempSync(path.join(tmpdir(), "pr-published-files-base-"));
  let baseOut = "";

  beforeAll(() => {
    baseOut = built(realTree(), baseParent);
  }, BUILD_TIMEOUT_MS);

  afterAll(() => {
    rmSync(baseParent, { recursive: true, force: true });
  });

  test(
    "needs no changeset for a provider whose source changes only in layout and comments",
    () => {
      const head = realTree({
        "providers/postgres/src/index.ts":
          "// Greets.\n\n/** The greeting for `name`. */\nexport function greet(\n  name: string,\n): string {\n\n  return `hello ${name}`; // the text\n}\n",
      });
      expect(check(baseOut, head, ["providers/postgres/src/index.ts"])).toEqual({ status: 0, stderr: "" });
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "needs a changeset naming a provider whose README changes",
    () => {
      const head = realTree({ "providers/postgres/README.md": "# Postgres\n\nThe Postgres provider.\n" });
      const result = check(baseOut, head, ["providers/postgres/README.md"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("adds no changeset naming it: @libredb/provider-postgres (providers/postgres).");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "needs a changeset naming the SDK when a doc comment of its source reaches its staged declarations",
    () => {
      const head = realTree({ "sdk/src/index.ts": SDK_SOURCE.replace("The number one above", "The successor of") });
      const result = check(baseOut, head, ["sdk/src/index.ts"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("adds no changeset naming it: @libredb/provider-sdk (sdk).");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "needs no changeset for an SDK change that leaves its staged files as they are",
    () => {
      const head = realTree({
        "sdk/src/index.ts":
          "/** The number one above `value`. */\nexport function next(\n  value: number,\n): number {\n\n  return value + 1;\n}\n",
      });
      expect(check(baseOut, head, ["sdk/src/index.ts"])).toEqual({ status: 0, stderr: "" });
    },
    BUILD_TIMEOUT_MS,
  );
});

describe("the command line", () => {
  function run(args: string[], input = "") {
    return spawnSync("bun", [path.join(REPOSITORY_ROOT, "scripts/pr-published-files.ts"), ...args], {
      input,
      encoding: "utf8",
    });
  }

  test("check exits 0 when the built trees are identical", () => {
    const result = run(["check", builtTree(), builtTree(), plantedTree({}), plantedTree({})], "sdk/tests/a.test.ts\n");
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("check exits 1 with the packages a changeset is missing for", () => {
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    const result = run(["check", builtTree(), head, plantedTree({}), plantedTree({})], "sdk/src/index.ts\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("@libredb/provider-redis (providers/redis)");
  });

  test("check exits 1 when a pending changeset is deleted, though the built trees are identical", () => {
    const base = plantedTree({ [`${CHANGESETS}/pending.md`]: changeset('"@libredb/provider-redis": patch') });
    const result = run(["check", builtTree(), builtTree(), base, plantedTree({})], `${CHANGESETS}/pending.md\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`@libredb/provider-redis (${CHANGESETS}/pending.md)`);
  });

  test("check prints both refusals when a pull request earns both", () => {
    const base = plantedTree({ [`${CHANGESETS}/pending.md`]: changeset('"@libredb/provider-redis": patch') });
    const head = builtTree({ "providers/postgres/dist/index.js": "changed\n" });
    const result = run(["check", builtTree(), head, base, plantedTree({})], `${CHANGESETS}/pending.md\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("@libredb/provider-postgres (providers/postgres)");
    expect(result.stderr).toContain(`@libredb/provider-redis (${CHANGESETS}/pending.md)`);
  });

  test("check exits 3 with the reason when a changeset it reads is malformed", () => {
    const head = builtTree({ "providers/redis/dist/index.js": "changed\n" });
    const root = plantedTree({ [`${CHANGESETS}/bad.md`]: "no front matter\n" });
    const result = run(["check", builtTree(), head, plantedTree({}), root], `${CHANGESETS}/bad.md\n`);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(`${CHANGESETS}/bad.md does not open with a front matter block`);
  });

  test("build exits 1 naming the provider whose build fails", () => {
    const tree = plantedTree({
      "package.json": `${JSON.stringify({ repository: { url: "git+https://github.com/libredb/libredb-studio-plugins.git" } })}\n`,
      "providers/postgres/package.json": "{}\n",
      "providers/postgres/build.mjs": "process.exit(4);\n",
      "scripts/release/published-form.ts": "export function writePublishedPackage() {}\n",
      "sdk/package.json": "{}\n",
      "sdk/scripts/pack.ts": "export async function stageSdk() {}\n",
    });
    const result = run(["build", tree, path.join(temporary(), "built")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the build of providers/postgres failed (exit 4)");
  });

  test("exits 2 for any other command line", () => {
    expect(run([]).status).toBe(2);
    expect(run(["check", "a"]).status).toBe(2);
    expect(run(["check", "a", "b", "c"]).status).toBe(2);
    expect(run(["build", "a"]).status).toBe(2);
    expect(run(["publish", "a", "b"]).status).toBe(2);
  });
});
