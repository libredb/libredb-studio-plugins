/**
 * An in-process server in Dremio's place, in the forms 26.0.5 answered: logins, jobs that are started, asked after,
 * read in parts and stopped, and a catalog of spaces and sources. It proves nothing about Dremio.
 *
 * A job here goes on whoever asks after it, so what `jobs` holds when a test is over is what a server would still run.
 * It ends by itself, by a stop it took and did not ignore, and by nothing else; `changed` is whether its write was made.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { PASSWORD, TOKEN, USER } from "./credentials";

export type Json = Readonly<Record<string, unknown>>;

export interface FakeColumn {
  readonly name: string;
  readonly type: Json;
}

/** What a statement does here. */
export interface Script {
  /** How long it runs, in milliseconds. */
  readonly ms?: number;
  /** The state it answers while it runs. */
  readonly state?: string;
  readonly end?: string;
  readonly error?: string;
  readonly cancellationReason?: string;
  readonly columns?: readonly FakeColumn[];
  /** The rows of the answer, each an object by column, or the text of one as it is sent. */
  readonly rows?: readonly (Json | string)[];
  /** The count beside the rows, where it is not theirs. */
  readonly rowCount?: number;
  /** Whether a stop is taken and changes nothing. */
  readonly deaf?: boolean;
  /** How long it goes on once a stop was taken. */
  readonly stopMs?: number;
  /** Whether a stopped job has made its change all the same. */
  readonly changesAnyway?: boolean;
}

export interface Job {
  readonly id: string;
  readonly sql: string;
  readonly body: Json;
  readonly script: Script;
  readonly started: number;
  stopAt?: number;
  over?: string;
}

