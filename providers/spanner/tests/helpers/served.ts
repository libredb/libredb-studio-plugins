/**
 * The record as Studio's host reaches it: opened with an editor's policy on a server of this machine, each call with
 * its own deadline. A refusal is read as the host reads it, by its kind and its words.
 */
import {
  type CallContext,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type ExecuteRequest,
  type OpenContext,
  type OpenPolicy,
  type ResultSource,
  type SocketEgress,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { type Replaced, spannerProviderImpl, type SpannerSession } from "../../src/provider";
import { passThroughEgress } from "./egress";
import { type FakeSpanner, type Script, startSpanner, table } from "./fake-spanner";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};
export const DATABASE = "projects/test-project/instances/test-instance/databases/shop";
export const IDS = Object.freeze({ project: "test-project", instance: "test-instance", database: "shop" });
export type Engine = "spanner" | "spannerpg";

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
  readonly engine?: Engine;
  readonly connection?: Readonly<Record<string, string | number | boolean>>;
  readonly statementTimeoutMs?: number;
  readonly policy?: Partial<OpenPolicy>;
}

/** The open of a connection whose fields are the ids and `connection`. */
export function openContext(opening: Opening = {}): OpenContext {
  const { engine = "spanner", connection, statementTimeoutMs, policy, ...call } = opening;
  return {
    ...callContext(call),
    engine,
    connectionId: "spanner-test",
    connection: { ...IDS, ...connection },
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, ...policy },
  };
}

/** The fields of a connection to an emulator at `port` of this machine. */
export const emulatorAt = (port: number) => ({ authMethod: "emulator", host: "127.0.0.1", port });

export interface Opened {
  readonly fake: FakeSpanner;
  readonly session: SpannerSession;
  readonly impl: ReturnType<typeof spannerProviderImpl>;
  execute(statement: string, request?: Partial<ExecuteRequest>, call?: CallOptions): Promise<ExecuteAnswer>;
  cancel(runId: string): Promise<boolean>;
  close(): Promise<void>;
}

const isDialectQuestion = (sql: string): boolean => /database_dialect/i.test(sql);
const DIALECT_NAMES = Object.freeze({ spanner: "GOOGLE_STANDARD_SQL", spannerpg: "POSTGRESQL" });

/** A server of `script`, and a connection open on it. The requests of the open are taken off what it received. */
export async function opened(script: Script = {}, opening: Opening = {}, replaced: Replaced = {}): Promise<Opened> {
  const { engine = "spanner" } = opening;
  const fake = await startSpanner({
    ...script,
    answer: (sql, received) =>
      isDialectQuestion(sql)
        ? table({ option_value: "STRING" }, [[DIALECT_NAMES[engine]]])
        : script.answer?.(sql, received),
    fate: (name, nth, received) => (fake.isOpen ? script.fate?.(name, nth - fake.before(name), received) : undefined),
  });
  const impl = spannerProviderImpl({ pace: 0.01, ...replaced });
  const connection = { ...emulatorAt(fake.port), ...opening.connection };
  const { handle: session } = await impl.open(openContext({ ...opening, connection }));
  fake.begin();
  return {
    fake,
    session,
    impl,
    execute: (statement, request = {}, call = {}) =>
      Promise.resolve(
        impl.console?.execute(session, { statement, page: { unlimited: true }, ...request }, callContext(call)),
      ) as Promise<ExecuteAnswer>,
    cancel: async (runId) =>
      (await impl.console?.cancel?.(session, { runId } as never, callContext()))?.cancelled ?? false,
    close: () => Promise.resolve(impl.close(session, callContext() as never)),
  };
}

export interface Told {
  readonly kind: unknown;
  readonly message: string;
  readonly position?: number;
  readonly sqlState?: string;
}

/** What a call was refused with, as the host reads it. */
export async function refusalOf(call: Promise<unknown> | undefined): Promise<Told> {
  const error = await (call ?? Promise.reject(new Error("the call is not served"))).then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)}`);
    },
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const own = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as Told | undefined;
  const position = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value as number | undefined;
  return {
    kind: own?.kind,
    message: error.message,
    ...(position === undefined ? {} : { position }),
    ...(own?.sqlState === undefined ? {} : { sqlState: own.sqlState }),
  };
}

export const only = ({ results }: ExecuteAnswer): ResultSource => {
  const [result] = results;
  if (result === undefined || results.length !== 1) throw new Error("expected one result");
  return result;
};

export const nextOf = (result: ResultSource, maxRows = 1_000_000) =>
  result.next({
    maxRows,
    maxBytes: 2 ** 30,
    measure: (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null)),
  });

/** Every row of the one result, which is closed then. */
export async function rowsOf(answer: ExecuteAnswer): Promise<readonly (readonly unknown[])[]> {
  const result = only(answer);
  const rows: (readonly unknown[])[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each batch follows the one before it.
    const batch = await nextOf(result);
    rows.push(...batch.rows);
    if (batch.done) break;
  }
  await result.close();
  return rows;
}
