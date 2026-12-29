/**
 * The answers of Athena's API as its reference documents them, for the fake server: a workgroup, statements that are
 * polled to their end, stopped and read in pages, the idempotency token of a start, and the tree of a data catalog.
 * It is written from AWS's documentation and proves nothing about Athena.
 */
import { errorAnswer, type Answer, type FakeServer, fakeServer, type Handler } from "./fake-server";

type Json = Readonly<Record<string, unknown>>;

export interface FakeColumn {
  readonly Name: string;
  readonly Type: string;
  readonly Precision?: number;
  readonly Scale?: number;
}

/** What a statement does here: how often it is polled before it ends, and how it ends. */
export interface Script {
  readonly polls?: number;
  readonly end?: string;
  readonly type?: "DML" | "DDL" | "UTILITY";
  readonly columns?: readonly FakeColumn[];
  readonly rows?: readonly (readonly (string | null)[])[];
  readonly scanned?: number;
  readonly updated?: number;
  readonly reason?: string;
  readonly error?: Json;
  /** Whether a stop leaves it running. */
  readonly deaf?: boolean;
  /** How often it is still running after a stop was taken: a stop that is taken has not ended it yet. */
  readonly stopPolls?: number;
  readonly engine?: string;
}

export interface Execution {
  readonly id: string;
  readonly query: string;
  readonly script: Script;
  readonly started: number;
  asked: number;
  state: string;
  /** How many questions a stopped one still answers as running, or undefined where nobody stopped it. */
  stopping?: number;
}

export interface FakeTable {
  readonly Name: string;
  readonly TableType?: string | null;
  readonly Columns?: readonly Json[];
  readonly PartitionKeys?: readonly Json[];
  readonly Parameters?: Json;
}

export interface AthenaOptions {
  readonly script?: (sql: string) => Script;
  readonly workgroup?: Json;
  /** The tables of each database, by data source. */
  readonly catalogs?: Readonly<Record<string, { readonly Type: string; readonly databases: DatabasesOf }>>;
  readonly tls?: { readonly cert: string; readonly key: string };
}
type DatabasesOf = Readonly<Record<string, readonly FakeTable[]>>;

export interface FakeAthena extends FakeServer {
  readonly executions: Map<string, Execution>;
  /** How many requests of `operation` arrived. */
  count(operation: string): number;
}

const ENGINE = { SelectedEngineVersion: "AUTO", EffectiveEngineVersion: "Athena engine version 3" };
export const WORKGROUP: Json = Object.freeze({
  Name: "primary",
  State: "ENABLED",
  Configuration: {
    EnforceWorkGroupConfiguration: false,
    ResultConfiguration: { OutputLocation: "s3://example-results/" },
    BytesScannedCutoffPerQuery: 1_000_000_000,
    EngineVersion: ENGINE,
  },
});

/** The primary workgroup with `changed` in the place of its settings of those names. */
export function workgroupWith(changed: Json, named: Json = {}): Json {
  return { ...WORKGROUP, ...named, Configuration: { ...(WORKGROUP.Configuration as Json), ...changed } };
}

const invalid = (message: string, code: string) =>
  errorAnswer("InvalidRequestException", message, 400, { AthenaErrorCode: code });
const isOver = (state: string) => !["QUEUED", "RUNNING"].includes(state);

/** One page of `all` from the token on, and the token behind it. */
function paged<Item>(all: readonly Item[], { MaxResults, NextToken }: Json, most: number) {
  const from = NextToken === undefined ? 0 : Number(String(NextToken).slice("token-".length));
  const next = from + Math.min(Number(MaxResults ?? most), most);
  return { items: all.slice(from, next), token: next < all.length ? { NextToken: `token-${next}` } : {} };
}

function shown({ id, query, script, started, state }: Execution): Json {
  const reason = script.reason === undefined ? {} : { StateChangeReason: script.reason };
  return {
    QueryExecutionId: id,
    Query: query,
    StatementType: script.type ?? "DML",
    WorkGroup: "primary",
    QueryExecutionContext: { Catalog: "AwsDataCatalog", Database: "shop" },
    Status: {
      State: state,
      SubmissionDateTime: started,
      ...(isOver(state) ? reason : {}),
      ...(state === "FAILED" && script.error !== undefined ? { AthenaError: script.error } : {}),
    },
    Statistics: { DataScannedInBytes: script.scanned ?? 0, TotalExecutionTimeInMillis: 150 },
    EngineVersion: script.engine === undefined ? ENGINE : { EffectiveEngineVersion: script.engine },
  };
}

