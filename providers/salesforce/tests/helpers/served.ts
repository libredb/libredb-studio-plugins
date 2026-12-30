/**
 * The record as Studio's host reaches it: served through the SDK's `serve`, opened with an editor's policy, each call
 * with its own deadline. A refusal is read as the host reads it, by its kind and its words.
 */
import {
  type CallContext,
  defineProvider,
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
import { SALESFORCE_FUNCTIONS } from "../../src/functions";
import { salesforceProviderImpl } from "../../src/provider";
import { FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";
import { type ReadResult, readAll } from "./run";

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
  const impl = salesforceProviderImpl({ origin }) as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, SALESFORCE_FUNCTIONS));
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
    engine: "salesforce",
    connectionId: "salesforce-test",
    connection: { ...FIELDS, ...connection },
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
  readonly message: string;
  readonly position?: unknown;
  readonly engineCode?: unknown;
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
    ...(position === undefined ? {} : { position }),
    ...(own?.engineCode === undefined ? {} : { engineCode: own.engineCode }),
    message: error.message,
  };
}

/** The one result of an answer, read to its end. */
export function resultOf(answer: ExecuteAnswer): Promise<ReadResult> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  return readAll(result);
}
