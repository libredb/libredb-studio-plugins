/**
 * The package's build, which build.mjs runs and its test imports: src/index.ts and everything it reaches, the driver
 * `node-firebird` 2.27.0 and the SDK included, bundled by esbuild's JS API with code splitting into the manifest's
 * `runtime.entry` under the output directory and the chunks it imports under `chunks/` beside it, and at the
 * directory's root THIRD_PARTY_NOTICES.txt with the licence and notice files of every package the bundle includes
 * (notices.mjs says how), and nothing else written there. esbuild's default for legal comments is kept, so a licence
 * banner an input carries stays in the bundle too.
 *
 * STUDIO'S PATCH. The workspace installs node-firebird 2.27.0 with Studio's patch (patches/node-firebird@2.27.0.patch,
 * which the root package.json's `patchedDependencies` names by its `node-firebird@2.27.0` key, so the install applies
 * the file the build reads), one file, lib/wire/connection.js. node-firebird 2.22.0 negotiates the wire encryption the
 * server offers in the order ChaCha64, ChaCha, Arc4, and runs ChaCha through node:crypto's `chacha20` cipher, which
 * Bun's node:crypto does not have (oven-sh/bun#8072): MEASURED 2026-12-12 against a default
 * `firebirdsql/firebird:5.0.4` server, which offers all three, Node.js 24 attached with ChaCha64 and Bun 1.4.5 died
 * with `Unknown cipher`, thrown from the cipher's creation inside a response callback and rethrown on the next tick,
 * the attach's callback never called. The patch makes the plugin a runtime cannot run leave the candidates before
 * op_crypt is sent (feature detection, `crypto.getCiphers()`), so Bun meets that server with Arc4 and Node.js with
 * ChaCha64; names that cause where the server offers no other plugin and the attach is refused for it, by the client
 * or by a server that requires encryption; and fails the attach, its socket closed, on any failure to enable the
 * cipher, where it crashed the process. The build bundles the installed text, so it holds that the text is the
 * patched one, in two steps:
 * - `requirePatchedText`, as esbuild loads the file the patch names: the text holds every added line of each of the
 *   file's hunks, comments included, as a whole line, and none of the hunk's removed lines; otherwise the build throws
 *   naming the file and the line. esbuild drops comments and renames identifiers when it writes the bundle, so the
 *   check reads the text it is handed, not the text it writes. The same load applies the file's exact rewrite (fact 3).
 * - `requirePatchedInputs`, over the metafile: the file is an input of the driver chunk with bytes in the output, so
 *   the patched code is code the bundle carries.
 *
 * The boot budget rule (G10): the entry holds the record, the manifest and the function table, and the driver is
 * imported on the first open. So the record reaches src/session.ts, which alone imports src/driver.ts, the only value
 * importer of node-firebird, by one literal relative `import("./session")` in its open, and esbuild writes the session
 * and everything only it reaches into a chunk of its own. Five checks read the metafile and the outputs once esbuild
 * has written the bundle and before the notices are written, each throwing with what it found, so a refused build
 * leaves the bundle it refused and no notices beside it:
 * - `refuseEntryClosure`: the outputs the entry reaches by static imports hold no input from under `node_modules`, so
 *   importing the entry loads no driver.
 * - `requireDriverChunk`: exactly one output reached only through a dynamic import holds node-firebird, at
 *   `NODE_FIREBIRD_VERSION` exactly, read from the package.json in the directory its inputs name, and src/session.ts
 *   beside it.
 * - `requirePatchedInputs`: above.
 * - `refuseDirname`: no output reads `__dirname` or `__filename`, which an ES module has no binding for under Node.js.
 * - `refuseCodeLoads`: no output holds the name of a variable the driver's native or WebAssembly loader reads a module
 *   path from (`FIREBIRD_NATIVE_DRIVER_PATH`, `FIREBIRD_WASM_PATH`), nor esbuild's dynamic require shim, which a
 *   `require` of a computed name needs.
 *
 * Four facts of the driver make the bundle one the pack step, the lock and admission take, each measured when the
 * build was first made (`node-firebird` 2.21.0, esbuild 0.28.2) and again on 2026-12-12 (`node-firebird` 2.27.0):
 * 1. The driver is CommonJS, and a CommonJS `require()` of a Node built-in becomes a static ES import of it, through two
 *    virtual modules, so esbuild writes no `__require` shim that would need `createRequire` at run time.
 * 2. The driver's native loader, lib/native.js, `require`s a module whose path it reads from the environment variable
 *    `FIREBIRD_NATIVE_DRIVER_PATH` or computes from `__dirname`, when an attach asks for the native driver (`native`
 *    or `embedded` in its options, which this package never sets). Its one importer, lib/index.js, is handed
 *    native-absent.cjs of this package instead (`NATIVE_ABSENT`), whose every export throws, so the bundle can load no
 *    code from a local path whatever the options or the environment say. The WebAssembly loader node-firebird 2.23.0
 *    added, lib/wasm.js, is the same shape: it `require`s the optional peer `firebird-wasm`, or a module whose path it
 *    reads from `FIREBIRD_WASM_PATH`, when an attach asks for the engine in WebAssembly (`wasm`, which this package
 *    never sets either), and its `require` of a computed name made esbuild write its dynamic require shim, which
 *    `refuseCodeLoads` refused (MEASURED 2026-12-12, node-firebird 2.27.0, esbuild 0.28.2). Its one importer,
 *    lib/index.js, is handed wasm-absent.cjs of this package instead (`WASM_ABSENT`), whose every export throws.
 * 3. The wire connection computes the path of the driver's binary message file from `__dirname`
 *    (lib/wire/connection.js), which an ES module has no binding for, so the attach threw a ReferenceError under
 *    Node.js. The file is never read: the driver's messages come from lib/firebird.msg.json, which the bundle carries.
 *    The computation is replaced by the file's bare name by exact text (`EXACT_REWRITES`), found exactly once or the
 *    build throws naming the file, so a driver upgrade that moves it fails the build instead of shipping the read.
 * 4. The driver carries no dependency of its own, so the notices name it alone, under MPL-2.0, which notices.mjs admits
 *    for node-firebird by name and for no other package.
 *
 * The TypeScript the build compiles is read under the package's own compile settings, `tsconfigRaw` below, never a
 * tsconfig.json esbuild would otherwise find above the package: class fields are defined (`useDefineForClassFields`),
 * as the SDK's own build compiles (packages/provider-sdk/tsconfig.build.json) and as a repository of the package's
 * own would, so the bundle's bytes do not depend on the repository that holds the package.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { isSdkInput, renderNotices } from "./notices.mjs";

export const USAGE = "Usage: node build.mjs --outdir <absolute directory> [--metafile <absolute file>]";

const here = path.dirname(fileURLToPath(import.meta.url));
const builtins = new Set(builtinModules);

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

/** Fact 1: a CommonJS `require` of a built-in becomes a static import of it. */
const builtinRequires = {
  name: "builtin-require-to-import",
  setup(esbuild) {
    esbuild.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind !== "require-call") return undefined;
      if (args.path.startsWith("builtin-esm:")) return { path: args.path.slice(12), namespace: "builtin-esm" };
      const bare = args.path.startsWith("node:") ? args.path.slice(5) : args.path;
      if (!builtins.has(bare)) return undefined;
      return { path: bare, namespace: "builtin-cjs" };
    });
    esbuild.onLoad({ filter: /.*/, namespace: "builtin-cjs" }, (args) => ({
      contents: `module.exports = require(${JSON.stringify(`builtin-esm:${args.path}`)}).default;`,
      loader: "js",
    }));
    esbuild.onLoad({ filter: /.*/, namespace: "builtin-esm" }, (args) => ({
      contents: `import m from ${JSON.stringify(`node:${args.path}`)};\nexport default m;\n`,
      loader: "js",
    }));
  },
};

