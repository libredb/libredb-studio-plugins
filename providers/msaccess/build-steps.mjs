/**
 * The package's build, which build.mjs runs and its test imports: two programs, bundled by esbuild's JS API, minified
 * with names kept, and THIRD_PARTY_NOTICES.txt with the licence files of every package they include (notices.mjs says
 * how). The manifest's `runtime.entry` is what Studio imports; `reader.mjs` beside it is the program of the child
 * process that reads a file (src/reader/main.ts), started by its path. Each is whole in itself: the child may read its
 * own program and no other file, so the two share no chunk.
 *
 * THE LIBRARY. mdb-reader is declared at one exact version, and the workspace installs it with this package's patch
 * (patches/, which says what it adds). The build bundles the installed text, so it holds that the text is the patched
 * one: every added line of each hunk is in it as a whole line, and no removed one (`requirePatchedText`).
 *
 * THE CHECKS, each on esbuild's metafile or on what it wrote:
 * - `refuseLibraryInEntry`: what Studio imports holds nothing of the library, which reads files synchronously.
 * - `refuseDependencies`: the reader carries exactly the packages reviewed below.
 * - `refuseReaderImports`: the reader imports the built-ins of a closed list and nothing else. None of them opens a
 *   socket, a process or a thread, which Node's permission model does not close by itself in every version.
 * - `refuseRuntimeLoads`: neither program loads anything at run time by a name that is not written in it.
 *
 * The TypeScript is read under the package's own compile settings, `tsconfigRaw` below, never a tsconfig.json esbuild
 * would otherwise find above the package, so the bundle's bytes do not depend on the repository that holds it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import ts from "@typescript/typescript6";
import { isSdkInput, renderNotices } from "./notices.mjs";

export const USAGE = "Usage: node build.mjs --outdir <absolute directory> [--metafile <absolute file>]";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The CLI's arguments: `--outdir`, an absolute directory, and optionally `--metafile`, an absolute file outside the
 * artifact that receives esbuild's metafile. Anything else answers undefined.
 */
export function parseBuildArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { outdir: { type: "string" }, metafile: { type: "string" } },
      strict: true,
    }));
  } catch {
    return undefined;
  }
  if (values.outdir === undefined || !path.isAbsolute(values.outdir)) return undefined;
  if (values.metafile !== undefined && !path.isAbsolute(values.metafile)) return undefined;
  return { outdir: values.outdir, ...(values.metafile === undefined ? {} : { metafile: values.metafile }) };
}

const LIBRARY = "mdb-reader";
/** The version of the library the package is measured against. */
export const LIBRARY_VERSION = "4.0.0";

/** The package's patch of the library, relative to the package. */
export const PATCH_FILE = `patches/${LIBRARY}@${LIBRARY_VERSION}.patch`;

/**
 * One file a unified diff changes: its path relative to the patched package (the `b/` side of its `diff --git` line)
 * and its hunks, each line of a hunk with its operation, `" "` for context, `"+"` added and `"-"` removed.
 *
 * @typedef {{ file: string, hunks: { header: string, lines: { op: " " | "+" | "-", text: string }[] }[] }} PatchedFile
 */

/**
 * The files `text`, a unified diff as git writes it, changes, in its order.
 *
 * @returns {PatchedFile[]}
 * @throws {Error} Naming the line, when a line inside a hunk is none of context, added, removed or git's no-newline
 *   marker, or a hunk comes before any file.
 */
