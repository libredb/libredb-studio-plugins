/**
 * `.github/CODEOWNERS` asks for the approval of a second person on what decides a package's permissions: every provider
 * package's manifest and the SDK's manifest folder, which says what that text means. It asks for the same on what
 * decides the release, whose identity signs every package: `.github/`, each file release.yml starts with all it loads
 * from this repository, and the files at the root that Bun, Node.js or npm read without being told. This test is among
 * them. Nobody approves their own pull request, so each of these paths has more than one owner.
 *
 * No other tracked file has an owner, since each path named here makes its changes wait for another person. `bun.lock`
 * has none, as each version pull request and each driver bump changes it. The builds of the packages and their
 * dependencies run in the same job without the identity's variables, which publish.ts takes out before any build, and
 * a change to them waits for nobody.
 *
 * The file is read with GitHub's documented rules for the subset it admits: each line that is not blank and does not
 * start with `#` is a pattern followed by its owners; a pattern starts with `/`, anchored at the repository's root; `*`
 * matches any characters within one path segment; a pattern ending in `/` matches every path below that directory,
 * and one that does not matches that path and every path below it; the last matching line decides a path's owners, and
 * a line with no owner leaves its paths unowned. Any other pattern (`!`, `[`, `]`, `?`, `\`, `**`, one ending in `/*`,
 * which GitHub takes for the direct children alone, or one not starting with `/`) and any owner not written `@<name>`
 * are refused by line, so the matcher cannot be silently wrong.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const CODEOWNERS_FILE = ".github/CODEOWNERS";

/** The people whose approval the permission paths ask for. */
const OWNERS = ["@cevheri", "@kaya-abdullah", "@yusuf-gundogdu"];

/** The rules of the file, each with every owner. */
const PATTERNS = [
  "/providers/*/libredb-provider.json",
  "/sdk/src/manifest/",
  "/.github/",
  "/package.json",
  "/bunfig.toml",
  "/tsconfig.json",
  "/scripts/check-bun-version.ts",
  "/scripts/release/",
  "/scripts/workspace-packages.mjs",
  "/sdk/scripts/pack.ts",
  "/scripts/tests/guards/codeowners.test.ts",
];

/** The file the package.json script `release` runs, which the release workflow starts as `bun run release`. */
const RELEASE_SCRIPT = "scripts/release/publish.ts";

/** Every tracked file, repository-relative. */
const TRACKED = execFileSync("git", ["ls-files", "-z"], { cwd: REPOSITORY_ROOT, encoding: "utf8" })
  .split("\0")
  .filter((file) => file !== "");

/** Every provider package's manifest. */
const MANIFESTS = TRACKED.filter((file) => /^providers\/[^/]+\/libredb-provider\.json$/.test(file));

/** The directories and the single files of the permission paths, beside the manifests. */
const DIRECTORIES = ["sdk/src/manifest/", ".github/", "scripts/release/"];
const FILES = [
  "package.json",
  "bunfig.toml",
  "tsconfig.json",
  "scripts/check-bun-version.ts",
  "scripts/workspace-packages.mjs",
  "sdk/scripts/pack.ts",
  "scripts/tests/guards/codeowners.test.ts",
];

/** The files at the root that Bun, Node.js or npm read without being told. */
const READ_UNTOLD = /^(package\.json|bunfig\.toml|tsconfig\.json|jsconfig\.json|\.npmrc|\.env(\..+)?)$/;

/** The permission paths: every tracked file the patterns are there for. */
const PERMISSION_PATHS = TRACKED.filter(
  (file) =>
    MANIFESTS.includes(file) || FILES.includes(file) || DIRECTORIES.some((directory) => file.startsWith(directory)),
);

/** One rule of the file: its line number, the expression of its pattern and its owners. */
interface Rule {
  readonly line: number;
  readonly matches: RegExp;
  readonly owners: readonly string[];
}

/**
 * The rules of a CODEOWNERS `text`, in the file's order.
 *
 * @throws {Error} Naming the line, for a pattern or an owner outside the subset the module's docblock names.
 */
