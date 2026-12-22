/**
 * The scope of `bun run format`: the JavaScript and TypeScript files under the three first-party roots and three kinds
 * of file at the repository root, and no other file.
 *
 * bun fmt formats every language it knows and has no per-language switch, so the `[fmt]` section of bunfig.toml holds
 * the scope as an allowlist of ignore lines: ignore everything, then un-ignore one root and one extension per line.
 * These cases hold that list to the table below, so a root or an extension added to one and not the other fails here
 * by name, and they show that a JSON, Markdown, YAML, TOML, CSS or HTML file never fails the check.
 * bun fmt also formats the languages embedded in a JavaScript or TypeScript file by default, the contents of a GraphQL,
 * CSS, HTML or Markdown template among them, which changes a string's runtime value; the cases hold
 * `embeddedLanguageFormatting = "off"` and show that such a template is left as written.
 * bun fmt reads a Prettier configuration (a `.prettierrc`, a `prettier.config.*`, a `prettier` key of package.json, an
 * `.oxfmtrc.json`) from the repository and every directory above it, so the format scripts pass `--no-config`, and the
 * cases show that a contributor's `.prettierrc` does not change the verdict.
 * Ported from libredb-studio's tests/unit/format-scope.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot, runBun } from "../helpers/planted-root";

/** The root package.json's scripts. */
function scripts(): Record<string, string> {
  return (
    JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }
  ).scripts;
}

/** The flags a format script passes to `bun fmt`, read from the script. */
function scriptFmtFlags(name: "format" | "format:fix"): string[] {
  const words = (scripts()[name] ?? "").split(" && ").at(-1)?.split(" ") ?? [];
  expect(words.slice(0, 2)).toEqual(["bun", "fmt"]);
  return words.slice(2);
}

/** The flags `bun run format` passes to `bun fmt`. */
function formatFlags(): string[] {
  return scriptFmtFlags("format");
}

/** The directories whose JavaScript and TypeScript files are formatted, at any depth. */
const ROOTS = ["sdk", "providers", "scripts"];

/** The extensions formatted under ROOTS. */
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** The extensions formatted at the repository root itself: the configuration files written in TypeScript or ESM. */
const ROOT_EXTENSIONS = [".ts", ".mts", ".mjs"];

/** The languages the formatter must never touch. */
const UNFORMATTED_EXTENSIONS = [".json", ".md", ".yaml", ".yml", ".toml", ".css", ".html"];

const RUN_TIMEOUT_MS = 30_000;

/**
 * Runs `bun fmt --no-script --no-config`, as the format scripts do, with the given flags in `cwd`, bounded so a hung run
 * fails instead of hanging.
 */
function bunFmt(cwd: string, args: readonly string[]) {
  return runBun(cwd, ["fmt", "--no-script", "--no-config", ...args], { timeoutMs: RUN_TIMEOUT_MS });
}

/** The non-empty lines of a `bun fmt` or `git` listing, with `/` as the separator on every platform. */
function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line !== "")
    .map((line) => line.replaceAll("\\", "/"));
}

/** bun fmt skips a `*.min.js`, `*.min.mjs` or `*.min.cjs` file by a rule of its own, whatever the ignore lines say. */
const MINIFIED = /\.min\.(?:js|mjs|cjs)$/;

function inScope(file: string): boolean {
  const extension = path.posix.extname(file);
  if (MINIFIED.test(path.posix.basename(file))) return false;
  if (!file.includes("/")) return ROOT_EXTENSIONS.includes(extension);
  return ROOTS.includes(file.split("/")[0] as string) && EXTENSIONS.includes(extension);
}

