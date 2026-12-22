/**
 * No tracked file cites a document that is not there, a section its document does not have, a provider contract
 * clause id, or a libredb-studio-era package path.
 *
 * A citation of a retired document or of a renamed section sends the reader nowhere, and nothing tells them it went
 * stale. The provider contract (sdk/CONTRACT.md) is numbered by its own sections and carries no clause ids, so a
 * `C-n`, `M-n`, `S-n`, `E-n` or `V-n` names nothing: a sentence states its rule instead. A path under
 * `packages/provider-...` names where a file lived inside libredb-studio before the split; here it is `sdk/...` or
 * `providers/<name>/...`. A document under `docs/` or `packages/` that names no file here is libredb-studio's, cited
 * by a commit-pinned URL or by its successor here.
 *
 * What is read and how a citation is told from an upstream path, a URL or a hyphenated word is described in
 * scripts/tests/helpers/document-citation.ts. `PLANTED` names the test files that plant document paths as their own
 * inputs, each with its reason. The libredb-studio-era paths the repository held when this guard landed are a debt
 * list, studio-era-paths.baseline.json, of each file and how many it holds: a file not on the list, or one holding
 * more than its count, fails, and so does a file holding fewer, until its count is lowered, so the list only shrinks.
 * Eighteen of those files are provider manifests, whose grant texts quote such paths, and a change there changes a
 * grant's digest, which is the owner's to review.
 * Ported from libredb-studio's tests/unit/no-missing-document-citations.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  citationContext,
  type DocumentCitationFinding,
  type DocumentCitationRule,
  documentCitationFindings,
} from "../helpers/document-citation";
import { trackedFiles } from "../helpers/repo-text-scope";

const ROOT = resolve(import.meta.dir, "../../..");

/** Test files that plant document paths of their own, as the inputs of what they test. */
const PLANTED: Readonly<Record<string, string>> = {
  "scripts/tests/guards/document-citation-matcher.test.ts":
    "the matchers' own fixture test plants every form this guard refuses, in strings the guard would read",
  "scripts/tests/guards/bind-then-close-matcher.test.ts":
    "plants a Markdown path among the paths its matcher leaves out of scope",
  "scripts/tests/guards/provider-layout.test.ts":
    "plants package documents in throwaway roots to show that a document claims no type-id",
  "scripts/tests/guards/format-scope.test.ts":
    "plants a package README among the files of each language the formatter must leave alone",
  "scripts/tests/helpers/document-citation.ts":
    "names the provider contract's libredb-studio path as the key of the table that maps it to its successor here",
  "scripts/tests/release/published-form.test.ts":
    "plants a package document among the files a published package's file list is checked against",
};

const BASELINE_FILE = "scripts/tests/guards/studio-era-paths.baseline.json";

const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

let cached: DocumentCitationFinding[] | undefined;
const findings = (): DocumentCitationFinding[] => {
  if (cached === undefined) {
    const tracked = trackedFiles(ROOT);
    const context = citationContext(tracked, read);
    cached = tracked.flatMap((path) => documentCitationFindings(path, read(path), context));
  }
  return cached;
};

function refused(rule: DocumentCitationRule): string[] {
  return findings()
    .filter((finding) => finding.rule === rule && !Object.hasOwn(PLANTED, finding.path))
    .map((finding) => `${finding.path}:${finding.line} ${finding.text}`);
}

/** How many libredb-studio-era paths each file outside `PLANTED` holds, by path, sorted. */
function studioEraCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings()) {
    if (finding.rule !== "studio-era-path" || Object.hasOwn(PLANTED, finding.path)) continue;
    counts[finding.path] = (counts[finding.path] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

describe("no missing document citations", () => {
  test("no tracked file cites a document path that names no tracked file", () => {
    expect(refused("missing-document"), "point the path at its successor document, or remove it").toEqual([]);
  }, 120_000);

  test("a section title cited after a document path is a heading of that document", () => {
    expect(refused("missing-heading"), "cite the heading the document has now").toEqual([]);
  }, 120_000);

  test("no tracked file cites a provider contract clause id", () => {
    expect(refused("clause-id"), "delete the clause id and keep the rule its sentence states").toEqual([]);
  }, 120_000);

  test("the SDK's source cites no libredb-studio-era path", () => {
    expect(
      refused("studio-era-path").filter((line) => line.startsWith("sdk/src/")),
      "cite the path here, which the finding names",
    ).toEqual([]);
  }, 120_000);

  test("every other file holds exactly the libredb-studio-era paths the debt list counts for it", () => {
    const baseline = JSON.parse(read(BASELINE_FILE)) as Record<string, number>;
    expect(
      Object.keys(baseline).filter((path) => path.startsWith("sdk/src/")),
      "the SDK's source holds none, so the list names none of its files",
    ).toEqual([]);
    expect(
      studioEraCounts(),
      `a new citation: cite the path here, which the finding names; a fall: lower the file's count in ${BASELINE_FILE}`,
    ).toEqual(baseline);
  }, 120_000);

  test("every entry of PLANTED still holds a finding", () => {
    const all = findings();
    const stale = Object.keys(PLANTED).filter((path) => !all.some((finding) => finding.path === path));
    expect(stale, "remove each entry that no longer holds a finding").toEqual([]);
  }, 120_000);
});
