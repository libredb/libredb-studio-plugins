/**
 * What keeps every statement behind the gate, read from the package's own source: one module sends requests, one runs
 * the editor's text and does so behind the gate, one ends a statement, and no module reaches a socket, an HTTP client
 * or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** A module's text without its comments, so prose that names a rule is never read as code. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

/** Every specifier a text imports, statically, for its side effects or at run time. */
function specifiers(text: string): string[] {
  const forms = [
    /^(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^import\s*["']([^"']+)["']/gm,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']/g,
  ];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

function holding(pattern: RegExp): string[] {
  return MODULES.filter((module) => pattern.test(code(module)));
}

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("read-only.ts");
    expect(MODULES.length).toBeGreaterThan(10);
  });

  test("imports its own files, its manifest and the SDK", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(holding(/\boperation: "/)).toEqual(["client.ts"]);
  });

  test("the client knows one address and six operations, and none of the server's others", () => {
    const client = code("client.ts");
    expect([...client.matchAll(/"(\/[^"]*)"/g)].map(([, path]) => path)).toEqual(["/"]);
    const operations = new Set([...client.matchAll(/operation: "([^"]*)"/g)].map(([, operation]) => operation));
    expect([...operations].toSorted()).toEqual([
      ...["describe_all", "describe_table", "registration_info", "sql", "system_information", "user_info"],
    ]);
    // None is put together from parts.
    expect(client.match(/\boperation:/g)).toHaveLength(9);
  });

  test("one module makes a statement, and one runs the editor's, each behind the gate", () => {
    expect(holding(/\bas Statement\b/)).toEqual(["texts.ts"]);
    expect(holding(/\breadText\(/)).toEqual(["execute.ts", "texts.ts"]);
    const run = code("execute.ts");
    expect(run.match(/\breadText\(/g)).toHaveLength(1);
    const order = [
      "readText(",
      "verdictOf(",
      "  refuseWrite(",
      "return { reading",
      "readRole(",
      "= prepared(",
      "client.send(",
    ];
    const places = order.map((step) => run.indexOf(step));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((left, right) => left - right));
  });
});
