/**
 * The SDK's source names no engine: it is loaded once and shared by every provider, so an engine's name in it is one
 * engine's rule written into all of them. libredb-studio held this over the SDK while the SDK lived in its tree, by
 * three of its guards, and stopped at the split; this file holds the SDK's half of each.
 *
 * - Prose (libredb-studio's scripts/core-engine-prose.ts, whose source tier held the SDK's package directory outside
 *   its tests): no line of `sdk/` outside `sdk/tests/` names an engine by a word the provider manifests state
 *   (scripts/tests/helpers/engine-words.ts), less its documents, which that guard left out too, the generated files,
 *   written from the schema this rule reads, and the reviewed lines `PROSE_ALLOWANCES` lists.
 * - Single-engine fields (libredb-studio's tests/unit/db/connection-fields/census.test.ts, over the eleven names of its
 *   tests/helpers/single-engine-fields.ts): no enum of the manifest schema holds one of the eleven, the four field name
 *   enums (`fieldName`, `secretFieldName`, `identityFieldName`, `publicFieldName`) included, less the one member
 *   `ENUM_ALLOWANCES` lists; and no file of `sdk/src/` names one of the eight no English word shares, as a whole
 *   identifier, less the files `FIELD_ALLOWANCES` lists. `location`, `region` and `namespaces` are English words, so
 *   the word scan does not read them, and the enum rule does.
 * - The browser-safe set (libredb-studio's tests/unit/db/vector/seam-guard.test.ts): every file of `sdk/src/vector/`
 *   and `sdk/src/console/` imports only another file of the set; types, and only types, from the calls entry's
 *   `index.ts` and `types.ts`; and the table of absent readings, a leaf. No built-in, no package, and no engine id or
 *   vendor name anywhere in the file, in any case and inside an identifier too.
 *
 * Each list entry carries its reason, and one that removes nothing is stale and fails. Each rule is proven on a planted
 * tree under the system's temporary directory.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "@typescript/typescript6";
import { engineIds } from "../../../sdk/tests/helpers/engine-ids";
import {
  EXTRA_SPELLINGS,
  engineWords,
  namingPattern,
  normalize,
  PRODUCT_WORDS,
  staleExtraSpellings,
  wordsOn,
} from "../helpers/engine-words";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const SDK_SOURCE = "sdk/src";

/** Words a reviewed line of `file` states in a sense other than an engine. */
interface ProseAllowance {
  readonly file: string;
  /** The line's trimmed text, or undefined for every line of the file. */
  readonly line: string | undefined;
  readonly words: readonly string[];
  readonly reason: string;
}

const FORMATTER_LANGUAGE = "sql-formatter's language name, the formatter default the schema keeps, not the engine";

/** libredb-studio's SDK entries of its prose guard's lists, at the commit the split was cut from. */
const PROSE_ALLOWANCES: readonly ProseAllowance[] = [
  {
    file: "sdk/src/sql/statement-splitter.ts",
    line: undefined,
    words: ["plsql", "pl/sql"],
    reason: "the procedural block language the grammar's `pl-sql` rule is named for, and that rule's identifiers",
  },
  {
    file: "sdk/src/sql/grammar.ts",
    line: "* The sql-formatter language the editor's Format uses for this dialect. Absent means `postgresql`, the language",
    words: ["postgresql"],
    reason: FORMATTER_LANGUAGE,
  },
  {
    file: "sdk/src/sql/grammar-facts.ts",
    line: 'formatterLanguage: "postgresql",',
    words: ["postgresql"],
    reason: FORMATTER_LANGUAGE,
  },
  {
    file: "sdk/src/manifest/manifest.schema.json",
    line: '"kubernetesSecret",',
    words: ["kubernetes"],
    reason: "the Studio-held connection field naming a Secret of the platform Studio is deployed on, not the engine",
  },
  {
    file: "sdk/src/manifest/manifest.schema.json",
    line: '"enum": ["sql", "cql"]',
    words: ["cql"],
    reason: "the generic fence tags of a query language several engines speak, which no engine declares as an alias",
  },
  {
    file: "sdk/src/net/transport-core.ts",
    line: "* the socket (measured on Bun 1.5.0 and Node 24.24.0, on a Ceph Object Gateway that writes a second body after an",
    words: ["ceph"],
    reason: "the server one measurement was made on, in a rule that holds for every server",
  },
];

