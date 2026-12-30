/**
 * A Presto coordinator stand-in on a loopback socket, for the tests of the package's calls on a Presto session: it
 * answers a submission with a page that holds nothing yet, as 0.300 and 0.287 do, then the pages a test scripts, keeps
 * the transactions it began, and notes every request. It runs a statement once it has answered the first link of it, also
 * where nobody waits for that answer any more, and takes the end of one before that without ending it, as both servers
 * do. The served record is opened on it as Studio opens it.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  type ConnectionFieldValue,
  defineProvider,
  type EditRequest,
  type ExecuteAnswer,
  type MonitoringPanelRequest,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type SourceRequest,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY, type ProviderErrorRecord } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { openHttpTransport } from "../../src/http-transport";
import { TRINO_FUNCTIONS } from "../../src/overlay";
import { trinoProviderImpl } from "../../src/provider";
import { loopbackEgress } from "./egress";
import { fetchHandlerServer, type ReceivedInit } from "./http-server";

const HOST = "presto.test";

/** The type of a column as the coordinator declares it. */
export interface Signature {
  readonly rawType: string;
  readonly typeArguments: readonly Signature[];
}

export const type = (rawType: string, ...typeArguments: Signature[]): Signature => ({ rawType, typeArguments });

/** What the coordinator answers one statement with. */
export interface Script {
  readonly columns?: Readonly<Record<string, Signature>>;
  /** The rows of each page after the first, which holds none. */
  readonly pages?: readonly (readonly (readonly unknown[])[])[];
  readonly updateType?: string;
  /** Said by the last page, after its rows. */
  readonly error?: {
    readonly errorName: string;
    readonly message: string;
    readonly errorType?: string;
    readonly errorLocation?: { readonly lineNumber: number; readonly columnNumber: number };
  };
  /** An answer to the submission that is no page of the protocol. */
  readonly refused?: { readonly status: number; readonly body: string; readonly contentType?: string };
}

/** Rows of one column each named in `columns`, all of them varchar, on one page. */
export function rowsOf(columns: readonly string[], ...rows: readonly unknown[][]): Script {
  return { columns: Object.fromEntries(columns.map((name) => [name, type("varchar")])), pages: [rows] };
}

export const VERSION_SQL = 'SELECT node_version AS "version" FROM system.runtime.nodes WHERE coordinator = true';
export const CATALOGS_SQL = 'SELECT catalog_name AS "catalogName" FROM system.metadata.catalogs ORDER BY catalog_name';

