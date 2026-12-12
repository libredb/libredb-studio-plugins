/**
 * The module specifiers a file imports, read with the TypeScript compiler's public API for the imports of a file,
 * `ts.preProcessFile(text, true, true)`: static imports, `import type` and inline `type` imports, `export ... from` and
 * `export * from`, side-effect imports, `import()`, `require()`, `import x = require()` and `typeof import()`, each
 * with a literal specifier. A path inside a comment, a string or a template literal is never one, and neither is an
 * `import()` or `require()` whose argument is not a literal.
 * Ported from libredb-studio's tests/unit/lib/db/provider-imports/scan.ts.
 */
import ts from "@typescript/typescript6";

const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** Whether `path` names a source file: a `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs` file. */
export function isSourcePath(path: string): boolean {
  return SOURCE_FILE.test(path);
}

/** Every module specifier `text` imports, in source order. */
export function moduleSpecifiers(text: string): string[] {
  return ts.preProcessFile(text, true, true).importedFiles.map((reference) => reference.fileName);
}
