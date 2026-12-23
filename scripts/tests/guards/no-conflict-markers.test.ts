/**
 * No tracked text file holds a conflict marker a merge left behind.
 *
 * TypeScript and JSON with a marker outside a comment do not parse, so other checks find those, but a document, a
 * package's README and a changeset, whose text becomes a published changelog, are plain text that nothing else refuses.
 * A marker is a line that starts with seven `<`, `|` or `>` and then ends or goes on with a space and a label. Seven
 * `=` alone also underline a Markdown heading, so that line counts only between the opening and the closing marker.
 *
 * `git grep` does the reading: it covers the tracked files as they are on disk and leaves binary files out. The rule
 * is proven on planted repositories, whose markers are built by `repeat`, so this file holds none itself.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot } from "../helpers/planted-root";

/** What `git grep` looks for: every line that starts as one of the four markers does. */
const MARKER_START = "^(<{7}|[|]{7}|={7}|>{7})";

/** A whole marker line: the separator stands alone, the others may carry a label. A CRLF file leaves a `\r`. */
const MARKER = /^(?:([<|>])\1{6}(?: [^\n]*|\r)?|(=)={6}\r?)$/;

/** One match of `git grep -z -n`: the path, the line number and the line. */
const MATCH = /^([^\0]+)\0(\d+)\0([^\n]*)$/;

/** Each conflict marker in a tracked text file under `root`, as `file:line: text`. */
function conflictMarkers(root: string): string[] {
  const args = ["grep", "-I", "-z", "-n", "--no-column", "--no-color", "-E", "-e", MARKER_START];
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  // git grep exits with 1 when nothing matches, and also when it could not read a file, which it says on stderr alone.
  if ((run.status !== 0 && run.status !== 1) || run.stderr !== "") {
    throw new Error(`git grep failed in ${root}: ${run.stderr}`, { cause: run.error });
  }
  const found: string[] = [];
  let openIn: string | undefined;
  let separators: string[] = [];
  for (const line of run.stdout.split("\n")) {
    if (line === "") continue;
    const match = MATCH.exec(line);
    if (match === null) throw new Error(`git grep printed a line this test cannot read: ${line}`);
    const [, file, number, text] = match;
    const marker = MARKER.exec(text);
    if (marker === null) continue;
    const finding = `${file}:${number}: ${text.trimEnd()}`;
    if (marker[2] === "=") {
      // Held back until the closing marker shows that it is not a heading's underline.
      if (openIn === file) separators.push(finding);
      continue;
    }
    if (marker[1] === "<") {
      openIn = file;
      separators = [];
    } else if (marker[1] === ">") {
      if (openIn === file) found.push(...separators);
      openIn = undefined;
    }
    found.push(finding);
  }
  return found;
}

/** The markers of a throwaway repository that tracks `files`. */
function markersIn(files: Readonly<Record<string, string>>): string[] {
  const root = plantedRoot({ copy: [], workspaces: false, linkNodeModules: false, files });
  try {
    execFileSync("git", ["add", "--all"], { cwd: root, stdio: "pipe" });
    return conflictMarkers(root);
  } finally {
    removePlantedRoot(root);
  }
}

const OURS = "<".repeat(7);
const BASE = "|".repeat(7);
const SEPARATOR = "=".repeat(7);
const THEIRS = ">".repeat(7);

describe("no conflict markers", () => {
  test("a conflict left in a Markdown file is reported, each marker by file and line", () => {
    const text = ["# Title", `${OURS} HEAD`, "ours", BASE, "base", SEPARATOR, "theirs", `${THEIRS} branch`, ""];
    const found = [`2: ${OURS} HEAD`, `4: ${BASE}`, `6: ${SEPARATOR}`, `8: ${THEIRS} branch`];
    expect(markersIn({ "a file.md": text.join("\n"), "crlf.md": text.join("\r\n") })).toEqual([
      ...found.map((marker) => `a file.md:${marker}`),
      ...found.map((marker) => `crlf.md:${marker}`),
    ]);
  });

  test("one marker left alone is reported, with a label and without one", () => {
    for (const marker of [OURS, BASE, THEIRS].flatMap((bare) => [bare, `${bare} label`])) {
      expect(markersIn({ "README.md": `text\n${marker}\n` })).toEqual([`README.md:2: ${marker}`]);
    }
  });

  test("a heading underlined by seven `=` is not reported, not even beside a conflict or in the next file", () => {
    const heading = `Heading\n${SEPARATOR}\n`;
    expect(markersIn({ "README.md": heading })).toEqual([]);
    const conflict = `${OURS} HEAD\n${THEIRS} branch\n`;
    expect(markersIn({ "a.md": heading + conflict + heading, "b.md": `${OURS} HEAD\n`, "c.md": heading })).toEqual([
      `a.md:3: ${OURS} HEAD`,
      `a.md:4: ${THEIRS} branch`,
      `b.md:1: ${OURS} HEAD`,
    ]);
  });

  test("a file without a marker, a longer or indented run and a binary file are not reported", () => {
    const runs = [OURS, BASE, THEIRS].flatMap((bare) => [`${bare}${bare[0]}`, `${bare}label`, ` ${bare} label`]);
    expect(
      markersIn({ "plain.md": "text\n", "runs.md": `${runs.join("\n")}\n`, "image.bin": `\0\n${OURS} HEAD\n` }),
    ).toEqual([]);
  });

  test("a repository git cannot search fails, and is not taken for one without a marker", () => {
    const root = plantedRoot({ copy: [], workspaces: false, linkNodeModules: false, files: {} });
    try {
      writeFileSync(path.join(root, ".git/index"), "not an index");
      expect(() => conflictMarkers(root)).toThrow("git grep failed in");
    } finally {
      removePlantedRoot(root);
    }
  });

  // Windows and root read a file whatever its mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file git cannot read fails too", () => {
    const root = plantedRoot({ copy: [], workspaces: false, linkNodeModules: false, files: { "a.md": "text\n" } });
    try {
      execFileSync("git", ["add", "--all"], { cwd: root, stdio: "pipe" });
      // Longer than the staged text, so git reads the file and does not take the staged one for it.
      writeFileSync(path.join(root, "a.md"), `${OURS} HEAD\n`);
      chmodSync(path.join(root, "a.md"), 0o000);
      expect(() => conflictMarkers(root)).toThrow("git grep failed in");
    } finally {
      removePlantedRoot(root);
    }
  });

  test("no tracked text file of this repository holds one", () => {
    expect(conflictMarkers(REPOSITORY_ROOT), "resolve the conflict and delete its marker lines").toEqual([]);
  });
});
