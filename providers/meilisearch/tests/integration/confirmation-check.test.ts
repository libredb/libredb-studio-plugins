/**
 * The confirmation reader under the SDK's reader check: Studio calls it synchronously on its server for every text the
 * editor runs, so it must not throw, answer outside its form, name an operation the language does not declare, answer
 * one text two ways or take longer than its budget. It runs in a Node.js child under a memory and a time limit, since a
 * reader that never returns must end the child and not this process; the child is bundled here, as Node.js resolves no
 * extensionless import of TypeScript.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runConfirmationReaderCheck } from "@libredb/provider-sdk/testing";

const BOUND_MS = 240_000;
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "meilisearch-confirmation-check-"));
  const at = (relative: string) => JSON.stringify(path.resolve(import.meta.dir, relative));
  const sdk = (entry: string) => JSON.stringify(Bun.resolveSync(`@libredb/provider-sdk/${entry}`, import.meta.dir));
  for (const [name, connection] of [
    ["alone", "undefined"],
    ["read-only", "confirmationConnection({ readOnly: true, fieldClasses: [], hostPathFields: [], values: {} })"],
  ]) {
    const entry = path.join(dir, `${name}.ts`);
    writeFileSync(
      entry,
      `import { checkConfirmationReader } from ${sdk("testing")};
import { confirmationConnection } from ${sdk("calls")};
import manifest from ${at("../../libredb-provider.json")} with { type: "json" };
import { meilisearchConfirmation } from ${at("../../src/confirmation.ts")};
import { READER_CORPUS } from ${at("../helpers/reader-corpus.ts")};
const { operations, maxTextBytes } = manifest.engines[0].statementLanguageData.confirmation;
const connection = ${connection};
const options = { ...READER_CORPUS, operations, maxTextBytes, ...(connection === undefined ? {} : { connection }) };
process.stdout.write(JSON.stringify(checkConfirmationReader(meilisearchConfirmation, options)) + "\\n");
`,
    );
    // oxlint-disable-next-line no-await-in-loop -- two small bundles, one after the other.
    const build = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", outdir: dir });
    if (!build.success) throw new Error(`Bun.build could not bundle the check's child: ${build.logs.join("\n")}`);
  }
}, BOUND_MS);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each(["alone", "read-only"])(
  "the reader passes the SDK's check, told of the connection: %s",
  (name) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("No node on PATH: the reader check runs under Node.js");
    const module = path.join(dir, `${name}.js`);
    const run = runConfirmationReaderCheck({ node, module, heapLimitMiB: 256, timeoutMs: 110_000 });
    if (run.kind !== "checked") throw new Error(`the check's child ended: ${JSON.stringify(run)}`);
    expect(run.report.findings).toEqual([]);
    expect(run.report.inputs).toBeGreaterThan(1_000);
  },
  BOUND_MS,
);
