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
import { ACTIVEMQ_FUNCTIONS } from "../../src/functions";
import type { EngineId } from "../../src/product";
import { activemqProviderImpl } from "../../src/provider";
import { USER_FIELDS } from "./credentials";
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
  const impl = activemqProviderImpl() as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, ACTIVEMQ_FUNCTIONS));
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
  /** Apache Artemis where nothing is said. */
  readonly engine?: EngineId;
  readonly connection?: Readonly<Record<string, string | number | boolean>>;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
  readonly statementTimeoutMs?: number;
  readonly policy?: Partial<OpenPolicy>;
}

/** The open of a connection to `port` of this machine. */
export function openContext(port: number, opening: Opening = {}): OpenContext {
  const { engine = "artemis", connection, tls, tunnelFarEnd, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine,
    connectionId: "activemq-test",
    connection: { host: "127.0.0.1", port, ...USER_FIELDS, ...connection },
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

/** The sentences an answer has beside its rows. */
export const warningsOf = ({ warnings = [] }: ExecuteAnswer): string[] => warnings.map(({ message }) => message);

/** The one result of an answer as records by column, without the fields a message does not have. */
export async function rowsOf(answer: ExecuteAnswer): Promise<Record<string, unknown>[]> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const columns = [...result.columns];
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
    const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1_048_576, measure });
    columns.push(...(batch.newColumns ?? []));
    rows.push(...batch.rows);
    done = batch.done;
  }
  await result.close();
  return rows.map((row) => {
    const cells = columns.map(({ name }, at) => [name, row[at]] as const);
    return Object.fromEntries(cells.filter(([, cell]) => cell !== undefined));
  });
}
