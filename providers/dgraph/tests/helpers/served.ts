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
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { DGRAPH_FUNCTIONS } from "../../src/functions";
import { dgraphProviderImpl } from "../../src/provider";
import { passThroughEgress } from "./egress";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export function served() {
  const impl = dgraphProviderImpl() as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, DGRAPH_FUNCTIONS));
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
  readonly tunnelFarEnd?: TunnelFarEnd;
  readonly statementTimeoutMs?: number;
  readonly policy?: Partial<OpenPolicy>;
}

/** The open of a connection to `port` of this machine. */
export function openContext(port: number, opening: Opening = {}): OpenContext {
  const { connection, tls, tunnelFarEnd, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine: "dgraph",
    connectionId: "dgraph-test",
    connection: { host: "127.0.0.1", port, ...connection },
    ...(tls === undefined ? {} : { tls }),
    ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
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
  /** Where the fault stands in the text, from 1. */
  readonly position?: unknown;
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
  const position: unknown = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value;
  return {
    kind: own?.kind,
    ...(own?.outcome === undefined ? {} : { outcome: own.outcome }),
    message: error.message,
    ...(position === undefined ? {} : { position }),
  };
}

export interface Read {
  /** The rows as records by column, without the fields a node does not have. */
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  /** What the answer and its end warn of. */
  readonly warnings: readonly string[];
  readonly rowCount?: number;
}

/** The one result of an answer, read to its end. */
export async function readAll(answer: ExecuteAnswer): Promise<Read> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const columns = [...result.columns];
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- each batch follows the one before.
    const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1_048_576, measure });
    columns.push(...(batch.newColumns ?? []));
    rows.push(...batch.rows);
    done = batch.done;
  }
  const end = await result.close();
  return {
    rows: rows.map((row) => {
      const cells = columns.map(({ name }, at) => [name, row[at]] as const);
      return Object.fromEntries(cells.filter(([, cell]) => cell !== undefined));
    }),
    warnings: [...(answer.warnings ?? []), ...(end?.warnings ?? [])].map(({ message }) => message),
    ...(end?.rowCount === undefined ? {} : { rowCount: end.rowCount }),
  };
}