export function parsePatch(text) {
  const files = [];
  let hunk;
  for (const [index, line] of text.split("\n").entries()) {
    const header = /^diff --git a\/\S+ b\/(\S+)$/.exec(line);
    if (header !== null) {
      files.push({ file: header[1], hunks: [] });
      hunk = undefined;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const current = files.at(-1);
      if (current === undefined) throw new Error(`${PATCH_FILE} line ${index + 1}: a hunk before any file`);
      hunk = { header: line, lines: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (hunk === undefined || line === "" || line.startsWith("\\ ")) continue;
    const op = line[0];
    if (op !== " " && op !== "+" && op !== "-") {
      throw new Error(`${PATCH_FILE} line ${index + 1} is no line of a hunk: ${JSON.stringify(line)}`);
    }
    hunk.lines.push({ op, text: line.slice(1) });
  }
  return files;
}

/** The package's patch, read and parsed. */
export function readPatch() {
  return parsePatch(readFileSync(path.join(here, PATCH_FILE), "utf8"));
}

/**
 * Whether `text`, the installed text of the file `entry` names, holds every added line of each of its hunks as a whole
 * line, and none of their removed lines.
 *
 * @throws {Error} Naming `file` and the first added line the text lacks, else the first removed line it holds.
 */
export function requirePatchedText(text, entry, file) {
  const lines = new Set(text.split("\n"));
  const all = entry.hunks.flatMap((hunk) => hunk.lines);
  const missing = all.find((line) => line.op === "+" && !lines.has(line.text));
  if (missing !== undefined) {
    throw new Error(
      `${file}: the line ${JSON.stringify(missing.text)} of ${PATCH_FILE} is not in the text the build bundles.`,
    );
  }
  const kept = all.find((line) => line.op === "-" && lines.has(line.text));
  if (kept !== undefined) {
    throw new Error(
      `${file}: the line ${JSON.stringify(kept.text)}, which ${PATCH_FILE} removes, is in the text the build bundles.`,
    );
  }
}

/** The esbuild filter of the file `relative` names under `node_modules`, on either separator. */
function fileFilter(relative) {
  const escaped = relative
    .split("/")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]");
  return new RegExp(`[\\\\/]node_modules[\\\\/]${escaped}$`);
}

/** Each file the patch names, checked by `requirePatchedText` as esbuild loads it. */
function patchedText(patch) {
  return {
    name: "patched-text",
    setup(esbuild) {
      for (const entry of patch) {
        esbuild.onLoad({ filter: fileFilter(`${LIBRARY}/${entry.file}`) }, (args) => {
          const text = readFileSync(args.path, "utf8");
          requirePatchedText(text, entry, args.path);
          return { contents: text, loader: "js" };
        });
      }
    },
  };
}

/** The packages esbuild reads for the reader: the library, and what reads the XML of an encrypted file's header. */
export const READER_PACKAGES = Object.freeze([
  "@nodable/entities",
  "anynum",
  "fast-xml-builder",
  "fast-xml-parser",
  "is-unsafe",
  "mdb-reader",
  "path-expression-matcher",
  "strnum",
  "xml-naming",
]);

/** The built-ins the reader may import. */
export const READER_BUILTINS = Object.freeze(["node:crypto", "node:fs", "node:zlib"]);

const READER = "src/reader/main.ts";
const ENTRY = "src/index.ts";

/** The `node_modules` package an input belongs to, by its last `node_modules/<name>` or `@scope/<name>`, or undefined. */
function packageOf(input) {
  const segments = input.split("/");
  const at = segments.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  return segments.slice(at + 1, at + (segments[at + 1].startsWith("@") ? 3 : 2)).join("/");
}

/** The output esbuild made of `entryPoint`. */
function outputOf(metafile, entryPoint) {
  const found = Object.entries(metafile.outputs).find(([, output]) => output.entryPoint === entryPoint);
  if (found === undefined) throw new Error(`The metafile names no output for ${entryPoint}.`);
  return { name: found[0], ...found[1] };
}

/**
 * @throws {Error} Naming each input of the entry that comes from under `node_modules`, the SDK's published form aside.
 */
export function refuseLibraryInEntry(metafile) {
  const found = Object.keys(outputOf(metafile, ENTRY).inputs).filter(
    (input) => (packageOf(input) !== undefined && !isSdkInput(input)) || input.startsWith("src/reader/"),
  );
  if (found.length > 0) throw new Error(`What Studio imports would hold ${found.join(", ")}.`);
}

/** @throws {Error} Naming each package the reader is made of beside `READER_PACKAGES`, and each of these it is not. */
export function refuseDependencies(metafile) {
  const inputs = Object.keys(metafile.inputs).filter((input) => !isSdkInput(input));
  const carried = new Set(inputs.map(packageOf).filter((name) => name !== undefined));
  const wrong = [
    ...[...carried].filter((name) => !READER_PACKAGES.includes(name)).map((name) => `is made of ${name}`),
    ...READER_PACKAGES.filter((name) => !carried.has(name)).map((name) => `is not made of ${name}`),
  ];
  if (wrong.length > 0) throw new Error(`The reader ${wrong.join(", and it ")}. Its packages are a reviewed list.`);
}

/** @throws {Error} Naming each import of the reader that is not one of `READER_BUILTINS`. */
export function refuseReaderImports(metafile) {
  const found = outputOf(metafile, READER)
    .imports.map(({ path: name }) => (name.startsWith("node:") ? name : `node:${name}`))
    .filter((name) => !READER_BUILTINS.includes(name));
  if (found.length > 0) throw new Error(`The reader would import ${found.join(", ")}, outside its closed list.`);
}

/** Whether `node` is a string literal or a template without substitution, and its text if so; null otherwise. */
function staticString(node) {
  if (node === undefined) return null;
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

/** Whether the identifier `node` stands where its parent gives a name rather than reads a binding. */
function isNamePosition(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (
    ts.isPropertyAssignment(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isBindingElement(parent)
  ) {
    return parent.propertyName === node || (!ts.isBindingElement(parent) && parent.name === node);
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) {
    return parent.label === node;
  }
  if (ts.isImportSpecifier(parent)) return parent.propertyName === node;
  if (ts.isExportSpecifier(parent)) {
    // A re-export's names are the other module's; otherwise the exported name of `export { a as b }` is a name, and
    // the local one, `a`, or the only one of `export { a }`, reads the binding.
    if (parent.parent.parent.moduleSpecifier !== undefined) return true;
    return parent.propertyName !== undefined && parent.name === node;
  }
  if (ts.isNamespaceExport(parent) || ts.isMetaProperty(parent)) return true;
  if (ts.isImportAttribute(parent)) return parent.name === node;
  return false;
}

/** The runtime load `node` makes, if any, in the words of the rule Studio's lock applies. */
function runtimeLoadForm(node) {
  if (ts.isIdentifier(node)) {
    if (node.text === "createRequire") return "names createRequire";
    if (node.text !== "require" || isNamePosition(node)) return null;
    // The callee of a call of `require` is judged at the call.
    const calls = ts.isCallExpression(node.parent) && node.parent.expression === node;
    return calls ? null : "reads require other than to call it with a string";
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text === "createRequire" ? "names createRequire" : null;
  }
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) {
    return staticString(node.arguments[0]) === null ? "calls import() with something other than a string" : null;
  }
  if (ts.isIdentifier(callee) && callee.text === "require") {
    return staticString(node.arguments[0]) === null ? "calls require() with something other than a string" : null;
  }
  const named =
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "require") ||
    (ts.isElementAccessExpression(callee) && staticString(callee.argumentExpression) === "require");
  return named ? "calls a member named require" : null;
}

/** The order the forms of one line are named in, as Studio's lock names them. */
const RUNTIME_LOAD_FORMS = [
  "names createRequire",
  "reads require other than to call it with a string",
  "calls require() with something other than a string",
  "calls import() with something other than a string",
  "calls a member named require",
];

/**
 * Whether every output in `metafile`, read from `workingDir` (the directory its output paths are relative to), loads
 * nothing at run time that Studio's lock cannot record, by the rule its pack, lock and key commands apply to every
 * module file of a package (`runtimeLoads` in Studio's scripts/providers-lock.ts): a module that names
 * `createRequire`, reads `require` other than to call it with a string, calls `require()` or `import()` with anything
 * but a string, or calls a member named `require`. Each output is parsed as an ES module by the TypeScript compiler's
 * parser, which the package builds with, and walked with an explicit stack.
 *
 * @throws {Error} Naming each such load by its output, line and form, in the order Studio's lock names them.
 */
export function refuseRuntimeLoads(metafile, workingDir = here) {
  const found = Object.keys(metafile.outputs).flatMap((output) => {
    const text = readFileSync(path.resolve(workingDir, output), "utf8");
    const source = ts.createSourceFile(output, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const loads = new Map();
    const pending = [source];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      const form = runtimeLoadForm(node);
      if (form !== null) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        loads.set(`${line} ${form}`, { line, form });
      }
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
    }
    return [...loads.values()]
      .sort((a, b) => a.line - b.line || RUNTIME_LOAD_FORMS.indexOf(a.form) - RUNTIME_LOAD_FORMS.indexOf(b.form))
      .map(({ line, form }) => `${output} line ${line} ${form}`);
  });
  if (found.length > 0) {
    throw new Error(
      `The bundle would load at run time what Studio's lock cannot record, which the pack step refuses: ${found.join(", ")}.`,
    );
  }
}

