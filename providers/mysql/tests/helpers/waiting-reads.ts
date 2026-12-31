/**
 * Reads one row with a large document in each of two statements of an assistant, all at once, over the real driver and
 * a small MySQL server that ends each only once every row was measured. The test that starts this bundles it for
 * Node.js, and lets it call the garbage collector.
 *
 * It writes how many documents were made and how many of them still stand while the statements wait for their ends, and
 * then what the statements answered: how many items each document has.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type CallContext,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MYSQL_FUNCTIONS } from "../../src/overlay";
import { mysqlProviderImpl } from "../../src/provider";
import { openContext, recordingEgress } from "./open-context";
import { columns, endOfRows, failure, rows as rowsOf, type WireStep, wireServer } from "./wire-server";

const JSON_TYPE = 245;
const VAR_STRING = 253;
/** As many as a session has connections for them. */
const READS = 2;
const STATEMENT = "SELECT doc FROM documents";
const ITEMS = 100_000;
const DOCUMENT = JSON.stringify(Array.from({ length: ITEMS }, () => [1]));

const made: WeakRef<object>[] = [];
const measured = Promise.withResolvers<void>();
const parse = JSON.parse;
JSON.parse = (text, reviver) => {
  const value: unknown = parse(text, reviver);
  if (text.length === DOCUMENT.length) {
    made.push(new WeakRef(value as object));
    if (made.length === READS) measured.resolve();
  }
  return value;
};

const counted = measured.promise.then(async () => {
  // Every statement waits by now, and nothing of a read is left on the stack.
  await sleep(50);
  (globalThis as { gc?: () => void }).gc!();
  return { made: made.length, standing: made.filter((document) => document.deref() !== undefined).length };
});

const waits: WireStep = async (...on) => {
  await counted;
  await endOfRows()(...on);
};
const oneValue = (name: string, value: string) => [columns([[name, VAR_STRING]]), rowsOf([[value]]), endOfRows()];
const server = await wireServer((sql) => {
  if (sql === STATEMENT) return [columns([["doc", JSON_TYPE]]), rowsOf([[DOCUMENT]]), waits];
  if (sql === "SELECT VERSION() AS version") return oneValue("version", "8.4.0");
  if (sql === "SELECT @@version_comment AS version_comment") {
    return oneValue("version_comment", "MySQL Community Server - GPL");
  }
  if (sql === "SELECT dolt_version() AS version") {
    return [failure(1305, "FUNCTION app.dolt_version does not exist")];
  }
  if (sql === "SHOW GRANTS") return oneValue("Grants", "GRANT USAGE ON *.* TO `reader`@`%`");
  return undefined;
});
const provider = serve(defineProvider(manifest, mysqlProviderImpl(), MYSQL_FUNCTIONS));
const context = (): CallContext => ({
  deadline: Date.now() + 15_000,
  signal: AbortSignal.timeout(15_000),
  env: envReader([], () => undefined),
  socketEgress: recordingEgress(),
});
const { handle } = await provider.open(
  openContext(
    { host: "db.example.test", port: server.port, user: "reader", password: randomUUID(), database: "app" },
    {
      policy: {
        readOnly: true,
        sendsStatements: true,
        allowExternalFileAccess: false,
        refuseWrites: false,
        managed: false,
        literalSeedFile: false,
      },
    },
  ),
);
const readOnly = { budget: { maxRows: 10, maxBytes: 1_048_576 } };
const answered = await Promise.all(
  Array.from({ length: READS }, async () => {
    const { results } = await provider.console.execute(
      handle,
      { statement: STATEMENT, page: { unlimited: true }, readOnly },
      context(),
    );
    const source = results[0] as ResultSource;
    const { rows } = await source.next({ maxRows: 10, maxBytes: 1_048_576, measure: encodedRowBytes });
    await source.close();
    return (rows[0]![0] as unknown[]).length;
  }),
);
console.log(JSON.stringify({ ...(await counted), answered }));
await provider.close(handle, context());
await server.close();
