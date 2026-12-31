/** The reader's program for a test: the real one, bundled as the build does, or one that does as a test says. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { scratchFolder } from "./scratch";

const PACKAGE = path.join(import.meta.dir, "..", "..");
let folder: string | undefined;
let built: Promise<string> | undefined;
let scripts = 0;

const own = (): string => (folder ??= scratchFolder("reader"));

async function bundled(): Promise<string> {
  const outfile = path.join(own(), "reader.mjs");
  await build({
    entryPoints: [path.join(PACKAGE, "src/reader/main.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    logLevel: "warning",
  });
  return outfile;
}

export const builtReader = (): Promise<string> => (built ??= bundled());

/** A program that stands in for the reader. `text` is a module that may call `say(answer)` and `asked(work)`. */
export function scriptedReader(text: string): string {
  scripts += 1;
  const file = path.join(own(), `scripted-${scripts}-reader.mjs`);
  writeFileSync(
    file,
    `import { createInterface } from "node:readline";
const say = (answer) => process.stdout.write(JSON.stringify(answer) + "\\n");
const asked = (work) => createInterface({ input: process.stdin }).on("line", (line) => work(JSON.parse(line)));
${text}
`,
  );
  return file;
}