/** One statement as it was submitted. */
interface Submission {
  readonly statement: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface PrestoCoordinator {
  readonly port: number;
  /** The answer to each statement by its text. */
  readonly scripts: Map<string, Script>;
  /** Every request, `POST <statement>`, `GET <statement>#<page>` or `DELETE <statement>`. */
  readonly requests: string[];
  readonly submissions: Submission[];
  /**
   * What a request, by the name `requests` has for it, waits for before the coordinator takes it. What it waits for
   * once it was taken and before its answer leaves stands under `answer to ` and that name.
   */
  readonly holds: Map<string, Promise<void>>;
  /** The statements whose submission is the last request of its connection. */
  readonly hangsUp: Set<string>;
  /** The statements that a DELETE ended. */
  readonly ended: string[];
  /** Whether a DELETE is refused, and ends nothing. */
  refusesCancels: boolean;
  /** The transactions that were begun and not ended. */
  readonly transactions: Set<string>;
  /** The statements submitted since the last call, and forgets every request before. */
  taken(): string[];
  /** Waits until `request` came. */
  came(request: string): Promise<void>;
  close(): Promise<void>;
}

export async function prestoCoordinator(): Promise<PrestoCoordinator> {
  const scripts = new Map<string, Script>([
    ["SELECT 1", { columns: { _col0: type("integer") }, pages: [[[1]]] }],
    [VERSION_SQL, rowsOf(["version"], ["0.300-01f660f"])],
    [CATALOGS_SQL, rowsOf(["catalogName"], ["memory"], ["tpch"])],
  ]);
  const requests: string[] = [];
  const submissions: Submission[] = [];
  const holds = new Map<string, Promise<void>>();
  const hangsUp = new Set<string>();
  const transactions = new Set<string>();
  /** The statement and the transaction of each query id. */
  const queries = new Map<string, Submission>();
  const canceled = new Set<string>();
  /** The queries whose first link was answered. */
  const takenUp = new Set<string>();
  const ended: string[] = [];
  let begun = 0;

  function page(origin: string, id: string, at: number): Response {
    const { statement, headers } = queries.get(id)!;
    const script = scripts.get(statement) ?? { columns: { result: type("boolean") }, pages: [[[true]]] };
    const pages = script.pages ?? [[]];
    const isLast = at >= pages.length;
    const answered: Record<string, string> = { "content-type": "application/json" };
    if (at === 0 && hangsUp.has(statement)) answered.connection = "close";
    if (isLast && script.error === undefined && statement === "START TRANSACTION READ ONLY") {
      begun += 1;
      transactions.add(`tx-${begun}`);
      answered["x-presto-started-transaction-id"] = `tx-${begun}`;
    }
    if (isLast && script.error === undefined && statement === "ROLLBACK") {
      transactions.delete(headers["x-presto-transaction-id"]!);
      answered["x-presto-clear-transaction-id"] = "true";
    }
    const error = canceled.has(id) ? { errorName: "USER_CANCELED", message: "Query was canceled" } : script.error;
    const isOver = isLast || canceled.has(id);
    const body = {
      id,
      ...(isOver ? {} : { nextUri: `${origin}/v1/statement/executing/${id}/${at + 1}` }),
      ...(at === 0 || script.columns === undefined
        ? {}
        : {
            columns: Object.entries(script.columns).map(([name, typeSignature]) => ({
              name,
              type: typeSignature.rawType,
              typeSignature,
            })),
          }),
      ...(at === 0 || canceled.has(id) ? {} : { data: pages[at - 1] }),
      ...(script.updateType === undefined ? {} : { updateType: script.updateType }),
      stats: { state: isOver ? "FINISHED" : "RUNNING" },
      warnings: [],
      ...(isOver && error !== undefined ? { error } : {}),
    };
    return new Response(JSON.stringify(body), { headers: answered });
  }

  async function answer(url: string, init: ReceivedInit): Promise<Response> {
    const { origin, pathname } = new URL(url);
    const [, , , second, third, fourth] = pathname.split("/");
    const noted = async (request: string): Promise<void> => {
      requests.push(request);
      await holds.get(request);
    };
    if (init.method === "DELETE") {
      if (coordinator.refusesCancels) return new Response("no", { status: 403 });
      const { statement } = queries.get(second!)!;
      if (takenUp.has(second!) && !canceled.has(second!)) {
        canceled.add(second!);
        ended.push(statement);
      }
      await noted(`DELETE ${statement}`);
      return new Response(null, { status: 204 });
    }
    if (init.method === "GET") {
      const request = `GET ${queries.get(third!)!.statement}#${fourth}`;
      await noted(request);
      takenUp.add(third!);
      const answered = page(origin, third!, Number(fourth));
      await holds.get(`answer to ${request}`);
      return answered;
    }
    const statement = init.body ?? "";
    submissions.push({ statement, headers: init.headers });
    await noted(`POST ${statement}`);
    if (init.headers["x-presto-user"] === undefined) return new Response("User must be set", { status: 400 });
    const refused = scripts.get(statement)?.refused;
    if (refused !== undefined) {
      const headers = { "content-type": refused.contentType ?? "text/plain" };
      return new Response(refused.body, { status: refused.status, headers });
    }
    const id = `20261228_000000_${String(queries.size + 1).padStart(5, "0")}_libre`;
    queries.set(id, { statement, headers: init.headers });
    return page(origin, id, 0);
  }

  const server = await fetchHandlerServer(answer);
  const coordinator: PrestoCoordinator = {
    port: server.port,
    scripts,
    requests,
    submissions,
    holds,
    hangsUp,
    ended,
    refusesCancels: false,
    transactions,
    taken() {
      requests.length = 0;
      return submissions.splice(0).map(({ statement }) => statement);
    },
    async came(request) {
      const end = Date.now() + 5000;
      while (!requests.includes(request)) {
        if (Date.now() > end) throw new Error(`${request} did not come; what came: ${requests.join(" | ")}`);
        // oxlint-disable-next-line no-await-in-loop -- looked for again after a moment.
        await sleep(1);
      }
    },
    close: () => server.close(),
  };
  return coordinator;
}

export function callContext(signal: AbortSignal = AbortSignal.timeout(60_000)): CallContext {
  return { deadline: Date.now() + 60_000, signal, env: { get: () => undefined }, socketEgress: loopbackEgress() };
}

export interface OpenOptions {
  readonly engine?: "presto" | "trino";
  readonly connection?: Readonly<Record<string, ConnectionFieldValue>>;
  readonly policy?: Partial<OpenContext["policy"]>;
  readonly seedId?: string;
  readonly socketEgress?: OpenContext["socketEgress"];
}

/** An open's context as Studio hands it, for a user of `port`. */
export function openContext(port: number, options: OpenOptions): OpenContext {
  const { engine = "presto", connection, policy, seedId, socketEgress = loopbackEgress() } = options;
  return {
    ...callContext(),
    socketEgress,
    engine,
    connectionId: "presto-1",
    connection: { host: HOST, port, user: "libredb", ...connection },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: false,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
      ...policy,
    },
    ...(seedId === undefined ? {} : { seedId }),
  };
}

