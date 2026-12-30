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
  type TunnelFarEnd,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { exasolProviderImpl } from "../../src/provider";
import { SIGN_IN } from "./credentials";
import { passThroughEgress } from "./egress";
import { MATERIAL } from "./fake-exasol";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export function served() {
  const impl = exasolProviderImpl() as ProviderImpl<unknown>;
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
  /** The TLS of the connection: the test server's own authority where a test says nothing. */
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
  readonly timezone?: string;
  readonly statementTimeoutMs?: number;
  readonly policy?: Partial<OpenPolicy>;
}

/** The open of a connection to `port` of this machine. */
export function openContext(port: number, opening: Opening = {}): OpenContext {
  const { connection, tls, tunnelFarEnd, timezone, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine: "exasol",
    connectionId: "exasol-test",
    connection: { host: "127.0.0.1", port, ...SIGN_IN, ...connection },
    tls: tls ?? { mode: "verify-full", caCert: MATERIAL.ca },
    ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
    ...(timezone === undefined ? {} : { timezone }),
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, ...policy },
  };
}

export interface Refusal {
  readonly kind: unknown;
  readonly outcome?: unknown;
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
  return {
    kind: own?.kind,
    ...(own?.outcome === undefined ? {} : { outcome: own.outcome }),
    message: error.message,
  };
}

export interface ReadResult {
  readonly rows: readonly (readonly unknown[])[];
  readonly rowCount?: number;
  readonly warnings: readonly string[];
}

/** The rows of the one result of an answer, read to the end of the page and closed. */
export async function readAll(answer: ExecuteAnswer): Promise<ReadResult> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as the host asks.
    const batch = await result.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: encodedRowBytes });
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  const end = await result.close();
  const rowCount = result.rowCount ?? end?.rowCount;
  return {
    rows,
    ...(rowCount === undefined ? {} : { rowCount }),
    warnings: (end?.warnings ?? []).map(({ message }) => message),
  };
}
