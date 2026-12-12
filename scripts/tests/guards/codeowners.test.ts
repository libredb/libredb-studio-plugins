/**
 * The owner's review of every claim-bearing path: `.github/CODEOWNERS` requests the repository owner's review of the
 * SDK's three claim modules, the digest module a grant register row keys an engine's grammar and language data by, the
 * table of absent readings, which says what a member a digest-pinned segment leaves out reads as and so is part of what
 * a reviewed digest means, and the composer, which writes a manifest's grant before a host's register reads it; of this
 * test; and of the CODEOWNERS file itself, so a change that drops a rule or weakens this check requests the same
 * review. libredb-studio sees a change to these modules only through its own reviewed grant record when it takes a new
 * SDK. GitHub does not enforce the file locally, and only requests a review while code owner review is not required,
 * so this test holds it.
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

/** The claim-bearing paths no owner of `text` reviews. */
function unowned(text: string): string[] {
  const rules = rulesOf(text);
  return CLAIM_BEARING.filter((file) => !ownersOf(rules, file).includes(OWNER));
}

const COMMITTED = readFileSync(path.join(REPOSITORY_ROOT, CODEOWNERS_FILE), "utf8");

describe(".github/CODEOWNERS", () => {
  test("every claim-bearing path exists and has the owner under the last matching rule", () => {
    expect(CLAIM_BEARING.filter((file) => !existsSync(path.join(REPOSITORY_ROOT, ...file.split("/"))))).toEqual([]);
    expect(unowned(COMMITTED)).toEqual([]);
    // A control: a path outside the claim-bearing set has no owner.
    expect(ownersOf(rulesOf(COMMITTED), "sdk/src/manifest/validate.ts")).toEqual([]);
  });

  test("a removed rule leaves its path unowned", () => {
    for (const file of CLAIM_BEARING) {
      const rule = `/${file} ${OWNER}\n`;
      expect(COMMITTED).toContain(rule);
      expect(unowned(COMMITTED.replace(rule, ""))).toEqual([file]);
    }
  });

  test("a later rule with no owner, or with another owner, shadows the rule above it", () => {
    expect(unowned(`${COMMITTED}/sdk/\n`)).toEqual(CLAIM_MODULES);
    expect(unowned(`${COMMITTED}/sdk/src/manifest/* @someone-else\n`)).toEqual(CLAIM_MODULES);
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
