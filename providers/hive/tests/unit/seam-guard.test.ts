/**
 * The package's structural rules, read from its source: one module opens sockets, one builds the login of HTTP, one
 * puts a server's words into a sentence, and one place sends a statement, behind the read-only gate.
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
  expect(MODULES).toContain("thrift/codec.ts");
  expect(MODULES.length).toBeGreaterThan(20);
});

test("only dial.ts opens a socket, and HTTP goes through the SDK's transport alone", () => {
  expect(holding(/from "(?:node:)?(?:net|tls)"/)).toEqual(["dial.ts"]);
  expect(holding(/from "(?:node:)?(?:https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
  expect(holding(/createByteTransport\(/)).toEqual(["http-transport.ts"]);
});

test("the password is read where a login is sent, and nowhere else", () => {
  const reading = MODULES.filter((module) => /\bpassword\b/.test(code(module).replaceAll(/"[^"\n]*"/g, '""')));
  expect(reading.toSorted()).toEqual(["connection-options.ts", "http-transport.ts", "transport.ts"]);
});

test("a server's words are read by the module that cleans them", () => {
  expect(holding(/\bserverText\(/)).toEqual(["server-failure.ts", "server-text.ts"]);
});

test("a statement is sent by operation.ts, for the gated run and for the catalog's own statements", () => {
  expect(holding(/\bexecuteStatement\(/)).toEqual(["operation.ts", "thrift/messages.ts"]);
  expect(holding(/\bstatementCall\(/)).toEqual(["operation.ts", "run.ts"]);
  expect(holding(/\bnew Run\(/)).toEqual(["provider.ts"]);
  expect(holding(/\brefuseWrite\(/)).toEqual(["provider.ts", "read-only.ts"]);
});
