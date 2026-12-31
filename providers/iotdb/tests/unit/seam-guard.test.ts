/**
 * What keeps every statement behind its checks, read from the package's own source: one module opens sockets, one
 * speaks the protocol, and one sends the editor's text, after both checks.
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
    expect(MODULES).toContain("dial.ts");
    expect(MODULES).toContain("read-only.ts");
    expect(MODULES.length).toBeGreaterThan(10);
  });

  test("imports its own files, its manifest, the SDK and three modules of Node's", () => {
    const foreign = (module: string) =>
      specifiers(code(module)).filter(
        (each) =>
          !/^\.\/[a-z0-9-]+$/.test(each) &&
          each !== "../libredb-provider.json" &&
          !/^@libredb\/provider-sdk\//.test(each),
      );
    expect(MODULES.flatMap((module) => foreign(module).map((each) => `${module} ${each}`))).toEqual([
      "dial.ts node:net",
      "dial.ts node:tls",
      "mark.ts node:crypto",
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module dials, one frames messages on it, and one opens sessions", () => {
    expect(holding(/\bdial\(/)).toEqual(["dial.ts", "session.ts"]);
    expect(holding(/\bopenTransport\(/)).toEqual(["session.ts", "transport.ts"]);
    expect(holding(/\bopenSession\(/)).toEqual(["provider.ts", "session.ts"]);
  });

  test("the frames know nothing of what they hold", () => {
    expect(code("transport.ts")).not.toMatch(/iotdb|thrift|statement/i);
    expect(specifiers(code("transport.ts")).toSorted()).toEqual(["./byte-queue", "./dial"]);
  });

  test("the editor's text is sent in one place, behind both checks", () => {
    expect(holding(/\bnew StoppableRun\(/)).toEqual(["execute.ts"]);
    const run = code("execute.ts");
    const read = run.indexOf("readStatement(statement, dialect)");
    const check = run.indexOf("refuseWrite(text, dialect, version)");
    const refused = run.indexOf("if (readOnly && noRead !== undefined) throw refusedBeforeSend(noRead)");
    const opened = run.indexOf("await open(");
    const sent = run.indexOf("await run.send(");
    expect(read).toBeGreaterThan(0);
    expect([check > read, refused > check, opened > refused, sent > opened]).toEqual([true, true, true, true]);
  });

  test("the package's own statements read, but for the one that ends a statement", () => {
    const own = MODULES.flatMap((module) =>
      [...code(module).matchAll(/[`"](KILL|INSERT|ALTER|CREATE|DROP|DELETE|SET) /g)].map(
        (match) => `${module} ${match[1]}`,
      ),
    );
    expect(own).toEqual(["stop.ts KILL"]);
  });
});
