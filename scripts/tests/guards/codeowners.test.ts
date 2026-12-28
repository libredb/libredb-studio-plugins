/**
 * The owner's review of every claim-bearing path: `.github/CODEOWNERS` requests the repository owner's review of the
 * SDK's three claim modules, the digest module a grant register row keys an engine's grammar and language data by, the
 * table of absent readings, which says what a member a digest-pinned segment leaves out reads as and so is part of what
 * a reviewed digest means, and the composer, which writes a manifest's grant before a host's register reads it; of
 * every provider package's manifest, which states what the grant is composed from; of this test; and of the CODEOWNERS
 * file itself, so a change that drops a rule or weakens this check requests the same review. libredb-studio sees a
 * change to these modules only through its own reviewed grant record when it takes a new SDK. It also names LibreDB's
 * maintainers, the owner, on everything the whole repository shares: the SDK's directory, the provider catalog's, whose
 * rows and withdrawals decide what Studio's installer installs, `.github/` and every file at the repository's root, so
 * a change to the SDK, to the catalog, to CI or to a root configuration requests their review; a provider package may
 * name its own maintainers. GitHub does not enforce the file locally, and only requests a review while code owner
 * review is not required, so this test holds it.
 *
 * The file is read with GitHub's documented rules for the subset it admits: each line that is not blank and does not
 * start with `#` is a pattern followed by its owners; a pattern starts with `/`, anchored at the repository's root; `*`
 * matches any characters within one path segment; a pattern ending in `/` matches every path below that directory,
 * and one that does not matches that path and every path below it; the last matching line decides a path's owners, and
 * a line with no owner leaves its paths unowned. Any other pattern (`!`, `[`, `]`, `?`, `\`, `**`, or one not starting
 * with `/`) and any owner not written `@<name>` are refused by line, so the matcher cannot be silently wrong.
 * Ported from libredb-studio's tests/unit/codeowners.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const CODEOWNERS_FILE = ".github/CODEOWNERS";

/** The repository's owner, whose review every claim-bearing path requests. */
const OWNER = "@cevheri";

/** The SDK's claim modules. */
const CLAIM_MODULES = [
  "sdk/src/manifest/digests.ts",
  "sdk/src/manifest/absent-readings.ts",
  "sdk/src/manifest/compose.ts",
];

/** The claim-bearing paths: the claim modules, this test and the file itself. */
const CLAIM_BEARING = [...CLAIM_MODULES, "scripts/tests/guards/codeowners.test.ts", CODEOWNERS_FILE];

/** The shared directories the maintainers review, each a rule `/<directory>/`. */
const MAINTAINED_DIRECTORIES = ["sdk/", "catalog/", ".github/"];

/** Every tracked file, repository-relative. */
const TRACKED = execFileSync("git", ["ls-files", "-z"], { cwd: REPOSITORY_ROOT, encoding: "utf8" })
  .split("\0")
  .filter((file) => file !== "");

/** Every provider package's manifest, which states what an engine may do and what an agent may reach. */
const MANIFESTS = TRACKED.filter((file) => /^providers\/[^/]+\/libredb-provider\.json$/.test(file));

/** The one rule of all the manifests, so a new package's is reviewed without a rule of its own. */
const MANIFEST_RULE = `/providers/*/libredb-provider.json ${OWNER}\n`;

/** The tracked files at the repository's root, each a rule `/<file>`. */
const ROOT_FILES = TRACKED.filter((file) => !file.includes("/"));

