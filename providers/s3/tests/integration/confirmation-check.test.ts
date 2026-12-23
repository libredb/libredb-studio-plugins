/**
 * The package's confirmation reader under the SDK's confirmation reader check, as a package author runs it before
 * shipping: Studio calls `s3Confirmation` synchronously on its server for every statement a run reads, on a text
 * of at most the language's `maxTextBytes`, so it must not throw, answer outside its form, name an operation the
 * language does not declare, answer one statement two ways, or take longer than the SDK's budget for its text. The
 * confirmation read is the manifest's one engine's, s3.
 *
 * The corpus is tests/helpers/reader-corpus.ts's confirmation options, the boundary statements and the rule texts as
 * seeds with the request corpus's tokens, bound by the manifest's `confirmation.maxTextBytes`, and the declared
 * operations are the manifest's. The corpus is read with no connection and with each one of `CONNECTIONS`, built by the
 * SDK's `confirmationConnection` as Studio builds it, one child each. The check runs in a Node child under a 256 MiB
 * heap and a 60 s time limit (`runConfirmationReaderCheck`), on a module bundled here with Bun.build for Node from a
 * temporary entry that imports
 * the reader, its corpus and the manifest by their paths, as reader-check.test bundles its child: Node loads no
 * TypeScript source, and a reader that never returns or allocates without bound must end the child, never this
 * process. The SDK reads the child's last line of standard output with a trailing carriage return removed, as Node on
 * Windows ends lines with CRLF.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ConfirmationConnection,
  type ConnectionFieldValues,
  confirmationConnection,
} from "@libredb/provider-sdk/calls";
import { confirmationReaderCorpus, runConfirmationReaderCheck } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { CONFIRMATION_CORPUS } from "../helpers/reader-corpus";

const BOUND_MS = 120_000;
const confirmation = manifest.engines[0]?.statementLanguageData?.confirmation;
if (confirmation == null) throw new Error("The manifest states no confirmation for the s3 engine.");

/** The connection each check tells the reader, by the case's name: the defaults, one that writes, and a seed's. */
const connectionOf = (values: ConnectionFieldValues, held: { readOnly: boolean; seedId?: string }) =>
  confirmationConnection({
    ...held,
    fieldClasses: (manifest.engines[0]?.connection.declaredFields ?? []).map(({ name }) => ({
      field: name,
      class: "public",
    })),
    hostPathFields: [],
    values,
  });
const CONNECTIONS: Readonly<Record<string, ConfirmationConnection | undefined>> = {
  "no-connection": undefined,
  defaults: connectionOf({}, { readOnly: false }),
  "writes-allowed": connectionOf({ writes: "allow" }, { readOnly: false }),
  "read-only-seed": connectionOf({ writes: "allow" }, { readOnly: true, seedId: "s1" }),
};
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "s3-confirmation-reader-check-"));
  const at = (relative: string) => JSON.stringify(path.resolve(import.meta.dir, relative));
  const entries = Object.entries(CONNECTIONS).map(([name, connection]) => {
    const entry = path.join(dir, `${name}.ts`);
    const lines = [
      // The SDK as this package resolves it: the temporary directory has no node_modules of its own.
      `import { checkConfirmationReader } from ${JSON.stringify(Bun.resolveSync("@libredb/provider-sdk/testing", import.meta.dir))};`,
      `import manifest from ${at("../../libredb-provider.json")} with { type: "json" };`,
      `import { s3Confirmation } from ${at("../../src/confirmation.ts")};`,
      `import { CONFIRMATION_CORPUS } from ${at("../helpers/reader-corpus.ts")};`,
      "const confirmation = manifest.engines[0].statementLanguageData.confirmation;",
      "const report = checkConfirmationReader(s3Confirmation, {",
      "  seeds: CONFIRMATION_CORPUS.seeds,",
      "  tokens: CONFIRMATION_CORPUS.tokens,",
      "  seed: CONFIRMATION_CORPUS.seed,",
      "  maxTextBytes: confirmation.maxTextBytes,",
      "  operations: confirmation.operations,",
      ...(connection === undefined ? [] : [`  connection: ${JSON.stringify(connection)},`]),
      "});",
      'process.stdout.write(JSON.stringify(report) + "\\n");',
      "",
    ];
    writeFileSync(entry, lines.join("\n"));
    return entry;
  });
  const build = await Bun.build({ entrypoints: entries, target: "node", format: "esm", outdir: dir, root: dir });
  if (!build.success) throw new Error(`Bun.build could not bundle the check's children: ${build.logs.join("\n")}`);
}, BOUND_MS);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the confirmation reader check", () => {
  test.each(Object.keys(CONNECTIONS))(
    "the confirmation reader passes the SDK's confirmation reader check in a bounded Node child: %s",
    (name) => {
      const node = Bun.which("node");
      if (node === null) throw new Error("No node on PATH: the confirmation reader check runs under Node");
      const run = runConfirmationReaderCheck({
        node,
        module: path.join(dir, `${name}.js`),
        heapLimitMiB: 256,
        timeoutMs: 60_000,
      });
      if (run.kind !== "checked") throw new Error(`the check's child ended: ${JSON.stringify(run)}`);
      expect(run.report.findings).toEqual([]);
      expect(run.report.inputs).toBe(
        confirmationReaderCorpus({
          seeds: CONFIRMATION_CORPUS.seeds,
          tokens: CONFIRMATION_CORPUS.tokens,
          seed: CONFIRMATION_CORPUS.seed,
          maxTextBytes: confirmation.maxTextBytes,
        }).length,
      );
    },
    BOUND_MS,
  );
});