describe("the formatter's scope in this repository", () => {
  test("bunfig.toml's ignorePatterns are the lines the table generates, in order", () => {
    const { fmt } = Bun.TOML.parse(readFileSync(path.join(REPOSITORY_ROOT, "bunfig.toml"), "utf8")) as {
      fmt?: { ignorePatterns?: unknown };
    };

    expect(fmt?.ignorePatterns).toEqual([
      "*",
      "!*/",
      ...ROOTS.flatMap((root) => EXTENSIONS.map((extension) => `!/${root}/**/*${extension}`)),
      ...ROOT_EXTENSIONS.map((extension) => `!/*${extension}`),
    ]);
  });

  test("bunfig.toml's [fmt] options are the print width and embedded languages off, beside the ignore lines", () => {
    const { fmt } = Bun.TOML.parse(readFileSync(path.join(REPOSITORY_ROOT, "bunfig.toml"), "utf8")) as {
      fmt?: unknown;
    };

    // A template's contents are a runtime value, so bun fmt must not format the GraphQL, CSS, HTML or Markdown embedded
    // in one; any other option added here changes the style the tree is held to and needs its own case.
    expect(fmt).toEqual({ printWidth: 120, embeddedLanguageFormatting: "off", ignorePatterns: expect.any(Array) });
  });

  test("bun fmt lists exactly the JavaScript and TypeScript files the table names", () => {
    const run = bunFmt(REPOSITORY_ROOT, ["--list-files"]);
    expect(run.exitCode).toBe(0);

    // Tracked files and untracked files no ignore file names: the ones a contributor's next commit can add. The user's
    // global ignore file is left out, since bun fmt does not read it.
    const candidates = lines(
      execFileSync("git", ["-c", "core.excludesFile=", "ls-files", "--cached", "--others", "--exclude-standard"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    const expected = [...new Set(candidates.filter(inScope))].sort();

    expect(expected.length).toBeGreaterThan(0);
    expect(lines(run.stdout).sort()).toEqual(expected);
  }, 60_000);
});

describe("the formatter's scope over planted files", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const made of roots.splice(0)) removePlantedRoot(made);
  });

  /** One badly formatted TypeScript file under a root, and one badly formatted file of each other language there. */
  const UNFORMATTED = {
    "providers/a/src/a.ts": "const a = {b:1}\n",
    "providers/a/a.json": '{"a":1}\n',
    "providers/a/README.md": "#  Title\n",
    "providers/a/a.yaml": "a:   1\n",
    "providers/a/a.yml": "a:   1\n",
    "providers/a/a.toml": "a  =   1\n",
    "providers/a/a.css": "a{color:red}\n",
    "providers/a/a.html": "<p   >a</p>\n",
  };

  /**
   * A root holding `files`, with the repository's bunfig.toml when `withScope` and otherwise a bunfig.toml holding only
   * an empty `[fmt]` table, which `--no-config` does not skip: it stops the lookup that would read a `[fmt]` table in a
   * bunfig.toml above the system's temporary directory.
   */
  function planted(files: Readonly<Record<string, string>>, withScope: boolean): string {
    const made = plantedRoot({
      copy: withScope ? ["bunfig.toml"] : [],
      workspaces: false,
      files: withScope ? files : { ...files, "bunfig.toml": "[fmt]\n" },
      linkNodeModules: false,
    });
    roots.push(made);
    return made;
  }

  test("the planted files all need formatting when no scope is configured", () => {
    const run = bunFmt(planted(UNFORMATTED, false), ["--check"]);

    expect(run.exitCode).toBe(1);
    expect(lines(run.stdout).sort()).toEqual(Object.keys(UNFORMATTED).sort());
  }, 60_000);

  test("a badly formatted TypeScript file fails the check, named", () => {
    const run = bunFmt(planted(UNFORMATTED, true), ["--check"]);

    expect(run.exitCode).toBe(1);
    expect(lines(run.stdout)).toEqual(["providers/a/src/a.ts"]);
  }, 60_000);

  test("root .ts, .mts and .mjs files are listed, and a root .js file and a TypeScript file outside the roots are not", () => {
    const files = { "a.ts": "", "a.mts": "", "a.mjs": "", "a.js": "", "catalog/a.ts": "" };
    const run = bunFmt(planted(files, true), ["--list-files"]);

    expect(run.exitCode).toBe(0);
    expect(lines(run.stdout).sort()).toEqual(["a.mjs", "a.mts", "a.ts"]);
  }, 60_000);

  test("a minified JavaScript file under a root is not listed, by bun fmt's own rule, and a .min.ts file is", () => {
    const files = Object.fromEntries(
      [".min.js", ".min.mjs", ".min.cjs", ".min.ts"].map((ending) => [`providers/a/x${ending}`, "const a = {b:1}\n"]),
    );
    const run = bunFmt(planted(files, true), ["--list-files"]);

    expect(run.exitCode).toBe(0);
    expect(lines(run.stdout)).toEqual(["providers/a/x.min.ts"]);
  }, 60_000);

  /** One badly spaced embedded template of each kind bun fmt formats by default, one file each. */
  const EMBEDDED = {
    "providers/a/gql.ts": "export const a = gql`query{a{b}}`;\n",
    "providers/a/graphql.ts": "export const a = graphql(`query{a{b}}`);\n",
    "providers/a/css.ts": "export const a = css`a{color:red}`;\n",
    "providers/a/html.ts": "export const a = html`<p   >a</p>`;\n",
    "providers/a/graphql-comment.ts": "export const a = /* GraphQL */ `query{a{b}}`;\n",
    "providers/a/graphql-tag.ts": "export const a = graphql`query{a{b}}`;\n",
    "providers/a/styled.ts": "export const a = styled.div`color:red;`;\n",
    "providers/a/html-comment.ts": "export const a = /* HTML */ `<div><p>x</p>   </div>`;\n",
    "providers/a/markdown.ts": "export const a = markdown`#   Title`;\n",
    "providers/a/md.ts": "export const a = md`#   Title`;\n",
  };

  test("an embedded GraphQL, CSS, HTML or Markdown template is left as written", () => {
    const run = bunFmt(planted(EMBEDDED, true), ["--check"]);

    expect(run.exitCode).toBe(0);
  }, 60_000);

  test("the same templates fail the check once the embedded-language option is removed", () => {
    const made = planted(EMBEDDED, true);
    const bunfig = path.join(made, "bunfig.toml");
    const written = readFileSync(bunfig, "utf8").split("\n");
    const kept = written.filter((line) => !/^embeddedLanguageFormatting\s*=/.test(line));
    expect(written.length - kept.length).toBe(1);
    writeFileSync(bunfig, kept.join("\n"));

    const run = bunFmt(made, ["--check"]);

    expect(run.exitCode).toBe(1);
    expect(lines(run.stdout).sort()).toEqual(Object.keys(EMBEDDED).sort());
  }, 60_000);

  test("badly formatted JSON, Markdown, YAML, TOML, CSS and HTML files are not listed and leave the check green", () => {
    const { "providers/a/src/a.ts": _formattedLanguage, ...others } = UNFORMATTED;
    expect(Object.keys(others).map((file) => path.posix.extname(file))).toEqual(UNFORMATTED_EXTENSIONS);
    const made = planted(others, true);

    expect(lines(bunFmt(made, ["--list-files"]).stdout)).toEqual([]);
    const run = bunFmt(made, ["--check"]);
    expect(run.output).toBe("");
    expect(run.exitCode).toBe(0);
  }, 60_000);

  /** A formatted file, and a `.prettierrc` asking for no semicolons, which bun fmt would apply to it. */
  const NO_SEMICOLONS = { "providers/a/a.ts": "export const a = { b: 1 };\n", ".prettierrc": '{"semi": false}\n' };

  test("a .prettierrc at the root changes nothing under the format script's flags", () => {
    const flags = formatFlags();
    expect(flags).toContain("--no-config");
    const made = planted(NO_SEMICOLONS, true);

    const run = runBun(made, ["fmt", ...flags], { timeoutMs: RUN_TIMEOUT_MS });
    expect(run.output).toBe("1 file is formatted.\n");
    expect(run.exitCode).toBe(0);

    const read = runBun(made, ["fmt", ...flags.filter((flag) => flag !== "--no-config")], {
      timeoutMs: RUN_TIMEOUT_MS,
    });
    expect(read.output).toContain("providers/a/a.ts");
    expect(read.exitCode).toBe(1);
  }, 60_000);

  test("a .prettierrc at the root leaves a formatted file as it is under the format:fix script's flags", () => {
    const made = planted(NO_SEMICOLONS, true);

    const run = runBun(made, ["fmt", ...scriptFmtFlags("format:fix")], { timeoutMs: RUN_TIMEOUT_MS });
    expect(run.exitCode).toBe(0);
    expect(readFileSync(path.join(made, "providers/a/a.ts"), "utf8")).toBe(NO_SEMICOLONS["providers/a/a.ts"]);
  }, 60_000);

  test("a .prettierrc in a directory above the git root changes nothing under the format script's flags", () => {
    const flags = formatFlags();
    expect(flags).toContain("--no-config");
    const bunfig = readFileSync(path.join(REPOSITORY_ROOT, "bunfig.toml"), "utf8");
    const made = planted(
      {
        ".prettierrc": NO_SEMICOLONS[".prettierrc"],
        "inner/bunfig.toml": bunfig,
        "inner/providers/a/a.ts": NO_SEMICOLONS["providers/a/a.ts"],
      },
      false,
    );
    const inner = path.join(made, "inner");
    execFileSync("git", ["init", "-q"], { cwd: inner });

    const run = runBun(inner, ["fmt", ...flags], { timeoutMs: RUN_TIMEOUT_MS });
    expect(run.output).toBe("1 file is formatted.\n");
    expect(run.exitCode).toBe(0);

    const read = runBun(inner, ["fmt", ...flags.filter((flag) => flag !== "--no-config")], {
      timeoutMs: RUN_TIMEOUT_MS,
    });
    expect(read.output).toContain("providers/a/a.ts");
    expect(read.exitCode).toBe(1);
  }, 60_000);
});

describe("the format scripts", () => {
  test("format checks and format:fix writes, each after the Bun version check and with no Prettier configuration", () => {
    const { format, "format:fix": formatFix } = scripts();

    // A Bun before 1.5 has a `bun fmt` of its own, which must not decide the verdict, so the version check comes first
    // (scripts/check-bun-version.ts); `--no-config` keeps a Prettier configuration in or above the checkout from
    // deciding it either, and `--check` keeps the CI step from rewriting the tree.
    expect(format).toBe("bun scripts/check-bun-version.ts && bun fmt --no-script --no-config --check");
    expect(formatFix).toBe("bun scripts/check-bun-version.ts && bun fmt --no-script --no-config");
  });
});
