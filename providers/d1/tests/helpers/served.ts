/**
 * The record as Studio's host reaches it, for the package's tests: served through the SDK's `serve`, its requests sent
 * over plain HTTP to the loopback stand-in (tests/helpers/d1-server.ts) in place of Cloudflare's API, and every answer
 * and refusal read as the host reads it.
 */
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import {
  type CallContext,
  type ConnectionFieldValues,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type OpenContext,
  type OpenPolicy,
  type ProviderImpl,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { type ServedHandle, serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { d1ProviderImpl } from "../../src/provider";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const DATABASE_ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
export const TOKEN = "d1-test-token";

/** A stand-in egress service whose lookup is the runtime's own, for a test that dials a loopback listener. */
const LOOPBACK_EGRESS = { lookup: (): LookupFunction => dnsLookup as unknown as LookupFunction };

export function callContext(deadlineMs = 30_000): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: AbortSignal.timeout(deadlineMs),
    env: envReader([], () => undefined),
    socketEgress: LOOPBACK_EGRESS,
  };
}

/** The open context of a connection holding the test's account, database and token, with `connection` over them. */
export function openContext(connection: ConnectionFieldValues = {}): OpenContext {
  return {
    ...callContext(),
    engine: "d1",
    connectionId: "d1-unit",
    connection: Object.fromEntries(
      Object.entries({ accountId: ACCOUNT_ID, database: DATABASE_ID, password: TOKEN, ...connection }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
  };
}

/** The served record, its requests sent to the stand-in at `port` over plain HTTP. */
export function served(port: number): ProviderImpl<ServedHandle> {
  return serve(defineProvider(manifest, d1ProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port } })));
}

/** A served session opened against the stand-in at `port`. */
export async function opened(port: number, connection: ConnectionFieldValues = {}) {
  const provider = served(port);
  const { handle, serverVersion } = await provider.open(openContext(connection));
  return { provider, handle, serverVersion };
}

/** Every result of an execute answer: its column names, its rows and its row count. */
export async function resultsOf(answer: ExecuteAnswer) {
  return Promise.all(
    answer.results.map(async (result) => {
      const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1024 * 1024, measure: encodedRowBytes });
      return {
        fields: result.columns.map((column) => column.name),
        rows: batch.rows,
        rowCount: result.rowCount,
      };
    }),
  );
}

/** The console's run of `statement` on an editor session. */
export async function run(provider: ProviderImpl<ServedHandle>, handle: ServedHandle, statement: string) {
  return provider.console.execute(handle, { statement, page: { limit: 100_000, offset: 0 } }, callContext());
}

/** What a promise rejected with. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error,
  );
}

/** The kind and the message of a refusal, as the host reads them. */
export function refusalOf(error: unknown): { readonly kind: unknown; readonly message: string } {
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const record = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as { kind?: unknown } | undefined;
  return { kind: record?.kind, message: error.message };
}
