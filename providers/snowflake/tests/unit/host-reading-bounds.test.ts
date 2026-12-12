/**
 * The Account field's host reading decides a long text at once, proven where a failure is bounded.
 *
 * Studio runs the manifest's host reading forms over the whole Account text, trimmed and lower-cased, with no length
 * cap of its own, in the connection dialog and in the server's open check. A form whose pattern backtracks over the
 * length of the text would hold either for seconds on a long pasted text, so the forms run here in a Node child, as
 * production runs Studio's server, with the old space limited to `HEAP_LIMIT_MIB` and a timeout on the spawn. The child
 * prints one JSON line: for each long text and each form, whether the form read it and how long it took. A child that
 * times out or exits non-zero fails the case with its exit and its first line of standard error, so a regression fails
 * within seconds and never hangs the runner.
 *
 * The child is plain JavaScript that reads the manifest file itself, so it needs no bundle. It covers nothing in this
 * process, by design: the manifest is data.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The old space the child may use: the long texts and their lower-cased copies take a few MiB. */
const HEAP_LIMIT_MIB = 256;
/** How long the child may run: bounded forms take milliseconds, and a form that backtracks is killed here. */
const CHILD_TIMEOUT_MS = 10_000;
/** The longest one form may take over one text: far above a bounded form, far below a backtracking one. */
const FORM_BUDGET_MS = 1_000;
/** The length of each long text. */
const LONG = 1_000_000;

const MANIFEST_PATH = path.join(import.meta.dir, "../../libredb-provider.json");

/** Long texts no form reads: each repeats a piece some form's pattern or lookahead reads, and ends in a character none takes. */
const LONG_TEXTS: Readonly<Record<string, string>> = {
  "a repeated suffix label": `${"snowflakecomputing".repeat(Math.ceil(LONG / 18)).slice(0, LONG - 1)}!`,
  "an https URL of a repeated suffix label": `https://${"snowflakecomputing".repeat(Math.ceil(LONG / 18)).slice(0, LONG - 9)}!`,
  "repeated labels": `${"a.".repeat(LONG / 2 - 1)}a!`,
  "a Snowsight URL of a repeated region": `https://app.snowflake.com/${"a-".repeat(LONG / 2 - 14)}a!`,
};

/** Runs in the child, from its text, so it names nothing outside itself. */
const CHILD_SOURCE = `
import { readFileSync } from "node:fs";
const [manifestPath, textsJson] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const forms = manifest.engines[0].connection.hostReading.forms.map(({ pattern }) => new RegExp(pattern.source, pattern.flags));
const texts = JSON.parse(readFileSync(textsJson, "utf8"));
const report = {};
for (const [name, text] of Object.entries(texts)) {
  const lower = text.trim().toLowerCase();
  report[name] = forms.map((form) => {
    const started = performance.now();
    const read = form.test(lower);
    return { read, ms: performance.now() - started };
  });
}
process.stdout.write(JSON.stringify(report) + "\\n");
`;

interface FormRun {
  readonly read: boolean;
  readonly ms: number;
}

const dir = mkdtempSync(path.join(tmpdir(), "provider-snowflake-host-reading-"));

beforeAll(() => {
  writeFileSync(path.join(dir, "child.mjs"), CHILD_SOURCE);
  writeFileSync(path.join(dir, "texts.json"), JSON.stringify(LONG_TEXTS));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The node on PATH; no node fails by name. */
function nodeBinary(): string {
  const onPath = Bun.which("node");
  if (onPath === null) throw new Error("No node on PATH: this file times the host reading under Node; install Node 24");
  return onPath;
}

async function runChild(): Promise<Record<string, FormRun[]>> {
  const child = Bun.spawn(
    [
      nodeBinary(),
      `--max-old-space-size=${HEAP_LIMIT_MIB}`,
      path.join(dir, "child.mjs"),
      MANIFEST_PATH,
      path.join(dir, "texts.json"),
    ],
    { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: CHILD_TIMEOUT_MS },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0 || child.signalCode !== null) {
    throw new Error(
      `The host reading child exited ${exitCode} (signal ${child.signalCode}) within ${CHILD_TIMEOUT_MS} ms: ${stderr.trim().split("\n")[0]}`,
    );
  }
  return JSON.parse(stdout.trim().split("\n").at(-1) as string) as Record<string, FormRun[]>;
}

describe(`the Account field's host reading in a Node child under --max-old-space-size=${HEAP_LIMIT_MIB}`, () => {
  test(`every form reads none of the long texts, each within ${FORM_BUDGET_MS} ms`, async () => {
    const report = await runChild();
    expect(Object.keys(report)).toEqual(Object.keys(LONG_TEXTS));
    for (const [name, runs] of Object.entries(report)) {
      expect(runs.length).toBe(6);
      runs.forEach(({ read, ms }, form) => {
        expect({ name, form, read, slow: ms > FORM_BUDGET_MS }).toEqual({ name, form, read: false, slow: false });
      });
    }
  }, 20_000);
});
