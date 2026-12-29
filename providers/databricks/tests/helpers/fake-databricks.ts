/**
 * An in-process server in Databricks' place, written from Databricks' documentation: statements that are started, asked
 * after, read in chunks and stopped, tokens with their scopes, a warehouse, Query History and the lists of Unity
 * Catalog. It proves nothing about Databricks.
 *
 * A statement here goes on whoever asks after it, as the documentation says, so what it is when a test is over is what
 * would still be running and billed. It ends by itself, by a stop it took and did not ignore, and by nothing else.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { CLIENT_ID, CLIENT_SECRET, TOKEN, WAREHOUSE_ID } from "./credentials";

export type Json = Readonly<Record<string, unknown>>;

export interface FakeColumn {
  readonly name: string;
  readonly type_name: string;
  readonly type_text?: string;
}

/** What a statement does here. */
export interface Script {
  /** How long it runs, in milliseconds. */
  readonly ms?: number;
  /** How often it is asked after before it may end. */
  readonly polls?: number;
  /** Whether it answers PENDING as long as it runs, as one does that waits for its warehouse. */
  readonly pending?: boolean;
  readonly end?: string;
  readonly columns?: readonly FakeColumn[];
  /** The rows of each chunk. */
  readonly chunks?: readonly (readonly (readonly (string | null)[])[])[];
  readonly error?: { readonly error_code?: string; readonly message?: string };
  readonly sqlState?: string;
  /** Whether a stop is taken and changes nothing. */
  readonly deaf?: boolean;
  /** How long it goes on once a stop was taken. */
  readonly stopMs?: number;
  /** What is laid over the answer of the status once it succeeded. */
  readonly over?: Json;
}

export interface Statement {
  readonly id: string;
  readonly sql: string;
  readonly body: Json;
  readonly token: string;
  readonly script: Script;
  readonly started: number;
  asked: number;
  /** When a stop that was taken ends it. */
  stopAt?: number;
  /** Its state once it is over. */
  over?: string;
}

export interface Recorded {
  readonly operation: string;
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  readonly token: string;
}

export interface FakeAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

/**
 * What a test does to a request: an answer in the server's place, `lost` for a connection that breaks before the
 * request is read, `lost-after` for one that breaks once it was done, `silent-after` for an answer that never comes.
 */
export type Interruption = FakeAnswer | "lost" | "lost-after" | "silent-after" | undefined;

export interface FakeTable extends Json {
  readonly name: string;
}
export interface FakeSchema {
  readonly tables?: readonly FakeTable[];
  readonly volumes?: readonly FakeTable[];
  readonly functions?: readonly FakeTable[];
}

export interface DatabricksOptions {
  readonly script?: (sql: string) => Script;
  readonly warehouse?: Json;
  readonly catalogs?: Readonly<
    Record<string, { readonly type?: string; readonly schemas: Readonly<Record<string, FakeSchema>> }>
  >;
  readonly history?: readonly Json[];
  /** The scopes of the typed token. */
  readonly scopes?: readonly string[];
  /** The scopes the token endpoint gives. */
  readonly principalScopes?: readonly string[];
  /** How long a token it gives lives, in seconds. */
  readonly tokenLives?: number;
  /** Whether a token for reads alone may ask after a statement, which no document says. */
  readonly restrictedAsks?: boolean;
  /** What is done to a request before it is answered; the count is of its operation, from 1. */
  readonly interrupt?: (request: Recorded, nth: number) => Interruption | Promise<Interruption>;
  /** How long each way of a request takes, in milliseconds. */
  readonly latencyMs?: number;
  /** The most entries of a page of a list. */
  readonly pageSize?: number;
  readonly tls?: { readonly cert: string; readonly key: string };
}

export interface FakeDatabricks {
  readonly port: number;
  readonly requests: Recorded[];
  readonly statements: Map<string, Statement>;
  readonly sockets: { dialled: number; open: number };
  /** The operations asked for so far, in order. */
  asked(): string[];
  count(operation: string): number;
  /** The state each statement is in now, in the order they were started. */
  states(): string[];
  /** Lets go of a token before its time. */
  revoke(token: string): void;
  close(): Promise<void>;
}

const RESTRICTED = "sql:restricted-query";
export const WAREHOUSE: Json = Object.freeze({
  id: WAREHOUSE_ID,
  name: "example warehouse",
  state: "RUNNING",
  cluster_size: "2X-Small",
  warehouse_type: "PRO",
  enable_serverless_compute: true,
  num_clusters: 1,
  auto_stop_mins: 10,
  channel: { name: "CHANNEL_NAME_CURRENT", dbsql_version: "2026.35" },
});