function rulesOf(text: string): Rule[] {
  const rules: Rule[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const [pattern = "", ...owners] = trimmed.split(/\s+/);
    if (!pattern.startsWith("/") || /[!?[\]\\]/.test(pattern) || pattern.includes("**") || pattern.endsWith("/*")) {
      throw new Error(`${CODEOWNERS_FILE} line ${line}: the pattern ${pattern} is outside the subset this test reads`);
    }
    const owner = owners.find((name) => !/^@[A-Za-z0-9-]+(\/[A-Za-z0-9._-]+)?$/.test(name));
    if (owner !== undefined) {
      throw new Error(`${CODEOWNERS_FILE} line ${line}: the owner ${owner} is not written @<name>`);
    }
    const body = pattern
      .slice(1)
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
    const matches = pattern.endsWith("/") ? new RegExp(`^${body}.+$`) : new RegExp(`^${body}(/.+)?$`);
    rules.push({ line, matches, owners });
  });
  return rules;
}

/** The owners of the repository-relative `file` under `rules`: the last matching rule's, none where none matches. */
function ownersOf(rules: readonly Rule[], file: string): readonly string[] {
  return rules.findLast(({ matches }) => matches.test(file))?.owners ?? [];
}

/** The tracked files that have exactly `OWNERS` under `text`. */
function owned(text: string): string[] {
  const rules = rulesOf(text);
  return TRACKED.filter((file) => ownersOf(rules, file).join(" ") === OWNERS.join(" "));
}

/** The tracked files that have any owner under `text`. */
function withAnOwner(text: string): string[] {
  const rules = rulesOf(text);
  return TRACKED.filter((file) => ownersOf(rules, file).length > 0);
}