export async function fakeAthena(options: AthenaOptions = {}): Promise<FakeAthena> {
  const { script = () => ({}), workgroup = WORKGROUP, catalogs = {}, tls } = options;
  const executions = new Map<string, Execution>();
  const tokens = new Map<string, { readonly id: string; readonly text: string }>();
  const known = (body: Json, answer: (execution: Execution) => Answer): Answer => {
    const execution = executions.get(String(body.QueryExecutionId));
    return execution === undefined
      ? invalid(`QueryExecution ${String(body.QueryExecutionId)} was not found`, "QUERY_EXECUTION_NOT_FOUND")
      : answer(execution);
  };
  const databases = (body: Json) => new Map(Object.entries(catalogs[String(body.CatalogName)]?.databases ?? {}));
  const tablesOf = (body: Json) => databases(body).get(String(body.DatabaseName));
  const noDatabase = () => errorAnswer("MetadataException", "Database not found");

  const answers: Record<string, Handler> = {
    GetWorkGroup: { body: { WorkGroup: workgroup } },
    StartQueryExecution({ body }) {
      const token = String(body.ClientRequestToken ?? "");
      const text = JSON.stringify(body);
      if (token.length < 32 || token.length > 128) return invalid("ClientRequestToken has 32 to 128", "INVALID_INPUT");
      const before = tokens.get(token);
      if (before !== undefined) {
        if (before.text !== text) return invalid("Idempotent parameters do not match", "INVALID_INPUT");
        return { body: { QueryExecutionId: before.id } };
      }
      const [id, query] = [crypto.randomUUID(), String(body.QueryString)];
      executions.set(id, { id, query, script: script(query), started: Date.now() / 1_000, asked: 0, state: "QUEUED" });
      tokens.set(token, { id, text });
      return { body: { QueryExecutionId: id } };
    },
    GetQueryExecution: ({ body }) =>
      known(body, (execution) => {
        if (!isOver(execution.state) && execution.stopping !== undefined) {
          execution.state = execution.stopping > 0 ? "RUNNING" : "CANCELLED";
          execution.stopping -= 1;
        } else if (!isOver(execution.state)) {
          execution.asked += 1;
          const over = execution.asked > (execution.script.polls ?? 0);
          execution.state = over ? (execution.script.end ?? "SUCCEEDED") : "RUNNING";
        }
        return { body: { QueryExecution: shown(execution) } };
      }),
    StopQueryExecution: ({ body }) =>
      known(body, (execution) => {
        if (execution.script.deaf !== true) execution.stopping ??= execution.script.stopPolls ?? 2;
        return { body: {} };
      }),
    GetQueryResults: ({ body }) =>
      known(body, ({ state, script: { type = "DML", columns = [], rows = [], updated = 0 } }) => {
        const max = Number(body.MaxResults ?? 1_000);
        if (max < 1 || max > 1_000) return invalid("MaxResults must be 1 to 1000", "INVALID_INPUT");
        if (state !== "SUCCEEDED") return invalid(`Final query state: ${state}`, "INVALID_QUERY_EXECUTION_STATE");
        const header = type === "DML" && columns.length > 0 ? [columns.map(({ Name }) => Name)] : [];
        const { items, token } = paged([...header, ...rows], body, 1_000);
        const cell = (text: string | null) => (text === null ? {} : { VarCharValue: text });
        return {
          body: {
            UpdateCount: updated,
            ResultSet: {
              Rows: items.map((row) => ({ Data: row.map(cell) })),
              ResultSetMetadata: { ColumnInfo: columns },
            },
            ...token,
          },
        };
      }),
    ListDataCatalogs({ body }) {
      const all = Object.entries(catalogs).map(([CatalogName, { Type }]) => ({ CatalogName, Type }));
      const { items, token } = paged(all, body, 50);
      return { body: { DataCatalogsSummary: items, ...token } };
    },
    ListDatabases({ body }) {
      const { items, token } = paged(
        [...databases(body).keys()].map((Name) => ({ Name })),
        body,
        50,
      );
      return { body: { DatabaseList: items, ...token } };
    },
    ListTableMetadata({ body }) {
      const tables = tablesOf(body);
      if (tables === undefined) return noDatabase();
      const { items, token } = paged(tables, body, 50);
      return { body: { TableMetadataList: items, ...token } };
    },
    GetTableMetadata({ body }) {
      const table = tablesOf(body)?.find(({ Name }) => Name === body.TableName);
      return table === undefined
        ? errorAnswer("MetadataException", "Table not found")
        : { body: { TableMetadata: table } };
    },
    ListQueryExecutions({ body }) {
      const { items, token } = paged([...executions.keys()].reverse(), body, 50);
      return { body: { QueryExecutionIds: items, ...token } };
    },
    BatchGetQueryExecution({ body }) {
      const found = (body.QueryExecutionIds as string[]).flatMap((id) => executions.get(id) ?? []);
      return { body: { QueryExecutions: found.map(shown), UnprocessedQueryExecutionIds: [] } };
    },
  };
  const server = await fakeServer(answers, tls);
  return Object.assign(server, {
    executions,
    count: (operation: string) => server.asked().filter((each) => each === operation).length,
  });
}

/** `answers` with `operation` answered by `turn` for its first requests, and as before from then on. */
export function firstAnswers(server: FakeServer, operation: string, ...turns: readonly (Handler | "drop")[]): void {
  const before = server.answers[operation] as Handler;
  let nth = 0;
  server.answers[operation] = (request, response) => {
    const turn = turns[nth] ?? before;
    nth += 1;
    // The work is done, and its answer is lost.
    if (turn === "drop") {
      if (typeof before === "function") before(request, response);
      response.destroy();
      return undefined;
    }
    return typeof turn === "function" ? turn(request, response) : turn;
  };
}
