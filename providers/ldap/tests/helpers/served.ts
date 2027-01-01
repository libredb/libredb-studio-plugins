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
import { LDAP_FUNCTIONS } from "../../src/functions";
import { ldapProviderImpl } from "../../src/provider";
import { passThroughEgress } from "./egress";
import { SIGN_IN } from "./line";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export const served = () =>
  serve(defineProvider(manifest, ldapProviderImpl() as ProviderImpl<unknown>, LDAP_FUNCTIONS));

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
  /** What of an editor's policy is another. */
  readonly policy?: Partial<OpenPolicy>;
}

/** The open of a connection to `port` of this machine. */
export function openContext(port: number, opening: Opening = {}): OpenContext {
  const { connection, tls, tunnelFarEnd, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine: "ldap",
    connectionId: "ldap-test",
    connection: { host: "127.0.0.1", port, ...(connection ?? SIGN_IN) },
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

export interface ReadResult {
  /** Each row with the columns it has a value of. */
  readonly rows: readonly Record<string, unknown>[];
  readonly columns: readonly string[];
  readonly notices: readonly string[];
  readonly rowCount: number | undefined;
  /** Whether the result ended at a bound of the package. */
  readonly bounded: boolean;
}

export interface ReadLimits {
  readonly maxRows?: number;
  readonly maxBytes?: number;
}

/** The one result of an answer as records by column, with what was said of it. */
export async function readAll(
  answer: ExecuteAnswer,
  { maxRows = 200_000, maxBytes = 1_048_576 }: ReadLimits = {},
): Promise<ReadResult> {
  const [result] = answer.results;
  if (result === undefined || answer.results.length !== 1) throw new Error("expected one result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const columns = result.columns.map(({ name }) => name);
  const rows: Record<string, unknown>[] = [];
  try {
    for (let done = false; !done && rows.length < maxRows;) {
      // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
      const batch = await result.next({ maxRows: maxRows - rows.length, maxBytes, measure });
      columns.push(...(batch.newColumns ?? []).map(({ name }) => name));
      for (const row of batch.rows) {
        const named = columns.map((name, at) => [name, row[at]] as const);
        rows.push(Object.fromEntries(named.filter(([, cell]) => cell !== undefined)));
      }
      done = batch.done;
    }
  } catch (error) {
    // The host closes a result whatever became of it, which frees the name of its run.
    await result.close();
    throw error;
  }
  const { rowCount, warnings = [], boundApplied = false } = (await result.close()) ?? {};
  return {
    rows,
    columns,
    notices: [...(answer.warnings ?? []), ...warnings].map(({ message }) => message),
    rowCount,
    bounded: boundApplied,
  };
}
