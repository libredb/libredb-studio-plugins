/**
 * No tracked file beside the root .oxlintrc.json lifts a lint rule.
 *
 * `bun lint` reads four kinds of file that silence a rule with no change to .oxlintrc.json, and the run stays green:
 * a lint configuration in a directory below the root, which replaces the root's for the files under it, an
 * `.eslintignore`, whose files are not linted at all, a root `oxlint-suppressions.json`, whose recorded errors are
 * not reported, and a `.gitignore`, whose files are not linted even when they are tracked. Each would lift the provider
 * source coupling rules, which have no exception list. So this guard refuses the first three wherever `bun lint` reads
 * them, and a tracked file that git ignores. The planted cases put each file beside a violation and watch the lint
 * pass, so a name `bun lint` stops reading fails here instead of staying on the list.
 *
 * The root `.oxlintrc.jsonc` and `oxlint.config.ts` are not listed: `bun lint` refuses one beside .oxlintrc.json. The
 * `[lint]` table of bunfig.toml is held by provider-source-coupling-lint.test.ts, which lints with that file.
 *
 * The last case holds the lint script's flag that refuses a disable comment with nothing to disable.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot, runBun } from "../helpers/planted-root";
import { trackedFiles } from "../helpers/repo-text-scope";

/** A lint configuration below the root, an `.eslintignore` in any directory, or the root's suppressions file. */
const LIFTING_FILE =
  /^(?:.+\/(?:\.oxlintrc\.jsonc?|oxlint\.config\.m?ts)|(?:.+\/)?\.eslintignore|oxlint-suppressions\.json)$/;

/** The tracked files of `root` that are a file `bun lint` lifts a rule by. */
function trackedLiftingFiles(root: string): string[] {
  return trackedFiles(root).filter((file) => LIFTING_FILE.test(file));
}

/** The tracked files of `root` that git ignores; a developer's global excludes file is left out of the reading. */
function trackedIgnoredFiles(root: string): string[] {
  return execFileSync("git", ["-c", "core.excludesFile=", "ls-files", "-z", "-c", "-i", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
}

const VIOLATION = "providers/planted/src/console.ts";
const RULE_OFF = JSON.stringify({ rules: { "no-restricted-globals": "off" } });

/** Each refused file, with a content under which `bun lint` passes over the planted violation. */
const LIFTING: Readonly<Record<string, string>> = {
  "providers/planted/.oxlintrc.json": RULE_OFF,
  "providers/planted/.oxlintrc.jsonc": RULE_OFF,
  "providers/planted/oxlint.config.ts": `export default ${RULE_OFF};\n`,
  "providers/planted/oxlint.config.mts": `export default ${RULE_OFF};\n`,
  ".eslintignore": `${VIOLATION}\n`,
  "providers/planted/.eslintignore": "src/console.ts\n",
  "oxlint-suppressions.json": JSON.stringify({ [VIOLATION]: { "no-restricted-globals": { count: 1 } } }),
};

/** A `.gitignore` at the root and in a directory, each with a line that matches the planted violation. */
const IGNORING: Readonly<Record<string, string>> = {
  ".gitignore": "/providers/planted/src/\n",
  "providers/planted/.gitignore": "src/console.ts\n",
};

/** Names close to a refused one that `bun lint` does not read, so a violation beside them is still reported. */
const NEAR_NAMES: Readonly<Record<string, string>> = {
  "x.eslintignore": `${VIOLATION}\n`,
  "providers/planted/oxlintrc.json": RULE_OFF,
  "providers/planted/oxlint-suppressions.json": JSON.stringify({
    "src/console.ts": { "no-restricted-globals": { count: 1 } },
  }),
};

/** What `bun lint` and this guard say of a root holding the repository's lint configuration and `files`, all tracked. */
function lintPlanted(files: Readonly<Record<string, string>>, flags: readonly string[] = ["--no-script"]) {
  const root = plantedRoot({
    copy: [".oxlintrc.json", "bunfig.toml"],
    workspaces: false,
    // The clean file is there because `bun lint` also exits 1 when an ignore file leaves it nothing to lint.
    files: { "clean.ts": "export const clean = 1;\n", ...files },
    linkNodeModules: false,
  });
  try {
    execFileSync("git", ["add", "--force", "."], { cwd: root, stdio: "pipe" });
    const { exitCode, output } = runBun(root, ["lint", ...flags], { timeoutMs: 30_000 });
    return { exitCode, output, lifting: trackedLiftingFiles(root), ignored: trackedIgnoredFiles(root) };
  } finally {
    removePlantedRoot(root);
  }
}

const PLANTED_VIOLATION = { [VIOLATION]: 'console.warn("planted");\n' };

describe("no rule-lifting files", () => {
  test("bun lint reports the planted violation, also beside a near name, and the guard refuses nothing there", () => {
    for (const files of [{}, NEAR_NAMES]) {
      const { output, ...rest } = lintPlanted({ ...PLANTED_VIOLATION, ...files });
      expect(rest).toEqual({ exitCode: 1, lifting: [], ignored: [] });
      expect(output).toContain("no-restricted-globals");
    }
  }, 60_000);

  test("bun lint passes over the violation with any one of the refused files beside it, and the guard names the file", () => {
    for (const [file, content] of Object.entries(LIFTING)) {
      const { exitCode, lifting, ignored } = lintPlanted({ ...PLANTED_VIOLATION, [file]: content });
      expect({ file, exitCode, lifting, ignored }).toEqual({ file, exitCode: 0, lifting: [file], ignored: [] });
    }
  }, 300_000);

  test("bun lint passes over a tracked violation that a .gitignore matches, and the guard names the violation", () => {
    for (const [file, content] of Object.entries(IGNORING)) {
      const { exitCode, lifting, ignored } = lintPlanted({ ...PLANTED_VIOLATION, [file]: content });
      expect({ file, exitCode, lifting, ignored }).toEqual({ file, exitCode: 0, lifting: [], ignored: [VIOLATION] });
    }
  }, 60_000);

  test("no tracked file lifts a rule", () => {
    expect(
      trackedLiftingFiles(REPOSITORY_ROOT),
      "delete the file and fix the code the lint reports: the rules are set in .oxlintrc.json at the root",
    ).toEqual([]);
  });

  test("no tracked file is git-ignored", () => {
    expect(
      trackedIgnoredFiles(REPOSITORY_ROOT),
      "bun lint skips a git-ignored file: narrow the .gitignore line that matches it, or stop tracking the file",
    ).toEqual([]);
  });

  test("the lint script's flags fail a disable comment that disables nothing", () => {
    const { scripts } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8"));
    const [bun, lint, ...flags] = String(scripts.lint).split(" && ").at(-1)?.split(" ") ?? [];
    expect([bun, lint]).toEqual(["bun", "lint"]);
    expect(lintPlanted({}, flags).exitCode).toBe(0);
    const unused = lintPlanted(
      { "unused.ts": "// oxlint-disable-next-line no-await-in-loop\nexport const one = 1;\n" },
      flags,
    );
    expect(unused.exitCode).toBe(1);
    expect(unused.output).toContain("Unused oxlint-disable directive");
  }, 60_000);
});
