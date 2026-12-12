/**
 * The value imports of a module of this repository, read the way a bundler reads them.
 *
 * Bun's transpiler reads each module, so a type-only import, which is erased and loads nothing, is left out, while a
 * re-export, a side-effect import, a dynamic `import()` and a `require()` are all counted. A relative specifier is
 * followed to the file that answers it (the path itself, or with `.ts`, `.tsx`, `/index.ts` or `/index.tsx`); a bare
 * one, a package or a `node:` built-in, is recorded and not followed. A relative specifier no file answers is recorded
 * by its importer, never skipped. Paths are repository-relative, with forward slashes. The root is a parameter, so a
 * test can walk a planted tree.
 * Ported from libredb-studio's tests/helpers/value-import-closure.ts, without its `@/` alias, which no package here has.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** What a walk of a module's value imports reached. */
export interface ValueImportClosure {
  /** Every module the walk entered, the entry included, sorted. */
  readonly modules: readonly string[];
  /** `<module> imports <specifier>` for every bare specifier a module of the closure imports by value, sorted. */
  readonly bare: readonly string[];
  /** `<module> imports <specifier>` for a relative specifier no file answers. */
  readonly unresolved: readonly string[];
}

const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };

function rootRelative(root: string, file: string): string {
  return relative(root, file).split(sep).join("/");
}

function moduleFileOf(specifier: string, from: string): string | undefined {
  const base = join(dirname(from), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

/** The value import specifiers of one `.ts` or `.tsx` file (an absolute path). */
function valueSpecifiersOf(file: string): string[] {
  const transpiler = file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts;
  return transpiler.scanImports(readFileSync(file, "utf8")).map(({ path }) => path);
}

/** Walks the value imports of `entry`, a path relative to `root`. */
export function valueImportClosure(root: string, entry: string): ValueImportClosure {
  const walked = new Set<string>();
  const pending = [join(root, entry)];
  const bare = new Set<string>();
  const unresolved: string[] = [];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (walked.has(file)) continue;
    walked.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    for (const specifier of valueSpecifiersOf(file)) {
      if (!specifier.startsWith(".")) {
        bare.add(`${rootRelative(root, file)} imports ${specifier}`);
        continue;
      }
      const resolved = moduleFileOf(specifier, file);
      if (resolved === undefined) unresolved.push(`${rootRelative(root, file)} imports ${specifier}`);
      else pending.push(resolved);
    }
  }
  return {
    modules: [...walked].map((file) => rootRelative(root, file)).sort(),
    bare: [...bare].sort(),
    unresolved,
  };
}