/** The paths the maintainers review: every tracked file under a maintained directory, and every root file. */
const MAINTAINED = TRACKED.filter(
  (file) => !file.includes("/") || MAINTAINED_DIRECTORIES.some((directory) => file.startsWith(directory)),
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

/** The claim-bearing paths and the manifests the owner does not review under `text`. */
function unowned(text: string): string[] {
  const rules = rulesOf(text);
  return [...CLAIM_BEARING, ...MANIFESTS].filter((file) => !ownersOf(rules, file).includes(OWNER));
}

/** The maintained paths no owner of `text` reviews. */
function unmaintained(text: string): string[] {
  const rules = rulesOf(text);
  return MAINTAINED.filter((file) => !ownersOf(rules, file).includes(OWNER));
}

const COMMITTED = readFileSync(path.join(REPOSITORY_ROOT, CODEOWNERS_FILE), "utf8");

/** The rule of each maintained directory and of each root file, as the file writes it. */
const MAINTAINED_RULES = [
  ...MAINTAINED_DIRECTORIES.map((directory) => `/${directory} ${OWNER}\n`),
  ...ROOT_FILES.map((file) => `/${file} ${OWNER}\n`),
];

/**
 * The committed file without its maintained rules: the claim-bearing rules must hold on their own, so the owner's
 * review of a claim module survives a later change of who maintains `sdk/` or `.github/`.
 */
const CLAIM_RULES_ONLY = MAINTAINED_RULES.reduce((text, rule) => text.replace(rule, ""), COMMITTED);

describe(".github/CODEOWNERS", () => {
  test("every claim-bearing path exists and has the owner under the last matching rule", () => {
    expect(CLAIM_BEARING.filter((file) => !existsSync(path.join(REPOSITORY_ROOT, ...file.split("/"))))).toEqual([]);
    expect(unowned(COMMITTED)).toEqual([]);
    expect(unowned(CLAIM_RULES_ONLY)).toEqual([]);
    // A control: a path outside the claim-bearing set has no owner of its own.
    expect(ownersOf(rulesOf(CLAIM_RULES_ONLY), "sdk/src/manifest/validate.ts")).toEqual([]);
  });

  test("a removed rule leaves its path unowned", () => {
    for (const file of CLAIM_BEARING) {
      const rule = `/${file} ${OWNER}\n`;
      expect(COMMITTED).toContain(rule);
      expect(unowned(CLAIM_RULES_ONLY.replace(rule, ""))).toEqual([file]);
    }
  });

  test("every provider package's manifest has the owner, by one rule for all of them", () => {
    const packages = TRACKED.filter((file) => /^providers\/[^/]+\/package\.json$/.test(file));
    expect(MANIFESTS).toEqual(packages.map((file) => file.replace(/package\.json$/, "libredb-provider.json")));
    expect(COMMITTED).toContain(MANIFEST_RULE);
    expect(unowned(CLAIM_RULES_ONLY.replace(MANIFEST_RULE, ""))).toEqual(MANIFESTS);
    // A package that names its own maintainers, in a rule above this one, does not take its manifest out of the review.
    expect(unowned(COMMITTED.replace(MANIFEST_RULE, `/providers/ @someone-else\n${MANIFEST_RULE}`))).toEqual([]);
    expect(unowned(`${COMMITTED}/providers/postgres/ @someone-else\n`)).toEqual([
      "providers/postgres/libredb-provider.json",
    ]);
  });

  test("the claim-bearing rules come after the maintained rules, so another maintainer does not shadow them", () => {
    for (const directory of MAINTAINED_DIRECTORIES) {
      const rule = `/${directory} ${OWNER}\n`;
      expect(COMMITTED).toContain(rule);
      expect(unowned(COMMITTED.replace(rule, `/${directory} @someone-else\n`))).toEqual([]);
    }
  });

  test("a later rule with no owner, or with another owner, shadows the rule above it", () => {
    expect(unowned(`${COMMITTED}/sdk/\n`)).toEqual(CLAIM_MODULES);
    expect(unowned(`${COMMITTED}/sdk/src/manifest/* @someone-else\n`)).toEqual(CLAIM_MODULES);
  });

  test("every root file, every file under sdk/ and .github/ has the maintainers", () => {
    expect(MAINTAINED.length).toBeGreaterThan(ROOT_FILES.length);
    expect(ROOT_FILES).toContain("package.json");
    expect(unmaintained(COMMITTED)).toEqual([]);
    // A control: a provider package's file is not a maintained path and has no owner.
    expect(ownersOf(rulesOf(COMMITTED), "providers/postgres/package.json")).toEqual([]);
  });

  test("a removed maintained rule leaves its paths unmaintained", () => {
    for (const directory of MAINTAINED_DIRECTORIES) {
      const rule = `/${directory} ${OWNER}\n`;
      expect(COMMITTED).toContain(rule);
      const below = MAINTAINED.filter((file) => file.startsWith(directory) && !CLAIM_BEARING.includes(file));
      expect(below.length).toBeGreaterThan(0);
      expect(unmaintained(COMMITTED.replace(rule, ""))).toEqual(below);
    }
    for (const file of ROOT_FILES) {
      const rule = `/${file} ${OWNER}\n`;
      expect(COMMITTED).toContain(rule);
      expect(unmaintained(COMMITTED.replace(rule, ""))).toEqual([file]);
    }
  });

  test("a later rule with no owner, or with another owner, shadows a maintained rule", () => {
    for (const directory of MAINTAINED_DIRECTORIES) {
      const below = MAINTAINED.filter((file) => file.startsWith(directory));
      expect(unmaintained(`${COMMITTED}/${directory}\n`)).toEqual(below);
      expect(unmaintained(`${COMMITTED}/${directory} @someone-else\n`)).toEqual(below);
    }
    expect(unmaintained(`${COMMITTED}/README.md\n`)).toEqual(["README.md"]);
  });

  test("a pattern or an owner outside the read subset is refused by its line", () => {
    const lines = COMMITTED.split("\n").length;
    for (const pattern of ["!/x", "/[ab]", "/sdk/**/x", "sdk/", "/a?b", "/a\\b"]) {
      expect(() => rulesOf(`${COMMITTED}${pattern} ${OWNER}\n`)).toThrow(
        `${CODEOWNERS_FILE} line ${lines}: the pattern ${pattern} is outside the subset this test reads`,
      );
    }
    expect(() => rulesOf(`${COMMITTED}/x owner@example.com\n`)).toThrow(
      `${CODEOWNERS_FILE} line ${lines}: the owner owner@example.com is not written @<name>`,
    );
  });
});