/** The SDK's package directory, whose files outside its tests the prose rule reads. */
const SDK_DIRECTORY = "sdk";

/** A document, prose for a reader, where libredb-studio's prose guard let an engine be named as an example. */
const DOCUMENT = /\.mdx?$/;

/** Generated files, written from the schema the prose rule reads. */
const GENERATED = /\.generated\.[^/]*$/;

/** The eleven connection field names one engine states, by libredb-studio's list. */
const SINGLE_ENGINE_NAMES: readonly string[] = [
  "authMethod",
  "location",
  "region",
  "namespaces",
  "tlsServerName",
  "authSource",
  "localDataCenter",
  "serviceName",
  "instanceName",
  "apiKeyId",
  "apiKeySecret",
];

/** The manifest schema, whose enums the enum rule reads. */
const SCHEMA_FILE = "sdk/src/manifest/manifest.schema.json";

/** The four field name enums, which the schema must define. */
const FIELD_NAME_ENUMS = ["fieldName", "secretFieldName", "identityFieldName", "publicFieldName"];

/** One single-engine name a reviewed enum of the schema holds in another sense. */
interface EnumAllowance {
  readonly pointer: string;
  readonly name: string;
  readonly reason: string;
}

const ENUM_ALLOWANCES: readonly EnumAllowance[] = [
  {
    pointer: "/$defs/resourceField/properties/as/enum",
    name: "serviceName",
    reason: "the discovery field form `serviceName`, a Kubernetes Service's name, not a connection field",
  },
];

/** The eight connection field names one engine states that are no English word, by libredb-studio's list. */
const SINGLE_ENGINE_FIELDS: readonly string[] = [
  "authMethod",
  "tlsServerName",
  "authSource",
  "localDataCenter",
  "serviceName",
  "instanceName",
  "apiKeyId",
  "apiKeySecret",
];

interface FieldAllowance {
  readonly file: string;
  readonly fields: readonly string[];
  readonly reason: string;
}

const DISCOVERY_SERVICE_NAME = "the discovery field form `serviceName`, a Kubernetes Service's name, not a field";

const FIELD_ALLOWANCES: readonly FieldAllowance[] = [
  { file: "sdk/src/manifest/manifest.schema.json", fields: ["serviceName"], reason: DISCOVERY_SERVICE_NAME },
  { file: "sdk/src/manifest/manifest-schema.generated.ts", fields: ["serviceName"], reason: DISCOVERY_SERVICE_NAME },
  { file: "sdk/src/manifest/manifest-types.generated.ts", fields: ["serviceName"], reason: DISCOVERY_SERVICE_NAME },
  { file: "sdk/src/manifest/validate.ts", fields: ["serviceName"], reason: DISCOVERY_SERVICE_NAME },
];

/** The directories of the browser-safe set. */
const BROWSER_SAFE_DIRECTORIES = ["sdk/src/vector", "sdk/src/console"];
const TYPES_ONLY = new Set(["sdk/src/calls/index.ts", "sdk/src/calls/types.ts"]);
const ANY_IMPORT = new Set(["sdk/src/manifest/absent-readings.ts"]);
/** Vendor names no manifest's engine id states, refused beside the ids. */
const VENDOR_NAMES: readonly string[] = ["zilliz"];

