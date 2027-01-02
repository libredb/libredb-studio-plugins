/**
 * The SDK's browser entries load nothing a browser cannot: Studio's browser bundle imports these ten subpaths of
 * `@libredb/provider-sdk`, and libredb-studio's client import graph walked them with Studio's own modules while the SDK
 * lived in its tree. Studio now reads the SDK as a published package and walks no further, so the walk lives here.
 *
 * Each entry is resolved through `sdk/package.json` `exports`, and its value imports are walked as a bundler walks
 * them (scripts/tests/helpers/value-import-closure.ts): a type-only import loads nothing and is passed over. Its
 * closure must
 * - import no bare specifier, a Node built-in or a package, so no entry loads grpc-js, ajv or a runtime module;
 * - leave every relative specifier answered by a file;
 * - never reach a language's request-form data (`sdk/src/manifest/declared-request-form.ts`), which the server
 *   composes into an engine's catalog entry;
 * - reach outside its own directory only the modules `CROSSINGS` lists for it, and hold the count of modules
 *   `MODULE_COUNTS` measured, so a module an entry newly pulls into Studio's bundle is a reviewed change here.
 * The table of absent readings is a leaf: its entry's closure is the file alone.
 *
 * The ten names are the subpaths libredb-studio's browser bundle imports; Studio's own client graph holds the same
 * list, and a subpath added to either is added to both.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";
import { valueImportClosure } from "../helpers/value-import-closure";

/** The SDK subpaths Studio's browser bundle imports. */
const BROWSER_ENTRIES = [
  "absent-readings",
  "calls",
  "completion",
  "console",
  "plan",
  "rows",
  "sql",
  "tokenizer",
  "values",
  "vector",
] as const;
type BrowserEntry = (typeof BROWSER_ENTRIES)[number];

/** A language's request-form data, which only the server reads. */
const SERVER_ONLY = ["sdk/src/manifest/declared-request-form.ts"];

/** The modules outside an entry's own directory its closure reaches, as measured. */
const CROSSINGS: Readonly<Record<BrowserEntry, readonly string[]>> = {
  "absent-readings": [],
  calls: [
    "sdk/src/agent/composed-sql.ts",
    "sdk/src/errors/index.ts",
    "sdk/src/manifest/absent-readings.ts",
    "sdk/src/sql/grammar.ts",
    "sdk/src/sql/leading-keyword.ts",
    "sdk/src/sql/migration-ddl.ts",
    "sdk/src/sql/operative-keyword.ts",
    "sdk/src/sql/parenthesised.ts",
    "sdk/src/sql/spans.ts",
    "sdk/src/sql/sql-writing.ts",
    "sdk/src/sql/statement-sender.ts",
    "sdk/src/sql/statement-splitter.ts",
    "sdk/src/sql/words.ts",
    "sdk/src/values/codec.ts",
    "sdk/src/values/records.ts",
  ],
  completion: [
    "sdk/src/console/bounds.ts",
    "sdk/src/console/shell-words.ts",
    "sdk/src/manifest/absent-readings.ts",
    "sdk/src/sql/canonical-json.ts",
    "sdk/src/tokenizer/matcher.ts",
    "sdk/src/tokenizer/pattern.ts",
    "sdk/src/tokenizer/tokenize.ts",
  ],
  console: ["sdk/src/manifest/absent-readings.ts"],
  plan: [],
  rows: ["sdk/src/values/records.ts"],
  sql: [],
  tokenizer: ["sdk/src/manifest/absent-readings.ts"],
  values: [],
  vector: ["sdk/src/console/tagged-json.ts"],
};

/** The number of modules each entry's closure holds, the entry included, as measured. */
const MODULE_COUNTS: Readonly<Record<BrowserEntry, number>> = {
  "absent-readings": 1,
  calls: 39,
  completion: 16,
  console: 10,
  plan: 3,
  rows: 4,
  sql: 16,
  tokenizer: 5,
  values: 8,
  vector: 9,
};

/** The SDK-relative file `exports` maps `./<entry>` to, as a root-relative path. */
function entryFile(root: string, entry: string): string {
  const exportsMap = (
    JSON.parse(readFileSync(path.join(root, "sdk/package.json"), "utf8")) as {
      readonly exports: Readonly<Record<string, unknown>>;
    }
  ).exports;
  const target = exportsMap[`./${entry}`];
  if (typeof target !== "string") throw new Error(`sdk/package.json exports no ./${entry} as a plain path`);
  return path.posix.join("sdk", target);
}

/** The directory an entry's own modules live in: the directory of its entry file. */
function ownDirectory(file: string): string {
  return `${path.posix.dirname(file)}/`;
}

/** Each finding of the rules over one entry's closure in `root`. */
function entryFindings(root: string, entry: BrowserEntry, crossings: readonly string[], count: number): string[] {
  const file = entryFile(root, entry);
  const closure = valueImportClosure(root, file);
  const own = ownDirectory(file);
  const findings = [
    ...closure.bare.map((reach) => `${entry}: ${reach}, a bare specifier`),
    ...closure.unresolved.map((reach) => `${entry}: ${reach}, which no file answers`),
    ...closure.modules
      .filter((module) => SERVER_ONLY.includes(module))
      .map((module) => `${entry}: reaches ${module}, which only the server reads`),
  ];
  const crossed = closure.modules.filter((module) => module !== file && !module.startsWith(own));
  for (const module of crossed) {
    if (!crossings.includes(module)) findings.push(`${entry}: reaches ${module}, outside ${own}, which is not listed`);
  }
  for (const module of crossings) {
    if (!crossed.includes(module)) findings.push(`${entry}: no longer reaches the listed ${module}`);
  }
  if (closure.modules.length !== count) {
    findings.push(`${entry}: its closure holds ${closure.modules.length} modules, not the measured ${count}`);
  }
  return findings;
}

