/**
 * The document citation matchers (scripts/tests/helpers/document-citation.ts), held to the forms the repository
 * wrote and the look-alikes they must leave alone: upstream and archive paths, URLs, globs, placeholders, template
 * substitutions and hyphenated words.
 *
 * The positive forms are planted in strings here, which the guard would read; the guard names this file in its
 * `PLANTED` list for that reason alone.
 * Ported from libredb-studio's tests/unit/document-citation-matcher.test.ts, with the libredb-studio-era path cases.
 */
import { describe, expect, test } from "bun:test";
import {
  type CitationContext,
  citationContext,
  citationScope,
  documentCitationFindings,
  markdownHeadings,
  readsText,
  resolveDocument,
  studioEraSuccessor,
} from "../helpers/document-citation";

const DOCUMENTS: Readonly<Record<string, string>> = {
  "docs/GUIDE.md":
    "# Guide\n\n## Workspace packages\n\n```md\n## Not a heading\n```\n\n### The packed library loads (`lib:load`) ##\n",
  "providers/acme/docs/acme.md": "# Acme\n\n## Read-only\n",
  "sdk/CONTRACT.md": "# Provider contract\n\n## Errors\n",
  "README.md": "# Plugins\n",
};
const TRACKED = [...Object.keys(DOCUMENTS), "scripts/build-packages.mjs", "providers/acme/src/index.ts"];
const context: CitationContext = citationContext(TRACKED, (path) => DOCUMENTS[path] ?? "");
const found = (text: string, path = "scripts/build-packages.mjs") =>
  documentCitationFindings(path, text, context).map((finding) => `${finding.rule} ${finding.text}`);

describe("markdownHeadings", () => {
  test("reads each heading as written after its marks, outside fences, with a closing run of marks dropped", () => {
    expect(markdownHeadings(DOCUMENTS["docs/GUIDE.md"])).toEqual([
      "Guide",
      "Workspace packages",
      "The packed library loads (`lib:load`)",
    ]);
  });
});

describe("citationScope and readsText", () => {
  test("leaves out changelogs, lockfiles, public assets, recorded JSON captures and vendored grammars", () => {
    for (const path of [
      "CHANGELOG.md",
      "sdk/CHANGELOG.md",
      "bun.lock",
      "providers/acme/package-lock.json",
      "sdk/tests/fixtures/acme/capture.json",
      "providers/acme/tests/fixtures/legacy-register-row.json",
      "sdk/src/x/grammar.g4",
      "providers/acme/src/api.proto",
    ])
      expect(citationScope(path)).toBe(false);
  });

  test("reads code, Markdown, YAML, JSON and fixture scripts", () => {
    for (const path of [
      "scripts/a.ts",
      "sdk/README.md",
      ".github/workflows/ci.yml",
      "sdk/src/manifest/manifest.schema.json",
      "providers/acme/tests/fixtures/docker/seed.sh",
    ])
      expect(citationScope(path)).toBe(true);
  });

  test("a file with a NUL byte is binary and not read", () => {
    expect(readsText("PNG\0docs/gone.md")).toBe(false);
    expect(found("PNG\0docs/gone.md")).toEqual([]);
  });
});

describe("resolveDocument", () => {
  test("a repository-relative path names a tracked file as written", () => {
    expect(resolveDocument("scripts/a.ts", "docs/GUIDE.md", context)).toBe("docs/GUIDE.md");
    expect(resolveDocument("scripts/a.ts", "docs/providers/CONTRACT.md", context)).toBeNull();
  });

  test("inside a workspace package a path may resolve against the package", () => {
    expect(resolveDocument("providers/acme/src/index.ts", "docs/acme.md", context)).toBe("providers/acme/docs/acme.md");
    expect(resolveDocument("sdk/src/a.ts", "CONTRACT.md/x.md", context)).toBeUndefined();
    expect(resolveDocument("scripts/a.ts", "docs/acme.md", context)).toBeNull();
  });

  test("a dotted path resolves beside the citing file or from the root, and names nothing outside the repository", () => {
    expect(resolveDocument("docs/x.md", "../README.md", context)).toBe("README.md");
    expect(resolveDocument(".github/workflows/x.yml", "./README.md", context)).toBe("README.md");
    expect(resolveDocument("CLAUDE.md", "../elsewhere/docs/AGENT.md", context)).toBeNull();
  });

  test("a path whose first directory is no top-level directory is an upstream or archive path and is not read", () => {
    expect(resolveDocument("scripts/a.ts", "doc/statuscodes.md", context)).toBeUndefined();
    expect(resolveDocument("scripts/a.ts", "package/README.md", context)).toBeUndefined();
  });
});