/** Fact 2: the modules of this package lib/index.js is handed in place of the driver's native and WebAssembly loaders. */
const NATIVE_ABSENT = path.join(here, "native-absent.cjs");
const WASM_ABSENT = path.join(here, "wasm-absent.cjs");

/** Whether `importer` is the driver's lib/index.js, the one importer of its native and WebAssembly loaders. */
function isDriverIndex(importer) {
  return /[\\/]node-firebird[\\/]lib[\\/]index\.js$/.test(importer);
}

const absentLoaders = {
  name: "leave-out-the-native-and-wasm-loaders",
  setup(esbuild) {
    esbuild.onResolve({ filter: /^\.\/native(\.js)?$/ }, (args) => {
      if (!isDriverIndex(args.importer)) return undefined;
      return { path: NATIVE_ABSENT };
    });
    esbuild.onResolve({ filter: /^\.\/wasm(\.js)?$/ }, (args) => {
      if (!isDriverIndex(args.importer)) return undefined;
      return { path: WASM_ABSENT };
    });
  },
};

/** Fact 3: the rewrites of driver text, each of one file named under `node_modules`, `from` found there exactly once. */
export const EXACT_REWRITES = Object.freeze([
  Object.freeze({
    file: "node-firebird/lib/wire/connection.js",
    from: "options.messageFile || path_1.default.join(__dirname, 'firebird.msg')",
    to: "'firebird.msg'",
  }),
]);

