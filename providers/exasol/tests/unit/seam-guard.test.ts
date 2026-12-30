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
      "dial.ts node:tls",
      "sign-in.ts node:crypto",
      "websocket.ts node:buffer",
      "websocket.ts node:crypto",
    ]);
    const sample = ['import a from "node:net";', 'import "node:http";', 'const b = await import("undici");'].join("\n");
    expect(specifiers(sample)).toEqual(["node:net", "node:http", "undici"]);
  });

  test("one module dials, one opens a WebSocket on it, and one opens sessions", () => {
    expect(holding(/\bdial\(/)).toEqual(["dial.ts", "session.ts"]);
    expect(holding(/\bopenWebSocket\(/)).toEqual(["session.ts", "websocket.ts"]);
    expect(holding(/\bopenSession\(/)).toEqual(["provider.ts", "session.ts"]);
  });

  test("the WebSocket knows nothing of the server behind it", () => {
    expect(code("websocket.ts")).not.toMatch(/exasol|sqlText|command/i);
    expect(specifiers(code("websocket.ts")).sort()).toEqual(["./byte-queue", "./dial", "node:buffer", "node:crypto"]);
  });

  test("the editor's text is sent in one place, behind both checks", () => {
    expect(holding(/\bnew StoppableRun\(/)).toEqual(["execute.ts"]);
    const run = code("execute.ts");
    const check = run.indexOf("checkText(statement) ?? refuseWrite(readOnly, statement, release)");
    const refused = run.indexOf("throw refusedBeforeSend(refusal)");
    const opened = run.indexOf("await open(");
    const sent = run.indexOf("await run.send(");
    expect(check).toBeGreaterThan(0);
    expect([refused > check, opened > refused, sent > opened]).toEqual([true, true, true]);
  });

  test("the package's own statements read, but for the one that keeps a statement as it is", () => {
    const own = MODULES.flatMap((module) =>
      [...code(module).matchAll(/[`"](KILL|INSERT|ALTER|CREATE|DROP|DELETE|SET|COMMIT|OPEN|EXECUTE) (\w+)[^`"]*[`"]/g)]
        .filter(([text]) => /^.[A-Z_ ]+[=`"]/.test(text))
        .map(([text]) => `${module} ${text}`),
    );
    // The others are the words `statement.ts` and the manifest's gate refuse, and no statement.
    expect(own.filter((each) => !each.startsWith("statement.ts "))).toEqual([
      'session.ts "ALTER SESSION SET SQL_PREPROCESSOR_SCRIPT=NULL"',
    ]);
  });

  test("no request commits: the word is in the texts that are refused alone", () => {
    expect(holding(/\bCOMMIT\b/)).toEqual(["statement.ts"]);
    expect(code("sign-in.ts")).toContain("autocommit: false");
  });
});
