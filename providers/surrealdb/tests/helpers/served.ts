/**
 * The record's calls as Studio's host makes them: the contexts of an open and a call, a session on a server of this
 * process, an execute answer read back, and a refusal read by the record the host reads.
 */
import {
  type CallContext,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type OpenContext,
  type OpenPolicy,
  type PageBound,
  type ResultSource,
  type SocketEgress,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { serve as serveRecord } from "@libredb/provider-sdk/testing";
import provider from "../../src/index";
import { surrealdbProviderImpl } from "../../src/provider";
import { PASS_THROUGH_EGRESS } from "./egress";
import { type Script, startServer, whole, int } from "./fake-server";

const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

export const USER = "reader";
export const PASSWORD = "s3cret-Pass";

export function callContext(
  deadlineMs = 20_000,
  { socketEgress = PASS_THROUGH_EGRESS, signal }: { socketEgress?: SocketEgress | null; signal?: AbortSignal } = {},
): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: signal ?? AbortSignal.timeout(deadlineMs),
    env: envReader([], () => undefined),
    ...(socketEgress === null ? {} : { socketEgress }),
  };
}

export type Opening = Partial<
  Pick<OpenContext, "tls" | "tunnelFarEnd" | "signal" | "deadline" | "statementTimeoutMs">
> & {
  readonly socketEgress?: SocketEgress | null;
  /** The connection's own read-only mode. */
  readonly readOnly?: boolean;
};

export function openContext(connection: Readonly<Record<string, unknown>>, opening: Opening = {}): OpenContext {
  const { socketEgress, readOnly = false, ...rest } = opening;
  return {
    ...callContext(20_000, socketEgress === undefined ? {} : { socketEgress }),
    engine: "surrealdb",
    connectionId: "surrealdb-test",
    connection: connection as OpenContext["connection"],
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: { ...EDITOR, refuseWrites: readOnly },
    ...rest,
  };
}

/** The record behind the frames a call and its answer cross to the host in. */
export const impl = serveRecord(provider);
/** The package's own side alone, for what the host refuses before it: a closed session and a call that was stopped. */
export const bare = surrealdbProviderImpl();

/** The fields of a root user's connection to the database `t` of `t`, with `fields` over them. */
export const connectionTo = (port: number, fields: Readonly<Record<string, unknown>> = {}) => {
  const all = { host: "127.0.0.1", port, user: USER, password: PASSWORD, database: "t", schema: "t", ...fields };
  // A field that is given as undefined is one the connection does not have.
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
};

/** A session on this machine's `port`, as a root user of the database `t` of `t`, with `fields` over it. */
export async function openOn(port: number, fields: Readonly<Record<string, unknown>> = {}, opening: Opening = {}) {
  return (await impl.open(openContext(connectionTo(port, fields), opening))).handle;
}

/** A session on a server that answers `query` once the open is over. */
export async function serve(
  query: NonNullable<Script["query"]>,
  { version, fields, ...opening }: Opening & { version?: string; fields?: Readonly<Record<string, unknown>> } = {},
) {
  let opened = false;
  const server = await startServer({
    ...(version === undefined ? {} : { version: `surrealdb-${version}` }),
    query: (received) => (opened ? query(received) : whole(int(1))),
  });
  const session = await openOn(server.port, fields, opening);
  opened = true;
  server.received.length = 0;
  return { server, session };
}

export type Session = Awaited<ReturnType<typeof openOn>>;

/** Runs `statement` as the editor does. */
export const run = (
  session: Session,
  statement: string,
  {
    page = { limit: 100, offset: 0 },
    runId,
    ctx = callContext(),
  }: { page?: PageBound; runId?: string; ctx?: CallContext } = {},
): Promise<ExecuteAnswer> =>
  impl.console.execute(session, { statement, page, ...(runId === undefined ? {} : { runId }) }, ctx);

/** The host's measure of a sparse row: a member it lacks counts as a null. */
const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => (cell === undefined ? null : cell)));

/** Reads a result as the host does: its columns with the added ones, its rows by column without what they lack. */
export async function readSource(source: ResultSource, maxRows = 1_000_000) {
  const columns = [...source.columns];
  const rows: Record<string, unknown>[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- the host pulls one batch after the other.
    const batch = await source.next({ maxRows, maxBytes: 256 * 1024 * 1024, measure });
    columns.push(...(batch.newColumns ?? []));
    for (const row of batch.rows) {
      rows.push(
        Object.fromEntries(
          columns.flatMap(({ name }, at) => (row[at] === undefined ? [] : [[name, row[at]] as const])),
        ),
      );
    }
    if (batch.done) break;
  }
  const closed = await source.close();
  return { columns, rows, rowCount: source.rowCount ?? closed?.rowCount };
}

/** Every result of an execute answer, and its warnings. */
export async function answered(answer: ExecuteAnswer) {
  const results = [];
  for (const source of answer.results) {
    // oxlint-disable-next-line no-await-in-loop -- the host reads one result after the other.
    results.push(await readSource(source));
  }
  return { results, warnings: answer.warnings.map(({ message }) => message), pageApplied: answer.pageApplied };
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

/** The kind, the outcome, the position and the message of a refusal, as the host reads them. */
export function refusalOf(error: unknown) {
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const stated = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as
    { readonly kind?: string; readonly outcome?: string } | undefined;
  const position: unknown = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_POSITION_KEY)?.value;
  return {
    kind: stated?.kind,
    message: error.message,
    ...(stated?.outcome === undefined ? {} : { outcome: stated.outcome }),
    ...(position === undefined ? {} : { position }),
  };
}
