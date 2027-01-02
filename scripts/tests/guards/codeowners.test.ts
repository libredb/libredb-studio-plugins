/**
 * A second person's approval of what decides a package's permissions: `.github/CODEOWNERS` names the same owners on
 * every provider package's manifest, which states what an engine may do and what an agent may reach; on the SDK's
 * manifest folder, whose schema, readings and composer say what that text means; on `.github/`, the release workflow
 * among it, whose identity signs every package; on the code the release runs, from `scripts/release/` and every file
 * it loads; and on this test, so a change that weakens it asks for the same approval. The repository's rules require
 * the approval of a code owner, and nobody approves their own pull request, so each of these paths has more than one.
 *
 * No other tracked file has an owner. With the approval required, a path whose one owner opens the pull request could
 * never be merged, and every path named here makes its changes wait for another person, so a rule is added only for a
 * path that decides a permission or what is published. `package.json` has none, as the version pull requests change
 * it, so this test holds the one script of it the release starts.
 *
 * The file is read with GitHub's documented rules for the subset it admits: each line that is not blank and does not
 * start with `#` is a pattern followed by its owners; a pattern starts with `/`, anchored at the repository's root; `*`
 * matches any characters within one path segment; a pattern ending in `/` matches every path below that directory,
 * and one that does not matches that path and every path below it; the last matching line decides a path's owners, and
 * a line with no owner leaves its paths unowned. Any other pattern (`!`, `[`, `]`, `?`, `\`, `**`, or one not starting
 * with `/`) and any owner not written `@<name>` are refused by line, so the matcher cannot be silently wrong.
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
  "/scripts/release/",
  "/scripts/workspace-packages.mjs",
  "/sdk/scripts/pack.ts",
  "/scripts/tests/guards/codeowners.test.ts",
];

/** The script the release workflow starts, and the file it runs. */
const RELEASE_SCRIPT = "scripts/release/publish.ts";

/** Every tracked file, repository-relative. */
const TRACKED = execFileSync("git", ["ls-files", "-z"], { cwd: REPOSITORY_ROOT, encoding: "utf8" })
  .split("\0")
  .filter((file) => file !== "");

/** Every provider package's manifest. */
const MANIFESTS = TRACKED.filter((file) => /^providers\/[^/]+\/libredb-provider\.json$/.test(file));

/** The directories and the single files of the permission paths, beside the manifests. */
const DIRECTORIES = ["sdk/src/manifest/", ".github/", "scripts/release/"];
const FILES = ["scripts/workspace-packages.mjs", "sdk/scripts/pack.ts", "scripts/tests/guards/codeowners.test.ts"];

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
    if (!pattern.startsWith("/") || /[!?[\]\\]/.test(pattern) || pattern.includes("**")) {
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

/** Every file of this repository `entry` loads, by the relative imports of each, `entry` among them. */
function loadedBy(entry: string): string[] {
  const found = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (found.has(file)) continue;
    found.add(file);
    const text = readFileSync(path.join(REPOSITORY_ROOT, ...file.split("/")), "utf8");
    for (const [, named = ""] of text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
      const target = path.posix.join(path.posix.dirname(file), named);
      const match = [target, `${target}.ts`].find((candidate) => TRACKED.includes(candidate));
      if (match === undefined) throw new Error(`${file} loads ${named}, which names no tracked file`);
      queue.push(match);
    }
  }
  return [...found].sort();
}

const COMMITTED = readFileSync(path.join(REPOSITORY_ROOT, CODEOWNERS_FILE), "utf8");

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
    const loaded = loadedBy(RELEASE_SCRIPT);
    expect(loaded).toContain("scripts/workspace-packages.mjs");
    expect(loaded.filter((file) => !owned(COMMITTED).includes(file))).toEqual([]);
    const { scripts } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(scripts.release).toBe(`bun ${RELEASE_SCRIPT}`);
    const workflow = readFileSync(path.join(REPOSITORY_ROOT, ".github", "workflows", "release.yml"), "utf8");
    expect(workflow).toContain("publish-script: bun run release\n");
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
    expect(owned(`${COMMITTED}/sdk/src/manifest/* @someone-else\n`)).toEqual(outside("sdk/src/manifest/"));
  });

  test("a pattern or an owner outside the read subset is refused by its line", () => {
    const lines = COMMITTED.split("\n").length;
    for (const pattern of ["!/x", "/[ab]", "/sdk/**/x", "sdk/", "/a?b", "/a\\b"]) {
      expect(() => rulesOf(`${COMMITTED}${pattern} ${OWNERS.join(" ")}\n`)).toThrow(
        `${CODEOWNERS_FILE} line ${lines}: the pattern ${pattern} is outside the subset this test reads`,
      );
    }
    expect(() => rulesOf(`${COMMITTED}/x owner@example.com\n`)).toThrow(
      `${CODEOWNERS_FILE} line ${lines}: the owner owner@example.com is not written @<name>`,
    );
  });
});
