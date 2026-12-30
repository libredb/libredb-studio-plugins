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
import { irisProviderImpl } from "../../src/provider";
import { IRIS_FUNCTIONS } from "../../src/sql-writing";
import { SIGN_IN } from "./credentials";
import { passThroughEgress } from "./egress";
import { fakeServer, type Handler } from "./fake-server";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export function served() {
  const impl = irisProviderImpl() as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, IRIS_FUNCTIONS));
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
    engine: "iris",
    connectionId: "iris-test",
    connection: { host: "127.0.0.1", port, ...SIGN_IN, ...connection },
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
  const position = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value as number | undefined;
  return {
    kind: own?.kind,
    ...(own?.outcome === undefined ? {} : { outcome: own.outcome }),
    ...(position === undefined ? {} : { position }),
    message: error.message,
  };
}

/** Waits until `holds` answers true, looking again every few milliseconds. */
export async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one look after the other.
  while (!holds()) await Bun.sleep(2);
}

/** A connection to a server of its own, closed with it, over which `call` makes each call with its own context. */
export async function connected(answers: Readonly<Record<string, Handler>> = {}, opening: Opening = {}) {
  const server = await fakeServer(answers);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening)).catch(async (error: unknown) => {
    await server.close();
    throw error;
  });
  const close = async (): Promise<void> => {
    await record.close(handle, callContext());
    await server.close();
  };
  return { server, record, handle, close };
}

const measure = (row: readonly unknown[]) => encodedRowBytes(row);

/** The next rows of the one result of an answer. */
async function pull({ results }: Pick<ExecuteAnswer, "results">, maxRows = 100_000) {
  const [result] = results;
  if (result === undefined || results.length !== 1) throw new Error("expected one result");
  return result.next({ maxRows, maxBytes: 64 * 1_048_576, measure });
}

/** Every row of the one result of an answer, and what its close states. */
export async function readAll(answer: Pick<ExecuteAnswer, "results">) {
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other, as the host makes them.
    const batch = await pull(answer);
    rows.push(...batch.rows);
    done = batch.done;
  }
  return { rows, end: await answer.results[0]?.close() };
}
