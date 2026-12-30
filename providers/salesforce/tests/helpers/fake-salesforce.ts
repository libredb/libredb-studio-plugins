/**
 * An in-process server in Salesforce's place, written from the pages of its documentation that
 * tests/fixtures/documented/README.md names: tokens of an external client app, the versions, Describe Global, a
 * description, the composite of descriptions, and queries whose records come in batches behind a locator. It counts
 * calls as those pages count them. It proves nothing about Salesforce.
 *
 * It runs no SOQL: a test registers what each statement answers, and a statement nobody registered is recorded in
 * `unknown`, which a test ends with.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { CONSUMER_KEY, CONSUMER_SECRET } from "./credentials";

export type Json = Readonly<Record<string, unknown>>;

export interface Recorded {
  readonly operation: string;
  readonly method: string;
  /** The address as it was sent, its query with it. */
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
  readonly statement?: string;
}

export interface FakeAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

/** What a test does to a request: an answer in the server's place, or an answer that never comes or breaks off. */
export type Interruption = FakeAnswer | "lost" | "silent" | undefined;

/** What a statement answers: its records, `totalSize` alone for a count, or an answer of the test's own. */
export interface Query {
  readonly records?: readonly unknown[];
  readonly totalSize?: number;
  /** How many records come at once, in the place of the number that was asked for. */
  readonly batch?: number;
  readonly answer?: FakeAnswer;
}

export interface SalesforceOptions {
  /** The entries of Describe Global. */
  readonly objects?: readonly Json[];
  /** The descriptions by the name of the object; one that is missing is answered 404. */
  readonly describes?: Readonly<Record<string, Json | FakeAnswer>>;
  readonly queries?: Readonly<Record<string, Query>>;
  /** The calls the org had used before, and how many it may. */
  readonly used?: number;
  readonly allowed?: number;
  /** How a composite counts: as one call, or as one for each part. */
  readonly compositeCounts?: "one" | "each";
  /** The limit header in the place of the one the count gives; null for none. */
  readonly limitHeader?: (used: number, allowed: number) => string | null;
  readonly lastModified?: string;
  /** Whether a request with a date is answered that nothing changed. */
  readonly unchanged?: () => boolean;
  readonly interrupt?: (request: Recorded, nth: number) => Interruption | Promise<Interruption>;
  /** How long each way of a request takes, in milliseconds. */
  readonly latencyMs?: number;
  readonly tls?: { readonly cert: string; readonly key: string };
}

export interface FakeSalesforce {
  readonly port: number;
  readonly requests: Recorded[];
  /** The statements nobody registered. */
  readonly unknown: string[];
  readonly sockets: { dialled: number; open: number };
  /** The operations asked for so far, in order. */
  asked(): string[];
  count(operation: string): number;
  /** The calls of the API the org counts since the server started. */
  calls(): number;
  /** What the limit header says the org has used. */
  used(): number;
  /** Another client of the org sends calls. */
  others(calls: number): void;
  /** Ends every session, so each token given so far is refused. */
  endSessions(): void;
  close(): Promise<void>;
}

export const problem = (status: number, errorCode: string, message: string): FakeAnswer => ({
  status,
  body: [{ message, errorCode }],
});

const API = "/services/data/v67.0";
const LOCATOR_ID = "01gRO0000016PIAYA2";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What an address asks for, by the table of the pages. */
function operationOf(method: string, path: string): string {
  if (method === "POST" && path === "/services/oauth2/token") return "token";
  if (method === "POST" && path === `${API}/composite`) return "describeMany";
  if (method !== "GET") return "unknown";
  if (path === "/services/data/") return "versions";
  if (path === `${API}/`) return "root";
  if (path === `${API}/sobjects/`) return "objects";
  if (/^\/services\/data\/v67\.0\/sobjects\/\w+\/describe\/$/.test(path)) return "describe";
  if (path === `${API}/query/`) return "query";
  return path.startsWith(`${API}/query/`) ? "more" : "unknown";
}