export const refusal = (status: number, error_code: string, message: string): FakeAnswer => ({
  status,
  body: { error_code, message },
});

const ROUTES: readonly (readonly [operation: string, method: string, path: RegExp])[] = [
  ["start", "POST", /^\/api\/2\.0\/sql\/statements\/?$/],
  ["status", "GET", /^\/api\/2\.0\/sql\/statements\/([^/]+)$/],
  ["chunk", "GET", /^\/api\/2\.0\/sql\/statements\/([^/]+)\/result\/chunks\/([^/]+)$/],
  ["cancel", "POST", /^\/api\/2\.0\/sql\/statements\/([^/]+)\/cancel$/],
  ["warehouse", "GET", /^\/api\/2\.0\/sql\/warehouses\/([^/]+)$/],
  ["history", "GET", /^\/api\/2\.0\/sql\/history\/queries$/],
  ["catalogs", "GET", /^\/api\/2\.1\/unity-catalog\/catalogs$/],
  ["schemas", "GET", /^\/api\/2\.1\/unity-catalog\/schemas$/],
  ["tables", "GET", /^\/api\/2\.1\/unity-catalog\/tables$/],
  ["volumes", "GET", /^\/api\/2\.1\/unity-catalog\/volumes$/],
  ["functions", "GET", /^\/api\/2\.1\/unity-catalog\/functions$/],
  ["table", "GET", /^\/api\/2\.1\/unity-catalog\/tables\/([^/]+)$/],
  ["volume", "GET", /^\/api\/2\.1\/unity-catalog\/volumes\/([^/]+)$/],
  ["function", "GET", /^\/api\/2\.1\/unity-catalog\/functions\/([^/]+)$/],
  ["token", "POST", /^\/oidc\/v1\/token$/],
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function fakeDatabricks(options: DatabricksOptions = {}): Promise<FakeDatabricks> {
  const { script = () => ({}), latencyMs = 0, pageSize = 1_000 } = options;
  const statements = new Map<string, Statement>();
  const requests: Recorded[] = [];
  const tokens = new Map<string, readonly string[]>([[TOKEN, options.scopes ?? ["sql", "unity-catalog:read"]]]);

  /** What the statement is now: its end where it came to one, whoever asked. */
  const stateOf = (statement: Statement): string => {
    const { script: does, started, asked, stopAt } = statement;
    const endsAt = asked >= (does.polls ?? 0) ? started + (does.ms ?? 0) : Number.POSITIVE_INFINITY;
    const stopsAt = stopAt ?? Number.POSITIVE_INFINITY;
    if (statement.over === undefined && Math.min(endsAt, stopsAt) <= Date.now()) {
      statement.over = stopsAt < endsAt ? "CANCELED" : (does.end ?? "SUCCEEDED");
    }
    return statement.over ?? (does.pending === true ? "PENDING" : "RUNNING");
  };

  const chunkOf = ({ id, script: does, body }: Statement, index: number): Json | undefined => {
    const chunks = does.chunks ?? [[]];
    const limit = typeof body.row_limit === "number" ? body.row_limit : Number.POSITIVE_INFINITY;
    const offset = chunks.slice(0, index).reduce((sum, rows) => sum + rows.length, 0);
    const rows = chunks[index]?.slice(0, Math.max(0, limit - offset));
    if (rows === undefined) return undefined;
    const isLast = index + 1 >= chunks.length || offset + rows.length >= limit;
    return {
      chunk_index: index,
      row_offset: offset,
      row_count: rows.length,
      data_array: rows,
      ...(isLast
        ? {}
        : {
            next_chunk_index: index + 1,
            next_chunk_internal_link: `/api/2.0/sql/statements/${id}/result/chunks/${index + 1}?row_offset=${offset + rows.length}`,
          }),
    };
  };

  const shown = (statement: Statement): Json => {
    const { id, script: does, body } = statement;
    const state = stateOf(statement);
    const status = {
      state,
      ...(["FAILED", "CANCELED"].includes(state) && does.error !== undefined ? { error: does.error } : {}),
      ...(state === "FAILED" && does.sqlState !== undefined ? { sql_state: does.sqlState } : {}),
    };
    if (state !== "SUCCEEDED") return { statement_id: id, status, ...(state === "CLOSED" ? does.over : {}) };
    const total = (does.chunks ?? []).reduce((sum, rows) => sum + rows.length, 0);
    const limit = typeof body.row_limit === "number" ? body.row_limit : Number.POSITIVE_INFINITY;
    const columns = (does.columns ?? []).map((column, position) => ({
      type_text: column.type_name,
      ...column,
      position,
    }));
    return {
      statement_id: id,
      status,
      manifest: {
        format: "JSON_ARRAY",
        schema: { column_count: columns.length, ...(columns.length === 0 ? {} : { columns }) },
        total_chunk_count: does.chunks?.length ?? 0,
        total_row_count: Math.min(total, limit),
        truncated: total > limit,
      },
      result: chunkOf(statement, 0) ?? {},
      ...does.over,
    };
  };

  /** One page of `all`, and the token behind it. */
  const paged = (key: string, all: readonly Json[], query: URLSearchParams): FakeAnswer => {
    const from = Number((query.get("page_token") ?? "page-0").slice("page-".length));
    const most = Number(query.get("max_results") ?? 0) || pageSize;
    const next = from + Math.min(most, pageSize);
    return {
      body: { [key]: all.slice(from, next), ...(next < all.length ? { next_page_token: `page-${next}` } : {}) },
    };
  };

  const listed = (key: "tables" | "volumes" | "functions", query: URLSearchParams): FakeAnswer => {
    const [catalog, schema] = [query.get("catalog_name") ?? "", query.get("schema_name") ?? ""];
    const found = options.catalogs?.[catalog]?.schemas[schema];
    if (found === undefined)
      return refusal(404, "SCHEMA_DOES_NOT_EXIST", `Schema '${catalog}.${schema}' does not exist.`);
    const full = (found[key] ?? []).map((each) => ({
      catalog_name: catalog,
      schema_name: schema,
      full_name: `${catalog}.${schema}.${each.name}`,
      ...each,
    }));
    const without = query.get("omit_columns") === "true";
    // The list states no constraint of a table, as its documentation says.
    return paged(
      key,
      full.map(({ columns, table_constraints: _, ...rest }: Json) =>
        without || columns === undefined ? rest : { ...rest, columns },
      ),
      query,
    );
  };

  const one = (key: "tables" | "volumes" | "functions", name: string): FakeAnswer => {
    const [catalog = "", schema = "", ...rest] = name.split(".");
    const found = options.catalogs?.[catalog]?.schemas[schema]?.[key]?.find((each) => each.name === rest.join("."));
    if (found === undefined) return refusal(404, "TABLE_DOES_NOT_EXIST", `Table '${name}' does not exist.`);
    return { body: { catalog_name: catalog, schema_name: schema, full_name: name, ...found } };
  };

  const minted = (request: Recorded): FakeAnswer => {
    const basic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
    const form = new URLSearchParams(request.body);
    if (request.headers.authorization !== basic) return { status: 401, body: { error: "invalid_client" } };
    if (form.get("grant_type") !== "client_credentials")
      return { status: 400, body: { error: "unsupported_grant_type" } };
    const scopes = (form.get("scope") ?? "").split(" ");
    const given = options.principalScopes ?? ["sql", "unity-catalog:read", RESTRICTED];
    if (!scopes.every((scope) => given.includes(scope))) return { status: 400, body: { error: "invalid_scope" } };
    const token = `minted-${tokens.size}-of-this-test`;
    tokens.set(token, scopes);
    return {
      body: {
        access_token: token,
        token_type: "Bearer",
        expires_in: options.tokenLives ?? 3_600,
        scope: scopes.join(" "),
      },
    };
  };

  const answerOf = (request: Recorded, [first = "", second = ""]: readonly string[]): FakeAnswer => {
    const { operation, token, query } = request;
    if (operation === "token") return minted(request);
    const scopes = tokens.get(token);
    if (scopes === undefined)
      return refusal(401, "UNAUTHENTICATED", "Credential was not sent or was of an unsupported type for this API.");
    const asks = ["status", "chunk", "cancel"].includes(operation);
    const may = ["catalogs", "schemas", "tables", "volumes", "functions", "table", "volume", "function"].includes(
      operation,
    )
      ? scopes.includes("unity-catalog:read")
      : scopes.includes("sql") ||
        (scopes.includes(RESTRICTED) && (operation === "start" || (asks && options.restrictedAsks === true)));
    if (!may) return refusal(403, "PERMISSION_DENIED", "Provided token does not have required scopes");
    const statement = statements.get(first);
    if (asks && statement === undefined)
      return refusal(404, "RESOURCE_DOES_NOT_EXIST", `Statement ${first} does not exist`);
    switch (operation) {
      case "start": {
        const body = JSON.parse(request.body) as Json;
        const sql = String(body.statement);
        if (body.warehouse_id !== WAREHOUSE_ID) return refusal(404, "NOT_FOUND", "SQL warehouse does not exist");
        const id = `01f0-${String(statements.size + 1).padStart(6, "0")}`;
        const isRead = /^\s*(?:select|with|values|show|describe|desc|explain|table|from|\()/i.test(sql);
        const refusedAsWrite: Script = {
          end: "FAILED",
          sqlState: "42KD1",
          error: {
            error_code: "BAD_REQUEST",
            message:
              "[OP_NOT_SUPPORTED_READ_ONLY] The operation is not supported in read-only session mode. SQLSTATE: 42KD1",
          },
        };
        const does = scopes.includes("sql") || isRead ? script(sql) : refusedAsWrite;
        statements.set(id, { id, sql, body, token, script: does, started: Date.now(), asked: 0 });
        return { body: { statement_id: id, status: { state: "PENDING" } } };
      }
      case "status": {
        const answered = shown(statement as Statement);
        (statement as Statement).asked += 1;
        return { body: answered };
      }
      case "chunk": {
        const chunk = chunkOf(statement as Statement, Number(second));
        return chunk === undefined ? refusal(404, "NOT_FOUND", "No such chunk") : { body: chunk };
      }
      case "cancel": {
        const { script: does } = statement as Statement;
        stateOf(statement as Statement);
        if (does.deaf !== true) (statement as Statement).stopAt ??= Date.now() + (does.stopMs ?? 0);
        return { body: {} };
      }
      case "warehouse":
        return first === WAREHOUSE_ID
          ? { body: { ...WAREHOUSE, ...options.warehouse } }
          : refusal(404, "RESOURCE_DOES_NOT_EXIST", "SQL warehouse does not exist");
      case "history": {
        const wanted = query.getAll("filter_by.statuses");
        const all = (options.history ?? []).filter(
          ({ status }) => wanted.length === 0 || wanted.includes(String(status)),
        );
        return { body: { res: all.slice(0, Number(query.get("max_results") ?? 100)), has_next_page: false } };
      }
      case "catalogs":
        return paged(
          "catalogs",
          Object.entries(options.catalogs ?? {}).map(([name, { type }]) => ({
            name,
            catalog_type: type ?? "MANAGED_CATALOG",
          })),
          query,
        );
      case "schemas": {
        const catalog = query.get("catalog_name") ?? "";
        const found = options.catalogs?.[catalog];
        if (found === undefined) return refusal(404, "CATALOG_DOES_NOT_EXIST", `Catalog '${catalog}' does not exist.`);
        return paged(
          "schemas",
          Object.keys(found.schemas).map((name) => ({ name, catalog_name: catalog, full_name: `${catalog}.${name}` })),
          query,
        );
      }
      case "tables":
      case "volumes":
      case "functions":
        return listed(operation, query);
      case "table":
        return one("tables", first);
      case "volume":
        return one("volumes", first);
      case "function":
        return one("functions", first);
      default:
        return refusal(404, "ENDPOINT_NOT_FOUND", `No API found for '${request.method} ${request.path}'`);
    }
  };

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    for await (const part of incoming) parts.push(part as Buffer);
    await sleep(latencyMs);
    const { pathname, searchParams } = new URL(incoming.url ?? "/", "http://localhost");
    const [route, captured] =
      ROUTES.map(
        ([name, method, path]) => [method === incoming.method ? name : undefined, path.exec(pathname)] as const,
      ).find(([name, match]) => name !== undefined && match !== null) ?? [];
    const request: Recorded = {
      operation: route ?? "unknown",
      method: incoming.method ?? "",
      path: pathname,
      query: searchParams,
      headers: incoming.headers as Recorded["headers"],
      body: Buffer.concat(parts).toString("utf8"),
      token: (incoming.headers.authorization ?? "").replace(/^Bearer /, ""),
    };
    requests.push(request);
    const nth = requests.filter(({ operation }) => operation === request.operation).length;
    const done = await options.interrupt?.(request, nth);
    if (done === "lost") return void incoming.socket.destroy();
    const answer =
      typeof done === "object" ? done : answerOf(request, (captured ?? []).slice(1).map(decodeURIComponent));
    if (done === "lost-after") return void incoming.socket.destroy();
    if (done === "silent-after") return;
    await sleep(latencyMs);
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = options.tls === undefined ? createServer(listener) : createTlsServer(options.tls, listener);
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const asked = () => requests.map(({ operation }) => operation);
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    statements,
    sockets,
    asked,
    count: (operation) => asked().filter((each) => each === operation).length,
    states: () => [...statements.values()].map(stateOf),
    revoke: (token) => void tokens.delete(token),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
