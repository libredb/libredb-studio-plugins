/**
 * The package's structural rules, read from its source: one module opens sockets and writes to them, one sends what a
 * call asks for, and one puts a server's words into an answer.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..", "..", "src");

const MODULES = readdirSync(ROOT, { recursive: true, encoding: "utf8" })
  .map((name) => name.split(path.sep).join("/"))
  .filter((name) => name.endsWith(".ts"));

/** The source of a module without its comments, so that words in one are no use of what they name. */
function code(module: string): string {
  return readFileSync(path.join(ROOT, module), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\s*\/\/.*$/gm, "");
}

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module))).toSorted();

test("the walk sees the package", () => {
  expect(MODULES).toContain("connection.ts");
  expect(MODULES.length).toBeGreaterThan(25);
});

test("only connection.ts opens a socket and writes to it", () => {
  expect(holding(/from "(?:node:)?(?:net|tls)"/)).toEqual(["connection.ts"]);
  expect(holding(/from "(?:node:)?(?:https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
  expect(holding(/#socket\.(?:write|end)\(|socket\.(?:write|end)\(/)).toEqual(["connection.ts"]);
  expect(holding(/\bcreate(?:Byte|Text)Transport\b/)).toEqual([]);
});

test("a request is written and a connection is opened in one place each", () => {
  expect(holding(/\bwriteRequest\(/)).toEqual(["connection.ts", "requests.ts"]);
  expect(holding(/\b(?:openConnection|askState)\(/)).toEqual(["client.ts", "connection.ts"]);
  expect(holding(/\.send\(/)).toEqual(["client.ts", "connection.ts"]);
});

test("a write is asked for by the module of the writes, which the run alone calls behind its gate", () => {
  expect(holding(/\breader\.write\(/)).toEqual(["writes.ts"]);
  expect(holding(/from "\.\/writes"/)).toEqual(["execute.ts"]);
  expect(holding(/\brefuseWrite\(/)).toEqual(["confirmation.ts", "execute.ts", "write-policy.ts"]);
  expect(code("execute.ts").indexOf("refuseWrite(command")).toBeLessThan(code("execute.ts").indexOf("pagedRead({"));
});
