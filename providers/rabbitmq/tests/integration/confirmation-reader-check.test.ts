/**
 * The package's confirmation reader under the SDK's confirmation reader check, as a package author runs it before
 * shipping: Studio calls `rabbitmqConfirmation` synchronously on its server for every statement a run reads, on a text
 * of at most the SDK's 1 MiB, since rabbitread bounds no text, so it must not throw, answer outside its form, name an
 * operation the language does not declare, answer one statement two ways, or take longer than the SDK's budget.
 *
 * The check runs in a Node child under a 512 MiB heap and a time limit (`runConfirmationReaderCheck`), on a module
 * bundled here with Bun.build for Node, as `reader-check.test.ts` runs the request reader's.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { confirmationReaderCorpus, runConfirmationReaderCheck } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };

const { operations, maxTextBytes } = manifest.engines[0].statementLanguageData.confirmation;
const CORPUS = {
  seeds: [
    '{"vhost": "/", "queue": "orders", "peek": true, "limit": 10}',
    '{"vhost": "/", "queue": "orders", "peek": true, "peek": true}',
    '{"vhost": "/", "stream": "events", "from": {"offset": "12"}, "limit": 50}',
    '{"read": "queues", "vhost": "/", "sort": "messages"}',
    '{"vhost": "/", "queue": "orders", "peek": tru',
    "peek",
  ],
  tokens: ["{", "}", "[", '"', "\\", ",", ":", '"peek"', '"queue"', "true", " ", "\\u0070", "1"],
  seed: 1,
};
const BOUND_MS = 180_000;
let dir = "";
let childModule = "";

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "rabbitmq-confirmation-reader-check-"));
  const entry = path.join(dir, "confirmation-reader-check.ts");
  writeFileSync(
    entry,
    [
      // The SDK as this package resolves it: the temporary directory has no node_modules of its own.
      `import { checkConfirmationReader } from ${JSON.stringify(Bun.resolveSync("@libredb/provider-sdk/testing", import.meta.dir))};`,
      `import { rabbitmqConfirmation } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/confirmation.ts"))};`,
      `const report = checkConfirmationReader(rabbitmqConfirmation, ${JSON.stringify({ ...CORPUS, maxTextBytes, operations })});`,
      'process.stdout.write(JSON.stringify(report) + "\\n");',
      "",
    ].join("\n"),
  );
  const build = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", outdir: dir });
  if (!build.success) throw new Error(`Bun.build could not bundle the check's child: ${build.logs.join("\n")}`);
  childModule = path.join(dir, "confirmation-reader-check.js");
}, BOUND_MS);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test(
  "the confirmation reader passes the SDK's check in a bounded Node child, at Studio's 1 MiB ceiling",
  () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("No node on PATH: the confirmation reader check runs under Node");
    const run = runConfirmationReaderCheck({ node, module: childModule, heapLimitMiB: 512, timeoutMs: 150_000 });
    if (run.kind !== "checked") throw new Error(`the check's child ended: ${JSON.stringify(run)}`);
    expect(run.report.findings).toEqual([]);
    expect(run.report.inputs).toBe(confirmationReaderCorpus({ ...CORPUS, maxTextBytes }).length);
  },
  BOUND_MS,
);