/** Every file `workflow` starts with `bun <file>` or `node <file>`, read from its text without the comment lines. */
function startedBy(workflow: string): string[] {
  const text = workflow.replace(/^\s*#.*$/gm, "");
  const started = text.matchAll(/\b(?:bun|node)\s+(?:run\s+)?(?:-\S+\s+)*([^\s"';&|]*[./][^\s"';&|]*)/g);
  return [...started].map(([, file = ""]) => path.posix.normalize(file));
}

/**
 * Every file of this repository `entry` loads, by the imports of each, `entry` among them. Bun resolves each import, so
 * one that reaches a file here by a package's name or by a `paths` entry is followed like a relative one.
 */
function loadedBy(entry: string): string[] {
  const found = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (found.has(file)) continue;
    found.add(file);
    const absolute = path.join(REPOSITORY_ROOT, file);
    for (const [, named = ""] of readFileSync(absolute, "utf8").matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const target = path.relative(REPOSITORY_ROOT, Bun.resolveSync(named, path.dirname(absolute)));
      const loaded = target.split(path.sep).join("/");
      if (TRACKED.includes(loaded)) queue.push(loaded);
    }
  }
  return [...found].sort();
}

const COMMITTED = readFileSync(path.join(REPOSITORY_ROOT, CODEOWNERS_FILE), "utf8");

/** Those of `files`, tracked or planted, that do not have exactly `OWNERS` in the committed file. */
function withoutTheOwners(files: readonly string[]): string[] {
  const rules = rulesOf(COMMITTED);
  return files.filter((file) => ownersOf(rules, file).join(" ") !== OWNERS.join(" "));
}

/** The rule of `pattern` as the file writes it. */
function ruleOf(pattern: string): string {
  return `${pattern} ${OWNERS.join(" ")}\n`;
}

describe(".github/CODEOWNERS", () => {
  test("the permission paths have every owner, and no other tracked file has one", () => {
    expect(owned(COMMITTED)).toEqual(PERMISSION_PATHS);
    expect(withAnOwner(COMMITTED)).toEqual(PERMISSION_PATHS);
    expect(rulesOf(COMMITTED)).toHaveLength(PATTERNS.length);
  });

  test("more than one person can approve each path", () => {
    for (const { owners } of rulesOf(COMMITTED)) expect(new Set(owners).size).toBeGreaterThan(1);
  });

  test("every provider package's manifest is there, by one rule for all of them", () => {
    const packages = TRACKED.filter((file) => /^providers\/[^/]+\/package\.json$/.test(file));
    expect(MANIFESTS).toEqual(packages.map((file) => file.replace(/package\.json$/, "libredb-provider.json")));
    const without = COMMITTED.replace(ruleOf("/providers/*/libredb-provider.json"), "");
    expect(owned(without)).toEqual(PERMISSION_PATHS.filter((file) => !MANIFESTS.includes(file)));
  });

  test("everything the release runs from this repository has the owners", () => {
    const workflow = readFileSync(path.join(REPOSITORY_ROOT, ".github", "workflows", "release.yml"), "utf8");
    const { scripts } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(workflow).toContain("publish-script: bun run release\n");
    expect(scripts.release).toBe(`bun ${RELEASE_SCRIPT}`);
    const started = startedBy(workflow);
    expect(started).toContain("scripts/check-bun-version.ts");
    const loaded = [...started, RELEASE_SCRIPT].flatMap(loadedBy);
    expect(loaded).toContain("scripts/workspace-packages.mjs");
    expect(withoutTheOwners(loaded)).toEqual([]);
  });

  test("a step that starts another file is seen, with what that file loads", () => {
    const steps = [
      "      - run: node ./scripts/build-packages.mjs --all",
      "      - run: env -u TOKEN bun --silent scripts/write-products.ts && bun install",
      "      # bun scripts/run-tests.ts",
    ];
    const started = startedBy(steps.join("\n"));
    expect(started).toEqual(["scripts/build-packages.mjs", "scripts/write-products.ts"]);
    expect(withoutTheOwners(started.flatMap(loadedBy))).toEqual(started);
    expect(loadedBy("scripts/write-products.ts")).toContain("scripts/release/products.ts");
  });

  test("every file at the root that is read without being told has the owners", () => {
    const read = TRACKED.filter((file) => READ_UNTOLD.test(file));
    expect(read).toEqual(["bunfig.toml", "package.json", "tsconfig.json"]);
    expect(withoutTheOwners(read)).toEqual([]);
    const planted = ["jsconfig.json", ".npmrc", ".env", ".env.production"];
    expect(withoutTheOwners([...planted, "sdk/package.json"].filter((file) => READ_UNTOLD.test(file)))).toEqual(
      planted,
    );
  });

  test("a removed rule leaves its paths without an owner", () => {
    for (const pattern of PATTERNS) {
      expect(COMMITTED).toContain(ruleOf(pattern));
      expect(owned(COMMITTED.replace(ruleOf(pattern), "")).length).toBeLessThan(PERMISSION_PATHS.length);
    }
  });

  test("a later rule with no owner, or with another owner, shadows the rule above it", () => {
    const outside = (directory: string) => PERMISSION_PATHS.filter((file) => !file.startsWith(directory));
    expect(outside("sdk/src/manifest/").length).toBeLessThan(PERMISSION_PATHS.length);
    expect(owned(`${COMMITTED}/sdk/\n`)).toEqual(outside("sdk/"));
    expect(owned(`${COMMITTED}/sdk/src/manifest/ @someone-else\n`)).toEqual(outside("sdk/src/manifest/"));
  });

  test("a pattern or an owner outside the read subset is refused by its line", () => {
    const lines = COMMITTED.split("\n").length;
    for (const pattern of ["!/x", "/[ab]", "/sdk/**/x", "sdk/", "/a?b", "/a\\b", "/scripts/release/*"]) {
      expect(() => rulesOf(`${COMMITTED}${pattern} ${OWNERS.join(" ")}\n`)).toThrow(
        `${CODEOWNERS_FILE} line ${lines}: the pattern ${pattern} is outside the subset this test reads`,
      );
    }
    expect(() => rulesOf(`${COMMITTED}/x owner@example.com\n`)).toThrow(
      `${CODEOWNERS_FILE} line ${lines}: the owner owner@example.com is not written @<name>`,
    );
  });
});