/** Builds the package into `outdir`, and writes esbuild's metafile to `metafile` when it is given. */
export async function buildPackage({ outdir, metafile }) {
  const manifest = JSON.parse(readFileSync(path.join(here, "libredb-provider.json"), "utf8"));
  const owner = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
  const entry = path.posix.parse(manifest.runtime.entry);
  if (entry.ext !== ".mjs") throw new Error(`runtime.entry must name an .mjs file: ${manifest.runtime.entry}.`);
  const result = await build({
    absWorkingDir: here,
    entryPoints: { [entry.name]: ENTRY, reader: READER },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    // Every provider package's build minifies, and keeps the names of classes and functions, which a class's `name`
    // and a thrown error's stack read.
    minify: true,
    keepNames: true,
    outdir: path.join(outdir, entry.dir),
    outExtension: { ".js": ".mjs" },
    // The package's own compile settings, never a tsconfig.json above the package.
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    plugins: [patchedText(readPatch())],
    // The notices and the checks read the metafile, so it is always made; it is written out only for `--metafile`.
    metafile: true,
    logLevel: "warning",
  });
  refuseLibraryInEntry(result.metafile);
  refuseDependencies(result.metafile);
  refuseReaderImports(result.metafile);
  refuseRuntimeLoads(result.metafile);
  writeFileSync(
    path.join(outdir, "THIRD_PARTY_NOTICES.txt"),
    renderNotices(result.metafile, here, { name: owner.name, license: owner.license }),
  );
  if (metafile !== undefined) writeFileSync(metafile, JSON.stringify(result.metafile));
}