/**
 * `text` with `rewrite.from` replaced by `rewrite.to`.
 *
 * @throws {Error} Naming `file` and the count, when `rewrite.from` is not found in `text` exactly once.
 */
export function rewriteExactly(text, rewrite, file) {
  const found = text.split(rewrite.from).length - 1;
  if (found !== 1) {
    throw new Error(`${file}: ${JSON.stringify(rewrite.from)} must be found exactly once, and is found ${found} times`);
  }
  return text.replace(rewrite.from, () => rewrite.to);
}

/** The esbuild filter of the file `relative` names under `node_modules`, on either separator. */
function fileFilter(relative) {
  const escaped = relative
    .split("/")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]");
  return new RegExp(`[\\\\/]node_modules[\\\\/]${escaped}$`);
}

/** Studio's patch of node-firebird, relative to the package; the root package.json's `patchedDependencies` names it. */
export const PATCH_FILE = "patches/node-firebird@2.27.0.patch";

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

/**
 * Each driver file the patch names or a rewrite changes, loaded once: its installed text checked by
 * `requirePatchedText` where the patch names it, then each of its rewrites applied.
 */
function driverText(patch) {
  const files = new Set([
    ...patch.map((entry) => `node-firebird/${entry.file}`),
    ...EXACT_REWRITES.map((rewrite) => rewrite.file),
  ]);
  return {
    name: "patched-and-rewritten-driver-text",
    setup(esbuild) {
      for (const file of files) {
        esbuild.onLoad({ filter: fileFilter(file) }, (args) => {
          let text = readFileSync(args.path, "utf8");
          const entry = patch.find((candidate) => `node-firebird/${candidate.file}` === file);
          if (entry !== undefined) requirePatchedText(text, entry, args.path);
          for (const rewrite of EXACT_REWRITES.filter((candidate) => candidate.file === file)) {
            text = rewriteExactly(text, rewrite, args.path);
          }
          return { contents: text, loader: "js" };
        });
      }
    },
  };
}

/** The `node-firebird` version the package is measured against, which its package.json pins exactly. */
export const NODE_FIREBIRD_VERSION = "2.27.0";

/** The driver package the driver chunk holds. */
const DRIVER = "node-firebird";

/** The package's own module the driver chunk must hold: the session, which alone reaches the driver. */
const SESSION = "src/session.ts";

/** An input's path within the `node_modules` package it belongs to. */
function withinPackage(input) {
  return input.slice(packageDirectoryOf(input).length + 1);
}

/**
 * Whether each file the patch names is an input of the driver chunk `chunk` with bytes in the output.
 *
 * @throws {Error} Naming the first such file the chunk does not carry.
 */
export function requirePatchedInputs(metafile, chunk, patch = readPatch()) {
  const carried = Object.entries(metafile.outputs[chunk].inputs)
    .filter(([input, entry]) => packageOf(input) === DRIVER && (entry.bytesInOutput ?? 0) > 0)
    .map(([input]) => withinPackage(input));
  const missing = patch.find(({ file }) => !carried.includes(file));
  if (missing !== undefined) {
    throw new Error(
      `The driver chunk ${chunk} would not carry ${DRIVER}/${missing.file}, which ${PATCH_FILE} changes: the patched driver is the one the package runs.`,
    );
  }
}