describe("documentCitationFindings", () => {
  test.each([
    [
      "a retired document in a docblock",
      " * (docs/providers/CONTRACT.md, clause",
      "missing-document docs/providers/CONTRACT.md",
    ],
    ["a retired document in backticks", "see `docs/PROVIDER_IMPORTS.md`", "missing-document docs/PROVIDER_IMPORTS.md"],
    [
      "a document outside the repository",
      "# ../elsewhere/docs/AGENT.md",
      "missing-document ../elsewhere/docs/AGENT.md",
    ],
    ["a missing title after a comma", 'docs/GUIDE.md, "Phase four"', 'missing-heading docs/GUIDE.md, "Phase four"'],
    ["a missing title in parentheses", 'docs/GUIDE.md ("Phase four")', 'missing-heading docs/GUIDE.md, "Phase four"'],
    ["a missing title past a backtick", '`docs/GUIDE.md`, "Gone"', 'missing-heading docs/GUIDE.md, "Gone"'],
    ["a clause id", "the lock (C-93) pins it", "clause-id C-93"],
    ["a manifest clause id", "clauses M-54 and", "clause-id M-54"],
    ["a suffixed clause id", "under S-6a", "clause-id S-6a"],
  ])("finds %s", (_name, text, expected) => {
    expect(found(text)).toEqual([expected]);
  });

  test("finds every clause id of a range", () => {
    expect(found("clauses C-91 to C-94, E-9 and V-2")).toEqual([
      "clause-id C-91",
      "clause-id C-94",
      "clause-id E-9",
      "clause-id V-2",
    ]);
  });

  test("names the one-based line of each finding", () => {
    const findings = documentCitationFindings("scripts/a.ts", "first\nsecond docs/gone/x.md\n", context);
    expect(findings).toEqual([{ path: "scripts/a.ts", line: 2, rule: "missing-document", text: "docs/gone/x.md" }]);
  });

  test.each([
    ["a tracked document", "see docs/GUIDE.md"],
    ["a heading after a comma", 'docs/GUIDE.md, "Workspace packages"'],
    ["a heading with code in parentheses", 'docs/GUIDE.md ("The packed library loads (`lib:load`)")'],
    ["a package document from its package", 'docs/acme.md, "Read-only"'],
    ["a URL", "https://github.com/libredb/libredb-studio/blob/main/docs/gone.md"],
    ["an upstream path", "grpc's doc/statuscodes.md table"],
    ["a placeholder", "providers/<name>/docs/<type-id>.md"],
    ["a libredb-studio-era placeholder", "packages/provider-<name>/src/"],
    [
      "a libredb-studio-era path inside a URL",
      "https://github.com/libredb/libredb-studio/blob/main/packages/provider-acme/src/a.ts",
    ],
    ["a libredb-studio-era path pinned with @", "packages/provider-mssql/src/limiter.ts@367669a4c"],
    ["a libredb-studio-era path pinned with at", "(packages/provider-mssql/src/limiter.ts at 367669a4c)"],
    ["a glob", "docs/**/*.md"],
    ["a template substitution", "`${dir}/docs/gone.md`"],
    ["a path pinned at a commit", "docs/gone/x.md@6db7f11c0 as link target"],
    ["a bare root document", "CONTRIBUTING.md"],
    ["a quoted path then a quoted word, as code", '["docs/GUIDE.md", "Gone"]'],
    ["a hyphenated word", "re-run the E-mail test and the C-style loop on a CI-1 runner"],
    ["a version or a file name", "v1.C-2 and x/C-3 and C-4.md"],
  ])("leaves alone %s", (_name, text) => {
    expect(found(text, "providers/acme/src/index.ts")).toEqual([]);
  });
});

