/**
 * Every provider package pins, in its own tests, how its build treats the SDK's published form.
 *
 * In this repository a package's build reads the SDK from the workspace, `sdk/src/...`, under no `node_modules`; a
 * build outside it reads the SDK's published package, `node_modules/@libredb/provider-sdk/dist/...`. Each package's
 * notices.mjs exports `isSdkInput`, which admits that path alone, and its build modules' checks of `node_modules`
 * inputs (the entry-closure check, the dependency check, the SDK gRPC guard) and its notices use it. The behaviour is
 * held in each package's `tests/unit/sdk-published-form.test.ts`, which travels with the package.
 *
 * So this rule is structural and holds that no package, a new one included, leaves the pin out: each provider
 * package's notices.mjs exports a function `isSdkInput`; its `tests/unit/sdk-published-form.test.ts` exists and
 * imports `isSdkInput` and `renderNotices` from `../../notices.mjs` and, from `../../build-steps.mjs`, each of
 * `refuseEntryClosure` and `refuseDependencies` that build-steps.mjs exports; and when build-steps.mjs declares a
 * top-level `SDK_GRPC`, the test holds a string literal of the published gRPC entry's path and one of the workspace gRPC
 * entry's path, and every package's `SDK_GRPC` is the same pattern, compared as source text. Every package's
 * `isSdkInput` is the same function, compared as the source text of its declaration. The modules are read as
 * text and parsed by the TypeScript compiler, never imported, as provider-package-builds.test.ts reads them. Planted
 * packages live in a planted root under the system's temporary directory, never under the repository's providers/.
 * Ported from libredb-studio's tests/unit/provider-sdk-published-form.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@typescript/typescript6";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot } from "../helpers/planted-root";

/** A package's test of the SDK's published form, relative to the package's directory. */
const PIN_FILE = "tests/unit/sdk-published-form.test.ts";

/** The checks of build-steps.mjs that judge `node_modules` inputs, each pinned when build-steps.mjs exports it. */
const CHECKS = ["refuseEntryClosure", "refuseDependencies"] as const;

/** The path prefix of the published SDK's gRPC entry, which a package's `SDK_GRPC` guard must refuse. */
const PUBLISHED_GRPC = "node_modules/@libredb/provider-sdk/dist/grpc/";

/** The path prefix of the workspace SDK's gRPC entry, as a package's build reads it, which `SDK_GRPC` must refuse too. */
const WORKSPACE_GRPC = "../../sdk/src/grpc/";

function parse(file: string, text: string, kind: ts.ScriptKind): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function isExported(statement: ts.Statement): boolean {
  return (
    ts.canHaveModifiers(statement) &&
    (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  );
}

/** The names of the functions `source` declares with `export function`. */
function exportedFunctions(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && isExported(statement)) {
      names.add(statement.name.text);
    }
  }
  return names;
}

/** Whether `source` declares a top-level variable `name`. */
function declaresVariable(source: ts.SourceFile, name: string): boolean {
  return source.statements.some(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
      ),
  );
}

/** The names `source` imports by name from `specifier`. */
function namedImports(source: ts.SourceFile, specifier: string): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== specifier) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) names.add((element.propertyName ?? element.name).text);
  }
  return names;
}

/** The source text of the initializer of the top-level variable `name` that `source` declares, or undefined. */
function variableInitializer(source: ts.SourceFile, name: string): string | undefined {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        return declaration.initializer?.getText(source);
      }
    }
  }
  return undefined;
}

/** Whether `source` holds a string literal, plain or a template without substitutions, starting with `prefix`. */
function holdsLiteralStarting(source: ts.SourceFile, prefix: string): boolean {
  const pending: ts.Node[] = [source];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.startsWith(prefix)) {
      return true;
    }
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return false;
}