/** Every file under `directory` of `root`, root-relative with forward slashes, sorted. */
function filesUnder(root: string, directory: string): string[] {
  return readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

interface Measure {
  readonly findings: readonly string[];
  readonly stale: readonly string[];
}

/**
 * The files the prose rule reads: every file of `sdk/` outside its tests, its install and build output, a document and
 * a generated file, as libredb-studio's source tier read the SDK's package directory outside its tests.
 */
function proseFiles(root: string): string[] {
  return filesUnder(root, SDK_DIRECTORY).filter(
    (file) =>
      !file.startsWith(`${SDK_DIRECTORY}/tests/`) &&
      !/(^|\/)(node_modules|dist|coverage)\//.test(file) &&
      !DOCUMENT.test(file) &&
      !GENERATED.test(file),
  );
}

/** Each line of the SDK naming an engine that no allowance covers, and each allowance that removes nothing. */
function proseMeasure(root: string, allowances: readonly ProseAllowance[]): Measure {
  const pattern = namingPattern(engineWords(root));
  const used = new Set<ProseAllowance>();
  const findings: string[] = [];
  for (const file of proseFiles(root)) {
    readFileSync(path.join(root, file), "utf8")
      .split("\n")
      .forEach((text, index) => {
        const left = wordsOn(text, pattern);
        for (const allowance of allowances) {
          if (allowance.file !== file || (allowance.line !== undefined && allowance.line !== text.trim())) continue;
          for (const word of allowance.words.map(normalize)) if (left.delete(word)) used.add(allowance);
        }
        if (left.size > 0) findings.push(`${file}:${index + 1} names ${[...left].sort().join(", ")}`);
      });
  }
  const stale = allowances
    .filter((allowance) => !used.has(allowance) || allowance.reason.trim() === "")
    .map((allowance) => `${allowance.file} ${allowance.line ?? "(every line)"} removes nothing or has no reason`);
  return { findings, stale };
}

/** Each single-engine field name a file of `sdk/src/` holds that no allowance covers, and each stale allowance. */
function fieldMeasure(root: string, allowances: readonly FieldAllowance[]): Measure {
  const used = new Set<string>();
  const findings: string[] = [];
  for (const file of filesUnder(root, SDK_SOURCE)) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const field of SINGLE_ENGINE_FIELDS) {
      if (!new RegExp(`(?<![\\w$])${field}(?![\\w$])`).test(text)) continue;
      const allowance = allowances.find((entry) => entry.file === file && entry.fields.includes(field));
      if (allowance === undefined) findings.push(`${file} names the single-engine field ${field}`);
      else used.add(`${file} ${field}`);
    }
  }
  const stale = allowances.flatMap((allowance) =>
    allowance.fields
      .filter((field) => !used.has(`${allowance.file} ${field}`) || allowance.reason.trim() === "")
      .map((field) => `${allowance.file} ${field} removes nothing or has no reason`),
  );
  return { findings, stale };
}

/**
 * Each enum member of the schema under `root` that is one of the eleven names and no allowance covers, by JSON
 * Pointer, and each stale allowance.
 *
 * @throws {Error} Naming the definition, when one of the four field name definitions holds no enum.
 */