/** The package's record as Studio's host calls it, with the SDK's checks of every request and answer. */
export function servedRecord() {
  return serve(defineProvider(manifest, trinoProviderImpl(openHttpTransport), TRINO_FUNCTIONS));
}

/** One page of the answer's one result: at most `maxRows` rows of it. */
export function pageOf(answer: ExecuteAnswer, maxRows = 1000, ctx: CallContext = callContext()): Promise<Page> {
  const [source] = answer.results;
  if (source === undefined) throw new Error("the answer has no result");
  return pumpPage(source, { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES }, ctx);
}

/** One session of the served record on `coordinator`, the requests of its open forgotten, and its calls. */
export async function openSession(coordinator: PrestoCoordinator, options: OpenOptions = {}) {
  const provider = servedRecord();
  const answer = await provider.open(openContext(coordinator.port, options));
  const { handle } = answer;
  coordinator.taken();
  let closing: Promise<void> | undefined;
  return {
    execute: (statement: string, runId?: string, ctx: CallContext = callContext()): Promise<ExecuteAnswer> =>
      provider.console.execute(
        handle,
        { statement, page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) },
        ctx,
      ),
    cancel: (runId: string) => provider.console.cancel!(handle, { runId }, callContext()),
    kill: (target: string) => provider.maintenance!.run!(handle, { operation: "kill", target }, callContext()),
    health: () => provider.health(handle, callContext()),
    panel: (request: MonitoringPanelRequest) => provider.monitoring!.panel!(handle, request, callContext()),
    tree: (request: TreeRequest) => provider.objects!.tree!(handle, request, callContext()),
    source: (path: readonly string[], kind: string) =>
      provider.objects!.source!(handle, { path, kind } as SourceRequest, callContext()),
    edit: (request: EditRequest) => provider.objects!.edit!(handle, request, callContext()),
    close: () => (closing ??= provider.close(handle, callContext())),
  };
}

/** The kind and the words `call` failed with, and the reason or outcome it states. */
export async function refusalOf(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    const record = (error as { [PROVIDER_ERROR_KEY]?: ProviderErrorRecord })[PROVIDER_ERROR_KEY];
    return { kind: record?.kind, message: (error as Error).message, reasonCode: record?.reasonCode };
  }
  throw new Error("the call answered where it had to fail");
}
