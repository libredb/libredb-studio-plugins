/**
 * Every disable comment of the lint states why it is there.
 *
 * `bun lint` reads what follows `--` in one as the reason and accepts one without it, so this guard refuses a
 * tracked `eslint-disable` or `oxlint-disable` comment, its `-next-line` and `-line` forms included, that has no word
 * after ` -- `. An enable comment needs no reason: it ends the comment that carries one.
 *
 * It reads the comments of the syntax tree, so a directive written inside a string or a template, as the planted cases
 * of this directory's guards are, is not one.
 *
 * Its limit: TypeScript reads an HTML-like comment (`<!--`, or `-->` at the start of a line), which a file run as a
 * script may hold, as operators, so a directive in one is not seen although `bun lint` honours it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "@typescript/typescript6";
import { REPOSITORY_ROOT, runBun } from "../helpers/planted-root";
import { trackedFiles } from "../helpers/repo-text-scope";

/** The files `bun lint` reads that this repository tracks, `.cjs` and `.d.ts` among them. */
const LINTED_EXTENSION = /\.[cm]?[jt]sx?$/;

/** A cheap first reading: a file without a match holds no directive, so it is not parsed. */
const NAMES_A_DIRECTIVE = /(?:eslint|oxlint)-disable/;

/** A comment `bun lint` reads as a disable directive: the directive is its first word, right after `//` or `/*`. */
const DIRECTIVE = /^\/[/*]\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=\s|\*\/|$)/;

/** A reason: at least one letter after the first ` -- `. */
const REASON = /\s--\s[\s\S]*\p{L}/u;

interface Comment {
  readonly line: number;
  readonly text: string;
}

/** The comments of `text`, in order: those before each token, the end of the file included. */
function commentsOf(file: string, text: string): Comment[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const starts = new Map<number, Comment>();
  const visit = (node: ts.Node): void => {
    // The lint reads a doc comment as one comment, so a `//` after one of its tags starts no other.
    if (ts.isJSDoc(node)) return;
    if (!ts.isToken(node)) {
      node.getChildren(source).forEach(visit);
      return;
    }
    // The text between two JSX tags is no comment, whatever it looks like.
    if (node.kind === ts.SyntaxKind.JsxText) return;
    // Trailing ranges are those on the line the token before this one ends on, leading ranges those below it.
    for (const range of [
      ...(ts.getTrailingCommentRanges(text, node.pos) ?? []),
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
    ]) {
      const line = source.getLineAndCharacterOfPosition(range.pos).line + 1;
      starts.set(range.pos, { line, text: text.slice(range.pos, range.end) });
    }
  };
  visit(source);
  return [...starts.values()];
}

/** The tracked files this guard reads. */
function guardedFiles(): string[] {
  return trackedFiles(REPOSITORY_ROOT).filter((file) => LINTED_EXTENSION.test(file));
}

/** Each disable comment of `text` without a reason, as `file:line: comment`. */
function reasonlessDirectives(file: string, text: string): string[] {
  if (!NAMES_A_DIRECTIVE.test(text)) return [];
  return commentsOf(file, text)
    .filter((comment) => DIRECTIVE.test(comment.text) && !REASON.test(comment.text))
    .map((comment) => `${file}:${comment.line}: ${comment.text}`);
}

describe("lint disable reasons", () => {
  test("a line comment, a block comment and a trailing -line comment without a reason are refused", () => {
    const text = [
      "#!/usr/bin/env bun",
      "/* eslint-disable @typescript-eslint/no-require-imports */",
      "// oxlint-disable-next-line no-await-in-loop",
      "await one();",
      "for (const item of items) await item(); // oxlint-disable-line no-await-in-loop",
      "const a = `${/* oxlint-disable-line no-new */ new A()}`;",
      "/*",
      "  eslint-disable no-new,",
      "  no-console */",
      "//eslint-disable",
      "/*oxlint-disable*/",
      "",
    ].join("\n");
    expect(reasonlessDirectives("planted.cjs", text)).toEqual([
      "planted.cjs:2: /* eslint-disable @typescript-eslint/no-require-imports */",
      "planted.cjs:3: // oxlint-disable-next-line no-await-in-loop",
      "planted.cjs:5: // oxlint-disable-line no-await-in-loop",
      "planted.cjs:6: /* oxlint-disable-line no-new */",
      "planted.cjs:7: /*\n  eslint-disable no-new,\n  no-console */",
      "planted.cjs:10: //eslint-disable",
      "planted.cjs:11: /*oxlint-disable*/",
    ]);
  });

  test("a separator with no word after it, or not set off by spaces, states no reason", () => {
    const comments = [
      "// oxlint-disable-next-line no-new --",
      "// oxlint-disable-next-line no-new -- ",
      "// oxlint-disable-next-line no-new -- ...",
      "// oxlint-disable-next-line no-new - one dash",
      "/* eslint-disable no-new-- glued */",
      "/* eslint-disable no-new --glued */",
      "/* eslint-disable no-new --\n */",
    ];
    for (const comment of comments) {
      expect(reasonlessDirectives("planted.d.ts", `${comment}\nnew A();\n`)).toEqual([`planted.d.ts:1: ${comment}`]);
    }
  });

  test("a reason on the comment's line or on a block comment's next line is accepted", () => {
    const text = [
      "/* eslint-disable no-new -- each construction is the effect under test. */",
      "/* eslint-disable no-console",
      "   -- a command line tool prints its answer. */",
      "// oxlint-disable-next-line no-await-in-loop -- each page names the next.",
      "await one(); // oxlint-disable-line no-await-in-loop -- as above.",
      "",
    ].join("\n");
    expect(reasonlessDirectives("planted.ts", text)).toEqual([]);
  });

  test("planted text, an enable comment and a comment that only mentions a directive are not read as one", () => {
    const text = [
      'const line = "// eslint-disable-next-line no-new";',
      "const block = `",
      "/* oxlint-disable */",
      "${line}",
      "// oxlint-disable-next-line no-new",
      "`;",
      "const pattern = /\\/* eslint-disable *\\//;",
      "/* eslint-enable no-new */",
      "// The guard refuses // eslint-disable-next-line no-new here.",
      "/** eslint-disable in a doc comment is prose to the lint. */",
      "/** @see // eslint-disable-next-line no-new */",
      "const documented = 1;",
      "",
    ].join("\n");
    expect(reasonlessDirectives("planted.ts", text)).toEqual([]);
    expect(reasonlessDirectives("planted.tsx", "const a = <p>\n  // eslint-disable-line\n</p>;\n")).toEqual([]);
  });

  test("the guard reads exactly the tracked files `bun lint` reads", () => {
    const run = runBun(REPOSITORY_ROOT, ["lint", "--no-script", "--list-files"], { timeoutMs: 30_000 });
    expect(run.exitCode, run.output).toBe(0);
    const tracked = new Set(trackedFiles(REPOSITORY_ROOT));
    const linted = run.stdout
      .split("\n")
      .filter(Boolean)
      .map((file) => path.relative(REPOSITORY_ROOT, path.resolve(REPOSITORY_ROOT, file)).replaceAll("\\", "/"))
      .filter((file) => tracked.has(file));
    expect(linted.length).toBeGreaterThan(0);
    expect(guardedFiles().sort()).toEqual(linted.sort());
  }, 60_000);

  test("every disable comment of the tree states its reason", () => {
    const found = guardedFiles().flatMap((file) =>
      reasonlessDirectives(file, readFileSync(path.join(REPOSITORY_ROOT, file), "utf8")),
    );
    expect(found, "write why the rule does not hold there after ` -- `, or fix the code and drop the comment").toEqual(
      [],
    );
  }, 60_000);
});
