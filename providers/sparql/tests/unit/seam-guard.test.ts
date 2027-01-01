/**
 * What keeps every request behind the gate, read from the package's own source: one module sends requests, only a text
 * the gate passed, and no module reaches a socket, an HTTP client or another package.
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
    expect(MODULES).toContain("gate.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports its own files, its manifest and the SDK alone", () => {
    const foreign = MODULES.flatMap((module) => specifiers(code(module))).filter(
      (each) =>
        !/^\.\/[a-z0-9-]+$/.test(each) &&
        each !== "../libredb-provider.json" &&
        !/^@libredb\/provider-sdk\//.test(each),
    );
    expect(foreign).toEqual([]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request, by POST alone", () => {
    expect(holding(/createTextTransport|createByteTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(code("client.ts").match(/\bmethod: "[A-Z]+"/g)).toEqual(['method: "POST"']);
    expect(holding(/["'`](?:GET|PUT|PATCH|DELETE|HEAD)["'`]/)).toEqual([]);
  });

  test("a form holds the text of a query that passed the gate, and no module writes an update", () => {
    expect(code("client.ts").match(/\bform: [^\n]*/g)).toEqual(["form: { query: query.text, ...parameters },"]);
    expect(code("client.ts")).toContain("send(query: Query, bounds: Bounds)");
    // The class is not exported, so a text of no other module has its type.
    expect(holding(/\bnew PassedQuery\(/)).toEqual(["gate.ts"]);
    expect(code("gate.ts")).not.toMatch(/export class|export \{/);
    expect(holding(/\bas (?:unknown as )?Query\b/)).toEqual([]);
    expect(holding(/["'`]?\bupdate\b["'`]?\s*:/)).toEqual([]);
  });
});