export interface Recorded {
  readonly operation: string;
  readonly method: string;
  /** The path and query as they were sent. */
  readonly url: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export interface FakeAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

/**
 * What a test does to a request: an answer in the server's place, `lost` for a connection that breaks before the
 * request is done, `lost-after` for one that breaks once it was, `silent-after` for an answer that never comes.
 */
export type Interruption = FakeAnswer | "lost" | "lost-after" | "silent-after" | undefined;

/** An entry of the catalog by its path; what it holds is found by the paths of the others. */
export interface FakeEntry extends Json {
  readonly path: readonly string[];
}

export interface DremioOptions {
  readonly script?: (sql: string) => Script;
  readonly catalog?: readonly FakeEntry[];
  readonly info?: FakeAnswer;
  /** The most children of a page. */
  readonly pageSize?: number;
  /** What is done to a request before it is answered; the count is of its operation, from 1. */
  readonly interrupt?: (request: Recorded, nth: number) => Interruption | Promise<Interruption>;
  /** How long each way of a request takes, in milliseconds. */
  readonly latencyMs?: number;
  readonly tls?: { readonly cert: string; readonly key: string; readonly ca?: string };
}

export interface FakeDremio {
  readonly port: number;
  readonly requests: Recorded[];
  readonly jobs: Map<string, Job>;
  readonly sockets: { dialled: number; open: number };
  /** The tokens of the logins that were not ended. */
  readonly logins: Set<string>;
  asked(): string[];
  count(operation: string): number;
  /** The state each job is in now, in the order they were started. */
  states(): string[];
  /** Whether each job's change was made. */
  changes(): boolean[];
  close(): Promise<void>;
}

export const refusal = (status: number, errorMessage: string): FakeAnswer => ({
  status,
  body: { errorMessage, moreInfo: "" },
});

export const type = (name: string, more: Json = {}): Json => ({ name, ...more });
export const column = (name: string, typeName: string, more: Json = {}): FakeColumn => ({
  name,
  type: type(typeName, more),
});

const ROUTES: readonly (readonly [operation: string, method: string, path: RegExp])[] = [
  ["login", "POST", /^\/apiv2\/login$/],
  ["logout", "DELETE", /^\/apiv2\/login$/],
  ["start", "POST", /^\/api\/v3\/sql$/],
  ["job", "GET", /^\/api\/v3\/job\/([^/]+)$/],
  ["results", "GET", /^\/api\/v3\/job\/([^/]+)\/results$/],
  ["cancel", "POST", /^\/api\/v3\/job\/([^/]+)\/cancel$/],
  ["top", "GET", /^\/api\/v3\/catalog$/],
  ["entry", "GET", /^\/api\/v3\/catalog\/by-path\/(.+)$/],
  ["info", "GET", /^\/api\/v3\/info$/],
];

/** What 26.0.5 answers an address over 8,190 bytes with. */
const TOO_LONG: FakeAnswer = {
  status: 414,
  headers: { "content-type": "text/html;charset=iso-8859-1" },
  body: "<h1>Bad Message 414</h1><pre>reason: URI Too Long</pre>",
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isSame = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((name, at) => name.toLowerCase() === right[at]?.toLowerCase());

export async function fakeDremio(options: DremioOptions = {}): Promise<FakeDremio> {
  const { script = () => ({}), latencyMs = 0, pageSize = 1_000, catalog = [] } = options;
  const jobs = new Map<string, Job>();
  const requests: Recorded[] = [];
  const logins = new Set<string>();
  let made = 0;

  /** What the job is now: its end where it came to one, whoever asked. */
  const stateOf = (job: Job): string => {
    const endsAt = job.started + (job.script.ms ?? 0);
    const stopsAt = job.stopAt ?? Number.POSITIVE_INFINITY;
    if (job.over === undefined && Math.min(endsAt, stopsAt) <= Date.now()) {
      job.over = stopsAt < endsAt ? "CANCELED" : (job.script.end ?? "COMPLETED");
    }
    return job.over ?? job.script.state ?? "RUNNING";
  };

  const resultOf = ({ script: does }: Job, query: URLSearchParams): FakeAnswer => {
    const { columns = [], rows = [], rowCount = rows.length } = does;
    const [offset, limit] = [Number(query.get("offset") ?? 0), Number(query.get("limit") ?? 100)];
    if (limit > 500) return refusal(400, "limit can not exceed 500 rows");
    const written = rows
      .slice(offset, offset + limit)
      .map((row) => (typeof row === "string" ? row : JSON.stringify(row)));
    return { body: `{"rowCount":${rowCount},"schema":${JSON.stringify(columns)},"rows":[${written.join(",")}]}` };
  };

  const entryOf = (names: readonly string[], query: URLSearchParams): FakeAnswer => {
    const entry = catalog.find(({ path }) => isSame(path, names));
    if (entry === undefined) return refusal(404, `Could not find entity with path [[${names.join(", ")}]]`);
    const { path, ...rest } = entry;
    const named = path.length === 1 ? { name: path[0], ...rest } : { path, ...rest };
    if (query.get("exclude") === "children") return { body: named };
    const all = catalog.filter((each) => each.path.length === path.length + 1 && isSame(each.path.slice(0, -1), path));
    const from = Number((query.get("pageToken") ?? "page-0").slice("page-".length));
    const next = from + Math.min(Number(query.get("maxChildren") ?? pageSize), pageSize);
    const children = all
      .slice(from, next)
      .map(({ fields: _fields, sql: _sql, ...child }) => ({ id: child.path.join("/"), ...child }));
    return { body: { ...named, children, ...(next < all.length ? { nextPageToken: `page-${next}` } : {}) } };
  };

  const answerOf = (request: Recorded, part: string): FakeAnswer => {
    const { operation, headers, query } = request;
    if (operation === "login") {
      const { userName, password } = JSON.parse(request.body) as Json;
      if (userName !== USER || password !== PASSWORD) return refusal(401, "Login failed: Invalid username or password");
      made += 1;
      const token = `login-${made}-of-this-test`;
      logins.add(token);
      return { body: { token, userName, expires: Date.now() + 108_000_000 } };
    }
    const authorization = headers.authorization ?? "";
    if (operation === "logout") {
      // This route ends the login that is named with `_dremio`.
      if (authorization.startsWith("_dremio")) logins.delete(authorization.slice("_dremio".length));
      return { status: 204, body: "" };
    }
    const token = authorization.replace(/^Bearer /, "");
    if (token !== TOKEN && !logins.has(token)) return { status: 401, body: "" };
    const job = jobs.get(part);
    if (["job", "results", "cancel"].includes(operation) && job === undefined) {
      return refusal(404, `Could not find a job with id: ${part}`);
    }
    switch (operation) {
      case "start": {
        const body = JSON.parse(request.body) as Json;
        const id = `14cc0000-0000-0000-0000-${String(jobs.size + 1).padStart(12, "0")}`;
        const sql = String(body.sql);
        jobs.set(id, { id, sql, body, script: script(sql), started: Date.now() });
        return { body: { id } };
      }
      case "job": {
        const jobState = stateOf(job as Job);
        const { error = "", cancellationReason = "", rowCount, rows = [] } = (job as Job).script;
        return {
          body: {
            jobState,
            rowCount: jobState === "COMPLETED" ? (rowCount ?? rows.length) : null,
            errorMessage: jobState === "FAILED" ? error : "",
            cancellationReason: jobState === "CANCELED" ? cancellationReason : "",
          },
        };
      }
      case "results":
        if (stateOf(job as Job) !== "COMPLETED")
          return refusal(400, "Can not fetch details for a job that is not done");
        return resultOf(job as Job, query);
      case "cancel":
        stateOf(job as Job);
        if ((job as Job).over !== undefined) return refusal(404, `Could not find a job with id: ${part}`);
        if ((job as Job).script.deaf !== true) {
          (job as Job).stopAt ??= Date.now() + ((job as Job).script.stopMs ?? 0);
        }
        return { status: 204, body: "" };
      case "top":
        return {
          body: {
            data: catalog.filter(({ path }) => path.length === 1).map((each) => ({ id: each.path[0], ...each })),
          },
        };
      case "entry":
        return entryOf(part.split("/").map(decodeURIComponent), query);
      case "info":
        return options.info ?? { body: { version: "26.0.5-202501010000000000-abcdef01", clusterType: "null" } };
      default:
        return { status: 404, headers: { "content-type": "text/html" }, body: "<html>not found</html>" };
    }
  };

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    for await (const part of incoming) parts.push(part as Buffer);
    await sleep(latencyMs);
    const url = incoming.url ?? "/";
    const [path = "/", search = ""] = url.split("?");
    const [operation, , pattern] =
      ROUTES.find(([, method, form]) => method === incoming.method && form.test(path)) ?? [];
    const request: Recorded = {
      operation: operation ?? "unknown",
      method: incoming.method ?? "",
      url,
      query: new URLSearchParams(search),
      headers: incoming.headers as Recorded["headers"],
      body: Buffer.concat(parts).toString("utf8"),
    };
    requests.push(request);
    const nth = requests.filter((each) => each.operation === request.operation).length;
    const done = await options.interrupt?.(request, nth);
    if (done === "lost") return void incoming.socket.destroy();
    // Where the client named a server, the `Host` header has to name it as well.
    const { servername } = incoming.socket as TLSSocket;
    const isOther = typeof servername === "string" && request.headers.host?.replace(/:\d+$/, "") !== servername;
    const answer = isOther
      ? { status: 400, body: { message: "Host does not match SNI" } }
      : typeof done === "object"
        ? done
        : url.length > 8_190
          ? TOO_LONG
          : answerOf(request, pattern?.exec(path)?.[1] ?? "");
    if (done === "lost-after") return void incoming.socket.destroy();
    if (done === "silent-after") return;
    await sleep(latencyMs);
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server =
    options.tls === undefined
      ? createServer(listener)
      : createTlsServer(
          options.tls.ca === undefined ? options.tls : { ...options.tls, requestCert: true, rejectUnauthorized: true },
          listener,
        );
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
    jobs,
    sockets,
    logins,
    asked,
    count: (operation) => asked().filter((each) => each === operation).length,
    states: () => [...jobs.values()].map(stateOf),
    changes: () =>
      [...jobs.values()].map((job) => {
        const state = stateOf(job);
        return state === "COMPLETED" || (state === "CANCELED" && job.script.changesAnyway === true);
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
