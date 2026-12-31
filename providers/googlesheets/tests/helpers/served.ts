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
  type ResultSource,
  type SocketEgress,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { GOOGLE_SHEETS_FUNCTIONS } from "../../src/functions";
import { googleSheetsProviderImpl } from "../../src/provider";
import { originOf } from "./client-of";
import { fields } from "./credentials";
import { passThroughEgress } from "./egress";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

/** The record as it is published, but that it reaches the scripted server at `port`. */
export function served(port: number) {
  const impl = googleSheetsProviderImpl({ tokenOrigin: originOf(port), apiOrigin: originOf(port) });
  return serve(defineProvider(manifest, impl as ProviderImpl<unknown>, GOOGLE_SHEETS_FUNCTIONS));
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
  readonly connection?: Readonly<Record<string, string>>;
  readonly statementTimeoutMs?: number;
}

export function openContext(opening: Opening = {}): OpenContext {
  const { connection, statementTimeoutMs, ...call } = opening;
  return {
    ...callContext(call),
    engine: "googlesheets",
    connectionId: "googlesheets-test",
    connection: { ...fields(), ...connection },
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
  };
}

export interface Refusal {
  readonly kind: unknown;
  readonly outcome?: unknown;
  readonly engineCode?: unknown;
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
    ...(own?.engineCode === undefined ? {} : { engineCode: own.engineCode }),
    message: error.message,
  };
}

const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
/** One pull of the host's. */
export const pull = (result: ResultSource, maxRows = 100_000) =>
  result.next({ maxRows, maxBytes: 64 * 1_048_576, measure });

export interface Whole {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  /** Every warning, the ones the end of the result brought among them. */
  readonly warnings: readonly string[];
  readonly rowCount: number | undefined;
  readonly bounded: boolean;
}

/** The one result of an answer, read to its end. */
export async function wholeOf(answer: ExecuteAnswer): Promise<Whole> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const columns = result.columns.map(({ name }) => name);
  const rows: (readonly unknown[])[] = [];
  let end: SourceEnd | void = undefined;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
      const batch = await pull(result);
      rows.push(...batch.rows);
      columns.push(...(batch.newColumns ?? []).map(({ name }) => name));
      ({ done } = batch);
    }
  } finally {
    end = await result.close();
  }
  return {
    columns,
    rows,
    warnings: [...answer.warnings, ...(end?.warnings ?? [])].map(({ message }) => message),
    rowCount: result.rowCount ?? end?.rowCount,
    bounded: (answer.boundApplied ?? end?.boundApplied) === true,
  };
}
