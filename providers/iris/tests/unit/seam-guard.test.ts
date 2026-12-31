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

  test("imports its own files, its manifest and the SDK, and of Node's only what makes a mark", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => [module, each]))).toEqual([
      ["marks.ts", "node:crypto"],
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module builds a transport and sends a request", () => {
    expect(holding(/createTextTransport|createByteTransport|createBinaryTransport/)).toEqual(["client.ts"]);
    expect(holding(/\.request(?:InParts)?\(/)).toEqual(["client.ts"]);
    expect(holding(/action\/query/)).toEqual(["client.ts"]);
  });

  test("the run alone sends the editor's text, behind the gate", () => {
    expect(holding(/\bclient\.query\(/)).toEqual(["ask.ts", "execute.ts"]);
    expect(holding(/\brunStatement\(/)).toEqual(["execute.ts", "provider.ts"]);
    const run = code("execute.ts");
    const [entry, gate, start] = ["export async function runStatement(", "refuseWrite(", "run.start("].map((each) =>
      run.lastIndexOf(each),
    );
    expect(entry).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(entry ?? 0);
    expect(start).toBeGreaterThan(gate ?? 0);
  });

  test("one module ends a statement, and no statement of the package's own writes", () => {
    expect(holding(/CANCEL QUERY/)).toEqual(["stop.ts"]);
    expect(holding(/\.queryForStop\(/)).toEqual(["stop.ts"]);
    expect(holding(/["'`](?:INSERT|UPDATE|CREATE|DROP|ALTER|TRUNCATE|COPY|RENAME|REFRESH|VACUUM|BACKUP) /)).toEqual([]);
  });
});
