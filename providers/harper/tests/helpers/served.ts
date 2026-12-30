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
  type PageBound,
  type ProviderImpl,
  type SocketEgress,
  type TlsSettings,
  type TunnelFarEnd,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { HARPER_FUNCTIONS } from "../../src/cell-edit";
import { harperProviderImpl } from "../../src/provider";
import { SIGN_IN } from "./credentials";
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
  const impl = harperProviderImpl() as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, HARPER_FUNCTIONS));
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
    engine: "harper",
    connectionId: "harper-test",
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

const measure = (row: readonly unknown[]) => encodedRowBytes(row);

/** The next rows of the one result of an answer. */
async function pull({ results }: Pick<ExecuteAnswer, "results">, maxRows = 100_000) {
  const [result] = results;
  if (result === undefined || results.length !== 1) throw new Error("expected one result");
  return result.next({ maxRows, maxBytes: 64 * 1_048_576, measure });
}

/** Every row of the one result of an answer. */
async function readAll(answer: Pick<ExecuteAnswer, "results">) {
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other, as the host makes them.
    const batch = await pull(answer);
    rows.push(...batch.rows);
    done = batch.done;
  }
  await answer.results[0]?.close();
  return rows;
}

export type Served = ReturnType<typeof served>;
export type Handle = Awaited<ReturnType<Served["open"]>>["handle"];

/** Runs `statement`, and answers its rows, its warnings and the number of rows it changed. */
export async function run(
  provider: Served,
  handle: Handle,
  statement: string,
  call: CallOptions & { runId?: string; page?: PageBound } = {},
) {
  const { runId, page = { unlimited: true }, ...options } = call;
  const answer = await provider.console.execute(
    handle,
    { statement, page, ...(runId === undefined ? {} : { runId }) },
    callContext(options),
  );
  const [result] = answer.results;
  return {
    columns: result?.columns.map(({ name }) => name),
    rows: await readAll(answer),
    warnings: answer.warnings.map(({ message }) => message),
    changed: result?.rowCount,
    pageApplied: answer.pageApplied,
  };
}

// oxlint-disable-next-line typescript/no-explicit-any -- an answer whose members a test names; a wrong one fails there.
export type Loose = any;

/** What the tree answers to `request`. */
export const treeOf = async (provider: Served, handle: Handle, request: object): Promise<Loose> =>
  provider.objects?.tree?.(handle, request as never, callContext());

/** What the panel `panel` holds. */
export const panelOf = async (provider: Served, handle: Handle, panel: "overview" | "tables"): Promise<Loose> =>
  Object.values((await provider.monitoring?.panel?.(handle, { panel }, callContext())) ?? {})[0];