/** The `node_modules` package an input belongs to, by its last `node_modules/<name>` or `@scope/<name>`, or undefined. */
function packageOf(input) {
  const segments = input.split("/");
  const at = segments.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  return segments.slice(at + 1, at + (segments[at + 1].startsWith("@") ? 3 : 2)).join("/");
}

/** The directory, relative like the input, of the `node_modules` package the input belongs to. */
function packageDirectoryOf(input) {
  const segments = input.split("/");
  const at = segments.lastIndexOf("node_modules");
  return segments.slice(0, at + (segments[at + 1].startsWith("@") ? 3 : 2)).join("/");
}

/** The outputs reached from `starts` by import edges of `kind`, the starts included. */
function closure(metafile, starts, kind) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length > 0) {
    const output = stack.pop();
    if (seen.has(output)) continue;
    const entry = metafile.outputs[output];
    if (entry === undefined) throw new Error(`The metafile names an output it does not describe: ${output}.`);
    seen.add(output);
    for (const edge of entry.imports) if (!edge.external && edge.kind === kind) stack.push(edge.path);
  }
  return seen;
}

/**
 * Whether the outputs `entryOutput` reaches by static imports hold no input from under `node_modules` other than the
 * SDK's published form (`isSdkInput`).
 *
 * @throws {Error} Naming each such input and the output that holds it, when there is one.
 */
export function refuseEntryClosure(metafile, entryOutput) {
  const found = [...closure(metafile, [entryOutput], "import-statement")]
    .flatMap((output) => Object.keys(metafile.outputs[output].inputs).map((input) => ({ output, input })))
    .filter(({ input }) => input.includes("node_modules/") && !isSdkInput(input));
  if (found.length > 0) {
    throw new Error(
      `The entry's static closure would load a package on import: ${found.map(({ output, input }) => `${input} (in ${output})`).join(", ")}. Only the chunk the record's open imports may hold the driver.`,
    );
  }
}

/**
 * The one output that the entry reaches only through a dynamic import and that holds `node-firebird`, at
 * `NODE_FIREBIRD_VERSION`, read from the package.json of the directory its inputs name under `workingDir` (the
 * directory the metafile's input paths are relative to), with the session beside it.
 *
 * @returns {string} The driver chunk's output path.
 * @throws {Error} Naming the outputs that hold the driver, the session the chunk lacks, or the copies or the version
 *   it holds.
 */
export function requireDriverChunk(metafile, entryOutput, workingDir = here) {
  const statics = closure(metafile, [entryOutput], "import-statement");
  const dynamicStarts = [...statics].flatMap((output) =>
    metafile.outputs[output].imports
      .filter((edge) => !edge.external && edge.kind === "dynamic-import")
      .map((edge) => edge.path),
  );
  const lazy = [...closure(metafile, dynamicStarts, "import-statement")].filter((output) => !statics.has(output));
  const holders = Object.keys(metafile.outputs).filter((output) =>
    Object.keys(metafile.outputs[output].inputs).some((input) => packageOf(input) === DRIVER),
  );
  if (holders.length !== 1 || !lazy.includes(holders[0])) {
    throw new Error(
      `Exactly one chunk the entry reaches only through a dynamic import must hold ${DRIVER}; it is held by ${holders.length === 0 ? "no output" : holders.join(", ")}.`,
    );
  }
  const [chunk] = holders;
  const inputs = Object.keys(metafile.outputs[chunk].inputs);
  if (!inputs.includes(SESSION)) {
    throw new Error(`The driver chunk ${chunk} would not hold ${SESSION}: the session loads only with the driver.`);
  }
  const directories = [
    ...new Set(inputs.filter((input) => packageOf(input) === DRIVER).map((input) => packageDirectoryOf(input))),
  ];
  if (directories.length !== 1) {
    throw new Error(
      `The driver chunk ${chunk} holds ${directories.length} copies of ${DRIVER}, where it must hold exactly one.`,
    );
  }
  const version = JSON.parse(readFileSync(path.resolve(workingDir, directories[0], "package.json"), "utf8")).version;
  if (version !== NODE_FIREBIRD_VERSION) {
    throw new Error(
      `The driver chunk ${chunk} holds ${DRIVER} ${version}, where the package is measured against ${NODE_FIREBIRD_VERSION} exactly.`,
    );
  }
  return chunk;
}