/** The findings of one provider package at `directory` under `root`. */
function packageFindings(root: string, directory: string): string[] {
  const read = (file: string): string | undefined => {
    const absolute = path.join(root, directory, file);
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
  };
  const findings: string[] = [];
  const notices = read("notices.mjs");
  const buildSteps = read("build-steps.mjs");
  const pin = read(PIN_FILE);
  if (notices === undefined) findings.push(`${directory} has no notices.mjs`);
  else if (!exportedFunctions(parse("notices.mjs", notices, ts.ScriptKind.JS)).has("isSdkInput")) {
    findings.push(`${directory}/notices.mjs exports no function isSdkInput`);
  }
  if (buildSteps === undefined) findings.push(`${directory} has no build-steps.mjs`);
  if (pin === undefined) {
    findings.push(`${directory} has no ${PIN_FILE}`);
    return findings;
  }
  const pinSource = parse(PIN_FILE, pin, ts.ScriptKind.TS);
  const fromNotices = namedImports(pinSource, "../../notices.mjs");
  for (const name of ["isSdkInput", "renderNotices"]) {
    if (!fromNotices.has(name)) findings.push(`${directory}/${PIN_FILE} does not import ${name} from notices.mjs`);
  }
  if (buildSteps === undefined) return findings;
  const stepsSource = parse("build-steps.mjs", buildSteps, ts.ScriptKind.JS);
  const exported = exportedFunctions(stepsSource);
  const fromSteps = namedImports(pinSource, "../../build-steps.mjs");
  for (const check of CHECKS) {
    if (exported.has(check) && !fromSteps.has(check)) {
      findings.push(`${directory}/${PIN_FILE} does not import ${check}, which build-steps.mjs exports`);
    }
  }
  if (declaresVariable(stepsSource, "SDK_GRPC")) {
    for (const prefix of [PUBLISHED_GRPC, WORKSPACE_GRPC]) {
      if (!holdsLiteralStarting(pinSource, prefix)) {
        findings.push(
          `${directory}/${PIN_FILE} names no input under ${prefix}, which build-steps.mjs's SDK_GRPC must refuse`,
        );
      }
    }
  }
  return findings;
}

/**
 * The findings of the packages whose build-steps.mjs declares `SDK_GRPC` with another pattern than the first such
 * package in package order: every copy refuses the same paths, so a copy that drifts is named beside the first.
 */
function grpcPatternFindings(root: string): string[] {
  const patterns = providerPackageDirectories(root).flatMap((directory) => {
    const file = path.join(root, directory, "build-steps.mjs");
    if (!existsSync(file)) return [];
    const pattern = variableInitializer(
      parse("build-steps.mjs", readFileSync(file, "utf8"), ts.ScriptKind.JS),
      "SDK_GRPC",
    );
    return pattern === undefined ? [] : [{ directory, pattern }];
  });
  const [reference] = patterns;
  return patterns
    .filter(({ pattern }) => pattern !== reference.pattern)
    .map(
      ({ directory, pattern }) =>
        `${directory}/build-steps.mjs's SDK_GRPC is ${pattern}, where ${reference.directory}/build-steps.mjs's is ${reference.pattern}: every copy is the same pattern`,
    );
}

/** The source text of the function `name` that `source` declares with `export function`, its doc comment aside. */
function exportedFunctionText(source: ts.SourceFile, name: string): string | undefined {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && isExported(statement)) {
      return statement.getText(source);
    }
  }
  return undefined;
}

/**
 * The findings of the packages whose notices.mjs exports an `isSdkInput` other than the first such package's in
 * package order, compared as source text: the copies decide alike which inputs are the SDK's only while they are the
 * same function, and a text comparison fails on any edit to one copy, where a comparison of answers over fixed inputs
 * would miss a drift those inputs do not reach.
 */
function sdkInputFindings(root: string): string[] {
  const copies = providerPackageDirectories(root).flatMap((directory) => {
    const file = path.join(root, directory, "notices.mjs");
    if (!existsSync(file)) return [];
    const text = exportedFunctionText(parse("notices.mjs", readFileSync(file, "utf8"), ts.ScriptKind.JS), "isSdkInput");
    return text === undefined ? [] : [{ directory, text }];
  });
  const [reference] = copies;
  return copies
    .filter(({ text }) => text !== reference.text)
    .map(
      ({ directory }) =>
        `${directory}/notices.mjs's isSdkInput differs from ${reference.directory}/notices.mjs's: every copy is the same function`,
    );
}

