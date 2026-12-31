/**
 * Every text file checks out with LF line endings on every platform.
 *
 * Git on a Windows runner checks text out with CRLF (`core.autocrlf=true`) unless an attribute says otherwise, and
 * that breaks what reads files byte for byte: the SDK refuses a manifest schema whose SHA-256 is not the one it was
 * built with, and a dependency patch read with CRLF has a hunk before any file. So every file git treats as text in the
 * index must carry `eol=lf`, read from `git ls-files --eol`. The rule is proven on a planted repository.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

/** One line of `git ls-files --eol`: the index's line endings, the attributes and the path. */
const EOL_LINE = /^i\/(\S*)\s+w\/\S*\s+attr\/(.*?)\t(.*)$/;

/** The index states git reads as text. */
const TEXT_IN_INDEX = new Set(["lf", "crlf", "mixed"]);

/** Every tracked text file under `root` that does not check out with LF. */
function filesWithoutLf(root: string): string[] {
  const listing = execFileSync("git", ["ls-files", "--eol"], {
    cwd: root,
    encoding: "utf8",
    // The listing of this repository is about as long as the 1 MiB Node.js stops at by default, and grows.
    maxBuffer: 64 * 1024 * 1024,
  });
  const found: string[] = [];
  for (const line of listing.split("\n")) {
    if (line === "") continue;
    const match = EOL_LINE.exec(line);
    if (match === null) throw new Error(`git ls-files --eol printed a line this test cannot read: ${line}`);
    const [, index, attributes, file] = match;
    if (TEXT_IN_INDEX.has(index) && !attributes.split(/\s+/).includes("eol=lf")) found.push(file);
  }
  return found;
}

/** A throwaway git repository holding `files`, each staged. */
function plantedRepository(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "checkout-line-endings-"));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
  execFileSync("git", ["add", "--all"], { cwd: root });
  return root;
}

describe("checkout line endings", () => {
  test("a text file with no eol attribute is reported, and one under eol=lf is not", () => {
    const without = plantedRepository({ "schema.json": "{}\n" });
    const withLf = plantedRepository({ "schema.json": "{}\n", ".gitattributes": "* text=auto eol=lf\n" });
    try {
      expect(filesWithoutLf(without)).toEqual(["schema.json"]);
      expect(filesWithoutLf(withLf)).toEqual([]);
    } finally {
      rmSync(without, { recursive: true, force: true });
      rmSync(withLf, { recursive: true, force: true });
    }
  });

  test("every text file in this repository checks out with LF", () => {
    expect(filesWithoutLf(REPOSITORY_ROOT)).toEqual([]);
  });
});
