/**
 * The package's confirmation reader under the SDK's own check, as Studio calls it: on its server, for every statement
 * a run reads, of at most the SDK's 1 MiB. It must not throw, answer outside its form, answer one statement in two ways
 * or take longer than the SDK's budget. Each child reads the corpus with no connection or with one, in Node.js under a
 * heap and a time of its own.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ConfirmationConnection, confirmationConnection } from "@libredb/provider-sdk/calls";
import { confirmationReaderCorpus, runConfirmationReaderCheck } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };

const { operations, maxTextBytes } = manifest.engines[0].statementLanguageData.confirmation;
const CORPUS = {
  seeds: [
    '{"messages": {"topic": "acme/shop/orders", "from": "last", "limit": 50, "mayOpen": true}}',
    '{"messages": {"topic": "acme/shop/orders", "mayOpen": false, "mayOpen": true}}',
    '{"messages": {"topic": "persistent://acme/shop/orders", "from": {"id": "49:201:12"}, "partition": 3}}',
    '{"messages": {"topic": "acme/shop/orders", "from": {"time": "2026-12-01T00:00:00Z"}}}',
    '{"subscriptions": {"topic": "acme/shop/orders", "mayOpen": tru',
    "mayOpen",
  ],
  tokens: ["{", "}", "[", '"', "\\", ",", ":", '"mayOpen"', '"topic"', "true", " ", "\\u004f", "1"],
  seed: 1,
};

/** The engine declares no field of its own, so the mode is all there is to tell. */
const connectionOf = (readOnly: boolean) =>
  confirmationConnection({ readOnly, fieldClasses: [], hostPathFields: [], values: {} });
/** The connection each check tells the reader, by the case's name. */
const CONNECTIONS: Readonly<Record<string, ConfirmationConnection | undefined>> = {
  "no-connection": undefined,
  writes: connectionOf(false),
  "read-only": connectionOf(true),
};
const BOUND_MS = 180_000;
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "pulsar-confirmation-reader-check-"));
  const entries = Object.entries(CONNECTIONS).map(([name, connection]) => {
    const entry = path.join(dir, `${name}.ts`);
    writeFileSync(
      entry,
      [
        // The SDK as this package resolves it: the temporary directory has no node_modules of its own.
        `import { checkConfirmationReader } from ${JSON.stringify(Bun.resolveSync("@libredb/provider-sdk/testing", import.meta.dir))};`,
        `import { pulsarConfirmation } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/confirmation.ts"))};`,
        `const report = checkConfirmationReader(pulsarConfirmation, ${JSON.stringify({ ...CORPUS, maxTextBytes, operations, connection })});`,
        'process.stdout.write(JSON.stringify(report) + "\\n");',
        "",
      ].join("\n"),
    );
    return entry;
  });
  const build = await Bun.build({ entrypoints: entries, target: "node", format: "esm", outdir: dir, root: dir });
  if (!build.success) throw new Error(`Bun.build could not bundle the check's children: ${build.logs.join("\n")}`);
}, BOUND_MS);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test.each(Object.keys(CONNECTIONS))(
  "the confirmation reader passes the SDK's check in a bounded Node child, at Studio's 1 MiB ceiling: %s",
  (name) => {
    const node = Bun.which("node");
    if (node === null) throw new Error("No node on PATH: the confirmation reader check runs under Node");
    const run = runConfirmationReaderCheck({
      node,
      module: path.join(dir, `${name}.js`),
      heapLimitMiB: 512,
      timeoutMs: 150_000,
    });
    if (run.kind !== "checked") throw new Error(`the check's child ended: ${JSON.stringify(run)}`);
    expect(run.report.findings).toEqual([]);
    expect(run.report.inputs).toBe(confirmationReaderCorpus({ ...CORPUS, maxTextBytes }).length);
  },
  BOUND_MS,
);
