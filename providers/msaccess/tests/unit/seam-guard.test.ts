/**
 * What keeps the package read only and the library out of Studio's process, read from its own source: one module opens
 * the file, one starts a process, nothing writes, and what Studio loads imports nothing of the reader.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..", "..", "src");
const MODULES = readdirSync(ROOT, { recursive: true })
  .map((name) => String(name).split(path.sep).join("/"))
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

const holding = (pattern: RegExp): string[] => MODULES.filter((module) => pattern.test(code(module)));
const importing = (name: string): string[] => MODULES.filter((module) => specifiers(code(module)).includes(name));

describe("the package's source", () => {
  test("is read: a moved directory does not pass by showing nothing", () => {
    expect(MODULES).toContain("files.ts");
    expect(MODULES).toContain("reader/main.ts");
    expect(MODULES.length).toBeGreaterThan(20);
  });

  test("imports the library in the reader alone, and nothing of the reader anywhere else", () => {
    expect(importing("mdb-reader").every((module) => module.startsWith("reader/"))).toBe(true);
    expect(importing("mdb-reader")).toContain("reader/database.ts");
    const studio = MODULES.filter((module) => !module.startsWith("reader/"));
    expect(studio.flatMap((module) => specifiers(code(module))).filter((each) => each.includes("reader/"))).toEqual([]);
  });

  test("imports its own files, its manifest, the SDK, the library and these built-ins", () => {
    const foreign = MODULES.flatMap((module) => specifiers(code(module))).filter(
      (each) => !each.startsWith(".") && !each.startsWith("@libredb/provider-sdk/") && each !== "mdb-reader",
    );
    expect([...new Set(foreign)].sort()).toEqual(["node:child_process", "node:fs", "node:url"]);
    expect(importing("node:child_process")).toEqual(["child.ts"]);
    expect(importing("node:fs")).toEqual(["files.ts", "provider.ts", "reader/source.ts"]);
  });

  test("opens the file in one place, and has no call that writes or removes one", () => {
    expect(holding(/\bopenSync\(/)).toEqual(["files.ts"]);
    const names = MODULES.flatMap((module) =>
      [...code(module).matchAll(/import \{([^}]*)\} from "node:fs"/g)].flatMap(([, list]) => list!.split(",")),
    ).map((name) => name.replace("type", "").trim());
    expect([...new Set(names)].sort()).toEqual(
      ["Stats", "closeSync", "constants", "fstatSync", "openSync", "readSync", "realpathSync", "statSync"].sort(),
    );
  });
});
