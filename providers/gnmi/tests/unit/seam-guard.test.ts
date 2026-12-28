/**
 * The package's seam guard: who may import the driver, and that nothing in the package can ask a target to write.
 *
 * Each list is held exactly, so a new importer fails by name and so does a listed file that stopped importing. Among
 * the modules of src/, the driver has one door: only src/wire.ts imports the client and the connection reader as
 * values, and only src/provider.ts reaches src/wire.ts, by a literal `import("./wire")`, so importing the package's
 * entry loads no gRPC code.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import ts from "@typescript/typescript6";
import { allowlistedServices, GNMI_CALLS } from "../../src/grpc-client";

const PACKAGE = join(import.meta.dir, "..", "..");
const CLIENT = "src/grpc-client.ts";
const OPTIONS = "src/connection-options.ts";
const WIRE = "src/wire.ts";

/** Importers by module, over every source file of the package. */
const IMPORTERS: Readonly<Record<string, readonly string[]>> = {
  "@grpc/grpc-js": [
    "tests/helpers/fake-target.ts",
    "tests/helpers/raw-target.ts",
    "tests/integration/node-runtime.test.ts",
    "tests/live/gnmi-capture.ts",
    "tests/unit/tls.test.ts",
  ],
  "@grpc/proto-loader": [
    "scripts/generate-gnmi-descriptor.mjs",
    CLIENT,
    "src/proto/descriptor.ts",
    "tests/unit/descriptor.test.ts",
  ],
  "@libredb/provider-sdk/grpc": [OPTIONS, CLIENT],
  protobufjs: ["scripts/generate-gnmi-descriptor.mjs"],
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

const sources = readdirSync(PACKAGE, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.m?ts$|\.mjs$/.test(entry.name))
  .map((entry) => relative(PACKAGE, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .filter((path) => !path.startsWith("node_modules/"))
  .map((path) => read(path, readFileSync(join(PACKAGE, path), "utf8")));

/** The package's module a relative specifier names. */
function target(from: string, specifier: string): string | undefined {
  return specifier.startsWith(".") ? `${posix.join(posix.dirname(from), specifier)}.ts` : undefined;
}

/** What breaks the door's rule among the modules of src/. */
function doorFindings(files: readonly Source[]): string[] {
  const found: string[] = [];
  for (const { path, references } of files.filter((file) => file.path.startsWith("src/"))) {
    for (const { specifier, typeOnly, dynamic } of references) {
      const module = target(path, specifier);
      if (specifier === "(computed)") found.push(`${path} imports a computed name`);
      if ((module === CLIENT || module === OPTIONS) && !typeOnly && path !== WIRE) {
        found.push(`${path} imports ${module} as a value`);
      }
      if (module === WIRE && !(dynamic && path === "src/provider.ts")) found.push(`${path} imports ${WIRE}`);
    }
  }
  return found;
}

describe("the driver's importers", () => {
  test.each(Object.entries(IMPORTERS))("%s is imported by the listed files alone", (module, listed) => {
    const found = sources
      .filter(({ path, references }) =>
        references.some(
          ({ specifier }) =>
            (specifier === module || specifier.startsWith(`${module}/`)) &&
            // The SDK's gRPC entry loads grpc-js for the package's modules; a test may use it freely.
            (module !== "@libredb/provider-sdk/grpc" || path.startsWith("src/")),
        ),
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
    expect(planted('import { createGnmiClient } from "./grpc-client";')).toEqual([
      "src/rows.ts imports src/grpc-client.ts as a value",
    ]);
    expect(planted('import type { GnmiClient } from "./grpc-client";')).toEqual([]);
    expect(planted('import "./wire";')).toEqual(["src/rows.ts imports src/wire.ts"]);
    expect(planted("await import(name);")).toEqual(["src/rows.ts imports a computed name"]);
  });
});

describe("the client only reads", () => {
  test("the service handed to the channel holds Capabilities, Get and Subscribe", () => {
    expect(GNMI_CALLS).toEqual(["Capabilities", "Get", "Subscribe"]);
    const paths = Object.values(allowlistedServices()).map((method) => method.path);
    expect(paths).toEqual(["/gnmi.gNMI/Capabilities", "/gnmi.gNMI/Get", "/gnmi.gNMI/Subscribe"]);
  });

  test("the client names no write and no lasting mode", () => {
    const client = sources.find(({ path }) => path === CLIENT);
    for (const word of ["Set", "STREAM", "POLL", "SetRequest"]) expect(client?.strings).not.toContain(word);
    expect(client?.strings.filter((text) => text === "ONCE")).toHaveLength(1);
  });
});