describe("libredb-studio-era paths", () => {
  test.each([
    [
      "an SDK test cited in a docblock",
      " * `packages/provider-sdk/tests/values/tags.test.ts` holds this table",
      "studio-era-path packages/provider-sdk/tests/values/tags.test.ts (here sdk/tests/values/tags.test.ts)",
    ],
    [
      "a provider's source at the end of a sentence",
      "the precedent in packages/provider-redis/src/connection-options.ts.",
      "studio-era-path packages/provider-redis/src/connection-options.ts (here providers/redis/src/connection-options.ts)",
    ],
    [
      "a package directory alone",
      "RUN, from packages/provider-etcd:",
      "studio-era-path packages/provider-etcd (here providers/etcd)",
    ],
    [
      "a directory with its slash, in a grant text",
      '"statementRead": "(packages/provider-db2/src/agent-read.ts)."',
      "studio-era-path packages/provider-db2/src/agent-read.ts (here providers/db2/src/agent-read.ts)",
    ],
  ])("finds %s", (_name, text, expected) => {
    expect(found(text)).toEqual([expected]);
  });

  test("names the SDK's successor as sdk and every other package's under providers", () => {
    expect(studioEraSuccessor("sdk", "/src/a.ts")).toBe("sdk/src/a.ts");
    expect(studioEraSuccessor("kafka", "/")).toBe("providers/kafka/");
  });
});

describe("libredb-studio documents", () => {
  /** A context shaped as this repository is: no top-level docs/ or packages/. */
  const HERE = ["sdk/CONTRACT.md", "sdk/src/a.ts", "providers/acme/docs/acme.md", "providers/acme/src/index.ts"];
  const here = citationContext(HERE, () => "# Heading\n");
  const foundHere = (text: string, path = "sdk/src/a.ts") =>
    documentCitationFindings(path, text, here).map((finding) => `${finding.rule} ${finding.text}`);

  test.each([
    [
      "Studio's toolchain document with a section",
      ' * (docs/TOOLCHAIN.md, "Coverage measurement")',
      "studio-era-path docs/TOOLCHAIN.md (libredb-studio's document)",
    ],
    [
      "Studio's engine document",
      "the legacy row cites docs/providers/redis.md",
      "studio-era-path docs/providers/redis.md (libredb-studio's document)",
    ],
    [
      "the provider contract at its Studio path",
      "see `docs/providers/CONTRACT.md`",
      "studio-era-path docs/providers/CONTRACT.md (here sdk/CONTRACT.md)",
    ],
    [
      "Studio's packages README",
      '(packages/README.md, "Imports")',
      "studio-era-path packages/README.md (libredb-studio's document)",
    ],
    [
      "a package document at its Studio path, once",
      "packages/provider-acme/docs/acme.md",
      "studio-era-path packages/provider-acme/docs/acme.md (here providers/acme/docs/acme.md)",
    ],
  ])("finds %s", (_name, text, expected) => {
    expect(foundHere(text)).toEqual([expected]);
  });

  test.each([
    ["a commit-pinned URL", "https://github.com/libredb/libredb-studio/blob/5422b92b1/docs/TOOLCHAIN.md"],
    ["a path pinned with @", "docs/TOOLCHAIN.md@5422b92b1"],
    ["a path pinned with at", "docs/TOOLCHAIN.md at 5422b92b1"],
    ["an upstream path", "grpc's doc/statuscodes.md table"],
  ])("leaves alone %s", (_name, text) => {
    expect(foundHere(text)).toEqual([]);
  });

  test("a package's own docs/ path resolves against the package", () => {
    expect(foundHere('docs/acme.md, "Heading"', "providers/acme/src/index.ts")).toEqual([]);
  });
});