/** Every finding of the rule over the provider packages under `root`, in package order. */
function publishedFormFindings(root: string): string[] {
  return [
    ...providerPackageDirectories(root).flatMap((directory) => packageFindings(root, directory)),
    ...grpcPatternFindings(root),
    ...sdkInputFindings(root),
  ];
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) removePlantedRoot(root);
});

/** The files of one planted provider package `name`, each given file relative to the package's directory. */
type PlantedPackage = Readonly<Record<string, string>>;

function planted(packages: Readonly<Record<string, PlantedPackage>>): string {
  const files: Record<string, string> = {};
  for (const [name, packageFiles] of Object.entries(packages)) {
    files[`providers/${name}/package.json`] = `${JSON.stringify({ name: `@libredb/${name}`, private: true })}\n`;
    for (const [file, text] of Object.entries(packageFiles)) files[`providers/${name}/${file}`] = text;
  }
  const root = plantedRoot({ copy: [], workspaces: false, files, linkNodeModules: false });
  roots.push(root);
  return root;
}

const NOTICES =
  "export function isSdkInput(input) {\n  return input.length > 0;\n}\nexport function renderNotices() {}\n";
const STEPS_BOTH =
  "export function refuseEntryClosure(metafile, entryOutput) {}\nexport function refuseDependencies(metafile) {}\n";
const PIN_BOTH =
  'import { refuseDependencies, refuseEntryClosure } from "../../build-steps.mjs";\n' +
  'import { isSdkInput, renderNotices } from "../../notices.mjs";\n';

