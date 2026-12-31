/**
 * The package's seam guard: who may import the driver, who may name a call that changes something, and that no
 * module reaches the network but through the SDK.
 *
 * Each list is held exactly, so a new importer fails by name and so does a listed file that stopped importing. Among
 * the modules of src/, the driver has one door: only src/wire.ts imports the client and the decoder of results as
 * values, and only src/provider.ts reaches src/wire.ts, by a literal `import("./wire")`, so importing the package's
 * entry loads no gRPC code.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import ts from "@typescript/typescript6";

const PACKAGE = join(import.meta.dir, "..", "..");
const CLIENT = "src/client.ts";
const DECODER = "src/part-decoder.ts";
const WIRE = "src/wire.ts";
const CREDENTIALS = "src/google-credentials.ts";

/** Importers by module, over every source file of the package. */
const IMPORTERS: Readonly<Record<string, readonly string[]>> = {
  "@grpc/grpc-js": [
    CLIENT,
    "src/status-details.ts",
    "tests/helpers/fake-spanner.ts",
    "tests/integration/tls.test.ts",
    "tests/unit/refusals.test.ts",
  ],
  "@grpc/proto-loader": [
    "scripts/generate-spanner-descriptor.mjs",
    CLIENT,
    "src/proto/descriptor.ts",
    "tests/helpers/fake-spanner.ts",
    "tests/unit/descriptor.test.ts",
  ],
  "@libredb/provider-sdk/grpc": [CLIENT],
  protobufjs: ["scripts/generate-spanner-descriptor.mjs", DECODER, "src/status-details.ts"],
};

interface Reference {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly dynamic: boolean;
}

interface Source {
  readonly path: string;
  readonly references: readonly Reference[];
  readonly strings: readonly string[];
}

function read(path: string, text: string): Source {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const references: Reference[] = [];
  const strings: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      const typeOnly = ts.isExportDeclaration(node) ? node.isTypeOnly : clause?.isTypeOnly === true;
      references.push({ specifier: (node.moduleSpecifier as ts.StringLiteral).text, typeOnly, dynamic: false });
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      const specifier = argument !== undefined && ts.isStringLiteral(argument) ? argument.text : "(computed)";
      references.push({ specifier, typeOnly: false, dynamic: true });
    }
    if (ts.isStringLiteralLike(node)) strings.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { path, references, strings };
}

const files = readdirSync(PACKAGE, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.m?ts$|\.mjs$/.test(entry.name))
  .map((entry) => relative(PACKAGE, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .filter((path) => !path.startsWith("node_modules/"))
  .map((path) => read(path, readFileSync(join(PACKAGE, path), "utf8")));
const sources = files.filter(({ path }) => path.startsWith("src/"));

/** The package's module a relative specifier names. */
function target(from: string, specifier: string): string | undefined {
  return specifier.startsWith(".") ? `${posix.join(posix.dirname(from), specifier)}.ts` : undefined;
}

/** What breaks the door's rule among the modules of src/. */
function doorFindings(modules: readonly Source[]): string[] {
  const found: string[] = [];
  for (const { path, references } of modules) {
    for (const { specifier, typeOnly, dynamic } of references) {
      const module = target(path, specifier);
      if (specifier === "(computed)") found.push(`${path} imports a computed name`);
      if ((module === CLIENT || module === DECODER) && !typeOnly && path !== WIRE && path !== CLIENT) {
        found.push(`${path} imports ${module} as a value`);
      }
      if (module === WIRE && !(dynamic && path === "src/provider.ts")) found.push(`${path} imports ${WIRE}`);
    }
  }
  return found;
}

describe("the driver's importers", () => {
  test.each(Object.entries(IMPORTERS))("%s is imported by the listed files alone", (module, listed) => {
    const found = files
      .filter(({ path, references }) =>
        references.some(({ specifier }) => specifier === module || specifier.startsWith(`${module}/`)),
      )
      .map(({ path }) => path);
    expect(found.sort()).toEqual([...listed].sort());
  });

  test("the driver's side has one door, reached by the record's literal import", () => {
    expect(doorFindings(sources)).toEqual([]);
    const provider = sources.find(({ path }) => path === "src/provider.ts");
    expect(provider?.references.filter(({ dynamic }) => dynamic).map(({ specifier }) => specifier)).toEqual(["./wire"]);
  });

  test("a second door, a static import of it and a computed import are each found", () => {
    const planted = (text: string) => doorFindings([read("src/rows.ts", text)]);
    expect(planted('import { openSpannerClient } from "./client";')).toEqual([
      "src/rows.ts imports src/client.ts as a value",
    ]);
    expect(planted('import type { SpannerClient } from "./client";')).toEqual([]);
    expect(planted('import "./wire";')).toEqual(["src/rows.ts imports src/wire.ts"]);
    expect(planted("await import(name);")).toEqual(["src/rows.ts imports a computed name"]);
  });
});

/** The modules that hold `text` as a string. */
const naming = (text: string): string[] =>
  sources
    .filter(({ path, strings }) => path !== "src/proto/descriptor.ts" && strings.includes(text))
    .map(({ path }) => path)
    .toSorted();

describe("what a module may reach", () => {
  test("the package imports its own files, the SDK, the driver and two functions of node:crypto alone", () => {
    const foreign = sources.flatMap(({ path, references }) =>
      references
        .filter(({ specifier }) => !specifier.startsWith("./") && !specifier.startsWith("@libredb/provider-sdk/"))
        .map(({ specifier }) => `${path} ${specifier}`),
    );
    expect(foreign.sort()).toEqual([
      "src/client.ts @grpc/grpc-js",
      "src/client.ts @grpc/proto-loader",
      "src/ddl.ts node:crypto",
      "src/google-token-source.ts node:crypto",
      "src/index.ts ../libredb-provider.json",
      "src/part-decoder.ts protobufjs/minimal.js",
      "src/proto/descriptor.ts @grpc/proto-loader",
      "src/status-details.ts @grpc/grpc-js",
      "src/status-details.ts protobufjs/minimal.js",
    ]);
  });

  test("each call that changes something is named by its own lane, and by the client only as one that goes out once", () => {
    expect(naming("Commit")).toEqual([CLIENT, "src/write.ts"]);
    expect(naming("BeginTransaction")).toEqual(["src/write.ts"]);
    expect(naming("UpdateDatabaseDdl")).toEqual([CLIENT, "src/ddl.ts"]);
  });

  test("Google's two addresses are each named by one module, and no other address is dialled", () => {
    expect(naming("spanner.googleapis.com")).toEqual([CLIENT]);
    expect(naming("https://oauth2.googleapis.com/token")).toEqual([CREDENTIALS]);
    const others = sources
      .filter(({ path }) => path !== "src/proto/descriptor.ts" && path !== CREDENTIALS && path !== CLIENT)
      .flatMap(({ path, strings }) =>
        strings.filter((text) => /https?:|\.com\b/.test(text)).map((text) => [path, text]),
      );
    // The names of the two rights a token is asked for.
    expect(others).toEqual([
      ["src/google-token-source.ts", expect.stringMatching(/^https:\/\/www\.googleapis\.com\/auth\//)],
    ]);
  });
});
