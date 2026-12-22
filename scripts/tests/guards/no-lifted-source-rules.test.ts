/**
 * No disable comment in a package's source lifts a rule .oxlintrc.json sets for that source.
 *
 * The override of .oxlintrc.json for `sdk/src/` and `providers/<name>/src/` holds the provider source coupling lint
 * and the type-aware promise rules, and has no exception list. ESLint held them with `noInlineConfig`, which made a
 * disable comment inert there; the lint script does not pass `bun lint --no-inline-config`, so `bun lint` honours
 * `oxlint-disable` and `eslint-disable` comments alike. So this guard refuses, in that source, a disable comment that
 * names one of the override's rules, in any of the plugin spellings the lint accepts, and a disable comment that names
 * no rule at all, which lifts every rule.
 * A disable comment naming only other rules, such as `no-await-in-loop` with its reason, stays allowed, as it was.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isPackageSourcePath } from "../../workspace-packages.mjs";
import { trackedFiles } from "../helpers/repo-text-scope";

const ROOT = path.resolve(import.meta.dir, "../../..");

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;

/** A disable directive: group 1 is a line comment's text after its kind, group 2 a block comment's, to its closing mark. */
const DIRECTIVE =
  /\/\/[^\S\n]*(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=\s|$)([^\n]*)|\/\*\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=\s|\*\/)([\s\S]*?)\*\//g;

interface Override {
  readonly files: readonly string[];
  readonly rules: Readonly<Record<string, unknown>>;
}

/** The names, without their plugin, of the rules .oxlintrc.json sets for every package's source. */
function sourceOnlyRules(config: { readonly overrides: readonly Override[] }): Set<string> {
  const overrides = config.overrides.filter(
    (override) =>
      override.files.some((glob) => glob.startsWith("sdk/src/")) &&
      override.files.some((glob) => glob.startsWith("providers/*/src/")),
  );
  if (overrides.length !== 1)
    throw new Error(`expected one override for the packages' source, found ${overrides.length}`);
  return new Set(Object.keys(overrides[0].rules).map(bareRule));
}

/** `typescript/no-floating-promises`, `@typescript-eslint/no-floating-promises` and `eslint/x` read as their rule. */
function bareRule(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

/**
 * The rule names a directive's text lists. `bun lint` separates them by a comma or by any white space, a line break in
 * a block comment included, and reads what follows the first `--` as the reason.
 */
function listedRules(text: string): string[] {
  return text
    .split("--", 1)[0]
    .split(/[\s,]+/)
    .filter((rule) => rule.length > 0);
}

/** Each disable comment of `text` that lifts every rule or one of `guarded`, as `line: comment`. */
function liftingDirectives(text: string, guarded: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(DIRECTIVE)) {
    const rules = listedRules(match[1] ?? match[2]);
    if (rules.length === 0 || rules.some((rule) => guarded.has(bareRule(rule)))) {
      const line = text.slice(0, match.index).split("\n").length;
      found.push(`${line}: ${match[0].trim()}`);
    }
  }
  return found;
}

const GUARDED = sourceOnlyRules(JSON.parse(readFileSync(path.join(ROOT, ".oxlintrc.json"), "utf8")));

describe("no lifted source rules", () => {
  test("the guarded set is the coupling lint and the type-aware promise rules", () => {
    expect([...GUARDED].sort()).toEqual([
      "await-thenable",
      "no-floating-promises",
      "no-misused-promises",
      "no-restricted-globals",
      "no-restricted-imports",
      "no-restricted-properties",
    ]);
  });

  test("a disable comment naming a guarded rule, in any spelling, or naming none is refused", () => {
    const text = [
      "// eslint-disable-next-line no-restricted-globals",
      "console.warn(1);",
      "/* oxlint-disable typescript/no-floating-promises */",
      "// oxlint-disable-line no-await-in-loop, eslint/no-restricted-properties -- a reason",
      "// oxlint-disable-next-line @typescript-eslint/no-misused-promises",
      "/* eslint-disable */",
      "// oxlint-disable",
      "// eslint-disable-next-line no-restricted-globals no-await-in-loop",
      "/* eslint-disable no-await-in-loop,",
      "   no-restricted-globals */",
      "/* eslint-disable-next-line no-await-in-loop,",
      "   no-restricted-globals */",
      "// eslint-disable-next-line no-restricted-globals-- a reason",
      "",
    ].join("\n");
    expect(liftingDirectives(text, GUARDED)).toEqual([
      "1: // eslint-disable-next-line no-restricted-globals",
      "3: /* oxlint-disable typescript/no-floating-promises */",
      "4: // oxlint-disable-line no-await-in-loop, eslint/no-restricted-properties -- a reason",
      "5: // oxlint-disable-next-line @typescript-eslint/no-misused-promises",
      "6: /* eslint-disable */",
      "7: // oxlint-disable",
      "8: // eslint-disable-next-line no-restricted-globals no-await-in-loop",
      "9: /* eslint-disable no-await-in-loop,\n   no-restricted-globals */",
      "11: /* eslint-disable-next-line no-await-in-loop,\n   no-restricted-globals */",
      "13: // eslint-disable-next-line no-restricted-globals-- a reason",
    ]);
  });

  test("a disable comment naming only other rules, and an enable comment, are allowed", () => {
    const text = [
      "// oxlint-disable-next-line no-await-in-loop -- each page names the next.",
      "/* eslint-disable no-await-in-loop */",
      "/* eslint-disable no-await-in-loop -- a reason that names",
      "   no-restricted-globals */",
      "// eslint-enable no-restricted-globals",
      "// a comment that mentions eslint-disable-next-line in passing names no directive",
      "",
    ].join("\n");
    expect(liftingDirectives(text, GUARDED)).toEqual([]);
  });

  test("no package's source holds a disable comment that lifts a guarded rule", () => {
    const found = trackedFiles(ROOT)
      .filter((file) => isPackageSourcePath(file) && SOURCE_EXTENSION.test(file))
      .flatMap((file) =>
        liftingDirectives(readFileSync(path.join(ROOT, file), "utf8"), GUARDED).map((at) => `${file}:${at}`),
      );
    expect(found, "the packages' source has no exception list: fix the code the rule reports").toEqual([]);
  }, 60_000);
});