function schemaEnumMeasure(root: string, allowances: readonly EnumAllowance[]): Measure {
  const schema = JSON.parse(readFileSync(path.join(root, SCHEMA_FILE), "utf8")) as {
    readonly $defs?: Readonly<Record<string, { readonly enum?: unknown }>>;
  };
  for (const definition of FIELD_NAME_ENUMS) {
    if (!Array.isArray(schema.$defs?.[definition]?.enum)) {
      throw new Error(`the manifest schema has no enum $defs/${definition}`);
    }
  }
  const used = new Set<EnumAllowance>();
  const findings: string[] = [];
  const walk = (value: unknown, pointer: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${pointer}/${index}`));
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, member] of Object.entries(value)) {
      const at = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if (key === "enum" && Array.isArray(member)) {
        for (const name of member.filter((item): item is string => SINGLE_ENGINE_NAMES.includes(item as string))) {
          const allowance = allowances.find((entry) => entry.pointer === at && entry.name === name);
          if (allowance === undefined) findings.push(`${at} holds the single-engine field ${name}`);
          else used.add(allowance);
        }
      }
      walk(member, at);
    }
  };
  walk(schema, "");
  const stale = allowances
    .filter((allowance) => !used.has(allowance) || allowance.reason.trim() === "")
    .map((allowance) => `${allowance.pointer} ${allowance.name} removes nothing or has no reason`);
  return { findings, stale };
}

interface Reference {
  readonly specifier: string | undefined;
  readonly typeOnly: boolean;
}

/** Every module a file loads: an import, a re-export, an import type, import() and require(). */
function references(file: string, text: string): Reference[] {
  const found: Reference[] = [];
  const plain = (node: ts.Node | undefined) =>
    node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)));
      found.push({ specifier: plain(node.moduleSpecifier), typeOnly });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      found.push({ specifier: plain(node.moduleSpecifier), typeOnly: node.isTypeOnly });
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      found.push({ specifier: ts.isLiteralTypeNode(argument) ? plain(argument.literal) : undefined, typeOnly: true });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      found.push({ specifier: plain(node.arguments[0]), typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return found;
}

/** The root-relative file a relative specifier of `from` names, by the path itself or with `.ts` or `/index.ts`. */
function relativeTarget(root: string, from: string, specifier: string): string | undefined {
  const base = path.posix.join(path.posix.dirname(from), specifier);
  const members = new Set(filesUnder(root, SDK_SOURCE));
  return [base, `${base}.ts`, `${base}/index.ts`].find((candidate) => members.has(candidate));
}

/** Each finding of the browser-safe set's rule over the files of `root`. */
function browserSafeFindings(root: string): string[] {
  const members = new Set(BROWSER_SAFE_DIRECTORIES.flatMap((directory) => filesUnder(root, directory)));
  const ids = [...engineIds(root)].filter((id) => !PRODUCT_WORDS.has(id));
  const names = [...ids, ...VENDOR_NAMES].sort((left, right) => right.length - left.length);
  const engineName = new RegExp(`(${names.join("|")})`, "i");
  const findings: string[] = [];
  for (const file of members) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const { specifier, typeOnly } of references(file, text)) {
      if (specifier === undefined) {
        findings.push(`${file} loads a module whose name is not a plain string`);
      } else if (isBuiltin(specifier) || specifier.startsWith("bun:")) {
        findings.push(`${file} imports ${specifier}, a runtime built-in`);
      } else {
        const target = specifier.startsWith(".") ? relativeTarget(root, file, specifier) : undefined;
        if (target !== undefined && TYPES_ONLY.has(target)) {
          if (!typeOnly) findings.push(`${file} imports a value from ${specifier}; it takes types, and only types`);
        } else if (target === undefined || (!members.has(target) && !ANY_IMPORT.has(target))) {
          findings.push(`${file} imports ${specifier}, which the browser-safe set does not allow`);
        }
      }
    }
    const engine = engineName.exec(text);
    if (engine !== null) findings.push(`${file} names the engine ${engine[1]}`);
  }
  return findings;
}

const planted: string[] = [];
afterAll(() => {
  for (const root of planted) rmSync(root, { recursive: true, force: true });
});

/** A root holding one provider manifest serving `wombat` (display name `Wombat Server`) and the given files. */
function plantedTree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-engine-neutral-"));
  planted.push(root);
  const manifest = { engines: [{ id: "wombat", displayName: "Wombat Server", editor: { fenceAliases: ["wsql"] } }] };
  const all: Record<string, string> = {
    "providers/wombat/libredb-provider.json": JSON.stringify(manifest),
    "providers/libredb/libredb-provider.json": JSON.stringify({ engines: [{ id: "libredb" }] }),
    "sdk/src/vector/index.ts": 'export { dense } from "./dense";\n',
    "sdk/src/vector/dense.ts": "export const dense = 1;\n",
    "sdk/src/console/index.ts": "export const console = 1;\n",
    "sdk/src/calls/types.ts": "export type Call = string;\n",
    "sdk/src/calls/answers.ts": "export const answer = 1;\n",
    "sdk/src/manifest/absent-readings.ts": "export const ABSENT = {};\n",
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe("the SDK's source names no engine", () => {
  test("no line of the SDK outside its tests names an engine outside the reviewed lines, and every reviewed line still removes a word", () => {
    const { findings, stale } = proseMeasure(REPOSITORY_ROOT, PROSE_ALLOWANCES);
    expect(findings).toEqual([]);
    expect(stale).toEqual([]);
    // A measure that read no word would certify nothing.
    expect(engineWords(REPOSITORY_ROOT).length).toBeGreaterThan(60);
  });

  test("a display name, an id inside an identifier and a fence alias each name the engine, in any letter case", () => {
    const root = plantedTree({
      "sdk/src/sql/a.ts": "// read as Wombat Server reads it\nconst isWombat = true;\nconst tag = 'WSQL';\n",
    });
    expect(proseMeasure(root, []).findings).toEqual([
      "sdk/src/sql/a.ts:1 names wombatserver",
      "sdk/src/sql/a.ts:2 names wombat",
      "sdk/src/sql/a.ts:3 names wsql",
    ]);
  });

  test("a generated file is not read, a reviewed line removes only its words, and an allowance that removes nothing is stale", () => {
    const root = plantedTree({
      "sdk/src/manifest/types.generated.ts": "// wombat\n",
      "sdk/src/sql/a.ts": "const tag = 'wsql'; // wombat\n",
    });
    const allowance: ProseAllowance = {
      file: "sdk/src/sql/a.ts",
      line: "const tag = 'wsql'; // wombat",
      words: ["wsql"],
      reason: "a planted reason",
    };
    const unused: ProseAllowance = { file: "sdk/src/sql/b.ts", line: undefined, words: ["wombat"], reason: "unused" };
    expect(proseMeasure(root, [allowance, unused])).toEqual({
      findings: ["sdk/src/sql/a.ts:1 names wombat"],
      stale: ["sdk/src/sql/b.ts (every line) removes nothing or has no reason"],
    });
  });

  test("every extra spelling names an engine a manifest serves, and none is a word a manifest already states", () => {
    expect(staleExtraSpellings(REPOSITORY_ROOT, EXTRA_SPELLINGS)).toEqual([]);
  });

  test("an extra spelling a manifest already states, or whose engine no manifest serves, is stale", () => {
    const root = plantedTree({});
    expect(
      staleExtraSpellings(root, [
        { spelling: "wombat-server", engine: "wombat" },
        { spelling: "Numbat", engine: "numbat" },
        { spelling: "Wombat Cloud", engine: "wombat" },
      ]),
    ).toEqual([
      "wombat-server (wombat) is a word a manifest already states",
      "Numbat (numbat) names an engine no manifest serves",
    ]);
  });

  test("the scope is the SDK outside its tests: a script, the package manifest and the build config are read, a document and a test are not", () => {
    const root = plantedTree({
      "sdk/scripts/pack.ts": "// as wombat packs it\n",
      "sdk/package.json": '{ "keywords": ["wombat"] }\n',
      "sdk/tsconfig.build.json": '{ "include": ["wombat"] }\n',
      "sdk/README.md": "Wombat Server is an example.\n",
      "sdk/tests/a.test.ts": "// wombat\n",
      "sdk/node_modules/x/index.ts": "// wombat\n",
    });
    expect(proseMeasure(root, []).findings).toEqual([
      "sdk/package.json:1 names wombat",
      "sdk/scripts/pack.ts:1 names wombat",
      "sdk/tsconfig.build.json:1 names wombat",
    ]);
  });
});

describe("the SDK's source names no single-engine connection field", () => {
  test("no file of sdk/src names one outside the reviewed files, and every reviewed file still holds its name", () => {
    expect(fieldMeasure(REPOSITORY_ROOT, FIELD_ALLOWANCES)).toEqual({ findings: [], stale: [] });
  });

  test("a field name as a whole identifier is a finding, inside a longer one it is not, and an unused allowance is stale", () => {
    const root = plantedTree({
      "sdk/src/sql/a.ts": "const authSource = 1;\nconst authSourceLabel = 2;\n",
      "sdk/src/sql/b.ts": "const x = { instanceName: 1 };\n",
    });
    const allowance: FieldAllowance = { file: "sdk/src/sql/b.ts", fields: ["instanceName", "apiKeyId"], reason: "r" };
    expect(fieldMeasure(root, [allowance])).toEqual({
      findings: ["sdk/src/sql/a.ts names the single-engine field authSource"],
      stale: ["sdk/src/sql/b.ts apiKeyId removes nothing or has no reason"],
    });
  });
});

describe("the SDK's schema enumerates no single-engine connection field", () => {
  test("no enum of the manifest schema holds one of the eleven names, but the reviewed member", () => {
    expect(schemaEnumMeasure(REPOSITORY_ROOT, ENUM_ALLOWANCES)).toEqual({ findings: [], stale: [] });
  });

  test("a name planted into a field name enum fails, an English word among them, and an unused allowance is stale", () => {
    const schema = {
      $defs: {
        fieldName: { enum: ["host", "region", "serviceName"] },
        secretFieldName: { enum: ["password"] },
        identityFieldName: { enum: ["user"] },
        publicFieldName: { enum: ["database"] },
        resourceField: { properties: { as: { enum: ["reference", "serviceName"] } } },
      },
    };
    const root = plantedTree({ [SCHEMA_FILE]: JSON.stringify(schema) });
    const unused: EnumAllowance = { pointer: "/$defs/gone/enum", name: "apiKeyId", reason: "unused" };
    expect(schemaEnumMeasure(root, [...ENUM_ALLOWANCES, unused])).toEqual({
      findings: [
        "/$defs/fieldName/enum holds the single-engine field region",
        "/$defs/fieldName/enum holds the single-engine field serviceName",
      ],
      stale: ["/$defs/gone/enum apiKeyId removes nothing or has no reason"],
    });
  });

  test("a schema with no enum for one of the four field name definitions is refused by name", () => {
    const root = plantedTree({ [SCHEMA_FILE]: JSON.stringify({ $defs: { fieldName: { enum: [] } } }) });
    expect(() => schemaEnumMeasure(root, [])).toThrow("the manifest schema has no enum $defs/secretFieldName");
  });
});

describe("the SDK's browser-safe set imports nothing but itself", () => {
  test("every file of sdk/src/vector and sdk/src/console holds the rule", () => {
    expect(browserSafeFindings(REPOSITORY_ROOT)).toEqual([]);
    const members = BROWSER_SAFE_DIRECTORIES.flatMap((directory) => filesUnder(REPOSITORY_ROOT, directory));
    expect(members).toContain("sdk/src/vector/dense.ts");
    expect(members).toContain("sdk/src/console/tagged-json.ts");
  });

  test("a member may import a member, types from the calls entry and the table of absent readings, and name the product", () => {
    const root = plantedTree({
      "sdk/src/vector/score.ts":
        '// as @libredb/provider-sdk/vector serves it\nimport type { Call } from "../calls/types";\nimport { ABSENT } from "../manifest/absent-readings";\nimport { dense } from "./dense";\n',
    });
    expect(browserSafeFindings(root)).toEqual([]);
  });

  test.each([
    ['import { x } from "../calls/answers";\n', "imports ../calls/answers, which the browser-safe set does not allow"],
    ['import { Call } from "../calls/types";\n', "imports a value from ../calls/types; it takes types, and only types"],
    ['import { readFileSync } from "node:fs";\n', "imports node:fs, a runtime built-in"],
    ['import { validateManifest } from "@libredb/provider-sdk/manifest";\n', "imports @libredb/provider-sdk/manifest"],
    ["const m = await import(name);\n", "loads a module whose name is not a plain string"],
    ["// as Zilliz Cloud serves it\n", "names the engine Zilliz"],
    ["const isWombatVector = true;\n", "names the engine Wombat"],
    ['import { x } from "@libredb/provider-sdk/calls";\n', "imports @libredb/provider-sdk/calls, which the"],
  ])("a planted %p fails by name", (text, finding) => {
    const root = plantedTree({ "sdk/src/vector/sparse.ts": text });
    const findings = browserSafeFindings(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toStartWith("sdk/src/vector/sparse.ts ");
    expect(findings[0]).toContain(finding);
  });
});
