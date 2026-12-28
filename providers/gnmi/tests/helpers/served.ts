/**
 * The record's calls as Studio's host makes them: the contexts of an open and a call, a session on a target of this
 * process, an execute answer read back, and a refusal read by the record the host reads.
 */
import {
  type CallContext,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type OpenContext,
  type OpenPolicy,
  type SocketEgress,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { gnmiProviderImpl } from "../../src/provider";
import { PASS_THROUGH_EGRESS } from "./egress";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export function callContext(deadlineMs = 20_000, socketEgress: SocketEgress | null = PASS_THROUGH_EGRESS): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: AbortSignal.timeout(deadlineMs),
    env: envReader([], () => undefined),
    ...(socketEgress === null ? {} : { socketEgress }),
  };
}

export type Opening = Partial<Pick<OpenContext, "tls" | "tunnelFarEnd" | "signal" | "deadline">> & {
  readonly socketEgress?: SocketEgress | null;
};

export function openContext(connection: Readonly<Record<string, unknown>>, opening: Opening = {}): OpenContext {
  const { socketEgress, ...rest } = opening;
  return {
    ...callContext(20_000, socketEgress),
    engine: "gnmi",
    connectionId: "gnmi-test",
    connection: connection as OpenContext["connection"],
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
    ...rest,
  };
}

export const impl = gnmiProviderImpl();

/** A session on this machine's `port`, as the user reader, with `fields` over it. */
export async function openOn(port: number, fields: Readonly<Record<string, unknown>> = {}) {
  const connection = { host: "127.0.0.1", port, user: "reader", password: "s3cret-Pass", ...fields };
  return (await impl.open(openContext(connection))).handle;
}

/** One result of an execute answer, its rows by column. */
export async function answered(answer: ExecuteAnswer) {
  const [result] = answer.results;
  const columns = result?.columns.map((column) => column.name) ?? [];
  const batch = await result?.next({ maxRows: 1_000_000, maxBytes: 256 * 1024 * 1024, measure: encodedRowBytes });
  await result?.close();
  const rows = (batch?.rows ?? []).map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])));
  return { columns, rows, warnings: answer.warnings.map((warning) => warning.message) };
}

/** What a call rejected with; an answer fails the test. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error,
  );
}

/** The kind, the outcome and the message of a refusal, as the host reads them. */
export function refusalOf(error: unknown) {
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const record = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as
    { readonly kind?: string; readonly outcome?: string } | undefined;
  return {
    kind: record?.kind,
    message: error.message,
    ...(record?.outcome === undefined ? {} : { outcome: record.outcome }),
  };
}