describe("the SDK's browser entries", () => {
  test("each entry's closure imports no bare specifier, stays in its listed modules and holds its measured count", () => {
    for (const entry of BROWSER_ENTRIES) {
      expect([entry, entryFindings(REPOSITORY_ROOT, entry, CROSSINGS[entry], MODULE_COUNTS[entry])]).toEqual([
        entry,
        [],
      ]);
    }
  });

  test("the table of absent readings is a leaf", () => {
    const closure = valueImportClosure(REPOSITORY_ROOT, entryFile(REPOSITORY_ROOT, "absent-readings"));
    expect(closure.modules).toEqual(["sdk/src/manifest/absent-readings.ts"]);
  });

  test("the request-form data the server reads is a module of the SDK, so the rule reads a real path", () => {
    const closure = valueImportClosure(REPOSITORY_ROOT, SERVER_ONLY[0] as string);
    expect(closure.modules).toContain(SERVER_ONLY[0]);
  });
});

describe("the walk over planted entries", () => {
  const planted: string[] = [];
  afterAll(() => {
    for (const root of planted) rmSync(root, { recursive: true, force: true });
  });

  /** A root whose SDK exports the ten entries, each an index of one module, with the given files on top. */
  function plantedSdk(files: Readonly<Record<string, string>>): string {
    const root = mkdtempSync(path.join(tmpdir(), "sdk-browser-entries-"));
    planted.push(root);
    const exportsMap: Record<string, string> = {};
    const all: Record<string, string> = {};
    for (const entry of BROWSER_ENTRIES) {
      const file = entry === "absent-readings" ? "src/manifest/absent-readings.ts" : `src/${entry}/index.ts`;
      exportsMap[`./${entry}`] = `./${file}`;
      all[`sdk/${file}`] = entry === "absent-readings" ? "export const ABSENT = {};\n" : "export const value = 1;\n";
    }
    all["sdk/package.json"] = JSON.stringify({ exports: exportsMap });
    all["sdk/src/manifest/declared-request-form.ts"] = "export const form = 1;\n";
    all["sdk/src/calls/answers.ts"] = "export const answer = 1;\n";
    Object.assign(all, files);
    for (const [file, text] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    return root;
  }

  test("an untouched planted entry holds every rule", () => {
    expect(entryFindings(plantedSdk({}), "vector", [], 1)).toEqual([]);
  });

  test.each([
    [
      "a node: import",
      "sql",
      'import { readFileSync } from "node:fs";\n',
      "sql: sdk/src/sql/index.ts imports node:fs, a bare specifier",
    ],
    ["a package import", "sql", 'import Ajv from "ajv";\n', "sql: sdk/src/sql/index.ts imports ajv, a bare specifier"],
    [
      "an unanswered specifier",
      "sql",
      'export * from "./gone";\n',
      "sql: sdk/src/sql/index.ts imports ./gone, which no file answers",
    ],
    [
      "a reach into the request-form data",
      "plan",
      'export { form } from "../manifest/declared-request-form";\n',
      "plan: reaches sdk/src/manifest/declared-request-form.ts, which only the server reads",
    ],
    [
      "a value from the calls entry in vector",
      "vector",
      'export { answer } from "../calls/answers";\n',
      "vector: reaches sdk/src/calls/answers.ts, outside sdk/src/vector/, which is not listed",
    ],
    [
      "an import in the table of absent readings",
      "absent-readings",
      'export { answer } from "../calls/answers";\nexport const ABSENT = {};\n',
      "absent-readings: reaches sdk/src/calls/answers.ts, outside sdk/src/manifest/, which is not listed",
    ],
  ] as const)("%s fails by name", (_name, entry, text, finding) => {
    const file = entry === "absent-readings" ? "sdk/src/manifest/absent-readings.ts" : `sdk/src/${entry}/index.ts`;
    expect(entryFindings(plantedSdk({ [file]: text }), entry, [], 1)).toContain(finding);
  });

  test("a type-only import loads nothing and is no finding", () => {
    const root = plantedSdk({ "sdk/src/vector/index.ts": 'import type { answer } from "../calls/answers";\n' });
    expect(entryFindings(root, "vector", [], 1)).toEqual([]);
  });

  test("a sixteenth module of an entry's own directory fails on the measured count", () => {
    const root = plantedSdk({
      "sdk/src/sql/index.ts": 'export { extra } from "./extra";\n',
      "sdk/src/sql/extra.ts": "export const extra = 1;\n",
    });
    expect(entryFindings(root, "sql", [], 1)).toEqual(["sql: its closure holds 2 modules, not the measured 1"]);
  });

  test("a listed crossing the entry no longer reaches is stale", () => {
    expect(entryFindings(plantedSdk({}), "vector", ["sdk/src/console/tagged-json.ts"], 1)).toEqual([
      "vector: no longer reaches the listed sdk/src/console/tagged-json.ts",
    ]);
  });
});
