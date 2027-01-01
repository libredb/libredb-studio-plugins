/**
 * What keeps every request behind the closed table, read from the package's own source: one module sends requests, one
 * writes an address, and no module reaches a socket, an HTTP client or another package.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { AZURE_REQUESTS } from "../../src/requests";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** A module's text without its comments, so prose that names a rule is never read as code. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

/** Every module a text imports, statically or not. */
function specifiers(text: string): string[] {
  const forms = [/\bfrom\s+["']([^"']+)["']/g, /\bimport\s+["']([^"']+)["']/g, /\bimport\(\s*["']([^"']+)["']/g];
  return forms.flatMap((form) => [...text.matchAll(form)].map((match) => match[1] as string));
}

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("client.ts");
    expect(MODULES).toContain("requests.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest, the SDK and Node's hashes alone", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          each !== "node:crypto" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("the client alone talks to the account, and the token's module to Microsoft Entra ID", () => {
    expect(holding(/createByteTransport/)).toEqual(["client.ts"]);
    expect(holding(/createTextTransport/)).toEqual(["client.ts", "token.ts"]);
    expect(holding(/createBinaryTransport/)).toEqual([]);
    expect(holding(/\.request\(/)).toEqual(["client.ts", "token.ts"]);
    expect(holding(/\btargetOf\(/)).toEqual(["client.ts", "requests.ts"]);
  });

  test("no module holds a method that writes but the one that asks for a token", () => {
    expect(holding(/["'`](?:POST)["'`]/)).toEqual(["token.ts"]);
    expect(holding(/["'`](?:PUT|PATCH|DELETE|MERGE|OPTIONS)["'`]/)).toEqual([]);
    expect(
      code("client.ts")
        .match(/\bmethod: [^,;]+/g)
        ?.toSorted(),
    ).toEqual(['method: "GET"', 'method: "bearer"', 'method: "key"', 'method: "sas" }'].toSorted());
  });

  test("one module writes an address, and the one of messages stands in one row of it", () => {
    expect(holding(/(?<!"\.)\/messages/)).toEqual(["requests.ts"]);
    expect(code("requests.ts").match(/\/messages/g)).toHaveLength(1);
    expect(holding(/peekonly/)).toEqual(["requests.ts"]);
    expect(Object.values(AZURE_REQUESTS).filter(({ query }) => query.includes("peekonly"))).toEqual([
      AZURE_REQUESTS.peek,
    ]);
    const methods = new Set(Object.values(AZURE_REQUESTS).map(({ method }) => method));
    expect([...methods].toSorted()).toEqual(["GET", "HEAD"]);
  });
});