export async function fakeSalesforce(options: SalesforceOptions = {}): Promise<FakeSalesforce> {
  const { objects = [], describes = {}, queries = {}, allowed = 15_000, latencyMs = 0 } = options;
  const requests: Recorded[] = [];
  const unknown: string[] = [];
  const sockets = { dialled: 0, open: 0 };
  const cursors = new Map<string, { readonly records: readonly unknown[]; readonly batch: number | undefined }>();
  let live = new Set<string>();
  let given = 0;
  let [used, own] = [options.used ?? 0, 0];

  const describe = (name: string): FakeAnswer => {
    const found = describes[name];
    if (found === undefined) return problem(404, "NOT_FOUND", "The requested resource does not exist");
    return "status" in found ? (found as FakeAnswer) : { body: found };
  };

  /** The records from `from` on, with the address of the ones behind them. */
  const batch = (id: string, from: number, headers: Recorded["headers"]): FakeAnswer => {
    const cursor = cursors.get(id);
    if (cursor === undefined) return problem(400, "INVALID_QUERY_LOCATOR", "invalid query locator");
    const asked = Number(/batchSize=(\d+)/.exec(String(headers["sforce-query-options"]))?.[1] ?? 2_000);
    const end = from + (cursor.batch ?? asked);
    const done = end >= cursor.records.length;
    return {
      body: {
        totalSize: cursor.records.length,
        done,
        ...(done ? {} : { nextRecordsUrl: `${API}/query/${id}-${end}` }),
        records: cursor.records.slice(from, end),
      },
    };
  };

  const query = (statement: string, headers: Recorded["headers"]): FakeAnswer => {
    const found = queries[statement];
    if (found === undefined) {
      unknown.push(statement);
      return problem(500, "UNKNOWN_EXCEPTION", "no test registered this statement");
    }
    if (found.answer !== undefined) return found.answer;
    if (found.records === undefined) return { body: { totalSize: found.totalSize ?? 0, done: true, records: [] } };
    const id = `${LOCATOR_ID}${cursors.size}`;
    cursors.set(id, { records: found.records, batch: found.batch });
    return batch(id, 0, headers);
  };

  const composite = (body: string): FakeAnswer => {
    const { allOrNone, compositeRequest: parts } = JSON.parse(body) as {
      allOrNone: unknown;
      compositeRequest: { method: string; url: string; referenceId: string }[];
    };
    if (allOrNone !== false || parts.length > 25 || parts.some(({ method }) => method !== "GET")) {
      return problem(400, "PROCESSING_HALTED", "not the composite this server was written for");
    }
    if (options.compositeCounts === "each") used += parts.length - 1;
    const compositeResponse = parts.map(({ url, referenceId }) => {
      const { status = 200, body: answered } = describe(url.split("/").at(-3) as string);
      return { body: answered, httpHeaders: {}, httpStatusCode: status, referenceId };
    });
    return { body: { compositeResponse } };
  };

  const answerOf = ({ operation, headers, body, url, statement }: Recorded): FakeAnswer => {
    if (operation === "token") {
      const basic = `Basic ${Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString("base64")}`;
      if (headers.authorization !== basic || body !== "grant_type=client_credentials") {
        return { status: 400, body: { error: "invalid_client", error_description: "invalid client credentials" } };
      }
      given += 1;
      const token = `00Dexample!a-token-of-this-test-${given}`;
      live.add(token);
      return {
        body: {
          access_token: token,
          signature: "a-signature",
          scope: "api",
          instance_url: "https://instance.example.org",
          id: "https://login.example.org/id/00Dexample/005example",
          token_type: "Bearer",
          issued_at: "1798625000000",
        },
      };
    }
    if (operation === "versions") {
      return {
        body: ["66.0", "67.0"].map((version) => ({ label: "a label", url: `/services/data/v${version}`, version })),
      };
    }
    if (operation === "unknown") return problem(404, "NOT_FOUND", "The requested resource does not exist");
    if (!live.has(String(headers.authorization).replace(/^Bearer /, ""))) {
      return problem(401, "INVALID_SESSION_ID", "Session expired or invalid");
    }
    if (operation === "root") return { body: { sobjects: `${API}/sobjects`, query: `${API}/query` } };
    if (operation === "objects") {
      if (headers["if-modified-since"] !== undefined && options.unchanged?.() === true) return { status: 304 };
      return { body: { encoding: "UTF-8", maxBatchSize: 200, sobjects: objects } };
    }
    if (operation === "describe") return describe(url.split("/").at(-3) as string);
    if (operation === "describeMany") return composite(body);
    if (operation === "query") return query(statement as string, headers);
    const [id = "", from] = (url.split("/").at(-1) as string).split("-");
    return batch(id, Number(from), headers);
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { method = "", url = "", headers } = request;
    const [path = "", search] = url.split("?");
    const operation = operationOf(method, path);
    // Decoded as a form is, so a `+` that was not encoded is read as the space Salesforce would read.
    const statement = operation === "query" ? new URLSearchParams(search).get("q") : null;
    const recorded: Recorded = {
      operation,
      method,
      url,
      headers,
      body: Buffer.concat(chunks).toString("utf8"),
      ...(statement === null ? {} : { statement }),
    };
    requests.push(recorded);
    if (latencyMs > 0) await sleep(latencyMs);
    const counted = operation !== "token" && operation !== "versions";
    if (counted) [used, own] = [used + 1, own + 1];
    const nth = requests.filter((each) => each.operation === operation).length;
    const interruption = await options.interrupt?.(recorded, nth);
    if (interruption === "silent") return;
    if (interruption === "lost") {
      request.socket.destroy();
      return;
    }
    const { status = 200, headers: more = {}, body } = interruption ?? answerOf(recorded);
    const limit =
      options.limitHeader === undefined ? `api-usage=${used}/${allowed}` : options.limitHeader(used, allowed);
    if (latencyMs > 0) await sleep(latencyMs);
    response.writeHead(status, {
      "content-type": "application/json;charset=UTF-8",
      ...(counted && limit !== null ? { "sforce-limit-info": limit } : {}),
      ...(operation === "objects" && options.lastModified !== undefined
        ? { "last-modified": options.lastModified }
        : {}),
      ...more,
    });
    if (body === undefined) response.end();
    else response.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  const listener = (request: IncomingMessage, response: ServerResponse): void => {
    answer(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  };
  const server: Server = options.tls === undefined ? createServer(listener) : createTlsServer(options.tls, listener);
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.on("close", () => (sockets.open -= 1));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: (server.address() as AddressInfo).port,
    requests,
    unknown,
    sockets,
    asked: () => requests.map(({ operation }) => operation),
    count: (operation) => requests.filter((each) => each.operation === operation).length,
    calls: () => own,
    used: () => used,
    others: (calls) => {
      used += calls;
    },
    endSessions: () => {
      live = new Set();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