/** The text of every output of `metafile`, read from `workingDir`, the directory its output paths are relative to. */
function outputTexts(metafile, workingDir) {
  return Object.keys(metafile.outputs).map((output) => ({
    output,
    text: readFileSync(path.resolve(workingDir, output), "utf8"),
  }));
}

/** A read of the script directory or file, as a whole word of an output's text. */
const SCRIPT_PATH_READ = /\b(__dirname|__filename)\b/g;

/**
 * Whether no output in `metafile`, read from `workingDir`, reads `__dirname` or `__filename`, which an ES module has
 * no binding for under Node.js. The rule reads the text, so a string or comment holding either word fails the build
 * too, for a person to read.
 *
 * @throws {Error} Naming each output that reads one and the word it reads.
 */
export function refuseDirname(metafile, workingDir = here) {
  const found = outputTexts(metafile, workingDir).flatMap(({ output, text }) =>
    [...new Set([...text.matchAll(SCRIPT_PATH_READ)].map((match) => match[1]))].map(
      (word) => `${output} reads ${word}`,
    ),
  );
  if (found.length > 0) {
    throw new Error(
      `The bundle would read the script directory, which an ES module has no binding for: ${found.join(", ")}.`,
    );
  }
}

/**
 * The texts that would let the bundle load code it does not hold: the names of the environment variables the driver's
 * native and WebAssembly loaders read a module path from, and esbuild's dynamic require shim, which only a `require` of
 * a name computed at run time needs.
 */
export const CODE_LOAD_TEXTS = Object.freeze(["FIREBIRD_NATIVE_DRIVER_PATH", "FIREBIRD_WASM_PATH", "typeof require"]);

/**
 * Whether no output in `metafile`, read from `workingDir`, holds a text of `CODE_LOAD_TEXTS`.
 *
 * @throws {Error} Naming each output and the text it holds.
 */
export function refuseCodeLoads(metafile, workingDir = here) {
  const found = outputTexts(metafile, workingDir).flatMap(({ output, text }) =>
    CODE_LOAD_TEXTS.filter((load) => text.includes(load)).map((load) => `${output} holds ${JSON.stringify(load)}`),
  );
  if (found.length > 0) {
    throw new Error(`The bundle could load code it does not hold: ${found.join(", ")}.`);
  }
}

/** Builds the package into `outdir`, and writes esbuild's metafile to `metafile` when it is given. */
export async function buildPackage({ outdir, metafile }) {
  const manifest = JSON.parse(readFileSync(path.join(here, "libredb-provider.json"), "utf8"));
  const owner = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
  const entry = path.posix.parse(manifest.runtime.entry);
  if (entry.ext !== ".mjs") throw new Error(`runtime.entry must name an .mjs file: ${manifest.runtime.entry}.`);
  const patch = readPatch();
  const result = await build({
    absWorkingDir: here,
    entryPoints: { [entry.name]: "src/index.ts" },
    bundle: true,
    // Minified with names kept, so the artifact every channel ships stays within the VS Code extension's size
    // budget, and its classes and functions keep their names.
    minify: true,
    keepNames: true,
    format: "esm",
    platform: "node",
    target: "node24",
    // The package's own compile settings, never a tsconfig.json above the package.
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    splitting: true,
    outdir: path.join(outdir, entry.dir),
    entryNames: "[name]",
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    plugins: [builtinRequires, absentLoaders, driverText(patch)],
    // The notices and the checks read the metafile, so it is always made; it is written out only for `--metafile`.
    metafile: true,
    logLevel: "warning",
  });
  const entryOutput = Object.keys(result.metafile.outputs).find(
    (output) => result.metafile.outputs[output].entryPoint === "src/index.ts",
  );
  if (entryOutput === undefined) throw new Error("The metafile names no output for src/index.ts.");
  refuseEntryClosure(result.metafile, entryOutput);
  const chunk = requireDriverChunk(result.metafile, entryOutput);
  requirePatchedInputs(result.metafile, chunk, patch);
  refuseDirname(result.metafile);
  refuseCodeLoads(result.metafile);
  writeFileSync(
    path.join(outdir, "THIRD_PARTY_NOTICES.txt"),
    renderNotices(result.metafile, here, { name: owner.name, license: owner.license }),
  );
  if (metafile !== undefined) writeFileSync(metafile, JSON.stringify(result.metafile));
}