describe("the SDK's published form in every provider package", () => {
  test("every provider package pins the SDK's published form for each check its build modules export", () => {
    expect(providerPackageDirectories(REPOSITORY_ROOT).length).toBeGreaterThan(0);
    expect(publishedFormFindings(REPOSITORY_ROOT)).toEqual([]);
  });

  test("a package with the pin for each check it exports passes", () => {
    const root = planted({
      valid: { "notices.mjs": NOTICES, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
      plain: {
        "notices.mjs": NOTICES,
        "build-steps.mjs": "export function buildPackage() {}\n",
        [PIN_FILE]: 'import { isSdkInput, renderNotices } from "../../notices.mjs";\n',
      },
    });
    expect(publishedFormFindings(root)).toEqual([]);
  });

  test("a package without the pin file is refused, naming the package and the file", () => {
    const root = planted({ unpinned: { "notices.mjs": NOTICES, "build-steps.mjs": STEPS_BOTH } });
    expect(publishedFormFindings(root)).toEqual([`providers/unpinned has no ${PIN_FILE}`]);
  });

  test("a pin that leaves out a check its build-steps.mjs exports, or a notices import, is refused naming each", () => {
    const root = planted({
      partial: {
        "notices.mjs": NOTICES,
        "build-steps.mjs": STEPS_BOTH,
        [PIN_FILE]:
          'import { refuseDependencies } from "../../build-steps.mjs";\nimport { isSdkInput } from "../../notices.mjs";\n',
      },
    });
    expect(publishedFormFindings(root)).toEqual([
      `providers/partial/${PIN_FILE} does not import renderNotices from notices.mjs`,
      `providers/partial/${PIN_FILE} does not import refuseEntryClosure, which build-steps.mjs exports`,
    ]);
  });

  test("a package whose build-steps.mjs declares SDK_GRPC and whose pin names no published gRPC input is refused", () => {
    const grpcSteps = `${STEPS_BOTH}const SDK_GRPC = /grpc/;\n`;
    const root = planted({
      grpc: { "notices.mjs": NOTICES, "build-steps.mjs": grpcSteps, [PIN_FILE]: PIN_BOTH },
      "grpc-pinned": {
        "notices.mjs": NOTICES,
        "build-steps.mjs": grpcSteps,
        [PIN_FILE]: `${PIN_BOTH}const GRPC = ["${PUBLISHED_GRPC}index.js", "${WORKSPACE_GRPC}channel.ts"];\n`,
      },
    });
    expect(publishedFormFindings(root)).toEqual([
      `providers/grpc/${PIN_FILE} names no input under ${PUBLISHED_GRPC}, which build-steps.mjs's SDK_GRPC must refuse`,
      `providers/grpc/${PIN_FILE} names no input under ${WORKSPACE_GRPC}, which build-steps.mjs's SDK_GRPC must refuse`,
    ]);
  });

  test("a package whose build-steps.mjs declares SDK_GRPC and whose pin names no workspace gRPC input is refused", () => {
    const grpcSteps = `${STEPS_BOTH}const SDK_GRPC = /grpc/;\n`;
    const root = planted({
      "grpc-published": {
        "notices.mjs": NOTICES,
        "build-steps.mjs": grpcSteps,
        [PIN_FILE]: `${PIN_BOTH}const GRPC = "${PUBLISHED_GRPC}index.js";\n`,
      },
    });
    expect(publishedFormFindings(root)).toEqual([
      `providers/grpc-published/${PIN_FILE} names no input under ${WORKSPACE_GRPC}, which build-steps.mjs's SDK_GRPC must refuse`,
    ]);
  });

  test("a package whose SDK_GRPC differs from the first package's is refused, naming both patterns", () => {
    const pin = `${PIN_BOTH}const GRPC = ["${PUBLISHED_GRPC}index.js", "${WORKSPACE_GRPC}channel.ts"];\n`;
    const root = planted({
      "a-grpc": {
        "notices.mjs": NOTICES,
        "build-steps.mjs": `${STEPS_BOTH}const SDK_GRPC = /grpc/;\n`,
        [PIN_FILE]: pin,
      },
      "b-grpc": {
        "notices.mjs": NOTICES,
        "build-steps.mjs": `${STEPS_BOTH}const SDK_GRPC = /grpc/;\n`,
        [PIN_FILE]: pin,
      },
      "c-grpc": {
        "notices.mjs": NOTICES,
        "build-steps.mjs": `${STEPS_BOTH}const SDK_GRPC = /grpc\\//;\n`,
        [PIN_FILE]: pin,
      },
    });
    expect(publishedFormFindings(root)).toEqual([
      "providers/c-grpc/build-steps.mjs's SDK_GRPC is /grpc\\//, where providers/a-grpc/build-steps.mjs's is /grpc/: every copy is the same pattern",
    ]);
  });

  test("a package whose notices.mjs exports no isSdkInput function is refused", () => {
    const root = planted({
      local: {
        "notices.mjs":
          "function isSdkInput(input) {\n  return input.length > 0;\n}\nexport function renderNotices() {}\n",
        "build-steps.mjs": STEPS_BOTH,
        [PIN_FILE]: PIN_BOTH,
      },
    });
    expect(publishedFormFindings(root)).toEqual(["providers/local/notices.mjs exports no function isSdkInput"]);
  });

  test("a package whose isSdkInput differs from the first package's is refused, naming both", () => {
    const drifted = NOTICES.replace("input.length > 0", "input.length >= 0");
    const root = planted({
      "a-notices": { "notices.mjs": NOTICES, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
      "b-notices": { "notices.mjs": NOTICES, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
      "c-notices": { "notices.mjs": drifted, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
    });
    expect(publishedFormFindings(root)).toEqual([
      "providers/c-notices/notices.mjs's isSdkInput differs from providers/a-notices/notices.mjs's: every copy is the same function",
    ]);
  });

  test("a package whose isSdkInput differs only in its doc comment passes", () => {
    const commented = `/** The SDK's published form. */\n${NOTICES}`;
    const root = planted({
      "a-notices": { "notices.mjs": NOTICES, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
      "b-notices": { "notices.mjs": commented, "build-steps.mjs": STEPS_BOTH, [PIN_FILE]: PIN_BOTH },
    });
    expect(publishedFormFindings(root)).toEqual([]);
  });
});
