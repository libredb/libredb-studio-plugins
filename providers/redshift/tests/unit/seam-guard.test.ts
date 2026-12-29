/**
 * The package's structural rules, read from its source: one module opens sockets, one gives the password to the server,
 * one puts a server's words into a sentence, and one place sends a user's statement, behind the read-only gate.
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
  expect(MODULES).toContain("wire.ts");
  expect(MODULES.length).toBeGreaterThan(20);
});

test("only dial.ts opens a socket", () => {
  expect(holding(/from "(?:node:)?(?:net|tls)"/)).toEqual(["dial.ts"]);
  expect(holding(/from "(?:node:)?(?:https?|http2|dns|dgram|child_process|fs)[/"]/)).toEqual([]);
});

test("the password is read where the sign-in is made, and nowhere else", () => {
  const reading = MODULES.filter((module) => /\bpassword\b/.test(code(module).replaceAll(/"[^"\n]*"/g, '""')));
  expect(reading.toSorted()).toEqual(["connection-options.ts", "sign-in.ts"]);
});

test("a server's words are read by the module that cleans them", () => {
  expect(holding(/\bserverText\(/)).toEqual(["server-failure.ts", "server-text.ts"]);
});

test("a user's statement is sent by a run, behind the gate of provider.ts", () => {
  expect(holding(/\bnew Run\(/)).toEqual(["provider.ts"]);
  const execute = code("provider.ts").split("async function execute(")[1] ?? "";
  const places = ["checkStatement(", "refuseWrite(", "new Run("].map((call) => execute.indexOf(call));
  expect(places.every((at) => at > 0)).toBe(true);
  expect(places).toEqual(places.toSorted((one, other) => one - other));
});

test("a session is sent something by the modules that are meant to, and by no other", () => {
  expect(holding(/\.send\(/)).toEqual(["ask.ts", "monitoring.ts", "run.ts", "sessions.ts"]);
});
