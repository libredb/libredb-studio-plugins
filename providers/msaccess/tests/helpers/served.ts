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
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MSACCESS_FUNCTIONS } from "../../src/functions";
import type { Limits } from "../../src/limits";
import { msaccessProviderImpl } from "../../src/provider";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export interface Serving {
  readonly program?: string;
  readonly limits?: Partial<Limits>;
}

export async function served({ program, limits }: Serving = {}) {
  const options = {
    program: program ?? (await (await import("./reader")).builtReader()),
    ...(limits === undefined ? {} : { limits }),
  };
  const impl = msaccessProviderImpl(options) as ProviderImpl<unknown>;
  return serve(defineProvider(manifest, impl, MSACCESS_FUNCTIONS));
}

export interface CallOptions {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export function callContext({ deadlineMs = 20_000, signal }: CallOptions = {}): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: signal ?? new AbortController().signal,
    env: envReader(manifest.runtime.env, (name) => process.env[name]),
  };
}

export function openContext(file: string | undefined, password?: string, call: CallOptions = {}): OpenContext {
  return {
    ...callContext(call),
    engine: "msaccess",
    connectionId: "msaccess-test",
    connection: { database: "/as/typed.accdb", ...(password === undefined ? {} : { password }) },
    ...(file === undefined ? {} : { admittedFile: file }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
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

export const page = (limit: number, offset = 0): PageBound => ({ limit, offset });

/** One pull of a result, as the host does one. */
export const pull = (result: ResultSource, maxRows = 100_000) =>
  result.next({ maxRows, maxBytes: 64 * 1_048_576, measure: encodedRowBytes });

export function resultOf(answer: ExecuteAnswer): ResultSource {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  return result;
}

/** All rows of an answer, with the number of rows it states and all it warns of. */
export async function readAll(answer: ExecuteAnswer) {
  const result = resultOf(answer);
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    const batch = await pull(result);
    rows.push(...batch.rows);
    done = batch.done;
  }
  const end = (await result.close()) ?? {};
  return {
    rows,
    columns: result.columns,
    rowCount: end.rowCount ?? result.rowCount,
    warnings: [...(answer.warnings ?? []), ...(end.warnings ?? [])].map(({ message }) => message),
  };
}
