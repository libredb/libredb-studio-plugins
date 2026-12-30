/**
 * The record as Studio's host reaches it: served through the SDK's `serve`, opened with an editor's policy, each call
 * with its own deadline. A refusal is read as the host reads it, by its kind and its words.
 */
import {
  type CallContext,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type OpenContext,
  type OpenPolicy,
  type ProviderImpl,
  type SocketEgress,
  type TlsSettings,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { dremioProviderImpl } from "../../src/provider";
import { PASSWORD_FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

/** The record as it is published, but that it reaches the scripted server at `port` whatever host a connection names. */
export function served(port: number) {
  const origin = { scheme: "http", host: "127.0.0.1", port } as const;
  const impl = dremioProviderImpl({ origin }) as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl));
}

export interface CallOptions {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  /** The egress service a call carries; null for none. */
  readonly egress?: SocketEgress | null;
}

export function callContext({
  deadlineMs = 20_000,
  signal,
  egress = passThroughEgress(),
}: CallOptions = {}): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: signal ?? new AbortController().signal,
    env: envReader([], () => undefined),
    ...(egress === null ? {} : { socketEgress: egress }),
  };
}

export interface Opening extends CallOptions {
  readonly connection?: Readonly<Record<string, string | number | boolean>>;
  readonly tls?: TlsSettings;
  readonly statementTimeoutMs?: number;
  readonly policy?: Partial<OpenPolicy>;
}

export function openContext(opening: Opening = {}): OpenContext {
  const { connection, tls, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine: "dremio",
    connectionId: "dremio-test",
    connection: { ...PASSWORD_FIELDS, ...connection },
    ...(tls === undefined ? {} : { tls }),
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, ...policy },
  };
}

export interface Refusal {
  readonly kind: unknown;
  readonly outcome?: unknown;
  readonly position?: unknown;
  readonly message: string;
}

/** What a call was refused with, as the host reads it. */
export async function refusalOf(call: Promise<unknown> | undefined): Promise<Refusal> {
  const error = await (call ?? Promise.reject(new Error("the call is not served"))).then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)}`);
    },
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const own = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as Refusal | undefined;
  const position = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value as unknown;
  return {
    kind: own?.kind,
    ...(own?.outcome === undefined ? {} : { outcome: own.outcome }),
    ...(position === undefined ? {} : { position }),
    message: error.message,
  };
}

/** The one result of an answer as records by column. */
export async function rowsOf(answer: ExecuteAnswer): Promise<Record<string, unknown>[]> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const rows: (readonly unknown[])[] = [];
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
      const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1_048_576, measure });
      rows.push(...batch.rows);
      ({ done } = batch);
    }
  } finally {
    await result.close();
  }
  return rows.map((row) => {
    const cells = result.columns.map(({ name }, at) => [name, row[at]] as const);
    return Object.fromEntries(cells.filter(([, cell]) => cell !== undefined));
  });
}
