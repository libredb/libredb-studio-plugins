/**
 * What keeps the login in one place and every statement behind the read-only gate, read from the package's own source:
 * one module sends requests, one starts a statement, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { OPERATIONS } from "../../src/operations";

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
    expect(MODULES).toContain("operations.ts");
    expect(MODULES.length).toBeGreaterThan(10);
  });

  test("imports its own files, its manifest and the SDK alone", () => {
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
    expect(holding(/\.request\(/)).toEqual(["client.ts"]);
  });

  test("the published record takes no other address in the place of the one a connection names", () => {
    expect(code("index.ts")).toContain("dremioProviderImpl()");
    expect(holding(/dremioProviderImpl\(/)).toEqual(["index.ts", "provider.ts"]);
    expect(holding(/scheme: /)).toEqual(["connection-options.ts"]);
  });

  test("one module starts a statement, and only behind the gate", () => {
    expect(holding(/operation: "start"/)).toEqual(["statement.ts"]);
    expect(holding(/\brunToEnd\(/)).toEqual(["execute.ts", "statement.ts"]);
    expect(holding(/\brefuseWrite\(/)).toEqual(["execute.ts", "read-only.ts"]);
    expect(holding(/\brunStatement\(/)).toEqual(["execute.ts", "provider.ts"]);
  });

  test("the password reaches the login alone, and a token the client", () => {
    expect(holding(/signIn\.password/)).toEqual(["connection-options.ts", "sign-in.ts"]);
    expect(holding(/Bearer /)).toEqual(["client.ts"]);
  });

  test("beside a login, its end, a start and a stop every request reads", () => {
    const others = Object.entries(OPERATIONS).filter(([, { method }]) => method !== "GET");
    expect(others.map(([name]) => name)).toEqual(["login", "logout", "start", "cancel"]);
  });
});
