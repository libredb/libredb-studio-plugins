/**
 * One module of the package speaks gRPC. Every source file, script and test of the package is read, and each list below
 * is held exactly: who imports grpc-js, proto-loader, protobufjs, the SDK's gRPC entry, the descriptor and its
 * generator. Among the modules of src/, the driver's side has one door, `wire.ts`, which only the record opens, by a
 * literal `import()`. The rules are proven on planted files too.
 *
 * The guard reads syntax: a module name computed at run time is itself a finding in src/.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@typescript/typescript6";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const CLIENT = "src/grpc-client.ts";
const CONNECTION = "src/connection-options.ts";
const DESCRIPTOR = "src/proto/descriptor.ts";
const GENERATOR = "scripts/generate-chirpstack-descriptor.mjs";
const DESCRIPTOR_TEST = "tests/unit/descriptor.test.ts";
const API = "tests/helpers/api.ts";
const FAKE_SERVER = "tests/helpers/fake-server.ts";
const FIXTURE_CLIENT = "tests/live/fixture-client.ts";

/** Who may name each module, by the pattern its specifier matches. */
const IMPORTERS: readonly { readonly module: RegExp; readonly files: readonly string[] }[] = [
  { module: /^@grpc\/grpc-js(\/|$)/, files: [API, FAKE_SERVER, FIXTURE_CLIENT, "tests/integration/tls.test.ts"] },
  {
    module: /^@grpc\/proto-loader(\/|$)/,
    files: [GENERATOR, CLIENT, DESCRIPTOR, API, DESCRIPTOR_TEST],
  },
  { module: /^protobufjs(\/|$)/, files: [GENERATOR] },
  { module: /^@libredb\/provider-sdk\/grpc$/, files: [CLIENT, CONNECTION] },
  { module: /(^|\/)proto\/descriptor(\.ts)?$/, files: [CLIENT, DESCRIPTOR_TEST] },
  { module: /generate-chirpstack-descriptor/, files: [DESCRIPTOR_TEST] },
];

interface Reference {
  readonly specifier: string;
  readonly form: "static" | "import()";
  readonly typeOnly: boolean;
}

function isTypeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) return node.isTypeOnly;
  const clause = node.importClause;
  if (clause === undefined || clause.name !== undefined) return clause?.isTypeOnly ?? false;
  const named = clause.namedBindings;
  return (
    clause.isTypeOnly ||
    (named !== undefined && ts.isNamedImports(named) && named.elements.every((element) => element.isTypeOnly))
  );
}

/** Every module a text names, a computed name as "". */
function references(file: string, text: string): Reference[] {
  const found: Reference[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      found.push({ specifier: node.moduleSpecifier.text, form: "static", typeOnly: isTypeOnly(node) });
    if (ts.isCallExpression(node)) {
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (dynamic || (ts.isIdentifier(node.expression) && node.expression.text === "require")) {
        const [name] = node.arguments;
        const specifier = name !== undefined && ts.isStringLiteral(name) ? name.text : "";
        found.push({ specifier, form: dynamic ? "import()" : "static", typeOnly: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return found;
}

type Files = ReadonlyMap<string, readonly Reference[]>;

const REAL: Files = new Map(
  ["src", "scripts", "tests"].flatMap((root) =>
    readdirSync(path.join(PACKAGE, root), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.m?ts$|\.mjs$/.test(entry.name))
      .map((entry) => path.relative(PACKAGE, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .map((file) => [file, references(file, readFileSync(path.join(PACKAGE, file), "utf8"))] as const),
  ),
);
const planted = (file: string, text: string): Files => new Map([...REAL, [file, references(file, text)]]);

function importerFindings(files: Files): string[] {
  return IMPORTERS.flatMap(({ module, files: allowed }) => {
    const importing = [...files]
      .filter(([, named]) => named.some(({ specifier }) => module.test(specifier)))
      .map(([file]) => file);
    return [
      ...importing.filter((file) => !allowed.includes(file)).map((file) => `${file} may not import ${module.source}`),
      ...allowed
        .filter((file) => !importing.includes(file))
        .map((file) => `${file} no longer imports ${module.source}`),
    ];
  });
}

function doorFindings(files: Files): string[] {
  return [...files]
    .filter(([file]) => file.startsWith("src/"))
    .flatMap(([file, named]) =>
      named.flatMap(({ specifier, form, typeOnly }) => {
        if (specifier === "") return [`${file} names a module that is not a literal`];
        const target = path.posix.join(path.posix.dirname(file), `${specifier}.ts`);
        const inside = [CLIENT, CONNECTION, "src/wire.ts"].includes(file);
        if ([CLIENT, CONNECTION].includes(target) && !typeOnly && !inside) return [`${file} loads ${target}`];
        if (target === "src/wire.ts" && !(file === "src/provider.ts" && form === "import()"))
          return [`${file} opens the wire`];
        return [];
      }),
    );
}

describe("the gRPC seam", () => {
  test("each gRPC module is imported by the files named for it and no other", () => {
    expect(importerFindings(REAL)).toEqual([]);
  });

  test("the driver's side is loaded through the wire alone, and the wire by the record alone", () => {
    expect(doorFindings(REAL)).toEqual([]);
    expect(REAL.get("src/provider.ts")?.filter(({ specifier }) => specifier === "./wire")).toEqual([
      { specifier: "./wire", form: "import()", typeOnly: false },
    ]);
  });

  test("a stray importer fails by name", () => {
    expect(importerFindings(planted("src/read.ts", 'import { Client } from "@grpc/grpc-js";'))).toEqual([
      "src/read.ts may not import ^@grpc\\/grpc-js(\\/|$)",
    ]);
    expect(
      importerFindings(planted("src/read.ts", 'export { grpcTarget } from "@libredb/provider-sdk/grpc";')),
    ).toHaveLength(1);
    expect(importerFindings(planted("src/read.ts", 'const d = require("./proto/descriptor");'))).toHaveLength(1);
    expect(doorFindings(planted("src/read.ts", 'import { openClient } from "./grpc-client";'))).toEqual([
      "src/read.ts loads src/grpc-client.ts",
    ]);
    expect(doorFindings(planted("src/read.ts", 'import type { ReadCall } from "./grpc-client";'))).toEqual([]);
    expect(doorFindings(planted("src/read.ts", 'import("./wire");'))).toEqual(["src/read.ts opens the wire"]);
    expect(doorFindings(planted("src/provider.ts", 'import { openClient } from "./wire";'))).toEqual([
      "src/provider.ts opens the wire",
    ]);
    expect(doorFindings(planted("src/read.ts", "import(name);"))).toEqual([
      "src/read.ts names a module that is not a literal",
    ]);
  });
});
