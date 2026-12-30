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
  type ExecuteRequest,
  type HealthInfo,
  type MonitoringPanelAnswer,
  type MonitoringPanelRequest,
  type OpenContext,
  type OpenPolicy,
  type ProviderImpl,
  type ResultSource,
  type SocketEgress,
  type TlsSettings,
  type TransactionAnswer,
  type TransactionRequest,
  type TreeAnswerOf,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { cubridProviderImpl } from "../../src/provider";
import { LOOPBACK_EGRESS, PASSWORD } from "./endpoint";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export interface CallOptions {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  /** The egress service a call carries; null for none. */
  readonly egress?: SocketEgress | null;
}

export function callContext({ deadlineMs = 20_000, signal, egress = LOOPBACK_EGRESS }: CallOptions = {}): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: signal ?? new AbortController().signal,
    env: envReader([], () => undefined),
    ...(egress === null ? {} : { socketEgress: egress }),
  };
}

export interface Opening extends CallOptions {
  readonly connection?: OpenContext["connection"];
  readonly tls?: TlsSettings;
  readonly policy?: Partial<OpenPolicy>;
  readonly seedId?: string;
  readonly tunnelFarEnd?: OpenContext["tunnelFarEnd"];
}

/** The open of a connection to `port` of this machine. */
export function openContext(port: number, opening: Opening = {}): OpenContext {
  const { connection, tls, policy, seedId, tunnelFarEnd, ...call } = opening;
  return {
    ...callContext(call),
    engine: "cubrid",
    connectionId: "cubrid-test",
    connection: {
      host: "127.0.0.1",
      port,
      database: "demodb",
      user: "alice",
      password: PASSWORD,
      allowInsecureAuth: true,
      ...connection,
    },
    ...(tls === undefined ? {} : { tls }),
    ...(seedId === undefined ? {} : { seedId }),
    ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, ...policy },
  };
}

export interface Refusal {
  readonly kind: unknown;
  readonly message: string;
  readonly outcome?: unknown;
  readonly engineCode?: unknown;
  readonly sqlState?: unknown;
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
  return { kind: undefined, ...own, message: error.message, ...(position === undefined ? {} : { position }) };
}

export type Row = readonly unknown[];

/** Every row of a result, read in pulls of at most `maxRows`, and the source closed. */
export async function rowsOf(source: ResultSource | undefined, maxRows = 100_000): Promise<Row[]> {
  if (source === undefined) throw new Error("expected a result");
  const rows: Row[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await source.next({
      maxRows,
      maxBytes: 64 * 1_048_576,
      measure: encodedRowBytes,
      readsNextRowBytes: true,
    });
    rows.push(...batch.rows);
    if (batch.done) break;
  }
  await source.close();
  return rows;
}

/** The record over one open connection. */
export interface Opened {
  readonly handle: unknown;
  readonly answer: {
    readonly serverVersion?: string;
    readonly engineUser?: string;
    readonly cautions?: unknown;
    readonly refine?: unknown;
  };
  execute(statement: string, request?: Partial<ExecuteRequest>, call?: CallOptions): Promise<ExecuteAnswer>;
  /** The rows of a statement, all of them. */
  rows(statement: string, request?: Partial<ExecuteRequest>): Promise<Row[]>;
  cancel(runId: string): Promise<boolean>;
  endScope(scope: string): Promise<void>;
  tree<R extends TreeRequest>(request: R, call?: CallOptions): Promise<TreeAnswerOf<R["action"]>>;
  source(path: readonly string[], kind: string): Promise<string>;
  health(): Promise<HealthInfo>;
  panel(request: MonitoringPanelRequest): Promise<MonitoringPanelAnswer>;
  transaction(request: TransactionRequest, call?: CallOptions): Promise<TransactionAnswer>;
  close(): Promise<void>;
}

const impl = serve(defineProvider(manifest, cubridProviderImpl() as ProviderImpl<unknown>));

export function open(port: number, opening: Opening = {}) {
  return impl.open(openContext(port, opening));
}

export async function opened(port: number, opening: Opening = {}): Promise<Opened> {
  const { handle, ...answer } = await open(port, opening);
  const { console: editor, monitoring, objects } = impl;
  if (
    editor?.cancel === undefined ||
    editor.endScope === undefined ||
    objects?.tree === undefined ||
    monitoring?.panel === undefined ||
    editor.transaction === undefined
  ) {
    throw new Error("the record lacks a call its manifest offers");
  }
  const { tree, source } = objects;
  const execute: Opened["execute"] = (statement, request = {}, call = {}) =>
    editor.execute(handle, { statement, page: { limit: 1_000, offset: 0 }, ...request }, callContext(call));
  return {
    handle,
    answer,
    execute,
    rows: async (statement, request) => rowsOf((await execute(statement, request)).results[0]),
    cancel: async (runId) => (await editor.cancel?.(handle, { runId }, callContext()))?.cancelled === true,
    endScope: async (scope) => void (await editor.endScope?.(handle, { scope }, callContext())),
    tree: async (request, call) => (await tree(handle, request, callContext(call))) as never,
    source: async (path, kind) => {
      const [part] = (await source?.(handle, { path, kind }, callContext()))?.parts ?? [];
      return part !== undefined && "text" in part ? part.text : "";
    },
    health: () => impl.health(handle, callContext()),
    panel: async (request) => (await monitoring.panel?.(handle, request, callContext())) as MonitoringPanelAnswer,
    transaction: async (request, call) =>
      (await editor.transaction?.(handle, request, callContext(call))) as TransactionAnswer,
    close: async () => impl.close(handle, callContext()),
  };
}
